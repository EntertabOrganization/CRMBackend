-- Dedicated PostgreSQL tables for outgoing & incoming webhooks and their delivery/request logs.

CREATE TABLE IF NOT EXISTS "webhook_subscriptions" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "target_url" TEXT NOT NULL,
  "secret_hash" TEXT NOT NULL,
  "secret_prefix" TEXT NOT NULL DEFAULT '',
  "signing_secret" TEXT NOT NULL DEFAULT '',
  "event_types" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "headers" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "schema_version" INTEGER NOT NULL DEFAULT 1,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_triggered_at" TIMESTAMPTZ(6),
  "last_status" INTEGER,
  "failure_count" INTEGER NOT NULL DEFAULT 0,

  CONSTRAINT "webhook_subscriptions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "webhook_subscriptions_workspace_id_status_idx"
  ON "webhook_subscriptions" ("workspace_id", "status");

CREATE TABLE IF NOT EXISTS "webhook_deliveries" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "subscription_id" UUID NOT NULL,
  "event_id" TEXT NOT NULL,
  "event_type" TEXT NOT NULL DEFAULT '',
  "original_delivery_id" UUID,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 5,
  "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "body" TEXT NOT NULL,
  "signature" TEXT,
  "last_http_status" INTEGER,
  "last_error" TEXT,
  "response_body" TEXT,
  "duration_ms" INTEGER,
  "is_test" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "delivered_at" TIMESTAMPTZ(6),

  CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "webhook_deliveries_workspace_id_subscription_id_created_at_idx"
  ON "webhook_deliveries" ("workspace_id", "subscription_id", "created_at");

CREATE INDEX IF NOT EXISTS "webhook_deliveries_workspace_id_status_next_attempt_at_idx"
  ON "webhook_deliveries" ("workspace_id", "status", "next_attempt_at");

CREATE TABLE IF NOT EXISTS "incoming_webhooks" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "token_prefix" TEXT NOT NULL,
  "token_hash" TEXT NOT NULL,
  "permissions" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "acting_user_id" UUID NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "ip_allowlist" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "expires_at" TIMESTAMPTZ(6),
  "rate_limit_per_minute" INTEGER NOT NULL DEFAULT 60,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_used_at" TIMESTAMPTZ(6),
  "request_count" INTEGER NOT NULL DEFAULT 0,

  CONSTRAINT "incoming_webhooks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "incoming_webhooks_token_hash_key"
  ON "incoming_webhooks" ("token_hash");

CREATE INDEX IF NOT EXISTS "incoming_webhooks_workspace_id_status_idx"
  ON "incoming_webhooks" ("workspace_id", "status");

CREATE TABLE IF NOT EXISTS "incoming_webhook_logs" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "webhook_id" UUID NOT NULL,
  "method" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "required_permission" TEXT,
  "http_status" INTEGER NOT NULL,
  "outcome" TEXT NOT NULL,
  "ip_address" TEXT,
  "user_agent" TEXT,
  "acting_user_id" UUID,
  "request_summary" JSONB,
  "error_code" TEXT,
  "error_message" TEXT,
  "duration_ms" INTEGER,
  "occurred_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "incoming_webhook_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "incoming_webhook_logs_workspace_id_webhook_id_occurred_at_idx"
  ON "incoming_webhook_logs" ("workspace_id", "webhook_id", "occurred_at");
