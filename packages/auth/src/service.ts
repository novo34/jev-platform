import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { AuthError, type AuthenticatedUser, type HumanRole, type ProjectPermission } from "./types.js";
import { verifyPassword } from "./password.js";

const SESSION_TTL_MS = 1000 * 60 * 60 * 12;

interface UserRow {
  id: string;
  organization_id: string;
  email: string;
  display_name: string;
  role: HumanRole;
  status: string;
  password_hash: string | null;
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function toAuthenticatedUser(row: UserRow, sessionId: string): AuthenticatedUser {
  return {
    id: row.id,
    organizationId: row.organization_id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    sessionId
  };
}

type Db = Pick<Pool, "query">;

/** PLT-030: sign-in events. Only the outcome and a code, never the email or anything typed. */
async function auditLogin(db: Db, user: UserRow, code?: "INVALID_CREDENTIALS" | "USER_INACTIVE"): Promise<void> {
  await db.query(
    `INSERT INTO audit_events (organization_id, actor_type, actor_id, action, target_type, target_id, result, evidence)
     VALUES ($1, 'USER', $2, 'AUTH_LOGIN', 'USER', $2, $3, $4::jsonb)`,
    [user.organization_id, user.id, code ? "BLOCKED" : "SUCCESS", JSON.stringify(code ? { code } : {})]
  );
}

export async function login(
  pool: Pool,
  input: { organizationId: string; email: string; password: string }
): Promise<{ token: string; user: AuthenticatedUser }> {
  const result = await pool.query<UserRow>(
    `SELECT id, organization_id, email, display_name, role, status, password_hash
       FROM users
      WHERE organization_id = $1 AND lower(email) = lower($2)
      LIMIT 1`,
    [input.organizationId, input.email.trim()]
  );

  const row = result.rows[0];

  // Unknown accounts are not audited: there is no actor to attribute them to.
  if (!row?.password_hash || !verifyPassword(input.password, row.password_hash)) {
    if (row) await auditLogin(pool, row, "INVALID_CREDENTIALS");
    throw new AuthError("INVALID_CREDENTIALS");
  }

  if (row.status !== "ACTIVE") {
    await auditLogin(pool, row, "USER_INACTIVE");
    throw new AuthError("USER_INACTIVE");
  }

  const token = randomBytes(32).toString("base64url");
  const client = await pool.connect();
  let sessionId: string;
  try {
    await client.query("BEGIN");
    // Serialize issuance with password reset and recheck the verified hash after waiting.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 51))", [row.id]);
    const session = await client.query<{ id: string }>(
      `INSERT INTO auth_sessions (user_id, token_hash, expires_at)
       SELECT id, $2, $3 FROM users
       WHERE id = $1 AND password_hash = $4 AND status = 'ACTIVE'
       RETURNING id`,
      [row.id, tokenHash(token), new Date(Date.now() + SESSION_TTL_MS), row.password_hash]
    );
    if (!session.rows[0]) throw new AuthError("INVALID_CREDENTIALS");
    sessionId = session.rows[0].id;
    await auditLogin(client, row);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  return {
    token,
    user: toAuthenticatedUser(row, sessionId)
  };
}

export async function authenticateToken(
  pool: Pool,
  token: string | undefined
): Promise<AuthenticatedUser> {
  if (!token) {
    throw new AuthError("UNAUTHENTICATED");
  }

  const result = await pool.query<UserRow & { session_id: string }>(
    `SELECT
       u.id, u.organization_id, u.email, u.display_name, u.role, u.status,
       u.password_hash, s.id AS session_id
     FROM auth_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1
       AND s.expires_at > NOW()
     LIMIT 1`,
    [tokenHash(token)]
  );

  const row = result.rows[0];

  if (!row || row.status !== "ACTIVE") {
    throw new AuthError("UNAUTHENTICATED");
  }

  await pool.query(
    "UPDATE auth_sessions SET last_seen_at = NOW() WHERE id = $1",
    [row.session_id]
  );

  return toAuthenticatedUser(row, row.session_id);
}

export async function logout(pool: Pool, sessionId: string): Promise<void> {
  // One statement: the session ends and its audit event is written, or neither.
  await pool.query(
    `WITH ended AS (DELETE FROM auth_sessions WHERE id = $1 RETURNING user_id)
     INSERT INTO audit_events (organization_id, actor_type, actor_id, action, target_type, target_id, result)
     SELECT u.organization_id, 'USER', u.id::text, 'AUTH_LOGOUT', 'USER', u.id::text, 'SUCCESS'
       FROM ended JOIN users u ON u.id = ended.user_id`,
    [sessionId]
  );
}

const ROLE_PERMISSIONS: Record<Exclude<HumanRole, "ADMIN">, ReadonlySet<ProjectPermission>> = {
  PROJECT_MANAGER: new Set(["project:read", "project:write", "project:admin", "audit:read"]),
  DEVELOPER: new Set(["project:read", "project:write"]),
  AUDITOR: new Set(["project:read", "audit:read"]),
  CLIENT: new Set(["project:read"])
};

export const rolesWith = (permission: ProjectPermission): string[] =>
  Object.entries(ROLE_PERMISSIONS).filter(([, granted]) => granted.has(permission)).map(([role]) => role);

export async function authorizeProject(
  pool: Pick<Pool, "query">,
  actor: AuthenticatedUser,
  projectId: string,
  permission: ProjectPermission
): Promise<void> {
  const project = await pool.query<{ organization_id: string }>(
    "SELECT organization_id FROM projects WHERE id = $1 LIMIT 1",
    [projectId]
  );

  const projectRow = project.rows[0];

  if (!projectRow || projectRow.organization_id !== actor.organizationId) {
    throw new AuthError("FORBIDDEN");
  }

  if (actor.role === "ADMIN") {
    return;
  }

  const membership = await pool.query<{ role: Exclude<HumanRole, "ADMIN"> }>(
    `SELECT role
       FROM project_memberships
      WHERE project_id = $1 AND user_id = $2
      LIMIT 1`,
    [projectId, actor.id]
  );

  const membershipRole = membership.rows[0]?.role;

  if (
    !membershipRole ||
    !ROLE_PERMISSIONS[actor.role]?.has(permission) ||
    !ROLE_PERMISSIONS[membershipRole]?.has(permission)
  ) {
    throw new AuthError("FORBIDDEN");
  }
}

export function bearerToken(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const [scheme, token] = authorization.split(" ");
  return scheme?.toLowerCase() === "bearer" && token ? token : undefined;
}



/** Hold user/membership rows through a transaction's external GitHub mutation.
 * Call after the project scope lock and re-read authority after it is acquired.
 * The narrow audited helper grants no UPDATE access to authentication rows.
 */
export async function lockActorAuthorization(db: Pick<Pool, "query">, actorId: string, projectId: string): Promise<void> {
  await db.query("SELECT jev_lock_actor_authorization($1::uuid,$2::uuid)", [actorId, projectId]);
}
