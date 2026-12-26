import type { Pool } from "pg";

/**
 * PLT-033: a runner drives Docker and runs model-written code, so its database connection must be the
 * restricted runner role (packages/db/security/provision-runner-role.sql), never the runtime's.
 */
export async function assertRunnerRole(pool: Pool): Promise<void> {
  const found = (await pool.query(
    `SELECT concat_ws(', ',
       CASE WHEN r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls THEN 'special role attributes' END,
       CASE WHEN EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid OR roleid = r.oid) THEN 'role memberships' END,
       CASE WHEN has_table_privilege('auth_sessions', 'SELECT,INSERT,UPDATE,DELETE') THEN 'access to auth_sessions' END,
       CASE WHEN has_column_privilege('users', 'password_hash', 'SELECT') THEN 'reads users.password_hash' END,
       CASE WHEN has_any_column_privilege('users', 'INSERT,UPDATE') THEN 'writes users' END,
       CASE WHEN has_table_privilege('provider_credentials', 'SELECT,INSERT,UPDATE,DELETE')
              OR has_table_privilege('provider_credential_secrets', 'SELECT,INSERT,UPDATE,DELETE') THEN 'access to provider credentials' END,
       CASE WHEN has_any_column_privilege('jobs', 'INSERT') THEN 'inserts jobs' END,
       CASE WHEN has_any_column_privilege('github_operations', 'INSERT,UPDATE') THEN 'writes github_operations' END,
       CASE WHEN has_any_column_privilege('tasks', 'INSERT,UPDATE') OR has_any_column_privilege('approvals', 'INSERT,UPDATE')
              OR has_any_column_privilege('deployments', 'INSERT,UPDATE') THEN 'writes tasks, approvals or deployments' END,
       CASE WHEN has_function_privilege('jev_transition_task(uuid,text,text,text,text,jsonb)', 'EXECUTE') THEN 'free task transitions' END,
       CASE WHEN NOT has_function_privilege('jev_runner_marker()', 'EXECUTE') THEN 'not the runner role (no jev_runner_marker)' END
     ) AS problems
     FROM pg_roles r WHERE r.rolname = current_user`
  )).rows[0]?.problems as string | undefined;
  if (found !== "") throw new Error(`the database role is not restricted enough: ${found ?? "unknown role"}`);
}
