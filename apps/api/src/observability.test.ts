import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@jev/auth";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import { buildApi } from "./app.js";

// PLT-031 with the API on a disposable copy of jev_runtime; fixtures are written by the owner.
const admin = createDatabasePool();
const role = `jev_rt_obs_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>;
const lines: string[] = [];
const password = "observability-password-1";
const [orgA, orgB, projectA, projectB, taskA, taskB] = Array.from({ length: 6 }, () => randomUUID());
const tokens: Record<string, string> = {};
const logged = () => lines.map((line) => JSON.parse(line) as Record<string, any>);
const as = (name: string) => ({ authorization: `Bearer ${tokens[name]}` });
const metrics = (name: string, query = "") => app.inject({ method: "GET", url: `/metrics${query}`, headers: as(name) });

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
  app = buildApi({ pool: runtime, logStream: { write: (line) => { lines.push(line); } } });
  app.get("/test-boom", async () => { throw new Error("secret-in-error for someone@obs.test"); });
  app.get("/test-caught", async (request) => { request.log.error(new Error("secret-in-caught value")); return {}; });

  await admin.query("INSERT INTO organizations (id, name) VALUES ($1,'Obs A'), ($2,'Obs B')", [orgA, orgB]);
  for (const [name, userRole, organizationId] of [["admin", "ADMIN", orgA], ["developer", "DEVELOPER", orgA], ["other", "ADMIN", orgB]]) {
    await admin.query(
      "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [randomUUID(), organizationId, `${name}@obs.test`, userRole, hashPassword(password)]);
  }
  for (const [project, task, organizationId, amount] of [[projectA, taskA, orgA, 1.5], [projectB, taskB, orgB, 40]] as const) {
    await admin.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'P')", [project, organizationId]);
    const repository = randomUUID();
    await admin.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,'novo34/obs','backend')",
      [repository, project]);
    await admin.query("INSERT INTO tasks (id, project_id, repository_id, title) VALUES ($1,$2,$3,'t')", [task, project, repository]);
    // Their own queue name: no worker of another test file claims them.
    await admin.query(
      `INSERT INTO jobs (queue, job_type, status, correlation_id, project_id, created_at)
       VALUES ('obs', 'OBS', 'QUEUED', 'obs', $1, NOW() - INTERVAL '2 hours'), ('obs', 'OBS', 'FAILED', 'obs', $1, NOW())`,
      [project]);
    await admin.query(
      `INSERT INTO task_runs (task_id, status, correlation_id, started_at, finished_at)
       VALUES ($1, 'SUCCEEDED', 'obs', NOW() - INTERVAL '30 seconds', NOW())`, [task]);
    await admin.query(
      `INSERT INTO cost_events (organization_id, project_id, task_id, provider, model, currency, amount)
       VALUES ($1,$2,$3,'openai','m','CHF',$4)`, [organizationId, project, task, amount]);
    await admin.query(
      `INSERT INTO model_provider_calls (request_id, organization_id, project_id, task_id, provider, model, outcome, attempt_count, latency_ms)
       VALUES ('r',$1,$2,$3,'openai','m','TIMEOUT',1,900)`, [organizationId, project, task]);
  }
  for (const [name, organizationId] of [["admin", orgA], ["developer", orgA], ["other", orgB]]) {
    const response = await app.inject({
      method: "POST", url: "/auth/login", payload: { organizationId, email: `${name}@obs.test`, password }
    });
    tokens[name] = response.json().token;
  }
});
afterAll(async () => {
  await app.close();
  await runtime.end();
  await admin.query("DELETE FROM jobs WHERE queue = 'obs'");
  await admin.query(`DROP OWNED BY "${role}"`);
  await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
});

describe("request and correlation ids", () => {
  it("generates one, keeps a valid incoming one and ignores anything else", async () => {
    const generated = (await app.inject({ method: "GET", url: "/health" })).headers["x-request-id"] as string;
    expect(generated).toMatch(/^[0-9a-f-]{36}$/);
    const mine = randomUUID();
    expect((await app.inject({ method: "GET", url: "/health", headers: { "x-request-id": mine } })).headers["x-request-id"]).toBe(mine);
    for (const hostile of ["evil@obs.test", `${mine}\n{"level":60}`, "a".repeat(5000), "req-1"]) {
      lines.length = 0;
      const response = await app.inject({ method: "GET", url: "/health", headers: { "x-request-id": hostile } });
      expect(response.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
      expect(lines.join("")).not.toContain(hostile.slice(0, 12) === mine.slice(0, 12) ? '"level":60' : hostile);
    }
  });

  it("puts request, correlation, project and task ids on the lines of a request", async () => {
    lines.length = 0;
    const id = randomUUID();
    await app.inject({ method: "GET", url: `/audit?projectId=${projectA}&taskId=${taskA}`, headers: { ...as("admin"), "x-request-id": id } });
    expect(logged().find((line) => line.msg === "request completed"))
      .toMatchObject({ requestId: id, correlationId: id, projectId: projectA, taskId: taskA });
    lines.length = 0;
    await app.inject({ method: "GET", url: "/audit?projectId=someone@obs.test", headers: as("admin") });
    expect(lines.join("")).not.toContain("someone@obs.test");
  });

  it("logs no bodies, credentials, query strings or error text", async () => {
    lines.length = 0;
    await app.inject({ method: "POST", url: "/auth/login", payload: { organizationId: orgA, email: "admin@obs.test", password: "secret-password" } });
    await app.inject({ method: "GET", url: "/nowhere?token=secret-query", headers: { cookie: "s=secret-cookie", authorization: "Bearer secret-bearer" } });
    await app.inject({ method: "POST", url: "/auth/login", headers: { "content-type": "application/json" }, payload: "secret-body{" });
    const failed = await app.inject({ method: "GET", url: "/test-boom?q=secret-query" });
    expect(failed.statusCode).toBe(500);
    await app.inject({ method: "GET", url: "/test-caught" });
    const all = lines.join("");
    for (const hidden of ["secret-", "admin@obs.test", "someone@obs.test", tokens.admin!]) expect(all).not.toContain(hidden);
    const error = logged().find((line) => line.msg === "request failed" && line.level === 50)!;
    expect(error.err).toMatchObject({ type: "Error", message: "[redacted]" });
    expect(error.err.stack).toContain("observability.test");
  });
});

describe("GET /metrics", () => {
  it("is for ADMIN sessions only", async () => {
    expect((await app.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(401);
    expect((await metrics("developer")).statusCode).toBe(403);
    expect((await metrics("admin", "?windowHours=721")).statusCode).toBe(400);
  });

  it("reports latency, errors, queue, jobs, runs and cost of the caller's organization only", async () => {
    await app.inject({ method: "GET", url: `/projects/${projectA}/handoffs/${randomUUID()}/run`, headers: as("admin") });
    const body = (await metrics("admin")).json();
    expect(body).toMatchObject({
      windowHours: 24,
      queue: { queued: 1, running: 0, oldestRunningSeconds: 0 },
      jobs: [{ jobType: "OBS", status: "FAILED", count: 1 }, { jobType: "OBS", status: "QUEUED", count: 1 }],
      runs: [{ kind: "other", status: "SUCCEEDED", count: 1, avgSeconds: 30 }],
      cost: [{ provider: "openai", model: "m", currency: "CHF", amount: 1.5, events: 1 }],
      modelCalls: [{ provider: "openai", model: "m", outcome: "TIMEOUT", count: 1, avgLatencyMs: 900 }]
    });
    expect(body.queue.oldestQueuedSeconds).toBeGreaterThan(7000);
    expect(body.api.requests).toBeGreaterThan(0);
    expect(body.api.clientErrors).toBeGreaterThan(0);
    expect(body.api.latencyMs.p95).not.toBeNull();
    const routes = body.api.routes.map((row: { route: string }) => row.route);
    expect(routes).toContain("GET /projects/:projectId/handoffs/:handoffId/run");
    expect(JSON.stringify(routes)).not.toContain(projectA);

    const other = (await metrics("other")).json();
    expect(other.cost).toEqual([expect.objectContaining({ amount: 40 })]);
    expect(other.queue.queued).toBe(1);
    // The other organization made no request before this one.
    expect(other.api).toMatchObject({ requests: 0, routes: [] });
  });
});
