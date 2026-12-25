-- PLT-015: a verification that failed after calling the model never gave a verdict, and used to keep
-- the head for good: the task stayed in VERIFYING with no way out. A person can now ask for another
-- one. Still at most one open verification and one verdict per task and head.
DROP INDEX uq_task_runs_verification;
CREATE UNIQUE INDEX uq_task_runs_verification ON task_runs(task_id, head_sha)
  WHERE head_sha IS NOT NULL AND status NOT IN ('CANCELLED', 'FAILED');
