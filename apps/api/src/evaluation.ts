import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { AuthError } from "@jev/auth";
import { LearningError, object, projectRoutes, text, uuid, write } from "./learning.js";

// PLT-046/047. These routes only record what a person asks. Verdicts, reports, the stage machine and the
// forced rollback are migration 0055; the model is called by the evaluation worker, never here. Nothing
// writes a role, contract, policy or skill: PROMOTED is a record, the change itself is a reviewed PR.

const STAGES = ["REVIEWED", "REJECTED", "APPROVED_FOR_CANARY", "ROLLBACK_PROVEN", "CANARY_RUNNING", "ROLLED_BACK",
  "READY_TO_PROMOTE", "PROMOTED"] as const;

async function release(pool: Pool, actorId: string, projectId: string, candidateId: string) {
  const candidate = (await pool.query(
    `SELECT risk, improvement_type, jev_release_stage(candidate_id) AS stage
       FROM improvement_candidates WHERE candidate_id = $1 AND project_id = $2`, [candidateId, projectId])).rows[0];
  if (!candidate) throw new LearningError(404, "NOT_FOUND");
  const [events, evaluations, corpora, tasks] = await Promise.all([
    pool.query(`SELECT seq, stage, promotion_status, risk, details, report_id AS "reportId", actor_id IS NULL AS automatic,
        created_at AS "createdAt" FROM release_events WHERE candidate_id = $1 ORDER BY seq`, [candidateId]),
    pool.query(`SELECT e.id, e.phase, c.corpus_version AS "corpusVersion", e.baseline_instructions AS "baselineInstructions",
        e.candidate_instructions AS "candidateInstructions", a.max_cost_chf::float8 AS "maxCostChf", j.status AS "jobStatus",
        r.report, r.sha256, e.created_at AS "createdAt"
        FROM evaluation_runs e JOIN replay_corpora c ON c.id = e.corpus_id
        LEFT JOIN evaluation_spend_approvals a ON a.evaluation_id = e.id
        LEFT JOIN jobs j ON j.idempotency_key = 'evaluation:' || e.id
        LEFT JOIN counterfactual_reports r ON r.evaluation_id = e.id
       WHERE e.candidate_id = $1 ORDER BY e.created_at DESC LIMIT 30`, [candidateId]),
    pool.query(`SELECT corpus_version AS "corpusVersion", sha256 FROM replay_corpora WHERE project_id = $1
        ORDER BY created_at DESC LIMIT 50`, [projectId]),
    pool.query("SELECT id, title FROM tasks WHERE project_id = $1 ORDER BY created_at DESC LIMIT 50", [projectId])
  ]);
  // An approval names the latest report: the same one the database will compare against.
  const latest = (await pool.query(
    "SELECT evaluation_id FROM counterfactual_reports WHERE candidate_id = $1 ORDER BY created_at DESC LIMIT 1",
    [candidateId])).rows[0]?.evaluation_id as string | undefined;
  // Placeholders for what the person will type: the answer then speaks only about the state.
  const sample = JSON.stringify({ note: "x", acknowledgeWorsening: true, projectId, hours: 1, maxRuns: 1, metrics: ["quality"] });
  const refusals = (await pool.query(
    `SELECT s.stage, jev_release_refusal($1, $2, s.stage, $3, $4::jsonb) AS reason
       FROM unnest($5::text[]) WITH ORDINALITY s(stage, n) ORDER BY s.n`,
    [candidateId, actorId, latest ?? null, sample, STAGES])).rows;
  const vetoed = (await pool.query("SELECT 1 FROM counterfactual_reports WHERE candidate_id = $1 AND verdict = 'FAIL' LIMIT 1",
    [candidateId])).rowCount! > 0;
  const evaluate = ["RUNTIME", "TOOLING"].includes(candidate.improvement_type) ? "TYPE_NOT_REPLAYABLE"
    : vetoed ? "REGRESSION_VETO" : !["REVIEWED", "CANARY_RUNNING"].includes(candidate.stage) ? "REVIEW_REQUIRED" : null;
  return {
    candidateId, risk: "R4", declaredRisk: candidate.risk as string, stage: candidate.stage as string,
    latestReportId: latest ?? null,
    events: events.rows, evaluations: evaluations.rows, corpora: corpora.rows, tasks: tasks.rows,
    evaluate: { allowed: !evaluate, reason: evaluate },
    actions: refusals.filter((row) => row.reason !== "WRONG_STAGE")
      .map((row) => ({ stage: row.stage as string, allowed: row.reason === null, reason: row.reason as string | null }))
  };
}

export function registerEvaluationRoutes(app: FastifyInstance, pool: Pool): void {
  const route = projectRoutes(app, pool);

  route("GET", "/replay-corpora", undefined, async (_actor, { params }) => ({
    corpora: (await pool.query(
      `SELECT corpus_version AS "corpusVersion", sha256, scenarios, created_at AS "createdAt" FROM replay_corpora
        WHERE project_id = $1 ORDER BY created_at DESC LIMIT 50`, [params.projectId])).rows
  }));

  // The corpus decides what passes, so only an administrator writes one. A change is a new version.
  route("POST", "/replay-corpora",
    object(["corpus_version", "scenarios"], { corpus_version: text(100),
      scenarios: { type: "array", minItems: 1, maxItems: 50, items: { type: "object" } } }),
    async (actor, { params, body }) => {
      if (actor.role !== "ADMIN") throw new AuthError("FORBIDDEN");
      return write(pool, actor, params.projectId, "evaluation.corpus_recorded", "replay_corpus", async (db) => {
        const row = (await db.query(
          `INSERT INTO replay_corpora (organization_id, project_id, corpus_version, scenarios, sha256, created_by)
           VALUES ($1, $2, $3, $4::jsonb, '', $5) RETURNING id, corpus_version AS "corpusVersion", sha256`,
          [actor.organizationId, params.projectId, body.corpus_version, JSON.stringify(body.scenarios), actor.id])).rows[0];
        return { id: row.id, body: row, evidence: { corpusVersion: row.corpusVersion, sha256: row.sha256 } };
      });
    });

  route("GET", "/improvement-candidates/:improvementId/release", undefined,
    async (actor, { params }) => release(pool, actor.id, params.projectId, params.improvementId));

  route("POST", "/improvement-candidates/:improvementId/release-events",
    object(["stage"], {
      stage: { enum: [...STAGES] }, note: text(2000), reportId: uuid, acknowledgeWorsening: { type: "boolean" },
      projectId: uuid, hours: { type: "integer", minimum: 1, maximum: 168 }, maxRuns: { type: "integer", minimum: 1, maximum: 20 },
      metrics: { type: "array", minItems: 1, maxItems: 6, uniqueItems: true,
        items: { enum: ["quality", "safety", "cost", "latency", "corrections", "completion"] } }
    }),
    async (actor, { params, body }) => write(pool, actor, params.projectId, null, "improvement_candidate", async (db) => {
      const { stage, reportId, ...details } = body;
      const event = (await db.query(
        `INSERT INTO release_events (candidate_id, actor_id, stage, report_id, details)
         SELECT candidate_id, $3, $4, $5, $6::jsonb FROM improvement_candidates WHERE candidate_id = $1 AND project_id = $2
         RETURNING stage, promotion_status, risk`,
        [params.improvementId, params.projectId, actor.id, stage, reportId ?? null, JSON.stringify(details)])).rows[0];
      if (!event) throw new LearningError(404, "NOT_FOUND");
      return { id: params.improvementId, body: event };
    }));

  route("POST", "/improvement-candidates/:improvementId/evaluations",
    object(["corpusVersion", "taskId", "baselineInstructions"],
      { corpusVersion: text(100), taskId: uuid, baselineInstructions: text(10000) }),
    async (actor, { params, body }) => write(pool, actor, params.projectId, "evaluation.requested", "evaluation_run",
      async (db) => {
        // The trigger derives phase, candidate instructions and both versions.
        const row = (await db.query(
          `INSERT INTO evaluation_runs (organization_id, project_id, candidate_id, corpus_id, task_id, phase,
             baseline_instructions, candidate_instructions, baseline_version, candidate_version, created_by)
           SELECT $1, $2, $3, id, $5, 'BENCHMARK', $6, '', '', '', $7 FROM replay_corpora
            WHERE project_id = $2 AND corpus_version = $4
           RETURNING id AS "evaluationId", phase`,
          [actor.organizationId, params.projectId, params.improvementId, body.corpusVersion, body.taskId,
            body.baselineInstructions, actor.id])).rows[0];
        if (!row) throw new LearningError(404, "CORPUS_NOT_FOUND");
        return { id: row.evaluationId, body: row };
      }));

  // The explicit yes to spending: without it there is no job, and the worker checks the ceiling before calling.
  route("POST", "/evaluations/:evaluationId/spend-approval",
    object(["maxCostChf"], { maxCostChf: { type: "number", exclusiveMinimum: 0, maximum: 1000 } }),
    async (actor, { params, body }) => {
      if (actor.role !== "ADMIN") throw new AuthError("FORBIDDEN");
      return write(pool, actor, params.projectId, "evaluation.spend_approved", "evaluation_run", async (db) => {
        const run = (await db.query("SELECT id, task_id FROM evaluation_runs WHERE id = $1 AND project_id = $2",
          [params.evaluationId, params.projectId])).rows[0];
        if (!run) throw new LearningError(404, "NOT_FOUND");
        await db.query("INSERT INTO evaluation_spend_approvals (evaluation_id, max_cost_chf, approved_by) VALUES ($1,$2,$3)",
          [run.id, body.maxCostChf, actor.id]);
        // The stored spelling of the id: the caller's may be uppercase, and request and job keys compare as text.
        // Queue and job type of apps/worker/src/evaluation-runner.ts.
        await db.query(
          `INSERT INTO jobs (queue, job_type, payload, idempotency_key, correlation_id, project_id, task_id)
           VALUES ('evaluation', 'EVALUATION_RUN', $1::jsonb, 'evaluation:' || $2::text, $2::text, $3, $4)`,
          [JSON.stringify({ evaluationId: run.id }), run.id, params.projectId, run.task_id]);
        return { id: run.id, body: { evaluationId: run.id, queued: true },
          evidence: { maxCostChf: body.maxCostChf } };
      });
    });
}
