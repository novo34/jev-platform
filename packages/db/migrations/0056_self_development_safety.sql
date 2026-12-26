-- PLT-038: JEV working on its own repositories runs under the highest-risk policy, and nothing of it
-- reaches main until a staging rollback of that repository has been proven. No table and no GRANT: the
-- functions are invoker-only and read what both application roles already read.

-- What was asked, kept when the repository's policy raises the task to R4: agents still judge the request
-- itself (R0/R1 only). NULL on other repositories, and read as R4 on JEV's own.
ALTER TABLE tasks ADD COLUMN requested_risk TEXT CHECK (requested_risk IN ('R0', 'R1', 'R2', 'R3', 'R4'));

-- The only list of JEV's own repositories: code, not a setting that can be forgotten.
-- shortcut: by name. A repository renamed or transferred on GitHub and registered under its new name
-- escapes; add the new name here (the row's external_repository_id does not say which project it is).
CREATE FUNCTION jev_is_self_repository(p_full_name text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $jev$
  SELECT COALESCE(lower(p_full_name) IN ('novo34/jev-platform', 'novo34/base-skills_klever'), FALSE)
$jev$;

-- A READY rollback deployment whose SUCCESS the staging job wrote to the append-only audit trail in the
-- same transaction: the previous version went back up and passed every stage. It cannot be withdrawn.
CREATE FUNCTION jev_rollback_proven(p_repository uuid) RETURNS boolean
LANGUAGE sql STABLE AS $jev$
  SELECT EXISTS (
    SELECT 1 FROM deployments d
      JOIN environments e ON e.id = d.environment_id AND e.kind = 'staging' AND e.repository_id = d.repository_id
      JOIN audit_events a ON a.project_id = d.project_id AND a.action = 'ROLLBACK_STAGING_RESULT'
       AND a.result = 'SUCCESS' AND a.evidence ->> 'deploymentId' = d.id::text
     WHERE d.repository_id = p_repository AND d.task_id IS NULL AND d.metadata ->> 'pipeline' = 'STAGING_ROLLBACK')
$jev$;

-- Whatever was asked and whoever writes: a task of an own repository is R4.
CREATE FUNCTION jev_force_self_task_risk() RETURNS trigger LANGUAGE plpgsql AS $jev$
BEGIN
  IF EXISTS (SELECT 1 FROM repositories r WHERE r.id = NEW.repository_id AND jev_is_self_repository(r.full_name)) THEN
    -- An update that leaves R4 in place asks for nothing new.
    IF TG_OP = 'INSERT' OR NEW.risk <> 'R4' THEN
      NEW.requested_risk := NEW.risk;
    END IF;
    NEW.risk := 'R4';
  END IF;
  RETURN NEW;
END;
$jev$;

-- Checked when the merge is reserved, before anything is sent to GitHub.
CREATE FUNCTION jev_guard_self_merge() RETURNS trigger LANGUAGE plpgsql AS $jev$
BEGIN
  IF NEW.action = 'GITHUB_MERGE_PR' AND NEW.status = 'PENDING'
     AND EXISTS (SELECT 1 FROM repositories r WHERE r.id = NEW.repository_id AND jev_is_self_repository(r.full_name))
     AND NOT jev_rollback_proven(NEW.repository_id) THEN
    RAISE EXCEPTION 'no proven staging rollback for this repository' USING ERRCODE = 'JV003';
  END IF;
  RETURN NEW;
END;
$jev$;

DO $jev$
DECLARE signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY['jev_is_self_repository(text)', 'jev_rollback_proven(uuid)',
    'jev_force_self_task_risk()', 'jev_guard_self_merge()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = pg_catalog, %I, pg_temp', current_schema(), signature, current_schema());
  END LOOP;
END;
$jev$;

CREATE TRIGGER trg_force_self_task_risk BEFORE INSERT OR UPDATE OF risk, repository_id ON tasks
FOR EACH ROW EXECUTE FUNCTION jev_force_self_task_risk();
-- AFTER: a BEFORE INSERT trigger also fires for the ON CONFLICT DO NOTHING that replays an already sent command.
CREATE TRIGGER trg_guard_self_merge AFTER INSERT OR UPDATE OF status ON github_operations
FOR EACH ROW EXECUTE FUNCTION jev_guard_self_merge();

-- Tasks that already exist with a lower risk.
UPDATE tasks t SET requested_risk = t.risk, risk = 'R4' FROM repositories r
 WHERE r.id = t.repository_id AND jev_is_self_repository(r.full_name) AND t.risk <> 'R4';
