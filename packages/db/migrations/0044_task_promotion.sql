-- PLT-013: APPROVED -> DONE only with a promotion of the approved commit to main, recorded in the
-- immutable GitHub ledger. An UNKNOWN merge may be resolved once GitHub is checked (SUCCESS if
-- merged, FAILED if not). Same functions as 0042 and 0036 plus that; no table, column, role or
-- GRANT changes. Tasks already DONE are not touched: the gate only runs on a status change.
CREATE OR REPLACE FUNCTION validate_task_status_transition()
RETURNS TRIGGER AS $$
DECLARE
  transition_evidence JSONB := COALESCE(
    NULLIF(current_setting('jev.transition_evidence', true), '')::jsonb,
    '{}'::jsonb
  );
  staging_required BOOLEAN;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM environments e
    WHERE e.project_id = NEW.project_id
      AND e.repository_id = NEW.repository_id
      AND e.kind = 'staging'
  )
  INTO staging_required;

  IF NEW.status = 'AWAITING_HUMAN' AND staging_required THEN
    IF NOT EXISTS (
      SELECT 1
      FROM deployments d
      JOIN environments e ON e.id = d.environment_id
      WHERE d.task_id = NEW.id
        AND d.project_id = NEW.project_id
        AND d.repository_id = NEW.repository_id
        AND e.project_id = NEW.project_id
        AND e.repository_id = NEW.repository_id
        AND e.kind = 'staging'
        AND d.id = (
          SELECT d2.id
          FROM deployments d2
          JOIN environments e2 ON e2.id = d2.environment_id
          WHERE d2.task_id = NEW.id
            AND d2.project_id = NEW.project_id
            AND d2.repository_id = NEW.repository_id
            AND e2.project_id = NEW.project_id
            AND e2.repository_id = NEW.repository_id
            AND e2.kind = 'staging'
          ORDER BY d2.insertion_seq DESC
          LIMIT 1
        )
        AND d.status = 'READY'
        AND d.url IS NOT NULL
        AND d.revision IS NOT NULL
        AND transition_evidence->>'stagingDeploymentId' = d.id::text
        AND transition_evidence->>'revision' = d.revision
        AND transition_evidence->>'url' = d.url
    ) THEN
      RAISE EXCEPTION
        'task requires readiness evidence bound to the current ready staging deployment'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.status = 'APPROVED' THEN
    IF staging_required THEN
      IF NOT EXISTS (
        SELECT 1
        FROM approvals a
        JOIN deployments d
          ON d.task_id = a.task_id
         AND d.revision = a.revision
         AND d.url = a.staging_url
         AND a.evidence->>'stagingDeploymentId' = d.id::text
        JOIN environments e ON e.id = d.environment_id
        WHERE a.task_id = NEW.id
          AND a.stale = FALSE
          AND a.decision = 'APPROVED'
          AND a.stale = FALSE
          AND a.revision IS NOT NULL
          AND a.commit_sha IS NOT NULL
          AND a.pull_request_url IS NOT NULL
          AND a.staging_url IS NOT NULL
          AND e.kind = 'staging'
          AND d.project_id = NEW.project_id
          AND d.repository_id = NEW.repository_id
          AND e.project_id = NEW.project_id
          AND e.repository_id = NEW.repository_id
          AND d.status = 'READY'
          AND d.id = (
            SELECT d2.id
            FROM deployments d2
            JOIN environments e2 ON e2.id = d2.environment_id
            WHERE d2.task_id = NEW.id
              AND d2.project_id = NEW.project_id
              AND d2.repository_id = NEW.repository_id
              AND e2.project_id = NEW.project_id
              AND e2.repository_id = NEW.repository_id
              AND e2.kind = 'staging'
            ORDER BY d2.insertion_seq DESC
            LIMIT 1
          )
      ) THEN
        RAISE EXCEPTION
          'task requires approval bound to the exact current staging deployment'
          USING ERRCODE = '23514';
      END IF;
    ELSE
      IF NOT EXISTS (
        SELECT 1
        FROM approvals a
        WHERE a.task_id = NEW.id
          AND a.stale = FALSE
          AND a.decision = 'APPROVED'
          AND a.stale = FALSE
          AND a.revision IS NOT NULL
          AND a.commit_sha IS NOT NULL
          AND a.pull_request_url IS NOT NULL
          AND a.evidence <> '{}'::jsonb
      ) THEN
        RAISE EXCEPTION
          'task requires a persisted non-stale approval'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  -- DONE means promoted to main: the immutable ledger row of the merge must carry a promotion that
  -- matches the current approval (SHA, pull request and confirmed migrations) of this task.
  IF NEW.status = 'DONE' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM approvals a
      JOIN github_operations g ON g.task_id = a.task_id
      JOIN repositories r ON r.id = g.repository_id
      WHERE a.task_id = NEW.id
        AND a.decision = 'APPROVED'
        AND a.stale = FALSE
        AND g.action = 'GITHUB_MERGE_PR'
        AND g.status = 'SUCCESS'
        AND g.project_id = NEW.project_id
        AND g.repository_id = NEW.repository_id
        AND r.default_branch = 'main'
        AND g.result->'promotion'->>'status' = 'PROMOTED_TO_MAIN'
        AND g.result->'promotion'->>'source_commit' = a.commit_sha
        AND g.result->'promotion'->>'production_pr' = a.pull_request_url
        AND g.result->'promotion'->>'promoted_commit' ~ '^[a-f0-9]{40}$'
        AND g.result->'promotion'->>'promoted_commit' = g.result->>'sha'
        AND jsonb_typeof(a.evidence->'migrationIds') = 'array'
        AND g.result->'promotion'->'promoted_migration_ids' = a.evidence->'migrationIds'
    ) THEN
      RAISE EXCEPTION 'task requires a promotion of its approved commit to main'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF (
       OLD.status = 'AWAITING_HUMAN'
       AND NEW.status IN ('CHANGES_REQUESTED', 'REJECTED')
     )
     OR (
       OLD.status = 'APPROVED'
       AND NEW.status = 'CHANGES_REQUESTED'
     ) THEN
    IF NOT EXISTS (
      SELECT 1
      FROM approvals a
      WHERE a.task_id = NEW.id
        AND a.stale = FALSE
        AND a.decision = NEW.status
        AND a.stale = FALSE
    ) THEN
      RAISE EXCEPTION
        'task requires a persisted human decision matching %', NEW.status
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF OLD.status IN ('APPROVED', 'AWAITING_HUMAN')
     AND NEW.status = 'CHANGES_REQUESTED' THEN
    UPDATE approvals
    SET stale = TRUE
    WHERE task_id = NEW.id AND stale = FALSE;
  END IF;

  IF NOT (
    (OLD.status = 'PLANNED' AND NEW.status IN ('READY', 'BLOCKED', 'REJECTED')) OR
    (OLD.status = 'READY' AND NEW.status IN ('RUNNING', 'BLOCKED', 'REJECTED')) OR
    (OLD.status = 'RUNNING' AND NEW.status IN ('VERIFYING', 'BLOCKED', 'FAILED')) OR
    (OLD.status = 'VERIFYING' AND NEW.status IN ('VERIFIED', 'RUNNING', 'BLOCKED', 'FAILED')) OR
    (OLD.status = 'VERIFIED' AND NEW.status IN ('STAGING', 'RUNNING')) OR
    (OLD.status = 'STAGING' AND NEW.status IN ('AWAITING_HUMAN', 'BLOCKED', 'FAILED')) OR
    (OLD.status = 'AWAITING_HUMAN' AND NEW.status IN ('APPROVED', 'CHANGES_REQUESTED', 'REJECTED')) OR
    (OLD.status = 'APPROVED' AND NEW.status IN ('CHANGES_REQUESTED', 'DONE')) OR
    (OLD.status = 'CHANGES_REQUESTED' AND NEW.status IN ('READY', 'RUNNING', 'REJECTED')) OR
    (OLD.status = 'BLOCKED' AND NEW.status IN ('READY', 'RUNNING', 'REJECTED')) OR
    (OLD.status = 'FAILED' AND NEW.status IN ('READY', 'RUNNING', 'REJECTED')) OR
    -- Only a task that stopped in STAGING itself may deploy again: its verification cycle is still the current one.
    (OLD.status IN ('BLOCKED', 'FAILED') AND NEW.status = 'STAGING' AND (
      SELECT h.from_status FROM task_state_history h
       WHERE h.task_id = OLD.id ORDER BY h.created_at DESC, h.id DESC LIMIT 1) = 'STAGING')
  ) THEN
    RAISE EXCEPTION 'illegal task status transition: % -> %', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;

  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $jev$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION %I.validate_task_status_transition() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema()
  );
END;
$jev$;

CREATE OR REPLACE FUNCTION jev_guard_github_operation()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.status <> 'PENDING' OR NEW.result IS NOT NULL OR NEW.action NOT IN
      ('GITHUB_CREATE_BRANCH','GITHUB_WRITE_FILE','GITHUB_COMMIT_FILES','GITHUB_CREATE_PR','GITHUB_MERGE_PR','GITHUB_INTEGRATE_STAGING') THEN
      RAISE EXCEPTION 'operation must begin as pending' USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.tasks t JOIN public.projects p ON p.id=t.project_id
      JOIN public.repositories r ON r.id=t.repository_id
      JOIN public.users u ON u.id=NEW.actor_id AND u.organization_id=p.organization_id
      WHERE t.id=NEW.task_id AND t.project_id=NEW.project_id AND t.repository_id=NEW.repository_id
        AND r.project_id=p.id AND p.organization_id=NEW.organization_id
    ) THEN
      RAISE EXCEPTION 'operation outside canonical scope' USING ERRCODE='23514';
    END IF;
  ELSE
    IF (to_jsonb(NEW)-'status'-'result') IS DISTINCT FROM (to_jsonb(OLD)-'status'-'result') THEN
      RAISE EXCEPTION 'operation scope is immutable' USING ERRCODE='23514';
    END IF;
    IF NOT ((OLD.status='PENDING' AND NEW.status IN ('SUCCESS','FAILED','UNKNOWN'))
      OR (OLD.status='FAILED' AND NEW.status='PENDING')
      OR (OLD.status='UNKNOWN' AND NEW.status='SUCCESS' AND OLD.action IN ('GITHUB_COMMIT_FILES','GITHUB_MERGE_PR'))
      OR (OLD.status='UNKNOWN' AND NEW.status='FAILED' AND OLD.action='GITHUB_MERGE_PR')) THEN
      RAISE EXCEPTION 'invalid ledger transition or terminal result mutation' USING ERRCODE='23514';
    END IF;
  END IF;
  IF (NEW.status='SUCCESS' AND (NEW.result IS NULL OR jsonb_typeof(NEW.result)<>'object'))
    OR (NEW.status<>'SUCCESS' AND NEW.result IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid ledger result' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$jev$;
