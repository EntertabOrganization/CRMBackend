import type { AccessService, ActorContext } from '../access-service';
import { AppError, badRequest, conflict, notFound } from '../errors';
import { emitDomainEvent } from '../events';
import type { InMemoryStore } from '../store';
import { audit, SharedJobService, stableHash } from './shared';
import type { DuplicateCandidate, DuplicateRule, QualityFinding, QualityRule, SupportedCustomerEntity } from './types';
export function normalizeEmail(value: unknown) {
  return String(value ?? '').trim().toLowerCase();
}

export function normalizePhone(value: unknown) {
  const raw = String(value ?? '').trim();
  if (!/^(?:\+|00)?[\d\s().-]+$/.test(raw)) return '';
  const digits = raw.replace(/\D/g, '').replace(/^00/, '');
  return /^[1-9]\d{6,14}$/.test(digits) ? `+${digits}` : '';
}

export function normalizeName(value: unknown) {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function normalizeDomain(value: unknown) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return '';
  try {
    const parsed = new URL(raw.includes('://') ? raw : `https://${raw}`);
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return raw.replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
  }
}

function supported(type: string): type is SupportedCustomerEntity {
  return ['LEAD', 'CONTACT', 'COMPANY'].includes(type);
}

function ordered(a: string, b: string) {
  return a.localeCompare(b) <= 0 ? [a, b] as const : [b, a] as const;
}

export class DataQualityService {
  constructor(private readonly store: InMemoryStore, private readonly access: AccessService, private readonly jobs: SharedJobService) { }
  seedDefaults(workspaceId: string) {
    for (const entityType of ['LEAD', 'CONTACT', 'COMPANY'] as SupportedCustomerEntity[]) {
      for (const fieldCode of ['EMAIL', 'PHONE', 'NAME_COMPANY'] as const) {
        const code = `${entityType}_${fieldCode}_EXACT`;
        if (this.store.state.duplicateRules.some(x => x.workspaceId === workspaceId && x.code === code)) continue;
        this.store.state.duplicateRules.push({
          id: this.store.id(),
          workspaceId,
          name: `Exact ${fieldCode.toLowerCase()}`,
          entityType,
          code,
          isSystem: true,
          isEnabled: true,
          matchMode: 'EXACT',
          autoMergeEligible: false,
          priority: 100,
          version: 1,
          conditions: [{
            fieldCode,
            normalizer: fieldCode,
            operator: 'EQUALS',
            weight: 100,
            required: true
          }],
          archivedAt: null
        });
      }
    }
    return this.store.state.duplicateRules.filter(x => x.workspaceId === workspaceId);
  }

  createDuplicateRule(actor: ActorContext, input: Omit<DuplicateRule, 'id' | 'workspaceId' | 'version' | 'archivedAt'>) {
    this.requirePermission(actor, 'duplicate.configure', true);
    if (!supported(input.entityType)
      || !input.name?.trim()
      || !input.code?.trim()
      || !Array.isArray(input.conditions)
      || !input.conditions.length
      || input.conditions.some(c => !['EMAIL', 'PHONE', 'NAME_COMPANY'].includes(c.fieldCode)
        || c.operator !== 'EQUALS'
        || !Number.isFinite(c.weight)
        || c.weight <= 0
        || c.weight > 100)) throw badRequest('DUPLICATE_RULE_INVALID',
          'Provide supported identity fields, exact conditions and weights between 1 and 100.');
    for (const c of input.conditions) {
      if (c.fuzzyThreshold != null
        && (c.fuzzyThreshold < 0
          || c.fuzzyThreshold > 1)) throw badRequest('DUPLICATE_RULE_INVALID',
            'Fuzzy threshold must be between 0 and 1.');
      if (/TAX|REGISTRATION/.test(c.fieldCode)
        && c.operator === 'FUZZY') throw badRequest('DUPLICATE_RULE_INVALID',
          'Legal identifiers cannot use fuzzy matching.');
    }
    const row = {
      ...input,
      isSystem: false,
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      version: 1,
      archivedAt: null
    };
    this.store.state.duplicateRules.push(row);
    audit(this.store, actor, 'DUPLICATE_RULE.CREATED', 'DuplicateRule', row.id, null, row);
    return row;
  }

  archiveDuplicateRule(actor: ActorContext, id: string) {
    this.requirePermission(actor, 'duplicate.configure', true);
    const row = this.store.state.duplicateRules.find(x => x.id === id && x.workspaceId === actor.workspaceId);
    if (!row) throw notFound('Duplicate rule');
    row.isEnabled = false;
    row.archivedAt = new Date();
    row.version++;
    audit(this.store, actor, 'DUPLICATE_RULE.ARCHIVED', 'DuplicateRule', row.id, null, {
      version: row.version
    });
    return row;
  }

  processRecord(workspaceId: string, entityType: string, entityId: string) {
    if (!supported(entityType)) return [];
    this.seedDefaults(workspaceId);
    const record = this.record(workspaceId, entityType, entityId);
    for (const c of this.store.state.duplicateCandidates.filter(x => x.workspaceId === workspaceId
      && x.entityType === entityType
      && !x.crossType
      && (x.leftEntityId === entityId
        || x.rightEntityId === entityId)
      && x.status !== 'MERGED')) {
      c.status = 'STALE';
    }
    this.store.state.duplicateKeys = this.store.state.duplicateKeys.filter(x => !(x.workspaceId === workspaceId
      && x.entityType === entityType
      && x.entityId === entityId));
    if (!record) return [];
    const keys = this.identityKeys(workspaceId, entityType, record);
    for (const [fieldCode, values] of Object.entries(keys)) {
      for (const normalizedValue of values) {
        this.store.state.duplicateKeys.push({
          id: this.store.id(),
          workspaceId,
          entityType,
          entityId,
          fieldCode,
          normalizedValue,
          normalizerVersion: 2,
          sourceFieldVersion: record.version
        });
      }
    }
    const affected: DuplicateCandidate[] = [];
    for (const other of this.records(workspaceId, entityType)) {
      if (other.id === entityId) continue;
      const peer = this.record(workspaceId, entityType, other.id),
        peerKeys = this.identityKeys(workspaceId, entityType, peer);
      const evidence = Object.entries(keys).flatMap(([field,
        values]) => values.filter(value => peerKeys[field]?.includes(value)).map(normalizedValue => ({
          field,
          normalizedValue,
          weight: field === 'NAME_COMPANY' ? 75 : 100
        })));
      const enabled = evidence.filter(e => this.store.state.duplicateRules.some(r => r.workspaceId === workspaceId
        && r.entityType === entityType
        && r.isEnabled
        && !r.archivedAt
        && r.conditions.filter(c => c.required).every(c => evidence.some(item => item.field === c.fieldCode))
        && r.conditions.some(c => c.fieldCode === e.field)));
      if (!enabled.length) continue;
      const [left, right] = ordered(entityId, other.id),
        a = this.record(workspaceId, entityType, left),
        b = this.record(workspaceId, entityType, right);
      const exclusion = this.identityExcluded(workspaceId, entityType, left, right, a, b);
      let candidate = this.store.state.duplicateCandidates.find(x => x.workspaceId === workspaceId
        && x.entityType === entityType
        && x.leftEntityId === left
        && x.rightEntityId === right
        && !x.crossType
        && x.status !== 'MERGED');
      const exact = enabled.some(e => e.field !== 'NAME_COMPANY'),
        rule = this.store.state.duplicateRules.find(r => r.workspaceId === workspaceId
          && r.entityType === entityType
          && r.isEnabled
          && r.conditions.some(c => c.fieldCode === enabled[0].field))!,

        now = new Date();
      if (!candidate) {
        candidate = {
          id: this.store.id(),
          workspaceId,
          entityType,
          leftEntityId: left,
          rightEntityId: right,
          ruleId: rule.id,
          ruleVersion: rule.version,
          tier: exact ? 'EXACT' : 'PROBABLE',
          score: exact ? 1 : .75,
          status: 'OPEN',
          evidence: enabled,
          firstDetectedAt: now,
          lastDetectedAt: now,
          sourceVersions: [a.version, b.version]
        };
        this.store.state.duplicateCandidates.push(candidate);
        emitDomainEvent(this.store, {
          workspaceId,
          eventType: 'DUPLICATE_CANDIDATE_DETECTED',
          entityType,
          entityId: left,
          changes: {
            candidateId: candidate.id
          }
        });
      }
      Object.assign(candidate, {
        ruleId: rule.id,
        ruleVersion: rule.version,
        status: exclusion ? 'EXCLUDED' : 'OPEN',
        evidence: enabled,
        lastDetectedAt: now,
        sourceVersions: [a.version, b.version],
        score: exact ? 1 : .75,
        tier: exact ? 'EXACT' : 'PROBABLE'
      });
      affected.push(candidate);
    }
    return affected;
  }

  private identityExcluded(workspaceId: string, type: SupportedCustomerEntity, left: string, right: string, a: any, b: any) {
    const row = this.store.state.duplicateExclusions.find(x => x.workspaceId === workspaceId
      && x.entityType === type
      && x.leftEntityId === left
      && x.rightEntityId === right
      && x.active);
    if (!row) return false;
    const av = this.identityVersion(workspaceId, type, a),
      bv = this.identityVersion(workspaceId, type, b);
    if (row.leftIdentityVersion === av && row.rightIdentityVersion === bv) return true;
    // Upgrade earlier exclusions that used record versions without reopening them.
    if (row.leftIdentityVersion === a.version && row.rightIdentityVersion === b.version) {
      row.leftIdentityVersion = av;
      row.rightIdentityVersion = bv;
      return true;
    }
    return false;
  }

  private identityVersion(workspaceId: string, type: SupportedCustomerEntity, row: any) {
    return parseInt(stableHash(this.identityKeys(workspaceId, type, row)).slice(0, 12), 16);
  }

  private identityKeys(workspaceId: string, type: SupportedCustomerEntity, row: any): Record<string, string[]> {
    const keys: Record<string, string[]> = {};
    for (const comm of this.communications(type, row.id)) {
      const value = comm.type === 'EMAIL' ? normalizeEmail(comm.value) : comm.type === 'PHONE' ? normalizePhone(comm.value) : '';
      if (value && (comm.type !== 'EMAIL' || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value))) (keys[comm.type] ??= []).push(value);
    }
    const name = normalizeName(type === 'COMPANY' ? row.name : [row.firstName,
    row.lastName].filter(Boolean).join(' ')
      || row.displayName
      || row.title);
    const companies = type === 'COMPANY'
      ? [normalizeDomain(row.website ?? row.domain)]
      : type === 'LEAD'
        ? [normalizeName(row.companyName)]
        : this.store.state.crmContactCompanies.filter(x => x.workspaceId === workspaceId
          && x.contactId === row.id).map(x => normalizeName(this.record(workspaceId,
            'COMPANY',
            x.companyId)?.name));
    if (name) keys.NAME_COMPANY = type === 'COMPANY' ? [name] : companies.filter(Boolean).map(company => `${name}|${company}`);
    return keys;
  }

  scan(actor: ActorContext, entityType?: SupportedCustomerEntity, idempotencyKey?: string, qualityOnly = false) {
    this.requirePermission(actor, qualityOnly ? 'quality.read' : 'duplicate.scan');
    if (entityType && !supported(entityType)) throw badRequest('VALIDATION_FAILED', 'Choose Leads, Contacts or Companies.');
    const records = this.records(actor.workspaceId,
      entityType).filter(x => this.access.canAccessCrmRecord(actor,
        x.entityType,
        x.id,
        'read')).sort((a,
          b) => a.id.localeCompare(b.id));
    // The immutable work list and checkpoint are persisted with every bounded batch.
    const job = this.jobs.create({
      workspaceId: actor.workspaceId,
      type: qualityOnly ? 'QUALITY_SCAN' : 'DUPLICATE_SCAN',
      principalId: actor.user.id,
      idempotencyKey,
      payload: {
        entityType: entityType ?? 'ALL'
      },
      total: records.length
    });
    if (!job.payload.records) job.payload.records = records;
    return this.resumeScan(actor, job.id);
  }

  resumeScan(actor: ActorContext, id: string) {
    const job = this.store.state.intelligenceJobs.find(x => x.id === id
      && x.workspaceId === actor.workspaceId
      && ['QUALITY_SCAN', 'DUPLICATE_SCAN'].includes(x.type)
      && x.principalId === actor.user.id);
    if (!job) throw notFound('Scan');
    this.requirePermission(actor, job.type === 'QUALITY_SCAN' ? 'quality.read' : 'duplicate.scan');
    if (['SUCCEEDED', 'CANCELLED', 'DEAD_LETTER'].includes(job.status)) return job;
    const records = (job.payload.records ?? []) as Array<{
      entityType: SupportedCustomerEntity;
      id: string;
    }>;
    this.seedQualityDefaults(actor.workspaceId);
    job.status = 'RUNNING';
    job.startedAt ??= new Date();
    try {
      for (const item of records.slice(job.progress.processed, job.progress.processed + 100)) {
        if (this.access.canAccessCrmRecord(actor, item.entityType, item.id, 'read')) {
          if (job.type === 'DUPLICATE_SCAN') this.processRecord(actor.workspaceId, item.entityType, item.id);
          this.evaluateQuality(actor.workspaceId, item.entityType, item.id);
        }
        job.progress.processed++;
        job.checkpoint = item.id;
      }
      if (job.progress.processed >= records.length) {
        job.status = 'SUCCEEDED';
        job.completedAt = new Date();
        job.result = {
          candidateCount: this.listCandidatesInternal(actor).filter(x => x.status === 'OPEN').length
        };
        audit(this.store, actor, 'DATA_QUALITY.SCAN_COMPLETED', 'IntelligenceJob', job.id, null, {
          processed: job.progress.processed
        });
      }
      job.error = null;
    } catch (error) {
      job.attempts++;
      job.progress.errors++;
      job.status = job.attempts >= job.maxAttempts ? 'DEAD_LETTER' : 'FAILED';
      job.error = error instanceof Error ? error.message : 'Scan failed';
    }
    return job;
  }

  processDueScans(limit = 5, now = new Date()) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
      throw badRequest('VALIDATION_FAILED', 'Scan batch limit must be between 1 and 10.');
    }
    const due = this.store.state.intelligenceJobs
      .filter(job => ['DUPLICATE_SCAN', 'QUALITY_SCAN'].includes(job.type)
        && ['QUEUED', 'RUNNING'].includes(job.status)
        && new Date(job.runAt) <= now)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
    const result = { processed: 0, completed: 0, failed: 0 };
    for (const job of due) {
      try {
        const user = this.store.state.users.find(row => row.id === job.principalId
          && !row.isDeleted && row.status === 'ACTIVE');
        if (!user) throw new Error('Inactive scan principal');
        // Resolve membership, role and CRM scope again on every worker batch.
        const actor = this.access.actor(user, job.workspaceId);
        this.resumeScan(actor, job.id);
      } catch {
        job.status = 'FAILED';
        job.error = 'Scan authorization is no longer valid. Restore access before resuming.';
        job.progress.errors++;
      }
      result.processed++;
      if (job.status === 'SUCCEEDED') result.completed++;
      if (job.status === 'FAILED' || job.status === 'DEAD_LETTER') result.failed++;
    }
    return result;
  }

  private seedQualityDefaults(workspaceId: string) {
    for (const entityType of ['LEAD', 'CONTACT', 'COMPANY'] as SupportedCustomerEntity[]) {
      for (const field of ['email', 'phone']) {
        for (const invalid of [false, true]) {
          const code = `SYSTEM_${entityType}_${field}_${invalid ? 'INVALID' : 'MISSING'}`;
          if (this.store.state.qualityRules.some(x => x.workspaceId === workspaceId && x.code === code)) continue;
          this.store.state.qualityRules.push({
            id: this.store.id(),
            workspaceId,
            entityType,
            code,
            name: `${invalid ? 'Invalid' : 'Missing'} ${field}`,
            category: invalid ? 'VALIDITY' : 'COMPLETENESS',
            severity: 'LOW',
            isSystem: true,
            isEnabled: true,
            version: 1,
            condition: {
              field,
              operator: invalid ? field === 'email' ? 'INVALID_EMAIL' : 'INVALID_PHONE' : 'MISSING'
            },
            autoFixPolicy: 'NONE',
            archivedAt: null
          });
        }
      }
    }
  }

  private listCandidatesInternal(actor: ActorContext) {
    return this.store.state.duplicateCandidates.filter(x => x.workspaceId === actor.workspaceId
      && !x.crossType).filter(x => this.access.canAccessCrmRecord(actor,
        x.entityType,
        x.leftEntityId,
        'read')
        && this.access.canAccessCrmRecord(actor,
          x.entityType,
          x.rightEntityId,
          'read'));
  }

  listCandidates(actor: ActorContext) {
    this.requirePermission(actor, 'duplicate.read');
    return this.listCandidatesInternal(actor).map(x => ({
      ...x,
      leftRecord: this.recordSummary(actor.workspaceId, x.entityType, x.leftEntityId),
      rightRecord: this.recordSummary(actor.workspaceId, x.entityType, x.rightEntityId)
    }));
  }

  private recordSummary(workspaceId: string, type: SupportedCustomerEntity, id: string) {
    const row = this.record(workspaceId, type, id);
    return row ? {
      id,
      name: this.displayName(type, row),
      communications: this.communications(type, id).map(c => ({
        type: c.type,
        value: c.value
      }))
    } : null;
  }

  requirePermission(actor: ActorContext, key: string, workspace = false) {
    const action = key.split('.').slice(1).join('.');
    const scopes = [key, `data_quality.${action}`, 'data_quality.*'].map(k => this.access.scopeFor(actor, k)).filter(Boolean);
    if (!scopes.length || workspace && !scopes.includes('WORKSPACE')) this.access.requireWorkspaceScope(actor, key);
  }

  overview(actor: ActorContext) {
    this.requirePermission(actor, 'quality.read');
    const records = this.records(actor.workspaceId).filter(x => this.access.canAccessCrmRecord(actor, x.entityType, x.id, 'read'));
    const issues: Record<string, number> = {
      'Missing email': 0,
      'Missing phone': 0,
      'Invalid email': 0,
      'Invalid phone': 0
    };
    let filled = 0;
    for (const item of records) {
      const comms = this.communications(item.entityType, item.id);
      for (const type of ['EMAIL', 'PHONE']) {
        const values = comms.filter(c => c.type === type && c.value.trim());
        if (values.length) filled++; else issues[type === 'EMAIL' ? 'Missing email' : 'Missing phone']++;
        if (values.some(c => type === 'EMAIL' ? !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalizeEmail(c.value)) : !normalizePhone(c.value))) issues[type === 'EMAIL' ? 'Invalid email' : 'Invalid phone']++;
      }
    }
    const open = this.listCandidatesInternal(actor).filter(x => x.status === 'OPEN'),
      month = new Date();
    month.setDate(1);
    month.setHours(0, 0, 0, 0);
    const merges = this.mergeHistory(actor);
    return {
      duplicateGroupsOpen: open.length,
      recordsAffected: new Set(open.flatMap(x => [`${x.entityType}:${x.leftEntityId}`, `${x.entityType}:${x.rightEntityId}`])).size,
      mergedThisMonth: merges.filter(x => new Date(x.completedAt) >= month).length,
      completeness: records.length ? Math.round(filled / (records.length * 2) * 100) : 0,
      totalRecords: records.length,
      issues: Object.entries(issues).map(([field, count]) => ({
        field,
        count
      }))
    };
  }

  mergeHistory(actor: ActorContext) {
    this.requirePermission(actor, 'duplicate.read');
    return this.store.state.mergeOperations.filter(x => x.workspaceId === actor.workspaceId
      && this.access.canAccessCrmRecord(actor,
        x.entityType,
        x.survivorId,
        'read')).map(({
          snapshots,
          ...operation
        }) => operation);
  }

  scanHistory(actor: ActorContext) {
    this.requirePermission(actor, 'quality.read');
    return this.store.state.intelligenceJobs.filter(x => x.workspaceId === actor.workspaceId
      && ['DUPLICATE_SCAN', 'QUALITY_SCAN'].includes(x.type)
      && (x.principalId === actor.user.id
        || actor.role.isOwnerRole));
  }

  exclude(actor: ActorContext, input: {
    entityType: SupportedCustomerEntity;
    leftEntityId: string;
    rightEntityId: string;
    reasonCode: string;
    comment?: string;
    ruleId?: string;
  }) {
    this.requirePermission(actor, 'duplicate.exclude');
    if (input.leftEntityId === input.rightEntityId) throw badRequest('DUPLICATE_RULE_INVALID', 'Cannot exclude a record from itself.');
    const [left, right] = ordered(input.leftEntityId, input.rightEntityId);
    const a = this.record(actor.workspaceId, input.entityType, left),
      b = this.record(actor.workspaceId, input.entityType, right);
    if (!a || !b || ![left, right].every(id => this.access.canAccessCrmRecord(actor, input.entityType, id, 'update'))) throw notFound('CRM record');
    const existing = this.store.state.duplicateExclusions.find(x => x.workspaceId === actor.workspaceId
      && x.entityType === input.entityType
      && x.leftEntityId === left
      && x.rightEntityId === right
      && x.active);
    if (existing) return existing;
    const row = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      entityType: input.entityType,
      leftEntityId: left,
      rightEntityId: right,
      ruleId: input.ruleId ?? null,
      reasonCode: input.reasonCode,
      comment: input.comment ?? null,
      createdBy: actor.user.id,
      createdAt: new Date(),
      leftIdentityVersion: this.identityVersion(actor.workspaceId, input.entityType, a),
      rightIdentityVersion: this.identityVersion(actor.workspaceId, input.entityType, b),
      active: true
    };
    this.store.state.duplicateExclusions.push(row);
    for (const c of this.store.state.duplicateCandidates.filter(x => x.workspaceId === actor.workspaceId
      && x.entityType === input.entityType
      && x.leftEntityId === left
      && x.rightEntityId === right)) {
      c.status = 'EXCLUDED';
    }
    audit(this.store, actor, 'DUPLICATE_EXCLUSION.CREATED', 'DuplicateExclusion', row.id, null, row);
    return row;
  }

  removeExclusion(actor: ActorContext, id: string) {
    this.requirePermission(actor, 'duplicate.exclude');
    const row = this.store.state.duplicateExclusions.find(x => x.id === id && x.workspaceId === actor.workspaceId);
    if (!row) throw notFound('Duplicate exclusion');
    if (![row.leftEntityId,
    row.rightEntityId].every(recordId => this.access.canAccessCrmRecord(actor,
      row.entityType,
      recordId,
      'update'))) throw notFound('Duplicate exclusion');
    row.active = false;
    for (const c of this.store.state.duplicateCandidates.filter(x => x.workspaceId === actor.workspaceId
      && x.entityType === row.entityType
      && x.leftEntityId === row.leftEntityId
      && x.rightEntityId === row.rightEntityId
      && x.status === 'EXCLUDED')) {
      c.status = 'OPEN';
    }
    audit(this.store, actor, 'DUPLICATE_EXCLUSION.REMOVED', 'DuplicateExclusion', row.id, row, null);
    return row;
  }

  previewMerge(actor: ActorContext, input: {
    entityType: string;
    sourceIds: string[];
    preferredSurvivorId?: string;
  }) {
    if (!supported(input.entityType)) throw new AppError('MERGE_TYPE_MISMATCH', 'Merge supports Lead, Contact or Company of one type.', 400);
    const entityType = input.entityType as SupportedCustomerEntity;
    this.authorizeMerge(actor, entityType, input.sourceIds);
    if (input.sourceIds.length < 2
      || new Set(input.sourceIds).size !== input.sourceIds.length) throw badRequest('VALIDATION_FAILED',
        'At least two unique source IDs are required.');
    const rows = input.sourceIds.map(id => this.record(actor.workspaceId, entityType, id));
    if (rows.some(x => !x)) throw notFound('CRM record');
    const survivorId = input.preferredSurvivorId
      && input.sourceIds.includes(input.preferredSurvivorId)
      ? input.preferredSurvivorId
      : [...rows].sort((a,
        b) => a!.createdAt.getTime() - b!.createdAt.getTime())[0]!.id;
    const sourceVersions = Object.fromEntries(rows.map(x => [x!.id, x!.version]));
    const communications = this.unionCommunications(entityType, input.sourceIds);
    const conflicts = this.scalarConflicts(entityType, rows as Record<string, any>[]);
    const preview = {
      records: rows,
      entityType,
      sourceIds: [...input.sourceIds].sort(),
      survivorId,
      sourceVersions,
      fieldConflicts: conflicts,
      multiValueUnions: communications,
      relationships: this.relationCounts(entityType, input.sourceIds),
      warnings: [],
      executable: true
    };
    return {
      ...preview,
      previewHash: stableHash(preview)
    };
  }

  executeMerge(actor: ActorContext, input: {
    entityType: string;
    sourceIds: string[];
    survivorId: string;
    sourceVersions: Record<string, number>;
    fieldDecisions?: Array<{
      field: string;
      sourceId: string;
    }>;
    previewHash?: string;
    failRelationRebind?: boolean;
  }) {
    if (!supported(input.entityType)) throw new AppError('MERGE_TYPE_MISMATCH', 'Cross-type merge is prohibited.', 400);
    const entityType = input.entityType as SupportedCustomerEntity;
    return this.store.atomicSync(() => {
      this.validateSources(input.sourceIds);
      this.requirePermission(actor, 'duplicate.merge');
      const replay = this.store.state.mergeOperations.find(x => x.workspaceId === actor.workspaceId
        && x.entityType === entityType
        && x.survivorId === input.survivorId
        && stableHash([...x.sourceIds].sort()) === stableHash([...input.sourceIds].sort())
        && x.previewHash === input.previewHash);
      if (replay) {
        if (stableHash(replay.fieldDecisions) !== stableHash(input.fieldDecisions ?? [])
          || stableHash(replay.sourceVersions) !== stableHash(input.sourceVersions)) throw conflict('IDEMPOTENCY_KEY_REUSED',
            'This merge was already completed with different choices.');
        if (!this.access.canAccessCrmRecord(actor,
          entityType,
          replay.survivorId,
          'update')
          || !this.access.canAccessCrmRecord(actor,
            entityType,
            replay.survivorId,
            'read')) throw notFound('CRM record');
        return replay;
      }
      this.authorizeMerge(actor, entityType, input.sourceIds);
      const rows = input.sourceIds.map(id => this.record(actor.workspaceId, entityType, id));
      if (rows.some(x => !x)) throw notFound('CRM record');
      for (const row of rows) {
        if (input.sourceVersions[row!.id] !== row!.version) throw conflict('MERGE_CONCURRENT_MODIFICATION',
          'A source record changed after preview.');
      }
      const survivor = rows.find(x => x!.id === input.survivorId);
      if (!survivor) throw badRequest('VALIDATION_FAILED', 'Survivor must be one of the sources.');
      if (this.store.state.mergeRedirects.some(x => x.workspaceId === actor.workspaceId
        && input.sourceIds.includes(x.oldEntityId))) throw conflict('RESOURCE_CONFLICT',
          'A source record is already merged.');
      const snapshots = structuredClone(rows) as unknown as Record<string, unknown>[];
      const operationId = this.store.id();
      const relationLogs: Record<string, unknown>[] = [];
      const preview = this.previewMerge(actor, {
        entityType,
        sourceIds: input.sourceIds,
        preferredSurvivorId: input.survivorId
      });
      if (input.previewHash
        && input.previewHash !== preview.previewHash) throw conflict('MERGE_CONCURRENT_MODIFICATION',
          'Merge preview changed. Review it again.');
      const allowed = new Set(preview.fieldConflicts.map(x => x.field));
      const decided = new Set<string>();
      for (const field of preview.fieldConflicts) {
        const present = field.values.filter(x => x.value != null && String(x.value).trim() !== '');
        if (present.length === 1 && !['email', 'phone'].includes(field.field)) survivor[field.field] = structuredClone(present[0].value);
      }
      for (const decision of input.fieldDecisions ?? []) {
        const source = rows.find(x => x!.id === decision.sourceId);
        if (!source || !allowed.has(decision.field) || decided.has(decision.field)) throw badRequest('VALIDATION_FAILED', 'Invalid field winner.');
        decided.add(decision.field);
        if (!['email', 'phone'].includes(decision.field)) survivor[decision.field] = structuredClone(source[decision.field]);
      }
      this.rebindRelations(actor.workspaceId, entityType, input.sourceIds.filter(x => x !== survivor.id), survivor.id, relationLogs);
      if (input.failRelationRebind) throw conflict('RESOURCE_CONFLICT', 'Required relation rebind failed.');
      this.unionCommunicationsInto(entityType, input.sourceIds, survivor.id, input.fieldDecisions);
      for (const row of rows) {
        if (row!.id === survivor.id) continue;
        row!.isDeleted = true;
        row!.deletedAt = new Date();
        row!.deletedByUserId = actor.user.id;
        row!.version++;
        this.store.state.mergeRedirects.push({
          id: this.store.id(),
          workspaceId: actor.workspaceId,
          entityType,
          oldEntityId: row!.id,
          survivorEntityId: survivor.id,
          mergeOperationId: operationId,
          createdAt: new Date()
        });
      }
      if (entityType === 'CONTACT') survivor.displayName = [survivor.firstName, survivor.lastName].filter(Boolean).join(' ');
      survivor.version++;
      survivor.updatedAt = new Date();
      const now = new Date();
      const operation = {
        id: operationId,
        workspaceId: actor.workspaceId,
        entityType,
        survivorId: survivor.id,
        sourceIds: [...input.sourceIds],
        sourceVersions: {
          ...input.sourceVersions
        },
        mode: 'MANUAL' as const,
        status: 'COMPLETED' as const,
        actorUserId: actor.user.id,
        previewHash: input.previewHash ?? preview.previewHash,
        snapshots,
        fieldDecisions: input.fieldDecisions ?? [],
        relationLogs,
        startedAt: now,
        completedAt: now
      };
      this.store.state.mergeOperations.push(operation);
      for (const c of this.store.state.duplicateCandidates.filter(x => x.workspaceId === actor.workspaceId
        && input.sourceIds.includes(x.leftEntityId)
        && input.sourceIds.includes(x.rightEntityId))) {
        c.status = 'MERGED';
      }
      for (const c of this.store.state.duplicateCandidates.filter(x => x.workspaceId === actor.workspaceId
        && x.entityType === entityType
        && x.status !== 'MERGED'
        && [x.leftEntityId,
        x.rightEntityId].some(id => input.sourceIds.includes(id)
          && id !== survivor.id))) {
        c.status = 'STALE';
      }
      audit(this.store, actor, 'CRM_MERGE.EXECUTED', 'MergeOperation', operation.id, null, {
        entityType: operation.entityType,
        survivorId: operation.survivorId,
        sourceIds: operation.sourceIds
      });
      emitDomainEvent(this.store, {
        workspaceId: actor.workspaceId,
        eventType: 'CRM_RECORD_MERGED',
        entityType,
        entityId: survivor.id,
        actorUserId: actor.user.id,
        changes: {
          mergeOperationId: operation.id,
          sourceIds: operation.sourceIds,
          survivorId: survivor.id
        }
      });
      return operation;
    });
  }

  resolveRedirect(workspaceId: string, entityType: SupportedCustomerEntity, id: string) {
    const seen = new Set<string>();
    let current = id;
    while (true) {
      if (seen.has(current)) throw conflict('RESOURCE_CONFLICT', 'Merge redirect cycle detected.');
      seen.add(current);
      const redirect = this.store.state.mergeRedirects.find(x => x.workspaceId === workspaceId
        && x.entityType === entityType
        && x.oldEntityId === current);
      if (!redirect) return current;
      current = redirect.survivorEntityId;
    }
  }

  createQualityRule(actor: ActorContext, input: Omit<QualityRule, 'id' | 'workspaceId' | 'version' | 'archivedAt'>) {
    this.requirePermission(actor, 'quality.configure', true);
    if (!supported(input.entityType)
      || !input.condition
      || !['MISSING', 'INVALID_EMAIL', 'INVALID_PHONE', 'STALE_BEFORE', 'EQUALS'].includes(input.condition.operator)
      || typeof input.condition.field !== 'string'
      || !input.name?.trim()
      || !input.code?.trim()) throw badRequest('QUALITY_RULE_INVALID',
        'Provide a valid declarative quality rule.');
    const serialized = JSON.stringify(input.condition).toLowerCase();
    if (/\b(select|insert|update|delete|drop|function|eval|script)\b/.test(serialized)) throw badRequest('QUALITY_RULE_INVALID',
      'Quality rules must use the declarative condition model.');
    const row = {
      ...input,
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      version: 1,
      archivedAt: null
    };
    this.store.state.qualityRules.push(row);
    audit(this.store, actor, 'QUALITY_RULE.CREATED', 'QualityRule', row.id, null, row);
    return row;
  }

  evaluateQuality(workspaceId: string, entityType: SupportedCustomerEntity, entityId: string) {
    const record = this.record(workspaceId, entityType, entityId);
    if (!record) throw notFound('CRM record');
    const seen = new Set<string>();
    for (const rule of this.store.state.qualityRules.filter(x => x.workspaceId === workspaceId && x.entityType === entityType && x.isEnabled)) {
      const value = ['email', 'phone'].includes(rule.condition.field)
        ? this.communications(entityType,
          entityId).find(c => c.type === rule.condition.field.toUpperCase())?.value
        : (record as any)[rule.condition.field];
      let failing = false;
      if (rule.condition.operator === 'MISSING') failing = value == null || String(value).trim() === '';
      if (rule.condition.operator === 'INVALID_EMAIL') failing = !!value && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(value));
      if (rule.condition.operator === 'INVALID_PHONE') failing = !!value && !normalizePhone(value);
      if (rule.condition.operator === 'EQUALS') failing = value !== rule.condition.value;
      if (rule.condition.operator === 'STALE_BEFORE') failing = record.updatedAt < new Date(String(rule.condition.value));
      const fingerprint = stableHash({
        ruleId: rule.id,
        version: rule.version,
        entityId,
        evidence: value
      });
      if (failing) {
        seen.add(fingerprint);
        let finding = this.store.state.qualityFindings.find(x => x.workspaceId === workspaceId
          && x.ruleId === rule.id
          && x.entityId === entityId
          && x.fingerprint === fingerprint);
        if (!finding) {
          finding = {
            id: this.store.id(),
            workspaceId,
            ruleId: rule.id,
            ruleVersion: rule.version,
            entityType,
            entityId,
            status: 'OPEN',
            severity: rule.severity,
            fingerprint,
            evidence: {
              field: rule.condition.field,
              value
            },
            detectedAt: new Date(),
            lastSeenAt: new Date(),
            resolvedAt: null,
            resolvedBy: null,
            resolutionCode: null,
            ignoredUntil: null,
            comment: null
          };
          this.store.state.qualityFindings.push(finding);
        } else finding.lastSeenAt = new Date();
        this.applySafeFix(record, rule);
      }
      for (const finding of this.store.state.qualityFindings.filter(x => x.workspaceId === workspaceId
        && x.ruleId === rule.id
        && x.entityId === entityId
        && x.status === 'OPEN')) {
        if (!seen.has(finding.fingerprint)) {
          finding.status = 'RESOLVED';
          finding.resolvedAt = new Date();
          finding.resolutionCode = 'SOURCE_FIXED';
        }
      }
    }
    const open = this.store.state.qualityFindings.filter(x => x.workspaceId === workspaceId
      && x.entityType === entityType
      && x.entityId === entityId
      && x.status === 'OPEN');
    const overall = Math.max(0, 100 - open.reduce((sum, x) => sum + ({
      INFO: 2,
      LOW: 5,
      MEDIUM: 10,
      HIGH: 20,
      CRITICAL: 35
    }[x.severity] ?? 10), 0));
    const ruleSetVersion = stableHash(this.store.state.qualityRules.filter(x => x.workspaceId === workspaceId
      && x.isEnabled).map(x => [x.id,
      x.version]));
    let score = this.store.state.qualityScores.find(x => x.workspaceId === workspaceId && x.entityType === entityType && x.entityId === entityId);
    if (!score) {
      score = {
        id: this.store.id(),
        workspaceId,
        entityType,
        entityId,
        scoreVersion: 2,
        ruleSetVersion,
        calculatedAt: new Date(),
        dimensions: {
          completeness: overall,
          validity: overall,
          duplicateRisk: 100
        },
        overall,
        sourceVersion: record.version
      };
      this.store.state.qualityScores.push(score);
    } else Object.assign(score, {
      scoreVersion: 2,
      ruleSetVersion,
      calculatedAt: new Date(),
      overall,
      sourceVersion: record.version,
      dimensions: {
        ...score.dimensions,
        completeness: overall,
        validity: overall
      }
    });
    const comms = this.communications(entityType, entityId);
    const completeness = ['EMAIL', 'PHONE'].filter(type => comms.some(c => c.type === type && c.value.trim())).length * 50;
    const validity = comms.length
      ? Math.round(comms.filter(c => c.type === 'EMAIL' ? /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalizeEmail(c.value)) : c.type === 'PHONE' ? !!normalizePhone(c.value) : true).length / comms.length * 100)
      : 100;
    const risk = this.store.state.duplicateCandidates.some(c => c.workspaceId === workspaceId
      && c.entityType === entityType
      && c.status === 'OPEN'
      && (c.leftEntityId === entityId
        || c.rightEntityId === entityId))
      ? 0
      : 100;
    score.dimensions = {
      completeness,
      validity,
      duplicateRisk: risk
    };
    score.overall = Math.max(0,
      Math.round((completeness + validity + risk) / 3) - open.filter(f => !this.store.state.qualityRules.find(r => r.id === f.ruleId)?.isSystem).reduce((sum,
        f) => sum + ({
          INFO: 2,
          LOW: 5,
          MEDIUM: 10,
          HIGH: 20,
          CRITICAL: 35
        }[f.severity] ?? 10), 0));
    return {
      findings: this.store.state.qualityFindings.filter(x => x.workspaceId === workspaceId
        && x.entityType === entityType
        && x.entityId === entityId),

      score
    };
  }

  listFindings(actor: ActorContext) {
    this.requirePermission(actor, 'quality.read');
    return this.store.state.qualityFindings.filter(x => x.workspaceId === actor.workspaceId
      && this.access.canAccessCrmRecord(actor,
        x.entityType,
        x.entityId,
        'read'));
  }

  resolveFinding(actor: ActorContext, id: string, ignore = false, comment?: string) {
    this.requirePermission(actor, ignore ? 'quality.ignore' : 'quality.resolve');
    const row = this.store.state.qualityFindings.find(x => x.id === id && x.workspaceId === actor.workspaceId);
    if (!row || !this.access.canAccessCrmRecord(actor, row.entityType, row.entityId, 'read')) throw notFound('Quality finding');
    if (!ignore) {
      this.evaluateQuality(actor.workspaceId, row.entityType, row.entityId);
      if (row.status === 'OPEN') throw conflict('QUALITY_ISSUE_NOT_FIXED', 'Fix the source record before resolving this issue.');
    }
    row.status = ignore ? 'IGNORED' : 'RESOLVED';
    row.resolvedAt = new Date();
    row.resolvedBy = actor.user.id;
    row.resolutionCode = ignore ? 'IGNORED_BY_USER' : 'RESOLVED_BY_USER';
    row.comment = comment ?? null;
    audit(this.store, actor, ignore ? 'QUALITY_FINDING.IGNORED' : 'QUALITY_FINDING.RESOLVED', 'QualityFinding', row.id, null, {
      comment
    });
    return row;
  }

  private applySafeFix(record: any, rule: QualityRule) {
    if (!rule.autoFixPolicy || rule.autoFixPolicy === 'NONE') return;
    const field = rule.condition.field;
    const value = record[field];
    if (typeof value !== 'string') return;
    const next = rule.autoFixPolicy === 'TRIM'
      ? value.trim().replace(/\s+/g,
        ' ')
      : rule.autoFixPolicy === 'LOWERCASE_EMAIL' ? normalizeEmail(value) : rule.autoFixPolicy === 'NORMALIZE_PHONE' ? normalizePhone(value) : value;
    if (next !== value) {
      record[field] = next;
      record.version++;
      record.updatedAt = new Date();
      emitDomainEvent(this.store, {
        workspaceId: record.workspaceId,
        eventType: `CRM.${rule.entityType}.UPDATED`,
        entityType: rule.entityType,
        entityId: record.id,
        changes: {
          fields: [field],
          origin: 'DATA_QUALITY'
        }
      });
    }
  }

  private validateSources(ids: string[]) {
    if (!Array.isArray(ids)
      || ids.length < 2
      || ids.length > 20
      || ids.some(x => typeof x !== 'string'
        || !x)
      || new Set(ids).size !== ids.length) throw badRequest('VALIDATION_FAILED',
        'Provide between two and twenty unique record IDs.');
  }

  private authorizeMerge(actor: ActorContext, type: SupportedCustomerEntity, ids: string[]) {
    this.validateSources(ids);
    this.requirePermission(actor, 'duplicate.merge');
    for (const id of ids) {
      if (!this.access.canAccessCrmRecord(actor,
        type,
        id,
        'update')
        || !this.access.canAccessCrmRecord(actor,
          type,
          id,
          'read')) throw new AppError('MERGE_PERMISSION_DENIED',
            'Merge requires update rights for every source.',
            403);
    }
  }

  private records(workspaceId: string, only?: SupportedCustomerEntity) {
    return (['LEAD', 'CONTACT', 'COMPANY'] as SupportedCustomerEntity[]).filter(x => !only || x === only).flatMap(entityType => {
      const list = entityType === 'LEAD' ? this.store.state.crmLeads : entityType === 'CONTACT' ? this.store.state.crmContacts : this.store.state.crmCompanies;
      return list.filter(x => x.workspaceId === workspaceId && !x.isDeleted).map(x => ({
        entityType,
        id: x.id
      }));
    });
  }

  private record(workspaceId: string, type: string, id: string): any {
    const list = type === 'LEAD'
      ? this.store.state.crmLeads
      : type === 'CONTACT' ? this.store.state.crmContacts : type === 'COMPANY' ? this.store.state.crmCompanies : [];
    return list.find(x => x.id === id && x.workspaceId === workspaceId && !x.isDeleted);
  }

  private communications(type: SupportedCustomerEntity, id: string): Array<{
    id: string;
    type: string;
    value: string;
    normalizedValue: string;
    isPrimary: boolean;
  }> {
    return type === 'LEAD'
      ? this.store.state.crmLeadCommunications.filter(x => x.leadId === id)
      : type === 'CONTACT'
        ? this.store.state.crmContactCommunications.filter(x => x.contactId === id)
        : this.store.state.crmCompanyCommunications.filter(x => x.companyId === id);
  }

  private displayName(type: SupportedCustomerEntity, row: any) {
    return type === 'LEAD'
      ? [row.firstName,
      row.lastName].filter(Boolean).join(' ')
      || row.title
      || row.companyName
      : type === 'CONTACT' ? row.displayName : row.name;
  }

  private unionCommunications(type: SupportedCustomerEntity, ids: string[]) {
    return [...new Map(ids.flatMap(id => this.communications(type,
      id)).map(x => [`${x.type}:${x.type === 'EMAIL' ? normalizeEmail(x.value) : x.type === 'PHONE' ? normalizePhone(x.value)
        || x.value.trim() : x.normalizedValue}`,
      {
        type: x.type,
        value: x.value,
        normalizedValue: x.type === 'EMAIL' ? normalizeEmail(x.value) : x.type === 'PHONE' ? normalizePhone(x.value) : x.normalizedValue
      }])).values()];
  }

  private unionCommunicationsInto(type: SupportedCustomerEntity, ids: string[], survivorId: string, decisions: Array<{
    field: string;
    sourceId: string;
  }> = []) {
    const list: any[] = type === 'LEAD'
      ? this.store.state.crmLeadCommunications
      : type === 'CONTACT' ? this.store.state.crmContactCommunications : this.store.state.crmCompanyCommunications;
    const preferred = new Map<string, string>();
    for (const decision of decisions.filter(d => ['email', 'phone'].includes(d.field))) {
      const comms = this.communications(type, decision.sourceId).filter(c => c.type === decision.field.toUpperCase());
      const selected = comms.find(c => c.isPrimary) ?? comms[0];
      if (selected) preferred.set(selected.type,
        selected.type === 'EMAIL' ? normalizeEmail(selected.value) : normalizePhone(selected.value)
          || selected.value.trim());
    }
    const owner = type === 'LEAD' ? 'leadId' : type === 'CONTACT' ? 'contactId' : 'companyId';
    const selected = list.filter(x => ids.includes(x[owner])).sort((a, b) => Number(b[owner] === survivorId) - Number(a[owner] === survivorId));
    const seen = new Set<string>(),
      primaries = new Set<string>();
    for (const row of selected) {
      const normalized = row.type === 'EMAIL' ? normalizeEmail(row.value) : row.type === 'PHONE' ? normalizePhone(row.value)
        || row.value.trim() : row.normalizedValue;
      const key = `${row.type}:${normalized}`;
      if (seen.has(key)) {
        list.splice(list.indexOf(row), 1);
        continue;
      }
      seen.add(key);
      row[owner] = survivorId;
      row.normalizedValue = normalized;
      row.isPrimary = !primaries.has(row.type);
      primaries.add(row.type);
      row.updatedAt = new Date();
    }
    for (const [type,
      value] of preferred) {
      for (const row of list.filter(x => x[owner] === survivorId
        && x.type === type)) {
        row.isPrimary = row.normalizedValue === value;
      }
    }
  }

  private recordByAnyId(id: string): any {
    return this.store.state.crmLeads.find(x => x.id === id) ?? this.store.state.crmContacts.find(x => x.id === id) ?? this.store.state.crmCompanies.find(x => x.id === id);
  }

  private scalarConflicts(type: SupportedCustomerEntity, rows: Record<string, any>[]) {
    const allowed = type === 'COMPANY'
      ? ['name',
        'website',
        'industry',
        'employeeCount',
        'annualRevenue',
        'addressLine1',
        'addressLine2',
        'city',
        'stateOrProvince',
        'postalCode',
        'countryCode',
        'description']
      : ['title',
        'firstName',
        'lastName',
        'middleName',
        'honorific',
        'jobTitle',
        'companyName',
        'birthDate',
        'addressLine1',
        'addressLine2',
        'city',
        'stateOrProvince',
        'postalCode',
        'countryCode',
        'description'];
    const conflicts: Array<{
      field: string;
      values: Array<{
        sourceId: string;
        value: any;
      }>;
    }> = allowed.filter(field => rows.some(x => field in x) && new Set(rows.map(x => JSON.stringify(x[field] ?? null))).size > 1).map(field => ({
      field,
      values: rows.map(x => ({
        sourceId: x.id,
        value: x[field] ?? null
      }))
    }));
    for (const field of ['email', 'phone']) {
      const values = rows.map(row => {
        const comms = this.communications(type, row.id).filter(c => c.type === field.toUpperCase());
        return {
          sourceId: row.id,
          value: (comms.find(c => c.isPrimary) ?? comms[0])?.value ?? null
        };
      });
      if (new Set(values.map(x => field === 'email' ? normalizeEmail(x.value) : normalizePhone(x.value))).size > 1) conflicts.push({
        field,
        values
      });
    }
    return conflicts;
  }

  private relationCounts(type: SupportedCustomerEntity, ids: string[]) {
    return {
      deals: type === 'CONTACT'
        ? this.store.state.crmDealContacts.filter(x => ids.includes(x.contactId)).length
        : type === 'COMPANY' ? this.store.state.crmDeals.filter(x => x.companyId
          && ids.includes(x.companyId)).length : 0,

      activities: this.store.state.crmActivityBindings.filter(x => x.entityType === type && ids.includes(x.entityId)).length,
      forms: this.store.state.crmFormEntityBindings.filter(x => x.entityType === type && ids.includes(x.entityId)).length
    };
  }

  private rebindRelations(workspaceId: string,
    type: SupportedCustomerEntity,
    oldIds: string[],
    survivorId: string,
    logs: Record<string,
      unknown>[]) {
    const update = (rows: any[], field: string, label: string, unique: string[] = [], typed = false) => {
      for (const row of [...rows].filter(x => x.workspaceId === workspaceId && (!typed || x.entityType === type) && oldIds.includes(x[field]))) {
        const duplicate = unique.length
          && rows.find(x => x !== row
            && x.workspaceId === workspaceId
            && x[field] === survivorId
            && unique.every(key => x[key] === row[key]));
        logs.push({
          relation: label,
          id: row.id,
          from: row[field],
          to: survivorId,
          combined: !!duplicate
        });
        if (duplicate) {
          if (row.isPrimary) duplicate.isPrimary = true;
          rows.splice(rows.indexOf(row), 1);
        } else row[field] = survivorId;
      }
    };
    if (type === 'LEAD') {
      update(this.store.state.crmLeadContacts, 'leadId', 'LEAD_CONTACT', ['contactId']);
      update(this.store.state.crmLeadConversions, 'leadId', 'LEAD_CONVERSION', ['workspaceId']);
    }
    if (type === 'CONTACT') {
      update(this.store.state.crmDealContacts, 'contactId', 'DEAL_CONTACT', ['dealId']);
      update(this.store.state.crmLeadContacts, 'contactId', 'LEAD_CONTACT', ['leadId']);
      update(this.store.state.crmContactCompanies, 'contactId', 'CONTACT_COMPANY', ['companyId']);
      update(this.store.state.crmLeadConversions, 'contactId', 'LEAD_CONVERSION');
      update(this.store.state.customerChannelIdentities, 'contactId', 'CHANNEL_IDENTITY');
    }
    if (type === 'COMPANY') {
      update(this.store.state.crmDeals, 'companyId', 'DEAL_COMPANY');
      update(this.store.state.crmContactCompanies, 'companyId', 'CONTACT_COMPANY', ['contactId']);
      update(this.store.state.crmLeadConversions, 'companyId', 'LEAD_CONVERSION');
      update(this.store.state.customerChannelIdentities, 'companyId', 'CHANNEL_IDENTITY');
    }
    update(this.store.state.crmActivityBindings, 'entityId', 'ACTIVITY', ['activityId', 'entityType'], true);
    update(this.store.state.crmFormEntityBindings, 'entityId', 'FORM_SUBMISSION', ['submissionId', 'entityType'], true);
    update(this.store.state.crmRecordObservers, 'recordId', 'OBSERVER', ['entityType', 'userId'], true);
    update(this.store.state.crmCustomFieldValues, 'entityId', 'CUSTOM_FIELD', ['fieldId', 'entityType', 'ordinal'], true);
    update(this.store.state.crmTimelineEntries, 'entityId', 'TIMELINE', ['sourceEventId', 'projectionKind', 'entityType'], true);
    update(this.store.state.crmTimelineComments, 'entityId', 'COMMENT', [], true);
    for (const touch of this.store.state.attributionTouches.filter(x => x.workspaceId === workspaceId
      && x.crmCustomerType === type
      && x.crmCustomerId
      && oldIds.includes(x.crmCustomerId))) {
      logs.push({
        relation: 'ATTRIBUTION_TOUCH',
        id: touch.id,
        from: touch.crmCustomerId,
        to: survivorId
      });
      touch.crmCustomerId = survivorId;
    }
    for (const link of this.store.state.visitorIdentityLinks.filter(x => x.workspaceId === workspaceId
      && x.crmEntityType === type
      && oldIds.includes(x.crmEntityId))) {
      logs.push({
        relation: 'VISITOR_IDENTITY',
        id: link.id,
        from: link.crmEntityId,
        to: survivorId
      });
      link.crmEntityId = survivorId;
    }
  }
}
