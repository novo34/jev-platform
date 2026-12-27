import type { Pool } from "pg";
import {
  REWORKABLE_STATUSES, contextIntentRefusal, type ContextPackDocument, type AdaptiveWorkflowDocument
} from "@jev/execution-plan";
import { REAL_ORDER, SCOPE } from "./dashboard.js";

// PLT-049. Read model of the adaptive layer: what the records of a task say and which of the refusals that
// already stop its work apply now. Nothing here decides or writes; null is "not measured", never OK.

const CLOSED = "'DONE','REJECTED','CANCELLED','COMPLETED'";

/** One row per task with the newest of each record. */
const FACTS = `
  SELECT t.id AS "taskId", t.project_id AS "projectId", p.name AS "projectName", t.title, t.status,
         (p.status = 'ACTIVE' AND t.status NOT IN (${CLOSED}) AND o.status IS DISTINCT FROM 'CANCELLED') AS live,
         b.id AS "briefId", b.version AS "briefVersion", b.document AS brief,
         c.id AS "contractId", c.version AS "contractVersion",
         bp.blueprint_id AS "blueprintId", bp.revision,
         k.status AS "packStatus", k.block_reason AS "blockReason", k.document AS pack,
         w.version AS "workflowVersion", w.document AS workflow,
         h.blueprint_id AS "handoffBlueprintId", h.blueprint_revision AS "handoffRevision", h.document AS "handoffPack",
         v.head_sha AS "hygieneSha", v.hygiene
    FROM tasks t
    JOIN projects p ON p.id = t.project_id
    LEFT JOIN orders o ON o.id = t.order_id
    LEFT JOIN LATERAL (SELECT id, version, document FROM intent_briefs
      WHERE order_id = t.order_id AND organization_id = p.organization_id ORDER BY version DESC LIMIT 1) b ON TRUE
    LEFT JOIN LATERAL (SELECT id, version FROM acceptance_contracts
      WHERE intent_id = b.id AND organization_id = p.organization_id ORDER BY version DESC LIMIT 1) c ON TRUE
    LEFT JOIN LATERAL (SELECT blueprint_id, revision FROM execution_blueprints
      WHERE task_id = t.id ORDER BY revision DESC LIMIT 1) bp ON TRUE
    LEFT JOIN LATERAL (SELECT status, block_reason, document FROM context_packs
      WHERE task_id = t.id ORDER BY version DESC LIMIT 1) k ON TRUE
    LEFT JOIN LATERAL (SELECT version, document FROM adaptive_workflows
      WHERE task_id = t.id ORDER BY version DESC LIMIT 1) w ON TRUE
    -- The newest developer handoff until a worker claims it: queued runs are checked again when they start.
    LEFT JOIN LATERAL (
      SELECT x.blueprint_id, x.blueprint_revision, cp.document
        FROM (SELECT * FROM execution_step_handoffs WHERE task_id = t.id AND document ->> 'agent_role' = 'developer'
               ORDER BY created_at DESC, id DESC LIMIT 1) x
        JOIN context_packs cp ON cp.id = x.context_pack_id
       WHERE t.status = 'RUNNING' AND NOT EXISTS (SELECT 1 FROM task_runs r WHERE r.handoff_id = x.id AND r.status <> 'QUEUED')
         -- An applied image uses up its handoff without a run.
         AND NOT EXISTS (SELECT 1 FROM github_operations g WHERE g.handoff_id = x.id AND g.status = 'SUCCESS')) h ON TRUE
    -- The same run the task review shows.
    LEFT JOIN LATERAL (SELECT head_sha, metadata -> 'hygiene' AS hygiene FROM task_runs
      WHERE task_id = t.id AND head_sha IS NOT NULL AND metadata ? 'hygiene' ORDER BY created_at DESC, id DESC LIMIT 1) v ON TRUE`;

export type BlockerKind = "CONTEXT_BLOCKED" | "STALE_CONTEXT" | "INTENT_NEEDS_CLARIFICATION" | "STALE_PLAN" | "HYGIENE";
interface Hygiene {
  status: string; blockers: string[];
  health?: { cleanup_debt_score: number; baseline_cleanup_debt_score: number };
}
interface Facts {
  taskId: string; projectId: string; projectName: string; title: string; status: string; live: boolean;
  briefId: string | null; briefVersion: number; brief: any;
  contractId: string | null; contractVersion: number;
  blueprintId: string | null; revision: number | null;
  packStatus: string | null; blockReason: string | null; pack: ContextPackDocument | null;
  workflowVersion: number | null; workflow: AdaptiveWorkflowDocument | null;
  handoffBlueprintId: string | null; handoffRevision: number; handoffPack: ContextPackDocument | null;
  hygieneSha: string | null; hygiene: Hygiene | null;
}

const refusal = (facts: Facts, pack: ContextPackDocument) => contextIntentRefusal(pack,
  facts.briefId ? { id: facts.briefId, version: facts.briefVersion, document: facts.brief } : null,
  facts.contractId ? { id: facts.contractId, version: facts.contractVersion } : null);

function blockersOf(facts: Facts): BlockerKind[] {
  if (!facts.live) return [];
  const found: BlockerKind[] = [];
  // createHandoff refuses a BLOCKED pack (CONTEXT_BLOCKED).
  if (facts.packStatus === "BLOCKED" && ["PLANNED", "READY", ...REWORKABLE_STATUSES].includes(facts.status)) {
    found.push("CONTEXT_BLOCKED");
  }
  // loadRunnableHandoff, in its order: a superseded blueprint first, then the intent.
  if (facts.handoffPack) {
    if (facts.handoffBlueprintId !== facts.blueprintId || facts.handoffRevision !== facts.revision) found.push("STALE_PLAN");
    else {
      const refused = refusal(facts, facts.handoffPack);
      if (refused) found.push(refused);
    }
  }
  if (facts.hygiene?.blockers.length) found.push("HYGIENE");
  return found;
}

const hygieneOf = (sha: string, { status, blockers, health }: Hygiene) => ({
  commitSha: sha, status, blockers: blockers.length,
  baseline: health?.baseline_cleanup_debt_score ?? null, score: health?.cleanup_debt_score ?? null
});

export async function readTaskAdaptive(pool: Pool, taskIds: string[]) {
  const rows = (await pool.query(`${FACTS} WHERE t.id = ANY($1::uuid[])`, [taskIds])).rows as Facts[];
  return Object.fromEntries(rows.map((facts) => [facts.taskId, {
    intentDepth: (facts.brief?.documentation_depth ?? null) as string | null,
    blueprintRevision: facts.revision,
    context: !facts.pack ? null : {
      state: facts.packStatus === "BLOCKED" ? "BLOCKED" : refusal(facts, facts.pack) ?? "READY",
      reason: facts.blockReason
    },
    workflow: !facts.workflow ? null : {
      version: facts.workflowVersion!, budgetClass: facts.workflow.budget_class, steps: facts.workflow.steps,
      gates: facts.workflow.gates, evidence: facts.workflow.evidence_requirements
    },
    hygiene: facts.hygiene ? hygieneOf(facts.hygieneSha!, facts.hygiene) : null,
    blockers: blockersOf(facts)
  }]));
}

/** The latest analyzed verification of the project; null when none measured it. */
export async function readProjectHygiene(pool: Pool, projectId: string) {
  const found = (await pool.query(
    `SELECT r.head_sha, r.metadata -> 'hygiene' AS hygiene, t.id AS "taskId", t.title
       FROM task_runs r JOIN tasks t ON t.id = r.task_id LEFT JOIN orders o ON o.id = t.order_id
      WHERE t.project_id = $1 AND (o.id IS NULL OR ${REAL_ORDER}) AND r.head_sha IS NOT NULL AND r.metadata ? 'hygiene'
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1`, [projectId])).rows[0];
  return { latest: found ? { taskId: found.taskId as string, title: found.title as string,
    ...hygieneOf(found.head_sha, found.hygiene) } : null };
}

/**
 * $1..$3 are the visibility of SCOPE. One query whatever the number of projects or tasks. A failed canary is not
 * here: the database already raises its notification (migration 0055), which is read or unread.
 */
export async function readAdaptiveBlockers(pool: Pool, scope: unknown[], limit: number) {
  const tasks = await
    // Only the tasks that can have a block: a BLOCKED pack, a handoff waiting or hygiene blockers.
    pool.query(
      `${FACTS} WHERE ${SCOPE} AND (o.id IS NULL OR ${REAL_ORDER}) AND p.status = 'ACTIVE' AND t.status NOT IN (${CLOSED})
         AND (k.status = 'BLOCKED' OR h.document IS NOT NULL OR jsonb_array_length(v.hygiene -> 'blockers') > 0)
        ORDER BY t.updated_at DESC, t.id`, scope);
  const items = (tasks.rows as Facts[]).flatMap((facts) => blockersOf(facts).map((kind) => ({
    kind, projectId: facts.projectId, projectName: facts.projectName, taskId: facts.taskId, title: facts.title,
    ...(kind === "STALE_PLAN" ? { handoffRevision: facts.handoffRevision, revision: facts.revision } : {}),
    ...(kind === "HYGIENE" ? { count: facts.hygiene!.blockers.length } : {})
  })));
  return { total: items.length, items: items.slice(0, limit) };
}
