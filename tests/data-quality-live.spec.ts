import { actorOf, fullApp, otherTenant } from './support/domain';
import { normalizePhone } from '@/src/server/intelligence';

describe('Data Quality live workflow', () => {
  it('canonicalizes international phone numbers and rejects invalid numbers', () => {
    expect(normalizePhone('0020 (100) 200-300')).toBe('+20100200300');
    expect(normalizePhone('+20 100 200300')).toBe('+20100200300');
    expect(normalizePhone('123')).toBe('');
  });
  it('combines evidence per pair, isolates entity/workspace and retires stale matches', async () => {
    const f=await fullApp(), actor=actorOf(f.app,f.user,f.workspace.id), service=f.app.intelligence.dataQuality;
    const a=f.app.crmCore.createContact(f.user,f.workspace.id,{firstName:'Ada',lastName:'One',communications:[{type:'EMAIL',value:'ada@example.com'},{type:'PHONE',value:'+20100200300'}]});
    const b=f.app.crmCore.createContact(f.user,f.workspace.id,{firstName:'Ada',lastName:'Two',forceCreate:true,communications:[{type:'EMAIL',value:'ADA@example.com'},{type:'PHONE',value:'+20100200300'}]});
    f.app.crmCore.createCompany(f.user,f.workspace.id,{name:'Separate entity',communications:[{type:'EMAIL',value:'ada@example.com'}],forceCreate:true});
    const other=await otherTenant(f.app);f.app.crmCore.createContact(other.user,other.workspace.id,{firstName:'Other',lastName:'Tenant',communications:[{type:'EMAIL',value:'ada@example.com'}]});
    service.scan(actor);const matches=service.listCandidates(actor).filter(x=>x.status==='OPEN');
    expect(matches).toHaveLength(1);expect(matches[0].evidence.map(x=>x.field)).toEqual(['EMAIL','PHONE']);expect(matches[0].score).toBe(1);
    f.app.store.state.crmContactCommunications=f.app.store.state.crmContactCommunications.filter(x=>x.contactId!==b.id);
    service.processRecord(f.workspace.id,'CONTACT',b.id);expect(service.listCandidates(actor)[0].status).toBe('STALE');expect(a.isDeleted).toBe(false);
  });
  it('keeps exclusions through repeat scans and does not reprocess a completed scan retry',async()=>{
    const f=await fullApp(),actor=actorOf(f.app,f.user,f.workspace.id),service=f.app.intelligence.dataQuality;
    const a=f.app.crmCore.createCompany(f.user,f.workspace.id,{name:'A',communications:[{type:'EMAIL',value:'hello@example.com'}]});
    const b=f.app.crmCore.createCompany(f.user,f.workspace.id,{name:'B',forceCreate:true,communications:[{type:'EMAIL',value:'hello@example.com'}]});
    const job=service.scan(actor,'COMPANY','scan-repeat');expect(service.scan(actor,'COMPANY','scan-repeat').progress.processed).toBe(job.progress.total);
    const exclusion=service.exclude(actor,{entityType:'COMPANY',leftEntityId:a.id,rightEntityId:b.id,reasonCode:'KNOWN_SEPARATE'});
    service.scan(actor,'COMPANY');expect(service.listCandidates(actor)[0].status).toBe('EXCLUDED');
    service.removeExclusion(actor,exclusion.id);expect(service.listCandidates(actor)[0].status).toBe('OPEN');
    expect(()=>service.scan(actor,'CONTACT','scan-repeat')).toThrow(expect.objectContaining({code:'IDEMPOTENCY_KEY_REUSED'}));
  });
  it('merges field winners and shared relations atomically, with idempotent retry',async()=>{
    const f=await fullApp(),actor=actorOf(f.app,f.user,f.workspace.id),service=f.app.intelligence.dataQuality;
    const a=f.app.crmCore.createContact(f.user,f.workspace.id,{firstName:'Ada',lastName:'One'}),b=f.app.crmCore.createContact(f.user,f.workspace.id,{firstName:'Ada',lastName:'Two'});
    const company=f.app.crmCore.createCompany(f.user,f.workspace.id,{name:'Acme'}),now=new Date();
    for(const contact of [a,b])f.app.store.state.crmContactCompanies.push({id:f.app.store.id(),workspaceId:f.workspace.id,contactId:contact.id,companyId:company.id,isPrimary:true,sortOrder:1,createdAt:now,updatedAt:now});
    f.app.store.state.crmActivityBindings.push({id:f.app.store.id(),workspaceId:f.workspace.id,activityId:f.app.store.id(),entityType:'CONTACT',entityId:b.id,isPrimary:true,createdAt:now});
    const preview=service.previewMerge(actor,{entityType:'CONTACT',sourceIds:[a.id,b.id],preferredSurvivorId:a.id});
    const input={entityType:'CONTACT',sourceIds:[a.id,b.id],survivorId:a.id,sourceVersions:preview.sourceVersions,previewHash:preview.previewHash,fieldDecisions:[{field:'lastName',sourceId:b.id}]};
    const merge=service.executeMerge(actor,input);expect(service.executeMerge(actor,input).id).toBe(merge.id);
    expect(f.app.store.state.crmContacts.find(x=>x.id===a.id)).toMatchObject({lastName:'Two',displayName:'Ada Two'});
    expect(f.app.store.state.crmContacts.find(x=>x.id===b.id)?.isDeleted).toBe(true);
    expect(f.app.store.state.crmContactCompanies.filter(x=>x.contactId===a.id)).toHaveLength(1);
    expect(f.app.store.state.crmActivityBindings[0].entityId).toBe(a.id);expect(f.app.store.state.auditLogs.some(x=>x.entityId===merge.id)).toBe(true);
  });
  it('rejects protected field winners and rolls back failed rebinding',async()=>{
    const f=await fullApp(),actor=actorOf(f.app,f.user,f.workspace.id),service=f.app.intelligence.dataQuality;
    const a=f.app.crmCore.createCompany(f.user,f.workspace.id,{name:'A'}),b=f.app.crmCore.createCompany(f.user,f.workspace.id,{name:'B'});
    const preview=service.previewMerge(actor,{entityType:'COMPANY',sourceIds:[a.id,b.id],preferredSurvivorId:a.id});
    const input={entityType:'COMPANY',sourceIds:[a.id,b.id],survivorId:a.id,sourceVersions:preview.sourceVersions,previewHash:preview.previewHash};
    expect(()=>service.executeMerge(actor,{...input,fieldDecisions:[{field:'workspaceId',sourceId:b.id}]})).toThrow();
    expect(()=>service.executeMerge(actor,{...input,failRelationRebind:true})).toThrow();expect(f.app.store.state.mergeOperations).toHaveLength(0);expect(f.app.store.state.crmCompanies.every(x=>!x.isDeleted)).toBe(true);
  });
  it('calculates completeness from actual communications and executes quality scans',async()=>{
    const f=await fullApp(),actor=actorOf(f.app,f.user,f.workspace.id),service=f.app.intelligence.dataQuality;
    f.app.crmCore.createCompany(f.user,f.workspace.id,{name:'Empty'});
    f.app.crmCore.createContact(f.user,f.workspace.id,{firstName:'A',lastName:'B',communications:[{type:'EMAIL',value:'a@example.com'}]});
    expect(service.overview(actor)).toMatchObject({completeness:25,totalRecords:2});
    expect(service.scan(actor,undefined,'quality-only',true).status).toBe('SUCCEEDED');expect(f.app.store.state.qualityScores).toHaveLength(2);
  });
  it('matches names with company evidence for people and normalized company names',async()=>{
    const f=await fullApp(),actor=actorOf(f.app,f.user,f.workspace.id),service=f.app.intelligence.dataQuality;
    const company=f.app.crmCore.createCompany(f.user,f.workspace.id,{name:'Example Ltd'});
    f.app.crmCore.createCompany(f.user,f.workspace.id,{name:' EXAMPLE   LTD ',forceCreate:true});
    const a=f.app.crmCore.createContact(f.user,f.workspace.id,{firstName:'Ada',lastName:'Lovelace'}),b=f.app.crmCore.createContact(f.user,f.workspace.id,{firstName:'ADA',lastName:'Lovelace'});
    for(const contact of [a,b])f.app.crmCore.linkContactCompany(f.user,f.workspace.id,{contactId:contact.id,companyId:company.id});
    f.app.crm.bootstrapDefaults(f.workspace.id);
    f.app.crm.createLead(f.user,f.workspace.id,{title:'First',firstName:'Grace',lastName:'Hopper',companyName:'Example Ltd'});
    f.app.crm.createLead(f.user,f.workspace.id,{title:'Second',firstName:'GRACE',lastName:'Hopper',companyName:'example ltd'});
    f.app.crm.createLead(f.user,f.workspace.id,{title:'Different company',firstName:'Grace',lastName:'Hopper',companyName:'Another Ltd'});
    service.scan(actor);const rows=service.listCandidates(actor).filter(x=>x.status==='OPEN');
    expect(rows.map(x=>x.entityType).sort()).toEqual(['COMPANY','CONTACT','LEAD']);expect(rows.every(x=>x.score===.75)).toBe(true);
  });
  it('requires data quality grants and CRM access even when the data quality alias is granted',async()=>{
    const f=await fullApp(),owner=actorOf(f.app,f.user,f.workspace.id),service=f.app.intelligence.dataQuality;
    const a=f.app.crmCore.createCompany(f.user,f.workspace.id,{name:'A'}),b=f.app.crmCore.createCompany(f.user,f.workspace.id,{name:'B'});
    const actor={...owner,role:{...owner.role,id:f.app.store.id(),isOwnerRole:false}};
    expect(()=>service.overview(actor)).toThrow();
    for(const key of ['data_quality.read','data_quality.merge']){
      const permission=f.app.store.state.permissions.find(x=>x.key===key)!;
      f.app.store.state.rolePermissions.push({id:f.app.store.id(),roleId:actor.role.id,permissionId:permission.id,scope:'WORKSPACE',isDeleted:false});
    }
    expect(service.overview(actor).totalRecords).toBe(0);
    expect(()=>service.previewMerge(actor,{entityType:'COMPANY',sourceIds:[a.id,b.id]})).toThrow(expect.objectContaining({code:'MERGE_PERMISSION_DENIED'}));
  });

});
