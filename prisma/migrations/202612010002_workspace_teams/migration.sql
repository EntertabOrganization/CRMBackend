BEGIN;
CREATE TABLE "workspace_teams" (
  "id" UUID PRIMARY KEY,
  "workspace_id" UUID NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "name" TEXT NOT NULL,
  "description" TEXT,
  CONSTRAINT "workspace_teams_workspace_id_id_key" UNIQUE ("workspace_id", "id")
);
CREATE INDEX "workspace_teams_workspace_id_name_id_idx" ON "workspace_teams" ("workspace_id", "name", "id");
CREATE TABLE "workspace_team_edges" (
  "workspace_id" UUID NOT NULL,
  "parent_id" UUID NOT NULL,
  "child_id" UUID NOT NULL,
  PRIMARY KEY ("workspace_id", "parent_id", "child_id"),
  CONSTRAINT "workspace_team_edges_no_self_parent" CHECK ("parent_id" <> "child_id"),
  FOREIGN KEY ("workspace_id", "parent_id") REFERENCES "workspace_teams"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY ("workspace_id", "child_id") REFERENCES "workspace_teams"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "workspace_team_edges_workspace_id_child_id_parent_id_idx" ON "workspace_team_edges" ("workspace_id", "child_id", "parent_id");
CREATE TABLE "workspace_team_members" (
  "workspace_id" UUID NOT NULL,
  "team_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  PRIMARY KEY ("workspace_id", "team_id", "user_id"),
  FOREIGN KEY ("workspace_id", "team_id") REFERENCES "workspace_teams"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY ("workspace_id", "user_id") REFERENCES "workspace_memberships"("workspace_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "workspace_team_members_workspace_id_user_id_idx" ON "workspace_team_members" ("workspace_id", "user_id");
COMMIT;
