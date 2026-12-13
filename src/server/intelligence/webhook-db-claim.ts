import type { PrismaClient } from '@prisma/client';

/**
 * Atomic, cross-process claim for due outgoing webhook deliveries.
 * Claims PENDING deliveries, RETRY_WAIT deliveries whose next_attempt_at <= now,
 * and stuck DELIVERING deliveries whose lease has expired, skipping paused/disabled/deleted subscriptions.
 * FOR UPDATE OF cand SKIP LOCKED guarantees two concurrent workers never claim the same delivery.
 */
export async function claimDueWebhookDeliveriesInDb(
  prisma: PrismaClient,
  limit: number,
  claimToken: string,
  now: Date,
  leaseMs: number,
): Promise<string[]> {
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    UPDATE "webhook_deliveries" AS d
       SET "status" = 'DELIVERING',
           "claim_token" = CAST(${claimToken} AS uuid),
           "lease_expires_at" = ${leaseExpiresAt}
     WHERE d."id" IN (
       SELECT cand."id"
         FROM "webhook_deliveries" cand
         JOIN "webhook_subscriptions" sub
           ON sub."id" = cand."subscription_id"
          AND sub."workspace_id" = cand."workspace_id"
          AND sub."status" = 'ACTIVE'
        WHERE cand."status" = 'PENDING'
           OR (cand."status" = 'RETRY_WAIT' AND cand."next_attempt_at" <= ${now})
           OR (cand."status" = 'DELIVERING' AND (cand."lease_expires_at" IS NULL OR cand."lease_expires_at" <= ${now}))
        ORDER BY cand."next_attempt_at" ASC, cand."created_at" ASC, cand."id" ASC
        LIMIT ${limit}
        FOR UPDATE OF cand SKIP LOCKED
     )
    RETURNING d."id"::text AS "id"
  `;
  return rows.map((row) => row.id);
}
