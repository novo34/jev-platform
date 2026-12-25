-- PLT-018: operational events create notifications (FND-016). Forward-only and
-- additive. No GRANT is issued here (privileges live in the two provisioning
-- scripts).
--
-- The notice is written by an AFTER trigger in the SAME transaction as the record
-- that originates it: every writer is covered, a rollback leaves no notice and no
-- event is lost. If the notice cannot be written the operation fails loudly
-- instead of committing without it. SECURITY INVOKER: the runtime already holds
-- INSERT on notifications. Titles and bodies are constants: never task titles,
-- errors, causes, evidence or provider text. No backfill of past events.

-- No foreign key: only the trigger below writes it, deployments are never deleted
-- by the application, and a key would block TRUNCATE of deployments.
ALTER TABLE notifications ADD COLUMN deployment_id UUID;
CREATE INDEX idx_notifications_organization_created
  ON notifications(organization_id, created_at DESC, id DESC);

-- Read state per user. notifications.status/read_at stay as the earlier shared mark.
CREATE TABLE notification_reads (
  notification_id UUID NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (notification_id, user_id)
);

CREATE FUNCTION jev_notify_operational_event()
RETURNS trigger LANGUAGE plpgsql
AS $jev$
DECLARE
  v_project uuid;
  v_task uuid;
  v_deployment uuid;
  v_kind text;
  v_title text;
  v_meta jsonb;
  v_key text;
BEGIN
  IF TG_TABLE_NAME = 'task_state_history' THEN
    v_task := NEW.task_id;
    v_meta := jsonb_build_object('from', NEW.from_status, 'to', NEW.to_status);
    v_key := 'task:' || NEW.id;
    IF NEW.from_status = 'VERIFYING' AND NEW.to_status IN ('RUNNING', 'FAILED') THEN
      v_kind := 'VERIFICATION_FAILED'; v_title := 'Verification failed';
    ELSIF NEW.to_status = 'BLOCKED' THEN
      v_kind := 'TASK_BLOCKED'; v_title := 'Task blocked';
    ELSIF NEW.to_status = 'FAILED' THEN
      v_kind := 'CRITICAL_FAILURE'; v_title := 'Task failed';
    ELSIF NEW.to_status = 'AWAITING_HUMAN' THEN
      v_kind := 'APPROVAL_REQUIRED'; v_title := 'Human approval required';
      SELECT d.id INTO v_deployment FROM deployments d
       WHERE d.task_id = NEW.task_id AND d.id::text = NEW.evidence->>'stagingDeploymentId';
    ELSE
      RETURN NULL;
    END IF;
  ELSIF TG_TABLE_NAME = 'deployments' THEN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
    END IF;
    IF NEW.status NOT IN ('READY', 'FAILED') OR NOT EXISTS (
      SELECT 1 FROM environments e WHERE e.id = NEW.environment_id AND e.kind = 'staging'
    ) THEN
      RETURN NULL;
    END IF;
    v_project := NEW.project_id; v_task := NEW.task_id; v_deployment := NEW.id;
    v_meta := jsonb_build_object('status', NEW.status);
    v_key := 'deployment:' || NEW.id || ':' || NEW.status;
    IF NEW.status = 'READY' THEN
      v_kind := 'STAGING_READY'; v_title := 'Staging ready for review';
    ELSE
      v_kind := 'CRITICAL_FAILURE'; v_title := 'Staging deployment failed';
    END IF;
  ELSIF TG_TABLE_NAME = 'github_operations' THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status NOT IN ('FAILED', 'UNKNOWN') THEN
      RETURN NULL;
    END IF;
    v_project := NEW.project_id; v_task := NEW.task_id;
    v_kind := 'CRITICAL_FAILURE';
    v_title := CASE NEW.status WHEN 'FAILED' THEN 'GitHub operation failed'
                               ELSE 'GitHub operation outcome unknown' END;
    v_meta := jsonb_build_object('action', NEW.action, 'status', NEW.status);
    -- A retried command that fails the same way again is the same notice.
    v_key := 'github:' || NEW.organization_id || ':' || NEW.status || ':' || NEW.command_id;
  ELSIF TG_TABLE_NAME = 'jobs' THEN
    -- Only the final failure: a retry goes back to QUEUED.
    IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status <> 'FAILED' THEN RETURN NULL; END IF;
    -- A developer run notifies through its own record.
    IF NEW.job_type = 'DEVELOPER_RUN' THEN RETURN NULL; END IF;
    v_task := NEW.task_id;
    v_project := NEW.project_id;
    IF v_project IS NULL THEN
      SELECT o.project_id INTO v_project FROM orders o WHERE o.id = NEW.order_id;
    END IF;
    v_kind := 'CRITICAL_FAILURE'; v_title := 'Background job failed';
    v_meta := jsonb_build_object('jobId', NEW.id);
    v_key := 'job:' || NEW.id;
  ELSIF TG_TABLE_NAME = 'task_runs' THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status <> 'FAILED' THEN RETURN NULL; END IF;
    v_task := NEW.task_id;
    v_kind := 'CRITICAL_FAILURE'; v_title := 'Agent run failed';
    v_meta := jsonb_build_object('runId', NEW.id);
    v_key := 'run:' || NEW.id;
  ELSE -- capability_compositions: the step handoff was refused.
    IF NEW.status = 'GRANTED' THEN RETURN NULL; END IF;
    v_task := NEW.task_id;
    v_kind := 'TASK_BLOCKED'; v_title := 'Step handoff refused';
    v_meta := jsonb_build_object('status', NEW.status, 'compositionId', NEW.id);
    v_key := concat_ws(':', 'composition', NEW.task_id, NEW.blueprint_id, NEW.blueprint_revision,
                       NEW.status, NEW.step_id);
  END IF;

  -- The task decides the project; a record without project or task has no tenant.
  IF v_task IS NOT NULL THEN
    SELECT t.project_id INTO v_project FROM tasks t WHERE t.id = v_task;
  END IF;

  INSERT INTO notifications
    (organization_id, project_id, task_id, deployment_id, kind, title, body, metadata, dedup_key)
  SELECT p.organization_id, p.id, v_task, v_deployment, v_kind, v_title,
         v_title || '. Open the linked record for details.', v_meta, 'event:' || v_key
    FROM projects p WHERE p.id = v_project
  ON CONFLICT (dedup_key) DO NOTHING;
  RETURN NULL;
END;
$jev$;

DO $jev_pin$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format(
    'ALTER FUNCTION %I.jev_notify_operational_event() SET search_path = pg_catalog, %I, pg_temp', s, s
  );
END;
$jev_pin$;

CREATE TRIGGER trg_notify_task_state
AFTER INSERT ON task_state_history
FOR EACH ROW EXECUTE FUNCTION jev_notify_operational_event();
CREATE TRIGGER trg_notify_deployment
AFTER INSERT OR UPDATE OF status ON deployments
FOR EACH ROW EXECUTE FUNCTION jev_notify_operational_event();
CREATE TRIGGER trg_notify_github_operation
AFTER UPDATE OF status ON github_operations
FOR EACH ROW EXECUTE FUNCTION jev_notify_operational_event();
CREATE TRIGGER trg_notify_job
AFTER UPDATE OF status ON jobs
FOR EACH ROW EXECUTE FUNCTION jev_notify_operational_event();
CREATE TRIGGER trg_notify_task_run
AFTER UPDATE OF status ON task_runs
FOR EACH ROW EXECUTE FUNCTION jev_notify_operational_event();
CREATE TRIGGER trg_notify_composition
AFTER INSERT ON capability_compositions
FOR EACH ROW EXECUTE FUNCTION jev_notify_operational_event();
