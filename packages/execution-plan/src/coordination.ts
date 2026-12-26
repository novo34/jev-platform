import type { Pool } from "pg";
import { REWORKABLE_STATUSES } from "./rework.js";
import type { ExecutionBlueprintDocument } from "./types.js";

// PLT-016: whose turn a task is, which step, and what stops it. Derived from the records each role
// already leaves; nothing here decides or writes.

type Db = Pick<Pool, "query">;

export interface StepState {
  stepId: string;
  objective: string;
  state: "DONE" | "READY" | "BLOCKED";
  waitingOn: string[];
}

/** Blueprint order; the first READY step is the next one. */
export function stepStates(blueprint: ExecutionBlueprintDocument, done: ReadonlySet<string>): StepState[] {
  return blueprint.steps.map((step) => {
    const waitingOn = step.dependencies.filter((dependency) => !done.has(dependency));
    return { stepId: step.step_id, objective: step.objective,
      state: done.has(step.step_id) ? "DONE" : waitingOn.length ? "BLOCKED" : "READY", waitingOn };
  });
}

/**
 * SQL over `execution_step_handoffs h`: a person applied an accepted image for this handoff (PLT-028).
 * The ledger is written by the control plane only, so it is evidence without a developer run.
 */
export const APPLIED_OPERATION = `SELECT o.created_at FROM github_operations o
  WHERE o.task_id = h.task_id AND o.action = 'GITHUB_COMMIT_FILES' AND o.status = 'SUCCESS'
    AND o.handoff_id = h.id`;
export const APPLIED_HANDOFF = `EXISTS (${APPLIED_OPERATION})`;

/** Steps done for exactly this blueprint revision: a developer run that ended well, or an applied image. */
export async function succeededSteps(db: Db, taskId: string, blueprint: ExecutionBlueprintDocument): Promise<Set<string>> {
  const rows = (await db.query(
    `SELECT DISTINCT h.step_id FROM execution_step_handoffs h
      WHERE h.task_id = $1 AND h.blueprint_id = $2 AND h.blueprint_revision = $3 AND (${APPLIED_HANDOFF}
        OR EXISTS (SELECT 1 FROM task_runs r WHERE r.handoff_id = h.id AND r.task_id = h.task_id AND r.status = 'SUCCEEDED'))`,
    [taskId, blueprint.blueprint_id, blueprint.revision])).rows;
  return new Set(rows.map((row) => row.step_id as string));
}

export type AgentRole = "architect" | "developer" | "verifier" | "integrator";
export interface Blocker { code: string; stepIds?: string[]; taskId?: string; taskTitle?: string }
export interface Coordination {
  roles: Array<{ role: AgentRole; state: "DONE" | "WORKING" | "TURN" | "BLOCKED" | "PENDING" }>;
  /** `person` is a human decision; null when the task is finished. */
  turn: AgentRole | "person" | null;
  stepId: string | null;
  blockers: Blocker[];
  steps: StepState[];
  /** Resources no other task of the repository may write while this one is open. */
  holds: string[];
  /** Relays of the task, from its append-only state history. */
  handovers: Array<{ at: string; to: string; actorType: string | null; cause: string | null }>;
}

const ORDER: AgentRole[] = ["architect", "developer", "verifier", "integrator"];

/** Null when the task does not exist. The caller authorized reading it. */
export async function readCoordination(db: Db, taskId: string): Promise<Coordination | null> {
  const task = (await db.query(
    `SELECT t.status, t.project_id, p.status AS project_status,
            (SELECT document FROM execution_blueprints b WHERE b.task_id = t.id ORDER BY revision DESC LIMIT 1) AS blueprint,
            (SELECT metadata ->> 'jobId' FROM task_runs r WHERE r.task_id = t.id AND r.finished_at IS NULL AND r.handoff_id IS NOT NULL) AS developing,
            EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = t.id AND r.finished_at IS NULL AND r.handoff_id IS NULL) AS verifying,
            jev_task_holds_resources(t.id) AS holding,
            ARRAY(SELECT jev_task_resources(t.id)) AS resources
       FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = $1`, [taskId])).rows[0];
  if (!task) return null;
  const blueprint = task.blueprint as ExecutionBlueprintDocument | null;
  const steps = blueprint ? stepStates(blueprint, await succeededSteps(db, taskId, blueprint)) : [];
  const history = (await db.query(
    `SELECT from_status, to_status, actor_type, cause, created_at FROM task_state_history
      WHERE task_id = $1 ORDER BY created_at, id`, [taskId])).rows;

  const status = task.status as string;
  const next = steps.find((step) => step.state === "READY");
  // A task stopped while deploying is the integrator's to retry, not the developer's.
  const stoppedInStaging = ["BLOCKED", "FAILED"].includes(status) && history.at(-1)?.from_status === "STAGING";
  const turn: Coordination["turn"] = ["DONE", "REJECTED"].includes(status) ? null
    : !blueprint ? "architect"
      : status === "VERIFYING" ? "verifier"
        : status === "AWAITING_HUMAN" ? "person"
          : ["VERIFIED", "STAGING", "APPROVED"].includes(status) || stoppedInStaging ? "integrator" : "developer";
  const working = (turn === "developer" && task.developing) || (turn === "verifier" && task.verifying) || status === "STAGING";

  const blockers: Blocker[] = [];
  if (turn && task.project_status !== "ACTIVE") blockers.push({ code: "PROJECT_NOT_ACTIVE" });
  if (turn === "developer" && !working) {
    if (status !== "RUNNING" && !REWORKABLE_STATUSES.includes(status)) blockers.push({ code: "TASK_NOT_RUNNING" });
    const waiting = steps.find((step) => step.state === "BLOCKED");
    if (!next && waiting) blockers.push({ code: "DEPENDENCIES_PENDING", stepIds: waiting.waitingOn });
    const wanted = [...task.resources, ...(blueprint!.steps.find((step) => step.step_id === next?.stepId)?.affected_resources ?? [])];
    const holder = (await db.query(
      "SELECT id, title, project_id FROM tasks WHERE id = jev_resource_holder($1, $2::text[])", [taskId, wanted])).rows[0];
    // Reading this task does not give access to another project: its task stays unnamed.
    if (holder) blockers.push({ code: "RESOURCE_LOCKED",
      ...(holder.project_id === task.project_id ? { taskId: holder.id, taskTitle: holder.title } : {}) });
  }

  const reached = turn === null ? (status === "DONE" ? ORDER.length : 0) : turn === "person" ? 3 : ORDER.indexOf(turn);
  return {
    roles: ORDER.map((role, index) => ({ role, state: role === turn
      ? (working ? "WORKING" : blockers.length ? "BLOCKED" : "TURN")
      : index < reached ? "DONE" : "PENDING" })),
    turn,
    stepId: turn === "developer" ? next?.stepId ?? null : null,
    blockers,
    steps,
    holds: task.holding ? task.resources : [],
    handovers: history.map((row) => ({ at: row.created_at.toISOString(), to: row.to_status, actorType: row.actor_type, cause: row.cause }))
  };
}
