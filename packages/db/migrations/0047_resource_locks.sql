-- PLT-016: two active tasks of one repository never hold overlapping resources. No table: what a task
-- holds is derived from its developer runs, and the guard is a trigger under a per-repository advisory
-- lock, so it binds every process and the restricted runtime role.
-- Held while the task is not DONE (merged to main) or REJECTED (discarded), and either a developer run is
-- open or a commit may exist on its branch. Nothing expires. No GRANT: these functions are invoker-only.

-- Comparable form of a resource: any case, slashes and dots. A wildcard or ".." widens to what contains it.
CREATE FUNCTION jev_resource_key(p_resource text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $jev$
DECLARE
  v_part text;
  v_parts text[] := '{}';
BEGIN
  FOREACH v_part IN ARRAY string_to_array(replace(lower(normalize(p_resource, NFC)), '\', '/'), '/') LOOP
    IF v_part = '..' THEN RETURN ''; END IF;
    v_part := rtrim(v_part, '. ');
    CONTINUE WHEN v_part = '';
    EXIT WHEN strpos(v_part, '*') > 0 OR strpos(v_part, '?') > 0;
    v_parts := v_parts || v_part;
  END LOOP;
  RETURN array_to_string(v_parts, '/');
END;
$jev$;

-- Both already keys; '' is the whole repository.
CREATE FUNCTION jev_resources_overlap(p_a text, p_b text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $jev$
  SELECT p_a = '' OR p_b = '' OR p_a = p_b OR starts_with(p_a, p_b || '/') OR starts_with(p_b, p_a || '/')
$jev$;

CREATE FUNCTION jev_task_resources(p_task uuid) RETURNS SETOF text
LANGUAGE sql STABLE AS $jev$
  SELECT DISTINCT jev_resource_key(e.value)
    FROM task_runs r
    JOIN execution_step_handoffs h ON h.id = r.handoff_id
   CROSS JOIN LATERAL jsonb_array_elements_text(h.authorized_resources) e(value)
   WHERE r.task_id = p_task
$jev$;

CREATE FUNCTION jev_task_holds_resources(p_task uuid) RETURNS boolean
LANGUAGE sql STABLE AS $jev$
  SELECT EXISTS (SELECT 1 FROM tasks t WHERE t.id = p_task AND t.status NOT IN ('DONE', 'REJECTED'))
     AND (EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = p_task AND r.handoff_id IS NOT NULL AND r.finished_at IS NULL)
       OR EXISTS (SELECT 1 FROM github_operations g WHERE g.task_id = p_task
                   AND g.action IN ('GITHUB_COMMIT_FILES', 'GITHUB_WRITE_FILE') AND g.status <> 'FAILED'))
$jev$;

-- The oldest other task of the same repository that holds something overlapping. Within one organization:
-- a GitHub installation belongs to only one, and another tenant naming the repository must not block it.
CREATE FUNCTION jev_resource_holder(p_task uuid, p_resources text[]) RETURNS uuid
LANGUAGE sql STABLE AS $jev$
  SELECT t.id
    FROM tasks mine
    JOIN repositories my ON my.id = mine.repository_id
    JOIN repositories r ON lower(r.full_name) = lower(my.full_name)
    JOIN tasks t ON t.repository_id = r.id AND t.id <> mine.id
    JOIN projects mp ON mp.id = mine.project_id
    JOIN projects p ON p.id = t.project_id AND p.organization_id = mp.organization_id
   WHERE mine.id = p_task
     AND jev_task_holds_resources(t.id)
     AND EXISTS (SELECT 1 FROM jev_task_resources(t.id) held(key), unnest(p_resources) wanted(key)
                  WHERE jev_resources_overlap(held.key, jev_resource_key(wanted.key)))
   ORDER BY t.created_at, t.id
   LIMIT 1
$jev$;

-- A run is queued, or a commit reserved, only if nobody else holds what this task writes.
CREATE FUNCTION jev_guard_task_resources() RETURNS trigger
LANGUAGE plpgsql AS $jev$
DECLARE
  v_repository text;
BEGIN
  IF TG_TABLE_NAME = 'task_runs' THEN
    IF NEW.handoff_id IS NULL THEN RETURN NEW; END IF;
  ELSIF NEW.status <> 'PENDING' OR NEW.action NOT IN ('GITHUB_COMMIT_FILES', 'GITHUB_WRITE_FILE') THEN
    RETURN NEW;
  END IF;
  -- An older snapshot would not see what the previous lock holder committed.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'resources are reserved only in read committed' USING ERRCODE = '25001';
  END IF;
  SELECT lower(r.full_name) INTO v_repository
    FROM tasks t JOIN repositories r ON r.id = t.repository_id WHERE t.id = NEW.task_id;
  IF v_repository IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('jev:repository:' || v_repository, 0));
  IF jev_resource_holder(NEW.task_id, ARRAY(SELECT jev_task_resources(NEW.task_id))) IS NOT NULL THEN
    RAISE EXCEPTION 'resources held by another active task' USING ERRCODE = 'JV001';
  END IF;
  RETURN NEW;
END;
$jev$;

CREATE TRIGGER jev_guard_resources_run
AFTER INSERT ON task_runs FOR EACH ROW EXECUTE FUNCTION jev_guard_task_resources();
CREATE TRIGGER jev_guard_resources_commit
AFTER INSERT OR UPDATE OF status ON github_operations FOR EACH ROW EXECUTE FUNCTION jev_guard_task_resources();

DO $jev$
DECLARE signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY['jev_resource_key(text)', 'jev_resources_overlap(text,text)', 'jev_task_resources(uuid)',
    'jev_task_holds_resources(uuid)', 'jev_resource_holder(uuid,text[])', 'jev_guard_task_resources()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = pg_catalog, %I, pg_temp', current_schema(), signature, current_schema());
  END LOOP;
END;
$jev$;
