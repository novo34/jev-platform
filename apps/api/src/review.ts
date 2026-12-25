import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser } from "@jev/auth";
import {
  decisionBlockers, readReviewState, readStagingSendState, stagingBlockers,
  type GitHubOperations, type ReviewState, type StagingSendState
} from "@jev/control";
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

/** Changed files as the controlled writer recorded them; null when nothing did. */
async function changedFiles(pool: Pool, taskId: string) {
  // A commit names its predecessor, so reservation order is commit order: the last one wins per path.
  const rows = (await pool.query(
    `SELECT action, result->'files' AS files, result->'commit'->>'sha' AS sha FROM github_operations
      WHERE task_id = $1 AND action IN ('GITHUB_WRITE_FILE','GITHUB_COMMIT_FILES') AND status = 'SUCCESS'
      ORDER BY created_at, command_id`, [taskId])).rows;
  if (rows.length === 0) return null;
  const files = new Map<string, boolean>();
  for (const row of rows) {
    for (const file of (row.files ?? []) as Array<{ path: string; deleted?: boolean }>) files.set(file.path, file.deleted === true);
  }
  // WRITE_FILE records no path, so a list that had one is partial.
  return { complete: rows.every((row) => row.action === "GITHUB_COMMIT_FILES"),
    files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, deleted]) => ({ path, deleted })) };
}

async function mergeAction(pool: Pool, operations: GitHubOperations | undefined, actor: AuthenticatedUser,
  projectId: string, taskId: string, state: ReviewState) {
  const reasons: string[] = [];
  if (actor.role !== "ADMIN") reasons.push("ADMIN_REQUIRED");
  if (state.status !== "APPROVED") reasons.push("TASK_NOT_APPROVED");
  const previous = (await pool.query(
    `SELECT status FROM github_operations WHERE task_id = $1 AND action = 'GITHUB_MERGE_PR' AND status <> 'FAILED'`,
    [taskId])).rows.map((row) => row.status);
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
  return { allowed: reasons.length === 0, reasons };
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

export function registerReviewRoutes(app: FastifyInstance, pool: Pool, operations?: GitHubOperations,
  stagingDeployer = false): void {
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

        return reply.send({
          task,
          repository: state.repository,
          staging: state.deployment && { ...state.deployment, stages: Array.isArray(stages)
            ? stages.map((s: { stage: string; status: string }) => ({ stage: s.stage, status: s.status })) : null },
          commitSha: state.commitSha,
          stagingRun: stagingRun(send.job),
          pullRequest: state.pullRequest,
          changes: await changedFiles(pool, task.id),
          report: await readVerificationReport(pool, task.id, state.commitSha),
          decisions,
          actions: {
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
