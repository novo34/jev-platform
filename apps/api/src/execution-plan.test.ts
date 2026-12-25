import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@jev/auth";
import { createDatabasePool, migrate } from "@jev/db";
import { BudgetStore, ModelGateway, plainUsage, PricingCatalog, ProviderCredentialStore, ProviderRegistry } from "@jev/model-gateway";
import { IntentAcceptanceService, WorkOrderService } from "@jev/work-orders";
import { buildApi } from "./app.js";

// PLT-041 PR 3 routes. No provider is configured or reachable from them.
const pool = createDatabasePool();
const password = "execution-plan-routes-password-1";
const orgA = randomUUID();
const orgB = randomUUID();
const projectA = randomUUID();
const projectA2 = randomUUID();
let taskId: string;
const app = buildApi({ pool });
const headers: Record<string, { authorization: string }> = {};

beforeAll(async () => {
  await migrate(pool);
  await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'EP A'), ($2,'EP B')", [orgA, orgB]);
  const hash = hashPassword(password);
  const users = [["admin", orgA, "ADMIN"], ["auditor", orgA, "AUDITOR"], ["other", orgB, "ADMIN"]] as const;
  for (const [name, org, role] of users) {
    await pool.query(
      "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [randomUUID(), org, `ep-${name}@test.local`, role, hash]);
  }
  for (const project of [projectA, projectA2]) {
    await pool.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'P')", [project, orgA]);
  }
  await pool.query(
    `INSERT INTO repositories (id, project_id, full_name, role, primary_repository, default_branch, staging_branch)
     VALUES ($1,$2,$3,'backend',TRUE,'main','staging')`, [randomUUID(), projectA, `novo34/ep-${randomUUID()}`]);
  const intents = new IntentAcceptanceService(pool);
  const orders = new WorkOrderService(pool, undefined, { intentService: intents });
  const order = await orders.createOrder({
    projectId: projectA, objective: `o ${randomUUID()}`,
    intent: {
      goal: "g", requested_change: "c", in_scope: [], out_of_scope: [], observed_context: [], assumptions: [],
      open_questions: [], ambiguity_score: 0.1, change_radius: "LOCAL", risk_signals: [], documentation_depth: "L0",
      clarification_required: false, evidence_needed: []
    }
  });
  taskId = (await orders.createTask({ projectId: projectA, orderId: order.id, title: "T" })).id;
  const brief = await intents.getLatestIntentBriefForOrder(orgA, order.id);
  await intents.saveAcceptanceContract(orgA, {
    document: {
      intent_id: brief!.id, acceptance_criteria: [{ criterion: "works", verification: "check" }], constraints: [],
      assumptions: [], non_goals: [], affected_requirements: [], compatibility_requirements: [],
      required_evidence: [], unresolved_decisions: [], specification_depth: "L0"
    }
  });
  for (const [name, org] of users) {
    const response = await app.inject({
      method: "POST", url: "/auth/login", payload: { organizationId: org, email: `ep-${name}@test.local`, password }
    });
    headers[name] = { authorization: `Bearer ${response.json().token}` };
  }
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const plan = {
  objective: "o", source_requirements: [], constraints: [], assumptions: [],
  steps: [{
    step_id: "a", objective: "do", inputs: [], outputs: [], dependencies: [], affected_resources: ["src/a"],
    capabilities: ["code_write"], evidence_required: ["tests"], exit_criteria: ["green"]
  }],
  parallel_groups: [], required_capabilities: ["code_write"], required_evidence: ["tests"],
  rollback_strategy: "revert", completion_criteria: ["merged"]
};
const post = (url: string, payload: object = {}, who = "admin") =>
  app.inject({ method: "POST", url, payload, headers: headers[who] });
const get = (url: string) => app.inject({ method: "GET", url, headers: headers.admin });

describe("execution plan routes", () => {
  it("goes from blueprint to handoff and keeps other callers out", async () => {
    const task = `/projects/${projectA}/tasks/${taskId}`;
    expect((await app.inject({ method: "POST", url: `${task}/blueprint`, payload: { blueprint: plan } })).statusCode).toBe(401);
    for (const who of ["auditor", "other"]) {
      expect((await post(`${task}/blueprint`, { blueprint: plan }, who)).statusCode, who).toBe(403);
    }
    expect((await post(`/projects/${projectA2}/tasks/${taskId}/blueprint`, { blueprint: plan })).statusCode).toBe(404);
    expect((await post(`${task}/blueprint`, { blueprint: { objective: "x" } })).json().error).toBe("INVALID_DOCUMENT");
    expect((await post(`${task}/blueprint`, { blueprint: { ...plan, objective: "x".repeat(300_000) } })).statusCode).toBe(413);

    const created = await post(`${task}/blueprint`, { blueprint: plan });
    expect(created.statusCode).toBe(201);
    const blueprints = `/projects/${projectA}/blueprints/${created.json().blueprint.blueprint_id}`;
    expect((await post(`${task}/workflows`)).statusCode).toBe(201);
    const revisionBody = {
      revision: {
        from_revision: 1, reason: "r", evidence: ["e"], operations: [{ operation: "BLOCK", step_id: "a" }],
        dependency_impact: [], risk_impact: "none", budget_impact: "none"
      },
      blueprint: plan
    };
    expect((await post(`${blueprints}/revisions`, revisionBody)).statusCode).toBe(201);
    expect((await post(`${blueprints}/revisions`, revisionBody)).statusCode).toBe(409);
    expect((await get(blueprints)).json().revisions).toHaveLength(2);
    expect((await get(blueprints.replace(projectA, projectA2))).statusCode).toBe(404);

    expect((await post(`${task}/context-packs`, { maxIterations: 9 })).statusCode).toBe(400);
    const pack = (await post(`${task}/context-packs`)).json().contextPack;
    expect(pack.status).toBe("READY");
    expect((await get(`/projects/${projectA}/context-packs/${pack.id}`)).json().contextPack.rendered).toBe(pack.rendered);
    expect((await get(`/projects/${projectA2}/context-packs/${pack.id}`)).statusCode).toBe(404);
    const body = {
      stepId: "a", contextPackId: pack.id, agentRole: "developer", harness: "claude-code",
      authorizedResources: ["src/a"]
    };
    const { harness: _omitted, ...withoutHarness } = body;
    expect((await post(`${task}/handoffs`, withoutHarness)).statusCode).toBe(400);
    const refused = await post(`${task}/handoffs`, { ...body, agentRole: "verifier" });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "CAPABILITY_BLOCKED", details: ["code_write:permission_ceiling"] });
    // A ceiling sent by the caller is not an input: the body is closed and the extra field is discarded.
    const handoff = await post(`${task}/handoffs`, { ...body, permissionCeiling: ["production_approve"] });
    expect(handoff.statusCode).toBe(201);
    expect(handoff.json().handoff.blueprint_revision).toBe(2);

    const composition = `/projects/${projectA}/handoffs/${handoff.json().handoff.handoff_id}/composition`;
    expect((await get(composition)).json()).toMatchObject({
      harness: "claude-code", harnessVersion: "foundation-v1",
      composition: { role: "developer", granted_capabilities: ["code_write"], denied_capabilities: [] }
    });
    expect((await get(composition.replace(projectA, projectA2))).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: composition, headers: headers.other })).statusCode).toBe(403);

    // PLT-041 criterion 6: the usage the real gateway records under requestId = handoff_id (simulated provider).
    const handoffId: string = handoff.json().handoff.handoff_id;
    const usage = () => get(`/projects/${projectA}/handoffs/${handoffId}/usage`);
    expect((await usage()).json().usage.providerInputTokens).toEqual([]);
    const credentials = new ProviderCredentialStore(pool, randomBytes(32).toString("base64"));
    const admin = (await pool.query("SELECT id FROM users WHERE email='ep-admin@test.local' AND organization_id=$1", [orgA])).rows[0].id;
    await credentials.configure(orgA, "openai", "sk-test-simulated-provider-key", admin);
    await new BudgetStore(pool).setPolicy(orgA, projectA, admin, {
      monthlyLimitChf: 1000, dailyLimitChf: null, taskLimitChf: null, warningThresholdPct: 80
    });
    const gateway = new ModelGateway(pool, credentials, new ProviderRegistry().register({
      provider: "openai",
      async execute() { return { content: "ok", usage: plainUsage(4321, 7) }; },
      async health() { return { ok: true }; }
    }), new PricingCatalog({ "openai:*": { inputPerMillionChf: 1, outputPerMillionChf: 1, cacheReadPerMillionChf: 0 } }));
    const orderId = (await pool.query("SELECT order_id FROM tasks WHERE id=$1", [taskId])).rows[0].order_id;
    await gateway.execute({
      requestId: handoffId, organizationId: orgA, projectId: projectA, orderId, taskId, agentRole: "DEVELOPER",
      prompt: pack.rendered, targets: [{ provider: "openai", model: "simulated" }]
    });
    expect((await usage()).json().usage).toEqual({
      measuredTokens: pack.measuredTokens, tokenBudget: pack.tokenBudget,
      measurementMethod: pack.measurementMethod, providerInputTokens: [4321]
    });
    expect((await get(`/projects/${projectA2}/handoffs/${handoffId}/usage`)).statusCode).toBe(404);
  });
  it("gives the job and the run of a developer request its correlation id (PLT-031)", async () => {
    const orderId = (await pool.query("SELECT order_id FROM tasks WHERE id=$1", [taskId])).rows[0].order_id;
    const runnable = (await new WorkOrderService(pool).createTask({ projectId: projectA, orderId, title: "Run" })).id;
    const task = `/projects/${projectA}/tasks/${runnable}`;
    expect((await post(`${task}/blueprint`, { blueprint: {
      ...plan, steps: [{ ...plan.steps[0], capabilities: ["code_write", "command_execute"] }],
      required_capabilities: []
    } })).statusCode).toBe(201);
    const pack = (await post(`${task}/context-packs`)).json().contextPack;
    const handoff = (await post(`${task}/handoffs`, {
      stepId: "a", contextPackId: pack.id, agentRole: "developer", harness: "claude-code", authorizedResources: ["src/a"]
    })).json().handoff;
    const user = (await pool.query("SELECT id FROM users WHERE email='ep-admin@test.local' AND organization_id=$1", [orgA])).rows[0].id;
    for (const status of ["READY", "RUNNING"]) {
      await pool.query("SELECT jev_transition_task($1,$2,'USER',$3,'test','{}'::jsonb)", [runnable, status, user]);
    }
    const enabled = buildApi({ pool, developerRunner: true });
    const requestId = randomUUID();
    try {
      const response = await enabled.inject({
        method: "POST", url: `/projects/${projectA}/handoffs/${handoff.handoff_id}/run`,
        headers: { ...headers.admin, "x-request-id": requestId }
      });
      expect(response.statusCode, response.body).toBe(202);
      const job = (await pool.query("SELECT correlation_id, idempotency_key, status FROM jobs WHERE task_id=$1", [runnable])).rows;
      expect(job).toEqual([{ correlation_id: requestId, idempotency_key: `developer-run:${handoff.handoff_id}`, status: "QUEUED" }]);
      expect((await pool.query("SELECT correlation_id FROM task_runs WHERE handoff_id=$1", [handoff.handoff_id])).rows)
        .toEqual([{ correlation_id: requestId }]);
      expect((await pool.query(
        "SELECT evidence->>'correlationId' AS id FROM audit_events WHERE task_id=$1 AND action='developer_run.queued'", [runnable]
      )).rows).toEqual([{ id: requestId }]);
    } finally {
      // Nothing of this file runs the job: leave none behind for a worker test to claim.
      await pool.query("UPDATE jobs SET status='CANCELLED' WHERE task_id=$1", [runnable]);
      await enabled.close();
    }
  });
  it("queues a developer run only with the runner enabled, and only for its own project (PLT-014)", async () => {
    const unknown = `/projects/${projectA}/handoffs/${randomUUID()}/run`;
    const call = (server: typeof app, method: "GET" | "POST", url: string, who?: string) =>
      server.inject({ method, url, headers: who ? headers[who] : {} });
    expect((await call(app, "POST", unknown)).statusCode).toBe(401);
    expect((await call(app, "POST", unknown, "auditor")).statusCode).toBe(403);
    expect((await call(app, "POST", unknown, "admin")).json()).toEqual({ error: "DEVELOPER_RUNNER_DISABLED" });
    const enabled = buildApi({ pool, developerRunner: true });
    try {
      for (const [method, url, who] of [["POST", unknown, "admin"], ["GET", unknown, "admin"], ["POST", unknown, "other"]] as const) {
        const response = await call(enabled, method, url, who);
        expect([response.statusCode, response.json().error]).toEqual([who === "other" ? 403 : 404, who === "other" ? "FORBIDDEN" : "HANDOFF_NOT_FOUND"]);
      }
    } finally {
      await enabled.close();
    }
  });
  it("keeps verifications off by default and scoped to the caller's project (PLT-015)", async () => {
    const url = `/projects/${projectA}/tasks/${randomUUID()}/verification`;
    const call = (server: typeof app, method: "GET" | "POST", who?: string) =>
      server.inject({ method, url, headers: who ? headers[who] : {} });
    expect((await call(app, "POST")).statusCode).toBe(401);
    expect((await call(app, "POST", "auditor")).statusCode).toBe(403);
    expect((await call(app, "POST", "admin")).json()).toEqual({ error: "VERIFIER_RUNNER_DISABLED" });
    expect((await call(app, "GET", "admin")).json().error).toBe("TASK_NOT_FOUND");
    expect((await call(app, "GET", "other")).statusCode).toBe(403);
    // Enabled but without a GitHub App there is nothing to verify against: still off.
    const enabled = buildApi({ pool, verifierRunner: true });
    try {
      expect((await call(enabled, "POST", "admin")).json()).toEqual({ error: "VERIFIER_RUNNER_DISABLED" });
    } finally {
      await enabled.close();
    }
  });
});
