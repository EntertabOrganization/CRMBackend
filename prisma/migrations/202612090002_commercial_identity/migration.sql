-- Resolve duplicate defaults left by older address type changes before enforcing uniqueness.
WITH ranked AS (
  SELECT id, row_number() OVER (
    PARTITION BY workspace_id, data->>'requisiteId', data->>'type'
    ORDER BY data->>'updatedAt' DESC NULLS LAST, id
  ) AS position
  FROM commercial_pack_records
  WHERE collection = 'requisiteAddresses' AND data->>'active' = 'true' AND data->>'isDefaultForType' = 'true'
)
UPDATE commercial_pack_records AS address
SET data = jsonb_set(address.data, '{isDefaultForType}', 'false'::jsonb)
FROM ranked WHERE ranked.id = address.id AND ranked.position > 1;

CREATE UNIQUE INDEX commercial_pack_address_type_default_uq
  ON commercial_pack_records (workspace_id, (data->>'requisiteId'), (data->>'type'))
  WHERE collection = 'requisiteAddresses' AND data->>'active' = 'true' AND data->>'isDefaultForType' = 'true';

CREATE FUNCTION commercial_snapshot_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'COMMERCIAL_SNAPSHOT_IMMUTABLE' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER commercial_snapshot_immutable
  BEFORE UPDATE OR DELETE ON commercial_pack_records
  FOR EACH ROW WHEN (OLD.collection = 'commercialSnapshots')
  EXECUTE FUNCTION commercial_snapshot_immutable();
