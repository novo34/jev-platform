import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser } from "@jev/auth";
import {
  DISCARDABLE_STATUSES, decisionBlockers, readReviewState, readRollbackState, readStagingSendState, readTaskChanges, readTaskMigrations,
  rollbackBlockers, stagingBlockers,
  type GitHubOperations, type ReviewState, type StagingSendState
} from "@jev/control";
import { REWORKABLE_STATUSES, readCoordination, readReworkReasons } from "@jev/execution-plan";
import { requireAuthenticatedUser } from "./auth.js";

// PLT-021. Read model of the human review of one task. Decisions and the merge go
// through /control/commands; this only reports what exists and what is allowed.
export interface VerificationReport {
  source: "SIGNED_REPORT" | "VERIFIER_RUN"; verdict: string | null; commitSha: string | null; issuer: string | null; issuedAt: string | null;
  reasons: unknown[]; criteria: unknown[]; evidence: unknown[];
}

/**
 * The only place the review reads a verification report from: the signed one attached to the last VERIFIED
 * transition or else the verifier run of the reviewed commit (PLT-015, unsigned). It is shown as
 * recorded; a signature is judged by the merge, not here.
 */
export async function readVerificationReport(pool: Pool, taskId: string, commitSha: string | null): Promise<VerificationReport | null> {
  const row = (await pool.query(
    `SELECT evidence->'technicalVerification'->>'payload' AS payload FROM task_state_history
      WHERE task_id = $1 AND to_status = 'VERIFIED' ORDER BY created_at DESC, id DESC LIMIT 1`, [taskId])).rows[0];
  if (!row?.payload) {
    const run = (await pool.query(
      `SELECT metadata, model, finished_at FROM task_runs
        WHERE task_id = $1 AND head_sha = $2 AND status = 'SUCCEEDED' ORDER BY finished_at DESC LIMIT 1`,
      [taskId, commitSha])).rows[0];
    if (run) {
      const { verdict = null, reasons = [], criteria = [], evidence = [] } = run.metadata;
      return { source: "VERIFIER_RUN", verdict, commitSha, issuer: run.model, issuedAt: run.finished_at.toISOString(),
        reasons, criteria, evidence };
    }
    return null;
  }
  try {
    const report = JSON.parse(Buffer.from(row.payload, "base64url").toString("utf8")) as Record<string, unknown>;
    const text = (value: unknown) => typeof value === "string" ? value : null;
    return { source: "SIGNED_REPORT", verdict: text(report.result), commitSha: text(report.commitSha),
      issuer: text(report.issuer), issuedAt: text(report.issuedAt), reasons: [], criteria: [], evidence: [] };
  } catch {
    return null;
  }
}

async function mergeAction(pool: Pool, operations: GitHubOperations | undefined, actor: AuthenticatedUser,
  projectId: string, taskId: string, state: ReviewState) {
  const reasons: string[] = [];
  if (actor.role !== "ADMIN") reasons.push("ADMIN_REQUIRED");
  if (state.status !== "APPROVED") reasons.push("TASK_NOT_APPROVED");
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
  return {
    rework: { ...action(developerRunner, "DEVELOPER_RUNNER_DISABLED", REWORKABLE_STATUSES.includes(status), "TASK_NOT_REWORKABLE"),
      motive: await readReworkReasons(pool, taskId), run: await last("handoff_id") },
    busy: row.busy as boolean,
    nextStep: action(developerRunner, "DEVELOPER_RUNNER_DISABLED", status === "RUNNING", "TASK_NOT_RUNNING"),
    verify: { ...action(verifierRunner, "VERIFIER_RUNNER_DISABLED", status === "VERIFYING", "TASK_NOT_VERIFYING"),
      run: await last("head_sha") }
  };
}

export function registerReviewRoutes(app: FastifyInstance, pool: Pool, operations?: GitHubOperations,
  stagingDeployer = false, developerRunner = false, verifierRunner = false): void {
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
                  t.acceptance_criteria AS criteria, o.objective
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
        const sendReasons = stagingBlockers(send, actor, await may("project:write"), stagingDeployer, operations !== undefined);
        const agents = await agentActions(pool, task.id, task.status, await may("project:write"),
          operations !== undefined, developerRunner, verifierRunner);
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
          report: await readVerificationReport(pool, task.id, state.commitSha),
          decisions,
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
