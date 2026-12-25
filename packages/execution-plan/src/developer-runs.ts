import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { authorizeProject, type AuthenticatedUser } from "@jev/auth";
import { ExecutionPlanServiceError, type ExecutionPlanService } from "./service.js";

// PLT-014: the record of a developer run is a task_runs row with a handoff_id (migration 0037).
// Queueing and reading live here (API); executing lives in apps/worker.

export const DEVELOPER_RUN_JOB_TYPE = "DEVELOPER_RUN";
/** Its own queue: a worker without the runner must never claim (and fail) these jobs. */
export const DEVELOPER_RUN_QUEUE = "developer";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Db = Pick<PoolClient, "query">;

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
  db: Db, projectId: string, userId: string, sessionId: string | null
): Promise<AuthenticatedUser | null> {
  const row = (await db.query(
    `SELECT u.id, u.organization_id, u.role, u.email, u.display_name, s.id AS session_id
       FROM users u LEFT JOIN auth_sessions s ON s.user_id = u.id AND s.id = $2 AND s.expires_at > clock_timestamp()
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
  constructor(private readonly pool: Pool, private readonly plan: ExecutionPlanService) {}

  /** Queues the only run a handoff can have. The caller authorized project:write. */
  async enqueue(
    actor: AuthenticatedUser, projectId: string, handoffId: string, requestId?: string
  ): Promise<DeveloperRun> {
    await this.assertInProject(actor, projectId, handoffId);
    const runnable = await this.plan.loadRunnableHandoff(handoffId);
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
      await client.query(
        `INSERT INTO task_runs (id, task_id, status, correlation_id, handoff_id, requested_by, session_id, metadata)
         VALUES ($1, $2, 'QUEUED', $3, $4, $5, $6, $7::jsonb)`,
        [runId, runnable.taskId, correlationId, runnable.handoff.handoff_id, actor.id, actor.sessionId,
          JSON.stringify({ requestId: runnable.handoff.handoff_id, jobId })]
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
          JSON.stringify({ handoffId: runnable.handoff.handoff_id, jobId, correlationId })]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if ((error as { code?: string }).code === "23505") {
        throw new ExecutionPlanServiceError("RUN_EXISTS", "the handoff was already run or the task has an open run");
      }
      throw error;
    } finally {
      client.release();
    }
    return (await this.get(actor, projectId, handoffId));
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
