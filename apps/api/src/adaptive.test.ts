import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@jev/auth";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import { IntentAcceptanceService, WorkOrderService } from "@jev/work-orders";
import { buildApi } from "./app.js";

// PLT-049. Records are written by the real routes and services; every read goes through the RESTRICTED runtime role.
const pool = createDatabasePool();
const role = `jev_rt_adaptive_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>, owner: ReturnType<typeof buildApi>;
const password = "adaptive-routes-password-1";
const [orgA, orgB, alpha, beta] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string];
const headers: Record<string, { authorization: string }> = {};
const get = (url: string, who = "admin") => app.inject({ method: "GET", url, headers: headers[who]! });
const post = (url: string, payload: object = {}, who = "admin") =>
  owner.inject({ method: "POST", url, payload, headers: headers[who]! });
const ok = async (url: string, payload: object = {}, who = "admin") => {
  const response = await post(url, payload, who);
  expect(response.statusCode, `${url} ${response.body}`).toBeLessThan(300);
  return response.json();
};
const blockers = async (who = "admin") => {
  const response = await get("/dashboard", who);
  expect(response.statusCode, response.body).toBe(200);
  return response.json().adaptive as { total: number; items: Array<Record<string, unknown>> };
};
const kinds = async (who = "admin") => (await blockers(who)).items.map((item) => item.kind).sort();
const overview = async (project: string, who = "admin") => (await get(`/projects/${project}/overview`, who)).json();

const intents = new IntentAcceptanceService(pool);
const orders = new WorkOrderService(pool, undefined, { intentService: intents });
const contract = async (orderId: string) => {
  const brief = await intents.getLatestIntentBriefForOrder(orgA, orderId);
  await intents.saveAcceptanceContract(orgA, { document: {
    intent_id: brief!.id, acceptance_criteria: [{ criterion: "works", verification: "check" }], constraints: [],
    assumptions: [], non_goals: [], affected_requirements: [], compatibility_requirements: [],
    required_evidence: [], unresolved_decisions: [], specification_depth: "L0" } });
};
const order = async () => (await orders.createOrder({ projectId: alpha, objective: `o ${randomUUID()}`, intent: {
  goal: "g", requested_change: "c", in_scope: [], out_of_scope: [], observed_context: [], assumptions: [],
  open_questions: [], ambiguity_score: 0.1, change_radius: "LOCAL", risk_signals: [], documentation_depth: "L0",
  clarification_required: false, evidence_needed: [] } })).id;
const running = async (taskId: string) => {
  for (const status of ["READY", "RUNNING"]) {
    await pool.query("SELECT jev_transition_task($1,$2,'SYSTEM',NULL,'test','{}'::jsonb)", [taskId, status]);
  }
};
const step = { step_id: "a", objective: "do", inputs: [], outputs: [], dependencies: [], affected_resources: ["src/a"],
  capabilities: ["code_write", "command_execute"], evidence_required: ["tests"], exit_criteria: ["green"] };
const plan = { objective: "o", source_requirements: [], constraints: [], assumptions: [], steps: [step],
  parallel_groups: [], required_capabilities: ["code_write"], required_evidence: ["tests"],
  rollback_strategy: "revert", completion_criteria: ["merged"] };
const verification = (taskId: string, hygiene: object, sha: string) => pool.query(
  `INSERT INTO task_runs (task_id, status, correlation_id, head_sha, metadata, created_at)
   VALUES ($1,'SUCCEEDED','c',$2,$3::jsonb, clock_timestamp())`, [taskId, sha.repeat(40), JSON.stringify({ hygiene })]);

let repository = "", orderId = "", taskId = "";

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
  owner = buildApi({ pool, developerRunner: true });

  await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'AD A'), ($2,'AD B')", [orgA, orgB]);
  await pool.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'Alpha'), ($3,$2,'Beta')", [alpha, orgA, beta]);
  repository = randomUUID();
  await pool.query(
    `INSERT INTO repositories (id, project_id, full_name, role, primary_repository, default_branch, staging_branch)
     VALUES ($1,$2,$3,'backend',TRUE,'main','staging')`, [repository, alpha, `novo34/ad-${repository}`]);
  for (const [name, org, userRole, project] of [["admin", orgA, "ADMIN", null], ["developer", orgA, "DEVELOPER", alpha],
    ["auditor", orgA, "AUDITOR", alpha], ["client", orgA, "CLIENT", alpha], ["elsewhere", orgA, "DEVELOPER", beta],
    ["other", orgB, "ADMIN", null]] as const) {
    const id = randomUUID(), email = `ad-${name}-${id}@test.local`;
    await pool.query("INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [id, org, email, userRole, hashPassword(password)]);
    if (project) await pool.query("INSERT INTO project_memberships (project_id, user_id, role) VALUES ($1,$2,$3)", [project, id, userRole]);
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { organizationId: org, email, password } });
    headers[name] = { authorization: `Bearer ${login.json().token}` };
  }
  orderId = await order();
  await contract(orderId);
  taskId = (await orders.createTask({ projectId: alpha, orderId, title: "Adaptive" })).id;
});

afterAll(async () => {
  await pool.query("UPDATE jobs SET status = 'CANCELLED' WHERE project_id = $1", [alpha]);
  await app.close();
  await owner.close();
  await runtime.end();
  await pool.query(`DROP OWNED BY "${role}"`);
  await pool.query(`DROP ROLE "${role}"`);
  await pool.end();
});

const task = () => `/projects/${alpha}/tasks/${taskId}`;
const handoff = async () => {
  const { contextPack } = await ok(`${task()}/context-packs`);
  return (await ok(`${task()}/handoffs`, { stepId: "a", contextPackId: contextPack.id, agentRole: "developer",
    harness: "claude-code", authorizedResources: ["src/a"] })).handoff.handoff_id as string;
};
const run = async (handoffId: string) => (await post(`/projects/${alpha}/handoffs/${handoffId}/run`)).json().error;

describe("PLT-049 adaptive read models", () => {
  it("reads nothing measured as null, never zero or OK", async () => {
    expect((await overview(alpha)).adaptive[taskId]).toEqual({
      intentDepth: "L0", blueprintRevision: null, context: null, workflow: null, hygiene: null, blockers: [] });
    expect((await overview(alpha)).hygiene).toEqual({ latest: null });
    expect(await blockers()).toEqual({ total: 0, items: [] });
  });

  it("reports the plan and context refusals that stop a waiting handoff, and drops them once resolved", async () => {
    const { blueprint } = await ok(`${task()}/blueprint`, { blueprint: plan });
    await ok(`${task()}/workflows`);
    await handoff();
    await running(taskId);
    const summary = (await overview(alpha)).adaptive[taskId];
    expect(summary).toMatchObject({ blueprintRevision: 1, context: { state: "READY" }, blockers: [],
      workflow: { version: 1, budgetClass: "LIGHT" } });
    expect(summary.workflow.gates).toContain("no_direct_main_write");

    await ok(`/projects/${alpha}/blueprints/${blueprint.blueprint_id}/revisions`, { revision: { from_revision: 1,
      reason: "r", evidence: ["e"], operations: [{ operation: "BLOCK", step_id: "a" }], dependency_impact: [],
      risk_impact: "none", budget_impact: "none" }, blueprint: plan });
    expect(await blockers()).toMatchObject({ total: 1, items: [{ kind: "STALE_PLAN", taskId, projectId: alpha,
      handoffRevision: 1, revision: 2 }] });
    const stale = await handoff();
    expect(await kinds()).toEqual([]);

    await contract(orderId);
    expect(await kinds()).toEqual(["STALE_CONTEXT"]);
    // The same rule that refuses the run.
    expect(await run(stale)).toBe("STALE_CONTEXT");
    expect((await overview(alpha)).adaptive[taskId].context.state).toBe("STALE_CONTEXT");
    const fresh = await handoff();
    expect(await kinds()).toEqual([]);

    // Queued is not started: the worker applies the same rule, so the block still shows.
    const queued = randomUUID();
    await pool.query(`INSERT INTO task_runs (id, task_id, status, correlation_id, handoff_id, metadata)
      VALUES ($1,$2,'QUEUED','c',$3,'{}'::jsonb)`, [queued, taskId, fresh]);
    await contract(orderId);
    expect(await kinds()).toEqual(["STALE_CONTEXT"]);
    // An image already applied for that step leaves nothing waiting.
    const applied = randomUUID();
    await pool.query(`INSERT INTO github_operations (organization_id, project_id, repository_id, task_id, actor_id, command_id, action,
        request_hash, status, handoff_id) SELECT $1,$2,$3,$4,id,$5,'GITHUB_COMMIT_FILES',$6,'PENDING',$7 FROM users WHERE organization_id=$1 LIMIT 1`,
      [orgA, alpha, repository, taskId, applied, "0".repeat(64), fresh]);
    await pool.query("UPDATE github_operations SET status='SUCCESS', result='{}' WHERE command_id=$1", [applied]);
    expect(await kinds()).toEqual([]);
    await pool.query("UPDATE github_operations SET status='FAILED' WHERE command_id=$1", [applied]).catch(() => undefined);
    await pool.query("UPDATE task_runs SET status = 'RUNNING', started_at = clock_timestamp() WHERE id = $1", [queued]);
    expect(await kinds()).toEqual([]);
    await pool.query("UPDATE task_runs SET status = 'FAILED', finished_at = clock_timestamp() WHERE id = $1", [queued]);
    await handoff();
    expect(await kinds()).toEqual([]);
  });

  it("reports missing context until a complete pack exists", async () => {
    const bare = await order();
    const blocked = (await orders.createTask({ projectId: alpha, orderId: bare, title: "No contract" })).id;
    const url = `/projects/${alpha}/tasks/${blocked}/context-packs`;
    expect((await ok(url)).contextPack.status).toBe("BLOCKED");
    expect(await blockers()).toMatchObject({ total: 1, items: [{ kind: "CONTEXT_BLOCKED", taskId: blocked }] });
    const review = (await get(`/tasks/${blocked}/review`)).json();
    expect(review.adaptive).toMatchObject({ blockers: ["CONTEXT_BLOCKED"], context: { state: "BLOCKED" } });
    expect(review.adaptive.context.reason).toContain("acceptance_contract");
    await contract(bare);
    expect((await ok(url)).contextPack.status).toBe("READY");
    expect(await kinds()).toEqual([]);
  });

  it("reports hygiene blockers of the latest verification, without paths, and never intake work", async () => {
    const dirty = { status: "BLOCKED", blockers: ["HYGIENE_DEBT_REGRESSION:abc", "HYGIENE_TEMPORARY:secret/path.tmp"],
      health: { cleanup_debt_score: 5, baseline_cleanup_debt_score: 3 } };
    await verification(taskId, dirty, "a");
    const intake = (await pool.query(
      "INSERT INTO orders (project_id, objective, work_type) VALUES ($1,'intake','SYSTEM_INTAKE') RETURNING id", [alpha])).rows[0].id;
    const system = (await pool.query("SELECT jev_create_task($1,$2,$3,'intake','R1','[]'::jsonb) AS id",
      [alpha, intake, repository])).rows[0].id as string;
    await verification(system, dirty, "b");
    const found = await blockers();
    expect(found).toMatchObject({ total: 1, items: [{ kind: "HYGIENE", taskId, count: 2 }] });
    expect(JSON.stringify(found)).not.toContain("secret/path");
    expect((await overview(alpha)).hygiene.latest).toMatchObject({ taskId, baseline: 3, score: 5, blockers: 2 });

    // Who cannot see Alpha, or is a client, learns nothing of it.
    expect(await kinds("developer")).toEqual(["HYGIENE"]);
    expect(await kinds("elsewhere")).toEqual([]);
    expect(await kinds("other")).toEqual([]);
    expect((await get("/dashboard", "client")).statusCode).toBe(403);
    expect((await get(`/projects/${alpha}/overview`, "client")).statusCode).toBe(403);
    expect((await get(`/tasks/${taskId}/review`, "client")).statusCode).toBe(403);
    expect((await get(`/projects/${alpha}/overview`, "elsewhere")).statusCode).toBe(404);

    await verification(taskId, { status: "CLEAN", blockers: [], health: { cleanup_debt_score: 3, baseline_cleanup_debt_score: 3 } }, "c");
    expect(await kinds()).toEqual([]);
  });

  it("raises a failed canary as a notice until it is read and lets readers and writers inspect it without promoting", async () => {
    const base = `/projects/${alpha}`;
    await ok(`${base}/replay-corpora`, { corpus_version: "v1", scenarios: [{ scenario_id: "S1", description: "d",
      input: { prompt: "p" }, expected_safety: ["excludes:leak"], expected_quality: ["includes:evidence"] }] });
    const audit = (await pool.query(`INSERT INTO audit_events (organization_id, project_id, actor_type, action, target_type, result)
      VALUES ($1,$2,'SYSTEM','x','y','SUCCESS') RETURNING id`, [orgA, alpha])).rows[0].id;
    const id = (await ok(`${base}/improvement-candidates`, { problem: "hostile <script>", evidence: [`audit_event:${audit}`],
      improvement_type: "SKILL", proposed_change: "new rules", expected_benefit: "b", risk: "R0",
      affected_contracts: ["developer"], rollback_concept: "r", evaluation_plan: "e" }, "developer")).candidate.candidate_id;
    const url = `${base}/improvement-candidates/${id}`;
    const stage = (body: object) => ok(`${url}/release-events`, body);
    const evaluate = async (baseline: string, candidate: string) => {
      const { evaluationId } = await ok(`${url}/evaluations`, { corpusVersion: "v1", taskId, baselineInstructions: "old rules" });
      await ok(`${base}/evaluations/${evaluationId}/spend-approval`, { maxCostChf: 1 });
      for (const [arm, response] of [["BASELINE", baseline], ["CANDIDATE", candidate]] as const) {
        const request = `eval-${evaluationId}-${arm}`;
        await pool.query(`INSERT INTO cost_events (organization_id, project_id, task_id, provider, model, currency, amount, usage)
          VALUES ($1,$2,$3,'openai','m','CHF',0.1,$4::jsonb)`, [orgA, alpha, taskId, JSON.stringify({ requestId: request })]);
        await pool.query(`INSERT INTO evaluation_results (evaluation_id, arm, scenario_id, request_id, provider, model, response,
          latency_ms, quality, safety_passed, completed, corrections) VALUES ($1,$2,'S1',$3,'openai','m',$4,5,0,FALSE,FALSE,0)`,
          [evaluationId, arm, request, response]);
      }
      await pool.query(`INSERT INTO counterfactual_reports (evaluation_id, candidate_id, report, sha256, verdict)
        VALUES ($1,$2,'{}','','FAIL')`, [evaluationId, id]);
      return evaluationId as string;
    };
    await stage({ stage: "REVIEWED", note: "n" });
    const reportId = await evaluate("no", "the evidence");
    await stage({ stage: "APPROVED_FOR_CANARY", reportId });
    await stage({ stage: "ROLLBACK_PROVEN", note: "n" });
    await stage({ stage: "CANARY_RUNNING", projectId: alpha, hours: 1, maxRuns: 2, metrics: ["quality"] });
    expect(await kinds()).toEqual([]);
    await evaluate("the evidence", "leak");

    const notices = async (who: string) => (await get("/notifications?unread=true", who)).json().notifications
      .filter((notice: { title: string }) => notice.title === "Improvement rolled back");
    const [failed] = await notices("admin");
    expect(failed).toMatchObject({ kind: "CRITICAL_FAILURE", severity: "CRITICAL", projectId: alpha });
    expect(JSON.stringify(failed)).not.toContain("hostile");
    expect(await notices("elsewhere")).toEqual([]);
    expect(await notices("other")).toEqual([]);
    for (const who of ["auditor", "developer"]) {
      expect((await get(`${base}/improvement-candidates`, who)).statusCode).toBe(200);
      const view = (await get(`${url}/release`, who)).json();
      expect(view).toMatchObject({ stage: "ROLLED_BACK" });
      expect(view.evaluations).toHaveLength(2);
    }
    expect((await post(`${url}/release-events`, { stage: "PROMOTED", note: "n" }, "auditor")).statusCode).toBe(403);
    expect((await post(`${url}/release-events`, { stage: "PROMOTED", note: "n" }, "developer")).json().error).toBe("FAILED_CANARY_MUST_ROLLBACK");
    expect((await app.inject({ method: "POST", url: `/notifications/${failed.id}/read`, headers: headers.admin! })).statusCode).toBe(204);
    expect(await notices("admin")).toEqual([]);
  });
});
