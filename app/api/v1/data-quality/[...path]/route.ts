import { NextRequest } from 'next/server';
import { z } from 'zod';
import { appContext } from '@/src/server/app-context';
import { badRequest, notFound } from '@/src/server/errors';
import { readJson } from '@/src/server/request';
import { route, routeWithMeta } from '@/src/server/response';
import { idempotencyKeyOf, requireWorkspaceContext } from '@/src/server/route-helpers';

const entity = z.enum(['LEAD','CONTACT','COMPANY']);
const sources = z.array(z.string().uuid()).min(2).max(20);
const previewBody = z.object({entityType:entity,sourceIds:sources,preferredSurvivorId:z.string().uuid().optional()});
const mergeBody = z.object({entityType:entity,sourceIds:sources,survivorId:z.string().uuid(),sourceVersions:z.record(z.string(),z.number().int().positive()),fieldDecisions:z.array(z.object({field:z.string(),sourceId:z.string().uuid()})).optional(),previewHash:z.string().length(64)});
type Params={params:Promise<{path:string[]}>};
export async function GET(request:NextRequest,{params}:Params){return routeWithMeta<unknown>(async()=>{
  const data=await (async()=>{
  const {actor}=await requireWorkspaceContext(request);const {path}=await params;const [resource,id]=path;
  const service=appContext.intelligence.dataQuality;
  const pick=<T extends {id:string}>(rows:T[],name:string)=>{if(!id)return rows;const row=rows.find(x=>x.id===id);if(!row)throw notFound(name);return row;};
  if(resource==='overview')return service.overview(actor);
  if(resource==='duplicates'){
    let rows=service.listCandidates(actor);const q=request.nextUrl.searchParams;
    if(q.get('entityType'))rows=rows.filter(x=>x.entityType===entity.parse(q.get('entityType')));
    if(q.get('minConfidence'))rows=rows.filter(x=>x.score>=z.coerce.number().min(0).max(1).parse(q.get('minConfidence')));
    if(q.get('status'))rows=rows.filter(x=>x.status===q.get('status'));
    if(q.get('search')){const search=q.get('search')!.toLowerCase();rows=rows.filter(x=>JSON.stringify([x.leftRecord,x.rightRecord]).toLowerCase().includes(search));}
    return pick(rows,'Duplicate candidate');
  }
  if(resource==='duplicate-scans'||resource==='scans')return pick(service.scanHistory(actor),'Scan');
  if(resource==='merges')return pick(service.mergeHistory(actor),'Merge');
  if(resource==='duplicate-rules'){service.requirePermission(actor,'duplicate.read');return pick(appContext.store.state.duplicateRules.filter(x=>x.workspaceId===actor.workspaceId),'Duplicate rule');}
  if(resource==='rules'){service.requirePermission(actor,'quality.read');return pick(appContext.store.state.qualityRules.filter(x=>x.workspaceId===actor.workspaceId),'Quality rule');}
  if(resource==='findings')return pick(service.listFindings(actor),'Quality finding');
  if(resource==='scores'){service.requirePermission(actor,'quality.read');const rows=appContext.store.state.qualityScores.filter(x=>x.workspaceId===actor.workspaceId&&appContext.access.canAccessCrmRecord(actor,x.entityType,x.entityId,'read'));if(id&&path[2]){const row=rows.find(x=>x.entityType===id.toUpperCase()&&x.entityId===path[2]);if(!row)throw notFound('Quality score');return row;}return rows;}
  throw notFound('Data Quality resource');
  })();
  if(!Array.isArray(data))return {data,meta:null};
  const query=request.nextUrl.searchParams;
  const page=z.coerce.number().int().min(1).parse(query.get('page')??1);
  const limit=z.coerce.number().int().min(1).max(100).parse(query.get('limit')??50);
  return {data:data.slice((page-1)*limit,page*limit),meta:{page,limit,total:data.length,totalPages:Math.ceil(data.length/limit)}};
});}
export async function POST(request:NextRequest,{params}:Params){return route(async()=>{
  const {actor}=await requireWorkspaceContext(request,'bulk');const {path}=await params;const body=await readJson<any>(request);const [resource,id,action]=path;const service=appContext.intelligence.dataQuality;
  if(resource==='duplicate-rules'&&!id)return service.createDuplicateRule(actor,body);
  if(resource==='duplicate-rules'&&action==='archive')return service.archiveDuplicateRule(actor,id);
  if((resource==='duplicate-scans'||resource==='scans')&&!id){const input=z.object({entityType:entity.optional()}).parse(body);return service.scan(actor,input.entityType,idempotencyKeyOf(request),resource==='scans');}
  if((resource==='duplicate-scans'||resource==='scans')&&action==='resume')return service.resumeScan(actor,id);
  if(resource==='duplicate-exclusions')return service.exclude(actor,z.object({entityType:entity,leftEntityId:z.string().uuid(),rightEntityId:z.string().uuid(),reasonCode:z.string().trim().min(1).max(100),comment:z.string().max(2000).optional(),ruleId:z.string().optional()}).parse(body));
  if(resource==='merges'&&id==='preview')return service.previewMerge(actor,previewBody.parse(body));
  if(resource==='merges'&&!id)return service.executeMerge(actor,mergeBody.parse(body));
  if(resource==='rules'&&!id)return service.createQualityRule(actor,body);
  if(resource==='findings'&&action==='resolve')return service.resolveFinding(actor,id,false,body.comment);
  if(resource==='findings'&&action==='ignore')return service.resolveFinding(actor,id,true,body.comment);
  throw badRequest('VALIDATION_FAILED','Unsupported Data Quality operation.');
});}
export async function DELETE(request:NextRequest,{params}:Params){return route(async()=>{const {actor}=await requireWorkspaceContext(request);const {path}=await params;if(path[0]==='duplicate-exclusions'&&path[1])return appContext.intelligence.dataQuality.removeExclusion(actor,path[1]);throw notFound('Data Quality resource');});}
