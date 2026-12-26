import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser } from "@jev/auth";
import { SECRET_PATTERN } from "@jev/execution-plan";
import { requireAuthenticatedUser } from "./auth.js";

// PLT-045. Health is derived from task_runs and cost_events; only what they cannot say is stored
// (migration 0053). Candidates are proposals: no route here writes anything but those three tables and
// the audit. Their text is untrusted; only an approved replay (evaluation.ts) sends it to a model.
// The rules live in the database.

const PAGE = 100;

export class LearningError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

/** Activations of an agent role are its finished runs; the request id of their cost is handoff or run id. */
const ROLE_HEALTH = `
  WITH runs AS (
    SELECT CASE WHEN r.handoff_id IS NOT NULL THEN 'developer' ELSE 'verifier' END AS skill_id, r.id, r.status,
           r.finished_at, EXTRACT(EPOCH FROM r.finished_at - r.started_at) * 1000 AS latency_ms,
           r.metadata ? 'rework' AS rework, r.metadata ->> 'verdict' AS verdict, r.task_id,
           (SELECT SUM(c.amount) FROM cost_events c WHERE c.project_id = $1 AND c.task_id = r.task_id AND c.currency = 'CHF'
               AND c.usage ->> 'requestId' = COALESCE(r.handoff_id, r.id)::text) AS cost,
           EXISTS (SELECT 1 FROM skill_observations o WHERE o.project_id = $1 AND o.outcome = 'FALSE_ACTIVATION'
               AND o.skill_id = CASE WHEN r.handoff_id IS NOT NULL THEN 'developer' ELSE 'verifier' END
               AND o.source_event = 'task_run:' || r.id) AS misfired
      FROM task_runs r JOIN tasks t ON t.id = r.task_id
     WHERE t.project_id = $1 AND r.started_at IS NOT NULL AND r.finished_at IS NOT NULL
       AND (r.handoff_id IS NOT NULL OR r.head_sha IS NOT NULL)
  )
  SELECT skill_id, count(*)::int AS activation_count,
         count(*) FILTER (WHERE status = 'SUCCEEDED' AND NOT misfired)::int AS successful_activations,
         avg(cost)::float8 AS average_cost, avg(latency_ms)::float8 AS average_latency_ms,
         CASE WHEN skill_id = 'developer' THEN avg(rework::int)::float8 END AS correction_rate,
         CASE WHEN skill_id = 'developer' THEN
           (SELECT avg((v.verdict = 'REJECTED')::int)::float8 FROM runs v
             WHERE v.skill_id = 'verifier' AND v.verdict IN ('PASSED', 'REJECTED')
               AND v.task_id IN (SELECT d.task_id FROM runs d WHERE d.skill_id = 'developer')) END AS verifier_failure_rate,
         max(finished_at) AS latest,
         (array_agg('task_run:' || id ORDER BY finished_at DESC))[1:20] AS evidence
    FROM runs GROUP BY skill_id`;

const OBSERVED = `
  SELECT skill_id,
         count(*) FILTER (WHERE kind = 'ACTIVATION')::int AS activations,
         count(*) FILTER (WHERE outcome = 'SUCCEEDED')::int AS successes,
         count(*) FILTER (WHERE outcome = 'FALSE_ACTIVATION')::int AS false_activations,
         count(*) FILTER (WHERE kind = 'MISSED_ACTIVATION')::int AS missed_activations,
         avg(corrected::int)::float8 AS correction_rate, avg(cost_chf)::float8 AS average_cost,
         avg(latency_ms)::float8 AS average_latency_ms, max(overlap_score)::float8 AS overlap_score,
         max(created_at) AS latest,
         (array_agg('skill_observation:' || id ORDER BY created_at DESC))[1:20] AS evidence
    FROM skill_observations WHERE project_id = $1 GROUP BY skill_id`;

/** Latest replay report of the proposals that name the skill in affected_contracts (PLT-046). */
const BENCHMARKS = `
  SELECT DISTINCT ON (a.skill) a.skill AS skill_id, r.verdict, r.evaluation_id,
         EXISTS (SELECT 1 FROM release_events x WHERE x.candidate_id = i.candidate_id AND x.stage IN ('REJECTED', 'ROLLED_BACK')) AS dropped
    FROM improvement_candidates i JOIN counterfactual_reports r ON r.candidate_id = i.candidate_id
    CROSS JOIN LATERAL jsonb_array_elements_text(i.affected_contracts) a(skill)
   WHERE i.project_id = $1 ORDER BY a.skill, r.created_at DESC`;

/** Foundation skill-health-report, with null instead of an invented zero where nothing was measured. */
async function skillHealth(db: Pool, projectId: string) {
  const [roles, runs, observed, benchmarks] = await Promise.all([
    db.query("SELECT id FROM agent_roles ORDER BY id"),
    db.query(ROLE_HEALTH, [projectId]),
    db.query(OBSERVED, [projectId]),
    db.query(BENCHMARKS, [projectId])
  ]);
  const derived = new Map(runs.rows.map((row) => [row.skill_id as string, row]));
  const seen = new Map(observed.rows.map((row) => [row.skill_id as string, row]));
  const tested = new Map(benchmarks.rows.map((row) => [row.skill_id as string, row]));
  const isRole = new Set(roles.rows.map((row) => row.id as string));
  return [...new Set([...isRole, ...[...seen.keys()].sort()])].map((skill_id) => {
    const run = derived.get(skill_id);
    const note = seen.get(skill_id);
    const bench = tested.get(skill_id);
    const role = isRole.has(skill_id);
    // For a skill that is not a role, the observations are the only source of its activations.
    const manual = !role && note?.activations ? note : undefined;
    const latest = [run?.latest, note?.latest].filter(Boolean).sort((a: Date, b: Date) => b.getTime() - a.getTime())[0];
    return {
      skill_id,
      subject: role ? "AGENT_ROLE" : "SKILL",
      activation_count: run?.activation_count ?? manual?.activations ?? null,
      successful_activations: run?.successful_activations ?? manual?.successes ?? null,
      false_activations: manual?.false_activations ?? (note?.false_activations || null),
      missed_activations: note?.missed_activations || null,
      verifier_failure_rate: run?.verifier_failure_rate ?? null,
      correction_rate: run?.correction_rate ?? manual?.correction_rate ?? null,
      average_cost: run?.average_cost ?? manual?.average_cost ?? null,
      average_latency_ms: run?.average_latency_ms ?? manual?.average_latency_ms ?? null,
      overlap_score: note?.overlap_score ?? null,
      freshness: latest ? (latest as Date).toISOString() : null,
      // Only a passed replay of a live proposal supports IMPROVE; nothing measured supports the rest.
      benchmark_status: bench?.verdict ?? "NOT_RUN",
      recommendation: bench?.verdict === "PASS" && !bench.dropped ? "IMPROVE" : "DEFER",
      merge_target: null,
      evidence: [...(run?.evidence ?? []), ...(note?.evidence ?? []), ...(bench ? [`counterfactual_report:${bench.evaluation_id}`] : [])]
    };
  });
}

const LEARNING = `candidate_id, version, kind, scope, statement, confidence::float8 AS confidence, evidence,
  contradictions, source_events, status, reason, created_at AS "createdAt"`;
const IMPROVEMENT = `candidate_id, problem, evidence, improvement_type, proposed_change, expected_benefit, risk,
  affected_contracts, rollback_concept, evaluation_plan, status, created_at AS "createdAt"`;

/** One write and its audit, or neither. Without an action the database audits it itself. */
export async function write<T>(pool: Pool, actor: AuthenticatedUser, projectId: string, action: string | null, targetType: string,
  run: (db: PoolClient) => Promise<{ id: string; body: T; evidence?: object }>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const { id, body, evidence } = await run(db);
    if (action) await db.query(
      `INSERT INTO audit_events (organization_id, project_id, actor_type, actor_id, action, target_type, target_id, result, evidence)
       VALUES ($1, $2, 'USER', $3, $4, $5, $6, 'SUCCESS', $7::jsonb)`,
      [actor.organizationId, projectId, actor.id, action, targetType, id, JSON.stringify(evidence ?? {})]);
    await db.query("COMMIT");
    return body;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    const { code, message } = error as { code?: string; message: string };
    if (code === "23505") throw new LearningError(409, "ALREADY_RECORDED");
    if (code === "23514") throw new LearningError(400, /^[A-Z_]+$/.test(message) ? message : "INVALID_INPUT");
    throw error;
  } finally {
    db.release();
  }
}

export function assertSafe(body: unknown): void {
  if (typeof body === "string") {
    if (!body.trim() || body.includes("\u0000")) throw new LearningError(400, "INVALID_INPUT");
    if (SECRET_PATTERN.test(body)) throw new LearningError(400, "CREDENTIAL_REJECTED");
  } else if (body && typeof body === "object") {
    Object.values(body).forEach(assertSafe);
  }
}

export const uuid = { type: "string", format: "uuid" } as const;
export const object = (required: string[], properties: Record<string, object>) =>
  ({ type: "object", additionalProperties: false, required, properties }) as const;
export const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength }) as const;
export const list = (minItems: number, maxLength: number) =>
  ({ type: "array", minItems, maxItems: 50, uniqueItems: true, items: text(maxLength) }) as const;
const skill = { type: "string", maxLength: 100, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$" } as const;
const rate = { type: "number", minimum: 0, maximum: 1 } as const;

interface Request {
  Params: { projectId: string; candidateId: string; improvementId: string; evaluationId: string };
  Body: Record<string, any>;
}
type Run = (actor: AuthenticatedUser, request: FastifyRequest<Request>) => Promise<object>;

/** Session, project visibility, project:write and secret screening for every project route. */
export function projectRoutes(app: FastifyInstance, pool: Pool) {
  return function route(method: "GET" | "POST", url: string, body: object | undefined, run: Run): void {
    app.route<Request>({
      method, url: `/projects/:projectId${url}`,
      schema: {
        params: { type: "object", required: ["projectId"], properties: { projectId: uuid, candidateId: uuid, improvementId: uuid, evaluationId: uuid } },
        ...(body ? { body } : {})
      },
      handler: async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        try {
          const actor = await requireAuthenticatedUser(pool, request);
          if (actor.role === "CLIENT") throw new AuthError("FORBIDDEN");
          // A project the actor cannot see looks like one that does not exist.
          await authorizeProject(pool, actor, request.params.projectId, "project:read").catch((error: unknown) => {
            throw error instanceof AuthError ? new LearningError(404, "NOT_FOUND") : error;
          });
          if (method === "POST") {
            await authorizeProject(pool, actor, request.params.projectId, "project:write");
            assertSafe(request.body);
          }
          return reply.code(method === "POST" ? 201 : 200).send(await run(actor, request));
        } catch (error) {
          if (error instanceof LearningError) return reply.code(error.status).send({ error: error.code });
          if (error instanceof AuthError) {
            const status = error.code === "UNAUTHENTICATED" || error.code === "INVALID_CREDENTIALS" ? 401 : 403;
            return reply.code(status).send({ error: error.code });
          }
          reply.log.error(error);
          return reply.code(500).send({ error: "INTERNAL_ERROR" });
        }
      }
    });
  };
}

export function registerLearningRoutes(app: FastifyInstance, pool: Pool): void {
  const route = projectRoutes(app, pool);

  route("GET", "/skill-health", undefined, async (_actor, { params }) => ({ skills: await skillHealth(pool, params.projectId) }));

  route("POST", "/skill-observations",
    object(["skillId", "kind", "sourceEvent", "evidence"], {
      skillId: skill, kind: { enum: ["ACTIVATION", "MISSED_ACTIVATION", "OVERLAP"] },
      outcome: { enum: ["SUCCEEDED", "FAILED", "FALSE_ACTIVATION"] }, corrected: { type: "boolean" },
      costChf: { type: "number", minimum: 0, maximum: 1e6 }, latencyMs: { type: "integer", minimum: 0, maximum: 2e9 },
      relatedSkillId: skill, overlapScore: rate, sourceEvent: text(100), evidence: text(2000)
    }),
    async (actor, { params, body }) => write(pool, actor, params.projectId, "skill.observation_recorded", "skill_observation",
      async (db) => {
        const { id } = (await db.query(
          `INSERT INTO skill_observations (organization_id, project_id, skill_id, kind, outcome, corrected, cost_chf,
             latency_ms, related_skill_id, overlap_score, source_event, evidence, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
          [actor.organizationId, params.projectId, body.skillId, body.kind, body.outcome ?? null, body.corrected ?? null,
            body.costChf ?? null, body.latencyMs ?? null, body.relatedSkillId ?? null, body.overlapScore ?? null,
            body.sourceEvent, body.evidence, actor.id])).rows[0];
        return { id, body: { observationId: id as string } };
      }));

  route("GET", "/learning-candidates", undefined, async (_actor, { params }) => {
    // The newest revision of each candidate is the one in force.
    const found = (await pool.query(
      `SELECT * FROM (SELECT DISTINCT ON (candidate_id) ${LEARNING} FROM learning_candidates
          WHERE project_id = $1 ORDER BY candidate_id, version DESC) latest
        ORDER BY "createdAt" DESC, candidate_id LIMIT ${PAGE + 1}`, [params.projectId])).rows;
    return { candidates: found.slice(0, PAGE), truncated: found.length > PAGE };
  });

  route("POST", "/learning-candidates",
    object(["kind", "statement", "confidence", "evidence", "source_events"], {
      kind: { enum: ["OBSERVATION", "HYPOTHESIS", "PATTERN", "PROJECT_RULE", "GLOBAL_RULE", "SKILL_CANDIDATE", "POLICY_CANDIDATE"] },
      statement: text(2000), confidence: rate, evidence: list(1, 2000), contradictions: list(0, 2000), source_events: list(1, 100)
    }),
    async (actor, { params, body }) => write(pool, actor, params.projectId, "learning.candidate_recorded", "learning_candidate",
      async (db) => {
        const candidate = (await db.query(
          `INSERT INTO learning_candidates (candidate_id, version, organization_id, project_id, kind, scope, statement,
             confidence, evidence, contradictions, source_events, status, created_by)
           VALUES (gen_random_uuid(), 1, $1, $2, $3, 'PROJECT', $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, 'CANDIDATE', $9)
           RETURNING ${LEARNING}`,
          [actor.organizationId, params.projectId, body.kind, body.statement, body.confidence, JSON.stringify(body.evidence),
            JSON.stringify(body.contradictions ?? []), JSON.stringify(body.source_events), actor.id])).rows[0];
        return { id: candidate.candidate_id, body: { candidate } };
      }));

  // A revision adds contradictions (with lower confidence), rejects, or widens the scope. Nothing approves.
  route("POST", "/learning-candidates/:candidateId/revisions",
    object(["reason"], {
      reason: text(2000), contradiction: text(2000), confidence: rate, scope: { enum: ["ORGANIZATION"] },
      status: { enum: ["REJECTED"] }
    }),
    async (actor, { params, body }) => {
      // Widening is an organization decision: its administrator, with the reason, audited.
      if (body.scope && actor.role !== "ADMIN") throw new AuthError("FORBIDDEN");
      return write(pool, actor, params.projectId, body.scope ? "learning.scope_widened" : "learning.candidate_revised",
        "learning_candidate", async (db) => {
          const candidate = (await db.query(
            `INSERT INTO learning_candidates (candidate_id, version, organization_id, project_id, kind, scope, statement,
               confidence, evidence, contradictions, source_events, status, reason, created_by)
             SELECT candidate_id, version + 1, organization_id, project_id, kind, COALESCE($3, scope), statement,
                    COALESCE($4, confidence), evidence,
                    CASE WHEN $5::text IS NULL THEN contradictions ELSE contradictions || to_jsonb($5::text) END,
                    source_events, COALESCE($6, status), $7, $8
               FROM learning_candidates WHERE candidate_id = $1 AND project_id = $2 ORDER BY version DESC LIMIT 1
             RETURNING ${LEARNING}`,
            [params.candidateId, params.projectId, body.scope ?? null, body.confidence ?? null, body.contradiction ?? null,
              body.status ?? null, body.reason, actor.id])).rows[0];
          if (!candidate) throw new LearningError(404, "NOT_FOUND");
          return { id: candidate.candidate_id, body: { candidate }, evidence: { version: candidate.version, reason: body.reason } };
        });
    });

  route("GET", "/improvement-candidates", undefined, async (_actor, { params }) => {
    const found = (await pool.query(
      `SELECT ${IMPROVEMENT} FROM improvement_candidates WHERE project_id = $1
        ORDER BY created_at DESC, candidate_id LIMIT ${PAGE + 1}`, [params.projectId])).rows;
    return { candidates: found.slice(0, PAGE), truncated: found.length > PAGE };
  });

  route("POST", "/improvement-candidates",
    object(["problem", "evidence", "improvement_type", "proposed_change", "expected_benefit", "risk", "affected_contracts",
      "rollback_concept", "evaluation_plan"], {
      problem: text(2000), evidence: list(1, 100),
      improvement_type: { enum: ["SKILL", "RUNTIME", "POLICY", "DOCUMENTATION", "AGENT_CONTRACT", "TOOLING"] },
      proposed_change: text(10000), expected_benefit: text(2000), risk: { enum: ["R0", "R1", "R2", "R3", "R4"] },
      affected_contracts: list(0, 200), rollback_concept: text(2000), evaluation_plan: text(2000)
    }),
    async (actor, { params, body }) => write(pool, actor, params.projectId, "improvement.candidate_recorded",
      "improvement_candidate", async (db) => {
        const candidate = (await db.query(
          `INSERT INTO improvement_candidates (organization_id, project_id, problem, evidence, improvement_type,
             proposed_change, expected_benefit, risk, affected_contracts, rollback_concept, evaluation_plan, created_by)
           VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9::jsonb,$10,$11,$12) RETURNING ${IMPROVEMENT}`,
          [actor.organizationId, params.projectId, body.problem, JSON.stringify(body.evidence), body.improvement_type,
            body.proposed_change, body.expected_benefit, body.risk, JSON.stringify(body.affected_contracts),
            body.rollback_concept, body.evaluation_plan, actor.id])).rows[0];
        return { id: candidate.candidate_id, body: { candidate } };
      }));
}
