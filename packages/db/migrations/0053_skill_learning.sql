-- PLT-045: skill health observations, LearningCandidate revisions and ImprovementCandidates. Names,
-- states and rules are those of Foundation schemas/*-candidate and skill-health-report and of
-- agents_runtime/evolution.py. Forward-only and additive; grants live in the provisioning scripts.
-- Rows are append-only proposals: nothing reads them to change a role, contract, policy or skill.
-- What task_runs and cost_events already say is derived on read, never stored here.

CREATE TABLE skill_observations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  skill_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  outcome TEXT,
  corrected BOOLEAN,
  cost_chf NUMERIC(14,6),
  latency_ms INTEGER,
  related_skill_id TEXT,
  overlap_score NUMERIC(4,3),
  source_event TEXT NOT NULL,
  evidence TEXT NOT NULL,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT skill_observations_text_check CHECK (
    length(skill_id) BETWEEN 1 AND 100 AND length(evidence) BETWEEN 1 AND 2000
    AND (related_skill_id IS NULL OR (length(related_skill_id) BETWEEN 1 AND 100 AND related_skill_id <> skill_id))),
  CONSTRAINT skill_observations_kind_check CHECK (COALESCE(CASE kind
    WHEN 'ACTIVATION' THEN outcome IN ('SUCCEEDED', 'FAILED', 'FALSE_ACTIVATION') AND related_skill_id IS NULL AND overlap_score IS NULL
    WHEN 'MISSED_ACTIVATION' THEN outcome IS NULL AND corrected IS NULL AND cost_chf IS NULL AND latency_ms IS NULL
      AND related_skill_id IS NULL AND overlap_score IS NULL
    WHEN 'OVERLAP' THEN outcome IS NULL AND corrected IS NULL AND cost_chf IS NULL AND latency_ms IS NULL
      AND related_skill_id IS NOT NULL AND overlap_score IS NOT NULL
  END, FALSE)),
  CONSTRAINT skill_observations_value_check CHECK (
    (cost_chf IS NULL OR cost_chf >= 0) AND (latency_ms IS NULL OR latency_ms >= 0)
    AND (overlap_score IS NULL OR overlap_score BETWEEN 0 AND 1)),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
-- One event is counted once per metric.
CREATE UNIQUE INDEX uq_skill_observations_event
  ON skill_observations(project_id, skill_id, kind, source_event, (COALESCE(related_skill_id, '')));

CREATE TABLE learning_candidates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id UUID NOT NULL,
  version INTEGER NOT NULL,
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  statement TEXT NOT NULL,
  confidence NUMERIC(4,3) NOT NULL,
  evidence JSONB NOT NULL,
  contradictions JSONB NOT NULL,
  source_events JSONB NOT NULL,
  status TEXT NOT NULL,
  -- Why this revision exists; NULL only on the first one.
  reason TEXT,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT learning_candidates_version_key UNIQUE (candidate_id, version),
  CONSTRAINT learning_candidates_version_check CHECK (version >= 1 AND (version = 1) = (reason IS NULL)),
  CONSTRAINT learning_candidates_kind_check CHECK (kind IN ('OBSERVATION', 'HYPOTHESIS', 'PATTERN',
    'PROJECT_RULE', 'GLOBAL_RULE', 'SKILL_CANDIDATE', 'POLICY_CANDIDATE')),
  CONSTRAINT learning_candidates_scope_check CHECK (scope IN ('PROJECT', 'ORGANIZATION')),
  CONSTRAINT learning_candidates_status_check CHECK (status IN ('CANDIDATE', 'EVALUATING', 'APPROVED', 'REJECTED', 'SUPERSEDED')),
  -- Contradicted learning is never confirmed, and global learning needs gates that do not exist yet.
  CONSTRAINT learning_candidates_approval_check CHECK (status <> 'APPROVED'
    OR (contradictions = '[]'::jsonb AND kind NOT IN ('GLOBAL_RULE', 'SKILL_CANDIDATE', 'POLICY_CANDIDATE'))),
  CONSTRAINT learning_candidates_confidence_check CHECK (confidence BETWEEN 0 AND 1
    AND (contradictions = '[]'::jsonb OR confidence < 1)),
  CONSTRAINT learning_candidates_text_check CHECK (
    length(statement) BETWEEN 1 AND 2000 AND (reason IS NULL OR length(reason) BETWEEN 1 AND 2000)),
  CONSTRAINT learning_candidates_lists_check CHECK (COALESCE(
    jsonb_typeof(evidence) = 'array' AND jsonb_typeof(contradictions) = 'array' AND jsonb_typeof(source_events) = 'array'
    AND jsonb_array_length(evidence) BETWEEN 1 AND 50 AND jsonb_array_length(contradictions) <= 50
    AND jsonb_array_length(source_events) BETWEEN 1 AND 50
    AND octet_length(evidence::text) + octet_length(contradictions::text) + octet_length(source_events::text) <= 400000,
    FALSE)),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
CREATE INDEX idx_learning_candidates_project ON learning_candidates(project_id, created_at);

CREATE TABLE improvement_candidates (
  candidate_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  problem TEXT NOT NULL,
  evidence JSONB NOT NULL,
  improvement_type TEXT NOT NULL,
  proposed_change TEXT NOT NULL,
  expected_benefit TEXT NOT NULL,
  risk TEXT NOT NULL,
  affected_contracts JSONB NOT NULL,
  rollback_concept TEXT NOT NULL,
  evaluation_plan TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'CANDIDATE',
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT improvement_candidates_type_check CHECK (improvement_type IN
    ('SKILL', 'RUNTIME', 'POLICY', 'DOCUMENTATION', 'AGENT_CONTRACT', 'TOOLING')),
  CONSTRAINT improvement_candidates_risk_check CHECK (risk IN ('R0', 'R1', 'R2', 'R3', 'R4')),
  -- Evaluation and promotion are PLT-046 and PLT-047: until their migration it can only be a proposal.
  CONSTRAINT improvement_candidates_status_check CHECK (status = 'CANDIDATE'),
  CONSTRAINT improvement_candidates_text_check CHECK (
    length(problem) BETWEEN 1 AND 2000 AND length(proposed_change) BETWEEN 1 AND 10000
    AND length(expected_benefit) BETWEEN 1 AND 2000 AND length(rollback_concept) BETWEEN 1 AND 2000
    AND length(evaluation_plan) BETWEEN 1 AND 2000),
  -- PROTECTED_CONTROLS of evolution.py: no proposal may name one as affected.
  CONSTRAINT improvement_candidates_lists_check CHECK (COALESCE(
    jsonb_typeof(evidence) = 'array' AND jsonb_typeof(affected_contracts) = 'array'
    AND jsonb_array_length(evidence) BETWEEN 1 AND 50 AND jsonb_array_length(affected_contracts) <= 50
    AND octet_length(evidence::text) + octet_length(affected_contracts::text) <= 200000
    AND NOT affected_contracts ?| ARRAY['authorization', 'audit', 'verification', 'verifier_independence',
      'human_approval', 'risk_gate', 'direct_main_write'], FALSE)),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
CREATE INDEX idx_improvement_candidates_project ON improvement_candidates(project_id, created_at);

-- An event is "<type>:<uuid>" of a record that exists in that organization and project.
CREATE FUNCTION jev_event_in_scope(p_ref text, p_org uuid, p_project uuid) RETURNS boolean
LANGUAGE plpgsql STABLE AS $jev$
DECLARE
  v_type text := split_part(p_ref, ':', 1);
  v_id uuid;
BEGIN
  IF p_ref IS NULL OR p_ref !~ '^[a-z_]+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN FALSE;
  END IF;
  v_id := split_part(p_ref, ':', 2)::uuid;
  RETURN CASE v_type
    WHEN 'task_run' THEN EXISTS (SELECT 1 FROM task_runs r JOIN tasks t ON t.id = r.task_id
      JOIN projects p ON p.id = t.project_id WHERE r.id = v_id AND p.id = p_project AND p.organization_id = p_org)
    WHEN 'audit_event' THEN EXISTS (SELECT 1 FROM audit_events WHERE id = v_id AND organization_id = p_org AND project_id = p_project)
    WHEN 'decision_record' THEN EXISTS (SELECT 1 FROM decision_records WHERE id = v_id AND organization_id = p_org AND project_id = p_project)
    WHEN 'capability_composition' THEN EXISTS (SELECT 1 FROM capability_compositions c JOIN tasks t ON t.id = c.task_id
      WHERE c.id = v_id AND c.organization_id = p_org AND t.project_id = p_project)
    WHEN 'skill_observation' THEN EXISTS (SELECT 1 FROM skill_observations WHERE id = v_id AND organization_id = p_org AND project_id = p_project)
    WHEN 'learning_candidate' THEN EXISTS (SELECT 1 FROM learning_candidates WHERE candidate_id = v_id AND organization_id = p_org AND project_id = p_project)
    ELSE FALSE
  END;
END;
$jev$;

-- The message of a refusal is the error code the API answers.
CREATE FUNCTION jev_guard_learning_record() RETURNS trigger
LANGUAGE plpgsql AS $jev$
DECLARE
  v_events jsonb;
  v_previous record;
BEGIN
  IF TG_TABLE_NAME = 'skill_observations' THEN
    v_events := jsonb_build_array(NEW.source_event);
  ELSIF TG_TABLE_NAME = 'learning_candidates' THEN
    v_events := NEW.source_events;
  ELSE
    v_events := NEW.evidence;
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_events) e(ref)
              WHERE NOT jev_event_in_scope(e.ref, NEW.organization_id, NEW.project_id)) THEN
    RAISE EXCEPTION 'EVENT_NOT_FOUND' USING ERRCODE = '23514';
  END IF;

  IF TG_TABLE_NAME = 'skill_observations' THEN
    -- The activations of an agent role are its runs: only what the runs cannot say is observed.
    IF NEW.kind = 'ACTIVATION' AND EXISTS (SELECT 1 FROM agent_roles WHERE id = NEW.skill_id) THEN
      IF NEW.outcome <> 'FALSE_ACTIVATION' OR NEW.corrected IS NOT NULL OR NEW.cost_chf IS NOT NULL OR NEW.latency_ms IS NOT NULL THEN
        RAISE EXCEPTION 'METRIC_IS_DERIVED' USING ERRCODE = '23514';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM task_runs r WHERE 'task_run:' || r.id = NEW.source_event AND r.finished_at IS NOT NULL
           AND r.started_at IS NOT NULL
           AND CASE NEW.skill_id WHEN 'developer' THEN r.handoff_id IS NOT NULL WHEN 'verifier' THEN r.head_sha IS NOT NULL END) THEN
        RAISE EXCEPTION 'NOT_A_RUN_OF_THE_ROLE' USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'learning_candidates' THEN
    -- One event is not enough to generalize.
    IF NEW.kind IN ('PATTERN', 'PROJECT_RULE', 'GLOBAL_RULE')
       AND (SELECT count(DISTINCT e.ref) FROM jsonb_array_elements_text(NEW.source_events) e(ref)) < 2 THEN
      RAISE EXCEPTION 'INSUFFICIENT_EVIDENCE' USING ERRCODE = '23514';
    END IF;
    IF NEW.version = 1 THEN
      IF NEW.scope <> 'PROJECT' OR NEW.status <> 'CANDIDATE' THEN
        RAISE EXCEPTION 'INVALID_REVISION' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    SELECT * INTO v_previous FROM learning_candidates
     WHERE candidate_id = NEW.candidate_id AND version = NEW.version - 1
       AND organization_id = NEW.organization_id AND project_id = NEW.project_id;
    IF NOT FOUND OR v_previous.status <> 'CANDIDATE' OR NEW.kind <> v_previous.kind OR NEW.statement <> v_previous.statement
       OR NOT (NEW.evidence @> v_previous.evidence AND NEW.contradictions @> v_previous.contradictions
               AND NEW.source_events @> v_previous.source_events)
       OR NEW.confidence > v_previous.confidence
       OR (NOT v_previous.contradictions @> NEW.contradictions AND NEW.confidence >= v_previous.confidence)
       OR (v_previous.scope = 'ORGANIZATION' AND NEW.scope <> 'ORGANIZATION') THEN
      RAISE EXCEPTION 'INVALID_REVISION' USING ERRCODE = '23514';
    END IF;
    -- The scope never widens by itself.
    IF NEW.scope <> v_previous.scope THEN
      IF NEW.contradictions <> '[]'::jsonb THEN
        RAISE EXCEPTION 'CONTRADICTED' USING ERRCODE = '23514';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.created_by AND organization_id = NEW.organization_id AND role = 'ADMIN') THEN
        RAISE EXCEPTION 'SCOPE_REQUIRES_ADMIN' USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$jev$;

CREATE FUNCTION jev_immutable_learning_record() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
BEGIN
  RAISE EXCEPTION 'learning records are append-only' USING ERRCODE='23514';
END;
$jev$;

DO $jev$
DECLARE signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY['jev_event_in_scope(text,uuid,uuid)', 'jev_guard_learning_record()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = pg_catalog, %I, pg_temp', current_schema(), signature, current_schema());
  END LOOP;
END;
$jev$;

CREATE TRIGGER trg_guard_skill_observations BEFORE INSERT ON skill_observations
FOR EACH ROW EXECUTE FUNCTION jev_guard_learning_record();
CREATE TRIGGER trg_guard_learning_candidates BEFORE INSERT ON learning_candidates
FOR EACH ROW EXECUTE FUNCTION jev_guard_learning_record();
CREATE TRIGGER trg_guard_improvement_candidates BEFORE INSERT ON improvement_candidates
FOR EACH ROW EXECUTE FUNCTION jev_guard_learning_record();
CREATE TRIGGER trg_immutable_skill_observations BEFORE UPDATE OR DELETE ON skill_observations
FOR EACH ROW EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_immutable_learning_candidates BEFORE UPDATE OR DELETE ON learning_candidates
FOR EACH ROW EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_immutable_improvement_candidates BEFORE UPDATE OR DELETE ON improvement_candidates
FOR EACH ROW EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_truncate_skill_observations BEFORE TRUNCATE ON skill_observations
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_truncate_learning_candidates BEFORE TRUNCATE ON learning_candidates
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_truncate_improvement_candidates BEFORE TRUNCATE ON improvement_candidates
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_learning_record();
