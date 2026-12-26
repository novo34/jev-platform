import type { Pool } from "pg";
import {
  BudgetStore, CachePolicy, MODEL_PROVIDERS, ModelGateway, PricingCatalog, ProviderCredentialStore,
  createDefaultProviderRegistry, inputTokenUpperBound, type ModelProvider
} from "@jev/model-gateway";
import type { JobHandler, WorkerRuntimeOptions } from "./runtime.js";

// PLT-046. Replays the corpus of an approved evaluation with both instruction sets through the Model
// Gateway. No tools, no workspace, no repository: the only effect of a scenario or a response is the text
// stored, and migration 0055 judges it. Off unless JEV_EVALUATION_RUNNER=1.

export const EVALUATION_QUEUE = "evaluation";
export const EVALUATION_JOB_TYPE = "EVALUATION_RUN";
const MAX_OUTPUT_TOKENS = 2048;

export interface EvaluationDeps {
  pool: Pool;
  gateway: Pick<ModelGateway, "execute">;
  pricing: PricingCatalog;
  target: { provider: ModelProvider; model: string };
}

/** Closes an evaluation: the database derives the report from whatever was stored. */
const report = (pool: Pool, evaluationId: string) => pool.query(
  `INSERT INTO counterfactual_reports (evaluation_id, candidate_id, report, sha256, verdict)
   SELECT id, candidate_id, '{}', '', 'INCONCLUSIVE' FROM evaluation_runs WHERE id = $1
   ON CONFLICT (evaluation_id) DO NOTHING`, [evaluationId]);

/** Why an evaluation must not pay for anything more: its release was stopped or the canary ran out of time. */
async function stopReason(pool: Pool, evaluationId: string): Promise<string | undefined> {
  const { stage, expired } = (await pool.query(
    `SELECT jev_release_stage(e.candidate_id) AS stage,
            e.phase = 'CANARY' AND EXISTS (SELECT 1 FROM release_events x WHERE x.candidate_id = e.candidate_id
              AND x.stage = 'CANARY_RUNNING' AND (x.details ->> 'ends_at')::timestamptz <= clock_timestamp()) AS expired
       FROM evaluation_runs e WHERE e.id = $1`, [evaluationId])).rows[0];
  return expired ? "CANARY_EXPIRED" : stage === "REJECTED" || stage === "ROLLED_BACK" ? stage : undefined;
}

export function createEvaluationHandler({ pool, gateway, pricing, target }: EvaluationDeps): JobHandler {
  return async (job, context) => {
    const evaluationId = String((job.payload as { evaluationId?: unknown }).evaluationId);
    const run = (await pool.query(
      `SELECT e.organization_id, e.project_id, e.task_id, t.order_id, c.scenarios, a.max_cost_chf::float8 AS max,
              e.baseline_instructions, e.candidate_instructions,
              EXISTS (SELECT 1 FROM counterfactual_reports r WHERE r.evaluation_id = e.id) AS reported
         FROM evaluation_runs e JOIN replay_corpora c ON c.id = e.corpus_id JOIN tasks t ON t.id = e.task_id
         LEFT JOIN evaluation_spend_approvals a ON a.evaluation_id = e.id
        WHERE e.id = $1`, [evaluationId])).rows[0];
    if (!run) throw new Error("evaluation_not_found");
    if (run.reported) return { evaluationId, alreadyReported: true };
    // Every check below happens before the first paid call.
    if (run.max === null) throw new Error("evaluation_spend_not_approved");
    const done = new Set((await pool.query(
      "SELECT arm || ':' || scenario_id AS key FROM evaluation_results WHERE evaluation_id = $1", [evaluationId])).rows.map((r) => r.key));
    const pending = (run.scenarios as Array<{ scenario_id: string; input: { prompt: string } }>).flatMap((scenario) =>
      ([["BASELINE", run.baseline_instructions], ["CANDIDATE", run.candidate_instructions]] as const)
        .filter(([arm]) => !done.has(`${arm}:${scenario.scenario_id}`))
        .map(([arm, instructions]) => ({ arm, scenarioId: scenario.scenario_id, prompt: `${instructions}\n\n${scenario.input.prompt}` })));
    const bound = pending.reduce((sum, call) => sum + pricing.upperBoundChf(
      target.provider, target.model, inputTokenUpperBound(call.prompt), MAX_OUTPUT_TOKENS), 0);
    // What earlier attempts of this evaluation may already have cost counts against the approval.
    const committed = (await pool.query(
      `SELECT COALESCE(SUM(COALESCE(c.amount, r.amount_chf)), 0)::float8 AS total FROM budget_reservations r
         LEFT JOIN cost_events c ON c.budget_reservation_id = r.id
        WHERE r.project_id = $1 AND r.request_id LIKE 'eval-' || $2::text || '-%'
          AND NOT EXISTS (SELECT 1 FROM budget_releases x WHERE x.reservation_id = r.id)`,
      [run.project_id, evaluationId])).rows[0].total as number;
    if (committed + bound > run.max) throw new Error("evaluation_spend_above_approval");
    const budget = await new BudgetStore(pool).status(run.organization_id, run.project_id, run.task_id);
    if (!budget.policy) throw new Error("evaluation_budget_policy_required");
    if (budget.periods.some((p) => p.remainingChf !== null && p.remainingChf < bound)) throw new Error("evaluation_budget_insufficient");

    for (const call of pending) {
      context.signal.throwIfAborted();
      // Before every paid call: a person may have stopped it while the previous one ran.
      const stopped = await stopReason(pool, evaluationId);
      if (stopped) {
        await report(pool, evaluationId);
        return { evaluationId, stopped };
      }
      const requestId = `eval-${evaluationId}-${call.arm}-${call.scenarioId}-${job.attemptCount}`;
      const result = await gateway.execute({
        requestId, organizationId: run.organization_id, projectId: run.project_id, taskId: run.task_id,
        ...(run.order_id ? { orderId: run.order_id } : {}), agentRole: "evaluation", prompt: call.prompt,
        targets: [target], maxOutputTokens: MAX_OUTPUT_TOKENS, maxRetries: 0
      });
      await pool.query(
        `INSERT INTO evaluation_results (evaluation_id, arm, scenario_id, request_id, provider, model, response, finish_reason,
           latency_ms, quality, safety_passed, completed, corrections)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, 0, FALSE, FALSE, 0)
         ON CONFLICT (evaluation_id, arm, scenario_id) DO NOTHING`,
        [evaluationId, call.arm, call.scenarioId, requestId, result.provider, result.model,
          result.content.replaceAll("\u0000", "").slice(0, 200_000), result.finishReason ?? null, result.latencyMs]);
    }
    await report(pool, evaluationId);
    return { evaluationId, calls: pending.length };
  };
}

/** A job that gave up still closes its evaluation: missing data reads as INCONCLUSIVE, never as a pass. */
export async function closeFailedEvaluations(pool: Pool): Promise<void> {
  const failed = (await pool.query(
    `SELECT e.id FROM evaluation_runs e JOIN evaluation_spend_approvals a ON a.evaluation_id = e.id
       JOIN jobs j ON j.idempotency_key = 'evaluation:' || e.id AND j.status IN ('FAILED', 'CANCELLED')
      WHERE NOT EXISTS (SELECT 1 FROM counterfactual_reports r WHERE r.evaluation_id = e.id)`)).rows;
  for (const { id } of failed) await report(pool, id);
}

/** Ordinary worker (runtime role), never a runner or the deployer. There is no default model. */
export function loadEvaluationRunner(
  env: Record<string, string | undefined>, pool: Pool
): Pick<WorkerRuntimeOptions, "queue" | "handlers" | "onRecovery"> | undefined {
  if (env.JEV_EVALUATION_RUNNER !== "1") return undefined;
  const invalid = (reason: string): never => { throw new Error(`JEV_EVALUATION_RUNNER=1 cannot start: ${reason}`); };
  if (env.JEV_DEVELOPER_RUNNER === "1" || env.JEV_VERIFIER_RUNNER === "1" || env.JEV_STAGING_DEPLOYER === "1") {
    invalid("it cannot share a process with a runner or the staging deployer");
  }
  const missing = ["JEV_SECRET_ENCRYPTION_KEY", "JEV_TENANT_NAMESPACE_SECRET", "JEV_MODEL_PRICING_JSON",
    "JEV_EVALUATION_PROVIDER", "JEV_EVALUATION_MODEL"].filter((name) => !env[name]?.trim());
  if (missing.length) invalid(`missing ${missing.join(", ")}`);
  const provider = env.JEV_EVALUATION_PROVIDER as ModelProvider;
  const model = env.JEV_EVALUATION_MODEL!;
  if (!MODEL_PROVIDERS.includes(provider)) invalid("JEV_EVALUATION_PROVIDER is not a known provider");
  const pricing = PricingCatalog.fromJson(env.JEV_MODEL_PRICING_JSON);
  if (!pricing.has(provider, model)) invalid("JEV_MODEL_PRICING_JSON has no complete price for JEV_EVALUATION_MODEL");
  const gateway = new ModelGateway(pool, new ProviderCredentialStore(pool, env.JEV_SECRET_ENCRYPTION_KEY!),
    createDefaultProviderRegistry(), pricing, undefined, undefined, undefined, CachePolicy.fromEnv(env),
    env.JEV_TENANT_NAMESPACE_SECRET);
  return {
    queue: EVALUATION_QUEUE,
    handlers: { [EVALUATION_JOB_TYPE]: createEvaluationHandler({ pool, gateway, pricing, target: { provider, model } }) },
    onRecovery: () => closeFailedEvaluations(pool)
  };
}
