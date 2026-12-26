import type { AuthenticatedUser } from "@jev/auth";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { recordAudit } from "./audit.js";
import { GitHubError } from "./github-app.js";
import type { GitHubOperations } from "./github-operations.js";
import { ControlError, type ControlCommand, type ControlContext, type ControlSuccess } from "./types.js";

// "Send to staging": integrate through GITHUB_INTEGRATE_STAGING, then move the task to STAGING and queue the
// deployment in one transaction. GitHub is external, so a cut in between is resumed by sending again.
export const STAGING_DEPLOY_JOB_TYPE = "STAGING_DEPLOY";
export const STAGING_DEPLOY_QUEUE = "staging";
/** Same queue, orchestrator and registry: redeploys the last READY revision (PLT-034). */
export const STAGING_ROLLBACK_JOB_TYPE = "STAGING_ROLLBACK";

const payloadSchema = z.object({ commitSha: z.string().regex(/^[a-f0-9]{40}$/) }).strict();
const rollbackSchema = z.object({ revision: z.string().regex(/^[a-f0-9]{40}$/) }).strict();

export interface StagingSendState {
  status: string;
  repositoryId: string | null;
  repositoryFullName: string | null;
  /** Head named by the signed report of the current verification cycle (not yet validated). */
  commitSha: string | null;
  pullRequestNumber: number | null;
  verifiedId: string | null;
  /** SHA on the staging branch when this head is already integrated in this cycle. */
  integratedSha: string | null;
  /** FAILED or BLOCKED by its staging deployment, not by development or verification. */
  stoppedInStaging: boolean;
  /** Latest deployment job of the task. */
  job: { status: string; lastError: string | null; result: Record<string, unknown> | null } | null;
  /** Another task of the repository is being deployed, or its staging is being rolled back. */
  repositoryBusy: boolean;
  configured: boolean;
  projectActive: boolean;
  identity: boolean;
  connected: boolean;
}

export async function readStagingSendState(pool: Pick<Pool, "query">, userId: string, projectId: string, taskId: string): Promise<StagingSendState | null> {
  const task = (await pool.query(
    `SELECT t.status, r.id AS repository_id, r.full_name,
            (t.status IN ('BLOCKED','FAILED') AND (SELECT h.from_status FROM task_state_history h
              WHERE h.task_id = t.id ORDER BY h.created_at DESC, h.id DESC LIMIT 1) = 'STAGING') AS stopped,
            (btrim(coalesce(r.staging_branch,'')) <> '' AND btrim(coalesce(r.staging_url,'')) <> ''
              AND r.staging_database_enabled) AS configured,
            (SELECT p.status = 'ACTIVE' FROM projects p WHERE p.id = t.project_id) AS active,
            EXISTS (SELECT 1 FROM github_repository_installations l WHERE l.repository_id = r.id) AS connected,
            EXISTS (SELECT 1 FROM github_user_identities i JOIN users u ON u.id = i.user_id
                     AND u.organization_id = i.organization_id WHERE u.id = $3) AS identity,
            EXISTS (SELECT 1 FROM tasks o JOIN jobs j ON j.task_id = o.id AND j.status IN ('QUEUED','RUNNING')
                     WHERE o.repository_id = r.id AND (j.job_type = '${STAGING_ROLLBACK_JOB_TYPE}'
                       OR (j.job_type = '${STAGING_DEPLOY_JOB_TYPE}' AND o.id <> t.id))) AS busy
       FROM tasks t LEFT JOIN repositories r ON r.id = t.repository_id
      WHERE t.id = $1 AND t.project_id = $2`, [taskId, projectId, userId])).rows[0];
  if (!task) return null;
  const verified = (await pool.query(
    `SELECT id, created_at, evidence->'technicalVerification'->>'payload' AS payload FROM task_state_history
      WHERE task_id = $1 AND to_status = 'VERIFIED' ORDER BY created_at DESC, id DESC LIMIT 1`, [taskId])).rows[0];
  let commitSha: string | null = null;
  let pullRequestNumber: number | null = null;
  try {
    const report = JSON.parse(Buffer.from(verified.payload, "base64url").toString("utf8"));
    if (/^[a-f0-9]{40}$/.test(report.commitSha) && Number.isSafeInteger(report.pullRequestNumber)) {
      commitSha = report.commitSha;
      pullRequestNumber = report.pullRequestNumber;
    }
  } catch { /* no signed report */ }
  const integration = commitSha ? (await pool.query(
    `SELECT result->>'sha' AS sha FROM github_operations
      WHERE task_id = $1 AND project_id = $2 AND action = 'GITHUB_INTEGRATE_STAGING' AND status = 'SUCCESS'
        AND result->>'headSha' = $3 AND created_at >= $4
      ORDER BY created_at DESC, command_id DESC LIMIT 1`, [taskId, projectId, commitSha, verified.created_at])).rows[0] : null;
  const job = (await pool.query(
    `SELECT status, last_error AS "lastError", result FROM jobs
      WHERE task_id = $1 AND job_type = $2 AND created_at >= $3 ORDER BY created_at DESC, id LIMIT 1`,
    [taskId, STAGING_DEPLOY_JOB_TYPE, verified?.created_at ?? new Date(0)])).rows[0];
  return {
    status: task.status, repositoryId: task.repository_id, repositoryFullName: task.full_name, commitSha, pullRequestNumber,
    verifiedId: verified?.id ?? null, integratedSha: integration?.sha ?? null, job: job ?? null,
    stoppedInStaging: task.stopped === true, repositoryBusy: task.busy === true, configured: task.configured === true, projectActive: task.active === true,
    identity: task.identity === true, connected: task.connected === true
  };
}

/** Why the task cannot be sent right now (empty: it can, subject to the GitHub checks of the integration). */
export function stagingBlockers(state: StagingSendState, actor: AuthenticatedUser, canWrite: boolean,
  enabled: boolean, githubConfigured: boolean): string[] {
  if (!enabled) return ["STAGING_DISABLED"];
  const active = state.job !== null && ["QUEUED", "RUNNING"].includes(state.job.status);
  if ((state.status === "STAGING" || state.stoppedInStaging) && active) return ["STAGING_IN_PROGRESS"];
  if (state.status !== "VERIFIED" && !((state.status === "STAGING" || state.stoppedInStaging) && state.integratedSha)) return ["TASK_NOT_VERIFIED"];
  const reasons: string[] = [];
  if (!canWrite) reasons.push("ROLE_NOT_ALLOWED");
  if (!state.projectActive) reasons.push("PROJECT_NOT_ACTIVE");
  if (!state.configured) reasons.push("STAGING_NOT_CONFIGURED");
  if (state.repositoryBusy) reasons.push("STAGING_IN_PROGRESS");
  if (!state.commitSha) reasons.push("NOT_SIGNED");
  // Not integrated yet: the integration keeps its own rules (current ADMIN with a GitHub identity).
  if (!state.integratedSha) {
    if (actor.role !== "ADMIN") reasons.push("ADMIN_REQUIRED");
    if (!githubConfigured) reasons.push("GITHUB_NOT_CONFIGURED");
    if (!state.connected) reasons.push("REPOSITORY_NOT_CONNECTED");
    if (!state.identity) reasons.push("GITHUB_IDENTITY_REQUIRED");
  }
  return reasons;
}

const sending = new Set<string>();

/** Subordinate to ControlService, which has already authorized project:write. */
export async function sendToStaging(
  pool: Pool, operations: GitHubOperations | undefined, enabled: boolean,
  command: ControlCommand, context: ControlContext,
  integrate: (command: ControlCommand) => Promise<ControlSuccess<{ sha: string }>>
) {
  const taskId = z.uuid().safeParse(command.targetId);
  const payload = payloadSchema.safeParse(command.payload);
  if (!taskId.success || !payload.success) throw new ControlError("INVALID_COMMAND", "INVALID_STAGING_REQUEST");
  if (!enabled) throw new ControlError("UPSTREAM_UNAVAILABLE", "STAGING_DISABLED");

  const found = (await pool.query("SELECT repository_id FROM tasks WHERE id=$1 AND project_id=$2",
    [taskId.data, command.projectId])).rows[0];
  if (!found) throw new ControlError("NOT_FOUND", "task not found");
  // A double click in this process. Across processes the transaction below decides, so no connection is held meanwhile.
  if (sending.has(found.repository_id)) throw new ControlError("CONFLICT", "STAGING_IN_PROGRESS");
  sending.add(found.repository_id);
  try {
    const check = (state: StagingSendState) => {
      const [blocker] = stagingBlockers(state, context.actor, true, enabled, operations !== undefined);
      if (blocker === "ADMIN_REQUIRED") throw new ControlError("FORBIDDEN", blocker);
      if (blocker) throw new ControlError("CONFLICT", blocker);
      if (payload.data.commitSha !== state.commitSha) throw new ControlError("CONFLICT", "REVIEW_STALE");
    };
    const state = (await readStagingSendState(pool, context.actor.id, command.projectId, taskId.data))!;
    check(state);
    if (!state.integratedSha) {
      const refusal = await operations!.integrationRefusal({ ...command, targetId: state.repositoryId! }, context,
        taskId.data, state.pullRequestNumber!, state.commitSha!);
      if (refusal) throw new ControlError("CONFLICT", refusal);
      await integrate({
        commandId: `staging:${command.commandId}`.slice(0, 128), action: "GITHUB_INTEGRATE_STAGING",
        projectId: command.projectId, targetId: state.repositoryId!,
        payload: { taskId: taskId.data, headSha: state.commitSha }
      });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT jev_lock_project_scope($1::uuid)", [command.projectId]);
      // Read again under the project lock: another process may have sent this task or another of the repository.
      const current = (await readStagingSendState(client, context.actor.id, command.projectId, taskId.data))!;
      check(current);
      const revision = current.integratedSha;
      if (!revision || !/^[a-f0-9]{40}$/.test(revision)) throw new GitHubError("GITHUB_UNAVAILABLE");
      if (current.status !== "STAGING") {
        await client.query("SELECT jev_transition_task($1,'STAGING','USER',$2,'send_to_staging',$3::jsonb)",
          [taskId.data, context.actor.id, JSON.stringify({ revision })]);
      }
      // The count makes each retry a new key.
      const job = (await client.query(
        `INSERT INTO jobs (queue, job_type, payload, idempotency_key, max_attempts, correlation_id, project_id, task_id)
         VALUES ($1, $2, $3::jsonb, $4 || (SELECT count(*) FROM jobs WHERE task_id = $6 AND job_type = $2), 3, $7, $5, $6)
         RETURNING id`,
        [STAGING_DEPLOY_QUEUE, STAGING_DEPLOY_JOB_TYPE,
          JSON.stringify({ projectId: command.projectId, repositoryId: current.repositoryId, taskId: taskId.data, revision }),
          `staging-deploy:${current.verifiedId}:`, command.projectId, taskId.data, context.correlationId])).rows[0];
      await recordAudit(client, context, command, "SUCCESS", { taskId: taskId.data, revision, jobId: job.id });
      await client.query("COMMIT");
      return { jobId: job.id as string, revision };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    sending.delete(found.repository_id);
  }
}

export interface RollbackState {
  repositoryId: string;
  /** Failed deployment of this task, when it is what staging was left on. */
  from: { id: string; revision: string; status: string } | null;
  /** Last READY deployment of the environment, whoever made it. */
  to: { id: string; revision: string } | null;
  /** A deployment or rollback of the repository is queued or running. */
  busy: boolean;
  /** The failed run is on record as having run the migrations. False also means "not known". */
  migrationsApplied: boolean;
  /** Latest rollback job asked from this task. */
  job: StagingSendState["job"];
  configured: boolean;
  projectActive: boolean;
}

/**
 * Rollback of a repository's staging, seen from the task whose deployment left it broken: the latest deployment of
 * the environment is not READY and the latest one made for a task is this task's. Rollback deployments carry no
 * task, so a failed rollback can be asked again and no task's review evidence ever changes.
 */
export async function readRollbackState(db: Pick<Pool, "query">, projectId: string, taskId: string): Promise<RollbackState | null> {
  const task = (await db.query(
    `SELECT r.id AS repository_id,
            (btrim(coalesce(r.staging_branch,'')) <> '' AND btrim(coalesce(r.staging_url,'')) <> ''
              AND r.staging_database_enabled) AS configured,
            (SELECT p.status = 'ACTIVE' FROM projects p WHERE p.id = t.project_id) AS active,
            EXISTS (SELECT 1 FROM tasks o JOIN jobs j ON j.task_id = o.id AND j.status IN ('QUEUED','RUNNING')
                     AND j.job_type IN ('${STAGING_DEPLOY_JOB_TYPE}','${STAGING_ROLLBACK_JOB_TYPE}')
                     WHERE o.repository_id = r.id) AS busy
       FROM tasks t JOIN repositories r ON r.id = t.repository_id
      WHERE t.id = $1 AND t.project_id = $2`, [taskId, projectId])).rows[0];
  if (!task) return null;
  const latest = async (filter: "TRUE" | "d.task_id IS NOT NULL" | "d.status = 'READY'") => (await db.query(
    `SELECT d.id, d.revision, d.status, d.task_id FROM deployments d
       JOIN environments e ON e.id = d.environment_id AND e.kind = 'staging'
      WHERE d.project_id = $1 AND d.repository_id = $2 AND ${filter}
      ORDER BY d.insertion_seq DESC LIMIT 1`, [projectId, task.repository_id])).rows[0];
  const current = await latest("TRUE");
  const failed = await latest("d.task_id IS NOT NULL");
  const broken = current && current.status !== "READY" && failed?.task_id === taskId && failed.status !== "READY";
  const ready = broken ? await latest("d.status = 'READY'") : undefined;
  const stages = broken ? (await db.query(
    `SELECT result->'stages' AS stages FROM jobs WHERE task_id = $1 AND job_type = $2 AND result->>'deploymentId' = $3`,
    [taskId, STAGING_DEPLOY_JOB_TYPE, failed.id])).rows[0]?.stages : null;
  const job = (await db.query(
    `SELECT status, last_error AS "lastError", result FROM jobs
      WHERE task_id = $1 AND job_type = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [taskId, STAGING_ROLLBACK_JOB_TYPE])).rows[0];
  return {
    repositoryId: task.repository_id,
    from: broken ? { id: failed.id, revision: failed.revision, status: failed.status } : null,
    to: ready ? { id: ready.id, revision: ready.revision } : null,
    busy: task.busy === true, configured: task.configured === true, projectActive: task.active === true,
    migrationsApplied: Array.isArray(stages) && stages.some((stage: { stage: string; detail: string }) =>
      stage.stage === "applyMigrations" && stage.detail === "migrate_completed_with_deployment"),
    job: job ?? null
  };
}

export function rollbackBlockers(state: RollbackState, mayRollback: boolean, enabled: boolean): string[] {
  if (!enabled) return ["STAGING_DISABLED"];
  if (!state.from) return [state.busy ? "STAGING_IN_PROGRESS" : "NOTHING_TO_ROLL_BACK"];
  return [
    ...(mayRollback ? [] : ["ROLE_NOT_ALLOWED"]), ...(state.projectActive ? [] : ["PROJECT_NOT_ACTIVE"]),
    ...(state.configured ? [] : ["STAGING_NOT_CONFIGURED"]), ...(state.busy ? ["STAGING_IN_PROGRESS"] : []),
    ...(state.to ? [] : ["NO_PREVIOUS_READY"])
  ];
}

/** ROLLBACK_STAGING, inside the ControlService transaction, which audits the returned data with it. */
export async function requestRollback(client: PoolClient, command: ControlCommand, context: ControlContext, enabled: boolean) {
  const taskId = z.uuid().safeParse(command.targetId);
  const payload = rollbackSchema.safeParse(command.payload);
  if (!taskId.success || !payload.success) throw new ControlError("INVALID_COMMAND", "INVALID_ROLLBACK_REQUEST");
  if (!enabled) throw new ControlError("UPSTREAM_UNAVAILABLE", "STAGING_DISABLED");
  // Sending to staging takes the same lock: a double click or another process sees this job.
  await client.query("SELECT jev_lock_project_scope($1::uuid)", [command.projectId]);
  const state = await readRollbackState(client, command.projectId, taskId.data);
  if (!state) throw new ControlError("NOT_FOUND", "task not found");
  const [blocker] = rollbackBlockers(state, true, enabled);
  if (blocker) throw new ControlError("CONFLICT", blocker);
  const from = state.from!, to = state.to!;
  if (payload.data.revision !== to.revision) throw new ControlError("CONFLICT", "REVIEW_STALE");
  const job = (await client.query(
    `INSERT INTO jobs (queue, job_type, payload, idempotency_key, max_attempts, correlation_id, project_id, task_id)
     VALUES ($1, $2, $3::jsonb, $4 || (SELECT count(*) FROM jobs WHERE task_id = $6 AND job_type = $2), 3, $7, $5, $6)
     RETURNING id`,
    [STAGING_DEPLOY_QUEUE, STAGING_ROLLBACK_JOB_TYPE,
      JSON.stringify({ projectId: command.projectId, repositoryId: state.repositoryId, taskId: taskId.data,
        revision: to.revision, fromRevision: from.revision, requestedBy: context.actor.id }),
      `staging-rollback:${from.id}:`, command.projectId, taskId.data, context.correlationId])).rows[0];
  return {
    jobId: job.id as string, taskId: taskId.data, fromRevision: from.revision, fromDeploymentId: from.id,
    toRevision: to.revision, toDeploymentId: to.id
  };
}
