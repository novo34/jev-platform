-- PLT-048: a head rejected only by hygiene can be verified again once an authorized person has justified
-- every blocker. The new run names the verification it follows; the rejected row is never touched.
-- Forward-only; no GRANT here (the runtime may INSERT the column and never UPDATE it, see 0037).
ALTER TABLE task_runs ADD COLUMN retry_of UUID REFERENCES task_runs(id);

-- Still one verification per task and head, plus at most one follow-up per verification.
DROP INDEX uq_task_runs_verification;
CREATE UNIQUE INDEX uq_task_runs_verification
  ON task_runs(task_id, head_sha, (COALESCE(retry_of, '00000000-0000-0000-0000-000000000000'::uuid)))
  WHERE head_sha IS NOT NULL AND status NOT IN ('CANCELLED', 'FAILED');

CREATE FUNCTION jev_guard_verification_retry()
RETURNS trigger LANGUAGE plpgsql
AS $jev$
BEGIN
  IF NEW.retry_of IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM task_runs p
     WHERE p.id = NEW.retry_of AND p.task_id = NEW.task_id AND p.head_sha = NEW.head_sha AND p.status = 'SUCCEEDED'
       AND p.metadata ->> 'verdict' = 'REJECTED' AND p.metadata ->> 'hygieneOnly' = 'true'
       AND p.metadata -> 'reasons' <> '[]'::jsonb AND p.metadata -> 'reasons' <@ (p.metadata -> 'hygiene' -> 'blockers')
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements_text(p.metadata -> 'hygiene' -> 'blockers') AS blocker(key)
          WHERE NOT EXISTS (
            SELECT 1 FROM audit_events a
             WHERE a.task_id = p.task_id AND a.actor_type = 'USER' AND a.action = 'hygiene.justified'
               AND a.evidence ->> 'key' = blocker.key AND (a.evidence ->> 'expiresAt')::timestamptz > clock_timestamp()))
  ) THEN
    RAISE EXCEPTION 'this verification cannot be repeated' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$jev$;

DO $jev_pin$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.jev_guard_verification_retry() SET search_path = pg_catalog, %I, pg_temp', s, s);
END;
$jev_pin$;

CREATE TRIGGER trg_guard_verification_retry BEFORE INSERT ON task_runs FOR EACH ROW EXECUTE FUNCTION jev_guard_verification_retry();
