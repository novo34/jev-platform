import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@jev/auth";
import { createDatabasePool, migrate } from "@jev/db";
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
    capabilities: ["backend"], evidence_required: ["tests"], exit_criteria: ["green"]
  }],
  parallel_groups: [], required_capabilities: ["backend"], required_evidence: ["tests"],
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
    const handoff = await post(`${task}/handoffs`,
      { stepId: "a", contextPackId: pack.id, agentRole: "developer", authorizedResources: ["src/a"] });
    expect(handoff.statusCode).toBe(201);
    expect(handoff.json().handoff.blueprint_revision).toBe(2);
  });
});
