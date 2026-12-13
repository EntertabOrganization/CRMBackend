import type { Prisma, PrismaClient } from '@prisma/client';
import { actorOf, fullApp } from './support/domain';
import { DataQualityScanWorker } from '@/src/server/intelligence/data-quality-worker';
import { lockDataQualityScanJobs } from '@/src/server/intelligence/data-quality-persistence';
import * as persistence from '@/src/server/persistence';

afterEach(() => jest.restoreAllMocks());

async function pendingScan() {
  const f = await fullApp();
  const actor = actorOf(f.app, f.user, f.workspace.id);
  for (let i = 0; i < 205; i++) {
    f.app.crmCore.createCompany(f.user, f.workspace.id, { name: `Worker company ${i}` });
  }
  const job = f.app.intelligence.dataQuality.scan(actor, 'COMPANY', 'worker-scan', true);
  expect(job.status).toBe('RUNNING');
  expect(job.progress.processed).toBe(100);
  return { ...f, job };
}

it('continues queued and running scans in persisted batches without any browser requests', async () => {
  const f = await pendingScan();
  f.job.status = 'QUEUED';
  let durable = structuredClone(f.app.store.state);
  const hydrate = jest.spyOn(persistence, 'hydrateState').mockImplementation(async () => structuredClone(durable));
  const persist = jest.spyOn(persistence, 'persistStateInTransaction').mockImplementation(async (_tx, _before, after) => {
    durable = structuredClone(after);
  });
  const tx = {
    $queryRaw: jest.fn().mockImplementation(async (query: TemplateStringsArray) =>
      query.join('').includes('pg_try_advisory_xact_lock') ? [{ acquired: true }] : [{ id: f.job.id }]),
  };
  const db = {
    $transaction: jest.fn(async (run: (client: unknown) => Promise<unknown>) => run(tx)),
  } as unknown as PrismaClient;
  const worker = new DataQualityScanWorker(db);

  expect(await worker.tick(1)).toEqual({ processed: 1, completed: 0, failed: 0 });
  expect(durable.intelligenceJobs.find(job => job.id === f.job.id)).toMatchObject({
    status: 'RUNNING', progress: { processed: 200, total: 205 },
  });
  expect(await worker.tick(1)).toEqual({ processed: 1, completed: 1, failed: 0 });
  expect(durable.intelligenceJobs.find(job => job.id === f.job.id)).toMatchObject({
    status: 'SUCCEEDED', progress: { processed: 205, total: 205 },
  });
  expect(durable.qualityScores).toHaveLength(205);
  expect(hydrate).toHaveBeenCalledTimes(2);
  expect(persist).toHaveBeenCalledTimes(2);
});

it('does no work while another worker owns the transaction lock', async () => {
  const hydrate = jest.spyOn(persistence, 'hydrateState');
  const tx = { $queryRaw: jest.fn().mockResolvedValue([{ acquired: false }]) };
  const db = {
    $transaction: jest.fn(async (run: (client: unknown) => Promise<unknown>) => run(tx)),
  } as unknown as PrismaClient;
  expect(await new DataQualityScanWorker(db).tick()).toEqual({ processed: 0, completed: 0, failed: 0 });
  expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  expect(hydrate).not.toHaveBeenCalled();
});

it('rechecks the initiating user permissions before processing a worker batch', async () => {
  const f = await pendingScan();
  const owner = f.app.store.state.roles.find(role => role.id === actorOf(f.app, f.user, f.workspace.id).role.id)!;
  owner.isOwnerRole = false;
  f.app.store.state.rolePermissions = f.app.store.state.rolePermissions.filter(permission => permission.roleId !== owner.id);
  expect(f.app.intelligence.dataQuality.processDueScans(1)).toEqual({ processed: 1, completed: 0, failed: 1 });
  expect(f.job.status).toBe('FAILED');
  expect(f.job.progress.processed).toBe(100);
  expect(f.job.error).toContain('authorization');
});

it('rejects stale persisted scan checkpoints instead of overwriting worker progress', async () => {
  const f = await pendingScan();
  const before = structuredClone(f.app.store.state);
  const after = structuredClone(before);
  after.intelligenceJobs[0].progress.processed = 200;
  const tx = { $queryRaw: jest.fn().mockResolvedValue([{ data: JSON.parse(JSON.stringify(before.intelligenceJobs[0])) }]) };
  await expect(lockDataQualityScanJobs(tx as unknown as Prisma.TransactionClient, before, after)).resolves.toBeUndefined();
  expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  tx.$queryRaw.mockResolvedValue([{ data: JSON.parse(JSON.stringify(after.intelligenceJobs[0])) }]);
  await expect(lockDataQualityScanJobs(tx as unknown as Prisma.TransactionClient, before, after))
    .rejects.toMatchObject({ code: 'CONCURRENCY_CONFLICT' });
});
