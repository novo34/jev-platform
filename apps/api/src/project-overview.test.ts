import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import { hashPassword } from "@jev/auth";
import { buildApi } from "./app.js";
import { LIST_LIMIT } from "./dashboard.js";

// PLT-020. The route reads with the RESTRICTED runtime role; fixtures use the owner.
const pool = createDatabasePool();
const role = `jev_rt_overview_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>;
const password = "overview-routes-password-1";
const [orgA, orgB, espacore, nuvurent] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string];
const users = {
  admin: [randomUUID(), orgA, "ADMIN", null], espacore: [randomUUID(), orgA, "DEVELOPER", espacore],
  nuvurent: [randomUUID(), orgA, "PROJECT_MANAGER", nuvurent], auditor: [randomUUID(), orgA, "AUDITOR", espacore],
  client: [randomUUID(), orgA, "CLIENT", espacore], foreign: [randomUUID(), orgB, "ADMIN", null]
} as const;
const headers: Record<string, { authorization: string }> = {};
const get = (url: string, who: string) => app.inject({ method: "GET", url, headers: headers[who]! });
const overview = async (project: string, who = "admin", query = "") => {
  const response = await get(`/projects/${project}/overview${query}`, who);
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};

async function seed(project: string, name: string, extraTasks: number) {
  await pool.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,$3)", [project, orgA, name]);
  const repository = randomUUID(), order = randomUUID();
  await pool.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,$3,'backend')",
    [repository, project, `${name}/app-${repository}`]);
  await pool.query("INSERT INTO orders (id, project_id, objective) VALUES ($1,$2,$3)", [order, project, `order of ${name}`]);
  const create = async (title: string, orderId = order) => (await pool.query(
    "SELECT jev_create_task($1,$2,$3,$4,'R1','[]'::jsonb) AS id", [project, orderId, repository, title])).rows[0].id as string;
  for (let i = 0; i < extraTasks; i++) await create(`extra ${name} ${i}`);
  const task = await create(`task of ${name}`);
  const operation = async (action: string, result: object) => {
    const command = randomUUID();
    await pool.query(
      `INSERT INTO github_operations (organization_id, project_id, repository_id, task_id, actor_id, command_id, action,
         request_hash, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING')`,
      [orgA, project, repository, task, users.admin[0], command, action, "a".repeat(64)]);
    await pool.query("UPDATE github_operations SET status = 'SUCCESS', result = $2::jsonb WHERE command_id = $1",
      [command, JSON.stringify(result)]);
  };
  await operation("GITHUB_CREATE_PR", { number: 7 });
  await pool.query(
    `INSERT INTO task_runs (task_id, status, correlation_id, model, head_sha, metadata)
     VALUES ($1,'SUCCEEDED','c','m',$2,$3::jsonb)`,
    [task, "b".repeat(40), JSON.stringify({ verdict: "PASSED", evidence: [`raw evidence of ${name}`], error: "raw error" })]);
  await pool.query("INSERT INTO requirements (project_id, requirement_key, title, description) VALUES ($1,$2,'t','d')",
    [project, `R-${name}`]);
  return { repository, task };
}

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

  await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'O-A'), ($2,'O-B')", [orgA, orgB]);
  for (const [id, org, userRole] of Object.values(users)) {
    await pool.query(
      "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [id, org, `overview-${id}@test.local`, userRole, hashPassword(password)]);
  }
  await seed(espacore, "Espacore", 0);
  const n = await seed(nuvurent, "Nuvurent", LIST_LIMIT);
  for (const [name, [id, org, userRole, project]] of Object.entries(users)) {
    const email = `overview-${id}@test.local`;
    if (project) {
      await pool.query("INSERT INTO project_memberships (project_id, user_id, role) VALUES ($1,$2,$3)", [project, id, userRole]);
    }
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { organizationId: org, email, password } });
    headers[name] = { authorization: `Bearer ${login.json().token}` };
  }

  // Only Nuvurent is connected to GitHub; its intake order and task are JEV's own.
  const installation = 1_000_000 + randomBytes(3).readUIntBE(0, 3);
  await pool.query("INSERT INTO github_installations (installation_id, organization_id, account_id, verified_by) VALUES ($1,$2,1,$3)",
    [installation, orgA, users.admin[0]]);
  await pool.query("INSERT INTO github_repository_installations (repository_id, installation_id) VALUES ($1,$2)",
    [n.repository, installation]);
  const intake = (await pool.query(
    "INSERT INTO orders (project_id, objective, work_type) VALUES ($1,'intake','SYSTEM_INTAKE') RETURNING id", [nuvurent])).rows[0].id;
  await pool.query("SELECT jev_create_task($1,$2,$3,'intake task','R1','[]'::jsonb)", [nuvurent, intake, n.repository]);
  await pool.query(
    `INSERT INTO budget_policies (organization_id, project_id, version, monthly_limit_chf, warning_threshold_pct, created_by)
     VALUES ($1,$2,1,10,80,$3)`, [orgA, espacore, users.admin[0]]);
  await pool.query(`INSERT INTO cost_events (organization_id, project_id, provider, model, currency, amount)
     VALUES ($1,$2,'openai','m','CHF',3), ($1,$3,'openai','m','CHF',4)`, [orgA, espacore, nuvurent]);
});

afterAll(async () => {
  await app.close();
  await runtime.end();
  await pool.query(`DROP OWNED BY "${role}"`);
  await pool.query(`DROP ROLE "${role}"`);
  await pool.end();
});

describe("PLT-020 project overview", () => {
  it("returns each project on its own, without run evidence", async () => {
    const e = await overview(espacore), n = await overview(nuvurent);
    expect(e).toMatchObject({ project: { name: "Espacore" }, canCreateOrder: true, canSetBudget: true });
    expect(e.budget).toMatchObject({ state: "OK", monthSpentChf: 3 });
    expect(n.budget).toMatchObject({ state: "NO_POLICY", monthSpentChf: 4 });
    expect(e.orders).toMatchObject({ total: 1, byStatus: [{ status: "PLANNED", count: 1 }] });
    expect(e.tasks.total).toBe(1);
    expect(e.agents).toMatchObject({ total: 1, items: [{ status: "SUCCEEDED", kind: "VERIFIER", verdict: "PASSED" }] });
    expect(e.github.repositories).toMatchObject({ total: 1, items: [{ connected: false }] });
    expect(n.github.repositories).toMatchObject({ total: 1, items: [{ connected: true }] });
    const repository = e.github.repositories.items[0].fullName;
    expect(e.github.branches).toMatchObject({ total: 1, items: [{ repository, merged: false,
      pullRequest: { number: 7, url: `https://github.com/${repository}/pull/7` } }] });
    expect(e.github.branches.items[0].branch).toMatch(/^feat\/jev-/);
    expect(JSON.stringify(e)).not.toMatch(/Nuvurent|raw evidence|raw error/);
    expect(JSON.stringify(n)).not.toMatch(/Espacore|intake|raw evidence|raw error/);
  });

  it("pages lists with totals of the whole project", async () => {
    const first = await overview(nuvurent);
    expect(first.tasks.total).toBe(LIST_LIMIT + 1);
    expect(first.tasks.items).toHaveLength(LIST_LIMIT);
    const rest = await overview(nuvurent, "admin", `?tasksOffset=${LIST_LIMIT}`);
    expect(rest.tasks).toMatchObject({ total: LIST_LIMIT + 1, offset: LIST_LIMIT });
    expect(rest.tasks.items).toHaveLength(1);
    expect((await get(`/projects/${nuvurent}/overview?tasksOffset=-1`, "admin")).statusCode).toBe(400);
  });

  it("lets a member of one project see nothing of the other, in every source of the screen", async () => {
    for (const [who, own, other] of [["espacore", espacore, nuvurent], ["nuvurent", nuvurent, espacore]] as const) {
      expect((await overview(own, who)).canSetBudget).toBe(false);
      for (const url of ["/overview", "/requirement-trace?state=ALL&limit=1", "/budget", "/report"]) {
        expect((await get(`/projects/${own}${url}`, who)).statusCode, `${who} own ${url}`).toBe(200);
        expect([403, 404], `${who} other ${url}`).toContain((await get(`/projects/${other}${url}`, who)).statusCode);
      }
      expect((await get(`/audit?projectId=${other}`, who)).statusCode).toBeGreaterThanOrEqual(403);
    }
  });

  it("applies roles and isolates organizations", async () => {
    expect((await overview(espacore, "auditor")).canCreateOrder).toBe(false);
    expect((await get(`/projects/${espacore}/overview`, "client")).statusCode).toBe(403);
    expect((await get(`/projects/${espacore}/overview`, "foreign")).statusCode).toBe(404);
    expect((await get(`/projects/${randomUUID()}/overview`, "admin")).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/projects/${espacore}/overview` })).statusCode).toBe(401);
    // Activity follows audit:read: the developer is refused, the auditor of the project is not.
    expect((await get(`/audit?projectId=${espacore}`, "espacore")).statusCode).toBe(403);
    expect((await get(`/audit?projectId=${espacore}`, "auditor")).statusCode).toBe(200);
  });

  it("keeps the other sections when one cannot be read", async () => {
    await pool.query(`REVOKE SELECT ON task_runs FROM "${role}"`);
    try {
      const data = await overview(espacore);
      expect(data.agents).toBeNull();
      expect(data.tasks.total).toBe(1);
      expect(data.github.branches.total).toBe(1);
    } finally {
      await pool.query(`GRANT SELECT ON task_runs TO "${role}"`);
    }
  });
});
