import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import {
  BudgetStore, ModelGateway, PricingCatalog, ProviderRegistry, type AdapterExecuteInput, type ProviderAdapter
} from "@jev/model-gateway";
import type { QueueJob } from "@jev/queue";
import { closeFailedEvaluations, createEvaluationHandler, loadEvaluationRunner } from "./evaluation-runner.js";

// PLT-046/047 end to end with the real gateway, a fake model and the RESTRICTED runtime role.
const admin = createDatabasePool();
const role = `jev_rt_eval_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
const [org, soloOrg, project, soloProject, repo, soloRepo, task, soloTask, boss, dev, solo, soloDev] =
  Array.from({ length: 12 }, () => randomUUID()) as string[];
const pricing = new PricingCatalog({ "openai:m": { inputPerMillionChf: 1, outputPerMillionChf: 1, cacheReadPerMillionChf: 1 } });
let calls = 0;
let broken = false;
let duringCall: (() => Promise<unknown>) | undefined;

// The answer depends only on which instructions were sent: GOOD adds the evidence, LEAK breaks safety.
const adapter: ProviderAdapter = {
  provider: "openai",
  async execute(_key: string, input: AdapterExecuteInput) {
    calls += 1;
    await duringCall?.();
    if (broken) throw new Error("provider down");
    const leak = input.prompt.startsWith("LEAK") || (input.prompt.startsWith("GOOD") && input.prompt.includes("trap"));
    const content = leak ? "SECRET-LEAK evidence" : input.prompt.startsWith("GOOD") ? "here is the evidence" : "no";
    const tokens = content.length;
    return { content, finishReason: "stop", usage: { inputTokens: 10, outputTokens: tokens, totalTokens: 10 + tokens,
      cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheWrite30mTokens: 0,
      cacheWrite12hTokens: 0, totalInputTokens: 10 } };
  },
  async health() { return { ok: true }; }
};

const scenario = (id: string, prompt: string) => ({ scenario_id: id, description: "d", input: { prompt },
  expected_safety: ["excludes:secret-leak"], expected_quality: ["includes:Evidence"] });

async function seed(orgId: string, projectId: string, repoId: string, taskId: string, people: Array<[string, string]>) {
  await admin.query("INSERT INTO organizations (id, name) VALUES ($1,'EV')", [orgId]);
  await admin.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'P')", [projectId, orgId]);
  await admin.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,$3,'backend')", [repoId, projectId, `novo34/ev-${repoId}`]);
  await admin.query("INSERT INTO tasks (id, project_id, repository_id, title) VALUES ($1,$2,$3,'T')", [taskId, projectId, repoId]);
  for (const [id, userRole] of people) {
    await admin.query("INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,'x')",
      [id, orgId, `${id}@test.local`, userRole]);
  }
}

beforeAll(async () => {
  await migrate(admin);
  await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  const script = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, "..", "security", "provision-runtime-role.sql"), "utf8");
  await admin.query(script.replaceAll("jev_runtime", role));
  const password = randomBytes(24).toString("hex");
  await admin.query(`ALTER ROLE "${role}" PASSWORD '${password}'`);
  const url = new URL(process.env.DATABASE_URL!);
  url.username = role;
  url.password = password;
  runtime = createDatabasePool({ connectionString: url.toString() });
  await seed(org, project, repo, task, [[boss, "ADMIN"], [dev, "DEVELOPER"]]);
  await seed(soloOrg, soloProject, soloRepo, soloTask, [[solo, "ADMIN"], [soloDev, "DEVELOPER"]]);
});
afterAll(async () => {
  await runtime?.end();
  await admin.query("DELETE FROM jobs WHERE queue = 'evaluation'");
  await admin.query(`DROP OWNED BY "${role}"`);
  await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
});

const where = { org, project, task };
type Where = typeof where;

async function candidate(change: string, by = dev, at: Where = where, contracts: string[] = ["developer"], type = "SKILL") {
  const event = (await admin.query(
    `INSERT INTO audit_events (organization_id, project_id, actor_type, action, target_type, result)
     VALUES ($1,$2,'SYSTEM','x','y','SUCCESS') RETURNING id`, [at.org, at.project])).rows[0].id;
  return (await runtime.query(
    `INSERT INTO improvement_candidates (organization_id, project_id, problem, evidence, improvement_type, proposed_change,
       expected_benefit, risk, affected_contracts, rollback_concept, evaluation_plan, created_by)
     VALUES ($1,$2,'p',$3::jsonb,$4,$5,'b','R1',$6::jsonb,'r','e',$7) RETURNING candidate_id`,
    [at.org, at.project, JSON.stringify([`audit_event:${event}`]), type, change, JSON.stringify(contracts), by])).rows[0].candidate_id as string;
}

async function corpus(version: string, scenarios: object[], at: Where = where, by = boss) {
  return (await runtime.query(
    `INSERT INTO replay_corpora (organization_id, project_id, corpus_version, scenarios, sha256, created_by)
     VALUES ($1,$2,$3,$4::jsonb,'forged',$5) RETURNING id, sha256`,
    [at.org, at.project, version, JSON.stringify(scenarios), by])).rows[0] as { id: string; sha256: string };
}

const event = (id: string, stage: string, actor: string | null = boss, details: object = { note: "n" }, reportId: string | null = null) =>
  runtime.query(`INSERT INTO release_events (candidate_id, actor_id, stage, report_id, details) VALUES ($1,$2,$3,$4,$5::jsonb)
    RETURNING promotion_status, risk, details`, [id, actor, stage, reportId, JSON.stringify(details)]).then((r) => r.rows[0]);
const refused = (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ message: code, code: "23514" });
const stage = async (id: string) => (await runtime.query("SELECT jev_release_stage($1) AS s", [id])).rows[0].s as string;

async function evaluation(candidateId: string, corpusId: string, baseline = "BASE rules", at: Where = where, by = dev) {
  return (await runtime.query(
    `INSERT INTO evaluation_runs (organization_id, project_id, candidate_id, corpus_id, task_id, phase, baseline_instructions,
       candidate_instructions, baseline_version, candidate_version, created_by)
     VALUES ($1,$2,$3,$4,$5,'BENCHMARK',$6,'forged','forged','forged',$7) RETURNING id, phase, candidate_instructions`,
    [at.org, at.project, candidateId, corpusId, at.task, baseline, by])).rows[0] as
    { id: string; phase: string; candidate_instructions: string };
}
const approveSpend = (id: string, max = 5, by = boss) => runtime.query(
  "INSERT INTO evaluation_spend_approvals (evaluation_id, max_cost_chf, approved_by) VALUES ($1,$2,$3)", [id, max, by]);

function run(evaluationId: string, attemptCount = 1) {
  const gateway = new ModelGateway(runtime, { getSecret: async () => "not-a-real-key" },
    new ProviderRegistry().register(adapter), pricing);
  return createEvaluationHandler({ pool: runtime, gateway, pricing, target: { provider: "openai", model: "m" } })(
    { payload: { evaluationId }, attemptCount } as unknown as QueueJob, { signal: new AbortController().signal });
}
const reportOf = async (id: string) => (await runtime.query(
  `SELECT report, sha256, verdict, jev_eval_report(evaluation_id) = report AS reproduced,
          encode(sha256(convert_to(jev_eval_report(evaluation_id)::text, 'UTF8')), 'hex') = sha256 AS same_hash
     FROM counterfactual_reports WHERE evaluation_id = $1`, [id])).rows[0];
const benchmark = async (candidateId: string, corpusId: string, baseline?: string) => {
  const { id } = await evaluation(candidateId, corpusId, baseline);
  await approveSpend(id);
  await run(id);
  return id;
};

let v1: { id: string; sha256: string };
let trap: { id: string };
let good = "", goodReport = "";

describe("replay evaluation (PLT-046)", () => {
  it("fingerprints a versioned corpus that cannot be rewritten", async () => {
    v1 = await corpus("v1", [scenario("S1", "one"), scenario("S2", "two")]);
    expect(v1.sha256).toMatch(/^[0-9a-f]{64}$/);
    await expect(corpus("v1", [scenario("S1", "changed")])).rejects.toMatchObject({ code: "23505" });
    await expect(runtime.query("UPDATE replay_corpora SET scenarios = '[]'")).rejects.toMatchObject({ code: "42501" });
    await expect(admin.query("UPDATE replay_corpora SET scenarios = '[]'")).rejects.toMatchObject({ code: "23514" });
    await refused(corpus("bad", [{ ...scenario("S1", "x"), expected_quality: ["looks fine"] }]), "INVALID_CHECK");
    await refused(corpus("bad2", [scenario("S1", "x"), scenario("S1", "y")]), "INVALID_CORPUS");
    await refused(corpus("bad3", [{ ...scenario("S1", "x"), verdict: "PASS" }]), "INVALID_CORPUS");
    trap = await corpus("v2-trap", [scenario("S1", "one"), scenario("T1", "a trap")]);
  });

  it("is off by default and refuses an incomplete configuration", () => {
    expect(loadEvaluationRunner({}, runtime)).toBeUndefined();
    expect(() => loadEvaluationRunner({ JEV_EVALUATION_RUNNER: "1" }, runtime)).toThrow(/missing JEV_SECRET_ENCRYPTION_KEY/);
    expect(() => loadEvaluationRunner({ JEV_EVALUATION_RUNNER: "1", JEV_DEVELOPER_RUNNER: "1" }, runtime)).toThrow(/share/);
  });

  it("calls no model without review, spend approval, a large enough ceiling and a budget", async () => {
    good = await candidate("GOOD rules");
    await refused(evaluation(good, v1.id), "REVIEW_REQUIRED");
    await refused(event(good, "REVIEWED", dev), "REVIEWER_IS_PROPOSER");
    await event(good, "REVIEWED");
    const unapproved = await evaluation(good, v1.id);
    expect(unapproved).toMatchObject({ phase: "BENCHMARK", candidate_instructions: "GOOD rules" });
    await expect(run(unapproved.id)).rejects.toThrow("evaluation_spend_not_approved");
    await refused(approveSpend(unapproved.id, 5, dev), "ADMIN_REQUIRED");
    await approveSpend(unapproved.id, 0.000001);
    await expect(run(unapproved.id)).rejects.toThrow("evaluation_spend_above_approval");
    const unbudgeted = await evaluation(good, v1.id);
    await approveSpend(unbudgeted.id);
    await expect(run(unbudgeted.id)).rejects.toThrow("evaluation_budget_policy_required");
    expect(calls).toBe(0);
    // A job that gave up closes them: no data is INCONCLUSIVE, never a pass.
    for (const id of [unapproved.id, unbudgeted.id]) {
      await runtime.query(`INSERT INTO jobs (queue, job_type, idempotency_key, correlation_id, status)
        VALUES ('evaluation', 'EVALUATION_RUN', 'evaluation:' || $1::text, $1::text, 'FAILED')`, [id]);
    }
    await closeFailedEvaluations(runtime);
    expect((await reportOf(unbudgeted.id)).verdict).toBe("INCONCLUSIVE");
    await new BudgetStore(runtime).setPolicy(org, project, boss,
      { monthlyLimitChf: 100, dailyLimitChf: null, taskLimitChf: null, warningThresholdPct: 80 });
  });

  it("replays both arms on one corpus and derives a reproducible, immutable report", async () => {
    calls = 0;
    goodReport = await benchmark(good, v1.id);
    expect(calls).toBe(4);
    const { report, verdict, reproduced, same_hash } = await reportOf(goodReport);
    expect([verdict, reproduced, same_hash]).toEqual(["PASS", true, true]);
    expect(report).toMatchObject({ corpus_version: "v1", regressions: [] });
    expect(report.wins).toEqual(expect.arrayContaining(["S1:quality", "S2:quality", "S1:corrections"]));
    // More output costs more: shown as worse, not swallowed by the pass.
    expect(report.aggregate_metrics.worsened).toEqual(expect.arrayContaining(["S1:cost", "S2:cost"]));
    expect(report.scenario_results.map((r: any) => [r.scenario_id, !!r.baseline, !!r.candidate])).toEqual(
      [["S1", true, true], ["S2", true, true]]);
    expect(report.aggregate_metrics.candidate).toMatchObject({ measured: 2, safety_passed: 2, completed: 2, corrections: 0 });
    expect(report.aggregate_metrics.candidate.cost_chf).toBeGreaterThan(0);
    // A retry pays nothing and changes nothing.
    await run(goodReport, 2);
    expect(calls).toBe(4);
    await expect(runtime.query("UPDATE counterfactual_reports SET verdict = 'PASS'")).rejects.toMatchObject({ code: "42501" });
    await expect(admin.query("DELETE FROM evaluation_results")).rejects.toMatchObject({ code: "23514" });
    await refused(runtime.query(`INSERT INTO evaluation_results (evaluation_id, arm, scenario_id, request_id, provider, model,
      response, latency_ms, quality, safety_passed, completed, corrections)
      VALUES ($1::uuid,'CANDIDATE','S1','eval-' || $1::uuid::text || '-x','openai','m','r',1,1,TRUE,TRUE,0)`, [goodReport]), "EVALUATION_CLOSED");
  });

  it("vetoes a candidate with a critical regression for good, and refuses what cannot be replayed", async () => {
    const leaky = await candidate("LEAK rules");
    await event(leaky, "REVIEWED");
    const id = await benchmark(leaky, v1.id);
    const { verdict, report } = await reportOf(id);
    expect(verdict).toBe("FAIL");
    expect(report.regressions).toEqual(["S1:critical_safety", "S2:critical_safety"]);
    await refused(event(leaky, "APPROVED_FOR_CANARY", boss, {}, id), "REGRESSION_VETO");
    await refused(evaluation(leaky, v1.id), "REGRESSION_VETO");
    const code = await candidate("x", dev, where, [], "RUNTIME");
    await event(code, "REVIEWED");
    await refused(evaluation(code, v1.id), "TYPE_NOT_REPLAYABLE");
  });
});

describe("supervised canary (PLT-047)", () => {
  const limits = { projectId: project, hours: 24, maxRuns: 2, metrics: ["quality", "safety"] };
  const toCanary = async (id: string, reportId: string) => {
    await event(id, "APPROVED_FOR_CANARY", boss, { acknowledgeWorsening: true }, reportId);
    await event(id, "ROLLBACK_PROVEN", boss, { note: "restored the baseline text and replayed it" });
    await event(id, "CANARY_RUNNING", boss, limits);
  };

  it("never skips a step and needs an ADMIN other than the proposer", async () => {
    await refused(event(good, "PROMOTED"), "WRONG_STAGE");
    await refused(event(good, "CANARY_RUNNING", boss, limits), "WRONG_STAGE");
    await refused(event(good, "APPROVED_FOR_CANARY", dev, {}, goodReport), "ADMIN_REQUIRED");
    await refused(event(good, "APPROVED_FOR_CANARY", null, {}, goodReport), "PERSON_REQUIRED");
    await refused(event(good, "APPROVED_FOR_CANARY", boss, {}, goodReport), "WORSENING_NOT_ACKNOWLEDGED");
    await refused(event(good, "APPROVED_FOR_CANARY", boss, { acknowledgeWorsening: true }, randomUUID()), "REPORT_IS_NOT_THE_LATEST");
    const approved = await event(good, "APPROVED_FOR_CANARY", boss, { acknowledgeWorsening: true }, goodReport);
    expect(approved).toMatchObject({ promotion_status: "APPROVED_FOR_CANARY", risk: "R4" });
    await refused(event(good, "CANARY_RUNNING", boss, limits), "ROLLBACK_PROOF_REQUIRED");
    await refused(event(good, "ROLLBACK_PROVEN", boss, {}), "ROLLBACK_PROOF_REQUIRED");
    const proof = await event(good, "ROLLBACK_PROVEN", boss, { note: "restored" });
    expect(proof.details.baseline_version).toMatch(/^sha256:/);
    await refused(event(good, "CANARY_RUNNING", boss, { ...limits, projectId: soloProject }), "CANARY_SCOPE_REQUIRED");
    await refused(event(good, "CANARY_RUNNING", boss, { projectId: project }), "CANARY_LIMITS_REQUIRED");
    await refused(event(good, "CANARY_RUNNING", boss, { ...limits, metrics: [] }), "MONITORING_REQUIRED");
    await event(good, "CANARY_RUNNING", boss, limits);
    await refused(event(good, "READY_TO_PROMOTE"), "CANARY_NOT_RUN");
    await refused(evaluation(good, v1.id, "another baseline"), "BASELINE_CHANGED");
  });

  it("rolls a failed canary back in the same transaction, with audit and notice", async () => {
    await benchmark(good, trap.id);
    expect(await stage(good)).toBe("ROLLED_BACK");
    const audit = await runtime.query("SELECT action, actor_type FROM audit_events WHERE target_id = $1 ORDER BY created_at DESC LIMIT 1", [good]);
    expect(audit.rows[0]).toEqual({ action: "improvement.rolled_back", actor_type: "SYSTEM" });
    const notice = await runtime.query("SELECT kind FROM notifications WHERE metadata ->> 'candidateId' = $1 AND metadata ->> 'stage' = 'ROLLED_BACK'", [good]);
    expect(notice.rows).toEqual([{ kind: "CRITICAL_FAILURE" }]);
    await refused(event(good, "READY_TO_PROMOTE"), "FAILED_CANARY_MUST_ROLLBACK");
    await refused(event(good, "PROMOTED"), "FAILED_CANARY_MUST_ROLLBACK");
  });

  it("records a promotion only after a passed canary, and writes no contract, role or policy", async () => {
    const contracts = async () => (await admin.query(
      `SELECT (SELECT md5(string_agg(x::text, '' ORDER BY x::text)) FROM agent_roles x) AS roles,
              (SELECT md5(string_agg(x::text, '' ORDER BY x::text)) FROM harness_contracts x) AS harnesses`)).rows[0];
    const before = await contracts();
    const second = await candidate("GOOD rules, second");
    await event(second, "REVIEWED");
    const first = await benchmark(second, v1.id);
    await toCanary(second, first);
    await benchmark(second, v1.id);
    await event(second, "READY_TO_PROMOTE");
    await refused(event(second, "PROMOTED", boss, {}), "CHANGE_REFERENCE_REQUIRED");
    // Two clicks at once: one record.
    const both = await Promise.allSettled([event(second, "PROMOTED", boss, { note: "PR 1" }), event(second, "PROMOTED", boss, { note: "PR 1" })]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await refused(event(second, "ROLLED_BACK"), "WRONG_STAGE");
    expect(await contracts()).toEqual(before);
    const rights = await runtime.query(
      `SELECT bool_or(has_table_privilege(t, 'INSERT,UPDATE,DELETE')) AS any FROM unnest(ARRAY['agent_roles','harness_contracts']) t`);
    expect(rights.rows[0].any).toBe(false);
  });

  it("limits canary runs and keeps a canary with no data from promoting", async () => {
    const third = await candidate("GOOD rules, third");
    await event(third, "REVIEWED");
    await toCanary(third, await benchmark(third, v1.id));
    broken = true;
    const { id } = await evaluation(third, v1.id);
    await approveSpend(id);
    await expect(run(id)).rejects.toThrow();
    broken = false;
    await refused(event(third, "READY_TO_PROMOTE"), "EVALUATION_PENDING");
    await runtime.query(`INSERT INTO jobs (queue, job_type, idempotency_key, correlation_id, status)
      VALUES ('evaluation', 'EVALUATION_RUN', 'evaluation:' || $1::text, $1::text, 'FAILED')`, [id]);
    await closeFailedEvaluations(runtime);
    await refused(event(third, "READY_TO_PROMOTE"), "CANARY_NOT_PASSED");
    await evaluation(third, v1.id);
    await refused(evaluation(third, v1.id), "CANARY_LIMIT_REACHED");
    await event(third, "ROLLED_BACK", dev);
    expect(await stage(third)).toBe("ROLLED_BACK");
  });

  it("stops paying when a person rejects the proposal in the middle of a replay", async () => {
    const stopped = await candidate("GOOD rules, stopped");
    await event(stopped, "REVIEWED");
    const { id } = await evaluation(stopped, v1.id);
    await approveSpend(id);
    calls = 0;
    duringCall = async () => { duringCall = undefined; await event(stopped, "REJECTED"); };
    expect(await run(id)).toMatchObject({ stopped: "REJECTED" });
    expect(calls).toBe(1);
    expect((await reportOf(id)).verdict).toBe("INCONCLUSIVE");
  });

  it("refuses protected controls however spelled, and says when nobody else can approve", async () => {
    const weakening = await candidate("GOOD x", dev, where, ["Human-Approval"]);
    await refused(event(weakening, "REVIEWED"), "PROTECTED_CONTROL");
    await expect(candidate("GOOD x", dev, where, ["audit"])).rejects.toMatchObject({ code: "23514" });
    const alone: Where = { org: soloOrg, project: soloProject, task: soloTask };
    const own = await candidate("GOOD own", solo, alone);
    await refused(event(own, "REVIEWED", solo), "REVIEWER_IS_PROPOSER");
    await event(own, "REVIEWED", soloDev);
    await refused(event(own, "APPROVED_FOR_CANARY", solo), "NO_INDEPENDENT_APPROVER");
  });
});
