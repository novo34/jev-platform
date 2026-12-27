import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@jev/auth";
import { createDatabasePool, migrate } from "@jev/db";
import { BudgetStore } from "@jev/model-gateway";
import { IntentAcceptanceService, WorkOrderService } from "@jev/work-orders";
import { buildApi } from "./app.js";
import { runtimePool } from "./runtime-role.fixture.js";

// Pending orders, the order screen and "start". No provider is reachable from them.
const pool = createDatabasePool();
const password = "order-start-routes-password-1";
const orgA = randomUUID(), orgB = randomUUID(), project = randomUUID(), repository = randomUUID();
const installation = Number.parseInt(randomBytes(5).toString("hex"), 16) + 1;
// The routes run as jev_runtime; the owner only sets up and reads.
let app: ReturnType<typeof buildApi>, off: ReturnType<typeof buildApi>;
let runtime: Awaited<ReturnType<typeof runtimePool>>;
const headers: Record<string, { authorization: string }> = {};
const ids: Record<string, string> = {};
const intents = new IntentAcceptanceService(pool);

async function order(objective: string, brief: object = {}) {
  const orders = new WorkOrderService(pool, undefined, { intentService: intents });
  const created = await orders.createOrder({
    projectId: project, objective, requirements: [{ key: `REQ-${randomUUID()}`, title: "t", description: "d" }],
    intent: { goal: "g", requested_change: "c", in_scope: [], out_of_scope: ["x"], observed_context: [], assumptions: [],
      open_questions: [], ambiguity_score: 0.1, change_radius: "LOCAL", risk_signals: [], documentation_depth: "L0",
      clarification_required: false, evidence_needed: [], ...brief }
  });
  const stored = await intents.getLatestIntentBriefForOrder(orgA, created.id);
  if (stored!.document.clarification_required) return created.id;
  await intents.saveAcceptanceContract(orgA, { document: { intent_id: stored!.id,
    acceptance_criteria: [{ criterion: "works", verification: "check" }], constraints: [], assumptions: [], non_goals: [],
    affected_requirements: [], compatibility_requirements: [], required_evidence: [], unresolved_decisions: [],
    specification_depth: "L0" } });
  return created.id;
}

beforeAll(async () => {
  await migrate(pool);
  runtime = await runtimePool(pool);
  app = buildApi({ pool: runtime.pool, developerRunner: true });
  off = buildApi({ pool: runtime.pool });
  await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'OS A'), ($2,'OS B')", [orgA, orgB]);
  const hash = hashPassword(password);
  const users = [["admin", orgA, "ADMIN"], ["dev", orgA, "DEVELOPER"], ["outside", orgA, "DEVELOPER"],
    ["auditor", orgA, "AUDITOR"], ["client", orgA, "CLIENT"], ["other", orgB, "ADMIN"]] as const;
  for (const [name, org, role] of users) {
    ids[name] = randomUUID();
    await pool.query("INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [ids[name], org, `os-${name}-${orgA}@test.local`, role, hash]);
  }
  await pool.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'P')", [project, orgA]);
  await pool.query(
    `INSERT INTO repositories (id, project_id, full_name, role, primary_repository, default_branch, staging_branch)
     VALUES ($1,$2,$3,'backend',TRUE,'main','staging')`, [repository, project, `novo34/os-${randomUUID()}`]);
  for (const [name, role] of [["dev", "DEVELOPER"], ["auditor", "AUDITOR"], ["client", "CLIENT"]] as const) {
    await pool.query("INSERT INTO project_memberships (project_id, user_id, role) VALUES ($1,$2,$3)", [project, ids[name], role]);
  }
  for (const [name, org] of users) {
    const response = await app.inject({ method: "POST", url: "/auth/login",
      payload: { organizationId: org, email: `os-${name}-${orgA}@test.local`, password } });
    headers[name] = { authorization: `Bearer ${response.json().token}` };
  }
});
afterAll(async () => {
  await app.close();
  await off.close();
  await runtime.drop();
  await pool.end();
});

const base = `/projects/${project}`;
const get = (url: string, who = "dev") => app.inject({ method: "GET", url: base + url, headers: headers[who] });
const input = (extra: object = {}) => ({ title: "T", risk: "R1", resources: ["src/a"], objective: "do it",
  intentVersion: 1, contractVersion: 1, ...extra });
const start = (orderId: string, extra: object = {}, who = "dev", server = app) => server.inject({
  method: "POST", url: `${base}/orders/${orderId}/start`, payload: input(extra), headers: headers[who] });
const counts = async (orderId: string) => (await pool.query(
  `SELECT (SELECT count(*)::int FROM tasks WHERE order_id=$1) AS tasks,
     (SELECT count(*)::int FROM execution_blueprints b JOIN tasks t ON t.id=b.task_id WHERE t.order_id=$1) AS plans,
     (SELECT count(*)::int FROM task_runs r JOIN tasks t ON t.id=r.task_id WHERE t.order_id=$1) AS runs`, [orderId])).rows[0];
const nothing = { tasks: 0, plans: 0, runs: 0 };

describe("order start routes", () => {
  it("is only for people with write permission on that project of that organization", async () => {
    const id = await order("permissions");
    for (const who of ["auditor", "client", "outside", "other"]) {
      for (const response of [await get("/pending-orders", who), await get(`/orders/${id}`, who), await start(id, {}, who)]) {
        expect([who, response.statusCode]).toEqual([who, 403]);
      }
    }
    expect((await app.inject({ method: "GET", url: `${base}/pending-orders` })).statusCode).toBe(401);
    expect((await get(`/orders/${randomUUID()}`)).statusCode).toBe(404);
    expect(await counts(id)).toEqual(nothing);
  });

  it("shows what JEV understood and refuses before creating anything", async () => {
    const id = await order("refusals");
    const detail = (await get(`/orders/${id}`)).json();
    expect(detail).toMatchObject({ developerRunner: true, task: null, intent: { version: 1, outOfScope: ["x"], needsClarification: false },
      contract: { criteria: [{ criterion: "works" }] } });
    const refused = async (expected: string, extra: object = {}, server = app, orderId = id) => {
      const response = await start(orderId, extra, "dev", server);
      expect(response.json().error).toBe(expected);
      expect(await counts(orderId)).toEqual(nothing);
    };
    await refused("DEVELOPER_RUNNER_DISABLED", {}, off);
    await refused("BUDGET_POLICY_REQUIRED");
    await new BudgetStore(pool).setPolicy(orgA, project, ids.admin!,
      { monthlyLimitChf: 100, dailyLimitChf: null, taskLimitChf: null, warningThresholdPct: 80 });
    await refused("GITHUB_NOT_CONNECTED");
    await pool.query("INSERT INTO github_installations (installation_id, organization_id, account_id, verified_by) VALUES ($1,$2,1,$3)",
      [installation, orgA, ids.admin]);
    await pool.query("INSERT INTO github_repository_installations (repository_id, installation_id) VALUES ($1,$2)", [repository, installation]);
    // Asked for in someone's name: without a GitHub identity the branch would be refused later.
    await refused("GITHUB_IDENTITY_REQUIRED");
    await pool.query(`INSERT INTO github_user_identities(organization_id,user_id,github_user_id,github_login) VALUES($1,$2,$3,'dev')`,
      [orgA, ids.dev, Number.parseInt(ids.dev!.slice(0, 8), 16)]);
    for (const status of ["PAUSED", "SETUP"]) {
      await pool.query("UPDATE projects SET status=$2 WHERE id=$1", [project, status]);
      await refused("PROJECT_NOT_ACTIVE");
    }
    await pool.query("UPDATE projects SET status='ACTIVE' WHERE id=$1", [project]);
    const own = randomUUID();
    await pool.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,'novo34/JEV-platform','other')", [own, project]);
    await pool.query("INSERT INTO github_repository_installations (repository_id, installation_id) VALUES ($1,$2)", [own, installation]);
    await refused("SELF_DEVELOPMENT_DISABLED", { repositoryId: own });
    for (const whole of [".", "/", "src/*", "../x"]) await refused("INVALID_RESOURCE", { resources: [whole] });
    await refused("INTENT_CHANGED", { intentVersion: 2 });
    expect((await start(id, { resources: [] })).statusCode).toBe(400);
    expect((await start(id, { risk: "R3" })).statusCode).toBe(400);
    const risky = await order("risky", { risk_signals: ["database_schema_change"] });
    await refused("RISK_NOT_ALLOWED", {}, app, risky);
    const unclear = await order("unclear", { clarification_required: true, open_questions: ["which?"], ambiguity_score: 0.9 });
    await refused("INTENT_NEEDS_CLARIFICATION", {}, app, unclear);
  });

  it("starts once on a double click, records who confirmed, and resumes a half-done start without duplicating", async () => {
    const first = await order("first");
    expect((await get("/pending-orders")).json().items.map((item: { id: string }) => item.id)).toContain(first);
    const [a, b] = await Promise.all([start(first), start(first)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    const taskId = (a.statusCode === 201 ? a : b).json().taskId;
    const again = await start(first);
    expect([again.statusCode, again.json().taskId]).toEqual([200, taskId]);
    expect(await counts(first)).toEqual({ tasks: 1, plans: 1, runs: 1 });
    expect((await get("/pending-orders")).json().items.map((item: { id: string }) => item.id)).not.toContain(first);
    const audit = (await pool.query(
      "SELECT actor_id, evidence FROM audit_events WHERE action='ORDER_START_CONFIRMED' AND target_id=$1", [first])).rows;
    expect(audit).toMatchObject([{ actor_id: ids.dev, evidence: { taskId, intentVersion: 1, contractVersion: 1 } }]);

    // The same folder is taken: the second order stops after its task and plan, with no run.
    const second = await order("second");
    expect((await start(second)).json().error).toBe("RESOURCE_LOCKED");
    expect(await counts(second)).toEqual({ tasks: 1, plans: 1, runs: 0 });
    expect((await get(`/orders/${second}`)).json().task).toMatchObject({ hasRun: false, resources: ["src/a"], objective: "do it" });
    // Freed (here the first run ends and its task is closed by the owner), the same request continues.
    await pool.query("UPDATE task_runs SET status='CANCELLED', finished_at=NOW() WHERE task_id=$1", [taskId]);
    const discarded = await app.inject({ method: "POST", url: "/control/commands", headers: headers.admin,
      payload: { action: "DISCARD_TASK", projectId: project, targetId: taskId, payload: { comment: "free it" } } });
    expect(discarded.statusCode).toBe(200);
    const resumed = await start(second, { resources: ["ignored"] });
    expect(resumed.statusCode).toBe(201);
    expect(await counts(second)).toEqual({ tasks: 1, plans: 1, runs: 1 });

    // A start that stopped halfway with the wrong folders is given up, and the order begins again.
    const third = await order("third");
    expect((await start(third)).json().error).toBe("RESOURCE_LOCKED");
    const half = (await get(`/orders/${third}`)).json().task.id;
    expect((await app.inject({ method: "POST", url: "/control/commands", headers: headers.admin,
      payload: { action: "DISCARD_TASK", projectId: project, targetId: half, payload: { comment: "wrong folder" } } })).statusCode).toBe(200);
    expect((await start(third, { resources: ["src/other"] })).statusCode).toBe(201);
  });

  it("retries a first attempt that published nothing, once per confirmation, and never after a commit", async () => {
    const id = await order("retry");
    const started = await start(id, { resources: ["src/retry"] });
    expect(started.statusCode).toBe(201);
    const taskId = started.json().taskId;
    const fail = (status: string) => pool.query(
      `UPDATE task_runs SET status=$2, finished_at=NOW(), metadata = metadata || '{"error":"CHECKS_FAILED"}'
        WHERE task_id=$1 AND finished_at IS NULL`, [taskId, status]);
    const pending = async () => (await get("/pending-orders")).json().items.map((item: { id: string }) => item.id);
    const failure = async () => (await get(`/orders/${id}`)).json().task.failure;
    expect(await pending()).not.toContain(id);
    await fail("FAILED");
    expect(await pending()).toContain(id);
    expect(await failure()).toBe("CHECKS_FAILED");

    const [a, b] = await Promise.all([start(id), start(id)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    expect((await start(id)).statusCode).toBe(200);
    expect(await counts(id)).toEqual({ tasks: 1, plans: 1, runs: 2 });
    expect((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action='ORDER_START_CONFIRMED' AND target_id=$1",
      [id])).rows[0].n).toBe(2);
    await fail("CANCELLED");

    const command = randomUUID();
    const operation = (status: string) => pool.query("UPDATE github_operations SET status=$2, result=$3::jsonb WHERE command_id=$1",
      [command, status, status === "SUCCESS" ? "{}" : null]);
    await pool.query(
      `INSERT INTO github_operations (organization_id, project_id, repository_id, task_id, actor_id, command_id, action, request_hash, status)
       VALUES ($1,$2,$3,$4,$5,$6,'GITHUB_COMMIT_FILES',$7,'PENDING')`,
      [orgA, project, repository, taskId, ids.dev, command, "0".repeat(64)]);
    for (const status of ["PENDING", "UNKNOWN", "SUCCESS"]) {
      if (status !== "PENDING") await operation(status);
      expect([status, await failure(), (await pending()).includes(id)]).toEqual([status, null, false]);
      expect([status, (await start(id)).statusCode]).toEqual([status, 200]);
      expect((await get(`/orders/${id}`)).json().task.stopped).toBe(true);
    }
    expect(await counts(id)).toEqual({ tasks: 1, plans: 1, runs: 2 });
  });
});
