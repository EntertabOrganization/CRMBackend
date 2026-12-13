-- Add worker claim lease columns to webhook_deliveries for concurrent-safe dispatch and crash recovery.

ALTER TABLE "webhook_deliveries"
  ADD COLUMN IF NOT EXISTS "claim_token" UUID,
  ADD COLUMN IF NOT EXISTS "lease_expires_at" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "webhook_deliveries_status_next_attempt_at_idx"
  ON "webhook_deliveries" ("status", "next_attempt_at");
