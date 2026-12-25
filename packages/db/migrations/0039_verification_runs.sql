-- PLT-015: verifications reuse task_runs. Forward-only and additive. No GRANT is issued here: the
-- runtime keeps the task_runs privileges of 0037, so head_sha is written once on insert.
ALTER TABLE task_runs ADD COLUMN head_sha TEXT;

-- One verification per task and pull request head. CANCELLED means it ended with no verdict and
-- without calling the model, so the same head can be queued again.
CREATE UNIQUE INDEX uq_task_runs_verification ON task_runs(task_id, head_sha)
  WHERE head_sha IS NOT NULL AND status <> 'CANCELLED';

-- A finished verification is history: its verdict and evidence are never rewritten.
CREATE FUNCTION jev_immutable_verification()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
BEGIN
  IF OLD.head_sha IS NOT NULL AND OLD.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'finished verifications are immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$jev$;
CREATE TRIGGER trg_immutable_verification
BEFORE UPDATE OR DELETE ON task_runs
FOR EACH ROW EXECUTE FUNCTION jev_immutable_verification();
