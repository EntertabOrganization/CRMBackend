-- WhatsApp Web (Evolution API) Contact Center connection invariants.
-- Enforces unique active Evolution instance names across commercial_pack_records channelConnections.
CREATE UNIQUE INDEX IF NOT EXISTS "commercial_pack_whatsapp_evolution_instance_uq"
  ON "commercial_pack_records" (("data"->>'evolutionInstanceName'))
  WHERE "collection" = 'channelConnections'
    AND "data"->>'evolutionInstanceName' IS NOT NULL
    AND COALESCE("data"->>'status', '') <> 'DISABLED';
