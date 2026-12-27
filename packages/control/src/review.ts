import { createApproval, type Queryable } from "@jev/db";
import type { PoolClient } from "pg";
import { z } from "zod";
import { ControlError, type ControlCommand, type ControlContext } from "./types.js";

// PLT-021. The one place that says what a human review is looking at. The read
// model and the decision share it, so both judge the same snapshot.
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const decisionPayload = z.object({
  decision: z.enum(["APPROVED", "CHANGES_REQUESTED", "REJECTED"]),
  deploymentId: z.uuid().nullable(),
  commitSha: sha.nullable(),
  comment: z.string().trim().max(2000).optional(),
  migrationIds: z.array(z.string().max(1024)).max(1000).optional(),
  migrationsUndetermined: z.boolean().optional()
}).strict();

export interface TaskChanges { complete: boolean; files: Array<{ path: string; deleted: boolean }> }

/** Changed files as the controlled writer recorded them; null when nothing did. */
export async function readTaskChanges(db: Queryable, taskId: string): Promise<TaskChanges | null> {
  // A commit names its predecessor, so reservation order is commit order: the last one wins per path.
  const rows = (await db.query(
    `SELECT action, status, result->'files' AS files FROM github_operations
      WHERE task_id = $1 AND action IN ('GITHUB_WRITE_FILE','GITHUB_COMMIT_FILES') AND status <> 'FAILED'
      ORDER BY created_at, command_id`, [taskId])).rows;
  if (rows.length === 0) return null;
  const files = new Map<string, boolean>();
  for (const row of rows) {
    for (const file of (row.files ?? []) as Array<{ path: string; deleted?: boolean }>) files.set(file.path, file.deleted === true);
  }
  // WRITE_FILE records no path and an unresolved write may have published: either makes the list partial.
  return { complete: rows.every((row) => row.action === "GITHUB_COMMIT_FILES" && row.status === "SUCCESS"),
    files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, deleted]) => ({ path, deleted })) };
}

// The migration rule (docs/GITHUB_APP.md): any file under a directory with one of these names.
const MIGRATION_PATH = /(^|\/)(migrations?|migrate|alembic\/versions)\//i;

export interface TaskMigrations { ids: string[]; undetermined: boolean }
export async function readTaskMigrations(db: Queryable, taskId: string): Promise<TaskMigrations> {
  const changes = await readTaskChanges(db, taskId);
  return { ids: (changes?.files ?? []).map((file) => file.path).filter((path) => MIGRATION_PATH.test(path)),
    undetermined: !changes?.complete };
}

/** The person must have confirmed exactly what the server computes now. */
export function assertMigrationsConfirmed(confirmed: { migrationIds?: string[]; migrationsUndetermined?: boolean },
  actual: TaskMigrations): void {
  if (!confirmed.migrationIds || (actual.undetermined && !confirmed.migrationsUndetermined)) {
    throw new ControlError("CONFLICT", "MIGRATIONS_NOT_CONFIRMED");
  }
  if (Boolean(confirmed.migrationsUndetermined) !== actual.undetermined ||
      JSON.stringify([...confirmed.migrationIds].sort()) !== JSON.stringify([...actual.ids].sort())) {
    throw new ControlError("CONFLICT", "MIGRATIONS_MISMATCH");
  }
}

/** Foundation orders/visual_policy.py: these always need a person looking at staging. */
export const VISUAL_WORK_TYPES: readonly string[] = ["IMAGE_REPLACEMENT", "IMAGE_GENERATION", "IMAGE_EDIT", "UI_REFERENCE_REDESIGN"];

export interface ReviewState {
  status: string;
  workType: string;
  /** Last commit the controlled writer published for the task. */
  publishedSha: string | null;
  repository: { id: string; fullName: string } | null;
  deployment: { id: string; status: string; url: string | null; revision: string; createdAt: Date;
    environment: string; newerRevision: string | null } | null;
  /** Task head that the deployed revision integrates; null when the ledger does not prove it. */
  commitSha: string | null;
  pullRequest: { number: number; url: string } | null;
  /** A merge was sent (or reserved) and its outcome is not recorded yet. */
  mergeUnconfirmed: boolean;
  /** PLT-043: a critical documentation impact of the task is still unresolved. */
  documentationBlocked: boolean;
}

/** PLT-043. Without any recorded impact nothing blocks: the task is "not evaluated", not "without impact". */
export async function documentationBlocked(db: Queryable, taskId: string): Promise<boolean> {
  return (await db.query(
    `SELECT 1 FROM documentation_impacts i WHERE i.task_id = $1 AND i.severity = 'CRITICAL'
        AND NOT EXISTS (SELECT 1 FROM documentation_impact_resolutions r WHERE r.impact_id = i.id) LIMIT 1`,
    [taskId])).rows.length > 0;
}

export async function readReviewState(db: Queryable, projectId: string, taskId: string): Promise<ReviewState | null> {
  const task = (await db.query(
    `SELECT t.status, r.id AS repository_id, r.full_name, o.work_type,
            (SELECT g.result->'commit'->>'sha' FROM github_operations g WHERE g.task_id = t.id
               AND g.action IN ('GITHUB_COMMIT_FILES','GITHUB_WRITE_FILE') AND g.status = 'SUCCESS'
             ORDER BY g.created_at DESC, g.command_id DESC LIMIT 1) AS published_sha
       FROM tasks t LEFT JOIN repositories r ON r.id = t.repository_id LEFT JOIN orders o ON o.id = t.order_id
      WHERE t.id = $1 AND t.project_id = $2`, [taskId, projectId])).rows[0];
  if (!task) return null;

  // Same "latest staging deployment of the task" as the database triggers.
  const d = (await db.query(
    `SELECT d.id, d.status, d.url, d.revision, d.created_at, e.name,
            -- Something else was deployed later; only a completed return to this revision clears it.
            (SELECT n.revision FROM deployments n
              WHERE n.environment_id = d.environment_id AND n.insertion_seq > d.insertion_seq
                AND n.revision IS DISTINCT FROM d.revision
                AND NOT EXISTS (SELECT 1 FROM deployments b WHERE b.environment_id = d.environment_id
                  AND b.insertion_seq > n.insertion_seq AND b.revision = d.revision AND b.status = 'READY')
              ORDER BY n.insertion_seq DESC LIMIT 1) AS newer_revision
       FROM deployments d
       JOIN environments e ON e.id = d.environment_id AND e.kind = 'staging'
        AND e.project_id = d.project_id AND e.repository_id = d.repository_id
       JOIN tasks t ON t.id = d.task_id AND t.project_id = d.project_id AND t.repository_id = d.repository_id
      WHERE d.task_id = $1 AND d.project_id = $2
      ORDER BY d.insertion_seq DESC LIMIT 1`, [taskId, projectId])).rows[0];

  // The deployed revision itself selects the integration.
  const integrated = d ? (await db.query(
    `SELECT DISTINCT result->>'headSha' AS head FROM github_operations
      WHERE task_id = $1 AND project_id = $2 AND action = 'GITHUB_INTEGRATE_STAGING' AND status = 'SUCCESS'
        AND result->>'sha' = $3`, [taskId, projectId, d.revision])).rows : [];
  const head = integrated.length === 1 && sha.safeParse(integrated[0].head).success ? integrated[0].head as string : null;

  const prs = (await db.query(
    `SELECT result->>'number' AS number FROM github_operations
      WHERE task_id = $1 AND project_id = $2 AND action = 'GITHUB_CREATE_PR' AND status = 'SUCCESS'`,
    [taskId, projectId])).rows;
  const number = prs.length === 1 ? Number(prs[0].number) : NaN;
  const unconfirmed = (await db.query(
    `SELECT 1 FROM github_operations WHERE task_id = $1 AND project_id = $2
        AND action = 'GITHUB_MERGE_PR' AND status IN ('PENDING','UNKNOWN') LIMIT 1`, [taskId, projectId])).rows.length > 0;

  return {
    status: task.status,
    workType: task.work_type ?? "GENERAL",
    publishedSha: task.published_sha ?? null,
    repository: task.repository_id ? { id: task.repository_id, fullName: task.full_name } : null,
    deployment: d ? { id: d.id, status: d.status, url: /^https?:\/\//i.test(d.url ?? "") ? d.url : null,
      revision: d.revision, createdAt: d.created_at, environment: d.name, newerRevision: d.newer_revision } : null,
    commitSha: head,
    mergeUnconfirmed: unconfirmed,
    documentationBlocked: await documentationBlocked(db, taskId),
    pullRequest: task.full_name && Number.isSafeInteger(number) && number > 0
      ? { number, url: `https://github.com/${task.full_name}/pull/${number}` } : null
  };
}

/**
 * PLT-028/029: why a visual task cannot be approved or merged yet. Nobody can compare what staging does not
 * show: it needs a READY deployment with URL of exactly the task's last commit, not replaced afterwards.
 */
export function visualStagingBlockers(state: ReviewState): string[] {
  if (!VISUAL_WORK_TYPES.includes(state.workType)) return [];
  const d = state.deployment;
  if (!d) return ["VISUAL_STAGING_REQUIRED"];
  const current = d.status === "READY" && d.url && !d.newerRevision && state.commitSha
    && state.commitSha === state.publishedSha;
  return current ? [] : ["VISUAL_STAGING_REQUIRED"];
}

const notInReview = (status: string) => status !== "AWAITING_HUMAN" && status !== "APPROVED";

/** Why a decision is not possible on this snapshot (empty: possible). Roles are checked apart. */
export function decisionBlockers(state: ReviewState, decision: "APPROVED" | "CHANGES_REQUESTED" | "REJECTED"): string[] {
  if (notInReview(state.status) || (state.status === "APPROVED" && decision !== "CHANGES_REQUESTED")) {
    return ["TASK_NOT_IN_REVIEW"];
  }
  // Rework while a merge may have happened would leave code in main on a task that can never finish.
  if (decision === "CHANGES_REQUESTED" && state.mergeUnconfirmed) return ["MERGE_OUTCOME_UNKNOWN"];
  if (decision !== "APPROVED") return [];
  const reasons: string[] = [];
  if (!state.deployment) reasons.push("NO_STAGING_DEPLOYMENT");
  else {
    if (state.deployment.status !== "READY") reasons.push("STAGING_NOT_READY");
    if (!state.deployment.url) reasons.push("STAGING_URL_MISSING");
    if (!state.commitSha) reasons.push("REVISION_NOT_INTEGRATED");
  }
  if (!state.pullRequest) reasons.push("NO_PULL_REQUEST");
  if (state.documentationBlocked) reasons.push("DOCUMENTATION_IMPACT_UNRESOLVED");
  return [...reasons, ...visualStagingBlockers(state)];
}

/** Active states with no direct way to REJECTED: an idle task there can hold what another one waits for, and vice versa. */
const STOPPABLE_STATUSES: readonly string[] = ["RUNNING", "VERIFYING"];
/** States from which a person can discard a task without an open run. */
export const DISCARDABLE_STATUSES: readonly string[] = ["PLANNED", "READY", "CHANGES_REQUESTED", "BLOCKED", "FAILED", ...STOPPABLE_STATUSES];

/** PLT-016 DISCARD_TASK: REJECTED, which releases what the task holds. Branch and pull request stay in GitHub. */
export async function discardTask(client: PoolClient, command: ControlCommand, context: ControlContext) {
  const taskId = z.uuid().safeParse(command.targetId);
  const parsed = z.object({ comment: z.string().trim().min(1).max(2000) }).strict().safeParse(command.payload);
  if (!taskId.success || !parsed.success) throw new ControlError("INVALID_COMMAND", "COMMENT_REQUIRED");
  await client.query("SELECT jev_lock_project_scope($1::uuid)", [command.projectId]);
  const task = (await client.query(
    `SELECT status, EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = t.id AND r.finished_at IS NULL) AS busy
       FROM tasks t WHERE id = $1 AND project_id = $2`, [taskId.data, command.projectId])).rows[0];
  if (!task) throw new ControlError("NOT_FOUND", "task not found");
  if (!DISCARDABLE_STATUSES.includes(task.status)) throw new ControlError("CONFLICT", "TASK_NOT_DISCARDABLE");
  if (task.busy) throw new ControlError("CONFLICT", "RUN_EXISTS");
  for (const status of STOPPABLE_STATUSES.includes(task.status) ? ["BLOCKED", "REJECTED"] : ["REJECTED"]) {
    await client.query("SELECT jev_transition_task($1,$4,'USER',$2,'task_discarded',$3::jsonb)",
      [taskId.data, context.actor.id, JSON.stringify({ comment: parsed.data.comment, from: task.status }), status]);
  }
  return { status: "REJECTED" };
}

/** REVIEW_TASK, inside the ControlService transaction. The database triggers remain authoritative. */
export async function decideReview(client: PoolClient, command: ControlCommand, context: ControlContext) {
  const taskId = z.uuid().safeParse(command.targetId);
  const parsed = decisionPayload.safeParse(command.payload);
  if (!taskId.success || !parsed.success) throw new ControlError("INVALID_COMMAND", "INVALID_REVIEW_DECISION");
  const { decision, deploymentId, commitSha, comment } = parsed.data;
  if (decision !== "APPROVED" && !comment) throw new ControlError("INVALID_COMMAND", "COMMENT_REQUIRED");

  // Deployments, GitHub operations and task transitions take this lock too.
  await client.query("SELECT jev_lock_project_scope($1::uuid)", [command.projectId]);
  const state = await readReviewState(client, command.projectId, taskId.data);
  if (!state) throw new ControlError("NOT_FOUND", "task not found");
  if (notInReview(state.status)) throw new ControlError("CONFLICT", "TASK_NOT_IN_REVIEW");
  if ((state.deployment?.id ?? null) !== deploymentId || state.commitSha !== commitSha) {
    throw new ControlError("CONFLICT", "REVIEW_STALE");
  }
  const [blocker] = decisionBlockers(state, decision);
  if (blocker) throw new ControlError("CONFLICT", blocker);

  let migrations = {};
  if (decision === "APPROVED") {
    const actual = await readTaskMigrations(client, taskId.data);
    assertMigrationsConfirmed(parsed.data, actual);
    migrations = { migrationIds: actual.ids, migrationsUndetermined: actual.undetermined };
  }
  const evidence = { ...(deploymentId ? { stagingDeploymentId: deploymentId } : {}), ...(comment ? { comment } : {}),
    ...migrations, source: "human_review" };
  const approvalId = await createApproval(client, {
    projectId: command.projectId, taskId: taskId.data, actorUserId: context.actor.id, decision,
    revision: state.deployment?.revision, commitSha: state.commitSha ?? undefined,
    pullRequestUrl: state.pullRequest?.url, stagingUrl: state.deployment?.url ?? undefined, evidence
  });
  // Rework of an APPROVED task is transitioned by jev_create_approval itself (0017).
  if (state.status === "AWAITING_HUMAN") {
    await client.query("SELECT jev_transition_task($1,$2,'USER',$3,'human_review',$4::jsonb)",
      [taskId.data, decision, context.actor.id, JSON.stringify(evidence)]);
  }
  return { approvalId, status: decision };
}
