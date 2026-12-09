ALTER TYPE "CrmPipelineEntityType" ADD VALUE IF NOT EXISTS 'ESTIMATE';

-- Seeded stages keep their lifecycle mapping when their display name changes.
ALTER TABLE "crm_stages" ADD COLUMN IF NOT EXISTS "estimate_status" TEXT;

BEGIN;

INSERT INTO "permissions" ("id", "key", "name", "description", "module", "resource", "action", "is_deleted")
VALUES (gen_random_uuid(), 'estimate.transition', 'estimate.transition', 'estimate.transition permission', 'estimate', 'estimate', 'transition', false)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "role_permissions" ("id", "role_id", "permission_id", "scope", "is_deleted")
SELECT gen_random_uuid(), grant_to_copy."role_id", transition."id", grant_to_copy."scope", false
FROM "role_permissions" AS grant_to_copy
JOIN "roles" AS role ON role."id" = grant_to_copy."role_id" AND role."is_deleted" = false
JOIN "permissions" AS estimate_edit ON estimate_edit."id" = grant_to_copy."permission_id"
  AND estimate_edit."key" = 'estimate.update' AND estimate_edit."is_deleted" = false
JOIN "permissions" AS transition ON transition."key" = 'estimate.transition'
WHERE grant_to_copy."is_deleted" = false
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

COMMIT;
