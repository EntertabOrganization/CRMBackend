import type { Prisma } from '@prisma/client';
import { conflict } from '../errors';
import type { DbState } from '../store';
import { stableHash } from './shared';

type MergeSourceRow = { version: number; is_deleted: boolean };

/** Fence overlapping merges across API processes inside the shared transaction. */
export async function lockDataQualityMerges(
  tx: Prisma.TransactionClient,
  before: DbState,
  after: DbState,
) {
  const previous = new Set(before.mergeOperations.map(row => row.id));
  const merges = after.mergeOperations.filter(row => !previous.has(row.id));
  const sources = merges
    .flatMap(merge => merge.sourceIds.map(id => ({ merge, id })))
    .sort((a, b) => `${a.merge.entityType}:${a.id}`.localeCompare(`${b.merge.entityType}:${b.id}`));

  for (const { merge, id } of sources) {
    let rows: MergeSourceRow[];
    if (merge.entityType === 'LEAD') {
      rows = await tx.$queryRaw<MergeSourceRow[]>`
        SELECT version, is_deleted FROM crm_leads
        WHERE id = ${id}::uuid AND workspace_id = ${merge.workspaceId}::uuid
        FOR UPDATE
      `;
    } else if (merge.entityType === 'CONTACT') {
      rows = await tx.$queryRaw<MergeSourceRow[]>`
        SELECT version, is_deleted FROM crm_contacts
        WHERE id = ${id}::uuid AND workspace_id = ${merge.workspaceId}::uuid
        FOR UPDATE
      `;
    } else {
      rows = await tx.$queryRaw<MergeSourceRow[]>`
        SELECT version, is_deleted FROM crm_companies
        WHERE id = ${id}::uuid AND workspace_id = ${merge.workspaceId}::uuid
        FOR UPDATE
      `;
    }
    const [row] = rows;
    const collection = merge.entityType === 'LEAD'
      ? before.crmLeads
      : merge.entityType === 'CONTACT' ? before.crmContacts : before.crmCompanies;

    // Sources created and merged within one unit have no database row yet.
    if (!row && !collection.some(source => source.id === id && source.workspaceId === merge.workspaceId)) {
      continue;
    }
    if (!row || row.is_deleted || row.version !== merge.sourceVersions[id]) {
      throw conflict('MERGE_CONCURRENT_MODIFICATION', 'A merge source changed. Refresh the preview and retry.');
    }
  }
}

/** A browser retry and a worker tick cannot commit the same stale checkpoint. */
export async function lockDataQualityScanJobs(
  tx: Prisma.TransactionClient,
  before: DbState,
  after: DbState,
) {
  // Compare the JSON representation used by the generic persistence layer.
  const persistedHash = (value: unknown) => stableHash(JSON.parse(JSON.stringify(value)));
  const previous = new Map(before.intelligenceJobs.map(job => [job.id, job]));
  const changed = after.intelligenceJobs
    .filter(job => ['DUPLICATE_SCAN', 'QUALITY_SCAN'].includes(job.type)
      && previous.has(job.id)
      && persistedHash(previous.get(job.id)) !== persistedHash(job))
    .sort((a, b) => a.id.localeCompare(b.id));

  for (const job of changed) {
    const [row] = await tx.$queryRaw<Array<{ data: unknown }>>`
      SELECT data FROM commercial_pack_records
      WHERE id = ${job.id}::uuid
        AND workspace_id = ${job.workspaceId}::uuid
        AND collection = 'intelligenceJobs'
      FOR UPDATE
    `;
    if (!row || persistedHash(row.data) !== persistedHash(previous.get(job.id))) {
      throw conflict('CONCURRENCY_CONFLICT', 'Scan progress changed concurrently. Refresh and retry.');
    }
  }
}
