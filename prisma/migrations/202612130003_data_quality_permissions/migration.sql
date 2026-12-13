-- Data Quality permission aliases; existing duplicate.* and quality.* grants remain valid.
INSERT INTO permissions (id, key, name, description, module, resource, action, is_deleted)
SELECT gen_random_uuid(), 'data_quality.' || action, 'Data quality ' || action,
       'Data quality ' || action || ' permission', 'data_quality', 'data_quality', action, false
FROM unnest(ARRAY['read','scan','merge','exclude','configure','resolve','ignore']) AS action
ON CONFLICT (key) DO NOTHING;
