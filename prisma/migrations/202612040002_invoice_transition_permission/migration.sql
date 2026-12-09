BEGIN;

INSERT INTO "permissions" ("id", "key", "name", "description", "module", "resource", "action", "is_deleted")
VALUES (gen_random_uuid(), 'invoice.transition', 'invoice.transition', 'invoice.transition permission', 'invoice', 'invoice', 'transition', false)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "role_permissions" ("id", "role_id", "permission_id", "scope", "is_deleted")
SELECT gen_random_uuid(), grant_to_copy."role_id", transition."id", grant_to_copy."scope", false
FROM "role_permissions" AS grant_to_copy
JOIN "roles" AS role ON role."id" = grant_to_copy."role_id" AND role."is_deleted" = false
JOIN "permissions" AS draft_edit ON draft_edit."id" = grant_to_copy."permission_id"
  AND draft_edit."key" = 'invoice.update_draft' AND draft_edit."is_deleted" = false
JOIN "permissions" AS transition ON transition."key" = 'invoice.transition'
WHERE grant_to_copy."is_deleted" = false
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

COMMIT;
