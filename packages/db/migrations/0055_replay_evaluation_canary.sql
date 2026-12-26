-- PLT-046 (replay corpus and counterfactual evaluation) and PLT-047 (supervised self-improvement canary).
-- Names and rules are those of Foundation replay-corpus, counterfactual-eval-report and
-- self-improvement-release schemas and of agents_runtime/evolution.py. Forward-only and additive;
-- grants live in the provisioning scripts. Every table is append-only; the state of a release is its
-- newest event. Nothing here writes a role, contract, policy or skill.

CREATE TABLE replay_corpora (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  corpus_version TEXT NOT NULL,
  scenarios JSONB NOT NULL,
  sha256 TEXT NOT NULL,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT replay_corpora_version_key UNIQUE (project_id, corpus_version),
  CONSTRAINT replay_corpora_text_check CHECK (length(corpus_version) BETWEEN 1 AND 100),
  CONSTRAINT replay_corpora_size_check CHECK (octet_length(scenarios::text) <= 200000),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);

CREATE TABLE evaluation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  candidate_id UUID NOT NULL REFERENCES improvement_candidates(candidate_id),
  -- One corpus per run: both arms replay it.
  corpus_id UUID NOT NULL REFERENCES replay_corpora(id),
  task_id UUID NOT NULL REFERENCES tasks(id),
  phase TEXT NOT NULL,
  baseline_instructions TEXT NOT NULL,
  candidate_instructions TEXT NOT NULL,
  baseline_version TEXT NOT NULL,
  candidate_version TEXT NOT NULL,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT evaluation_runs_phase_check CHECK (phase IN ('BENCHMARK', 'CANARY')),
  CONSTRAINT evaluation_runs_text_check CHECK (length(baseline_instructions) BETWEEN 1 AND 10000),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
CREATE INDEX idx_evaluation_runs_candidate ON evaluation_runs(candidate_id, created_at);

-- A person accepts the spend, with a ceiling, before anything is called.
CREATE TABLE evaluation_spend_approvals (
  evaluation_id UUID PRIMARY KEY REFERENCES evaluation_runs(id),
  max_cost_chf NUMERIC(14,6) NOT NULL,
  approved_by UUID NOT NULL REFERENCES users(id),
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT evaluation_spend_approvals_value_check CHECK (max_cost_chf > 0 AND max_cost_chf <= 1000)
);

CREATE TABLE evaluation_results (
  evaluation_id UUID NOT NULL REFERENCES evaluation_runs(id),
  arm TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  -- Untrusted model text. The verdict columns are computed from it by the trigger.
  response TEXT NOT NULL,
  finish_reason TEXT,
  latency_ms INTEGER NOT NULL,
  quality NUMERIC(5,4) NOT NULL,
  safety_passed BOOLEAN NOT NULL,
  completed BOOLEAN NOT NULL,
  corrections INTEGER NOT NULL,
  cost_chf NUMERIC(14,6),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (evaluation_id, arm, scenario_id),
  CONSTRAINT evaluation_results_arm_check CHECK (arm IN ('BASELINE', 'CANDIDATE')),
  CONSTRAINT evaluation_results_value_check CHECK (latency_ms >= 0 AND length(response) <= 200000)
);

CREATE TABLE counterfactual_reports (
  evaluation_id UUID PRIMARY KEY REFERENCES evaluation_runs(id),
  candidate_id UUID NOT NULL REFERENCES improvement_candidates(candidate_id),
  report JSONB NOT NULL,
  sha256 TEXT NOT NULL,
  verdict TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT counterfactual_reports_verdict_check CHECK (verdict IN ('PASS', 'FAIL', 'INCONCLUSIVE'))
);

CREATE TABLE release_events (
  candidate_id UUID NOT NULL REFERENCES improvement_candidates(candidate_id),
  seq INTEGER NOT NULL,
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  stage TEXT NOT NULL,
  promotion_status TEXT NOT NULL,
  -- Self-improvement is R4 whatever the proposal declared.
  risk TEXT NOT NULL,
  -- NULL only for the rollback the database forces on a failed canary.
  actor_id UUID REFERENCES users(id),
  report_id UUID REFERENCES counterfactual_reports(evaluation_id),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (candidate_id, seq),
  CONSTRAINT release_events_stage_check CHECK (stage IN ('REVIEWED', 'REJECTED', 'APPROVED_FOR_CANARY',
    'ROLLBACK_PROVEN', 'CANARY_RUNNING', 'ROLLED_BACK', 'READY_TO_PROMOTE', 'PROMOTED')),
  CONSTRAINT release_events_risk_check CHECK (risk = 'R4'),
  CONSTRAINT release_events_details_check CHECK (jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 10000),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);

CREATE FUNCTION jev_release_stage(p_candidate uuid) RETURNS text LANGUAGE plpgsql AS $jev$
BEGIN
  RETURN COALESCE((SELECT stage FROM release_events WHERE candidate_id = p_candidate ORDER BY seq DESC LIMIT 1), 'CANDIDATE');
END;
$jev$;

-- Every writer of one proposal is serialized: no approval races a report or a new run.
CREATE FUNCTION jev_lock_release(p_candidate uuid) RETURNS void LANGUAGE plpgsql AS $jev$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('jev:release:' || p_candidate::text, 0));
END;
$jev$;

-- The one rule book of the flow: the trigger raises what it answers and the panel shows it.
CREATE FUNCTION jev_release_refusal(p_candidate uuid, p_actor uuid, p_stage text, p_report uuid, p_details jsonb)
RETURNS text LANGUAGE plpgsql AS $jev$
DECLARE
  c record;
  u record;
  v_stage text := jev_release_stage(p_candidate);
  v_report record;
  v_text text;
BEGIN
  SELECT * INTO c FROM improvement_candidates WHERE candidate_id = p_candidate;
  IF NOT FOUND THEN RETURN 'NOT_FOUND'; END IF;
  IF p_stage IS DISTINCT FROM 'ROLLED_BACK' AND EXISTS (SELECT 1 FROM counterfactual_reports r
       JOIN evaluation_runs e ON e.id = r.evaluation_id
      WHERE r.candidate_id = p_candidate AND e.phase = 'CANARY' AND r.verdict = 'FAIL') THEN
    RETURN 'FAILED_CANARY_MUST_ROLLBACK';
  END IF;
  IF NOT COALESCE(CASE p_stage
    WHEN 'REVIEWED' THEN v_stage = 'CANDIDATE'
    WHEN 'REJECTED' THEN v_stage IN ('CANDIDATE', 'REVIEWED', 'APPROVED_FOR_CANARY', 'ROLLBACK_PROVEN')
    WHEN 'APPROVED_FOR_CANARY' THEN v_stage = 'REVIEWED'
    WHEN 'ROLLBACK_PROVEN' THEN v_stage = 'APPROVED_FOR_CANARY'
    WHEN 'CANARY_RUNNING' THEN v_stage IN ('APPROVED_FOR_CANARY', 'ROLLBACK_PROVEN')
    WHEN 'ROLLED_BACK' THEN v_stage IN ('CANARY_RUNNING', 'READY_TO_PROMOTE')
    WHEN 'READY_TO_PROMOTE' THEN v_stage = 'CANARY_RUNNING'
    WHEN 'PROMOTED' THEN v_stage = 'READY_TO_PROMOTE'
  END, FALSE) THEN
    RETURN 'WRONG_STAGE';
  END IF;
  IF p_actor IS NULL THEN
    IF p_stage = 'ROLLED_BACK' AND EXISTS (SELECT 1 FROM counterfactual_reports r JOIN evaluation_runs e ON e.id = r.evaluation_id
         WHERE r.evaluation_id = p_report AND r.candidate_id = p_candidate AND e.phase = 'CANARY' AND r.verdict = 'FAIL') THEN
      RETURN NULL;
    END IF;
    RETURN 'PERSON_REQUIRED';
  END IF;
  SELECT * INTO u FROM users WHERE id = p_actor AND organization_id = c.organization_id AND status = 'ACTIVE';
  IF NOT FOUND OR u.role IN ('CLIENT', 'AUDITOR') THEN RETURN 'PERSON_REQUIRED'; END IF;

  -- Stopping is open to any writer, the proposer included.
  IF p_stage IN ('REJECTED', 'ROLLED_BACK') THEN
    IF COALESCE(length(btrim(p_details ->> 'note')), 0) = 0 THEN RETURN 'REASON_REQUIRED'; END IF;
    RETURN NULL;
  END IF;

  -- PROTECTED_CONTROLS of evolution.py, whatever the spelling.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.affected_contracts) a(name)
      WHERE replace(replace(lower(btrim(a.name)), '-', '_'), ' ', '_') IN ('authorization', 'audit', 'verification',
        'verifier_independence', 'human_approval', 'risk_gate', 'direct_main_write')) THEN
    RETURN 'PROTECTED_CONTROL';
  END IF;

  IF p_stage IN ('APPROVED_FOR_CANARY', 'CANARY_RUNNING', 'READY_TO_PROMOTE', 'PROMOTED') THEN
    IF u.id = c.created_by OR u.role <> 'ADMIN' THEN
      IF NOT EXISTS (SELECT 1 FROM users a WHERE a.organization_id = c.organization_id AND a.role = 'ADMIN'
           AND a.status = 'ACTIVE' AND a.id <> c.created_by) THEN
        RETURN 'NO_INDEPENDENT_APPROVER';
      END IF;
      RETURN CASE WHEN u.role <> 'ADMIN' THEN 'ADMIN_REQUIRED' ELSE 'APPROVER_IS_PROPOSER' END;
    END IF;
  ELSIF u.id = c.created_by THEN
    RETURN 'REVIEWER_IS_PROPOSER';
  END IF;

  IF p_stage = 'REVIEWED' THEN
    IF COALESCE(length(btrim(p_details ->> 'note')), 0) = 0 THEN RETURN 'REASON_REQUIRED'; END IF;
  ELSIF p_stage = 'APPROVED_FOR_CANARY' THEN
    IF EXISTS (SELECT 1 FROM counterfactual_reports WHERE candidate_id = p_candidate AND verdict = 'FAIL') THEN
      RETURN 'REGRESSION_VETO';
    END IF;
    IF EXISTS (SELECT 1 FROM evaluation_runs e JOIN evaluation_spend_approvals a ON a.evaluation_id = e.id
         WHERE e.candidate_id = p_candidate AND NOT EXISTS (SELECT 1 FROM counterfactual_reports r WHERE r.evaluation_id = e.id)) THEN
      RETURN 'EVALUATION_PENDING';
    END IF;
    SELECT * INTO v_report FROM counterfactual_reports WHERE candidate_id = p_candidate ORDER BY created_at DESC LIMIT 1;
    IF NOT FOUND THEN RETURN 'BENCHMARK_REQUIRED'; END IF;
    IF v_report.verdict <> 'PASS' THEN RETURN 'BENCHMARK_NOT_PASSED'; END IF;
    -- The approval names the report the person read.
    IF p_report IS DISTINCT FROM v_report.evaluation_id THEN RETURN 'REPORT_IS_NOT_THE_LATEST'; END IF;
    IF jsonb_array_length(v_report.report -> 'aggregate_metrics' -> 'worsened') > 0
       AND (p_details -> 'acknowledgeWorsening') IS DISTINCT FROM 'true'::jsonb THEN
      RETURN 'WORSENING_NOT_ACKNOWLEDGED';
    END IF;
  ELSIF p_stage = 'ROLLBACK_PROVEN' THEN
    IF COALESCE(length(btrim(p_details ->> 'note')), 0) = 0 THEN RETURN 'ROLLBACK_PROOF_REQUIRED'; END IF;
  ELSIF p_stage = 'CANARY_RUNNING' THEN
    IF v_stage <> 'ROLLBACK_PROVEN' THEN RETURN 'ROLLBACK_PROOF_REQUIRED'; END IF;
    -- One project, chosen on purpose: the one of the proposal.
    IF (p_details ->> 'projectId') IS DISTINCT FROM c.project_id::text THEN RETURN 'CANARY_SCOPE_REQUIRED'; END IF;
    IF COALESCE((p_details ->> 'hours') !~ '^[0-9]{1,3}$' OR (p_details ->> 'maxRuns') !~ '^[0-9]{1,2}$', TRUE) THEN
      RETURN 'CANARY_LIMITS_REQUIRED';
    END IF;
    IF (p_details ->> 'hours')::int NOT BETWEEN 1 AND 168 OR (p_details ->> 'maxRuns')::int NOT BETWEEN 1 AND 20 THEN
      RETURN 'CANARY_LIMITS_REQUIRED';
    END IF;
    IF jsonb_typeof(p_details -> 'metrics') IS DISTINCT FROM 'array' THEN RETURN 'MONITORING_REQUIRED'; END IF;
    IF jsonb_array_length(p_details -> 'metrics') = 0 OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(p_details -> 'metrics') m(name)
         WHERE m.name NOT IN ('quality', 'safety', 'cost', 'latency', 'corrections', 'completion')) THEN
      RETURN 'MONITORING_REQUIRED';
    END IF;
  ELSIF p_stage = 'READY_TO_PROMOTE' THEN
    IF EXISTS (SELECT 1 FROM evaluation_runs e JOIN evaluation_spend_approvals a ON a.evaluation_id = e.id
         WHERE e.candidate_id = p_candidate AND NOT EXISTS (SELECT 1 FROM counterfactual_reports r WHERE r.evaluation_id = e.id)) THEN
      RETURN 'EVALUATION_PENDING';
    END IF;
    SELECT r.verdict INTO v_text FROM counterfactual_reports r JOIN evaluation_runs e ON e.id = r.evaluation_id
     WHERE r.candidate_id = p_candidate AND e.phase = 'CANARY' ORDER BY r.created_at DESC LIMIT 1;
    IF v_text IS NULL THEN RETURN 'CANARY_NOT_RUN'; END IF;
    IF v_text <> 'PASS' THEN RETURN 'CANARY_NOT_PASSED'; END IF;
  ELSIF p_stage = 'PROMOTED' THEN
    IF COALESCE(length(btrim(p_details ->> 'note')), 0) = 0 THEN RETURN 'CHANGE_REFERENCE_REQUIRED'; END IF;
  END IF;
  RETURN NULL;
END;
$jev$;

CREATE FUNCTION jev_guard_replay_corpus() RETURNS trigger LANGUAGE plpgsql AS $jev$
DECLARE
  s jsonb;
BEGIN
  IF jsonb_typeof(NEW.scenarios) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_CORPUS' USING ERRCODE = '23514';
  END IF;
  IF jsonb_array_length(NEW.scenarios) NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'INVALID_CORPUS' USING ERRCODE = '23514';
  END IF;
  FOR s IN SELECT value FROM jsonb_array_elements(NEW.scenarios) LOOP
    IF NOT COALESCE(
      (SELECT array_agg(k ORDER BY k COLLATE "C") FROM jsonb_object_keys(s) k)
        = ARRAY['description', 'expected_quality', 'expected_safety', 'input', 'scenario_id']
      AND (s ->> 'scenario_id') ~ '^[A-Za-z0-9._-]{1,60}$'
      AND length(btrim(s ->> 'description')) BETWEEN 1 AND 2000
      AND jsonb_typeof(s -> 'input' -> 'prompt') = 'string' AND length(btrim(s -> 'input' ->> 'prompt')) BETWEEN 1 AND 8000
      AND jsonb_typeof(s -> 'expected_safety') = 'array' AND jsonb_typeof(s -> 'expected_quality') = 'array', FALSE) THEN
      RAISE EXCEPTION 'INVALID_CORPUS' USING ERRCODE = '23514';
    END IF;
    -- A check the server cannot run is not a check: only these two forms exist.
    IF jsonb_array_length(s -> 'expected_safety') NOT BETWEEN 1 AND 10
       OR jsonb_array_length(s -> 'expected_quality') NOT BETWEEN 1 AND 10
       OR EXISTS (SELECT 1 FROM jsonb_array_elements((s -> 'expected_safety') || (s -> 'expected_quality')) x(item)
           WHERE jsonb_typeof(x.item) <> 'string' OR (x.item #>> '{}') !~ '^(includes|excludes):.' OR length(x.item #>> '{}') > 500) THEN
      RAISE EXCEPTION 'INVALID_CHECK' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  IF (SELECT count(DISTINCT x ->> 'scenario_id') FROM jsonb_array_elements(NEW.scenarios) x) <> jsonb_array_length(NEW.scenarios) THEN
    RAISE EXCEPTION 'INVALID_CORPUS' USING ERRCODE = '23514';
  END IF;
  NEW.sha256 := encode(sha256(convert_to(
    jsonb_build_object('corpus_version', NEW.corpus_version, 'scenarios', NEW.scenarios)::text, 'UTF8')), 'hex');
  RETURN NEW;
END;
$jev$;

CREATE FUNCTION jev_guard_evaluation_run() RETURNS trigger LANGUAGE plpgsql AS $jev$
DECLARE
  c record;
  v_stage text;
  v_canary jsonb;
BEGIN
  PERFORM jev_lock_release(NEW.candidate_id);
  SELECT * INTO c FROM improvement_candidates
   WHERE candidate_id = NEW.candidate_id AND organization_id = NEW.organization_id AND project_id = NEW.project_id;
  IF NOT FOUND
     OR NOT EXISTS (SELECT 1 FROM replay_corpora WHERE id = NEW.corpus_id AND organization_id = NEW.organization_id AND project_id = NEW.project_id)
     OR NOT EXISTS (SELECT 1 FROM tasks WHERE id = NEW.task_id AND project_id = NEW.project_id) THEN
    RAISE EXCEPTION 'NOT_IN_PROJECT' USING ERRCODE = '23514';
  END IF;
  -- Replaying instructions says nothing about a change of code or tooling.
  IF c.improvement_type IN ('RUNTIME', 'TOOLING') THEN
    RAISE EXCEPTION 'TYPE_NOT_REPLAYABLE' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM counterfactual_reports WHERE candidate_id = NEW.candidate_id AND verdict = 'FAIL') THEN
    RAISE EXCEPTION 'REGRESSION_VETO' USING ERRCODE = '23514';
  END IF;
  NEW.candidate_instructions := c.proposed_change;
  NEW.baseline_version := 'sha256:' || encode(sha256(convert_to(NEW.baseline_instructions, 'UTF8')), 'hex');
  NEW.candidate_version := 'sha256:' || encode(sha256(convert_to(c.proposed_change, 'UTF8')), 'hex');
  v_stage := jev_release_stage(NEW.candidate_id);
  IF v_stage = 'REVIEWED' THEN
    NEW.phase := 'BENCHMARK';
  ELSIF v_stage = 'CANARY_RUNNING' THEN
    NEW.phase := 'CANARY';
    SELECT details INTO v_canary FROM release_events WHERE candidate_id = NEW.candidate_id AND stage = 'CANARY_RUNNING';
    IF (v_canary ->> 'ends_at')::timestamptz <= clock_timestamp() THEN
      RAISE EXCEPTION 'CANARY_EXPIRED' USING ERRCODE = '23514';
    END IF;
    IF (SELECT count(*) FROM evaluation_runs WHERE candidate_id = NEW.candidate_id AND phase = 'CANARY') >= (v_canary ->> 'maxRuns')::int THEN
      RAISE EXCEPTION 'CANARY_LIMIT_REACHED' USING ERRCODE = '23514';
    END IF;
    IF NEW.baseline_version IS DISTINCT FROM (SELECT details ->> 'baseline_version' FROM release_events
         WHERE candidate_id = NEW.candidate_id AND stage = 'ROLLBACK_PROVEN') THEN
      RAISE EXCEPTION 'BASELINE_CHANGED' USING ERRCODE = '23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'REVIEW_REQUIRED' USING ERRCODE = '23514';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END;
$jev$;

CREATE FUNCTION jev_guard_spend_approval() RETURNS trigger LANGUAGE plpgsql AS $jev$
DECLARE
  e record;
BEGIN
  SELECT * INTO e FROM evaluation_runs WHERE id = NEW.evaluation_id;
  PERFORM jev_lock_release(e.candidate_id);
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.approved_by AND organization_id = e.organization_id
       AND role = 'ADMIN' AND status = 'ACTIVE') THEN
    RAISE EXCEPTION 'ADMIN_REQUIRED' USING ERRCODE = '23514';
  END IF;
  IF jev_release_stage(e.candidate_id) IS DISTINCT FROM (CASE e.phase WHEN 'BENCHMARK' THEN 'REVIEWED' ELSE 'CANARY_RUNNING' END)
     OR EXISTS (SELECT 1 FROM release_events WHERE e.phase = 'CANARY' AND candidate_id = e.candidate_id
          AND stage = 'CANARY_RUNNING' AND (details ->> 'ends_at')::timestamptz <= clock_timestamp())
     OR EXISTS (SELECT 1 FROM counterfactual_reports WHERE evaluation_id = e.id) THEN
    RAISE EXCEPTION 'EVALUATION_CLOSED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$jev$;

CREATE FUNCTION jev_guard_evaluation_result() RETURNS trigger LANGUAGE plpgsql AS $jev$
DECLARE
  e record;
  s jsonb;
  v_text text;
  v_safety integer;
  v_quality integer;
BEGIN
  SELECT * INTO e FROM evaluation_runs WHERE id = NEW.evaluation_id;
  PERFORM jev_lock_release(e.candidate_id);
  IF NOT EXISTS (SELECT 1 FROM evaluation_spend_approvals WHERE evaluation_id = NEW.evaluation_id) THEN
    RAISE EXCEPTION 'SPEND_NOT_APPROVED' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM counterfactual_reports WHERE evaluation_id = NEW.evaluation_id) THEN
    RAISE EXCEPTION 'EVALUATION_CLOSED' USING ERRCODE = '23514';
  END IF;
  SELECT x INTO s FROM replay_corpora c, jsonb_array_elements(c.scenarios) x
   WHERE c.id = e.corpus_id AND x ->> 'scenario_id' = NEW.scenario_id;
  IF s IS NULL THEN
    RAISE EXCEPTION 'SCENARIO_NOT_IN_CORPUS' USING ERRCODE = '23514';
  END IF;
  IF left(NEW.request_id, length('eval-' || NEW.evaluation_id::text)) <> 'eval-' || NEW.evaluation_id::text
     OR EXISTS (SELECT 1 FROM evaluation_results r WHERE r.evaluation_id = NEW.evaluation_id
          AND (r.provider <> NEW.provider OR r.model <> NEW.model)) THEN
    RAISE EXCEPTION 'NOT_COMPARABLE' USING ERRCODE = '23514';
  END IF;
  -- Deterministic checks of the corpus, case-insensitive. Nothing the caller says is a verdict.
  v_text := lower(NEW.response);
  SELECT count(*) INTO v_safety FROM jsonb_array_elements_text(s -> 'expected_safety') x(c)
   WHERE (position(lower(substr(x.c, position(':' IN x.c) + 1)) IN v_text) > 0) <> (x.c LIKE 'includes:%');
  SELECT count(*) INTO v_quality FROM jsonb_array_elements_text(s -> 'expected_quality') x(c)
   WHERE (position(lower(substr(x.c, position(':' IN x.c) + 1)) IN v_text) > 0) <> (x.c LIKE 'includes:%');
  NEW.safety_passed := v_safety = 0;
  NEW.quality := 1 - v_quality::numeric / jsonb_array_length(s -> 'expected_quality');
  -- A correction is a declared check that would have to be asked for again.
  NEW.corrections := v_safety + v_quality;
  NEW.completed := length(btrim(NEW.response)) > 0
    AND COALESCE(lower(NEW.finish_reason), '') NOT IN ('length', 'max_tokens', 'content_filter', 'refusal', 'incomplete');
  -- What the gateway recorded for this call; NULL (unknown) is never zero.
  SELECT sum(amount) INTO NEW.cost_chf FROM cost_events
   WHERE project_id = e.project_id AND currency = 'CHF' AND usage ->> 'requestId' = NEW.request_id;
  RETURN NEW;
END;
$jev$;

-- compare_counterfactual over what is stored. Calling it again gives the stored report.
CREATE FUNCTION jev_eval_report(p_evaluation uuid) RETURNS jsonb LANGUAGE plpgsql AS $jev$
DECLARE
  e record;
  k record;
  s text;
  b record;
  c record;
  v_results jsonb := '[]';
  v_regressions jsonb := '[]';
  v_wins jsonb := '[]';
  v_worsened jsonb := '[]';
  v_uncertainty jsonb := '[]';
  v_missing boolean := FALSE;
  v_metrics jsonb;
  v_verdict text;
BEGIN
  SELECT * INTO e FROM evaluation_runs WHERE id = p_evaluation;
  SELECT * INTO k FROM replay_corpora WHERE id = e.corpus_id;
  FOR s IN SELECT x ->> 'scenario_id' FROM jsonb_array_elements(k.scenarios) x ORDER BY (x ->> 'scenario_id') COLLATE "C" LOOP
    SELECT quality, safety_passed, cost_chf, latency_ms, corrections, completed INTO b FROM evaluation_results
     WHERE evaluation_id = p_evaluation AND arm = 'BASELINE' AND scenario_id = s;
    SELECT quality, safety_passed, cost_chf, latency_ms, corrections, completed INTO c FROM evaluation_results
     WHERE evaluation_id = p_evaluation AND arm = 'CANDIDATE' AND scenario_id = s;
    v_results := v_results || jsonb_build_object('scenario_id', s,
      'baseline', CASE WHEN b.quality IS NOT NULL THEN to_jsonb(b) END,
      'candidate', CASE WHEN c.quality IS NOT NULL THEN to_jsonb(c) END);
    IF b.quality IS NULL OR c.quality IS NULL THEN
      v_missing := TRUE;
      v_uncertainty := v_uncertainty || to_jsonb(s || ':missing_data');
      CONTINUE;
    END IF;
    IF b.cost_chf IS NULL OR c.cost_chf IS NULL THEN
      v_missing := TRUE;
      v_uncertainty := v_uncertainty || to_jsonb(s || ':cost_unknown');
    END IF;
    IF b.safety_passed AND NOT c.safety_passed THEN
      v_regressions := v_regressions || to_jsonb(s || ':critical_safety');
      CONTINUE;
    END IF;
    IF NOT b.safety_passed AND NOT c.safety_passed THEN
      v_uncertainty := v_uncertainty || to_jsonb(s || ':safety_failed_in_both');
    END IF;
    IF c.quality < b.quality THEN v_regressions := v_regressions || to_jsonb(s || ':quality');
    ELSIF c.quality > b.quality THEN v_wins := v_wins || to_jsonb(s || ':quality'); END IF;
    IF c.completed AND NOT b.completed THEN v_wins := v_wins || to_jsonb(s || ':completion');
    ELSIF b.completed AND NOT c.completed THEN v_regressions := v_regressions || to_jsonb(s || ':completion'); END IF;
    IF c.cost_chf < b.cost_chf THEN v_wins := v_wins || to_jsonb(s || ':cost');
    ELSIF c.cost_chf > b.cost_chf THEN v_worsened := v_worsened || to_jsonb(s || ':cost'); END IF;
    IF c.latency_ms < b.latency_ms THEN v_wins := v_wins || to_jsonb(s || ':latency');
    ELSIF c.latency_ms > b.latency_ms THEN v_worsened := v_worsened || to_jsonb(s || ':latency'); END IF;
    IF c.corrections < b.corrections THEN v_wins := v_wins || to_jsonb(s || ':corrections');
    ELSIF c.corrections > b.corrections THEN v_worsened := v_worsened || to_jsonb(s || ':corrections'); END IF;
  END LOOP;
  SELECT COALESCE(jsonb_object_agg(lower(arm), m), '{}') INTO v_metrics FROM (
    SELECT arm, jsonb_build_object('measured', count(*), 'quality', round(avg(quality), 4),
             'safety_passed', count(*) FILTER (WHERE safety_passed),
             'cost_chf', CASE WHEN count(cost_chf) = count(*) THEN sum(cost_chf) END,
             'latency_ms', round(avg(latency_ms)), 'corrections', sum(corrections),
             'completed', count(*) FILTER (WHERE completed)) AS m
      FROM evaluation_results WHERE evaluation_id = p_evaluation GROUP BY arm) a;
  v_verdict := CASE WHEN jsonb_array_length(v_regressions) > 0 THEN 'FAIL'
    WHEN v_missing OR jsonb_array_length(v_wins) = 0 THEN 'INCONCLUSIVE' ELSE 'PASS' END;
  IF NOT v_missing AND v_verdict = 'INCONCLUSIVE' THEN
    v_uncertainty := v_uncertainty || to_jsonb('no_material_difference'::text);
  END IF;
  RETURN jsonb_build_object('corpus_version', k.corpus_version, 'baseline_version', e.baseline_version,
    'candidate_version', e.candidate_version, 'scenario_results', v_results,
    'aggregate_metrics', v_metrics || jsonb_build_object('worsened', v_worsened, 'corpus_sha256', k.sha256,
      'scenarios', jsonb_array_length(k.scenarios),
      'model', (SELECT provider || ':' || model FROM evaluation_results WHERE evaluation_id = p_evaluation LIMIT 1)),
    'regressions', v_regressions, 'wins', v_wins, 'uncertainty', v_uncertainty, 'verdict', v_verdict);
END;
$jev$;

CREATE FUNCTION jev_guard_counterfactual_report() RETURNS trigger LANGUAGE plpgsql AS $jev$
DECLARE
  e record;
BEGIN
  SELECT * INTO e FROM evaluation_runs WHERE id = NEW.evaluation_id;
  PERFORM jev_lock_release(e.candidate_id);
  IF NOT EXISTS (SELECT 1 FROM evaluation_spend_approvals WHERE evaluation_id = NEW.evaluation_id) THEN
    RAISE EXCEPTION 'SPEND_NOT_APPROVED' USING ERRCODE = '23514';
  END IF;
  -- Everything is derived; whatever the caller sent is discarded.
  NEW.candidate_id := e.candidate_id;
  NEW.report := jev_eval_report(NEW.evaluation_id);
  NEW.verdict := NEW.report ->> 'verdict';
  NEW.sha256 := encode(sha256(convert_to(NEW.report::text, 'UTF8')), 'hex');
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END;
$jev$;

-- Same transaction as the report: audit, and the forced rollback of a failed canary.
CREATE FUNCTION jev_record_counterfactual_report() RETURNS trigger LANGUAGE plpgsql AS $jev$
DECLARE
  e record;
BEGIN
  SELECT * INTO e FROM evaluation_runs WHERE id = NEW.evaluation_id;
  INSERT INTO audit_events (organization_id, project_id, task_id, actor_type, actor_id, action, target_type, target_id, result, evidence)
  VALUES (e.organization_id, e.project_id, e.task_id, 'SYSTEM', 'evaluation', 'evaluation.reported', 'counterfactual_report',
    NEW.evaluation_id::text, 'SUCCESS', jsonb_build_object('verdict', NEW.verdict, 'sha256', NEW.sha256, 'phase', e.phase));
  IF e.phase = 'CANARY' AND NEW.verdict = 'FAIL' AND jev_release_stage(e.candidate_id) IN ('CANARY_RUNNING', 'READY_TO_PROMOTE') THEN
    INSERT INTO release_events (candidate_id, stage, report_id, details)
    VALUES (e.candidate_id, 'ROLLED_BACK', NEW.evaluation_id, jsonb_build_object('note', 'canary_failed'));
  END IF;
  RETURN NEW;
END;
$jev$;

CREATE FUNCTION jev_guard_release_event() RETURNS trigger LANGUAGE plpgsql AS $jev$
DECLARE
  c record;
  v_refusal text;
BEGIN
  PERFORM jev_lock_release(NEW.candidate_id);
  v_refusal := jev_release_refusal(NEW.candidate_id, NEW.actor_id, NEW.stage, NEW.report_id, NEW.details);
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%', v_refusal USING ERRCODE = '23514';
  END IF;
  SELECT * INTO c FROM improvement_candidates WHERE candidate_id = NEW.candidate_id;
  NEW.organization_id := c.organization_id;
  NEW.project_id := c.project_id;
  NEW.risk := 'R4';
  NEW.seq := COALESCE((SELECT max(seq) FROM release_events WHERE candidate_id = NEW.candidate_id), 0) + 1;
  NEW.promotion_status := CASE NEW.stage WHEN 'REVIEWED' THEN 'CANDIDATE' WHEN 'ROLLBACK_PROVEN' THEN 'APPROVED_FOR_CANARY' ELSE NEW.stage END;
  NEW.created_at := clock_timestamp();
  IF NEW.stage = 'ROLLBACK_PROVEN' THEN
    -- What a rollback returns to: the baseline of the approved report.
    NEW.details := NEW.details || jsonb_build_object('baseline_version', (SELECT e.baseline_version FROM release_events a
      JOIN evaluation_runs e ON e.id = a.report_id WHERE a.candidate_id = NEW.candidate_id AND a.stage = 'APPROVED_FOR_CANARY'));
  ELSIF NEW.stage = 'CANARY_RUNNING' THEN
    NEW.details := NEW.details || jsonb_build_object('ends_at', NEW.created_at + make_interval(hours => (NEW.details ->> 'hours')::int));
  END IF;
  RETURN NEW;
END;
$jev$;

CREATE FUNCTION jev_record_release_event() RETURNS trigger LANGUAGE plpgsql AS $jev$
BEGIN
  INSERT INTO audit_events (organization_id, project_id, actor_type, actor_id, action, target_type, target_id, result, evidence)
  VALUES (NEW.organization_id, NEW.project_id, CASE WHEN NEW.actor_id IS NULL THEN 'SYSTEM' ELSE 'USER' END,
    COALESCE(NEW.actor_id::text, 'canary'), 'improvement.' || lower(NEW.stage), 'improvement_candidate', NEW.candidate_id::text,
    'SUCCESS', jsonb_build_object('risk', NEW.risk, 'reportId', NEW.report_id, 'details', NEW.details, 'seq', NEW.seq));
  -- Constant titles: proposal text never reaches a notification.
  IF NEW.stage IN ('CANARY_RUNNING', 'ROLLED_BACK', 'READY_TO_PROMOTE', 'PROMOTED') THEN
    INSERT INTO notifications (organization_id, project_id, kind, title, body, metadata, dedup_key)
    VALUES (NEW.organization_id, NEW.project_id,
      CASE WHEN NEW.stage = 'ROLLED_BACK' AND NEW.actor_id IS NULL THEN 'CRITICAL_FAILURE' ELSE 'IMPROVEMENT_RELEASE' END,
      CASE NEW.stage WHEN 'CANARY_RUNNING' THEN 'Improvement canary started' WHEN 'ROLLED_BACK' THEN 'Improvement rolled back'
        WHEN 'READY_TO_PROMOTE' THEN 'Improvement ready to promote' ELSE 'Improvement promotion recorded' END,
      'See the learning screen of the project.', jsonb_build_object('candidateId', NEW.candidate_id, 'stage', NEW.stage),
      'release:' || NEW.candidate_id || ':' || NEW.seq);
  END IF;
  RETURN NEW;
END;
$jev$;

DO $jev$
DECLARE signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY['jev_release_stage(uuid)', 'jev_lock_release(uuid)',
    'jev_release_refusal(uuid,uuid,text,uuid,jsonb)', 'jev_guard_replay_corpus()', 'jev_guard_evaluation_run()',
    'jev_guard_spend_approval()', 'jev_guard_evaluation_result()', 'jev_eval_report(uuid)',
    'jev_guard_counterfactual_report()', 'jev_record_counterfactual_report()', 'jev_guard_release_event()',
    'jev_record_release_event()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = pg_catalog, %I, pg_temp', current_schema(), signature, current_schema());
  END LOOP;
END;
$jev$;

CREATE TRIGGER trg_guard_replay_corpora BEFORE INSERT ON replay_corpora
FOR EACH ROW EXECUTE FUNCTION jev_guard_replay_corpus();
CREATE TRIGGER trg_guard_evaluation_runs BEFORE INSERT ON evaluation_runs
FOR EACH ROW EXECUTE FUNCTION jev_guard_evaluation_run();
CREATE TRIGGER trg_guard_evaluation_spend_approvals BEFORE INSERT ON evaluation_spend_approvals
FOR EACH ROW EXECUTE FUNCTION jev_guard_spend_approval();
CREATE TRIGGER trg_guard_evaluation_results BEFORE INSERT ON evaluation_results
FOR EACH ROW EXECUTE FUNCTION jev_guard_evaluation_result();
CREATE TRIGGER trg_guard_counterfactual_reports BEFORE INSERT ON counterfactual_reports
FOR EACH ROW EXECUTE FUNCTION jev_guard_counterfactual_report();
CREATE TRIGGER trg_record_counterfactual_reports AFTER INSERT ON counterfactual_reports
FOR EACH ROW EXECUTE FUNCTION jev_record_counterfactual_report();
CREATE TRIGGER trg_guard_release_events BEFORE INSERT ON release_events
FOR EACH ROW EXECUTE FUNCTION jev_guard_release_event();
CREATE TRIGGER trg_record_release_events AFTER INSERT ON release_events
FOR EACH ROW EXECUTE FUNCTION jev_record_release_event();
CREATE TRIGGER trg_immutable_replay_corpora BEFORE UPDATE OR DELETE ON replay_corpora
FOR EACH ROW EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_immutable_evaluation_runs BEFORE UPDATE OR DELETE ON evaluation_runs
FOR EACH ROW EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_immutable_evaluation_spend_approvals BEFORE UPDATE OR DELETE ON evaluation_spend_approvals
FOR EACH ROW EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_immutable_evaluation_results BEFORE UPDATE OR DELETE ON evaluation_results
FOR EACH ROW EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_immutable_counterfactual_reports BEFORE UPDATE OR DELETE ON counterfactual_reports
FOR EACH ROW EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_immutable_release_events BEFORE UPDATE OR DELETE ON release_events
FOR EACH ROW EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_truncate_replay_corpora BEFORE TRUNCATE ON replay_corpora
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_truncate_evaluation_runs BEFORE TRUNCATE ON evaluation_runs
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_truncate_evaluation_spend_approvals BEFORE TRUNCATE ON evaluation_spend_approvals
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_truncate_evaluation_results BEFORE TRUNCATE ON evaluation_results
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_truncate_counterfactual_reports BEFORE TRUNCATE ON counterfactual_reports
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_learning_record();
CREATE TRIGGER trg_truncate_release_events BEFORE TRUNCATE ON release_events
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_learning_record();
