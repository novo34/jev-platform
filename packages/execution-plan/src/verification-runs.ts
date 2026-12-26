import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { AuthenticatedUser } from "@jev/auth";
import { developerRunCost, loadRunActor, type DeveloperRunCost } from "./developer-runs.js";
import { ExecutionPlanServiceError, type ExecutionPlanService, type VerifiableTask } from "./service.js";

// PLT-015: a verification is a task_runs row with a head_sha (migration 0039).
// Queueing and reading live here (API); judging lives in apps/worker.

export const VERIFIER_RUN_JOB_TYPE = "VERIFIER_RUN";
export const VERIFIER_RUN_QUEUE = "verifier";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The read actions of `ControlService`; a verifier never asks for anything else. */
export interface VerificationControl {
  execute<T>(
    command: { action: "GITHUB_READ_PR" | "GITHUB_READ_CHECKS"; commandId: string; projectId: string; targetId: string; payload: Record<string, unknown> },
    context: { actor: AuthenticatedUser; correlationId: string }
  ): Promise<{ data: T }>;
}

export interface PullRequestHead { number: number; headSha: string }

export interface CiEvaluation {
  result: "PASS" | "FAIL" | "PENDING" | "ABSENT";
  checks: Array<{ name: string; state: string }>;
}

/** GitHub's observations of one commit. Anything incomplete or unreadable is never a pass. */
export function evaluateCi(observed: unknown, sha: string): CiEvaluation {
  type Run = { name?: string | null; status?: string; conclusion?: string | null; head_sha?: string };
  const data = observed as {
    checkRuns?: { total_count: number; check_runs: Run[] };
    status?: { total_count?: number; statuses: Array<{ context?: string; state: string }> };
    workflowRuns?: { total_count: number; workflow_runs: Run[] };
  };
  const runs = data.checkRuns?.check_runs;
  const statuses = data.status?.statuses;
  const workflows = data.workflowRuns?.workflow_runs;
  if (!runs || !statuses || !workflows || data.checkRuns!.total_count !== runs.length ||
    data.workflowRuns!.total_count !== workflows.length || (data.status!.total_count ?? 0) > statuses.length ||
    runs.some((run) => run.head_sha !== sha)) {
    return { result: "ABSENT", checks: [] };
  }
  const checks = [
    ...runs.map((run) => ({ name: run.name ?? "check", state: run.status === "completed" ? run.conclusion ?? "unknown" : "pending" })),
    ...statuses.map((entry) => ({ name: entry.context ?? "status", state: entry.state })),
    // A queued workflow may not have created its check runs yet.
    ...workflows.map((run) => ({ name: `workflow:${run.name ?? ""}`, state: run.status === "completed" ? run.conclusion ?? "unknown" : "pending" }))
  ];
  const ok = ["success", "neutral", "skipped"];
  const result = checks.some((check) => check.state !== "pending" && !ok.includes(check.state)) ? "FAIL"
    : checks.some((check) => check.state === "pending") ? "PENDING"
    : [...runs.map((run) => run.conclusion), ...statuses.map((entry) => entry.state)].includes("success") ? "PASS" : "ABSENT";
  return { result, checks };
}

type PullRequestTask = Pick<VerifiableTask, "organizationId" | "projectId" | "repositoryId" | "taskId" | "branch" | "defaultBranch">;

/** The pull request the controlled path opened for the task, as GitHub reports it now. */
export async function readPullRequestHead(
  pool: Pool, control: VerificationControl, actor: AuthenticatedUser, task: PullRequestTask, correlationId: string
): Promise<PullRequestHead> {
  const rows = (await pool.query(
    `SELECT result ->> 'number' AS number FROM github_operations
      WHERE organization_id = $1 AND project_id = $2 AND repository_id = $3 AND task_id = $4
        AND action = 'GITHUB_CREATE_PR' AND status = 'SUCCESS'`,
    [task.organizationId, task.projectId, task.repositoryId, task.taskId]
  )).rows;
  if (rows.length !== 1) throw new ExecutionPlanServiceError("NO_PULL_REQUEST");
  const number = Number(rows[0].number);
  const { data } = await readGitHub<{ state: string; head: { sha: string; ref: string }; base: { ref: string } }>(
    control, actor, task, correlationId, "GITHUB_READ_PR", { number });
  if (data.state !== "open" || data.head.ref !== task.branch || data.base.ref !== task.defaultBranch ||
    !/^[0-9a-f]{40}$/.test(data.head.sha)) {
    throw new ExecutionPlanServiceError("NO_PULL_REQUEST", "the task has no open pull request from its branch");
  }
  return { number, headSha: data.head.sha };
}

export async function readCi(
  control: VerificationControl, actor: AuthenticatedUser, task: VerifiableTask, correlationId: string, sha: string
): Promise<CiEvaluation> {
  return evaluateCi((await readGitHub(control, actor, task, correlationId, "GITHUB_READ_CHECKS", { sha })).data, sha);
}

async function readGitHub<T>(
  control: VerificationControl, actor: AuthenticatedUser, task: PullRequestTask, correlationId: string,
  action: "GITHUB_READ_PR" | "GITHUB_READ_CHECKS", payload: Record<string, unknown>
): Promise<{ data: T }> {
  try {
    return await control.execute<T>(
      { action, commandId: `${correlationId}:${randomUUID()}`, projectId: task.projectId, targetId: task.repositoryId, payload },
      { actor, correlationId });
  } catch {
    throw new ExecutionPlanServiceError("PULL_REQUEST_UNAVAILABLE", "GitHub could not be read");
  }
}

export interface VerificationRun {
  id: string;
  taskId: string;
  headSha: string;
  status: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  /** Only a SUCCEEDED run has one. */
  verdict: "PASSED" | "REJECTED" | null;
  requestedBy: string;
  provider: string | null;
  model: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  /** Reasons, criteria verdicts, evidence records and pull request. */
  trace: Record<string, unknown>;
  cost: DeveloperRunCost;
}

/**
 * Closes open verifications whose job is over. Without a model call they stay CANCELLED, so the
 * head can be queued again; after one they are FAILED.
 */
export async function closeOrphanedVerifierRuns(pool: Pool): Promise<number> {
  const result = await pool.query(
    `WITH closed AS (
       UPDATE task_runs r
          SET status = CASE WHEN EXISTS (SELECT 1 FROM budget_reservations b
                                          WHERE b.task_id = r.task_id AND b.request_id = r.id::text)
                            THEN 'FAILED' ELSE 'CANCELLED' END,
              finished_at = NOW(),
              metadata = r.metadata || jsonb_build_object('error', 'worker_lost')
         FROM jobs j
        WHERE r.head_sha IS NOT NULL AND r.finished_at IS NULL
          AND j.id = (r.metadata ->> 'jobId')::uuid AND j.status IN ('FAILED', 'CANCELLED', 'SUCCEEDED')
        RETURNING r.id, r.task_id
     )
     INSERT INTO audit_events (organization_id, project_id, task_id, actor_type, actor_id, action,
       target_type, target_id, result, evidence)
     SELECT p.organization_id, p.id, c.task_id, 'SYSTEM', 'worker', 'verification.orphaned', 'task_run', c.id::text,
            'FAILED', '{}'::jsonb
       FROM closed c JOIN tasks t ON t.id = c.task_id JOIN projects p ON p.id = t.project_id`
  );
  return result.rowCount ?? 0;
}

export class VerificationRunService {
  constructor(
    private readonly pool: Pool, private readonly plan: ExecutionPlanService,
    private readonly control?: VerificationControl
  ) {}

  /** Queues the verification of the current pull request head. The caller authorized project:write. */
  async enqueue(
    actor: AuthenticatedUser, projectId: string, taskId: string, requestId?: string
  ): Promise<VerificationRun> {
    await this.assertInProject(actor, projectId, taskId);
    // PLT-048: a rejected task is back in RUNNING; only a repeat of a head already judged may start from there.
    const judged = (await this.pool.query(
      "SELECT 1 FROM task_runs WHERE task_id = $1 AND head_sha IS NOT NULL AND status = 'SUCCEEDED' LIMIT 1", [taskId])).rowCount;
    const task = await this.plan.loadVerifiableTask(projectId, taskId, judged ? ["VERIFYING", "RUNNING"] : ["VERIFYING"]);
    if (!(await loadRunActor(this.pool, projectId, actor.id, actor.sessionId))) {
      throw new ExecutionPlanServiceError("REQUESTER_NOT_ALLOWED");
    }
    if (!this.control) throw new ExecutionPlanServiceError("PULL_REQUEST_UNAVAILABLE");
    const runId = randomUUID();
    const jobId = randomUUID();
    const correlationId = requestId ?? `verifier-run:${runId}`;
    const pr = await readPullRequestHead(this.pool, this.control, actor, task, correlationId);
    // Queueing now would spend the head's only verification on an unfinished CI.
    const ci = (await readCi(this.control, actor, task, correlationId, pr.headSha)).result;
    if (ci === "PENDING") {
      throw new ExecutionPlanServiceError("CI_PENDING", "CI is still running for the head of the pull request");
    }
    // Checks not created yet, only skipped ones or an incomplete listing: none of them is a CI result.
    if (ci === "ABSENT") {
      throw new ExecutionPlanServiceError("CI_ABSENT", "no CI result yet for the head of the pull request");
    }
    // The verdict this head already has, if any. The database decides whether it may be followed (0048).
    const retryOf: string | null = (await this.pool.query(
      `SELECT id FROM task_runs WHERE task_id = $1 AND head_sha = $2 AND status = 'SUCCEEDED'
        ORDER BY created_at DESC, id DESC LIMIT 1`, [taskId, pr.headSha])).rows[0]?.id ?? null;
    if (!retryOf) await this.plan.loadVerifiableTask(projectId, taskId);
    // PLT-048: the runner cannot read audit_events, so the justifications in force travel with the run.
    const justified = (await this.pool.query(
      `SELECT DISTINCT evidence ->> 'key' AS key FROM audit_events
        WHERE organization_id = $1 AND project_id = $2 AND task_id = $3 AND actor_type = 'USER'
          AND action = 'hygiene.justified' AND (evidence ->> 'expiresAt')::timestamptz > NOW()`,
      [task.organizationId, projectId, taskId]
    )).rows.map((row) => row.key as string);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (retryOf) {
        // The lock of the developer rework: one of the two moves the task.
        await client.query("SELECT jev_lock_project_scope($1::uuid)", [projectId]);
        const state = (await client.query(
          `SELECT status, EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = t.id AND r.finished_at IS NULL) AS busy
             FROM tasks t WHERE id = $1`, [taskId])).rows[0];
        if (state.busy) throw new ExecutionPlanServiceError("RUN_EXISTS", "the task has an open run");
        if (state.status === "RUNNING") {
          await client.query("SELECT jev_transition_task($1, 'VERIFYING', 'USER', $2, 'hygiene_reverification', $3::jsonb)",
            [taskId, actor.id, JSON.stringify({ runId, retryOf, headSha: pr.headSha })]);
        } else if (state.status !== "VERIFYING") {
          throw new ExecutionPlanServiceError("TASK_NOT_VERIFYING");
        }
      }
      // clock_timestamp: the run has to be newer than the VERIFYING row written just above (the signer's cycle).
      await client.query(
        `INSERT INTO task_runs (id, task_id, status, correlation_id, head_sha, requested_by, session_id, metadata, retry_of, created_at)
         VALUES ($1, $2, 'QUEUED', $3, $4, $5, $6, $7::jsonb, $8, clock_timestamp())`,
        [runId, taskId, correlationId, pr.headSha, actor.id, actor.sessionId,
          JSON.stringify({ jobId, pullRequest: pr.number, ...(justified.length ? { hygieneJustified: justified } : {}) }), retryOf]
      );
      await client.query(
        `INSERT INTO jobs (id, queue, job_type, payload, idempotency_key, max_attempts, correlation_id, project_id, order_id, task_id)
         VALUES ($1, $2, $3, $4::jsonb, $5, 1, $6, $7, $8, $9)`,
        [jobId, VERIFIER_RUN_QUEUE, VERIFIER_RUN_JOB_TYPE, JSON.stringify({ verificationId: runId }), `verifier-run:${runId}`,
          correlationId,
          projectId, task.orderId, taskId]
      );
      await client.query(
        `INSERT INTO audit_events (organization_id, project_id, task_id, actor_type, actor_id, action,
           target_type, target_id, result, evidence)
         VALUES ($1, $2, $3, 'USER', $4, 'verification.queued', 'task_run', $5, 'SUCCESS', $6::jsonb)`,
        [task.organizationId, projectId, taskId, actor.id, runId,
          JSON.stringify({ headSha: pr.headSha, pullRequest: pr.number, jobId, correlationId, ...(retryOf ? { retryOf } : {}) })]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      const { code } = error as { code?: string };
      if (code === "23505" || (retryOf && code === "23514")) {
        throw new ExecutionPlanServiceError("RUN_EXISTS", "this head of the pull request already has a verification");
      }
      throw error;
    } finally {
      client.release();
    }
    return (await this.list(actor, projectId, taskId)).find((run) => run.id === runId)!;
  }

  /** Newest first. */
  async list(actor: AuthenticatedUser, projectId: string, taskId: string): Promise<VerificationRun[]> {
    await this.assertInProject(actor, projectId, taskId);
    const rows = (await this.pool.query(
      "SELECT * FROM task_runs WHERE task_id = $1 AND head_sha IS NOT NULL ORDER BY created_at DESC, id DESC", [taskId]
    )).rows;
    const iso = (value: Date | null) => value?.toISOString() ?? null;
    return Promise.all(rows.map(async (row) => ({
      id: row.id, taskId: row.task_id, headSha: row.head_sha, status: row.status,
      verdict: row.status === "SUCCEEDED" ? row.metadata.verdict : null, requestedBy: row.requested_by,
      provider: row.provider, model: row.model, startedAt: iso(row.started_at), finishedAt: iso(row.finished_at),
      createdAt: row.created_at.toISOString(), trace: row.metadata,
      cost: await developerRunCost(this.pool, projectId, row.task_id, row.id)
    })));
  }

  private async assertInProject(actor: AuthenticatedUser, projectId: string, taskId: string): Promise<void> {
    const found = UUID_PATTERN.test(taskId) && UUID_PATTERN.test(projectId) && (await this.pool.query(
      `SELECT 1 FROM tasks t JOIN projects p ON p.id = t.project_id
        WHERE t.id = $1 AND p.id = $2 AND p.organization_id = $3`,
      [taskId, projectId, actor.organizationId]
    )).rowCount === 1;
    if (!found) throw new ExecutionPlanServiceError("TASK_NOT_FOUND");
  }
}
