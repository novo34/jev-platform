-- PLT-033 (SEC-002): role of the developer and verifier runners, never of the API or the workers.
-- Idempotent. Run as the schema owner AFTER the migrations, with search_path on the JEV schema.
-- Creating the role needs a database administrator the first time. No password here: set it from
-- the environment or with \password.
DO $jev_runner_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jev_runner') THEN
    CREATE ROLE jev_runner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jev_runner'
               AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolinherit))
     OR EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid IN (m.member, m.roleid)
                 WHERE r.rolname = 'jev_runner') THEN
    RAISE EXCEPTION 'jev_runner must have no special attributes and no role memberships' USING ERRCODE = '42501';
  END IF;
END;
$jev_runner_role$;

-- Table REVOKE also removes column grants.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM jev_runner;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM jev_runner;
GRANT USAGE ON SCHEMA public TO jev_runner;

-- Reads. No auth_sessions, provider_credential*, password reset or GitHub identity tables.
GRANT SELECT (id, organization_id, role, email, display_name, status) ON TABLE users TO jev_runner;
GRANT SELECT ON TABLE projects, project_memberships, repositories, tasks, task_state_history, orders, jobs,
  worker_instances, task_runs, execution_step_handoffs, context_packs, context_retrieval_runs,
  capability_compositions, agent_roles, execution_blueprints, adaptive_workflows, intent_briefs,
  acceptance_contracts, github_operations, approvals, deployments, environments, budget_policies, budget_reservations,
  budget_releases, cost_events, model_provider_calls, model_cache_metrics_by_call, notifications, jev_run_sessions
  TO jev_runner;

-- Writes. Which rows is limited by jev_runner_guard (migration 0046).
GRANT UPDATE (status, locked_by, locked_at, attempt_count, updated_at, result, finished_at, available_at, last_error)
  ON TABLE jobs TO jev_runner;
GRANT UPDATE (status, provider, model, started_at, finished_at, metadata) ON TABLE task_runs TO jev_runner;
GRANT INSERT, UPDATE ON TABLE worker_instances TO jev_runner;
GRANT INSERT ON TABLE audit_events, notifications, cost_events, model_provider_calls, budget_reservations,
  budget_releases TO jev_runner;
GRANT EXECUTE ON FUNCTION jev_runner_marker() TO jev_runner;
GRANT EXECUTE ON FUNCTION jev_runner_transition(uuid, text, text, jsonb) TO jev_runner;
GRANT EXECUTE ON FUNCTION jev_lock_project_scope(uuid) TO jev_runner;
