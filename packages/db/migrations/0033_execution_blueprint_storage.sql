-- PLT-041 (PR 1): storage of ExecutionBlueprint, PlanRevision, AdaptiveWorkflow,
-- context retrieval runs, ContextPack and ExecutionStepHandoff. Forward-only and
-- additive: six append-only tables. No GRANT is issued here (privileges live in
-- the two provisioning scripts).
--
--  * As in 0031: rows are immutable, the Foundation document is stored as JSONB
--    and a CHECK keeps the flat columns equal to it. UUIDs inside documents must
--    be the canonical lowercase text of the columns.
--  * tasks has no organization column (it is that of its project). A project's
--    organization and a task's project never change for the runtime role, so an
--    insert trigger (tasks -> projects) is enough; between the new tables the
--    organization and task travel in composite foreign keys.
--  * One blueprint per task: partial unique index on revision 1, plus a trigger
--    that only accepts revision N when N-1 exists for the same blueprint and task.
--  * Every revision > 1 needs its plan_revision: deferred foreign key from a
--    generated column, checked at COMMIT.
--  * Stale revisions: inserting a revision or a handoff takes the advisory lock
--    hashtextextended('jev:blueprint:' || blueprint_id, 0), the same one the
--    service must take.

CREATE TABLE execution_blueprints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  task_id UUID NOT NULL REFERENCES tasks(id),
  blueprint_id UUID NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  -- Only used by the deferred foreign key to plan_revisions; never written.
  plan_to_revision INTEGER GENERATED ALWAYS AS (CASE WHEN revision > 1 THEN revision END) STORED,
  document JSONB NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT execution_blueprints_revision_check CHECK (revision >= 1),
  CONSTRAINT execution_blueprints_created_by_check CHECK (created_by ~ '[^[:space:]]'),
  CONSTRAINT execution_blueprints_document_check CHECK (jsonb_typeof(document) = 'object'),
  -- Strictly true: a missing key or a wrong JSON type never passes.
  CONSTRAINT execution_blueprints_columns_match_document_check CHECK (COALESCE(
    jsonb_typeof(document -> 'blueprint_id') = 'string'
    AND jsonb_typeof(document -> 'task_id') = 'string'
    AND jsonb_typeof(document -> 'revision') = 'number'
    AND document ->> 'blueprint_id' = blueprint_id::text
    AND document ->> 'task_id' = task_id::text
    AND document -> 'revision' = to_jsonb(revision),
    false
  )),
  CONSTRAINT execution_blueprints_revision_key UNIQUE (blueprint_id, revision),
  CONSTRAINT execution_blueprints_organization_key UNIQUE (blueprint_id, revision, organization_id),
  CONSTRAINT execution_blueprints_task_key UNIQUE (blueprint_id, revision, organization_id, task_id)
);
CREATE UNIQUE INDEX execution_blueprints_one_per_task_key
  ON execution_blueprints(task_id) WHERE revision = 1;
CREATE INDEX idx_execution_blueprints_task ON execution_blueprints(task_id, revision);

CREATE TABLE plan_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  blueprint_id UUID NOT NULL,
  from_revision INTEGER NOT NULL,
  to_revision INTEGER NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  document JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT plan_revisions_sequence_check CHECK (from_revision >= 1 AND to_revision = from_revision + 1),
  CONSTRAINT plan_revisions_actor_check CHECK (actor ~ '[^[:space:]]'),
  CONSTRAINT plan_revisions_reason_check CHECK (reason ~ '[^[:space:]]'),
  CONSTRAINT plan_revisions_document_check CHECK (jsonb_typeof(document) = 'object'),
  CONSTRAINT plan_revisions_columns_match_document_check CHECK (COALESCE(
    jsonb_typeof(document -> 'revision_id') = 'string'
    AND jsonb_typeof(document -> 'blueprint_id') = 'string'
    AND jsonb_typeof(document -> 'from_revision') = 'number'
    AND jsonb_typeof(document -> 'to_revision') = 'number'
    AND jsonb_typeof(document -> 'actor') = 'string'
    AND jsonb_typeof(document -> 'reason') = 'string'
    AND document ->> 'revision_id' = id::text
    AND document ->> 'blueprint_id' = blueprint_id::text
    AND document -> 'from_revision' = to_jsonb(from_revision)
    AND document -> 'to_revision' = to_jsonb(to_revision)
    AND document ->> 'actor' = actor
    AND document ->> 'reason' = reason,
    false
  )),
  CONSTRAINT plan_revisions_to_revision_key UNIQUE (blueprint_id, to_revision),
  CONSTRAINT plan_revisions_from_fkey FOREIGN KEY (blueprint_id, from_revision, organization_id)
    REFERENCES execution_blueprints(blueprint_id, revision, organization_id),
  CONSTRAINT plan_revisions_to_fkey FOREIGN KEY (blueprint_id, to_revision, organization_id)
    REFERENCES execution_blueprints(blueprint_id, revision, organization_id)
);
ALTER TABLE execution_blueprints ADD CONSTRAINT execution_blueprints_plan_revision_fkey
  FOREIGN KEY (blueprint_id, plan_to_revision)
  REFERENCES plan_revisions(blueprint_id, to_revision) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE adaptive_workflows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  task_id UUID NOT NULL REFERENCES tasks(id),
  version INTEGER NOT NULL DEFAULT 1,
  document JSONB NOT NULL,
  intent_id UUID,
  risk TEXT NOT NULL,
  change_radius TEXT NOT NULL,
  intent_depth TEXT NOT NULL,
  budget_class TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT adaptive_workflows_intent_fkey
    FOREIGN KEY (intent_id, organization_id) REFERENCES intent_briefs(id, organization_id),
  CONSTRAINT adaptive_workflows_version_check CHECK (version >= 1),
  CONSTRAINT adaptive_workflows_risk_check CHECK (risk IN ('R0', 'R1', 'R2', 'R3', 'R4')),
  CONSTRAINT adaptive_workflows_change_radius_check
    CHECK (change_radius IN ('LOCAL', 'COMPONENT', 'CROSS_LAYER', 'ARCHITECTURAL', 'PRODUCT')),
  CONSTRAINT adaptive_workflows_intent_depth_check CHECK (intent_depth IN ('L0', 'L1', 'L2', 'L3', 'L4')),
  CONSTRAINT adaptive_workflows_budget_class_check
    CHECK (budget_class IN ('LIGHT', 'STANDARD', 'DEEP', 'CRITICAL')),
  CONSTRAINT adaptive_workflows_document_check CHECK (jsonb_typeof(document) = 'object'),
  CONSTRAINT adaptive_workflows_columns_match_document_check CHECK (COALESCE(
    jsonb_typeof(document -> 'workflow_id') = 'string'
    AND jsonb_typeof(document -> 'task_id') = 'string'
    AND jsonb_typeof(document -> 'risk') = 'string'
    AND jsonb_typeof(document -> 'change_radius') = 'string'
    AND jsonb_typeof(document -> 'intent_depth') = 'string'
    AND jsonb_typeof(document -> 'budget_class') = 'string'
    AND document ->> 'workflow_id' = id::text
    AND document ->> 'task_id' = task_id::text
    AND document ->> 'risk' = risk
    AND document ->> 'change_radius' = change_radius
    AND document ->> 'intent_depth' = intent_depth
    AND document ->> 'budget_class' = budget_class,
    false
  )),
  CONSTRAINT adaptive_workflows_task_version_key UNIQUE (task_id, version)
);

CREATE TABLE context_retrieval_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  task_id UUID NOT NULL REFERENCES tasks(id),
  plan JSONB NOT NULL,
  iterations_used INTEGER NOT NULL,
  budget_used INTEGER NOT NULL,
  status TEXT NOT NULL,
  block_reason TEXT,
  rounds JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT context_retrieval_runs_usage_check CHECK (iterations_used >= 0 AND budget_used >= 0),
  CONSTRAINT context_retrieval_runs_status_check CHECK (status IN ('READY', 'BLOCKED')),
  CONSTRAINT context_retrieval_runs_block_reason_check CHECK (
    (status = 'BLOCKED') = (block_reason IS NOT NULL)
    AND (block_reason IS NULL OR block_reason ~ '[^[:space:]]')),
  CONSTRAINT context_retrieval_runs_rounds_check CHECK (jsonb_typeof(rounds) = 'array'),
  CONSTRAINT context_retrieval_runs_columns_match_document_check CHECK (COALESCE(
    jsonb_typeof(plan) = 'object'
    AND jsonb_typeof(plan -> 'task_id') = 'string'
    AND plan ->> 'task_id' = task_id::text,
    false
  )),
  CONSTRAINT context_retrieval_runs_task_key UNIQUE (id, organization_id, task_id)
);
CREATE INDEX idx_context_retrieval_runs_task ON context_retrieval_runs(task_id);

CREATE TABLE context_packs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  task_id UUID NOT NULL REFERENCES tasks(id),
  retrieval_run_id UUID,
  version INTEGER NOT NULL DEFAULT 1,
  document JSONB NOT NULL,
  token_budget INTEGER NOT NULL,
  measured_tokens INTEGER NOT NULL,
  measurement_method TEXT NOT NULL,
  status TEXT NOT NULL,
  block_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT context_packs_retrieval_run_fkey FOREIGN KEY (retrieval_run_id, organization_id, task_id)
    REFERENCES context_retrieval_runs(id, organization_id, task_id),
  CONSTRAINT context_packs_version_check CHECK (version >= 1),
  CONSTRAINT context_packs_tokens_check CHECK (token_budget >= 1 AND measured_tokens >= 0),
  CONSTRAINT context_packs_measurement_method_check CHECK (measurement_method ~ '[^[:space:]]'),
  CONSTRAINT context_packs_status_check CHECK (status IN ('READY', 'BLOCKED')),
  CONSTRAINT context_packs_block_reason_check CHECK (
    (status = 'BLOCKED') = (block_reason IS NOT NULL)
    AND (block_reason IS NULL OR block_reason ~ '[^[:space:]]')),
  CONSTRAINT context_packs_document_check CHECK (jsonb_typeof(document) = 'object'),
  CONSTRAINT context_packs_columns_match_document_check CHECK (COALESCE(
    jsonb_typeof(document -> 'task_id') = 'string'
    AND jsonb_typeof(document -> 'token_or_size_budget') = 'number'
    AND jsonb_typeof(document -> 'missing_required') = 'array'
    AND document ->> 'task_id' = task_id::text
    AND document -> 'token_or_size_budget' = to_jsonb(token_budget),
    false
  )),
  CONSTRAINT context_packs_ready_check CHECK (status <> 'READY' OR COALESCE(
    document -> 'missing_required' = '[]'::jsonb AND measured_tokens <= token_budget,
    false
  )),
  CONSTRAINT context_packs_task_version_key UNIQUE (task_id, version),
  CONSTRAINT context_packs_task_key UNIQUE (id, organization_id, task_id)
);

CREATE TABLE execution_step_handoffs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  task_id UUID NOT NULL REFERENCES tasks(id),
  blueprint_id UUID NOT NULL,
  blueprint_revision INTEGER NOT NULL,
  step_id TEXT NOT NULL,
  context_pack_id UUID NOT NULL,
  document JSONB NOT NULL,
  -- REQ-BLP-006: optional in the Foundation schema, mandatory here.
  authorized_resources JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT execution_step_handoffs_blueprint_fkey
    FOREIGN KEY (blueprint_id, blueprint_revision, organization_id, task_id)
    REFERENCES execution_blueprints(blueprint_id, revision, organization_id, task_id),
  CONSTRAINT execution_step_handoffs_context_pack_fkey
    FOREIGN KEY (context_pack_id, organization_id, task_id)
    REFERENCES context_packs(id, organization_id, task_id),
  CONSTRAINT execution_step_handoffs_step_id_check CHECK (step_id <> ''),
  CONSTRAINT execution_step_handoffs_authorized_resources_check
    CHECK (jsonb_typeof(authorized_resources) = 'array'),
  CONSTRAINT execution_step_handoffs_document_check CHECK (jsonb_typeof(document) = 'object'),
  CONSTRAINT execution_step_handoffs_columns_match_document_check CHECK (COALESCE(
    jsonb_typeof(document -> 'handoff_id') = 'string'
    AND jsonb_typeof(document -> 'task_id') = 'string'
    AND jsonb_typeof(document -> 'blueprint_id') = 'string'
    AND jsonb_typeof(document -> 'blueprint_revision') = 'number'
    AND jsonb_typeof(document -> 'step_id') = 'string'
    AND jsonb_typeof(document -> 'context_pack_ref') = 'string'
    AND document ->> 'handoff_id' = id::text
    AND document ->> 'task_id' = task_id::text
    AND document ->> 'blueprint_id' = blueprint_id::text
    AND document -> 'blueprint_revision' = to_jsonb(blueprint_revision)
    AND document ->> 'step_id' = step_id
    AND document ->> 'context_pack_ref' = context_pack_id::text
    AND document -> 'authorized_resources' = authorized_resources,
    false
  ))
);
CREATE INDEX idx_execution_step_handoffs_task ON execution_step_handoffs(task_id);

CREATE FUNCTION jev_check_task_organization()
RETURNS trigger LANGUAGE plpgsql
AS $jev$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM tasks t JOIN projects p ON p.id = t.project_id
     WHERE t.id = NEW.task_id AND p.organization_id = NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'task does not belong to the organization of the row'
      USING ERRCODE='23503';
  END IF;
  RETURN NEW;
END;
$jev$;

CREATE FUNCTION jev_serialize_blueprint_revision()
RETURNS trigger LANGUAGE plpgsql
AS $jev$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('jev:blueprint:' || NEW.blueprint_id, 0));
  IF NEW.revision > 1 AND NOT EXISTS (
    SELECT 1 FROM execution_blueprints b
     WHERE b.blueprint_id = NEW.blueprint_id AND b.revision = NEW.revision - 1
       AND b.task_id = NEW.task_id
  ) THEN
    RAISE EXCEPTION 'a blueprint revision must follow the previous one of the same task'
      USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$jev$;

CREATE FUNCTION jev_guard_step_handoff()
RETURNS trigger LANGUAGE plpgsql
AS $jev$
DECLARE
  pack_status TEXT;
BEGIN
  -- A snapshot taken before the lock would hide a newer committed revision.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'execution step handoffs require READ COMMITTED' USING ERRCODE='25001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('jev:blueprint:' || NEW.blueprint_id, 0));
  IF EXISTS (
    SELECT 1 FROM execution_blueprints b
     WHERE b.blueprint_id = NEW.blueprint_id AND b.revision > NEW.blueprint_revision
  ) THEN
    RAISE EXCEPTION 'stale blueprint revision: a newer revision exists' USING ERRCODE='40001';
  END IF;
  -- REQ-CTX-005/008. After the lock, and requiring a visible pack: one that commits
  -- while this insert waits would otherwise reach the foreign key unchecked.
  SELECT c.status INTO pack_status FROM context_packs c WHERE c.id = NEW.context_pack_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the context pack of the handoff does not exist' USING ERRCODE='23503';
  END IF;
  IF pack_status <> 'READY' THEN
    RAISE EXCEPTION 'a handoff requires a READY context pack' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$jev$;

CREATE FUNCTION jev_immutable_blueprint_record()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
BEGIN
  RAISE EXCEPTION 'blueprint and context records are append-only; insert a new row'
    USING ERRCODE='23514';
END;
$jev$;

-- Same pinning as 0009 for the functions that read tables.
DO $jev_harden$
DECLARE
  function_name text;
  owner_schema text := current_schema();
BEGIN
  FOREACH function_name IN ARRAY ARRAY[
    'jev_check_task_organization',
    'jev_serialize_blueprint_revision',
    'jev_guard_step_handoff'
  ] LOOP
    EXECUTE format(
      'ALTER FUNCTION %I.%I() SET search_path = pg_catalog, %I, pg_temp',
      owner_schema, function_name, owner_schema
    );
  END LOOP;
END;
$jev_harden$;
CREATE TRIGGER trg_task_organization_execution_blueprints
BEFORE INSERT ON execution_blueprints
FOR EACH ROW EXECUTE FUNCTION jev_check_task_organization();
CREATE TRIGGER trg_task_organization_adaptive_workflows
BEFORE INSERT ON adaptive_workflows
FOR EACH ROW EXECUTE FUNCTION jev_check_task_organization();
CREATE TRIGGER trg_task_organization_context_retrieval_runs
BEFORE INSERT ON context_retrieval_runs
FOR EACH ROW EXECUTE FUNCTION jev_check_task_organization();
CREATE TRIGGER trg_task_organization_context_packs
BEFORE INSERT ON context_packs
FOR EACH ROW EXECUTE FUNCTION jev_check_task_organization();
CREATE TRIGGER trg_serialize_blueprint_revision
BEFORE INSERT ON execution_blueprints
FOR EACH ROW EXECUTE FUNCTION jev_serialize_blueprint_revision();
CREATE TRIGGER trg_guard_step_handoff
BEFORE INSERT ON execution_step_handoffs
FOR EACH ROW EXECUTE FUNCTION jev_guard_step_handoff();
CREATE TRIGGER trg_immutable_execution_blueprints
BEFORE UPDATE OR DELETE ON execution_blueprints
FOR EACH ROW EXECUTE FUNCTION jev_immutable_blueprint_record();
CREATE TRIGGER trg_immutable_plan_revisions
BEFORE UPDATE OR DELETE ON plan_revisions
FOR EACH ROW EXECUTE FUNCTION jev_immutable_blueprint_record();
CREATE TRIGGER trg_immutable_adaptive_workflows
BEFORE UPDATE OR DELETE ON adaptive_workflows
FOR EACH ROW EXECUTE FUNCTION jev_immutable_blueprint_record();
CREATE TRIGGER trg_immutable_context_retrieval_runs
BEFORE UPDATE OR DELETE ON context_retrieval_runs
FOR EACH ROW EXECUTE FUNCTION jev_immutable_blueprint_record();
CREATE TRIGGER trg_immutable_context_packs
BEFORE UPDATE OR DELETE ON context_packs
FOR EACH ROW EXECUTE FUNCTION jev_immutable_blueprint_record();
CREATE TRIGGER trg_immutable_execution_step_handoffs
BEFORE UPDATE OR DELETE ON execution_step_handoffs
FOR EACH ROW EXECUTE FUNCTION jev_immutable_blueprint_record();
