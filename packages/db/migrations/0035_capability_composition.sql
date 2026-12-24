-- PLT-042: authority roles, harness capability contracts and the capability
-- composition of each handoff. Forward-only and additive. No GRANT is issued here
-- (privileges live in the two provisioning scripts).
--
--  * agent_roles and harness_contracts are server reference data, seeded from
--    Foundation agents/*.yaml and harnesses/*.yaml (source_sha). The runtime role
--    only reads them; a change is a new migration. Harness contracts are
--    versioned: the highest revision of a harness is in force.
--  * capability_compositions records every composition, also the refused ones
--    (no handoff). Rows of the three tables are immutable.

CREATE TABLE agent_roles (
  id TEXT PRIMARY KEY,
  permissions JSONB NOT NULL,
  forbidden_actions JSONB NOT NULL,
  source_sha TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT agent_roles_lists_check
    CHECK (jsonb_typeof(permissions) = 'array' AND jsonb_typeof(forbidden_actions) = 'array'),
  CONSTRAINT agent_roles_source_sha_check CHECK (source_sha ~ '^[0-9a-f]{40}$')
);

CREATE TABLE harness_contracts (
  harness TEXT NOT NULL,
  version TEXT NOT NULL,
  revision INTEGER NOT NULL,
  capabilities JSONB NOT NULL,
  limitations JSONB NOT NULL,
  supports_browser BOOLEAN NOT NULL,
  supports_tools BOOLEAN NOT NULL,
  supports_structured_output BOOLEAN NOT NULL,
  source_sha TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (harness, version),
  CONSTRAINT harness_contracts_revision_key UNIQUE (harness, revision),
  CONSTRAINT harness_contracts_revision_check CHECK (revision >= 1),
  CONSTRAINT harness_contracts_lists_check
    CHECK (jsonb_typeof(capabilities) = 'array' AND jsonb_typeof(limitations) = 'array'),
  CONSTRAINT harness_contracts_source_sha_check CHECK (source_sha ~ '^[0-9a-f]{40}$')
);

ALTER TABLE execution_step_handoffs
  ADD CONSTRAINT execution_step_handoffs_task_key UNIQUE (id, organization_id, task_id);

CREATE TABLE capability_compositions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  task_id UUID NOT NULL REFERENCES tasks(id),
  blueprint_id UUID NOT NULL,
  blueprint_revision INTEGER NOT NULL,
  step_id TEXT NOT NULL,
  agent_role TEXT NOT NULL REFERENCES agent_roles(id),
  harness TEXT NOT NULL,
  harness_version TEXT NOT NULL,
  status TEXT NOT NULL,
  handoff_id UUID,
  document JSONB NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT capability_compositions_blueprint_fkey
    FOREIGN KEY (blueprint_id, blueprint_revision, organization_id, task_id)
    REFERENCES execution_blueprints(blueprint_id, revision, organization_id, task_id),
  CONSTRAINT capability_compositions_harness_fkey
    FOREIGN KEY (harness, harness_version) REFERENCES harness_contracts(harness, version),
  CONSTRAINT capability_compositions_handoff_fkey
    FOREIGN KEY (handoff_id, organization_id, task_id)
    REFERENCES execution_step_handoffs(id, organization_id, task_id),
  CONSTRAINT capability_compositions_handoff_key UNIQUE (handoff_id),
  CONSTRAINT capability_compositions_status_check CHECK (status IN ('GRANTED', 'BLOCKED', 'UNSUPPORTED')),
  CONSTRAINT capability_compositions_handoff_check CHECK ((status = 'GRANTED') = (handoff_id IS NOT NULL)),
  CONSTRAINT capability_compositions_columns_match_document_check CHECK (COALESCE(
    jsonb_typeof(document) = 'object'
    AND jsonb_typeof(document -> 'denied_capabilities') = 'array'
    AND document ->> 'task_id' = task_id::text
    AND document ->> 'role' = agent_role
    AND (status <> 'GRANTED' OR document -> 'denied_capabilities' = '[]'::jsonb),
    false
  ))
);
CREATE INDEX idx_capability_compositions_task ON capability_compositions(task_id);

-- Foundation 7bdaed7: agents/*.yaml and harnesses/*.yaml.
INSERT INTO agent_roles (id, permissions, forbidden_actions, source_sha) VALUES
  ('architect',
   '["repo_read","docs_write","issue_write"]',
   '["code_write","self_verify","production_approve","self_promote_improvement"]',
   '7bdaed74a09e57b75e307c18c308d3ccbe17dec0'),
  ('developer',
   '["repo_read","branch_create","code_write","command_execute","test_execute","pull_request_write"]',
   '["self_verify","production_approve","production_merge","self_promote_improvement"]',
   '7bdaed74a09e57b75e307c18c308d3ccbe17dec0'),
  ('integrator',
   '["repo_read","branch_create","code_write","test_execute","pull_request_write"]',
   '["self_verify","production_approve","whole_staging_promotion","self_promote_improvement"]',
   '7bdaed74a09e57b75e307c18c308d3ccbe17dec0'),
  ('verifier',
   '["repo_read","diff_read","test_execute","browser_execute","database_read","pull_request_review"]',
   '["code_write","self_repair_reviewed_code","production_approve","self_promote_improvement"]',
   '7bdaed74a09e57b75e307c18c308d3ccbe17dec0');

INSERT INTO harness_contracts (harness, version, revision, capabilities, limitations,
  supports_browser, supports_tools, supports_structured_output, source_sha) VALUES
  ('claude-code', 'foundation-v1', 1,
   '["text","code","repo_read","code_write","command_execute","tool_use"]',
   '["Browser execution is not assumed by the Foundation contract.","Availability of external tools/connectors must be declared at runtime."]',
   FALSE, TRUE, TRUE, '7bdaed74a09e57b75e307c18c308d3ccbe17dec0'),
  ('codex', 'foundation-v1', 1,
   '["text","code","repo_read","code_write","command_execute","tool_use"]',
   '["Browser execution is not assumed by the Foundation contract.","Capability availability must be intersected with the active runtime adapter."]',
   FALSE, TRUE, TRUE, '7bdaed74a09e57b75e307c18c308d3ccbe17dec0'),
  ('cursor', 'foundation-v1', 1,
   '["text","code","repo_read","code_write"]',
   '["Command/tool/browser capabilities are not assumed unless declared by the runtime adapter.","JEV governance and safety rules remain external to editor prompt text."]',
   FALSE, FALSE, FALSE, '7bdaed74a09e57b75e307c18c308d3ccbe17dec0');

CREATE FUNCTION jev_immutable_capability_record()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
BEGIN
  RAISE EXCEPTION 'capability records are append-only; insert a new row'
    USING ERRCODE='23514';
END;
$jev$;

CREATE TRIGGER trg_task_organization_capability_compositions
BEFORE INSERT ON capability_compositions
FOR EACH ROW EXECUTE FUNCTION jev_check_task_organization();
CREATE TRIGGER trg_immutable_agent_roles
BEFORE UPDATE OR DELETE ON agent_roles
FOR EACH ROW EXECUTE FUNCTION jev_immutable_capability_record();
CREATE TRIGGER trg_immutable_harness_contracts
BEFORE UPDATE OR DELETE ON harness_contracts
FOR EACH ROW EXECUTE FUNCTION jev_immutable_capability_record();
CREATE TRIGGER trg_immutable_capability_compositions
BEFORE UPDATE OR DELETE ON capability_compositions
FOR EACH ROW EXECUTE FUNCTION jev_immutable_capability_record();
