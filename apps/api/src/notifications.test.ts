import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabasePool, createDeployment, createEnvironment, DEFAULT_MIGRATIONS_DIR, migrate,
  setDeploymentStatuses
} from "@jev/db";
import { hashPassword } from "@jev/auth";
import { buildApi } from "./app.js";

// PLT-018. Every event is produced with the RESTRICTED runtime role (a
// disposable copy of jev_runtime from the real script); fixtures use the owner.
const pool = createDatabasePool();
const role = `jev_rt_notif_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>;
const password = "notification-routes-password-1";
const [orgA, orgB, project, otherProject, repository, order] =
  Array.from({ length: 6 }, () => randomUUID()) as [string, string, string, string, string, string];
const users = {
  admin: [randomUUID(), orgA, "ADMIN"], dev: [randomUUID(), orgA, "DEVELOPER"],
  auditor: [randomUUID(), orgA, "AUDITOR"], outsider: [randomUUID(), orgA, "DEVELOPER"],
  client: [randomUUID(), orgA, "CLIENT"], other: [randomUUID(), orgB, "ADMIN"]
} as const;
const headers: Record<string, { authorization: string }> = {};
let environment: string;

beforeAll(async () => {
  await migrate(pool);
  await pool.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  const script = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, "..", "security", "provision-runtime-role.sql"), "utf8");
  await pool.query(script.replaceAll("jev_runtime", role));
  const dbPassword = randomBytes(24).toString("hex");
  await pool.query(`ALTER ROLE "${role}" PASSWORD '${dbPassword}'`);
  const url = new URL(process.env.DATABASE_URL!);
  url.username = role;
  url.password = dbPassword;
  runtime = createDatabasePool({ connectionString: url.toString() });
  app = buildApi({ pool: runtime });

  await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'N-A'), ($2,'N-B')", [orgA, orgB]);
  await pool.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$3,'P'), ($2,$3,'Q')", [project, otherProject, orgA]);
  await pool.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,$3,'backend')",
    [repository, project, `o/${repository}`]);
  await pool.query("INSERT INTO orders (id, project_id, objective) VALUES ($1,$2,'o')", [order, project]);
  for (const [name, [id, org, userRole]] of Object.entries(users)) {
    const email = `notif-${name}-${id}@test.local`;
    await pool.query(
      "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [id, org, email, userRole, hashPassword(password)]
    );
    if (userRole !== "ADMIN") {
      await pool.query("INSERT INTO project_memberships (project_id, user_id, role) VALUES ($1,$2,$3)",
        [name === "outsider" ? otherProject : project, id, userRole]);
    }
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { organizationId: org, email, password } });
    headers[name] = { authorization: `Bearer ${login.json().token}` };
  }
  environment = await createEnvironment(runtime, {
    projectId: project, repositoryId: repository, kind: "staging", name: "staging",
    url: "https://staging.test", metadata: {}
  });
});

// Append-only records: the disposable database keeps its rows.
afterAll(async () => {
  await app.close();
  await runtime.end();
  await pool.query(`DROP OWNED BY "${role}"`);
  await pool.query(`DROP ROLE "${role}"`);
  await pool.end();
});

async function newTask(title = "secret task title"): Promise<string> {
  return (await runtime.query("SELECT jev_create_task($1,$2,$3,$4,'R1','[]'::jsonb) AS id",
    [project, order, repository, title])).rows[0].id as string;
}
const move = (task: string, status: string, evidence: Record<string, unknown> = {}, db: Pick<Pool, "query"> = runtime) =>
  db.query("SELECT jev_transition_task($1,$2,'SYSTEM',NULL,'secret cause',$3::jsonb)", [task, status, JSON.stringify(evidence)]);
const notices = async (where: string, id: string) => (await pool.query(
  `SELECT kind, task_id, deployment_id, title, body, metadata FROM notifications WHERE ${where} = $1 ORDER BY created_at, id`, [id])).rows;
const kinds = async (task: string) => (await notices("task_id", task)).map(n => n.kind as string);
const get = (url: string, who: string) => app.inject({ method: "GET", url, headers: headers[who]! });
const post = (url: string, who: string) => app.inject({ method: "POST", url, headers: headers[who]! });

describe("PLT-018 operational events", () => {
  it("task blocked, verification failed, staging ready, approval required and task failed", async () => {
    const task = await newTask();
    await move(task, "READY");
    await move(task, "BLOCKED");
    await move(task, "BLOCKED"); // retry: no transition, no notice
    expect(await kinds(task)).toEqual(["TASK_BLOCKED"]);
    for (const status of ["RUNNING", "VERIFYING", "RUNNING", "VERIFYING", "VERIFIED", "STAGING"]) await move(task, status);
    expect(await kinds(task)).toEqual(["TASK_BLOCKED", "VERIFICATION_FAILED"]);

    const sha = "a".repeat(40);
    const deployment = await createDeployment(runtime, {
      projectId: project, repositoryId: repository, environmentId: environment, taskId: task,
      revision: sha, status: "RUNNING", url: "https://staging.test", provider: "dokploy", metadata: {}
    });
    await setDeploymentStatuses(runtime, project, [deployment], "READY");
    await setDeploymentStatuses(runtime, project, [deployment], "READY");
    await move(task, "AWAITING_HUMAN", { stagingDeploymentId: deployment, revision: sha, url: "https://staging.test" });
    const all = await notices("task_id", task);
    expect(all.map(n => n.kind)).toEqual(["TASK_BLOCKED", "VERIFICATION_FAILED", "STAGING_READY", "APPROVAL_REQUIRED"]);
    expect(all.slice(2).map(n => n.deployment_id)).toEqual([deployment, deployment]);
    expect(JSON.stringify(all)).not.toContain("secret");

    const failed = await newTask();
    for (const status of ["READY", "RUNNING", "FAILED"]) await move(failed, status);
    expect(await kinds(failed)).toEqual(["CRITICAL_FAILURE"]);
    const rejected = await newTask();
    for (const status of ["READY", "RUNNING", "VERIFYING", "FAILED"]) await move(rejected, status);
    expect(await kinds(rejected)).toEqual(["VERIFICATION_FAILED"]);
  });

  it("failed staging deployment notifies once; BLOCKED and RUNNING do not", async () => {
    const task = await newTask();
    const create = () => createDeployment(runtime, {
      projectId: project, repositoryId: repository, environmentId: environment, taskId: task,
      revision: "b".repeat(40), status: "RUNNING", url: "https://staging.test", provider: "dokploy", metadata: {}
    });
    await setDeploymentStatuses(runtime, project, [await create()], "BLOCKED");
    const broken = await create();
    await setDeploymentStatuses(runtime, project, [broken], "FAILED");
    await setDeploymentStatuses(runtime, project, [broken], "FAILED");
    expect((await notices("task_id", task)).map(n => [n.kind, n.title, n.deployment_id]))
      .toEqual([["CRITICAL_FAILURE", "Staging deployment failed", broken]]);
  });

  it("GitHub operations that fail or end unknown, once per command", async () => {
    const task = await newTask();
    const add = async (command: string) => runtime.query(
      `INSERT INTO github_operations(organization_id,project_id,repository_id,task_id,actor_id,command_id,action,request_hash,status)
       VALUES($1,$2,$3,$4,$5,$6,'GITHUB_CREATE_PR',$7,'PENDING')`,
      [orgA, project, repository, task, users.admin[0], command, "c".repeat(64)]);
    const set = (command: string, status: string, result: string | null = null) => runtime.query(
      "UPDATE github_operations SET status=$3, result=$4::jsonb WHERE organization_id=$1 AND command_id=$2",
      [orgA, command, status, result]);
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    for (const command of [a, b, c]) await add(command);
    for (const status of ["FAILED", "PENDING", "FAILED"]) await set(a, status);
    await set(b, "UNKNOWN");
    await set(c, "SUCCESS", "{}");
    expect((await notices("task_id", task)).map(n => n.metadata)).toEqual([
      { action: "GITHUB_CREATE_PR", status: "FAILED" }, { action: "GITHUB_CREATE_PR", status: "UNKNOWN" }
    ]);
  });

  it("only the final failure of a job, without its error", async () => {
    const task = await newTask();
    const job = (await runtime.query(
      `INSERT INTO jobs (job_type, correlation_id, order_id, task_id) VALUES ('X','secret',$1,$2) RETURNING id`,
      [order, task])).rows[0].id;
    for (const status of ["RUNNING", "QUEUED", "RUNNING"]) {
      await runtime.query("UPDATE jobs SET status=$2, last_error='secret' WHERE id=$1", [job, status]);
    }
    expect(await kinds(task)).toEqual([]);
    await runtime.query("UPDATE jobs SET status='FAILED' WHERE id=$1", [job]);
    await runtime.query("UPDATE jobs SET status='FAILED' WHERE id=$1", [job]);
    const found = await notices("task_id", task);
    expect(found.map(n => n.kind)).toEqual(["CRITICAL_FAILURE"]);
    expect(JSON.stringify(found)).not.toContain("secret");
    // A job with neither project, order nor task has no tenant: it just fails.
    const orphan = (await runtime.query("INSERT INTO jobs (job_type, correlation_id) VALUES ('X','y') RETURNING id")).rows[0].id;
    await runtime.query("UPDATE jobs SET status='FAILED' WHERE id=$1", [orphan]);
  });

  it("a failed agent run notifies once, without a second notice for its job", async () => {
    const task = await newTask();
    const run = (await pool.query(
      "INSERT INTO task_runs (task_id, status, correlation_id) VALUES ($1,'RUNNING','x') RETURNING id", [task])).rows[0].id;
    const job = (await runtime.query(
      "INSERT INTO jobs (job_type, correlation_id, task_id) VALUES ('DEVELOPER_RUN','x',$1) RETURNING id", [task])).rows[0].id;
    await runtime.query("UPDATE jobs SET status='FAILED' WHERE id=$1", [job]);
    for (let i = 0; i < 2; i++) await pool.query("UPDATE task_runs SET status='FAILED', finished_at=NOW() WHERE id=$1", [run]);
    expect((await notices("task_id", task)).map(n => n.title)).toEqual(["Agent run failed"]);
  });

  it("refused step handoffs, once per blueprint step", async () => {
    const task = await newTask();
    const blueprint = randomUUID();
    await runtime.query(
      `INSERT INTO execution_blueprints (organization_id, task_id, blueprint_id, revision, created_by, document)
       VALUES ($1,$2,$3,1,'u',$4::jsonb)`,
      [orgA, task, blueprint, JSON.stringify({ blueprint_id: blueprint, task_id: task, revision: 1 })]);
    const refuse = () => runtime.query(
      `INSERT INTO capability_compositions (organization_id, task_id, blueprint_id, blueprint_revision, step_id,
         agent_role, harness, harness_version, status, document, created_by)
       VALUES ($1,$2,$3,1,'a','developer','claude-code','foundation-v1','BLOCKED',$4::jsonb,'u')`,
      [orgA, task, blueprint, JSON.stringify({ task_id: task, role: "developer", denied_capabilities: ["x"] })]);
    await refuse();
    await refuse();
    expect((await notices("task_id", task)).map(n => n.title)).toEqual(["Step handoff refused"]);
  });

  it("a rolled back event leaves no notice, and an event that cannot be notified is not committed", async () => {
    const task = await newTask();
    await move(task, "READY");
    const client = await runtime.connect();
    try {
      await client.query("BEGIN");
      await move(task, "BLOCKED", {}, client);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await kinds(task)).toEqual([]);
    await pool.query(`REVOKE INSERT ON notifications FROM "${role}"`);
    try {
      // jev_transition_task runs as owner, so a runtime-owned write is used: the job failure.
      const job = (await runtime.query("INSERT INTO jobs (job_type, correlation_id, task_id) VALUES ('X','y',$1) RETURNING id", [task])).rows[0].id;
      await expect(runtime.query("UPDATE jobs SET status='FAILED' WHERE id=$1", [job])).rejects.toMatchObject({ code: "42501" });
      expect((await pool.query("SELECT status FROM jobs WHERE id=$1", [job])).rows[0].status).toBe("QUEUED");
    } finally {
      await pool.query(`GRANT INSERT ON notifications TO "${role}"`);
    }
  });
});

describe("PLT-018 notification routes", () => {
  it("shows project notices with their target only to who can see the project", async () => {
    const all = (await get("/notifications", "dev")).json().notifications;
    expect(all.length).toBeGreaterThanOrEqual(10);
    const bySeverity = Object.fromEntries(all.map((n: { kind: string; severity: string }) => [n.kind, n.severity]));
    expect(bySeverity).toMatchObject({ STAGING_READY: "INFO", TASK_BLOCKED: "WARNING", CRITICAL_FAILURE: "CRITICAL" });
    const ready = all.find((n: { kind: string }) => n.kind === "STAGING_READY");
    expect(ready.target).toEqual({ type: "STAGING_REVIEW", id: expect.any(String) });
    const blocked = all.find((n: { title: string }) => n.title === "Task blocked");
    expect(blocked.target).toEqual({ type: "TASK", id: blocked.taskId });
    const spend = (await pool.query(
      `INSERT INTO notifications (organization_id, project_id, kind, title, body)
       VALUES ($1,$2,'BUDGET_HARD_STOP','t','b') RETURNING id`, [orgA, project])).rows[0].id;
    expect((await get("/notifications", "auditor")).json().notifications[0]).toMatchObject({
      id: spend, severity: "CRITICAL", target: { type: "PROJECT", id: project }
    });

    expect((await get("/notifications", "outsider")).json()).toEqual({ notifications: [], nextCursor: null });
    expect((await get("/notifications", "other")).json().notifications).toEqual([]);
    for (const who of ["outsider", "other"]) {
      for (const url of [`/notifications?projectId=${project}`, `/projects/${project}/notifications`]) {
        expect((await get(url, who)).statusCode).toBe(404);
      }
      for (const url of [`/notifications/${spend}/read`, `/projects/${project}/notifications/${spend}/read`]) {
        expect((await post(url, who)).statusCode).toBe(404);
      }
    }
    // The right notice under the wrong project is not found either.
    expect((await post(`/projects/${otherProject}/notifications/${spend}/read`, "admin")).statusCode).toBe(404);
    expect((await get("/notifications", "client")).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/notifications" })).statusCode).toBe(401);
  });

  it("keeps read state per user, filters unread and pages without gaps", async () => {
    const total = (await get("/notifications", "dev")).json().notifications.length;
    const ids: string[] = [];
    let before = "";
    do {
      const page = (await get(`/notifications?limit=3${before}`, "dev")).json();
      expect(page.notifications.length).toBeLessThanOrEqual(3);
      ids.push(...page.notifications.map((n: { id: string }) => n.id));
      before = page.nextCursor ? `&before=${page.nextCursor}` : "";
    } while (before);
    expect(ids).toHaveLength(total);
    expect(new Set(ids).size).toBe(total);
    expect((await get("/notifications?limit=101", "dev")).statusCode).toBe(400);

    const first = ids[0]!;
    expect((await post(`/notifications/${first}/read`, "auditor")).statusCode).toBe(204);
    expect((await post(`/notifications/${first}/read`, "auditor")).statusCode).toBe(204);
    expect((await post(`/notifications/${randomUUID()}/read`, "auditor")).statusCode).toBe(404);
    const unread = (await get("/notifications?unread=true", "auditor")).json().notifications;
    expect(unread).toHaveLength(total - 1);
    expect((await get("/notifications", "auditor")).json().notifications[0]).toMatchObject({ id: first, status: "READ" });
    expect((await get("/notifications?unread=true", "dev")).json().notifications).toHaveLength(total);
    await expect(runtime.query("DELETE FROM notification_reads")).rejects.toMatchObject({ code: "42501" });
  });
});
