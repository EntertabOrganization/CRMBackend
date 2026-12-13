import { existsSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { resetAppContextForTests } from '@/src/server/app-context';
import { hydrateState, persistState } from '@/src/server/persistence';
import { prepareProcessPlatformDatabase } from './support/process-platform-db';

jest.setTimeout(180_000);
it('round trips candidates, exclusions, scan jobs and merges through PostgreSQL after restart', async () => {
  if(existsSync('.env'))process.loadEnvFile();
  process.env.PROCESS_PACK_TEST_DATABASE_URL??=process.env.DATABASE_URL;
  const name=`truecrm_dq_${process.pid}_${Date.now()}_test`;
  const url=await prepareProcessPlatformDatabase(name);
  const db=new PrismaClient({datasources:{db:{url}}});
  try {
    const app=resetAppContextForTests();let before=await hydrateState(db);app.store.state=structuredClone(before);
    const signup=await app.auth.signup({firstName:'Quality',lastName:'Owner',email:'quality-owner@example.com',password:'Password1'});
    const session=await app.auth.verifyEmail(signup.verificationToken);
    const user=app.store.state.users.find(x=>x.email==='quality-owner@example.com')!,workspace=session.workspace!;
    const actor=app.access.actor(user,workspace.id),service=app.intelligence.dataQuality;
    const a=app.crmCore.createContact(user,workspace.id,{firstName:'Ada',lastName:'One',communications:[{type:'EMAIL',value:'ada@example.com'}]});
    const b=app.crmCore.createContact(user,workspace.id,{firstName:'Ada',lastName:'Two',forceCreate:true,communications:[{type:'EMAIL',value:'ada@example.com'}]});
    const scan=service.scan(actor,'CONTACT','durable-scan');
    const exclusion=service.exclude(actor,{entityType:'CONTACT',leftEntityId:a.id,rightEntityId:b.id,reasonCode:'REVIEWED'});
    await persistState(db,before,app.store.state);
    before=await hydrateState(db);app.store.state=structuredClone(before);
    expect(app.store.state.intelligenceJobs.find(x=>x.id===scan.id)?.status).toBe('SUCCEEDED');
    expect(service.listCandidates(actor)[0].status).toBe('EXCLUDED');
    service.removeExclusion(actor,exclusion.id);
    const preview=service.previewMerge(actor,{entityType:'CONTACT',sourceIds:[a.id,b.id],preferredSurvivorId:a.id});
    const input={entityType:'CONTACT',sourceIds:[a.id,b.id],survivorId:a.id,sourceVersions:preview.sourceVersions,previewHash:preview.previewHash,fieldDecisions:[{field:'lastName',sourceId:b.id}]};
    const operation=service.executeMerge(actor,input);await persistState(db,before,app.store.state);
    // A fresh hydration is the same path used by a restarted API process.
    app.store.state=await hydrateState(db);
    expect(service.executeMerge(actor,input).id).toBe(operation.id);
    expect(app.store.state.crmContacts.find(x=>x.id===b.id)?.isDeleted).toBe(true);
    expect(app.store.state.crmContacts.find(x=>x.id===a.id)?.lastName).toBe('Two');
    expect(app.store.state.crmContactCommunications.filter(x=>x.contactId===a.id)).toHaveLength(1);
    expect(service.resolveRedirect(workspace.id,'CONTACT',b.id)).toBe(a.id);
    expect(app.store.state.auditLogs.some(x=>x.entityId===operation.id)).toBe(true);
  } finally {
    await db.$disconnect();const adminUrl=new URL(url);adminUrl.pathname='/postgres';const admin=new PrismaClient({datasources:{db:{url:adminUrl.toString()}}});
    try { await admin.$executeRawUnsafe(`DROP DATABASE "${name}" WITH (FORCE)`); } finally { await admin.$disconnect(); }
  }
});
