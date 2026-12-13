import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import * as https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { AccessService, ActorContext } from '../access-service';
import type { ActivityService } from '../activities/activity-service';
import type { TimelineService } from '../activities/timeline-service';
import type { TaskService } from '../collab/tasks/task-service';
import type { CrmCoreService } from '../crm-core-service';
import type { CrmPipelineService } from '../crm-pipeline-service';
import { AppError, badRequest, forbidden, notFound } from '../errors';
import { checkRateLimit } from '../rate-limit';
import type { InMemoryStore } from '../store';
import {
  assertSafeUrl,
  audit,
  EntitlementService,
  issueSecret,
  resolveSafeTarget,
  type DnsLookupFn,
  type ResolvedAddress,
} from './shared';
import type { IncomingWebhook, IncomingWebhookLog, WebhookDelivery, WebhookSubscription } from './types';

export type WebhookEventCatalogItem = {
  key: string;
  label: string;
  description: string;
  module: string;
};

export type IncomingPermissionCatalogItem = {
  key: string;
  label: string;
  description: string;
  module: string;
  readOnly: boolean;
};

export const WEBHOOK_EVENT_CATALOG: WebhookEventCatalogItem[] = [
  // Leads
  { key: 'CRM.LEAD.CREATED', label: 'Lead created', description: 'Triggered when a new lead is created.', module: 'Leads' },
  { key: 'CRM.LEAD.UPDATED', label: 'Lead updated', description: 'Triggered when lead fields are modified.', module: 'Leads' },
  { key: 'CRM.LEAD.SOFT_DELETED', label: 'Lead deleted', description: 'Triggered when a lead is moved to trash or deleted.', module: 'Leads' },
  { key: 'CRM.LEAD.STAGE_CHANGED', label: 'Lead stage changed', description: 'Triggered when a lead moves to a different stage.', module: 'Leads' },
  { key: 'CRM.LEAD.CONVERTED', label: 'Lead converted', description: 'Triggered when a lead is converted into a contact, company, or deal.', module: 'Leads' },
  { key: 'CRM.LEAD.ASSIGNED', label: 'Lead assigned', description: 'Triggered when a lead responsible user changes.', module: 'Leads' },
  // Deals
  { key: 'CRM.DEAL.CREATED', label: 'Deal created', description: 'Triggered when a new deal is created.', module: 'Deals' },
  { key: 'CRM.DEAL.UPDATED', label: 'Deal updated', description: 'Triggered when deal fields or value change.', module: 'Deals' },
  { key: 'CRM.DEAL.SOFT_DELETED', label: 'Deal deleted', description: 'Triggered when a deal is moved to trash or deleted.', module: 'Deals' },
  { key: 'CRM.DEAL.STAGE_CHANGED', label: 'Deal stage changed', description: 'Triggered when a deal moves across pipeline stages.', module: 'Deals' },
  { key: 'CRM.DEAL.WON', label: 'Deal won', description: 'Triggered when a deal enters a won stage.', module: 'Deals' },
  { key: 'CRM.DEAL.LOST', label: 'Deal lost', description: 'Triggered when a deal enters a lost stage.', module: 'Deals' },
  { key: 'CRM.DEAL.ASSIGNED', label: 'Deal assigned', description: 'Triggered when a deal responsible user changes.', module: 'Deals' },
  // Contacts
  { key: 'CRM.CONTACT.CREATED', label: 'Contact created', description: 'Triggered when a new contact is created.', module: 'Contacts' },
  { key: 'CRM.CONTACT.UPDATED', label: 'Contact updated', description: 'Triggered when contact details change.', module: 'Contacts' },
  { key: 'CRM.CONTACT.SOFT_DELETED', label: 'Contact deleted', description: 'Triggered when a contact is deleted.', module: 'Contacts' },
  // Companies
  { key: 'CRM.COMPANY.CREATED', label: 'Company created', description: 'Triggered when a new company is created.', module: 'Companies' },
  { key: 'CRM.COMPANY.UPDATED', label: 'Company updated', description: 'Triggered when company details change.', module: 'Companies' },
  { key: 'CRM.COMPANY.SOFT_DELETED', label: 'Company deleted', description: 'Triggered when a company is deleted.', module: 'Companies' },
  // Tasks & Projects
  { key: 'TASK.CREATED', label: 'Task created', description: 'Triggered when a new task is created.', module: 'Tasks' },
  { key: 'TASK.UPDATED', label: 'Task updated', description: 'Triggered when a task is edited.', module: 'Tasks' },
  { key: 'TASK.COMPLETED', label: 'Task completed', description: 'Triggered when a task is marked complete.', module: 'Tasks' },
  { key: 'TASK.DELETED', label: 'Task deleted', description: 'Triggered when a task is deleted.', module: 'Tasks' },
  // Activities & Timeline
  { key: 'ACTIVITY.CREATED', label: 'Activity created', description: 'Triggered when a call, email, or meeting activity is logged.', module: 'Activities' },
  { key: 'ACTIVITY.COMPLETED', label: 'Activity completed', description: 'Triggered when an activity is completed.', module: 'Activities' },
  { key: 'TIMELINE_COMMENT_CREATED', label: 'Timeline comment added', description: 'Triggered when a comment is posted on a CRM record.', module: 'Activities' },
  // Billing & Invoices
  { key: 'BILLING_INVOICE_ISSUED', label: 'Invoice issued', description: 'Triggered when an invoice is issued to a customer.', module: 'Billing & Invoices' },
  { key: 'BILLING_INVOICE_PAID', label: 'Invoice paid', description: 'Triggered when an invoice is paid in full.', module: 'Billing & Invoices' },
  { key: 'PAYMENT_SUCCEEDED', label: 'Payment succeeded', description: 'Triggered when a payment is confirmed.', module: 'Billing & Invoices' },
  // Contact Center & Messaging
  { key: 'CONVERSATION.MESSAGE_RECEIVED', label: 'Message received', description: 'Triggered when an inbound customer message arrives.', module: 'Contact Center' },
  { key: 'CONVERSATION.CREATED', label: 'Conversation created', description: 'Triggered when a new customer conversation opens.', module: 'Contact Center' },
  { key: 'CONVERSATION.CLOSED', label: 'Conversation closed', description: 'Triggered when a customer conversation is closed.', module: 'Contact Center' },
  // Data Quality
  { key: 'CRM_RECORD_MERGED', label: 'Records merged', description: 'Triggered when duplicate CRM records are merged.', module: 'Data Quality' },
  { key: 'DUPLICATE_CANDIDATE_DETECTED', label: 'Duplicate detected', description: 'Triggered when a new duplicate candidate is detected.', module: 'Data Quality' },
];

export const INCOMING_WEBHOOK_PERMISSIONS: IncomingPermissionCatalogItem[] = [
  // Leads
  { key: 'crm.lead.read', label: 'Read leads', description: 'List and fetch leads in this workspace.', module: 'Leads', readOnly: true },
  { key: 'crm.lead.create', label: 'Create leads', description: 'Create new leads in workspace pipelines.', module: 'Leads', readOnly: false },
  { key: 'crm.lead.update', label: 'Update leads', description: 'Modify existing leads in this workspace.', module: 'Leads', readOnly: false },
  { key: 'crm.lead.delete', label: 'Delete leads', description: 'Soft-delete leads in this workspace.', module: 'Leads', readOnly: false },
  { key: 'crm.lead.transition', label: 'Change lead stage', description: 'Move leads between pipeline stages.', module: 'Leads', readOnly: false },
  // Deals
  { key: 'crm.deal.read', label: 'Read deals', description: 'List and fetch deals in this workspace.', module: 'Deals', readOnly: true },
  { key: 'crm.deal.create', label: 'Create deals', description: 'Create new deals in workspace pipelines.', module: 'Deals', readOnly: false },
  { key: 'crm.deal.update', label: 'Update deals', description: 'Modify existing deals in this workspace.', module: 'Deals', readOnly: false },
  { key: 'crm.deal.delete', label: 'Delete deals', description: 'Soft-delete deals in this workspace.', module: 'Deals', readOnly: false },
  { key: 'crm.deal.transition', label: 'Change deal stage', description: 'Move deals between pipeline stages.', module: 'Deals', readOnly: false },
  // Contacts
  { key: 'crm.contact.read', label: 'Read contacts', description: 'List and fetch contacts in this workspace.', module: 'Contacts', readOnly: true },
  { key: 'crm.contact.create', label: 'Create contacts', description: 'Create new contacts in this workspace.', module: 'Contacts', readOnly: false },
  { key: 'crm.contact.update', label: 'Update contacts', description: 'Modify existing contacts in this workspace.', module: 'Contacts', readOnly: false },
  { key: 'crm.contact.delete', label: 'Delete contacts', description: 'Soft-delete contacts in this workspace.', module: 'Contacts', readOnly: false },
  // Companies
  { key: 'crm.company.read', label: 'Read companies', description: 'List and fetch companies in this workspace.', module: 'Companies', readOnly: true },
  { key: 'crm.company.create', label: 'Create companies', description: 'Create new companies in this workspace.', module: 'Companies', readOnly: false },
  { key: 'crm.company.update', label: 'Update companies', description: 'Modify existing companies in this workspace.', module: 'Companies', readOnly: false },
  { key: 'crm.company.delete', label: 'Delete companies', description: 'Soft-delete companies in this workspace.', module: 'Companies', readOnly: false },
  // CRM Wildcards
  { key: 'crm.*.read', label: 'Read all CRM records', description: 'Read-only access across leads, deals, contacts, and companies.', module: 'CRM Presets', readOnly: true },
  // Tasks
  { key: 'task.read', label: 'Read tasks', description: 'List and fetch workspace tasks.', module: 'Tasks', readOnly: true },
  { key: 'task.create', label: 'Create tasks', description: 'Create new tasks assigned in this workspace.', module: 'Tasks', readOnly: false },
  // Activities & Timeline
  { key: 'activity.read', label: 'Read activities', description: 'List CRM activities in this workspace.', module: 'Activities', readOnly: true },
  { key: 'activity.create', label: 'Create activities', description: 'Log new CRM activities.', module: 'Activities', readOnly: false },
  { key: 'timeline.comment', label: 'Add timeline comment', description: 'Post comments onto CRM record timelines.', module: 'Activities', readOnly: false },
];

const ALLOWED_INCOMING_PERMISSIONS = new Set(INCOMING_WEBHOOK_PERMISSIONS.map((p) => p.key));

const ACTION_ALIASES: Record<string, string> = {
  'lead.create': 'crm.lead.create',
  'lead.read': 'crm.lead.read',
  'lead.list': 'crm.lead.read',
  'lead.get': 'crm.lead.read',
  'lead.update': 'crm.lead.update',
  'lead.delete': 'crm.lead.delete',
  'lead.transition': 'crm.lead.transition',
  'deal.create': 'crm.deal.create',
  'deal.read': 'crm.deal.read',
  'deal.list': 'crm.deal.read',
  'deal.get': 'crm.deal.read',
  'deal.update': 'crm.deal.update',
  'deal.delete': 'crm.deal.delete',
  'deal.transition': 'crm.deal.transition',
  'contact.create': 'crm.contact.create',
  'contact.read': 'crm.contact.read',
  'contact.list': 'crm.contact.read',
  'contact.get': 'crm.contact.read',
  'contact.update': 'crm.contact.update',
  'contact.delete': 'crm.contact.delete',
  'company.create': 'crm.company.create',
  'company.read': 'crm.company.read',
  'company.list': 'crm.company.read',
  'company.get': 'crm.company.read',
  'company.update': 'crm.company.update',
  'company.delete': 'crm.company.delete',
  'tasks.create': 'task.create',
  'tasks.read': 'task.read',
  'tasks.list': 'task.read',
  'activities.create': 'activity.create',
  'activities.read': 'activity.read',
};

export type WebhookTransport = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    resolvedAddress?: string;
    resolvedFamily?: 4 | 6;
    resolvedAddresses?: ResolvedAddress[];
  },
) => Promise<{ status: number; body?: string }>;

export const WEBHOOK_DELIVERY_LEASE_MS = 5 * 60_000;

export type WebhookDispatchSummary = {
  claimed: number;
  delivered: number;
  retried: number;
  deadLetter: number;
  skipped: number;
};

export type WebhookDeliveryTicket = {
  deliveryId: string;
  workspaceId: string;
  subscriptionId: string;
  targetUrl: string;
  headers: Record<string, string>;
  body: string;
  signature: string;
  claimToken: string;
};

export type WebhookDispatchOutcome = {
  httpStatus: number;
  error?: string;
  responseBody?: string | null;
  durationMs: number;
  permanentFailure?: boolean;
};

export type WebhookDispatchStateRunner = {
  unit<T>(fn: () => Promise<T> | T): Promise<T>;
  claimDue?: (limit: number, claimToken: string, now: Date, leaseMs: number) => Promise<string[]>;
};

function sealKey(): Buffer {
  const seed = process.env.WEBHOOK_SIGNING_KEY || process.env.JWT_SECRET || 'entertabcrm-webhook-seal-v1';
  return createHash('sha256').update(seed).digest();
}

export function sealWebhookSecret(raw: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sealKey(), iv);
  const encrypted = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function unsealWebhookSecret(sealed: string): string | null {
  if (!sealed) return null;
  if (!sealed.startsWith('enc:v1:')) return sealed;
  const parts = sealed.split(':');
  if (parts.length !== 5) return null;
  try {
    const iv = Buffer.from(parts[2], 'base64url');
    const tag = Buffer.from(parts[3], 'base64url');
    const ciphertext = Buffer.from(parts[4], 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', sealKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export function webhookHasPermission(granted: string[], required: string): boolean {
  for (const grant of granted) {
    if (grant === required) return true;
    if (grant.includes('*')) {
      const escaped = grant.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^.]+');
      if (new RegExp(`^${escaped}$`).test(required)) return true;
    }
  }
  return false;
}

function normalizeIp(ip: string): string {
  const trimmed = ip.trim().toLowerCase();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    value = ((value << 8) | num) >>> 0;
  }
  return value;
}

export function validateIpAllowlist(entries: string[]): string[] {
  const cleaned: string[] = [];
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.includes('/')) {
      const [ip, prefixStr] = entry.split('/');
      const prefix = Number(prefixStr);
      if (ipv4ToInt(ip) === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
        throw badRequest('WEBHOOK_IP_ALLOWLIST_INVALID', `Invalid CIDR entry in IP allowlist: ${entry}`);
      }
      cleaned.push(`${ip}/${prefix}`);
    } else if (ipv4ToInt(entry) !== null || /^[0-9a-fA-F:]+$/.test(entry)) {
      cleaned.push(entry);
    } else {
      throw badRequest('WEBHOOK_IP_ALLOWLIST_INVALID', `Invalid IP address in allowlist: ${entry}`);
    }
  }
  return [...new Set(cleaned)];
}

export function ipMatchesAllowlist(ipAddress: string | null | undefined, allowlist: string[]): boolean {
  if (!allowlist.length) return true;
  if (!ipAddress) return false;
  const ip = normalizeIp(ipAddress);
  const ipInt = ipv4ToInt(ip);
  for (const entry of allowlist) {
    if (entry.includes('/')) {
      if (ipInt === null) continue;
      const [net, prefixStr] = entry.split('/');
      const netInt = ipv4ToInt(net);
      const prefix = Number(prefixStr);
      if (netInt === null) continue;
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      if ((ipInt & mask) === (netInt & mask)) return true;
    } else if (normalizeIp(entry) === ip) {
      return true;
    }
  }
  return false;
}

function sanitizeHeaders(input?: Record<string, string>): Record<string, string> {
  if (!input || typeof input !== 'object') return {};
  const blocked = new Set(['host', 'content-length', 'x-webhook-signature', 'x-webhook-timestamp', 'x-webhook-event', 'x-webhook-delivery']);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    const key = k.trim();
    if (!key || blocked.has(key.toLowerCase())) continue;
    if (typeof v === 'string') out[key] = v.slice(0, 500);
  }
  return out;
}

function sanitizeSummary(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null;
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 20)) {
    if (/secret|token|password|key|authorization/i.test(k)) copy[k] = '[REDACTED]';
    else if (typeof v === 'string') copy[k] = v.slice(0, 200);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) copy[k] = v;
    else if (Array.isArray(v)) copy[k] = `[${v.length} items]`;
    else copy[k] = '{...}';
  }
  return copy;
}

export type WebhookServiceDeps = {
  store: InMemoryStore;
  access: AccessService;
  crmCore: CrmCoreService;
  crmPipeline?: () => CrmPipelineService | undefined;
  tasks?: () => TaskService | undefined;
  activities?: () => ActivityService | undefined;
  timeline?: () => TimelineService | undefined;
  entitlements: EntitlementService;
  transport?: WebhookTransport;
  dnsLookup?: DnsLookupFn;
};

/**
 * Safe HTTPS webhook transport: resolves DNS via resolveSafeTarget (rejecting any private/reserved IP),
 * connects directly to the vetted IP via a pinned lookup function (preventing DNS rebinding),
 * preserves TLS SNI/certificate verification for the original hostname, and refuses 3xx redirects.
 */
export function createSafeWebhookTransport(
  lookup?: DnsLookupFn,
  requestImpl: typeof https.request = https.request,
): WebhookTransport {
  return async (rawUrl, init) => {
    const resolved =
      init.resolvedAddresses?.length && init.resolvedAddress && init.resolvedFamily
        ? {
            url: assertSafeUrl(rawUrl),
            address: init.resolvedAddress,
            family: init.resolvedFamily,
            addresses: init.resolvedAddresses,
          }
        : await resolveSafeTarget(rawUrl, lookup);

    const host = resolved.url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
      if (typeof options === 'object' && options?.all) {
        callback(null, resolved.addresses);
      } else {
        callback(null, resolved.address, resolved.family);
      }
    };

    return new Promise<{ status: number; body?: string }>((resolve, reject) => {
      const bodyBuf = Buffer.from(init.body, 'utf8');
      const headers: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(init.headers)) {
        const lower = k.toLowerCase();
        if (lower === 'host' || lower === 'content-length') continue;
        headers[k] = v;
      }
      headers.host = resolved.url.host;
      headers['content-length'] = bodyBuf.byteLength;

      const req = requestImpl(
        {
          protocol: 'https:',
          hostname: host,
          port: resolved.url.port ? Number(resolved.url.port) : 443,
          path: `${resolved.url.pathname}${resolved.url.search}`,
          method: init.method,
          headers,
          lookup: pinnedLookup,
          servername: isIP(host) ? undefined : host,
          signal: AbortSignal.timeout(5000),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          // Equivalent to fetch(..., { redirect: 'error' }): never follow 3xx redirects.
          if (status >= 300 && status < 400) {
            res.resume();
            reject(
              new AppError(
                'WEBHOOK_REDIRECT_FORBIDDEN',
                `Webhook target responded with a disallowed redirect (HTTP ${status}).`,
                400,
              ),
            );
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          const maxBody = 2000;
          res.on('data', (chunk: Buffer) => {
            if (total < maxBody) {
              const slice = chunk.subarray(0, maxBody - total);
              chunks.push(slice);
              total += slice.length;
            }
          });
          res.on('end', () => {
            resolve({ status, body: Buffer.concat(chunks).toString('utf8').slice(0, maxBody) });
          });
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(bodyBuf);
    });
  };
}

export class WebhookService {
  private readonly secretVault = new Map<string, string>();
  private transport: WebhookTransport;
  private usingDefaultTransport: boolean;
  private dnsLookup?: DnsLookupFn;

  constructor(private readonly deps: WebhookServiceDeps) {
    this.dnsLookup = deps.dnsLookup;
    this.usingDefaultTransport = !deps.transport;
    this.transport = deps.transport ?? createSafeWebhookTransport(deps.dnsLookup);
  }

  setTransport(transport: WebhookTransport) {
    this.transport = transport;
    this.usingDefaultTransport = false;
  }

  setDnsLookup(lookup?: DnsLookupFn) {
    this.dnsLookup = lookup;
    if (this.usingDefaultTransport) {
      this.transport = createSafeWebhookTransport(lookup);
    }
  }

  private get store() {
    return this.deps.store;
  }

  private get access() {
    return this.deps.access;
  }

  // ---- Catalogs ------------------------------------------------------------------------------------------------------

  eventCatalog() {
    const groups = new Map<string, WebhookEventCatalogItem[]>();
    for (const item of WEBHOOK_EVENT_CATALOG) {
      groups.set(item.module, [...(groups.get(item.module) ?? []), item]);
    }
    return {
      events: WEBHOOK_EVENT_CATALOG,
      groups: [...groups.entries()].map(([module, items]) => ({ module, items })),
    };
  }

  permissionCatalog() {
    const groups = new Map<string, IncomingPermissionCatalogItem[]>();
    for (const item of INCOMING_WEBHOOK_PERMISSIONS) {
      groups.set(item.module, [...(groups.get(item.module) ?? []), item]);
    }
    return {
      permissions: INCOMING_WEBHOOK_PERMISSIONS,
      groups: [...groups.entries()].map(([module, items]) => ({ module, items })),
    };
  }

  // ---- Outgoing Webhooks ---------------------------------------------------------------------------------------------

  safeOutgoing(row: WebhookSubscription) {
    const { secretHash: _sh, signingSecret: _ss, ...safe } = row;
    const deliveries = this.store.state.webhookDeliveries.filter(
      (d) => d.workspaceId === row.workspaceId && d.subscriptionId === row.id,
    );
    const deliveredCount = deliveries.filter((d) => d.status === 'DELIVERED').length;
    const failedCount = deliveries.filter((d) => d.status === 'DEAD_LETTER' || d.status === 'RETRY_WAIT').length;
    return {
      ...safe,
      kind: 'OUTGOING' as const,
      deliveryCount: deliveries.length,
      deliveredCount,
      failedCount,
    };
  }

  listOutgoing(actor: ActorContext) {
    this.access.requireScope(actor, 'webhook.read');
    return this.store.state.webhookSubscriptions
      .filter((x) => x.workspaceId === actor.workspaceId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((x) => this.safeOutgoing(x));
  }

  getOutgoing(actor: ActorContext, id: string) {
    this.access.requireScope(actor, 'webhook.read');
    const row = this.outgoingFor(actor.workspaceId, id);
    const deliveries = this.store.state.webhookDeliveries
      .filter((x) => x.workspaceId === actor.workspaceId && x.subscriptionId === row.id)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, 50);
    return { ...this.safeOutgoing(row), deliveries };
  }

  createOutgoing(
    actor: ActorContext,
    input: {
      name: string;
      description?: string | null;
      targetUrl: string;
      eventTypes: string[];
      headers?: Record<string, string>;
    },
  ) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const name = String(input.name ?? '').trim();
    if (!name) throw badRequest('WEBHOOK_NAME_REQUIRED', 'Webhook name is required.');
    assertSafeUrl(input.targetUrl);
    const eventTypes = [...new Set((input.eventTypes ?? []).map((e) => String(e).trim()).filter(Boolean))];
    if (!eventTypes.length) throw badRequest('WEBHOOK_EVENTS_REQUIRED', 'At least one event type must be subscribed.');
    this.deps.entitlements.requireWithinLimit(
      actor.workspaceId,
      'webhooks.max_subscriptions',
      this.store.state.webhookSubscriptions.filter((x) => x.workspaceId === actor.workspaceId && x.status === 'ACTIVE').length,
    );
    const secret = issueSecret('whsec');
    const now = new Date();
    const row: WebhookSubscription = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      name,
      description: input.description ? String(input.description).trim().slice(0, 500) : null,
      targetUrl: input.targetUrl.trim(),
      secretHash: secret.hash,
      secretPrefix: secret.prefix,
      signingSecret: sealWebhookSecret(secret.raw),
      eventTypes,
      headers: sanitizeHeaders(input.headers),
      status: 'ACTIVE',
      schemaVersion: 1,
      createdBy: actor.user.id,
      createdAt: now,
      updatedAt: now,
      lastTriggeredAt: null,
      lastStatus: null,
      failureCount: 0,
    };
    this.secretVault.set(`webhook:${row.id}`, secret.raw);
    this.store.state.webhookSubscriptions.push(row);
    const safe = this.safeOutgoing(row);
    audit(this.store, actor, 'WEBHOOK_SUBSCRIPTION.CREATED', 'WebhookSubscription', row.id, null, {
      ...safe,
      secret: secret.raw,
    });
    return { subscription: safe, webhook: safe, secret: secret.raw };
  }

  updateOutgoing(
    actor: ActorContext,
    id: string,
    input: {
      name?: string;
      description?: string | null;
      targetUrl?: string;
      eventTypes?: string[];
      headers?: Record<string, string>;
    },
  ) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const row = this.outgoingFor(actor.workspaceId, id);
    const before = this.safeOutgoing(row);
    if (input.name !== undefined) {
      const name = String(input.name).trim();
      if (!name) throw badRequest('WEBHOOK_NAME_REQUIRED', 'Webhook name is required.');
      row.name = name;
    }
    if (input.description !== undefined) {
      row.description = input.description ? String(input.description).trim().slice(0, 500) : null;
    }
    if (input.targetUrl !== undefined) {
      assertSafeUrl(input.targetUrl);
      row.targetUrl = input.targetUrl.trim();
    }
    if (input.eventTypes !== undefined) {
      const events = [...new Set(input.eventTypes.map((e) => String(e).trim()).filter(Boolean))];
      if (!events.length) throw badRequest('WEBHOOK_EVENTS_REQUIRED', 'At least one event type must be subscribed.');
      row.eventTypes = events;
    }
    if (input.headers !== undefined) {
      row.headers = sanitizeHeaders(input.headers);
    }
    row.updatedAt = new Date();
    const after = this.safeOutgoing(row);
    audit(this.store, actor, 'WEBHOOK_SUBSCRIPTION.UPDATED', 'WebhookSubscription', row.id, before, after);
    return after;
  }

  pauseOutgoing(actor: ActorContext, id: string) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const row = this.outgoingFor(actor.workspaceId, id);
    const before = { status: row.status };
    row.status = 'PAUSED';
    row.updatedAt = new Date();
    audit(this.store, actor, 'WEBHOOK_SUBSCRIPTION.PAUSED', 'WebhookSubscription', row.id, before, { status: row.status });
    return this.safeOutgoing(row);
  }

  resumeOutgoing(actor: ActorContext, id: string) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const row = this.outgoingFor(actor.workspaceId, id);
    const before = { status: row.status };
    row.status = 'ACTIVE';
    row.updatedAt = new Date();
    audit(this.store, actor, 'WEBHOOK_SUBSCRIPTION.RESUMED', 'WebhookSubscription', row.id, before, { status: row.status });
    return this.safeOutgoing(row);
  }

  deleteOutgoing(actor: ActorContext, id: string) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const row = this.outgoingFor(actor.workspaceId, id);
    const snapshot = this.safeOutgoing(row);
    this.store.state.webhookSubscriptions = this.store.state.webhookSubscriptions.filter((x) => x.id !== row.id);
    this.secretVault.delete(`webhook:${row.id}`);
    audit(this.store, actor, 'WEBHOOK_SUBSCRIPTION.DELETED', 'WebhookSubscription', row.id, snapshot, null);
    return { id: row.id, deleted: true };
  }

  rotateOutgoingSecret(actor: ActorContext, id: string) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const row = this.outgoingFor(actor.workspaceId, id);
    const secret = issueSecret('whsec');
    row.secretHash = secret.hash;
    row.secretPrefix = secret.prefix;
    row.signingSecret = sealWebhookSecret(secret.raw);
    row.updatedAt = new Date();
    this.secretVault.set(`webhook:${row.id}`, secret.raw);
    const safe = this.safeOutgoing(row);
    audit(this.store, actor, 'WEBHOOK_SUBSCRIPTION.SECRET_ROTATED', 'WebhookSubscription', row.id, null, {
      secretPrefix: row.secretPrefix,
      secret: secret.raw,
    });
    return { subscription: safe, webhook: safe, secret: secret.raw };
  }

  private resolveSigningSecret(subscriptionId: string): string {
    const cached = this.secretVault.get(`webhook:${subscriptionId}`);
    if (cached) return cached;
    const row = this.store.state.webhookSubscriptions.find((x) => x.id === subscriptionId);
    const unsealed = row?.signingSecret ? unsealWebhookSecret(row.signingSecret) : null;
    if (unsealed) {
      this.secretVault.set(`webhook:${subscriptionId}`, unsealed);
      return unsealed;
    }
    throw new AppError('WEBHOOK_SECRET_UNAVAILABLE', 'Webhook signing key is unavailable.', 503);
  }

  signWebhook(subscriptionId: string, timestamp: string, body: string) {
    const secret = this.resolveSigningSecret(subscriptionId);
    return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  }

  verifyWebhookSignature(secret: string, timestamp: string, body: string, signature: string) {
    const expected = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
    const expectedBuf = Buffer.from(expected, 'utf8');
    const actualBuf = Buffer.from(signature, 'utf8');
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      throw new AppError('WEBHOOK_SIGNATURE_INVALID', 'Webhook signature is invalid.', 401);
    }
    return true;
  }

  queueWebhook(workspaceId: string, subscriptionId: string, eventId: string, body: string, eventType = '', isTest = false) {
    const existing = this.store.state.webhookDeliveries.find(
      (x) => x.workspaceId === workspaceId && x.subscriptionId === subscriptionId && x.eventId === eventId && !x.originalDeliveryId,
    );
    if (existing) return existing;
    const row: WebhookDelivery = {
      id: this.store.id(),
      workspaceId,
      subscriptionId,
      eventId,
      eventType,
      originalDeliveryId: null,
      status: 'PENDING',
      claimToken: null,
      leaseExpiresAt: null,
      attemptCount: 0,
      maxAttempts: 5,
      nextAttemptAt: new Date(),
      body,
      signature: null,
      lastHttpStatus: null,
      lastError: null,
      responseBody: null,
      durationMs: null,
      isTest,
      createdAt: new Date(),
      deliveredAt: null,
    };
    this.store.state.webhookDeliveries.push(row);
    return row;
  }

  recordWebhookAttempt(
    id: string,
    status: number,
    error?: string,
    responseBody?: string | null,
    durationMs?: number | null,
    options?: { now?: Date; permanentFailure?: boolean },
  ) {
    const row = this.store.state.webhookDeliveries.find((x) => x.id === id);
    if (!row) throw notFound('Webhook delivery');
    const now = options?.now ?? new Date();
    row.attemptCount += 1;
    row.claimToken = null;
    row.leaseExpiresAt = null;
    row.lastHttpStatus = status;
    row.lastError = error ?? null;
    row.responseBody = responseBody ? responseBody.slice(0, 2000) : null;
    row.durationMs = durationMs ?? null;
    const sub = this.store.state.webhookSubscriptions.find((x) => x.id === row.subscriptionId);
    if (sub) {
      sub.lastTriggeredAt = now;
      sub.lastStatus = status;
    }
    if (status >= 200 && status < 300) {
      row.status = 'DELIVERED';
      row.deliveredAt = now;
      if (sub) sub.failureCount = 0;
    } else if (
      options?.permanentFailure ||
      row.attemptCount >= row.maxAttempts ||
      (status >= 400 && status < 500 && status !== 408 && status !== 429)
    ) {
      row.status = 'DEAD_LETTER';
      if (sub) sub.failureCount += 1;
    } else {
      row.status = 'RETRY_WAIT';
      row.nextAttemptAt = new Date(now.getTime() + 1000 * 2 ** (row.attemptCount - 1));
      if (sub) sub.failureCount += 1;
    }
    return row;
  }

  private async verifyAndResolveTarget(targetUrl: string) {
    assertSafeUrl(targetUrl);
    if (this.usingDefaultTransport || this.dnsLookup) {
      return resolveSafeTarget(targetUrl, this.dnsLookup);
    }
    return null;
  }

  private async executeSignedRequest(
    targetUrl: string,
    headers: Record<string, string>,
    body: string,
    preResolved?: Awaited<ReturnType<typeof resolveSafeTarget>> | null,
  ): Promise<{ status: number; body?: string }> {
    const resolved = preResolved !== undefined ? preResolved : await this.verifyAndResolveTarget(targetUrl);
    return this.transport(targetUrl, {
      method: 'POST',
      headers,
      body,
      resolvedAddress: resolved?.address,
      resolvedFamily: resolved?.family,
      resolvedAddresses: resolved?.addresses,
    });
  }

  async dispatchDelivery(deliveryId: string): Promise<WebhookDelivery> {
    const delivery = this.store.state.webhookDeliveries.find((x) => x.id === deliveryId);
    if (!delivery) throw notFound('Webhook delivery');
    const sub = this.store.state.webhookSubscriptions.find(
      (x) => x.id === delivery.subscriptionId && x.workspaceId === delivery.workspaceId,
    );
    if (!sub) throw notFound('Webhook subscription');
    const resolved = await this.verifyAndResolveTarget(sub.targetUrl);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const sig = this.signWebhook(sub.id, timestamp, delivery.body);
    delivery.signature = `t=${timestamp},v1=${sig}`;
    delivery.status = 'DELIVERING';
    const start = Date.now();
    try {
      const res = await this.executeSignedRequest(
        sub.targetUrl,
        {
          ...sub.headers,
          'content-type': 'application/json',
          'x-webhook-id': sub.id,
          'x-webhook-delivery': delivery.id,
          'x-webhook-event': delivery.eventType || 'WEBHOOK.EVENT',
          'x-webhook-timestamp': timestamp,
          'x-webhook-signature': `t=${timestamp},v1=${sig}`,
        },
        delivery.body,
        resolved,
      );
      const durationMs = Date.now() - start;
      const errMsg = res.status >= 200 && res.status < 300 ? undefined : `Target responded with HTTP ${res.status}`;
      return this.recordWebhookAttempt(delivery.id, res.status, errMsg, res.body ?? null, durationMs);
    } catch (error) {
      const durationMs = Date.now() - start;
      const msg = error instanceof Error ? error.message : 'Network error delivering webhook';
      const permanentFailure =
        error instanceof AppError &&
        ['WEBHOOK_TARGET_FORBIDDEN', 'WEBHOOK_TARGET_INVALID', 'WEBHOOK_REDIRECT_FORBIDDEN'].includes(error.code);
      return this.recordWebhookAttempt(delivery.id, 0, msg, null, durationMs, { permanentFailure });
    }
  }

  /**
   * Claims due deliveries (PENDING, RETRY_WAIT with nextAttemptAt <= now, or DELIVERING with expired lease)
   * for ACTIVE subscriptions only, acquiring a time-bounded lease so competing workers cannot double-send.
   */
  claimDueDeliveries(
    limit = 25,
    claimToken: string = randomUUID(),
    now = new Date(),
    leaseMs = WEBHOOK_DELIVERY_LEASE_MS,
  ): string[] {
    const activeSubs = new Set(
      this.store.state.webhookSubscriptions
        .filter((s) => s.status === 'ACTIVE')
        .map((s) => `${s.workspaceId}:${s.id}`),
    );
    const nowMs = now.getTime();
    const due = this.store.state.webhookDeliveries
      .filter((d) => {
        if (!activeSubs.has(`${d.workspaceId}:${d.subscriptionId}`)) return false;
        if (d.status === 'PENDING') return true;
        if (d.status === 'RETRY_WAIT') return new Date(d.nextAttemptAt).getTime() <= nowMs;
        if (d.status === 'DELIVERING') {
          return !d.leaseExpiresAt || new Date(d.leaseExpiresAt).getTime() <= nowMs;
        }
        return false;
      })
      .sort(
        (a, b) =>
          new Date(a.nextAttemptAt).getTime() - new Date(b.nextAttemptAt).getTime() ||
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() ||
          a.id.localeCompare(b.id),
      )
      .slice(0, limit);

    const leaseExpiresAt = new Date(nowMs + leaseMs);
    for (const row of due) {
      row.status = 'DELIVERING';
      row.claimToken = claimToken;
      row.leaseExpiresAt = leaseExpiresAt;
    }
    return due.map((row) => row.id);
  }

  /** Prepares a claimed delivery for out-of-transaction HTTP dispatch while verifying lease and subscription status. */
  prepareClaimedDelivery(deliveryId: string, claimToken: string, now = new Date()): WebhookDeliveryTicket | null {
    const delivery = this.store.state.webhookDeliveries.find((x) => x.id === deliveryId);
    if (!delivery || delivery.status !== 'DELIVERING' || delivery.claimToken !== claimToken) return null;
    if (!delivery.leaseExpiresAt || new Date(delivery.leaseExpiresAt).getTime() <= now.getTime()) return null;
    const sub = this.store.state.webhookSubscriptions.find(
      (x) => x.id === delivery.subscriptionId && x.workspaceId === delivery.workspaceId,
    );
    if (!sub) {
      delivery.status = 'CANCELLED';
      delivery.claimToken = null;
      delivery.leaseExpiresAt = null;
      delivery.lastError = 'Webhook subscription was deleted.';
      return null;
    }
    if (sub.status !== 'ACTIVE') {
      delivery.status = delivery.attemptCount > 0 ? 'RETRY_WAIT' : 'PENDING';
      delivery.claimToken = null;
      delivery.leaseExpiresAt = null;
      return null;
    }
    const timestamp = String(Math.floor(now.getTime() / 1000));
    const sig = this.signWebhook(sub.id, timestamp, delivery.body);
    const signature = `t=${timestamp},v1=${sig}`;
    return {
      deliveryId: delivery.id,
      workspaceId: delivery.workspaceId,
      subscriptionId: sub.id,
      targetUrl: sub.targetUrl,
      headers: {
        ...sub.headers,
        'content-type': 'application/json',
        'x-webhook-id': sub.id,
        'x-webhook-delivery': delivery.id,
        'x-webhook-event': delivery.eventType || 'WEBHOOK.EVENT',
        'x-webhook-timestamp': timestamp,
        'x-webhook-signature': signature,
      },
      body: delivery.body,
      signature,
      claimToken,
    };
  }

  /** Performs DNS verification and HTTP delivery outside any database transaction. */
  async deliverTicket(ticket: WebhookDeliveryTicket): Promise<WebhookDispatchOutcome> {
    const start = Date.now();
    try {
      const res = await this.executeSignedRequest(ticket.targetUrl, ticket.headers, ticket.body);
      const durationMs = Date.now() - start;
      const error = res.status >= 200 && res.status < 300 ? undefined : `Target responded with HTTP ${res.status}`;
      return { httpStatus: res.status, error, responseBody: res.body ?? null, durationMs };
    } catch (error) {
      const durationMs = Date.now() - start;
      const msg = error instanceof Error ? error.message : 'Network error delivering webhook';
      const permanentFailure =
        error instanceof AppError &&
        ['WEBHOOK_TARGET_FORBIDDEN', 'WEBHOOK_TARGET_INVALID', 'WEBHOOK_REDIRECT_FORBIDDEN'].includes(error.code);
      return { httpStatus: 0, error: msg, responseBody: null, durationMs, permanentFailure };
    }
  }

  /** Commits a delivery attempt result if and only if the caller still holds the active claim token. */
  completeClaimedDelivery(
    ticket: WebhookDeliveryTicket,
    outcome: WebhookDispatchOutcome,
    now = new Date(),
  ): WebhookDelivery | null {
    const delivery = this.store.state.webhookDeliveries.find(
      (x) => x.id === ticket.deliveryId && x.workspaceId === ticket.workspaceId,
    );
    if (!delivery || delivery.status !== 'DELIVERING' || delivery.claimToken !== ticket.claimToken) {
      return null;
    }
    delivery.signature = ticket.signature;
    return this.recordWebhookAttempt(
      delivery.id,
      outcome.httpStatus,
      outcome.error,
      outcome.responseBody ?? null,
      outcome.durationMs,
      { now, permanentFailure: outcome.permanentFailure },
    );
  }

  /**
   * Claims and dispatches due outgoing webhook deliveries in bounded waves.
   * Each delivery's HTTP I/O runs outside the state transaction; results are persisted under the claim lease fence.
   */
  async dispatchDueDeliveries(
    options: {
      limit?: number;
      now?: Date;
      claimToken?: string;
      leaseMs?: number;
      ingest?: boolean;
      state?: WebhookDispatchStateRunner;
    } = {},
  ): Promise<WebhookDispatchSummary> {
    const limit = options.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw badRequest('VALIDATION_ERROR', 'limit must be an integer between 1 and 100.');
    }
    const leaseMs = options.leaseMs ?? WEBHOOK_DELIVERY_LEASE_MS;
    const claimToken = options.claimToken ?? randomUUID();
    const state: WebhookDispatchStateRunner = options.state ?? { unit: async (fn) => fn() };

    if (options.ingest) {
      await state.unit(() => this.ingestPendingOutboxEvents());
    }

    const summary: WebhookDispatchSummary = { claimed: 0, delivered: 0, retried: 0, deadLetter: 0, skipped: 0 };
    while (summary.claimed < limit) {
      const batchLimit = Math.min(5, limit - summary.claimed);
      const claimAt = options.now ?? new Date();
      const ids = state.claimDue
        ? await state.claimDue(batchLimit, claimToken, claimAt, leaseMs)
        : await state.unit(() => this.claimDueDeliveries(batchLimit, claimToken, claimAt, leaseMs));
      if (!ids.length) break;
      summary.claimed += ids.length;
      await Promise.all(
        ids.map(async (id) => {
          try {
            const ticket = await state.unit(() => this.prepareClaimedDelivery(id, claimToken, options.now ?? new Date()));
            if (!ticket) {
              summary.skipped += 1;
              return;
            }
            const outcome = await this.deliverTicket(ticket);
            const saved = await state.unit(() =>
              this.completeClaimedDelivery(ticket, outcome, options.now ?? new Date()),
            );
            if (!saved) {
              summary.skipped += 1;
              return;
            }
            if (saved.status === 'DELIVERED') summary.delivered += 1;
            else if (saved.status === 'DEAD_LETTER') summary.deadLetter += 1;
            else summary.retried += 1;
          } catch {
            // Unexpected failure leaves the lease to expire so another worker can recover the delivery.
            summary.skipped += 1;
          }
        }),
      );
    }
    return summary;
  }

  /** Convenience worker tick that optionally ingests pending outbox events and dispatches due deliveries. */
  async tickDeliveries(options: { limit?: number; now?: Date; claimToken?: string; leaseMs?: number; ingest?: boolean } = {}) {
    return this.dispatchDueDeliveries(options);
  }

  async sendTestEvent(actor: ActorContext, id: string, eventType = 'WEBHOOK.TEST') {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const sub = this.outgoingFor(actor.workspaceId, id);
    assertSafeUrl(sub.targetUrl);
    const eventId = `test_${this.store.id()}`;
    const body = JSON.stringify({
      id: eventId,
      eventType,
      workspaceId: actor.workspaceId,
      occurredAt: new Date().toISOString(),
      test: true,
      data: {
        subscriptionId: sub.id,
        subscriptionName: sub.name,
        triggeredBy: actor.user.email,
      },
    });
    const delivery = this.queueWebhook(actor.workspaceId, sub.id, eventId, body, eventType, true);
    const result = await this.dispatchDelivery(delivery.id);
    audit(this.store, actor, 'WEBHOOK_SUBSCRIPTION.TESTED', 'WebhookSubscription', sub.id, null, {
      deliveryId: result.id,
      status: result.status,
      httpStatus: result.lastHttpStatus,
    });
    return result;
  }

  listDeliveries(actor: ActorContext, filter?: { subscriptionId?: string; status?: string }) {
    this.access.requireScope(actor, 'webhook.read');
    return this.store.state.webhookDeliveries
      .filter((x) => x.workspaceId === actor.workspaceId)
      .filter((x) => !filter?.subscriptionId || x.subscriptionId === filter.subscriptionId)
      .filter((x) => !filter?.status || x.status === filter.status)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, 100);
  }

  replayWebhook(actor: ActorContext, id: string) {
    if (!this.access.scopeFor(actor, 'webhook.replay')) {
      this.access.requireScope(actor, 'webhook.manage');
    }
    const original = this.store.state.webhookDeliveries.find((x) => x.id === id && x.workspaceId === actor.workspaceId);
    if (!original || !['DEAD_LETTER', 'RETRY_WAIT'].includes(original.status)) {
      throw new AppError('WEBHOOK_DELIVERY_NOT_REPLAYABLE', 'Webhook delivery cannot be replayed.', 409);
    }
    const row: WebhookDelivery = {
      ...original,
      id: this.store.id(),
      originalDeliveryId: original.id,
      status: 'PENDING',
      claimToken: null,
      leaseExpiresAt: null,
      attemptCount: 0,
      nextAttemptAt: new Date(),
      signature: null,
      lastHttpStatus: null,
      lastError: null,
      responseBody: null,
      durationMs: null,
      deliveredAt: null,
      createdAt: new Date(),
    };
    this.store.state.webhookDeliveries.push(row);
    audit(this.store, actor, 'WEBHOOK_DELIVERY.REPLAYED', 'WebhookDelivery', row.id, null, {
      originalDeliveryId: original.id,
      subscriptionId: row.subscriptionId,
    });
    return row;
  }

  /** Queues deliveries for newly emitted outbox events matching active outgoing subscriptions. */
  ingestPendingOutboxEvents() {
    const subs = this.store.state.webhookSubscriptions.filter((s) => s.status === 'ACTIVE');
    if (!subs.length) return 0;
    let queued = 0;
    for (const event of this.store.state.outboxEvents) {
      const matching = subs.filter(
        (s) => s.workspaceId === event.workspaceId && (s.eventTypes.includes(event.eventType) || s.eventTypes.includes('*')),
      );
      if (!matching.length) continue;
      for (const sub of matching) {
        const already = this.store.state.webhookDeliveries.some(
          (d) => d.workspaceId === event.workspaceId && d.subscriptionId === sub.id && d.eventId === event.id && !d.originalDeliveryId,
        );
        if (already) continue;
        const body = JSON.stringify({
          id: event.id,
          eventType: event.eventType,
          entityType: event.entityType,
          entityId: event.entityId,
          workspaceId: event.workspaceId,
          occurredAt: event.occurredAt,
          payload: event.payload,
        });
        this.queueWebhook(event.workspaceId, sub.id, event.id, body, event.eventType, false);
        queued += 1;
      }
    }
    return queued;
  }

  private outgoingFor(workspaceId: string, id: string): WebhookSubscription {
    const row = this.store.state.webhookSubscriptions.find((x) => x.id === id && x.workspaceId === workspaceId);
    if (!row) throw notFound('Webhook subscription');
    return row;
  }

  // ---- Incoming Webhooks ---------------------------------------------------------------------------------------------

  safeIncoming(row: IncomingWebhook) {
    const { tokenHash: _th, ...safe } = row;
    const actingUser = this.store.state.users.find((u) => u.id === row.actingUserId);
    const logs = this.store.state.incomingWebhookLogs.filter(
      (l) => l.workspaceId === row.workspaceId && l.webhookId === row.id,
    );
    const deniedCount = logs.filter((l) => l.outcome === 'DENIED' || l.outcome === 'IP_DENIED' || l.outcome === 'RATE_LIMITED').length;
    return {
      ...safe,
      kind: 'INCOMING' as const,
      maskedUrl: `/api/v1/webhooks/in/${row.tokenPrefix}••••••••`,
      actingUserName: actingUser ? `${actingUser.firstName} ${actingUser.lastName}`.trim() || actingUser.email : null,
      actingUserEmail: actingUser?.email ?? null,
      logCount: logs.length,
      deniedCount,
      isExpired: Boolean(row.expiresAt && new Date(row.expiresAt) <= new Date()),
    };
  }

  listIncoming(actor: ActorContext) {
    this.access.requireScope(actor, 'webhook.read');
    return this.store.state.incomingWebhooks
      .filter((x) => x.workspaceId === actor.workspaceId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((x) => this.safeIncoming(x));
  }

  getIncoming(actor: ActorContext, id: string) {
    this.access.requireScope(actor, 'webhook.read');
    const row = this.incomingFor(actor.workspaceId, id);
    const logs = this.store.state.incomingWebhookLogs
      .filter((x) => x.workspaceId === actor.workspaceId && x.webhookId === row.id)
      .sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime())
      .slice(0, 50);
    return { ...this.safeIncoming(row), logs };
  }

  private validateIncomingPermissions(permissions: string[]): string[] {
    const unique = [...new Set((permissions ?? []).map((p) => String(p).trim()).filter(Boolean))];
    if (!unique.length) {
      throw badRequest('WEBHOOK_PERMISSIONS_REQUIRED', 'Select at least one permission for an incoming webhook.');
    }
    const invalid = unique.filter((p) => !ALLOWED_INCOMING_PERMISSIONS.has(p));
    if (invalid.length) {
      throw badRequest('WEBHOOK_PERMISSION_INVALID', `Unsupported incoming webhook permission(s): ${invalid.join(', ')}`);
    }
    return unique;
  }

  private resolveActingUser(workspaceId: string, actingUserId?: string | null, fallbackUserId?: string): string {
    const id = actingUserId || fallbackUserId;
    if (!id || !this.access.isActiveMember(workspaceId, id)) {
      throw badRequest('WEBHOOK_ACTING_USER_INVALID', 'Acting user must be an active member of this workspace.');
    }
    return id;
  }

  private expandIncomingPermissions(permissions: string[]): string[] {
    const concrete = INCOMING_WEBHOOK_PERMISSIONS.map((p) => p.key).filter((k) => !k.includes('*'));
    const expanded: string[] = [];
    for (const perm of permissions) {
      if (perm.includes('*')) {
        for (const key of concrete) {
          if (webhookHasPermission([perm], key) && !expanded.includes(key)) {
            expanded.push(key);
          }
        }
      } else if (!expanded.includes(perm)) {
        expanded.push(perm);
      }
    }
    return expanded;
  }

  /**
   * Prevents privilege escalation via incoming webhooks: every requested permission (including wildcard expansions)
   * must be held in the workspace by BOTH the admin making the change and the chosen acting user.
   */
  private assertIncomingPermissionsAllowed(actor: ActorContext, actingUserId: string, permissions: string[]) {
    const actingUser = this.store.state.users.find((u) => u.id === actingUserId && !u.isDeleted);
    if (!actingUser || !this.access.isActiveMember(actor.workspaceId, actingUser.id)) {
      throw badRequest('WEBHOOK_ACTING_USER_INVALID', 'Acting user must be an active member of this workspace.');
    }
    const actingActor = this.access.actor(actingUser, actor.workspaceId);
    const expanded = this.expandIncomingPermissions(permissions);
    for (const perm of expanded) {
      if (!this.access.scopeFor(actor, perm)) {
        throw forbidden(
          `Cannot grant incoming webhook permission '${perm}' because you do not hold '${perm}' in this workspace.`,
        );
      }
      if (!this.access.scopeFor(actingActor, perm)) {
        throw forbidden(
          `Cannot grant incoming webhook permission '${perm}' because the acting user does not hold '${perm}' in this workspace.`,
        );
      }
    }
  }

  private parseExpiry(value?: string | Date | null): Date | null {
    if (value === undefined || value === null || value === '') return null;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) throw badRequest('WEBHOOK_EXPIRY_INVALID', 'Expiry date is invalid.');
    return date;
  }

  createIncoming(
    actor: ActorContext,
    input: {
      name: string;
      description?: string | null;
      permissions: string[];
      actingUserId?: string | null;
      ipAllowlist?: string[];
      expiresAt?: string | Date | null;
      rateLimitPerMinute?: number;
    },
  ) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const name = String(input.name ?? '').trim();
    if (!name) throw badRequest('WEBHOOK_NAME_REQUIRED', 'Webhook name is required.');
    const permissions = this.validateIncomingPermissions(input.permissions);
    const actingUserId = this.resolveActingUser(actor.workspaceId, input.actingUserId, actor.user.id);
    this.assertIncomingPermissionsAllowed(actor, actingUserId, permissions);
    const ipAllowlist = validateIpAllowlist(input.ipAllowlist ?? []);
    const expiresAt = this.parseExpiry(input.expiresAt);
    const rateLimitPerMinute = Math.min(Math.max(Number(input.rateLimitPerMinute ?? 60) || 60, 1), 1000);
    const token = issueSecret('whin');
    const now = new Date();
    const row: IncomingWebhook = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      name,
      description: input.description ? String(input.description).trim().slice(0, 500) : null,
      tokenPrefix: token.prefix,
      tokenHash: token.hash,
      permissions,
      actingUserId,
      status: 'ACTIVE',
      ipAllowlist,
      expiresAt,
      rateLimitPerMinute,
      createdBy: actor.user.id,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null,
      requestCount: 0,
    };
    this.store.state.incomingWebhooks.push(row);
    const safe = this.safeIncoming(row);
    audit(this.store, actor, 'INCOMING_WEBHOOK.CREATED', 'IncomingWebhook', row.id, null, {
      ...safe,
      token: token.raw,
    });
    return {
      webhook: safe,
      token: token.raw,
      url: `/api/v1/webhooks/in/${token.raw}`,
    };
  }

  updateIncoming(
    actor: ActorContext,
    id: string,
    input: {
      name?: string;
      description?: string | null;
      permissions?: string[];
      actingUserId?: string;
      ipAllowlist?: string[];
      expiresAt?: string | Date | null;
      rateLimitPerMinute?: number;
    },
  ) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const row = this.incomingFor(actor.workspaceId, id);
    const before = this.safeIncoming(row);

    const nextName = input.name !== undefined ? String(input.name).trim() : row.name;
    if (!nextName) throw badRequest('WEBHOOK_NAME_REQUIRED', 'Webhook name is required.');
    const nextDescription =
      input.description !== undefined
        ? input.description
          ? String(input.description).trim().slice(0, 500)
          : null
        : row.description;
    const nextPermissions =
      input.permissions !== undefined ? this.validateIncomingPermissions(input.permissions) : row.permissions;
    const nextActingUserId =
      input.actingUserId !== undefined ? this.resolveActingUser(actor.workspaceId, input.actingUserId) : row.actingUserId;
    if (input.permissions !== undefined || input.actingUserId !== undefined) {
      this.assertIncomingPermissionsAllowed(actor, nextActingUserId, nextPermissions);
    }
    const nextIpAllowlist = input.ipAllowlist !== undefined ? validateIpAllowlist(input.ipAllowlist) : row.ipAllowlist;
    const nextExpiresAt = input.expiresAt !== undefined ? this.parseExpiry(input.expiresAt) : row.expiresAt;
    const nextRateLimit =
      input.rateLimitPerMinute !== undefined
        ? Math.min(Math.max(Number(input.rateLimitPerMinute) || 60, 1), 1000)
        : row.rateLimitPerMinute;

    row.name = nextName;
    row.description = nextDescription;
    row.permissions = nextPermissions;
    row.actingUserId = nextActingUserId;
    row.ipAllowlist = nextIpAllowlist;
    row.expiresAt = nextExpiresAt;
    row.rateLimitPerMinute = nextRateLimit;
    row.updatedAt = new Date();
    const after = this.safeIncoming(row);
    audit(this.store, actor, 'INCOMING_WEBHOOK.UPDATED', 'IncomingWebhook', row.id, before, after);
    return after;
  }

  pauseIncoming(actor: ActorContext, id: string) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const row = this.incomingFor(actor.workspaceId, id);
    const before = { status: row.status };
    row.status = 'PAUSED';
    row.updatedAt = new Date();
    audit(this.store, actor, 'INCOMING_WEBHOOK.PAUSED', 'IncomingWebhook', row.id, before, { status: row.status });
    return this.safeIncoming(row);
  }

  resumeIncoming(actor: ActorContext, id: string) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const row = this.incomingFor(actor.workspaceId, id);
    const before = { status: row.status };
    row.status = 'ACTIVE';
    row.updatedAt = new Date();
    audit(this.store, actor, 'INCOMING_WEBHOOK.RESUMED', 'IncomingWebhook', row.id, before, { status: row.status });
    return this.safeIncoming(row);
  }

  deleteIncoming(actor: ActorContext, id: string) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const row = this.incomingFor(actor.workspaceId, id);
    const snapshot = this.safeIncoming(row);
    this.store.state.incomingWebhooks = this.store.state.incomingWebhooks.filter((x) => x.id !== row.id);
    audit(this.store, actor, 'INCOMING_WEBHOOK.DELETED', 'IncomingWebhook', row.id, snapshot, null);
    return { id: row.id, deleted: true };
  }

  rotateIncomingToken(actor: ActorContext, id: string) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const row = this.incomingFor(actor.workspaceId, id);
    const token = issueSecret('whin');
    row.tokenPrefix = token.prefix;
    row.tokenHash = token.hash;
    row.updatedAt = new Date();
    const safe = this.safeIncoming(row);
    audit(this.store, actor, 'INCOMING_WEBHOOK.TOKEN_ROTATED', 'IncomingWebhook', row.id, null, {
      tokenPrefix: row.tokenPrefix,
      token: token.raw,
    });
    return {
      webhook: safe,
      token: token.raw,
      url: `/api/v1/webhooks/in/${token.raw}`,
    };
  }

  listIncomingLogs(actor: ActorContext, webhookId?: string) {
    this.access.requireScope(actor, 'webhook.read');
    return this.store.state.incomingWebhookLogs
      .filter((x) => x.workspaceId === actor.workspaceId)
      .filter((x) => !webhookId || x.webhookId === webhookId)
      .sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime())
      .slice(0, 100);
  }

  /** Admin dry-run test verifying permissions & acting user without needing the raw token. */
  testIncoming(actor: ActorContext, id: string, input: { action: string; ipAddress?: string | null }) {
    this.access.requireWorkspaceScope(actor, 'webhook.manage');
    const row = this.incomingFor(actor.workspaceId, id);
    const action = this.canonicalAction(input.action);
    const allowedByStatus = row.status === 'ACTIVE';
    const expired = Boolean(row.expiresAt && new Date(row.expiresAt) <= new Date());
    const ipAllowed = ipMatchesAllowlist(input.ipAddress ?? null, row.ipAllowlist);
    const permitted = webhookHasPermission(row.permissions, action);
    const actingUserActive = this.access.isActiveMember(row.workspaceId, row.actingUserId);
    const ok = allowedByStatus && !expired && ipAllowed && permitted && actingUserActive;
    const outcome: IncomingWebhookLog['outcome'] = !allowedByStatus
      ? 'PAUSED'
      : expired
        ? 'EXPIRED'
        : !ipAllowed
          ? 'IP_DENIED'
          : !permitted
            ? 'DENIED'
            : 'ALLOWED';
    const log = this.recordIncomingLog({
      workspaceId: row.workspaceId,
      webhookId: row.id,
      method: 'TEST',
      action,
      requiredPermission: action,
      httpStatus: ok ? 200 : expired ? 401 : 403,
      outcome,
      ipAddress: input.ipAddress ?? null,
      userAgent: 'workspace-test',
      actingUserId: row.actingUserId,
      requestSummary: { test: true, action },
      errorCode: ok ? null : outcome,
      errorMessage: ok ? null : `Dry-run check blocked (${outcome}).`,
      durationMs: 0,
    });
    return { allowed: ok, action, outcome, checks: { active: allowedByStatus, notExpired: !expired, ipAllowed, permitted, actingUserActive }, log };
  }

  // ---- Incoming Webhook Public Invocation ----------------------------------------------------------------------------

  private canonicalAction(rawAction: string): string {
    const clean = String(rawAction ?? '').trim().toLowerCase();
    const mapped = ACTION_ALIASES[clean] ?? clean;
    if (!ALLOWED_INCOMING_PERMISSIONS.has(mapped) || mapped.includes('*')) {
      throw badRequest('WEBHOOK_ACTION_UNSUPPORTED', `Unsupported incoming webhook action: ${rawAction || '(empty)'}`);
    }
    return mapped;
  }

  private recordIncomingLog(input: Omit<IncomingWebhookLog, 'id' | 'occurredAt'>): IncomingWebhookLog {
    const entry: IncomingWebhookLog = {
      id: this.store.id(),
      ...input,
      occurredAt: new Date(),
    };
    this.store.state.incomingWebhookLogs.push(entry);
    return entry;
  }

  async executeIncoming(input: {
    tokenOrId: string;
    headerToken?: string | null;
    method: string;
    action: string;
    data?: Record<string, unknown>;
    query?: URLSearchParams;
    ipAddress?: string | null;
    userAgent?: string | null;
    now?: Date;
  }): Promise<{ status: number; data: unknown; logId: string; webhookId: string }> {
    const start = Date.now();
    const now = input.now ?? new Date();
    const rawToken = input.headerToken?.trim() || input.tokenOrId.trim();
    const tokenHash = hashToken(rawToken);
    const webhook = this.store.state.incomingWebhooks.find((w) => w.tokenHash === tokenHash);
    if (!webhook || (input.headerToken && webhook.id !== input.tokenOrId && webhook.tokenHash !== hashToken(input.tokenOrId))) {
      throw new AppError('WEBHOOK_TOKEN_INVALID', 'Incoming webhook token is invalid.', 401);
    }

    const logFail = (
      outcome: IncomingWebhookLog['outcome'],
      httpStatus: number,
      errorCode: string,
      errorMessage: string,
      requiredPermission: string | null = null,
    ) => {
      this.recordIncomingLog({
        workspaceId: webhook.workspaceId,
        webhookId: webhook.id,
        method: input.method.toUpperCase(),
        action: input.action || '',
        requiredPermission,
        httpStatus,
        outcome,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        actingUserId: webhook.actingUserId,
        requestSummary: sanitizeSummary(input.data),
        errorCode,
        errorMessage,
        durationMs: Date.now() - start,
      });
    };

    if (webhook.status !== 'ACTIVE') {
      logFail('PAUSED', 403, 'WEBHOOK_PAUSED', 'Incoming webhook is paused or disabled.');
      throw new AppError('WEBHOOK_PAUSED', 'Incoming webhook is paused or disabled.', 403);
    }

    if (webhook.expiresAt && new Date(webhook.expiresAt) <= now) {
      logFail('EXPIRED', 401, 'WEBHOOK_EXPIRED', 'Incoming webhook has expired.');
      throw new AppError('WEBHOOK_EXPIRED', 'Incoming webhook has expired.', 401);
    }

    if (webhook.ipAllowlist.length > 0 && !ipMatchesAllowlist(input.ipAddress, webhook.ipAllowlist)) {
      logFail('IP_DENIED', 403, 'WEBHOOK_IP_DENIED', 'Caller IP address is not in the webhook allowlist.');
      throw new AppError('WEBHOOK_IP_DENIED', 'Caller IP address is not allowed for this webhook.', 403);
    }

    try {
      checkRateLimit(
        webhook.id,
        { scope: 'webhook.incoming', limit: webhook.rateLimitPerMinute || 60, windowMs: 60_000 },
        now.getTime(),
      );
    } catch {
      logFail('RATE_LIMITED', 429, 'RATE_LIMITED', 'Incoming webhook rate limit exceeded.');
      throw new AppError('RATE_LIMITED', 'Incoming webhook rate limit exceeded.', 429);
    }

    let action: string;
    try {
      action = this.canonicalAction(input.action);
    } catch (err) {
      const e = err instanceof AppError ? err : badRequest('WEBHOOK_ACTION_UNSUPPORTED', 'Unsupported action.');
      logFail('ERROR', e.status, e.code, e.message);
      throw e;
    }

    if (input.method.toUpperCase() === 'GET' && !action.endsWith('.read')) {
      logFail('ERROR', 405, 'WEBHOOK_METHOD_NOT_ALLOWED', 'GET requests may only invoke read-only actions.', action);
      throw new AppError('WEBHOOK_METHOD_NOT_ALLOWED', 'GET requests may only invoke read-only actions.', 405);
    }

    if (!webhookHasPermission(webhook.permissions, action)) {
      logFail('DENIED', 403, 'WEBHOOK_PERMISSION_DENIED', `Webhook does not have permission '${action}'.`, action);
      throw forbidden(`Incoming webhook does not have permission '${action}'.`);
    }

    const actingUser = this.store.state.users.find((u) => u.id === webhook.actingUserId && !u.isDeleted);
    if (!actingUser || !this.access.isActiveMember(webhook.workspaceId, actingUser.id)) {
      logFail('ERROR', 403, 'WEBHOOK_ACTING_USER_INACTIVE', 'Acting user is no longer an active member of this workspace.', action);
      throw new AppError('WEBHOOK_ACTING_USER_INACTIVE', 'Acting user is no longer an active workspace member.', 403);
    }

    const actingContext = this.access.actor(actingUser, webhook.workspaceId);
    if (!this.access.scopeFor(actingContext, action)) {
      logFail(
        'DENIED',
        403,
        'PERMISSION_DENIED',
        `Acting user does not hold '${action}' permission in this workspace.`,
        action,
      );
      throw forbidden(`Acting user does not hold '${action}' permission in this workspace.`);
    }
    const payload = input.data ?? {};
    const searchParams = input.query ?? new URLSearchParams();
    if (typeof payload.search === 'string' && !searchParams.has('search')) searchParams.set('search', payload.search);
    if (payload.limit != null && !searchParams.has('limit')) searchParams.set('limit', String(payload.limit));

    try {
      const result = await this.dispatchIncomingAction(actingContext, webhook, action, payload, searchParams);
      webhook.lastUsedAt = now;
      webhook.requestCount += 1;
      const status = action.endsWith('.create') ? 201 : 200;
      const log = this.recordIncomingLog({
        workspaceId: webhook.workspaceId,
        webhookId: webhook.id,
        method: input.method.toUpperCase(),
        action,
        requiredPermission: action,
        httpStatus: status,
        outcome: 'ALLOWED',
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        actingUserId: actingUser.id,
        requestSummary: sanitizeSummary(payload),
        errorCode: null,
        errorMessage: null,
        durationMs: Date.now() - start,
      });
      audit(
        this.store,
        actingContext,
        'INCOMING_WEBHOOK.EXECUTED',
        'IncomingWebhook',
        webhook.id,
        null,
        { action, httpStatus: status },
        { ipAddress: input.ipAddress ?? null, webhookName: webhook.name, logId: log.id },
      );
      return { status, data: result, logId: log.id, webhookId: webhook.id };
    } catch (err) {
      const appErr = err instanceof AppError ? err : new AppError('WEBHOOK_EXECUTION_FAILED', err instanceof Error ? err.message : 'Execution failed.', 400);
      logFail(appErr.status === 403 ? 'DENIED' : 'ERROR', appErr.status, appErr.code, appErr.message, action);
      throw appErr;
    }
  }

  private async dispatchIncomingAction(
    actor: ActorContext,
    webhook: IncomingWebhook,
    action: string,
    payload: Record<string, unknown>,
    query: URLSearchParams,
  ): Promise<unknown> {
    const wsId = webhook.workspaceId;
    const pipeline = this.deps.crmPipeline?.();
    const recordId = typeof payload.id === 'string' ? payload.id : query.get('id') ?? undefined;

    switch (action) {
      case 'crm.lead.create': {
        if (!pipeline) throw new AppError('SERVICE_UNAVAILABLE', 'CRM pipeline service is unavailable.', 503);
        pipeline.bootstrapDefaults(wsId);
        return pipeline.createLead(actor.user, wsId, payload as Parameters<CrmPipelineService['createLead']>[2]);
      }
      case 'crm.lead.read':
        return recordId
          ? this.deps.crmCore.getRecord(actor.user, wsId, 'LEAD', recordId)
          : this.deps.crmCore.listLeads(actor.user, wsId, query);
      case 'crm.lead.update':
        if (!recordId) throw badRequest('VALIDATION_FAILED', 'id is required to update a lead.');
        return this.deps.crmCore.updateRecord(actor.user, wsId, 'LEAD', recordId, payload);
      case 'crm.lead.delete':
        if (!recordId) throw badRequest('VALIDATION_FAILED', 'id is required to delete a lead.');
        return this.deps.crmCore.softDeleteLead(actor.user, wsId, recordId);
      case 'crm.lead.transition':
        if (!pipeline) throw new AppError('SERVICE_UNAVAILABLE', 'CRM pipeline service is unavailable.', 503);
        if (!recordId) throw badRequest('VALIDATION_FAILED', 'id is required to transition a lead.');
        return pipeline.transitionLead(actor.user, wsId, recordId, payload as Parameters<CrmPipelineService['transitionLead']>[3]);

      case 'crm.deal.create': {
        if (!pipeline) throw new AppError('SERVICE_UNAVAILABLE', 'CRM pipeline service is unavailable.', 503);
        pipeline.bootstrapDefaults(wsId);
        return pipeline.createDeal(actor.user, wsId, payload as Parameters<CrmPipelineService['createDeal']>[2]);
      }
      case 'crm.deal.read':
        return recordId
          ? this.deps.crmCore.getRecord(actor.user, wsId, 'DEAL', recordId)
          : this.deps.crmCore.listDeals(actor.user, wsId, query);
      case 'crm.deal.update':
        if (!recordId) throw badRequest('VALIDATION_FAILED', 'id is required to update a deal.');
        return this.deps.crmCore.updateRecord(actor.user, wsId, 'DEAL', recordId, payload);
      case 'crm.deal.delete':
        if (!recordId) throw badRequest('VALIDATION_FAILED', 'id is required to delete a deal.');
        return this.deps.crmCore.softDeleteDeal(actor.user, wsId, recordId);
      case 'crm.deal.transition':
        if (!pipeline) throw new AppError('SERVICE_UNAVAILABLE', 'CRM pipeline service is unavailable.', 503);
        if (!recordId) throw badRequest('VALIDATION_FAILED', 'id is required to transition a deal.');
        return pipeline.transitionDeal(actor.user, wsId, recordId, payload as Parameters<CrmPipelineService['transitionDeal']>[3]);

      case 'crm.contact.create':
        return this.deps.crmCore.createContact(actor.user, wsId, payload as Parameters<CrmCoreService['createContact']>[2]);
      case 'crm.contact.read':
        return recordId
          ? this.deps.crmCore.getRecord(actor.user, wsId, 'CONTACT', recordId)
          : this.deps.crmCore.listContacts(actor.user, wsId, query);
      case 'crm.contact.update':
        if (!recordId) throw badRequest('VALIDATION_FAILED', 'id is required to update a contact.');
        return this.deps.crmCore.updateRecord(actor.user, wsId, 'CONTACT', recordId, payload);
      case 'crm.contact.delete':
        if (!recordId) throw badRequest('VALIDATION_FAILED', 'id is required to delete a contact.');
        return this.deps.crmCore.softDeleteContact(actor.user, wsId, recordId);

      case 'crm.company.create':
        return this.deps.crmCore.createCompany(actor.user, wsId, payload as Parameters<CrmCoreService['createCompany']>[2]);
      case 'crm.company.read':
        return recordId
          ? this.deps.crmCore.getRecord(actor.user, wsId, 'COMPANY', recordId)
          : this.deps.crmCore.listCompanies(actor.user, wsId, query);
      case 'crm.company.update':
        if (!recordId) throw badRequest('VALIDATION_FAILED', 'id is required to update a company.');
        return this.deps.crmCore.updateRecord(actor.user, wsId, 'COMPANY', recordId, payload);
      case 'crm.company.delete':
        if (!recordId) throw badRequest('VALIDATION_FAILED', 'id is required to delete a company.');
        return this.deps.crmCore.softDeleteCompany(actor.user, wsId, recordId);

      case 'task.create': {
        const tasks = this.deps.tasks?.();
        if (!tasks) throw new AppError('SERVICE_UNAVAILABLE', 'Tasks service is unavailable.', 503);
        const title = String(payload.title ?? '').trim();
        if (!title) throw badRequest('VALIDATION_FAILED', 'title is required to create a task.');
        return tasks.create(actor, {
          title,
          description: payload.description ? String(payload.description) : null,
          responsibleUserId: typeof payload.responsibleUserId === 'string' ? payload.responsibleUserId : undefined,
          priority: (payload.priority as 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT' | undefined) ?? 'NORMAL',
          deadlineAt: payload.deadlineAt ? new Date(String(payload.deadlineAt)) : null,
        });
      }
      case 'task.read': {
        const tasks = this.deps.tasks?.();
        if (!tasks) throw new AppError('SERVICE_UNAVAILABLE', 'Tasks service is unavailable.', 503);
        return recordId ? tasks.get(actor, recordId) : tasks.list(actor, query);
      }
      case 'activity.read': {
        const activities = this.deps.activities?.();
        if (!activities) throw new AppError('SERVICE_UNAVAILABLE', 'Activity service is unavailable.', 503);
        return activities.list(actor.user, wsId, query);
      }
      case 'activity.create': {
        const activities = this.deps.activities?.();
        if (!activities) throw new AppError('SERVICE_UNAVAILABLE', 'Activity service is unavailable.', 503);
        return activities.create(actor.user, wsId, payload as Parameters<ActivityService['create']>[2]);
      }
      case 'timeline.comment': {
        const timeline = this.deps.timeline?.();
        if (!timeline) throw new AppError('SERVICE_UNAVAILABLE', 'Timeline service is unavailable.', 503);
        const entityType = String(payload.entityType ?? '').toUpperCase();
        const entityId = String(payload.entityId ?? '');
        const body = String(payload.body ?? payload.text ?? '');
        if (!entityType || !entityId || !body.trim()) {
          throw badRequest('VALIDATION_FAILED', 'entityType, entityId, and body are required.');
        }
        return timeline.createComment(actor.user, wsId, entityType, entityId, { body });
      }
      default:
        throw badRequest('WEBHOOK_ACTION_UNSUPPORTED', `Unsupported incoming webhook action: ${action}`);
    }
  }

  private incomingFor(workspaceId: string, id: string): IncomingWebhook {
    const row = this.store.state.incomingWebhooks.find((x) => x.id === id && x.workspaceId === workspaceId);
    if (!row) throw notFound('Incoming webhook');
    return row;
  }
}
