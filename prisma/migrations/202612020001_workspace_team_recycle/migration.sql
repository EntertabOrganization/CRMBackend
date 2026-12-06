BEGIN;
ALTER TABLE "workspace_teams" ADD COLUMN IF NOT EXISTS "is_deleted" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "workspace_teams" ADD COLUMN IF NOT EXISTS "deleted_at" TIMESTAMPTZ(6);
CREATE INDEX IF NOT EXISTS "workspace_teams_workspace_id_is_deleted_idx" ON "workspace_teams" ("workspace_id", "is_deleted");
COMMIT;
