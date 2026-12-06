CREATE TABLE "entity_translations" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" TEXT NOT NULL,
    "field" TEXT NOT NULL DEFAULT 'name',
    "locale" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "updated_by" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "entity_translations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "entity_translations_workspace_id_entity_type_entity_id_field_locale_key" ON "entity_translations"("workspace_id", "entity_type", "entity_id", "field", "locale");
CREATE INDEX "entity_translations_workspace_id_entity_type_idx" ON "entity_translations"("workspace_id", "entity_type");
