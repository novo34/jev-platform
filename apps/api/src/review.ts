import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser } from "@jev/auth";
import {
  DISCARDABLE_STATUSES, decisionBlockers, readReviewState, readRollbackState, readStagingSendState, readTaskChanges, readTaskMigrations,
  rollbackBlockers, stagingBlockers,
  type GitHubOperations, type ReviewState, type StagingSendState
} from "@jev/control";
import { REWORKABLE_STATUSES, lastPublishedCommit, readCoordination, readReworkReasons } from "@jev/execution-plan";
import { readTaskAdaptive } from "./adaptive.js";
import { documentationState } from "./artifacts.js";
import { requireAuthenticatedUser } from "./auth.js";
import { readVisual } from "./visual.js";

// PLT-021. Read model of the human review of one task. Decisions and the merge go
// through /control/commands; this only reports what exists and what is allowed.
export interface VerificationReport {
  source: "SIGNED_REPORT" | "VERIFIER_RUN"; verdict: string | null; commitSha: string | null; issuer: string | null; issuedAt: string | null;
  reasons: unknown[]; criteria: unknown[]; evidence: unknown[];
}

/**
 * The only place the review reads a verification report from: the signed one attached to the last VERIFIED
 * transition or else the verifier run of the reviewed commit (PLT-015, unsigned). It is shown as
 * recorded; a signature is judged by the merge, not here. The signed payload only holds the verdict:
 * its criteria and evidence come from the verifier run of that same commit.
 */
export async function readVerificationReport(pool: Pool, taskId: string, commitSha: string | null): Promise<VerificationReport | null> {
  const row = (await pool.query(
    `SELECT evidence->'technicalVerification'->>'payload' AS payload FROM task_state_history
      WHERE task_id = $1 AND to_status = 'VERIFIED' ORDER BY created_at DESC, id DESC LIMIT 1`, [taskId])).rows[0];
  const runOf = async (sha: string | null) => (await pool.query(
    `SELECT metadata, model, finished_at FROM task_runs
      WHERE task_id = $1 AND head_sha = $2 AND status = 'SUCCEEDED' ORDER BY finished_at DESC LIMIT 1`, [taskId, sha])).rows[0];
  if (!row?.payload) {
    const run = await runOf(commitSha);
    if (run) {
      const { verdict = null, reasons = [], criteria = [], evidence = [] } = run.metadata;
      return { source: "VERIFIER_RUN", verdict, commitSha, issuer: run.model, issuedAt: run.finished_at.toISOString(),
        reasons, criteria, evidence };
    }
    return null;
  }
  let report: Record<string, unknown>;
  try {
    report = JSON.parse(Buffer.from(row.payload, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const text = (value: unknown) => typeof value === "string" ? value : null;
  const { criteria = [], evidence = [] } = (await runOf(text(report.commitSha)))?.metadata ?? {};
  return { source: "SIGNED_REPORT", verdict: text(report.result), commitSha: text(report.commitSha),
    issuer: text(report.issuer), issuedAt: text(report.issuedAt), reasons: [], criteria, evidence };
}

async function mergeAction(pool: Pool, operations: GitHubOperations | undefined, actor: AuthenticatedUser,
  projectId: string, taskId: string, state: ReviewState) {
  const reasons: string[] = [];
  if (actor.role !== "ADMIN") reasons.push("ADMIN_REQUIRED");
  if (state.status !== "APPROVED") reasons.push("TASK_NOT_APPROVED");
  if (state.documentationBlocked) reasons.push("DOCUMENTATION_IMPACT_UNRESOLVED");
  const rows = (await pool.query(
    `SELECT status, command_id, actor_id FROM github_operations
      WHERE task_id = $1 AND action = 'GITHUB_MERGE_PR' AND status <> 'FAILED' ORDER BY created_at DESC`, [taskId])).rows;
  const previous = rows.map((row) => row.status);
  if (previous.includes("SUCCESS")) reasons.push("ALREADY_MERGED");
  else if (previous.length) reasons.push("MERGE_OUTCOME_UNKNOWN");
  if (!operations) reasons.push("GITHUB_NOT_CONFIGURED");
  if (!state.pullRequest) reasons.push("NO_PULL_REQUEST");
  if (!state.commitSha) reasons.push("REVISION_NOT_INTEGRATED");
  if (operations && state.repository && state.pullRequest && state.commitSha) {
    reasons.push(...await operations.mergeBlockers({ organizationId: actor.organizationId, projectId,
      repositoryId: state.repository.id, repositoryFullName: state.repository.fullName, taskId, userId: actor.id,
      pullRequestNumber: state.pullRequest.number, commitSha: state.commitSha }));
  }
  // The ledger only lets the person who sent the merge repeat that command, which checks GitHub.
  const mine = rows.find((row) => row.status !== "SUCCESS" && row.actor_id === actor.id);
  return { allowed: reasons.length === 0, reasons, unconfirmedCommandId:
    mine && actor.role === "ADMIN" && state.status === "APPROVED" ? mine.command_id as string : null };
}

/** PLT-048: hygiene, cleanup evidence and debt delta of the latest verification that analyzed them. */
async function readHygiene(pool: Pool, taskId: string) {
  const run = (await pool.query(
    `SELECT head_sha AS "commitSha", metadata -> 'hygiene' AS hygiene, metadata -> 'hygieneOnly' AS "hygieneOnly" FROM task_runs
      WHERE task_id = $1 AND head_sha IS NOT NULL AND metadata ? 'hygiene' ORDER BY created_at DESC, id DESC LIMIT 1`, [taskId]
  )).rows[0];
  if (!run) return null;
  const justifications = (await pool.query(
    `SELECT a.evidence ->> 'key' AS key, a.evidence ->> 'reason' AS reason, a.evidence ->> 'expiresAt' AS "expiresAt",
            u.display_name AS "actorName", a.created_at AS "createdAt"
       FROM audit_events a LEFT JOIN users u ON u.id::text = a.actor_id
      WHERE a.task_id = $1 AND a.actor_type = 'USER' AND a.action = 'hygiene.justified' ORDER BY a.created_at, a.id LIMIT 100`, [taskId]
  )).rows;
  return { commitSha: run.commitSha as string, hygieneOnly: run.hygieneOnly === true, ...run.hygiene as { status: string; blockers: string[] }, justifications };
}

/** Progress of the latest deployment job. Only messages the staging job wrote (already redacted) leave. */
function stagingRun(job: StagingSendState["job"]) {
  if (!job) return null;
  const failed = typeof job.result?.failedStage === "string" ? job.result.failedStage : null;
  const stages = Array.isArray(job.result?.stages) ? job.result.stages as Array<{ stage: string; detail: string }> : [];
  const detail = stages.find((stage) => stage.stage === failed)?.detail;
  const error = job.lastError && /^(invalid )?staging /.test(job.lastError) ? job.lastError : null;
  return { status: job.status, reason: failed ? `${failed}${detail ? `: ${detail}` : ""}` : error };
}

/** Return of staging to its last READY revision, when this task's deployment is what left it broken. */
async function rollbackAction(pool: Pool, projectId: string, taskId: string, mayRollback: boolean, enabled: boolean) {
  const state = await readRollbackState(pool, projectId, taskId);
  if (!state) return null;
  const reasons = rollbackBlockers(state, mayRollback, enabled);
  return {
    allowed: reasons.length === 0, reasons, fromRevision: state.from?.revision ?? null,
    toRevision: state.to?.revision ?? null, migrationsApplied: state.migrationsApplied,
    run: state.job && { ...stagingRun(state.job)!, outcome: typeof state.job.result?.outcome === "string" ? state.job.result.outcome : null }
  };
}

/** PLT-016: a task without an open run can be given up, which releases the resources it holds. */
function discardAction(mayDecide: boolean, status: string, busy: boolean) {
  const reasons = [...(mayDecide ? [] : ["ROLE_NOT_ALLOWED"]),
    ...(DISCARDABLE_STATUSES.includes(status) ? [] : ["TASK_NOT_DISCARDABLE"]), ...(busy ? ["RUN_EXISTS"] : [])];
  return { allowed: reasons.length === 0, reasons };
}

/**
 * PLT-048: the published head was rejected by hygiene alone and every blocker has a justification in
 * force. Only to offer the button: the database decides when it is asked (migration 0048).
 */
async function mayRepeatVerification(pool: Pool, taskId: string): Promise<boolean> {
  const head = await lastPublishedCommit(pool, taskId);
  if (!head) return false;
  const run = (await pool.query(
    `SELECT metadata FROM task_runs WHERE task_id = $1 AND head_sha = $2 AND status = 'SUCCEEDED'
      ORDER BY created_at DESC, id DESC LIMIT 1`, [taskId, head.sha])).rows[0]?.metadata;
  if (run?.verdict !== "REJECTED" || run.hygieneOnly !== true) return false;
  const justified = new Set((await pool.query(
    `SELECT evidence ->> 'key' AS key FROM audit_events WHERE task_id = $1 AND actor_type = 'USER'
      AND action = 'hygiene.justified' AND (evidence ->> 'expiresAt')::timestamptz > NOW()`, [taskId]
  )).rows.map((row) => row.key));
  return run.hygiene.blockers.every((key: string) => justified.has(key));
}

/**
 * What a person can launch from the review: a correction by the developer and a verification. The
 * server repeats every check when asked, and only then looks at GitHub (moved branch, CI).
 */
async function agentActions(pool: Pool, taskId: string, status: string, mayWrite: boolean,
  github: boolean, developerRunner: boolean, verifierRunner: boolean) {
  const row = (await pool.query(
    `SELECT p.status AS "projectStatus",
            EXISTS (SELECT 1 FROM github_operations g WHERE g.task_id = t.id AND g.action = 'GITHUB_CREATE_PR'
                     AND g.status = 'SUCCESS') AS "pullRequest",
            EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = t.id AND r.finished_at IS NULL) AS busy
       FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = $1`, [taskId])).rows[0];
  const last = async (column: "handoff_id" | "head_sha") => {
    const run = (await pool.query(
      `SELECT status, metadata ->> 'error' AS error, metadata ->> 'verdict' AS verdict FROM task_runs
        WHERE task_id = $1 AND ${column} IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1`, [taskId])).rows[0];
    return run ? { status: run.status as string, error: run.error as string | null, verdict: run.verdict as string | null } : null;
  };
  const action = (enabled: boolean, disabled: string, statusOk: boolean, wrongStatus: string) => {
    const reasons = [
      ...(mayWrite ? [] : ["ROLE_NOT_ALLOWED"]), ...(enabled ? [] : [disabled]),
      ...(github ? [] : ["GITHUB_NOT_CONFIGURED"]), ...(statusOk ? [] : [wrongStatus]),
      ...(row.projectStatus === "ACTIVE" ? [] : ["PROJECT_NOT_ACTIVE"]),
      ...(row.pullRequest ? [] : ["NO_PULL_REQUEST"]), ...(row.busy ? ["RUN_EXISTS"] : [])
    ];
    return { allowed: reasons.length === 0, reasons };
  };
  const sameHead = ["RUNNING", "VERIFYING"].includes(status) && await mayRepeatVerification(pool, taskId);
  return {
    rework: { ...action(developerRunner, "DEVELOPER_RUNNER_DISABLED", REWORKABLE_STATUSES.includes(status), "TASK_NOT_REWORKABLE"),
      motive: await readReworkReasons(pool, taskId), run: await last("handoff_id") },
    busy: row.busy as boolean,
    nextStep: action(developerRunner, "DEVELOPER_RUNNER_DISABLED", status === "RUNNING", "TASK_NOT_RUNNING"),
    verify: { ...action(verifierRunner, "VERIFIER_RUNNER_DISABLED", status === "VERIFYING" || sameHead, "TASK_NOT_VERIFYING"),
      sameHead, run: await last("head_sha") }
  };
}

export function registerReviewRoutes(app: FastifyInstance, pool: Pool, operations?: GitHubOperations,
  stagingDeployer = false, developerRunner = false, verifierRunner = false,
  selfDevelopment = false): void {
  // PLT-048: only a project administrator, one blocker of the latest analysis at a time, audited and expiring.
  app.post<{ Params: { taskId: string }; Body: { key: string; reason: string; expiresAt: string } }>(
    "/tasks/:taskId/hygiene-justifications",
    { schema: {
      params: { type: "object", required: ["taskId"], properties: { taskId: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } } },
      body: { type: "object", required: ["key", "reason", "expiresAt"], additionalProperties: false, properties: {
        key: { type: "string", minLength: 1, maxLength: 400 }, reason: { type: "string", pattern: "\\S", maxLength: 1000 },
        expiresAt: { type: "string", format: "date-time" } } }
    } },
    async (request, reply) => {
      try {
        const actor = await requireAuthenticatedUser(pool, request);
        const task = (await pool.query(
          `SELECT t.id, t.project_id AS "projectId", p.organization_id AS "organizationId"
             FROM tasks t JOIN projects p ON p.id = t.project_id
            WHERE t.id::text = lower($1) AND p.organization_id = $2`, [request.params.taskId, actor.organizationId])).rows[0];
        if (!task) return reply.code(404).send({ error: "NOT_FOUND" });
        if (actor.role === "CLIENT") throw new AuthError("FORBIDDEN");
        // Same as the review: a project the actor cannot see looks like a task that does not exist.
        const visible = await authorizeProject(pool, actor, task.projectId, "project:read").then(() => true, (error: unknown) => {
          if (error instanceof AuthError) return false;
          throw error;
        });
        if (!visible) return reply.code(404).send({ error: "NOT_FOUND" });
        await authorizeProject(pool, actor, task.projectId, "project:admin");
        const { key, reason, expiresAt } = request.body;
        if (!(Date.parse(expiresAt) > Date.now())) return reply.code(400).send({ error: "EXPIRY_NOT_IN_THE_FUTURE" });
        if (!(await readHygiene(pool, task.id))?.blockers.includes(key)) return reply.code(409).send({ error: "NOT_A_BLOCKER" });
        await pool.query(
          `INSERT INTO audit_events (organization_id, project_id, task_id, actor_type, actor_id, action,
             target_type, target_id, result, evidence)
           VALUES ($1, $2, $3, 'USER', $4, 'hygiene.justified', 'task', $5, 'SUCCESS', $6::jsonb)`,
          [task.organizationId, task.projectId, task.id, actor.id, task.id, JSON.stringify({ key, reason, expiresAt })]);
        return reply.code(201).send({ key, expiresAt });
      } catch (error) {
        if (error instanceof AuthError) {
          const status = error.code === "UNAUTHENTICATED" || error.code === "INVALID_CREDENTIALS" ? 401 : 403;
          return reply.code(status).send({ error: error.code });
        }
        request.log.error(error);
        return reply.code(500).send({ error: "INTERNAL_ERROR" });
      }
    });

  app.get<{ Params: { taskId: string } }>(
    "/tasks/:taskId/review",
    { schema: { params: { type: "object", required: ["taskId"],
      properties: { taskId: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } } } } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const notFound = () => reply.code(404).send({ error: "NOT_FOUND" });
      try {
        const actor = await requireAuthenticatedUser(pool, request);
        if (actor.role === "CLIENT") throw new AuthError("FORBIDDEN");
        const { taskId } = request.params;
        const task = (await pool.query(
          `SELECT t.id, t.project_id AS "projectId", p.name AS "projectName", t.title, t.status, t.risk,
                  -- A task started from an order keeps its criteria in the contract of that order.
                  CASE WHEN jsonb_array_length(t.acceptance_criteria) > 0 THEN t.acceptance_criteria ELSE coalesce((
                    SELECT jsonb_path_query_array(c.document, '$.acceptance_criteria[*].criterion')
                      FROM acceptance_contracts c JOIN intent_briefs i ON i.id = c.intent_id
                     WHERE i.order_id = t.order_id ORDER BY i.version DESC, c.version DESC LIMIT 1), '[]') END AS criteria,
                  o.objective
             FROM tasks t JOIN projects p ON p.id = t.project_id LEFT JOIN orders o ON o.id = t.order_id
            WHERE t.id::text = lower($1) AND p.organization_id = $2`, [taskId, actor.organizationId])).rows[0];
        if (!task) return notFound();
        const may = (permission: "project:read" | "project:write" | "project:admin") =>
          authorizeProject(pool, actor, task.projectId, permission).then(() => true, (error: unknown) => {
            if (error instanceof AuthError) return false;
            throw error;
          });
        // A project the actor cannot see looks like a task that does not exist.
        if (!await may("project:read")) return notFound();

        const state = (await readReviewState(pool, task.projectId, task.id))!;
        const send = (await readStagingSendState(pool, actor.id, task.projectId, task.id))!;
        // PLT-038: work on JEV's own repositories.
        const self = (await pool.query(
          "SELECT jev_rollback_proven(id) AS proven FROM repositories WHERE id = $1 AND jev_is_self_repository(full_name)",
          [state.repository?.id ?? null])).rows[0];
        const off = self && !selfDevelopment ? ["SELF_DEVELOPMENT_DISABLED"] : [];
        const sendReasons = [...off, ...stagingBlockers(send, actor, await may("project:write"), stagingDeployer, operations !== undefined)];
        const agents = await agentActions(pool, task.id, task.status, await may("project:write"),
          operations !== undefined, developerRunner, verifierRunner);
        for (const action of [agents.rework, agents.nextStep, agents.verify]) {
          action.reasons.unshift(...off);
          action.allowed &&= !off.length;
        }
        const canDecide = await may("project:admin");
        const action = (decision: "APPROVED" | "CHANGES_REQUESTED" | "REJECTED") => {
          const reasons = [...(canDecide ? [] : ["ROLE_NOT_ALLOWED"]), ...decisionBlockers(state, decision)];
          return { allowed: reasons.length === 0, reasons };
        };
        // Stage evidence of the deployment, when the staging job left it.
        const stages = state.deployment ? (await pool.query(
          `SELECT result->'stages' AS stages FROM jobs
            WHERE project_id = $1 AND job_type = 'STAGING_DEPLOY' AND result->>'deploymentId' = $2
            ORDER BY created_at DESC LIMIT 1`, [task.projectId, state.deployment.id])).rows[0]?.stages : null;
        const decisions = (await pool.query(
          `SELECT a.id, a.decision, a.stale, a.commit_sha AS "commitSha", a.created_at AS "createdAt",
                  a.evidence->>'comment' AS comment, u.display_name AS "actorName"
             FROM approvals a JOIN users u ON u.id = a.actor_user_id
            WHERE a.task_id = $1 ORDER BY a.created_at DESC, a.id LIMIT 20`, [task.id])).rows;

        const promotion = (await pool.query(
          `SELECT result->'promotion' AS promotion FROM github_operations
            WHERE task_id = $1 AND action = 'GITHUB_MERGE_PR' AND status = 'SUCCESS' AND result ? 'promotion'`,
          [task.id])).rows[0]?.promotion ?? null;

        return reply.send({
          task,
          selfDevelopment: self ? { enabled: selfDevelopment, rollbackProven: self.proven as boolean } : null,
          repository: state.repository,
          staging: state.deployment && { ...state.deployment, stages: Array.isArray(stages)
            ? stages.map((s: { stage: string; status: string }) => ({ stage: s.stage, status: s.status })) : null },
          commitSha: state.commitSha,
          stagingRun: stagingRun(send.job),
          rollback: await rollbackAction(pool, task.projectId, task.id, canDecide, stagingDeployer),
          pullRequest: state.pullRequest,
          changes: await readTaskChanges(pool, task.id),
          migrations: await readTaskMigrations(pool, task.id),
          promotion,
          documentation: await documentationState(pool, task.id),
          report: await readVerificationReport(pool, task.id, state.commitSha),
          decisions,
          hygiene: await readHygiene(pool, task.id),
          adaptive: (await readTaskAdaptive(pool, [task.id]))[task.id] ?? null,
          canJustify: canDecide,
          canWrite: await may("project:write"),
          visual: await readVisual(pool, task.id),
          agents,
          coordination: await readCoordination(pool, task.id),
          actions: {
            discard: discardAction(canDecide, task.status, agents.busy),
            nextStep: agents.nextStep,
            sendToStaging: { allowed: sendReasons.length === 0, reasons: sendReasons, commitSha: send.commitSha },
            approve: action("APPROVED"), requestChanges: action("CHANGES_REQUESTED"), reject: action("REJECTED"),
            merge: await mergeAction(pool, operations, actor, task.projectId, task.id, state)
          }
        });
      } catch (error) {
        if (error instanceof AuthError) {
          const status = error.code === "UNAUTHENTICATED" || error.code === "INVALID_CREDENTIALS" ? 401 : 403;
          return reply.code(status).send({ error: error.code });
        }
        request.log.error(error);
        return reply.code(500).send({ error: "INTERNAL_ERROR" });
      }
    });
}
