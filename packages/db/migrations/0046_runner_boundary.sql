-- PLT-033 (SEC-002): database boundary of the developer and verifier runners, which connect with
-- their own role (packages/db/security/provision-runner-role.sql). Forward-only; no GRANT here.

-- Whoever may execute this and may NOT execute jev_transition_task is a runner: independent of the
-- role name. The runtime has only the second; the owner and superusers have both.
CREATE FUNCTION jev_runner_marker() RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true';
REVOKE ALL ON FUNCTION jev_runner_marker() FROM PUBLIC;

-- A runner re-checks that the requester's session still lives without reading auth_sessions.
CREATE VIEW jev_run_sessions AS
  SELECT s.id, s.user_id, s.expires_at FROM auth_sessions s
   WHERE EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = s.id);

-- The only task transitions of a runner: its two outcomes, for the task of a RUNNING job of its kind.
CREATE FUNCTION jev_runner_transition(p_job_id uuid, p_status text, p_cause text, p_evidence jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $jev$
DECLARE
  v_task uuid;
  v_queue text;
  v_from text;
BEGIN
  SELECT j.task_id, j.queue INTO v_task, v_queue FROM jobs j
   WHERE j.id = p_job_id AND j.status = 'RUNNING'
     AND (j.queue, j.job_type) IN (('developer', 'DEVELOPER_RUN'), ('verifier', 'VERIFIER_RUN'));
  -- Project first, the order of jev_transition_task.
  PERFORM 1 FROM projects p JOIN tasks t ON t.project_id = p.id WHERE t.id = v_task FOR NO KEY UPDATE OF p;
  SELECT t.status INTO v_from FROM tasks t WHERE t.id = v_task;
  IF v_from IS NULL OR NOT COALESCE(
       (v_queue = 'developer' AND v_from = 'RUNNING' AND p_status = 'VERIFYING')
    OR (v_queue = 'verifier' AND v_from = 'VERIFYING' AND p_status IN ('VERIFIED', 'RUNNING')), false) THEN
    RAISE EXCEPTION 'transition not allowed to this runner job' USING ERRCODE = '42501';
  END IF;
  RETURN jev_transition_task(v_task, p_status, 'AGENT', v_queue, p_cause, p_evidence);
END;
$jev$;
REVOKE ALL ON FUNCTION jev_runner_transition(uuid, text, text, jsonb) FROM PUBLIC;

-- Row limits of a runner on the shared tables it has to write. Other roles are not affected.
CREATE FUNCTION jev_runner_guard()
RETURNS trigger LANGUAGE plpgsql
AS $jev$
DECLARE
  v_row jsonb;
  v_ok boolean;
BEGIN
  IF NOT (has_function_privilege(current_user, 'jev_runner_marker()', 'EXECUTE')
      AND NOT has_function_privilege(current_user, 'jev_transition_task(uuid,text,text,text,text,jsonb)', 'EXECUTE')) THEN
    RETURN NEW;
  END IF;
  v_row := to_jsonb(NEW);

  IF TG_TABLE_NAME = 'jobs' THEN
    -- Another queue's job is skipped, not an error: stale-job recovery scans every queue.
    IF OLD.queue NOT IN ('developer', 'verifier') THEN RETURN NULL; END IF;
    v_ok := NEW.attempt_count >= OLD.attempt_count AND (
         (OLD.status = 'QUEUED' AND NEW.status = 'RUNNING')
      OR (OLD.status = 'RUNNING' AND NEW.status IN ('RUNNING', 'SUCCEEDED', 'FAILED'))
      OR (OLD.status = 'RUNNING' AND NEW.status = 'QUEUED' AND OLD.attempt_count < OLD.max_attempts));
  ELSIF TG_TABLE_NAME = 'task_runs' THEN
    -- Its job is RUNNING; or the job is over and nothing is being declared a success.
    v_ok := OLD.finished_at IS NULL
      AND NEW.metadata ->> 'jobId' IS NOT DISTINCT FROM OLD.metadata ->> 'jobId'
      AND EXISTS (SELECT 1 FROM jobs j WHERE j.id::text = OLD.metadata ->> 'jobId' AND j.task_id = OLD.task_id
            AND j.queue IN ('developer', 'verifier')
            AND (j.status = 'RUNNING' OR (j.status <> 'QUEUED' AND NEW.status <> 'SUCCEEDED')));
  ELSIF TG_TABLE_NAME = 'audit_events' THEN
    v_ok := ((NEW.actor_type = 'AGENT' AND NEW.actor_id IN ('developer', 'verifier'))
          OR (NEW.actor_type = 'SYSTEM' AND NEW.actor_id IN ('worker', 'model-gateway')))
      AND EXISTS (SELECT 1 FROM jobs j WHERE j.project_id = NEW.project_id AND j.queue IN ('developer', 'verifier'));
  ELSIF TG_TABLE_NAME = 'notifications' THEN
    v_ok := EXISTS (SELECT 1 FROM jobs j WHERE j.project_id = NEW.project_id AND j.queue IN ('developer', 'verifier'));
  ELSIF TG_TABLE_NAME = 'budget_releases' THEN
    v_ok := EXISTS (SELECT 1 FROM budget_reservations r JOIN jobs j ON j.task_id = r.task_id
      WHERE r.id::text = v_row ->> 'reservation_id' AND j.queue IN ('developer', 'verifier')
        AND (j.status = 'RUNNING' OR (j.status <> 'QUEUED' AND j.updated_at > clock_timestamp() - interval '1 hour')));
  ELSE -- cost_events, model_provider_calls, budget_reservations: a running job, or one that ended
       -- while its model call was in flight (a cancelled job still has to record what it spent).
    v_ok := EXISTS (SELECT 1 FROM jobs j WHERE j.queue IN ('developer', 'verifier')
      AND (j.status = 'RUNNING' OR (j.status <> 'QUEUED' AND j.updated_at > clock_timestamp() - interval '1 hour'))
      AND j.task_id::text = v_row ->> 'task_id' AND j.project_id::text = v_row ->> 'project_id');
  END IF;

  IF NOT COALESCE(v_ok, false) THEN
    RAISE EXCEPTION 'row outside the runner boundary (%)', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$jev$;

DO $jev_pin$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.jev_runner_transition(uuid,text,text,jsonb) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('ALTER FUNCTION %I.jev_runner_guard() SET search_path = pg_catalog, %I, pg_temp', s, s);
END;
$jev_pin$;

CREATE TRIGGER trg_runner_guard_jobs BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION jev_runner_guard();
CREATE TRIGGER trg_runner_guard_task_runs BEFORE UPDATE ON task_runs FOR EACH ROW EXECUTE FUNCTION jev_runner_guard();
CREATE TRIGGER trg_runner_guard_audit_events BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION jev_runner_guard();
CREATE TRIGGER trg_runner_guard_notifications BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION jev_runner_guard();
CREATE TRIGGER trg_runner_guard_cost_events BEFORE INSERT ON cost_events FOR EACH ROW EXECUTE FUNCTION jev_runner_guard();
CREATE TRIGGER trg_runner_guard_model_provider_calls BEFORE INSERT ON model_provider_calls FOR EACH ROW EXECUTE FUNCTION jev_runner_guard();
CREATE TRIGGER trg_runner_guard_budget_reservations BEFORE INSERT ON budget_reservations FOR EACH ROW EXECUTE FUNCTION jev_runner_guard();
CREATE TRIGGER trg_runner_guard_budget_releases BEFORE INSERT ON budget_releases FOR EACH ROW EXECUTE FUNCTION jev_runner_guard();
