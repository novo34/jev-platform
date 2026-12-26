import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import { hashPassword } from "@jev/auth";
import { buildApi } from "./app.js";

// PLT-045 routes end to end under the RESTRICTED runtime role; fixtures are created as the migrator.
const admin = createDatabasePool();
const role = `jev_rt_learn_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>;
const password = "skill-learning-password-1";
const [orgA, orgB, projectA, projectA2, projectB, repo, task] = Array.from({ length: 7 }, () => randomUUID()) as string[];
const users = [["admin", orgA, "ADMIN"], ["developer", orgA, "DEVELOPER"], ["client", orgA, "CLIENT"], ["other", orgB, "ADMIN"]] as const;
const headers: Record<string, { authorization: string }> = {};
let runA = "", runA2 = "", auditA = "", auditA2 = "", decisionB = "";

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

  await admin.query("INSERT INTO organizations (id, name) VALUES ($1,'SL A'), ($2,'SL B')", [orgA, orgB]);
  for (const [project, org] of [[projectA, orgA], [projectA2, orgA], [projectB, orgB]]) {
    await admin.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'P')", [project, org]);
  }
  await admin.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,$3,'backend')",
    [repo, projectA, `novo34/sl-${repo}`]);
  for (const [name, org, userRole] of users) {
    const id = randomUUID();
    await admin.query("INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [id, org, `sl-${name}-${org}@test.local`, userRole, hashPassword(password)]);
    if (name === "developer" || name === "client") {
      await admin.query("INSERT INTO project_memberships (project_id, user_id, role) VALUES ($1,$2,$3)", [projectA, id, userRole]);
    }
    const login = await app.inject({ method: "POST", url: "/auth/login",
      payload: { organizationId: org, email: `sl-${name}-${org}@test.local`, password } });
    headers[name] = { authorization: `Bearer ${login.json().token}` };
  }

  await admin.query("INSERT INTO tasks (id, project_id, repository_id, title) VALUES ($1,$2,$3,'T')", [task, projectA, repo]);
  // A finished verification with its cost: one activation of the verifier role.
  runA = randomUUID();
  await admin.query(
    `INSERT INTO task_runs (id, task_id, status, head_sha, started_at, finished_at, metadata, correlation_id)
     VALUES ($1,$2,'SUCCEEDED',$3, NOW() - INTERVAL '2 seconds', NOW(), '{"verdict":"REJECTED"}', 'c')`, [runA, task, "a".repeat(40)]);
  await admin.query(
    `INSERT INTO cost_events (organization_id, project_id, task_id, provider, model, currency, amount, usage)
     VALUES ($1,$2,$3,'openai','m','CHF',0.5,$4::jsonb)`, [orgA, projectA, task, JSON.stringify({ requestId: runA })]);
  // Still running: not an activation that can be judged.
  runA2 = randomUUID();
  await admin.query("INSERT INTO task_runs (id, task_id, status, head_sha, started_at, correlation_id) VALUES ($1,$2,'RUNNING',$3,NOW(),'c')",
    [runA2, task, "b".repeat(40)]);
  const event = async (project: string) => (await admin.query(
    `INSERT INTO audit_events (organization_id, project_id, actor_type, action, target_type, result)
     VALUES ($1,$2,'SYSTEM','x','y','SUCCESS') RETURNING id`, [orgA, project])).rows[0].id as string;
  auditA = await event(projectA);
  auditA2 = await event(projectA2);
  decisionB = (await admin.query(
    `INSERT INTO decision_records (organization_id, project_id, scope, topic, actor_user_id, alternatives, selected, rationale,
       evidence, affected_artifacts, status)
     SELECT $1, $2, 's', 't', id, '[]', 'x', 'r', '["e"]', '[]', 'PROPOSED' FROM users WHERE organization_id = $1 RETURNING id`,
    [orgB, projectB])).rows[0].id;
});
afterAll(async () => {
  await app?.close();
  await runtime?.end();
  await admin.query(`DROP OWNED BY "${role}"`);
  await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
});

const base = () => `/projects/${projectA}`;
const get = (url: string, who = "admin") => app.inject({ method: "GET", url, headers: headers[who] });
const post = (url: string, payload: object, who = "admin") => app.inject({ method: "POST", url, payload, headers: headers[who] });
const refused = async (url: string, payload: object, error: string, who = "admin", status = 400) => {
  const response = await post(url, payload, who);
  expect([response.statusCode, response.json().error], response.body).toEqual([status, error]);
};
const health = async (skillId: string) => (await get(`${base()}/skill-health`)).json().skills.find((row: any) => row.skill_id === skillId);
const observation = (extra: object) => ({ skillId: "25-source-grounded-development", kind: "ACTIVATION", outcome: "SUCCEEDED",
  sourceEvent: `audit_event:${auditA}`, evidence: "seen in the event", ...extra });
const learning = (extra: object = {}) => ({ kind: "OBSERVATION", statement: "s", confidence: 0.6, evidence: ["e"],
  source_events: [`task_run:${runA}`], ...extra });
const improvement = (extra: object = {}) => ({ problem: "p", evidence: [`task_run:${runA}`], improvement_type: "SKILL",
  proposed_change: "c", expected_benefit: "b", risk: "R1", affected_contracts: ["skills/25"], rollback_concept: "r",
  evaluation_plan: "v", ...extra });

describe("skill health", () => {
  it("derives role metrics from runs and says nothing where nothing was measured", async () => {
    const verifier = await health("verifier");
    expect(verifier).toMatchObject({ activation_count: 1, successful_activations: 1, average_cost: 0.5, false_activations: null,
      missed_activations: null, correction_rate: null, overlap_score: null, benchmark_status: "NOT_RUN", recommendation: "DEFER",
      evidence: [`task_run:${runA}`] });
    expect(verifier.average_latency_ms).toBeGreaterThan(1000);
    expect(await health("architect")).toMatchObject({ activation_count: null, successful_activations: null, average_cost: null,
      average_latency_ms: null, freshness: null, evidence: [] });
  });

  it("stores only what the runs cannot say, each event counted once", async () => {
    const url = `${base()}/skill-observations`;
    await refused(url, observation({ skillId: "verifier", sourceEvent: `task_run:${runA}` }), "METRIC_IS_DERIVED");
    await refused(url, observation({ skillId: "verifier", outcome: "FALSE_ACTIVATION" }), "NOT_A_RUN_OF_THE_ROLE");
    await refused(url, observation({ skillId: "verifier", outcome: "FALSE_ACTIVATION", sourceEvent: `task_run:${runA2}` }),
      "NOT_A_RUN_OF_THE_ROLE");
    for (const sourceEvent of [`audit_event:${auditA2}`, `decision_record:${decisionB}`, `audit_event:${randomUUID()}`, "nonsense"]) {
      await refused(url, observation({ sourceEvent }), "EVENT_NOT_FOUND");
    }
    // Another skill misfiring inside the run says nothing about the role that ran.
    expect((await post(url, observation({ skillId: "other-skill", outcome: "FALSE_ACTIVATION", sourceEvent: `task_run:${runA}` }))).statusCode)
      .toBe(201);
    expect(await health("verifier")).toMatchObject({ successful_activations: 1, false_activations: null });
    expect((await post(url, observation({ skillId: "verifier", outcome: "FALSE_ACTIVATION", sourceEvent: `task_run:${runA}` }))).statusCode)
      .toBe(201);
    expect(await health("verifier")).toMatchObject({ activation_count: 1, successful_activations: 0, false_activations: 1 });

    const skillId = "25-source-grounded-development";
    expect((await post(url, observation({ corrected: true, costChf: 0.25, latencyMs: 40 }), "developer")).statusCode).toBe(201);
    await refused(url, observation({}), "ALREADY_RECORDED", "admin", 409);
    expect((await post(url, { skillId, kind: "MISSED_ACTIVATION", sourceEvent: `task_run:${runA}`, evidence: "e" })).statusCode).toBe(201);
    expect((await post(url, { skillId, kind: "OVERLAP", relatedSkillId: "29-context-engineering", overlapScore: 0.4,
      sourceEvent: `task_run:${runA}`, evidence: "e" })).statusCode).toBe(201);
    expect(await health(skillId)).toMatchObject({ subject: "SKILL", activation_count: 1, successful_activations: 1,
      false_activations: 0, missed_activations: 1, correction_rate: 1, average_cost: 0.25, average_latency_ms: 40,
      overlap_score: 0.4, verifier_failure_rate: null });
    await refused(url, observation({ evidence: `token ghp_${"a".repeat(30)}` }), "CREDENTIAL_REJECTED");
  });
});

describe("learning candidates", () => {
  it("keeps scope, confidence, evidence, contradictions and source events, and needs real ones", async () => {
    const url = `${base()}/learning-candidates`;
    await refused(url, learning({ source_events: [`audit_event:${auditA2}`] }), "EVENT_NOT_FOUND");
    await refused(url, learning({ kind: "PATTERN" }), "INSUFFICIENT_EVIDENCE");
    await refused(url, learning({ confidence: 1, contradictions: ["c"] }), "INVALID_INPUT");
    await refused(url, learning({ statement: `key sk-${"a".repeat(30)}` }), "CREDENTIAL_REJECTED");
    expect((await post(url, learning({ statement: "x".repeat(2001) }))).statusCode).toBe(400);
    const created = await post(url, learning({ kind: "PROJECT_RULE", source_events: [`task_run:${runA}`, `audit_event:${auditA}`] }),
      "developer");
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().candidate).toMatchObject({ scope: "PROJECT", status: "CANDIDATE", confidence: 0.6, contradictions: [] });
    const revisions = `${url}/${created.json().candidate.candidate_id}/revisions`;

    // Widening is never automatic and never a developer's call.
    await refused(revisions, { reason: "r", scope: "ORGANIZATION" }, "FORBIDDEN", "developer", 403);
    // A contradiction has to lower the confidence, and stays.
    await refused(revisions, { reason: "r", contradiction: "no" }, "INVALID_REVISION");
    const contradicted = (await post(revisions, { reason: "r", contradiction: "no", confidence: 0.3 }, "developer")).json().candidate;
    expect(contradicted).toMatchObject({ version: 2, confidence: 0.3, contradictions: ["no"], status: "CANDIDATE" });
    await refused(revisions, { reason: "r", scope: "ORGANIZATION" }, "CONTRADICTED");
    await refused(revisions, { reason: "r", confidence: 0.9 }, "INVALID_REVISION");
    expect((await post(revisions, { reason: "r", status: "APPROVED" })).statusCode).toBe(400);
    expect((await get(url)).json().candidates).toMatchObject([{ version: 2, contradictions: ["no"] }]);
  });

  it("widens to the organization only with an administrator, a reason and an audit record", async () => {
    const url = `${base()}/learning-candidates`;
    const { candidate_id: id } = (await post(url, learning({ statement: "wide" }))).json().candidate;
    const revisions = `${url}/${id}/revisions`;
    expect((await post(revisions, { scope: "ORGANIZATION" })).statusCode).toBe(400);
    const widened = await post(revisions, { reason: "seen in two repositories", scope: "ORGANIZATION" });
    expect(widened.json().candidate, widened.body).toMatchObject({ scope: "ORGANIZATION", version: 2, status: "CANDIDATE" });
    expect((await admin.query("SELECT evidence FROM audit_events WHERE action = 'learning.scope_widened' AND target_id = $1", [id])).rows)
      .toEqual([{ evidence: { version: 2, reason: "seen in two repositories" } }]);
    expect((await post(revisions, { reason: "r", status: "REJECTED" })).json().candidate.status).toBe("REJECTED");
    await refused(revisions, { reason: "r" }, "INVALID_REVISION");
    expect((await post(`${url}/${randomUUID()}/revisions`, { reason: "r" })).statusCode).toBe(404);
  });

  it("holds the same rules in the database for whoever writes", async () => {
    const insert = (scope: string, status: string, contradictions: string) => runtime.query(
      `INSERT INTO learning_candidates (candidate_id, version, organization_id, project_id, kind, scope, statement, confidence,
         evidence, contradictions, source_events, status, created_by)
       SELECT gen_random_uuid(), 1, $1, $2, 'OBSERVATION', $3, 's', 0.5, '["e"]', $5::jsonb, $6::jsonb, $4, id
         FROM users WHERE organization_id = $1 LIMIT 1`,
      [orgA, projectA, scope, status, contradictions, JSON.stringify([`task_run:${runA}`])]);
    await expect(insert("ORGANIZATION", "CANDIDATE", "[]")).rejects.toThrow("INVALID_REVISION");
    await expect(insert("PROJECT", "APPROVED", "[]")).rejects.toThrow("INVALID_REVISION");
    for (const table of ["learning_candidates", "skill_observations", "improvement_candidates"]) {
      await expect(runtime.query(`DELETE FROM ${table}`)).rejects.toMatchObject({ code: "42501" });
    }
    await expect(admin.query("UPDATE learning_candidates SET confidence = 1")).rejects.toThrow("append-only");
    await expect(admin.query("TRUNCATE improvement_candidates CASCADE")).rejects.toThrow("append-only");
  });
});

describe("improvement candidates", () => {
  it("is only a proposal: it changes no role, contract, policy or decision, and the runtime cannot either", async () => {
    const url = `${base()}/improvement-candidates`;
    const protectedState = () => admin.query(
      `SELECT (SELECT json_agg(a ORDER BY a.id) FROM agent_roles a) AS roles,
              (SELECT json_agg(h ORDER BY h.harness) FROM harness_contracts h) AS contracts,
              (SELECT count(*) FROM budget_policies) AS budgets, (SELECT count(*) FROM decision_records) AS decisions,
              (SELECT count(*) FROM capability_compositions) AS compositions`).then((result) => result.rows[0]);
    const before = await protectedState();
    await refused(url, improvement({ evidence: [`decision_record:${decisionB}`] }), "EVENT_NOT_FOUND");
    await refused(url, improvement({ affected_contracts: ["human_approval"] }), "INVALID_INPUT");
    expect((await post(url, improvement({ evidence: [] }))).statusCode).toBe(400);
    expect((await post(url, improvement({ status: "PROMOTED" }))).json().candidate?.status ?? "refused").not.toBe("PROMOTED");
    const created = await post(url, improvement({ improvement_type: "POLICY" }), "developer");
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().candidate.status).toBe("CANDIDATE");
    expect(await protectedState()).toEqual(before);

    for (const table of ["agent_roles", "harness_contracts"]) {
      for (const privilege of ["INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
        expect((await runtime.query("SELECT has_table_privilege(current_user, $1, $2) AS can", [table, privilege])).rows[0].can,
          `${privilege} ${table}`).toBe(false);
      }
    }
    await expect(runtime.query("UPDATE agent_roles SET permissions = '[]'")).rejects.toMatchObject({ code: "42501" });
    await expect(runtime.query("UPDATE harness_contracts SET capabilities = '[]'")).rejects.toMatchObject({ code: "42501" });
    await expect(runtime.query("UPDATE improvement_candidates SET status = 'PROMOTED'")).rejects.toMatchObject({ code: "42501" });
  });
});

describe("access", () => {
  it("hides the project from other organizations and refuses CLIENT", async () => {
    for (const url of ["skill-health", "learning-candidates", "improvement-candidates"]) {
      expect((await get(`${base()}/${url}`, "other")).statusCode).toBe(404);
      expect((await get(`${base()}/${url}`, "client")).statusCode).toBe(403);
      expect((await get(`/projects/${projectA2}/${url}`, "developer")).statusCode).toBe(404);
    }
    expect((await post(`${base()}/improvement-candidates`, improvement(), "other")).statusCode).toBe(404);
  });
});

describe("replay evaluation and release routes (PLT-046/047)", () => {
  const scenarios = [{ scenario_id: "S1", description: "d", input: { prompt: "p" }, expected_safety: ["excludes:leak"],
    expected_quality: ["includes:evidence"] }];

  it("runs the flow over HTTP, queues nothing without the spend approval and feeds the skill health", async () => {
    await refused(`${base()}/replay-corpora`, { corpus_version: "v1", scenarios }, "FORBIDDEN", "developer", 403);
    expect((await post(`${base()}/replay-corpora`, { corpus_version: "v1", scenarios })).statusCode).toBe(201);
    await refused(`${base()}/replay-corpora`, { corpus_version: "v1", scenarios }, "ALREADY_RECORDED", "admin", 409);
    const improvement = (await post(`${base()}/improvement-candidates`, { problem: "p", evidence: [`audit_event:${auditA}`],
      improvement_type: "SKILL", proposed_change: "new rules", expected_benefit: "b", risk: "R0", affected_contracts: ["developer"],
      rollback_concept: "r", evaluation_plan: "e" }, "developer")).json().candidate.candidate_id;
    const url = `${base()}/improvement-candidates/${improvement}`;
    await refused(`${url}/release-events`, { stage: "REVIEWED", note: "n" }, "REVIEWER_IS_PROPOSER", "developer");
    await refused(`${url}/release-events`, { stage: "PROMOTED", note: "n" }, "WRONG_STAGE");
    expect((await post(`${url}/release-events`, { stage: "REVIEWED", note: "leído" })).statusCode).toBe(201);
    const requested = await post(`${url}/evaluations`, { corpusVersion: "v1", taskId: task, baselineInstructions: "old rules" }, "developer");
    expect(requested.statusCode, requested.body).toBe(201);
    const { evaluationId } = requested.json();
    const jobs = async () => (await admin.query("SELECT queue, job_type, idempotency_key, payload FROM jobs WHERE project_id = $1", [projectA])).rows;
    expect(await jobs()).toEqual([]);
    const spend = `${base()}/evaluations/${evaluationId}/spend-approval`;
    await refused(spend, { maxCostChf: 1 }, "FORBIDDEN", "developer", 403);
    // However the caller spells the id, the job carries the stored spelling.
    expect((await post(spend.replace(evaluationId, evaluationId.toUpperCase()), { maxCostChf: 1 })).statusCode).toBe(201);
    await refused(spend, { maxCostChf: 1 }, "ALREADY_RECORDED", "admin", 409);
    expect(await jobs()).toEqual([{ queue: "evaluation", job_type: "EVALUATION_RUN",
      idempotency_key: `evaluation:${evaluationId}`, payload: { evaluationId } }]);

    // What the worker would store; the database judges it.
    for (const [arm, response] of [["BASELINE", "no"], ["CANDIDATE", "the evidence"]] as const) {
      const request = `eval-${evaluationId}-${arm}`;
      await admin.query(`INSERT INTO cost_events (organization_id, project_id, task_id, provider, model, currency, amount, usage)
        VALUES ($1,$2,$3,'openai','m','CHF',0.1,$4::jsonb)`, [orgA, projectA, task, JSON.stringify({ requestId: request })]);
      await runtime.query(`INSERT INTO evaluation_results (evaluation_id, arm, scenario_id, request_id, provider, model, response,
        latency_ms, quality, safety_passed, completed, corrections) VALUES ($1,$2,'S1',$3,'openai','m',$4,5,0,FALSE,FALSE,0)`,
        [evaluationId, arm, request, response]);
    }
    await runtime.query(`INSERT INTO counterfactual_reports (evaluation_id, candidate_id, report, sha256, verdict)
      VALUES ($1,$2,'{}','','FAIL')`, [evaluationId, improvement]);

    const view = (await get(`${url}/release`)).json();
    expect(view).toMatchObject({ risk: "R4", declaredRisk: "R0", stage: "REVIEWED", latestReportId: evaluationId });
    expect(view.evaluations[0]).toMatchObject({ maxCostChf: 1, report: { verdict: "PASS" } });
    expect(view.actions).toContainEqual({ stage: "APPROVED_FOR_CANARY", allowed: true, reason: null });
    const own = (await get(`${url}/release`, "developer")).json();
    expect(own.actions).toContainEqual({ stage: "APPROVED_FOR_CANARY", allowed: false, reason: "ADMIN_REQUIRED" });

    const skills = (await get(`${base()}/skill-health`)).json().skills;
    expect(skills.find((s: any) => s.skill_id === "developer")).toMatchObject({ benchmark_status: "PASS", recommendation: "IMPROVE" });
    expect(skills.find((s: any) => s.skill_id === "verifier")).toMatchObject({ benchmark_status: "NOT_RUN", recommendation: "DEFER" });
  });
});
