-- PLT-013: a failed or blocked staging deployment can be sent again.
-- Same function as 0016 plus one transition: BLOCKED/FAILED -> STAGING, only when the task stopped in STAGING.
-- Additive, no data changes. Reversible: run the definition of 0016 again, with its search_path.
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
    (OLD.status = 'APPROVED' AND NEW.status = 'CHANGES_REQUESTED') OR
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
