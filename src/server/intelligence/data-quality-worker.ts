import type { PrismaClient } from '@prisma/client';
import { AccessService } from '../access-service';
import { hydrateState, persistStateInTransaction } from '../persistence';
import { InMemoryStore } from '../store';
import { DataQualityService } from './data-quality';
import { SharedJobService } from './shared';

/** Each tick commits a bounded batch; the transaction lock fences competing workers. */
export class DataQualityScanWorker {
  constructor(private readonly db: PrismaClient) {}

  async tick(limit = 5) {
    return this.db.$transaction(async tx => {
      const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>`
        SELECT pg_try_advisory_xact_lock(hashtextextended('data-quality-scans', 0)) AS acquired
      `;
      if (!lock?.acquired) return { processed: 0, completed: 0, failed: 0 };

      const pending = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM commercial_pack_records
        WHERE collection = 'intelligenceJobs'
          AND data->>'type' IN ('DUPLICATE_SCAN', 'QUALITY_SCAN')
          AND data->>'status' IN ('QUEUED', 'RUNNING')
          AND COALESCE((data->>'runAt')::timestamptz, NOW()) <= NOW()
        LIMIT 1
      `;
      if (!pending.length) return { processed: 0, completed: 0, failed: 0 };

      const before = await hydrateState(tx);
      const store = new InMemoryStore();
      store.state = structuredClone(before);
      const service = new DataQualityService(store, new AccessService(store), new SharedJobService(store));
      const result = service.processDueScans(limit);
      await persistStateInTransaction(tx, before, store.state);
      return result;
    }, { maxWait: 10_000, timeout: 30_000 });
  }
}
