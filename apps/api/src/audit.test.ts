import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import { hashPassword } from "@jev/auth";
import { buildApi } from "./app.js";

// PLT-030 with the API on a disposable copy of jev_runtime; fixtures are written
// by the owner. Rows stay behind: audit history cannot be deleted.
const admin = createDatabasePool();
const role = `jev_rt_audit_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>;
const password = "audit-test-password-1";
const [org, otherOrg, projectA, projectB, foreignProject, taskA, taskB] = Array.from({ length: 7 }, () => randomUUID());
const users: Record<string, string> = {};
const tokens: Record<string, string> = {};

const login = (name: string, organizationId = org, secret = password) => app.inject({
  method: "POST", url: "/auth/login", payload: { organizationId, email: `${name}@audit.test`, password: secret }
});
const get = (name: string, query = "") => app.inject({
  method: "GET", url: `/audit${query}`, headers: { authorization: `Bearer ${tokens[name]}` }
});
const ids = async (name: string, query: string) => {
  const reply = await get(name, query);
  expect(reply.statusCode, reply.body).toBe(200);
  return reply.json().events.map((event: { id: string }) => event.id) as string[];
};

const seeded: Record<string, string> = {};
async function seed(key: string, over: Record<string, unknown> = {}) {
  const row = {
    organization_id: org, project_id: projectA, task_id: null, actor_type: "USER", actor_id: "seed",
    action: "SEED", target_type: "PROJECT", result: "SUCCESS", created_at: "2020-01-02T00:00:00Z",
    evidence: "{}", ...over
  };
  seeded[key] = (await admin.query(
    `INSERT INTO audit_events (${Object.keys(row).join(",")})
     VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(",")}) RETURNING id`,
    Object.values(row))).rows[0].id;
}

beforeAll(async () => {
  await migrate(admin);
  await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  const script = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, "..", "security", "provision-runtime-role.sql"), "utf8");
  await admin.query(script.replaceAll("jev_runtime", role));
  const dbPassword = randomBytes(24).toString("hex");
  await admin.query(`ALTER ROLE "${role}" PASSWORD '${dbPassword}'`);
  const url = new URL(process.env.DATABASE_URL!);
  url.username = role;
  url.password = dbPassword;
  runtime = createDatabasePool({ connectionString: url.toString() });
  app = buildApi({ pool: runtime });

  await admin.query("INSERT INTO organizations (id, name) VALUES ($1,'Audit'), ($2,'Audit other')", [org, otherOrg]);
  for (const [name, userRole, organizationId] of [
    ["admin", "ADMIN", org], ["auditor", "AUDITOR", org], ["manager", "PROJECT_MANAGER", org],
    ["developer", "DEVELOPER", org], ["client", "CLIENT", org], ["foreign", "ADMIN", otherOrg]
  ]) {
    users[name] = randomUUID();
    await admin.query(
      "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [users[name], organizationId, `${name}@audit.test`, userRole, hashPassword(password)]);
  }
  await admin.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$4,'A'), ($2,$4,'B'), ($3,$5,'F')",
    [projectA, projectB, foreignProject, org, otherOrg]);
  for (const name of ["auditor", "manager", "developer", "client"]) {
    await admin.query("INSERT INTO project_memberships (project_id, user_id, role) SELECT $1, id, role FROM users WHERE id=$2",
      [projectA, users[name]]);
  }
  for (const [task, project] of [[taskA, projectA], [taskB, projectB]]) {
    const repository = randomUUID();
    await admin.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,'novo34/audit','backend')",
      [repository, project]);
    await admin.query("INSERT INTO tasks (id, project_id, repository_id, title) VALUES ($1,$2,$3,'t')", [task, project, repository]);
  }

  // Three events share one instant: the cursor must not skip or repeat them.
  await seed("a1", { task_id: taskA, action: "X", actor_id: "alice", evidence: JSON.stringify({
    code: "E_X", lastFour: "1234", reason: "free text with a secret", nested: { token: "t" } }) });
  await seed("a2", { task_id: taskA, action: "Y" });
  await seed("a3", { action: "X" });
  await seed("a4", { action: "X", created_at: "2020-03-01T00:00:00Z" });
  await seed("b1", { project_id: projectB, task_id: taskB, action: "X" });
  await seed("none", { project_id: null, action: "X" });
  await seed("foreign", { organization_id: otherOrg, project_id: foreignProject, action: "X" });

  for (const name of Object.keys(users)) {
    tokens[name] = (await login(name, name === "foreign" ? otherOrg : org)).json().token;
    expect(tokens[name]).toBeTruthy();
  }
});

afterAll(async () => {
  await app?.close();
  await runtime?.end();
  await admin.query(`DROP OWNED BY "${role}"`);
  await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
});

describe("append-only audit history", () => {
  const statements = [
    "UPDATE audit_events SET result='FAILED'",
    "UPDATE audit_events SET project_id=NULL",
    "DELETE FROM audit_events",
    "TRUNCATE audit_events"
  ];

  it("rejects every rewrite for the runtime role and for the owner", async () => {
    for (const statement of statements) {
      await expect(runtime.query(statement), statement).rejects.toMatchObject({ code: "42501" });
      await expect(admin.query(statement), statement).rejects.toMatchObject({ code: "23514" });
    }
    await expect(admin.query("TRUNCATE tasks CASCADE")).rejects.toMatchObject({ code: "23514" });
  });

  it("is not erased or rewritten by deleting the audited project, task or user", async () => {
    await expect(admin.query("DELETE FROM projects WHERE id=$1", [projectA])).rejects.toMatchObject({ code: "23503" });
    await expect(admin.query("DELETE FROM tasks WHERE id=$1", [taskA])).rejects.toMatchObject({ code: "23503" });
    const gone = randomUUID();
    await admin.query("INSERT INTO users (id, organization_id, email, display_name, role) VALUES ($1,$2,$3,'U','DEVELOPER')",
      [gone, org, `${gone}@audit.test`]);
    await seed("gone", { actor_id: gone, project_id: null, action: "GONE" });
    await admin.query("DELETE FROM users WHERE id=$1", [gone]);
    expect((await admin.query("SELECT actor_id FROM audit_events WHERE id=$1", [seeded.gone])).rows[0].actor_id).toBe(gone);
  });
});

describe("GET /audit", () => {
  it("combines filters and returns only safe evidence", async () => {
    expect((await ids("admin", `?projectId=${projectA}&action=X`)).sort())
      .toEqual([seeded.a1, seeded.a3, seeded.a4].sort());
    expect(await ids("admin", `?projectId=${projectA}&taskId=${taskA}&action=X&actor=alice`)).toEqual([seeded.a1]);
    expect(await ids("admin", `?projectId=${projectA}&from=2020-02-01T00:00:00Z&to=2020-04-01T00:00:00Z`)).toEqual([seeded.a4]);
    expect(await ids("admin", `?projectId=${projectB}&taskId=${taskA}`)).toEqual([]);
    const [event] = (await get("admin", "?actor=alice&action=X&projectId=" + projectA)).json().events;
    expect(event).toMatchObject({ taskId: taskA, projectId: projectA, result: "SUCCESS", evidence: { code: "E_X" } });
    expect(Object.keys(event.evidence)).toEqual(["code"]);
    expect(event).not.toHaveProperty("organization_id");
    expect((await get("admin", "?limit=101")).statusCode).toBe(400);
    expect((await get("admin", "?from=yesterday")).statusCode).toBe(400);
  });

  it("pages by cursor without gaps or repeats", async () => {
    const base = `?projectId=${projectA}&to=2021-01-01T00:00:00Z&limit=1`;
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { events: Array<{ id: string }>; nextCursor: string | null } =
        (await get("admin", base + (cursor ? `&before=${cursor}` : ""))).json();
      seen.push(...page.events.map((event) => event.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([seeded.a4, ...[seeded.a1, seeded.a2, seeded.a3].sort().reverse()]);
  });

  it("scopes by organization, project membership and role", async () => {
    const old = "?to=2021-01-01T00:00:00Z&action=X";
    expect((await ids("admin", old)).sort()).toEqual(["a1", "a3", "a4", "b1", "none"].map((k) => seeded[k]).sort());
    for (const reader of ["auditor", "manager"]) {
      expect((await ids(reader, old)).sort()).toEqual(["a1", "a3", "a4"].map((k) => seeded[k]).sort());
      expect((await get(reader, `?projectId=${projectB}`)).statusCode).toBe(404);
      expect((await get(reader, `?taskId=${taskB}`)).statusCode).toBe(404);
    }
    expect(await ids("foreign", old)).toEqual([seeded.foreign]);
    expect((await get("foreign", `?projectId=${projectA}`)).statusCode).toBe(404);
    expect((await get("foreign", `?taskId=${taskA}`)).statusCode).toBe(404);
    expect((await get("admin", `?projectId=${randomUUID()}`)).statusCode).toBe(404);
    // A cursor from another organization reveals nothing.
    expect(await ids("foreign", `?before=${seeded.a4}`)).toEqual([]);
    for (const denied of ["developer", "client"]) expect((await get(denied)).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/audit" })).statusCode).toBe(401);
  });

  it("finds control events that name their task only in the evidence, within its project", async () => {
    const evidence = JSON.stringify({ taskId: taskA });
    await seed("linked", { action: "GITHUB_CREATE_PR", evidence });
    await seed("elsewhere", { project_id: projectB, action: "GITHUB_CREATE_PR", evidence });
    expect(await ids("admin", `?taskId=${taskA}&action=GITHUB_CREATE_PR`)).toEqual([seeded.linked]);
    expect(await ids("auditor", `?taskId=${taskA}&action=GITHUB_CREATE_PR`)).toEqual([seeded.linked]);
  });
});

describe("authentication events", () => {
  const events = async (name: string) => (await admin.query(
    "SELECT action, result, evidence FROM audit_events WHERE actor_id=$1 ORDER BY created_at, id", [users[name]])).rows;
  const sessions = async (name: string) => (await admin.query(
    "SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1", [users[name]])).rows[0].n;
  const reset = async (name: string) => {
    const token = randomBytes(32).toString("base64url");
    await admin.query(
      `INSERT INTO password_reset_tokens (token_hash, user_id, email, expires_at)
       VALUES ($1,$2,$3,NOW() + interval '10 minutes')`,
      [createHash("sha256").update(token).digest("hex"), users[name], `${name}@audit.test`]);
    return app.inject({ method: "POST", url: "/auth/password-reset", payload: { token, password: "audit-new-password-1" } });
  };
  const logout = () => app.inject({ method: "POST", url: "/auth/logout", headers: { authorization: `Bearer ${tokens.developer}` } });

  it("rolls the action back when its event cannot be written", async () => {
    await admin.query(`CREATE FUNCTION test_fail_audit() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN IF NEW.action LIKE 'AUTH_%' THEN RAISE EXCEPTION 'test-audit-failure'; END IF; RETURN NEW; END $$`);
    await admin.query("CREATE TRIGGER test_fail_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_fail_audit()");
    try {
      const hash = async () => (await admin.query("SELECT password_hash FROM users WHERE id=$1", [users.developer])).rows[0].password_hash;
      const before = { hash: await hash(), sessions: await sessions("developer") };
      expect((await login("developer")).statusCode).toBe(500);
      expect((await logout()).statusCode).toBe(500);
      expect((await reset("developer")).statusCode).toBe(500);
      expect({ hash: await hash(), sessions: await sessions("developer") }).toEqual(before);
    } finally {
      await admin.query("DROP TRIGGER test_fail_audit ON audit_events");
      await admin.query("DROP FUNCTION test_fail_audit()");
    }
  });

  it("records sign-in, refusal, sign-out and password reset without secrets", async () => {
    expect((await login("developer", org, "wrong-password-value")).statusCode).toBe(401);
    expect((await login("nobody", org, "wrong-password-value")).statusCode).toBe(401);
    expect((await logout()).statusCode).toBe(204);
    expect((await reset("developer")).statusCode).toBe(204);
    expect(await events("developer")).toEqual([
      { action: "AUTH_LOGIN", result: "SUCCESS", evidence: {} },
      { action: "AUTH_LOGIN", result: "BLOCKED", evidence: { code: "INVALID_CREDENTIALS" } },
      { action: "AUTH_LOGOUT", result: "SUCCESS", evidence: {} },
      { action: "AUTH_PASSWORD_RESET", result: "SUCCESS", evidence: {} }
    ]);
    // Events without project are visible to the organization ADMIN only.
    expect((await get("admin", `?actor=${users.developer}&action=AUTH_LOGOUT`)).json().events).toHaveLength(1);
    expect((await get("auditor", `?actor=${users.developer}`)).json().events).toEqual([]);
  });
});
