import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabasePool, createDeployment, createEnvironment, DEFAULT_MIGRATIONS_DIR, migrate
} from "@jev/db";
import { hashPassword } from "@jev/auth";
import { buildApi } from "./app.js";
import { LIST_LIMIT } from "./dashboard.js";

// PLT-019. The routes read with the RESTRICTED runtime role (a disposable copy
// of jev_runtime from the real script); fixtures use the owner.
const pool = createDatabasePool();
const role = `jev_rt_dash_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>;
const password = "dashboard-routes-password-1";
const [orgA, orgB, alpha, beta, gamma, foreign] =
  Array.from({ length: 6 }, () => randomUUID()) as [string, string, string, string, string, string];
const users = {
  admin: [randomUUID(), orgA, "ADMIN"], dev: [randomUUID(), orgA, "DEVELOPER"],
  nobody: [randomUUID(), orgA, "AUDITOR"], client: [randomUUID(), orgA, "CLIENT"],
  other: [randomUUID(), orgB, "ADMIN"]
} as const;
const headers: Record<string, { authorization: string }> = {};
const get = (url: string, who: string) => app.inject({ method: "GET", url, headers: headers[who]! });

async function seedProject(id: string, org: string, name: string) {
  await pool.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,$3)", [id, org, name]);
  const repository = randomUUID(), order = randomUUID();
  await pool.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,$3,'backend')",
    [repository, id, `o/${repository}`]);
  await pool.query("INSERT INTO orders (id, project_id, objective) VALUES ($1,$2,$3)", [order, id, `order of ${name}`]);
  return { repository, order };
}

async function task(project: string, order: string, repository: string, ...path: string[]): Promise<string> {
  const id = (await pool.query("SELECT jev_create_task($1,$2,$3,'t','R1','[]'::jsonb) AS id",
    [project, order, repository])).rows[0].id as string;
  for (const status of path) {
    await pool.query("SELECT jev_transition_task($1,$2,'SYSTEM',NULL,'test','{}'::jsonb)", [id, status]);
  }
  return id;
}

const budget = (project: string, monthly: number | null, daily: number | null) => pool.query(
  `INSERT INTO budget_policies (organization_id, project_id, version, monthly_limit_chf, daily_limit_chf, warning_threshold_pct, created_by)
   VALUES ($1,$2,1,$3,$4,80,$5)`, [orgA, project, monthly, daily, users.admin[0]]);
const cost = (org: string, project: string | null, amount: number, currency = "CHF", at = "now()") => pool.query(
  `INSERT INTO cost_events (organization_id, project_id, provider, model, currency, amount, created_at)
   VALUES ($1,$2,'openai','m',$3,$4,${at})`, [org, project, currency, amount]);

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

  await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'D-A'), ($2,'D-B')", [orgA, orgB]);
  const a = await seedProject(alpha, orgA, "Alpha");
  const b = await seedProject(beta, orgA, "Beta");
  await seedProject(gamma, orgA, "Gamma");
  const f = await seedProject(foreign, orgB, "Foreign");
  for (const [name, [id, org, userRole]] of Object.entries(users)) {
    const email = `dash-${name}-${id}@test.local`;
    await pool.query(
      "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [id, org, email, userRole, hashPassword(password)]);
    if (name === "dev" || name === "client") {
      await pool.query("INSERT INTO project_memberships (project_id, user_id, role) VALUES ($1,$2,$3)", [alpha, id, userRole]);
    }
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { organizationId: org, email, password } });
    headers[name] = { authorization: `Bearer ${login.json().token}` };
  }

  // Alpha: 2 running, 1 blocked, 1 failed. Beta: more blocked tasks than one list holds.
  await task(alpha, a.order, a.repository, "READY", "RUNNING");
  await task(alpha, a.order, a.repository, "READY", "RUNNING", "VERIFYING");
  await task(alpha, a.order, a.repository, "READY", "BLOCKED");
  await task(alpha, a.order, a.repository, "READY", "RUNNING", "FAILED");
  for (let i = 0; i <= LIST_LIMIT; i++) await task(beta, b.order, b.repository, "READY", "BLOCKED");
  await task(foreign, f.order, f.repository, "READY", "RUNNING");
  // The intake order and its task are not work somebody asked for.
  const intake = (await pool.query(
    "INSERT INTO orders (project_id, objective, work_type) VALUES ($1,'intake','SYSTEM_INTAKE') RETURNING id", [alpha])).rows[0].id;
  await task(alpha, intake, a.repository, "READY", "RUNNING");

  // Two deployments of the same environment: only the latest one is shown.
  const environment = await createEnvironment(pool, {
    projectId: alpha, repositoryId: a.repository, kind: "staging", name: "staging", url: "https://staging.test", metadata: {}
  });
  const pending = await task(alpha, a.order, a.repository, "READY", "RUNNING", "VERIFYING", "VERIFIED", "STAGING");
  const deploy = (status: "READY" | "FAILED", revision: string, url: string) => createDeployment(pool, {
    projectId: alpha, repositoryId: a.repository, environmentId: environment, taskId: pending,
    revision, status, url, provider: "dokploy", metadata: {}
  });
  await deploy("FAILED", "a".repeat(40), "https://staging.test");
  const ready = await deploy("READY", "b".repeat(40), "https://staging.test");
  await pool.query("SELECT jev_transition_task($1,'AWAITING_HUMAN','SYSTEM',NULL,'test',$2::jsonb)",
    [pending, JSON.stringify({ stagingDeploymentId: ready, revision: "b".repeat(40), url: "https://staging.test" })]);

  await budget(alpha, 10, null);
  await budget(beta, null, 1);
  await cost(orgA, alpha, 8.5);
  await cost(orgA, alpha, 100, "CHF", "now() - interval '40 days'");
  await cost(orgA, beta, 2);
  await cost(orgA, null, 0.25);
  await cost(orgB, foreign, 999);
});

afterAll(async () => {
  await app.close();
  await runtime.end();
  await pool.query(`DROP OWNED BY "${role}"`);
  await pool.query(`DROP ROLE "${role}"`);
  await pool.end();
});

describe("PLT-019 dashboard read model", () => {
  it("counts, groups and budget states of the organization for ADMIN", async () => {
    const response = await get("/dashboard", "admin");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const data = response.json();
    expect(data.canSetBudget).toBe(true);
    expect(data.projects).toMatchObject({ total: 3, active: 3, withoutBudget: 1 });
    expect(data.projects.items.map((p: { name: string }) => p.name)).toEqual(["Alpha", "Beta", "Gamma"]);
    const [a, b, g] = data.projects.items;
    expect(a).toMatchObject({ openOrders: 1, runningTasks: 2, problemTasks: 2, pendingApprovals: 1 });
    expect(a.budget).toMatchObject({ state: "WARNING", monthSpentChf: 8.5, daySpentChf: 8.5 });
    expect(a.budget.policy).toMatchObject({ monthlyLimitChf: 10, dailyLimitChf: null });
    expect(b.budget.state).toBe("EXCEEDED");
    expect(g.budget).toMatchObject({ state: "NO_POLICY", policy: null, monthSpentChf: 0 });
    expect(data.costs).toEqual({ spentChf: 10.75, reservedChf: 0, foreignCurrencyEvents: 0 });

    expect(data.running.total).toBe(2);
    expect(data.approvals.total).toBe(1);
    expect(data.problems).toMatchObject({ total: LIST_LIMIT + 3, blocked: LIST_LIMIT + 2, failed: 1, changesRequested: 0 });
    expect(data.problems.items).toHaveLength(LIST_LIMIT);
    expect(data.problems.items[0]).not.toHaveProperty("total");
    expect(data.orders).toMatchObject({ total: 3, blocked: 0 });
    expect(data.staging).toMatchObject({ total: 1, ready: 1, failed: 0 });
    expect(data.staging.items[0]).toMatchObject({ status: "READY", revision: "b".repeat(40), url: "https://staging.test" });
    expect(data.attention.critical).toBeGreaterThan(0);
  });

  it("shows members only their projects and isolates organizations", async () => {
    const dev = (await get("/dashboard", "dev")).json();
    expect(dev.canSetBudget).toBe(false);
    expect(dev.projects.items.map((p: { name: string }) => p.name)).toEqual(["Alpha"]);
    expect(dev.problems.total).toBe(2);
    // The organization cost without project is not theirs.
    expect(dev.costs.spentChf).toBe(8.5);
    expect(JSON.stringify(dev)).not.toContain(beta);

    const nobody = (await get("/dashboard", "nobody")).json();
    expect(nobody.projects).toEqual({ total: 0, active: 0, withoutBudget: 0, items: [] });
    expect(nobody.costs.spentChf).toBe(0);
    expect(nobody.staging.items).toEqual([]);

    const other = (await get("/dashboard", "other")).json();
    expect(other.projects.items.map((p: { name: string }) => p.name)).toEqual(["Foreign"]);
    expect(other.running.total).toBe(1);
    expect(other.costs.spentChf).toBe(999);
    expect(JSON.stringify(other)).not.toContain(alpha);

    expect((await get("/dashboard", "client")).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/dashboard" })).statusCode).toBe(401);
  });

  it("agrees with the budget route and blocks on another currency", async () => {
    const route = (await get(`/projects/${alpha}/budget`, "admin")).json();
    const month = route.periods.find((p: { period: string }) => p.period === "MONTH");
    const alphaRow = async () => (await get("/dashboard", "admin")).json().projects.items[0].budget;
    expect(await alphaRow()).toMatchObject({ monthSpentChf: month.spentChf, monthReservedChf: month.reservedChf });
    await pool.query(
      `INSERT INTO budget_reservations (organization_id, project_id, task_id, request_id, provider, model, amount_chf)
       SELECT $1, $2, id, 'r', 'openai', 'm', 2 FROM tasks WHERE project_id = $2 LIMIT 1`, [orgA, alpha]);
    expect(await alphaRow()).toMatchObject({ state: "EXCEEDED", monthReservedChf: 2 });
    await cost(orgA, alpha, 1, "USD");
    expect((await alphaRow()).state).toBe("BLOCKED_CURRENCY");
  });

  it("orders the attention center by severity on request, as a single page", async () => {
    const page = (await get("/notifications?unread=true&sort=severity&limit=100", "admin")).json();
    const ranks = page.notifications.map((n: { severity: string }) => ["CRITICAL", "WARNING", "INFO"].indexOf(n.severity));
    expect(ranks).toEqual([...ranks].sort());
    expect(new Set(ranks).size).toBe(3);
    expect((await get("/notifications?sort=severity&limit=1", "admin")).json().nextCursor).toBeNull();
    expect((await get(`/notifications?sort=severity&before=${randomUUID()}`, "admin")).statusCode).toBe(400);
  });
});
