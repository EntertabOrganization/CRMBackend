-- Five-digit email verification codes.
ALTER TABLE "email_verification_tokens"
  ADD COLUMN "code_hash" TEXT,
  ADD COLUMN "code_expires_at" TIMESTAMP(3),
  ADD COLUMN "code_attempts" INTEGER NOT NULL DEFAULT 0;

-- Default lost reasons for Workspaces that have none. FAILURE stages require one.
INSERT INTO "crm_lost_reasons" ("id", "workspace_id", "name", "is_active", "is_system")
SELECT gen_random_uuid(), w."id", r.name, true, true
FROM "workspaces" w
CROSS JOIN (VALUES ('Price too high'), ('Chose a competitor'), ('No budget'), ('No response'), ('Not a good fit'), ('Other')) AS r(name)
WHERE NOT EXISTS (SELECT 1 FROM "crm_lost_reasons" l WHERE l."workspace_id" = w."id");

-- Owner roles hold explicit grants because the dedicated-privilege modules have no owner bypass.
-- Only roles without any grant are seeded, so deliberately narrowed roles stay as they are.
INSERT INTO "role_permissions" ("id", "role_id", "permission_id", "scope", "is_deleted")
SELECT gen_random_uuid(), r."id", p."id", 'WORKSPACE', false
FROM "roles" r
JOIN "permissions" p ON p."is_deleted" = false
WHERE r."is_owner_role" = true AND r."is_system" = true AND r."is_deleted" = false
  AND NOT EXISTS (SELECT 1 FROM "role_permissions" rp WHERE rp."role_id" = r."id");
