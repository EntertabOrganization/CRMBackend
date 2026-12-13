import { createHash, randomBytes } from 'crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { ActorContext } from '../access-service';
import { AppError, conflict, forbidden } from '../errors';
import { sanitizeAuditPayload } from '../sanitize';
import type { InMemoryStore } from '../store';
import type { IntelligenceJob } from './types';

export function stableHash(value: unknown) {
  const canonicalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonicalize);
    if (input instanceof Date) return input.toISOString();
    if (input && typeof input === 'object') {
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, entry]) => [key, canonicalize(entry)]),
      );
    }
    return input;
  };
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

export function issueSecret(prefix = 'trm') {
  const raw = `${prefix}_${randomBytes(24).toString('base64url')}`;
  return { raw, prefix: raw.slice(0, Math.min(12, raw.length)), hash: createHash('sha256').update(raw).digest('hex') };
}

export function verifySecret(raw: string, expectedHash: string) {
  return createHash('sha256').update(raw).digest('hex') === expectedHash;
}

export class EntitlementService {
  constructor(private readonly store: InMemoryStore) {}
  set(workspaceId:string, capability:string, enabled:boolean, limit?:number|null) {
    let grant=this.store.state.entitlementGrants.find(x=>x.workspaceId===workspaceId&&x.capability===capability);
    if(!grant){grant={id:this.store.id(),workspaceId,capability,enabled,limit:limit??null,updatedAt:new Date()};this.store.state.entitlementGrants.push(grant);}
    else Object.assign(grant,{enabled,limit:limit??null,updatedAt:new Date()});
    return grant;
  }
  get(workspaceId:string, capability:string){return this.store.state.entitlementGrants.find(x=>x.workspaceId===workspaceId&&x.capability===capability);}
  require(workspaceId:string, capability:string){const grant=this.get(workspaceId,capability);if(grant&&!grant.enabled)throw new AppError('FEATURE_NOT_ENTITLED',`${capability} is not enabled for this workspace.`,403);return grant;}
  requireWithinLimit(workspaceId:string,capability:string,current:number){const grant=this.require(workspaceId,capability);if(grant?.limit!=null&&current>=grant.limit)throw new AppError('FEATURE_LIMIT_REACHED',`${capability} limit has been reached.`,409,{limit:grant.limit});return grant;}
}

export class SharedJobService {
  constructor(private readonly store:InMemoryStore){}
  create(input:{workspaceId:string;type:string;principalId:string;idempotencyKey?:string;payload?:Record<string,unknown>;total?:number;maxAttempts?:number;concurrencyKey?:string}){
    const payload=input.payload??{};const requestHash=stableHash(payload);
    if(input.idempotencyKey){const existing=this.store.state.intelligenceJobs.find(x=>x.workspaceId===input.workspaceId&&x.principalId===input.principalId&&x.type===input.type&&x.idempotencyKey===input.idempotencyKey);if(existing){if(existing.requestHash!==requestHash)throw conflict('IDEMPOTENCY_KEY_REUSED','Idempotency key was reused with different input.');return existing;}}
    const key=input.concurrencyKey??input.type;
    if(this.store.state.intelligenceJobs.some(x=>x.workspaceId===input.workspaceId&&x.type===key&&['QUEUED','RUNNING'].includes(x.status)))throw conflict('JOB_CONCURRENCY_LIMIT','Another matching job is already active.');
    const now=new Date();const job:IntelligenceJob={id:this.store.id(),workspaceId:input.workspaceId,type:input.type,principalId:input.principalId,idempotencyKey:input.idempotencyKey??null,requestHash,status:'QUEUED',progress:{processed:0,total:input.total??0,errors:0},checkpoint:null,attempts:0,maxAttempts:input.maxAttempts??5,correlationId:this.store.id(),payload,result:null,error:null,createdAt:now,startedAt:null,completedAt:null,runAt:now};this.store.state.intelligenceJobs.push(job);return job;
  }
  async run<T extends Record<string,unknown>>(jobId:string,worker:(job:IntelligenceJob)=>Promise<T>|T,now=new Date()){
    const job=this.store.state.intelligenceJobs.find(x=>x.id===jobId);if(!job)throw new AppError('JOB_NOT_FOUND','Job was not found.',404);if(job.status==='SUCCEEDED')return job;
    job.status='RUNNING';job.startedAt??=now;job.attempts+=1;
    try{job.result=await worker(job);job.status='SUCCEEDED';job.completedAt=now;job.error=null;}catch(error){job.error=error instanceof Error?error.message:'Unknown job failure';if(job.attempts>=job.maxAttempts){job.status='DEAD_LETTER';job.completedAt=now;}else{job.status='QUEUED';job.runAt=new Date(now.getTime()+Math.min(60_000,1000*2**(job.attempts-1)));}throw error;}return job;
  }
  cancel(actor:ActorContext,id:string){const job=this.store.state.intelligenceJobs.find(x=>x.id===id&&x.workspaceId===actor.workspaceId);if(!job)throw new AppError('JOB_NOT_FOUND','Job was not found.',404);if(['SUCCEEDED','DEAD_LETTER'].includes(job.status))return job;job.status='CANCELLED';job.completedAt=new Date();return job;}
  list(actor:ActorContext){return this.store.state.intelligenceJobs.filter(x=>x.workspaceId===actor.workspaceId);}
}

export class RetentionService {
  constructor(private readonly store:InMemoryStore){}
  register(workspaceId:string,category:string,resourceId:string,expiresAt:Date,legalHold=false){const row={id:this.store.id(),workspaceId,category,resourceId,expiresAt,legalHold,purgedAt:null};this.store.state.retentionRecords.push(row);return row;}
  hold(workspaceId:string,resourceId:string,held=true){const row=this.store.state.retentionRecords.find(x=>x.workspaceId===workspaceId&&x.resourceId===resourceId);if(!row)throw new AppError('RETENTION_RECORD_NOT_FOUND','Retention record was not found.',404);row.legalHold=held;return row;}
  purge(now=new Date()){const purged:string[]=[];for(const row of this.store.state.retentionRecords){if(!row.purgedAt&&!row.legalHold&&row.expiresAt<=now){row.purgedAt=now;purged.push(row.resourceId);const artifact=this.store.state.privateArtifacts.find(x=>x.id===row.resourceId);if(artifact)artifact.content='';}}return purged;}
}

export function audit(store:InMemoryStore, actor:ActorContext|{workspaceId:string;user?:{id:string}}, action:string,entityType:string,entityId:string|null,before?:unknown,after?:unknown,metadata?:unknown){const log={id:store.id(),workspaceId:actor.workspaceId,partnerId:null,actorUserId:actor.user?.id??null,action,entityType,entityId,beforeData:sanitizeAuditPayload(before),afterData:sanitizeAuditPayload(after),metadata:sanitizeAuditPayload(metadata),ipAddress:null,userAgent:null,requestId:null,occurredAt:new Date()};store.state.auditLogs.push(log);return log;}

export function requirePermission(access:{requireScope(actor:ActorContext,key:string):unknown},actor:ActorContext,key:string){try{return access.requireScope(actor,key);}catch{throw forbidden(`${key} permission is required.`);}}

export function spreadsheetSafe(value:unknown){const text=String(value??'');return /^[=+\-@]/.test(text)?`'${text}`:text;}

const BLOCKED_HOST_SUFFIX = /(^|\.)(localhost|local|internal|localdomain|intranet|corp|home|lan)$/i;

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

function isBlockedIpv4Parts(a: number, b: number, c: number, d: number): boolean {
  void d;
  return (
    a === 0 || // 0.0.0.0/8 unspecified / current network
    a === 10 || // 10.0.0.0/8 RFC 1918 private
    a === 127 || // 127.0.0.0/8 loopback
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT (RFC 6598)
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 RFC 1918 private
    (a === 192 && b === 168) || // 192.168.0.0/16 RFC 1918 private
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 IETF protocol assignments
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
    a >= 224 // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved & broadcast
  );
}

function parseIpv6Groups(raw: string): number[] | null {
  const ip = raw.toLowerCase().split('%')[0];
  if (!ip) return null;
  let normalized = ip;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4(normalized.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const totalProvided = left.length + right.length;
  if (halves.length === 1 && totalProvided !== 8) return null;
  if (halves.length === 2 && totalProvided > 7) return null;
  const zeros = halves.length === 2 ? new Array<number>(8 - totalProvided).fill(0) : [];
  const parsePart = (part: string): number | null => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    return parseInt(part, 16);
  };
  const leftNums = left.map(parsePart);
  const rightNums = right.map(parsePart);
  if (leftNums.some((n) => n === null) || rightNums.some((n) => n === null)) return null;
  return [...(leftNums as number[]), ...zeros, ...(rightNums as number[])];
}

/** Returns true if an IPv4/IPv6 address is private, loopback, link-local, CGNAT, unique-local, multicast, unspecified, or unparseable. */
export function isBlockedIpAddress(raw: string): boolean {
  const ip = raw.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const family = isIP(ip);
  if (family === 4) {
    const parts = parseIpv4(ip);
    return !parts || isBlockedIpv4Parts(...parts);
  }
  if (family === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;
    const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    // ::/128 unspecified, ::1/128 loopback, and ::/96 deprecated IPv4-compatible
    if (allZeroPrefix && g[5] === 0) return true;
    // ::ffff:0:0/96 IPv4-mapped IPv6 -> inspect embedded IPv4
    if (allZeroPrefix && g[5] === 0xffff) {
      return isBlockedIpv4Parts(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
    }
    // ::ffff:0:0:0/96 IPv4-translated
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isBlockedIpv4Parts(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
    }
    // 64:ff9b::/96 & 64:ff9b:1::/48 NAT64
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        return isBlockedIpv4Parts(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
      }
      if (g[2] === 0x0001) return true;
    }
    // 100::/64 Discard-Only
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // 2002::/16 6to4 -> inspect embedded IPv4
    if (g[0] === 0x2002) {
      return isBlockedIpv4Parts(g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff);
    }
    // fc00::/7 Unique-Local (ULA)
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 Link-Local
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // fec0::/10 Site-Local (deprecated)
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    // ff00::/8 Multicast
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

export function assertSafeUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError('WEBHOOK_TARGET_INVALID', 'Target URL is invalid.', 400);
  }
  if (url.protocol !== 'https:') {
    throw new AppError('WEBHOOK_TARGET_INVALID', 'Webhook target must use HTTPS.', 400);
  }
  if (url.username || url.password) {
    throw new AppError('WEBHOOK_TARGET_INVALID', 'Webhook target URL must not include embedded credentials.', 400);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) {
    throw new AppError('WEBHOOK_TARGET_INVALID', 'Target URL hostname is invalid.', 400);
  }
  if (isIP(host)) {
    if (isBlockedIpAddress(host)) {
      throw new AppError('WEBHOOK_TARGET_FORBIDDEN', 'Private and loopback webhook targets are prohibited.', 400);
    }
    return url;
  }
  if (!host.includes('.') || BLOCKED_HOST_SUFFIX.test(host)) {
    throw new AppError('WEBHOOK_TARGET_FORBIDDEN', 'Private, loopback, and single-label webhook targets are prohibited.', 400);
  }
  return url;
}

export type ResolvedAddress = { address: string; family: 4 | 6 };
export type DnsLookupFn = (hostname: string, options: { all: true; verbatim?: boolean }) => Promise<ResolvedAddress[]>;

export const defaultDnsLookup: DnsLookupFn = async (hostname, options) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: options.verbatim ?? true });
  return results.map((entry) => ({
    address: entry.address,
    family: (entry.family === 6 ? 6 : 4) as 4 | 6,
  }));
};

/**
 * Resolves a webhook target hostname with dns.promises.lookup({ all: true }) and rejects
 * if ANY resolved address is private, loopback, link-local, CGNAT, unique-local, multicast, or unspecified.
 * Callers must connect directly to the vetted IP(s) returned here to prevent DNS rebinding.
 */
export async function resolveSafeTarget(
  raw: string,
  lookup: DnsLookupFn = defaultDnsLookup,
): Promise<{ url: URL; address: string; family: 4 | 6; addresses: ResolvedAddress[] }> {
  const url = assertSafeUrl(raw);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    const entry: ResolvedAddress = { address: host, family: literalFamily };
    return { url, address: host, family: literalFamily, addresses: [entry] };
  }
  let resolved: ResolvedAddress[];
  try {
    resolved = await lookup(host, { all: true, verbatim: true });
  } catch (err) {
    throw new AppError(
      'WEBHOOK_DNS_RESOLUTION_FAILED',
      `Failed to resolve webhook target host '${host}': ${err instanceof Error ? err.message : 'DNS error'}`,
      400,
    );
  }
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new AppError('WEBHOOK_TARGET_FORBIDDEN', `Webhook target host '${host}' did not resolve to any address.`, 400);
  }
  for (const entry of resolved) {
    if (!entry?.address || isBlockedIpAddress(entry.address)) {
      throw new AppError(
        'WEBHOOK_TARGET_FORBIDDEN',
        `Webhook target '${host}' resolved to a prohibited IP address.`,
        400,
      );
    }
  }
  const normalized: ResolvedAddress[] = resolved.map((entry) => ({
    address: entry.address,
    family: (entry.family === 6 || isIP(entry.address) === 6 ? 6 : 4) as 4 | 6,
  }));
  return { url, address: normalized[0].address, family: normalized[0].family, addresses: normalized };
}
