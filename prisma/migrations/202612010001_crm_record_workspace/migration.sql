BEGIN;
ALTER TABLE refresh_sessions
  ADD COLUMN ip_address TEXT,
  ADD COLUMN user_agent TEXT,
  ADD COLUMN device_name TEXT,
  ADD COLUMN created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN last_active_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE crm_pipelines ADD COLUMN role_access JSONB NOT NULL DEFAULT '{}';
ALTER TABLE crm_stages ADD COLUMN description TEXT, ADD COLUMN color TEXT;

-- Upgrade only active defaults with the original three-stage configuration.
CREATE TEMP TABLE crm_builtin_pipeline_upgrade ON COMMIT DROP AS
SELECT p.id, p.workspace_id, p.entity_type::text AS entity_type
FROM crm_pipelines p
JOIN crm_stages s ON s.pipeline_id = p.id AND s.is_active
WHERE p.is_default AND p.is_active AND NOT p.transition_rules_enabled
  AND p.normalized_name = CASE p.entity_type::text WHEN 'LEAD' THEN 'default lead pipeline' ELSE 'default deal pipeline' END
GROUP BY p.id
HAVING array_agg(s.name ORDER BY s.position) =
  CASE p.entity_type::text WHEN 'LEAD' THEN ARRAY['New','Qualified','Disqualified'] ELSE ARRAY['New','Won','Lost'] END;

CREATE TEMP TABLE crm_builtin_stage_upgrade ON COMMIT DROP AS
SELECT * FROM (VALUES
  ('LEAD', 'New', 'New Lead', 'Newly registered lead with no action taken.', '#a8aebd', 10, 'PROGRESS'),
  ('LEAD', NULL, 'Contacting', 'Sales representative is attempting to reach the lead.', '#75b8ff', 20, 'PROGRESS'),
  ('LEAD', NULL, 'Contacted', 'Successful communication with the lead.', '#bea4ff', 30, 'PROGRESS'),
  ('LEAD', NULL, 'Qualifying', 'Evaluating needs, budget, interest and purchase readiness.', '#ffba71', 40, 'PROGRESS'),
  ('LEAD', 'Qualified', 'Qualified', 'Lead is suitable and ready to become a deal.', '#7bd8a3', 50, 'SUCCESS'),
  ('LEAD', 'Disqualified', 'Disqualified', 'Lead is unsuitable or has no sales potential.', '#ff979d', 60, 'FAILURE'),
  ('DEAL', 'New', 'New Deal', 'A new qualified sales opportunity.', '#ffc800', 10, 'PROGRESS'),
  ('DEAL', NULL, 'Needs Analysis', 'Understanding customer requirements.', '#82baff', 20, 'PROGRESS'),
  ('DEAL', NULL, 'Presentation / Demo', 'Presenting the product or service.', '#bea4ff', 30, 'PROGRESS'),
  ('DEAL', NULL, 'Proposal Sent', 'Quotation or commercial proposal submitted.', '#ffba71', 40, 'PROGRESS'),
  ('DEAL', NULL, 'Negotiation', 'Discussing pricing, requirements and terms.', '#ffdb67', 50, 'PROGRESS'),
  ('DEAL', NULL, 'Awaiting Confirmation', 'Waiting for final approval or contract signature.', '#8fd9dd', 60, 'PROGRESS'),
  ('DEAL', 'Won', 'Closed Won', 'Successfully completed sale.', '#7bd8a3', 70, 'SUCCESS'),
  ('DEAL', 'Lost', 'Closed Lost', 'Unsuccessful sales opportunity.', '#ff979d', 80, 'FAILURE')
) AS s(entity_type, prior_name, name, description, color, position, semantic_type);

UPDATE crm_stages s
SET name = d.name, description = d.description, color = d.color, position = d.position,
    updated_at = CURRENT_TIMESTAMP, version = s.version + 1
FROM crm_builtin_pipeline_upgrade p JOIN crm_builtin_stage_upgrade d USING (entity_type)
WHERE s.pipeline_id = p.id AND s.is_active AND s.name = d.prior_name;

INSERT INTO crm_stages (id, workspace_id, pipeline_id, name, description, color, position, semantic_type, is_default, is_active, created_at, updated_at, version)
SELECT gen_random_uuid(), p.workspace_id, p.id, d.name, d.description, d.color, d.position,
       d.semantic_type::"CrmStageSemanticType", false, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1
FROM crm_builtin_pipeline_upgrade p JOIN crm_builtin_stage_upgrade d USING (entity_type)
WHERE d.prior_name IS NULL;
COMMIT;
