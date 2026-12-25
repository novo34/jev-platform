import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import { hashPassword } from "@jev/auth";
import { buildApi } from "./app.js";
import { CSV_LIMIT, csvCell, GROUP_LIMIT } from "./costs.js";

// PLT-023. The routes read with the RESTRICTED runtime role (a disposable copy
// of jev_runtime from the real script); fixtures use the owner.
const pool = createDatabasePool();
const role = `jev_rt_cost_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>;
const password = "cost-routes-password-1";
const [orgA, orgB, alpha, beta, foreign, bulk] =
  Array.from({ length: 6 }, () => randomUUID()) as [string, string, string, string, string, string];
const users = {
  admin: [randomUUID(), orgA, "ADMIN"], dev: [randomUUID(), orgA, "DEVELOPER"],
  client: [randomUUID(), orgA, "CLIENT"], other: [randomUUID(), orgB, "ADMIN"]
} as const;
const headers: Record<string, { authorization: string }> = {};
const get = (url: string, who = "admin") => app.inject({ method: "GET", url, headers: headers[who]! });
const costs = async (query: string, who = "admin") => {
  const response = await get(`/costs?from=2026-03-01&to=2026-04-30&${query}`, who);
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
let alphaTask: string, alphaOrder: string, betaTask: string;

async function seedProject(id: string, org: string, name: string) {
  await pool.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,$3)", [id, org, name]);
  const repository = randomUUID();
  await pool.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,$3,'backend')",
    [repository, id, `o/${repository}`]);
  const order = (await pool.query("INSERT INTO orders (project_id, objective) VALUES ($1,$2) RETURNING id",
    [id, `orden de ${name}`])).rows[0].id as string;
  const task = (await pool.query("SELECT jev_create_task($1,$2,$3,$4,'R1','[]'::jsonb) AS id",
    [id, order, repository, `tarea de ${name}`])).rows[0].id as string;
  return { order, task };
}

const cost = (org: string, project: string | null, amount: string, at: string,
  extra: { task?: string; model?: string; currency?: string; provider?: string } = {}) => pool.query(
  `INSERT INTO cost_events (organization_id, project_id, task_id, provider, model, currency, amount, created_at)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [org, project, extra.task ?? null, extra.provider ?? "openai", extra.model ?? "m1", extra.currency ?? "CHF", amount, at]);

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

  await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'C-A'), ($2,'C-B')", [orgA, orgB]);
  ({ task: alphaTask, order: alphaOrder } = await seedProject(alpha, orgA, "Alpha"));
  ({ task: betaTask } = await seedProject(beta, orgA, "=HYPERLINK(\"x\")"));
  await seedProject(foreign, orgB, "Foreign");
  await seedProject(bulk, orgA, "Bulk");
  for (const [name, [id, org, userRole]] of Object.entries(users)) {
    const email = `cost-${name}-${id}@test.local`;
    await pool.query(
      "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [id, org, email, userRole, hashPassword(password)]);
    if (name === "dev" || name === "client") {
      await pool.query("INSERT INTO project_memberships (project_id, user_id, role) VALUES ($1,$2,$3)", [alpha, id, userRole]);
    }
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { organizationId: org, email, password } });
    headers[name] = { authorization: `Bearer ${login.json().token}` };
  }

  // 0.1 + 0.2 must stay exact. The first and last instant of the range count, their neighbours do not.
  await cost(orgA, alpha, "0.1", "2026-03-01T00:00:00Z", { task: alphaTask });
  await cost(orgA, alpha, "0.2", "2026-04-30T23:59:59.999Z", { task: alphaTask, model: "m2" });
  await cost(orgA, alpha, "50", "2026-02-28T23:59:59.999Z");
  await cost(orgA, alpha, "60", "2026-05-01T00:00:00Z");
  await cost(orgA, alpha, "7", "2026-03-15T12:00:00Z", { currency: "USD", provider: "qwen" });
  await cost(orgA, beta, "2", "2026-03-31T23:30:00Z", { task: betaTask, model: "@SUM(A1),\"q\"\nz" });
  await cost(orgA, null, "0.25", "2026-04-02T00:00:00Z");
  // An event of Alpha that points at a task of another project shows nothing of it.
  await cost(orgA, alpha, "1", "2026-04-03T00:00:00Z", { task: betaTask });
  await cost(orgB, foreign, "999", "2026-03-10T00:00:00Z");
});

afterAll(async () => {
  await app.close();
  await runtime.end();
  await pool.query(`DROP OWNED BY "${role}"`);
  await pool.query(`DROP ROLE "${role}"`);
  await pool.end();
});

const chf = (body: { totals: Array<{ currency: string; amount: string }> }, currency = "CHF") =>
  body.totals.find((t) => t.currency === currency)?.amount;
const amounts = (body: { items: Array<{ label: string; currency: string; amount: string }> }) =>
  body.items.map((i) => [i.label, i.currency, i.amount]);

describe("PLT-023 costs", () => {
  it("groups by every dimension with the same per-currency totals", async () => {
    for (const groupBy of ["project", "order", "task", "provider", "model", "day", "month"]) {
      const body = await costs(`groupBy=${groupBy}`);
      expect(body.totals, groupBy).toEqual([
        { currency: "CHF", amount: "3.550000", events: 5 }, { currency: "USD", amount: "7.000000", events: 1 }
      ]);
      expect(body.total).toBe(body.items.length);
    }
    expect(amounts(await costs("groupBy=project"))).toEqual([
      ["=HYPERLINK(\"x\")", "CHF", "2.000000"], ["Alpha", "CHF", "1.300000"], ["Sin proyecto", "CHF", "0.250000"],
      ["Alpha", "USD", "7.000000"]
    ]);
    const byTask = amounts(await costs(`groupBy=task&projectId=${alpha}`));
    expect(byTask).toEqual([["Sin tarea", "CHF", "1.000000"], ["tarea de Alpha · Alpha", "CHF", "0.300000"],
      ["Sin tarea", "USD", "7.000000"]]);
    // The order comes from the task when the event does not name one.
    expect((await costs(`groupBy=order&projectId=${alpha}`)).items
      .find((i: { key: string }) => i.key === alphaOrder)).toMatchObject({ amount: "0.300000" });
    expect((await costs("groupBy=month")).items.map((i: { key: string }) => i.key))
      .toEqual(["2026-03", "2026-03", "2026-04"]);
    expect((await costs("groupBy=day")).items.map((i: { key: string }) => i.key))
      .toEqual(["2026-03-01", "2026-03-15", "2026-03-31", "2026-04-02", "2026-04-03", "2026-04-30"]);
  });

  it("validates the range and defaults to the current month", async () => {
    for (const query of ["from=2026-04-02&to=2026-04-01", "from=2026-02-30&to=2026-03-01",
      "from=2025-01-01&to=2026-01-02", "from=2026-03-01&to=x", "groupBy=users", "projectId=nope"]) {
      expect((await get(`/costs?${query}`)).statusCode, query).toBe(400);
    }
    expect((await get("/costs?from=2025-01-01&to=2026-01-01")).statusCode).toBe(200);
    const body = (await get("/costs")).json();
    expect(body.to).toBe(new Date().toISOString().slice(0, 10));
    expect(body.from).toBe(`${body.to.slice(0, 7)}-01`);
  });

  it("isolates projects and organizations in every route", async () => {
    const dev = await costs("", "dev");
    expect(chf(dev)).toBe("1.300000");
    expect(dev.projects).toEqual([{ id: alpha, name: "Alpha" }]);
    expect(JSON.stringify(dev) + (await get("/costs.csv?from=2026-03-01&to=2026-04-30", "dev")).body)
      .not.toContain("HYPERLINK");
    const other = await costs("", "other");
    expect(amounts(other)).toEqual([["Foreign", "CHF", "999.000000"]]);
    for (const [who, project] of [["dev", beta], ["other", alpha], ["admin", foreign]] as const) {
      for (const url of [`/costs?projectId=${project}`, `/costs.csv?projectId=${project}`, `/projects/${project}/report`]) {
        expect((await get(url, who)).statusCode, `${who} ${url}`).toBe(404);
      }
    }
    for (const url of ["/costs", "/costs.csv", `/projects/${alpha}/report`]) {
      expect((await get(url, "client")).statusCode).toBe(403);
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    }
  });

  it("adds the budget of the project and builds its report", async () => {
    const withBudget = await costs(`projectId=${alpha}`);
    expect(withBudget.budget).toMatchObject({ currency: "CHF", timeZone: "Europe/Zurich" });
    expect((await costs("")).budget).toBeNull();
    const response = await get(`/projects/${alpha}/report?from=2026-03-01&to=2026-04-30`);
    expect(response.statusCode, response.body).toBe(200);
    const report = response.json();
    expect(report).toMatchObject({
      project: { id: alpha, name: "Alpha" }, orders: [{ status: "PLANNED", count: 1 }],
      tasks: [{ status: "PLANNED", count: 1 }], verifications: { runs: [], signedTasks: 0 }, deployments: []
    });
    expect(report.costs.totals).toEqual(withBudget.totals);
  });

  it("downloads the events as CSV with formulas neutralized", async () => {
    expect([..."=+-@\t\r"].map((c) => csvCell(`${c}x`))).toEqual([..."=+-@\t\r"].map((c) => `"'${c}x"`));
    expect(csvCell("a\"b,c\nd")).toBe("\"a\"\"b,c\nd\"");
    const response = await get("/costs.csv?from=2026-03-01&to=2026-04-30");
    expect(response.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(response.headers["content-disposition"]).toContain("costes-2026-03-01-2026-04-30.csv");
    expect(response.body).toContain("\"'=HYPERLINK(\"\"x\"\")\"");
    expect(response.body).toContain("\"'@SUM(A1),\"\"q\"\"\nz\",\"CHF\",\"2.000000\"");
    expect(response.body.split("\r\n")).toHaveLength(8); // header, six events, trailing
    expect(response.body).not.toContain("999");
  });

  it("caps the groups with complete totals and refuses a truncated CSV", async () => {
    await pool.query(
      `INSERT INTO cost_events (organization_id, project_id, provider, model, currency, amount, created_at)
       SELECT $1, $2, 'openai', 'bulk-' || n, 'CHF', 0.000001, '2027-01-01T00:00:00Z'
         FROM generate_series(1, $3::int) n`, [orgA, bulk, CSV_LIMIT + 1]);
    const query = `from=2027-01-01&to=2027-01-01&projectId=${bulk}`;
    const body = (await get(`/costs?groupBy=model&${query}`)).json();
    expect(body.items).toHaveLength(GROUP_LIMIT);
    expect(body.total).toBe(CSV_LIMIT + 1);
    expect(chf(body)).toBe("0.020001");
    expect((await get(`/costs.csv?${query}`)).statusCode).toBe(422);
  });
});
