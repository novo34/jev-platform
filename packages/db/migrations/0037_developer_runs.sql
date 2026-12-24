-- PLT-014: developer runs reuse task_runs. Forward-only and additive. No GRANT is issued here
-- (privileges live in the two provisioning scripts). handoff_id, requested_by and session_id are
-- written once on insert; the runtime role has no UPDATE on them.
ALTER TABLE task_runs ADD COLUMN handoff_id UUID REFERENCES execution_step_handoffs(id);
ALTER TABLE task_runs ADD COLUMN requested_by UUID REFERENCES users(id);
ALTER TABLE task_runs ADD COLUMN session_id UUID;

-- A handoff is run at most once: running it again would pay again.
CREATE UNIQUE INDEX uq_task_runs_handoff ON task_runs(handoff_id);
-- Two runs of one task would write the same branch.
CREATE UNIQUE INDEX uq_task_runs_open_developer ON task_runs(task_id) WHERE handoff_id IS NOT NULL AND finished_at IS NULL;
