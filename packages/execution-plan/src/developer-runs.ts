import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ExecutionBlueprintDocument } from "./types.js";
import { authorizeProject, type AuthenticatedUser } from "@jev/auth";
import { APPLIED_OPERATION, stepStates, succeededSteps } from "./coordination.js";
import { REWORKABLE_STATUSES, lastPublishedCommit } from "./rework.js";
import { ExecutionPlanServiceError, type ExecutionPlanService, type RunnableHandoff } from "./service.js";
import { readPullRequestHead, type VerificationControl } from "./verification-runs.js";

// PLT-014: the record of a developer run is a task_runs row with a handoff_id (migration 0037).
// Queueing and reading live here (API); executing lives in apps/worker.

export const DEVELOPER_RUN_JOB_TYPE = "DEVELOPER_RUN";
/** Asking for a run starts a task that has not started yet. */
const STARTABLE_STATUSES: Record<string, readonly string[]> = { PLANNED: ["READY", "RUNNING"], READY: ["RUNNING"], RUNNING: [] };
/** Its own queue: a worker without the runner must never claim (and fail) these jobs. */
export const DEVELOPER_RUN_QUEUE = "developer";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Db = Pick<PoolClient, "query">;
/** The handoff used last: by a developer run or, without one, to apply an accepted image (PLT-028). */
const LAST_HANDOFF = `SELECT h.document, k.harness FROM execution_step_handoffs h
  JOIN capability_compositions k ON k.handoff_id = h.id
  CROSS JOIN LATERAL (SELECT max(created_at) AS at FROM (
    SELECT r.created_at FROM task_runs r WHERE r.handoff_id = h.id AND r.task_id = h.task_id
    UNION ALL ${APPLIED_OPERATION}) used) last
 WHERE h.task_id = $1 AND last.at IS NOT NULL ORDER BY last.at DESC, h.id DESC LIMIT 1`;

export interface DeveloperRunCost {
  /** Recorded spend of the calls of this handoff. */
  chf: number;
  calls: number;
  /** Reserved for attempts with no known outcome: possibly charged. */
  reservedChf: number;
}

export interface DeveloperRun {
  id: string;
  handoffId: string;
  taskId: string;
  status: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  requestedBy: string;
  provider: string | null;
  model: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  /** requestId, jobId, actions, attempts with their checks, commit and pull request. */
  trace: Record<string, unknown>;
}

/** The person a run acts as, with their session, or null if either is no longer valid. */
export async function loadRunActor(
  db: Db, projectId: string, userId: string, sessionId: string | null,
  /** A runner reads the sessions of runs only, without token hashes (PLT-033). */
  sessions: "auth_sessions" | "jev_run_sessions" = "auth_sessions"
): Promise<AuthenticatedUser | null> {
  const row = (await db.query(
    `SELECT u.id, u.organization_id, u.role, u.email, u.display_name, s.id AS session_id
       FROM users u LEFT JOIN ${sessions} s ON s.user_id = u.id AND s.id = $2 AND s.expires_at > clock_timestamp()
      WHERE u.id = $1 AND u.status = 'ACTIVE'`, [userId, sessionId]
  )).rows[0];
  if (!row || (sessionId !== null && !row.session_id)) return null;
  const actor: AuthenticatedUser = {
    id: row.id, organizationId: row.organization_id, role: row.role, sessionId: row.session_id ?? "",
    email: row.email, displayName: row.display_name
  };
  try {
    await authorizeProject(db as PoolClient, actor, projectId, "project:write");
  } catch {
    return null;
  }
  return actor;
}

export async function developerRunCost(db: Db, projectId: string, taskId: string, handoffId: string): Promise<DeveloperRunCost> {
  const row = (await db.query(
    `SELECT (SELECT COALESCE(SUM(amount), 0) FROM cost_events
              WHERE project_id = $1 AND task_id = $2 AND usage ->> 'requestId' = $3)::float8 AS chf,
            (SELECT COUNT(*) FROM model_provider_calls
              WHERE project_id = $1 AND task_id = $2 AND request_id = $3 AND outcome <> 'BLOCKED')::int AS calls,
            (SELECT COALESCE(SUM(r.amount_chf), 0) FROM budget_reservations r
              WHERE r.project_id = $1 AND r.task_id = $2 AND r.request_id = $3
                AND NOT EXISTS (SELECT 1 FROM cost_events c WHERE c.budget_reservation_id = r.id)
                AND NOT EXISTS (SELECT 1 FROM budget_releases x WHERE x.reservation_id = r.id))::float8 AS reserved`,
    [projectId, taskId, handoffId]
  )).rows[0];
  return { chf: row.chf, calls: row.calls, reservedChf: row.reserved };
}

/**
 * Closes open runs whose job is over (worker lost or restarted, job cancelled or unsupported):
 * a run never stays open, and is never executed again.
 */
export async function closeOrphanedDeveloperRuns(pool: Pool): Promise<number> {
  const result = await pool.query(
    `WITH closed AS (
       UPDATE task_runs r
          SET status = CASE WHEN j.status = 'CANCELLED' THEN 'CANCELLED' ELSE 'FAILED' END,
              finished_at = NOW(),
              metadata = r.metadata || jsonb_build_object('error', 'worker_lost')
         FROM jobs j
        WHERE r.handoff_id IS NOT NULL AND r.finished_at IS NULL
          AND j.id = (r.metadata ->> 'jobId')::uuid AND j.status IN ('FAILED', 'CANCELLED', 'SUCCEEDED')
        RETURNING r.id, r.task_id, r.handoff_id
     )
     INSERT INTO audit_events (organization_id, project_id, task_id, actor_type, actor_id, action,
       target_type, target_id, result, evidence)
     SELECT p.organization_id, p.id, c.task_id, 'SYSTEM', 'worker', 'developer_run.orphaned', 'task_run', c.id::text,
            'FAILED', jsonb_build_object('handoffId', c.handoff_id)
       FROM closed c JOIN tasks t ON t.id = c.task_id JOIN projects p ON p.id = t.project_id`
  );
  return result.rowCount ?? 0;
}

export class DeveloperRunService {
  /** A double click joins the request already in flight instead of building a second handoff. */
  private readonly reworking = new Map<string, Promise<DeveloperRun>>();

  constructor(private readonly pool: Pool, private readonly plan: ExecutionPlanService) {}

  /** Queues the only run a handoff can have. The caller authorized project:write. */
  async enqueue(
    actor: AuthenticatedUser, projectId: string, handoffId: string, requestId?: string
  ): Promise<DeveloperRun> {
    await this.assertInProject(actor, projectId, handoffId);
    const runnable = await this.plan.loadRunnableHandoff(handoffId, Object.keys(STARTABLE_STATUSES));
    await this.insert(actor, projectId, runnable, requestId);
    return (await this.get(actor, projectId, handoffId));
  }

  /**
   * Sends a task back to the developer: a new handoff with the same step and resources as the last one
   * run, on the same branch and pull request. The caller authorized project:write.
   */
  rework(
    actor: AuthenticatedUser, projectId: string, taskId: string, control: VerificationControl | undefined, requestId?: string
  ): Promise<DeveloperRun> {
    const key = `${actor.id}:${projectId}:${taskId}`;
    let pending = this.reworking.get(key);
    if (!pending) {
      pending = this.startRework(actor, projectId, taskId, control, requestId).finally(() => this.reworking.delete(key));
      this.reworking.set(key, pending);
    }
    return pending;
  }

  private async startRework(
    actor: AuthenticatedUser, projectId: string, taskId: string, control: VerificationControl | undefined, requestId?: string
  ): Promise<DeveloperRun> {
    const task = UUID_PATTERN.test(taskId) && UUID_PATTERN.test(projectId) ? (await this.pool.query(
      `SELECT t.status, t.branch_name, t.repository_id, p.status AS project_status, r.default_branch
         FROM tasks t JOIN projects p ON p.id = t.project_id
         LEFT JOIN repositories r ON r.id = t.repository_id AND r.project_id = p.id
        WHERE t.id = $1 AND p.id = $2 AND p.organization_id = $3`, [taskId, projectId, actor.organizationId]
    )).rows[0] : undefined;
    if (!task) throw new ExecutionPlanServiceError("TASK_NOT_FOUND");

    /** The open correction of this person, if any: asking twice is asking once. */
    const open = async () => {
      const row = (await this.pool.query(
        `SELECT handoff_id, requested_by, metadata FROM task_runs
          WHERE task_id = $1 AND handoff_id IS NOT NULL AND finished_at IS NULL`, [taskId])).rows[0];
      if (!row) return undefined;
      if (row.requested_by !== actor.id || !row.metadata.rework) {
        throw new ExecutionPlanServiceError("RUN_EXISTS", "the task has an open run");
      }
      return this.get(actor, projectId, row.handoff_id);
    };
    const already = await open();
    if (already) return already;
    if (!REWORKABLE_STATUSES.includes(task.status) || task.project_status !== "ACTIVE") {
      throw new ExecutionPlanServiceError("TASK_NOT_REWORKABLE");
    }
    const previous = (await this.pool.query(
      LAST_HANDOFF, [taskId])).rows[0];
    const published = await lastPublishedCommit(this.pool, taskId);
    if (!previous || !published || !task.default_branch) throw new ExecutionPlanServiceError("NO_PULL_REQUEST");
    if (!control) throw new ExecutionPlanServiceError("PULL_REQUEST_UNAVAILABLE");
    const pr = await readPullRequestHead(this.pool, control, actor, {
      organizationId: actor.organizationId, projectId, taskId, repositoryId: task.repository_id,
      branch: task.branch_name ?? `feat/jev-${taskId}`, defaultBranch: task.default_branch
    }, requestId ?? `developer-rework:${randomUUID()}`);
    if (pr.headSha !== published.sha) {
      throw new ExecutionPlanServiceError("BRANCH_MOVED", "the branch has a commit that JEV did not publish");
    }

    // The same step again, unless a revised plan removed it or put unfinished steps before it.
    const { blueprint, steps } = await this.steps(taskId);
    const again = steps.find((step) => step.stepId === previous.document.step_id && !step.waitingOn.length);
    const stepId = again?.stepId ?? steps.find((step) => step.state === "READY")?.stepId ?? previous.document.step_id;
    const handoff = await this.handoff(actor, projectId, taskId, stepId, previous.harness, again
      ? previous.document.authorized_resources ?? []
      : blueprint.steps.find((step) => step.step_id === stepId)?.affected_resources ?? []);
    const runnable = await this.plan.loadRunnableHandoff(handoff.handoff_id, REWORKABLE_STATUSES);
    try {
      await this.insert(actor, projectId, runnable, requestId, { headSha: published.sha, pullRequest: pr.number });
    } catch (error) {
      if (!(error instanceof ExecutionPlanServiceError) || error.code !== "RUN_EXISTS") throw error;
      const winner = await open();
      if (winner) return winner;
      throw error;
    }
    return this.get(actor, projectId, handoff.handoff_id);
  }

  /**
   * PLT-016: runs the next step whose dependencies are done, with that step's resources and the harness
   * of the last run. The first run of a task is always chosen by a person. The caller authorized project:write.
   */
  async next(actor: AuthenticatedUser, projectId: string, taskId: string, requestId?: string): Promise<DeveloperRun> {
    const task = UUID_PATTERN.test(taskId) && UUID_PATTERN.test(projectId) ? (await this.pool.query(
      `SELECT t.status FROM tasks t JOIN projects p ON p.id = t.project_id
        WHERE t.id = $1 AND p.id = $2 AND p.organization_id = $3`, [taskId, projectId, actor.organizationId]
    )).rows[0] : undefined;
    if (!task) throw new ExecutionPlanServiceError("TASK_NOT_FOUND");
    if (task.status !== "RUNNING") throw new ExecutionPlanServiceError("TASK_NOT_RUNNING");
    const previous = (await this.pool.query(LAST_HANDOFF, [taskId])).rows[0];
    const { blueprint, steps } = previous ? await this.steps(taskId) : { blueprint: undefined, steps: [] };
    const next = steps.find((step) => step.state === "READY");
    if (!next) throw new ExecutionPlanServiceError("NO_NEXT_STEP");
    const handoff = await this.handoff(actor, projectId, taskId, next.stepId, previous.harness,
      blueprint!.steps.find((step) => step.step_id === next.stepId)!.affected_resources);
    return this.enqueue(actor, projectId, handoff.handoff_id, requestId);
  }

  private async steps(taskId: string) {
    const blueprint = (await this.pool.query(
      "SELECT document FROM execution_blueprints WHERE task_id = $1 ORDER BY revision DESC LIMIT 1", [taskId]
    )).rows[0]?.document as ExecutionBlueprintDocument;
    return { blueprint, steps: stepStates(blueprint, await succeededSteps(this.pool, taskId, blueprint)) };
  }

  private async handoff(
    actor: AuthenticatedUser, projectId: string, taskId: string, stepId: string, harness: string,
    authorizedResources: readonly string[]
  ) {
    const pack = await this.plan.buildContextPack(actor, projectId, taskId);
    return this.plan.createHandoff(actor, projectId, taskId,
      { stepId, contextPackId: pack.id, agentRole: "developer", harness, authorizedResources });
  }

  /** The run, its job, their audit and the task moving to RUNNING (first run or rework): all or nothing. */
  private async insert(
    actor: AuthenticatedUser, projectId: string, runnable: RunnableHandoff, requestId?: string,
    rework?: { headSha: string; pullRequest: number }
  ): Promise<void> {
    for (const [userId, sessionId] of [[actor.id, actor.sessionId], [runnable.createdBy, null]] as const) {
      if (!(await loadRunActor(this.pool, projectId, userId, sessionId))) {
        throw new ExecutionPlanServiceError("REQUESTER_NOT_ALLOWED");
      }
    }
    const runId = randomUUID();
    const jobId = randomUUID();
    const correlationId = requestId ?? `developer-run:${runId}`;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT jev_lock_project_scope($1::uuid)", [projectId]);
      const status = (await client.query("SELECT status FROM tasks WHERE id = $1", [runnable.taskId])).rows[0]?.status;
      if (rework) {
        if (!REWORKABLE_STATUSES.includes(status)) throw new ExecutionPlanServiceError("TASK_NOT_REWORKABLE");
        if (status !== "RUNNING") {
          await client.query("SELECT jev_transition_task($1, 'RUNNING', 'USER', $2, 'developer_rework_requested', $3::jsonb)",
            [runnable.taskId, actor.id, JSON.stringify({ runId, from: status, ...rework })]);
        }
      } else {
        const path = STARTABLE_STATUSES[status];
        if (!path) throw new ExecutionPlanServiceError("TASK_NOT_RUNNING");
        for (const next of path) {
          await client.query("SELECT jev_transition_task($1, $2, 'USER', $3, 'developer_run_requested', $4::jsonb)",
            [runnable.taskId, next, actor.id, JSON.stringify({ runId })]);
        }
      }
      await client.query(
        `INSERT INTO task_runs (id, task_id, status, correlation_id, handoff_id, requested_by, session_id, metadata)
         VALUES ($1, $2, 'QUEUED', $3, $4, $5, $6, $7::jsonb)`,
        [runId, runnable.taskId, correlationId, runnable.handoff.handoff_id, actor.id, actor.sessionId,
          JSON.stringify({ requestId: runnable.handoff.handoff_id, jobId, ...(rework ? { rework } : {}) })]
      );
      // One attempt: a run that calls a model is never repeated by the queue.
      await client.query(
        `INSERT INTO jobs (id, queue, job_type, payload, idempotency_key, max_attempts, correlation_id, project_id, order_id, task_id)
         VALUES ($1, $9, $2, $3::jsonb, $4, 1, $5, $6, $7, $8)`,
        [jobId, DEVELOPER_RUN_JOB_TYPE, JSON.stringify({ handoffId: runnable.handoff.handoff_id }),
          `developer-run:${runnable.handoff.handoff_id}`, correlationId, runnable.projectId, runnable.orderId,
          runnable.taskId, DEVELOPER_RUN_QUEUE]
      );
      await client.query(
        `INSERT INTO audit_events (organization_id, project_id, task_id, actor_type, actor_id, action,
           target_type, target_id, result, evidence)
         VALUES ($1, $2, $3, 'USER', $4, 'developer_run.queued', 'task_run', $5, 'SUCCESS', $6::jsonb)`,
        [runnable.organizationId, runnable.projectId, runnable.taskId, actor.id, runId,
          JSON.stringify({ handoffId: runnable.handoff.handoff_id, jobId, correlationId, ...rework })]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      // Raised by the database (migration 0047), whatever process or role asked.
      if ((error as { code?: string }).code === "JV001") {
        throw new ExecutionPlanServiceError("RESOURCE_LOCKED", "another active task of this repository holds these resources");
      }
      if ((error as { code?: string }).code === "23505") {
        throw new ExecutionPlanServiceError("RUN_EXISTS", "the handoff was already run or the task has an open run");
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async get(actor: AuthenticatedUser, projectId: string, handoffId: string): Promise<DeveloperRun & { cost: DeveloperRunCost }> {
    await this.assertInProject(actor, projectId, handoffId);
    const row = (await this.pool.query("SELECT * FROM task_runs WHERE handoff_id = $1", [handoffId])).rows[0];
    if (!row) throw new ExecutionPlanServiceError("RUN_NOT_FOUND");
    const iso = (value: Date | null) => value?.toISOString() ?? null;
    return {
      id: row.id, handoffId: row.handoff_id, taskId: row.task_id, status: row.status, requestedBy: row.requested_by,
      provider: row.provider, model: row.model, startedAt: iso(row.started_at), finishedAt: iso(row.finished_at),
      createdAt: row.created_at.toISOString(), trace: row.metadata,
      cost: await developerRunCost(this.pool, projectId, row.task_id, row.handoff_id)
    };
  }

  private async assertInProject(actor: AuthenticatedUser, projectId: string, handoffId: string): Promise<void> {
    const found = UUID_PATTERN.test(handoffId) && UUID_PATTERN.test(projectId) && (await this.pool.query(
      `SELECT 1 FROM execution_step_handoffs h
         JOIN tasks t ON t.id = h.task_id
         JOIN projects p ON p.id = t.project_id AND p.organization_id = h.organization_id
        WHERE h.id = $1 AND p.id = $2 AND p.organization_id = $3`,
      [handoffId, projectId, actor.organizationId]
    )).rowCount === 1;
    if (!found) throw new ExecutionPlanServiceError("HANDOFF_NOT_FOUND");
  }
}
