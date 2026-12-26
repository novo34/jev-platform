import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser } from "@jev/auth";
import { recordAudit } from "@jev/control";
import {
  DeveloperRunService,
  ExecutionPlanError,
  ExecutionPlanService,
  ExecutionPlanServiceError,
  normalizeResource,
  SECRET_PATTERN,
  signalRisk,
  type ExecutionPlanServiceOptions
} from "@jev/execution-plan";
import { BudgetStore } from "@jev/model-gateway";
import {
  IntentAcceptanceService,
  isImplementationBlocked,
  resolveAmbiguityThreshold,
  singleClientPool,
  WorkOrderError,
  WorkOrderService
} from "@jev/work-orders";
import { requireAuthenticatedUser } from "./auth.js";
import { LIST_LIMIT, REAL_ORDER } from "./dashboard.js";
import { fail as failOrder } from "./work-orders.js";

// The panel's way into the circuit: what is waiting to start, what JEV understood of one order, and one
// idempotent "start" that chains the existing services (task, one-step plan, context, handoff, run).
// It is one route because no route lets a browser find what a half-finished attempt already created.
// Same authorization as work-orders.ts (project:write); every check of the services stays in force.

const uuid = { type: "string", format: "uuid" } as const;
const orderParams = { type: "object", required: ["projectId", "orderId"], properties: { projectId: uuid, orderId: uuid } } as const;
const line = (maxLength: number) => ({ type: "string", minLength: 1, maxLength }) as const;

interface StartBody {
  title: string; risk: "R0" | "R1"; resources: string[]; objective: string; repositoryId?: string;
  intentVersion: number; contractVersion: number;
}

/** A refusal of this route; the panel says in plain words what to do about each code. */
class Refused extends Error {
  constructor(readonly code: string, readonly status = 409) { super(code); }
}

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof Refused) return reply.code(error.status).send({ error: error.code });
  if (error instanceof ExecutionPlanServiceError) {
    return reply.code(error.code === "INVALID_INPUT" ? 400 : 409).send({ error: error.code, message: error.message });
  }
  if (error instanceof ExecutionPlanError) return reply.code(400).send({ error: error.code });
  return failOrder(reply, error);
}

/** The real order of that project with its latest brief and that brief's contract. */
async function readOrder(db: Pool, actor: AuthenticatedUser, projectId: string, orderId: string) {
  const order = (await db.query(
    `SELECT o.id, o.objective, o.status FROM orders o WHERE o.id = $1 AND o.project_id = $2 AND ${REAL_ORDER}`,
    [orderId, projectId])).rows[0] as { id: string; objective: string; status: string } | undefined;
  if (!order) throw new WorkOrderError("ORDER_NOT_FOUND");
  const intents = new IntentAcceptanceService(db);
  const brief = await intents.getLatestIntentBriefForOrder(actor.organizationId, orderId);
  const contract = brief && await intents.getLatestAcceptanceContractForIntent(actor.organizationId, brief.id);
  const blocked = !!brief && isImplementationBlocked(brief.document, resolveAmbiguityThreshold());
  return { order, brief, contract, blocked };
}

/**
 * Its developer runs all ended without publishing anything: the only case "start" runs again. A commit that
 * succeeded, or whose outcome is pending or unknown, belongs to the rework path. The task is still RUNNING.
 */
const RETRYABLE = `(t.status = 'RUNNING'
  AND EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = t.id AND r.handoff_id IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = t.id AND r.handoff_id IS NOT NULL
                   AND r.status NOT IN ('FAILED', 'CANCELLED'))
  AND NOT EXISTS (SELECT 1 FROM github_operations g WHERE g.task_id = t.id AND g.status <> 'FAILED'
                   AND g.action IN ('GITHUB_COMMIT_FILES', 'GITHUB_WRITE_FILE')))`;

/** The task this order is being worked on with (a discarded one does not count), with its step and run. */
async function readTask(db: Pool, orderId: string) {
  return (await db.query(
    `SELECT t.id, t.title, t.risk, t.status, t.repository_id AS "repositoryId", b.document -> 'steps' -> 0 AS step,
            EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = t.id AND r.handoff_id IS NOT NULL) AS "hasRun",
            ${RETRYABLE} AS retryable,
            (t.status = 'RUNNING' AND NOT ${RETRYABLE} AND (SELECT r.status IN ('FAILED', 'CANCELLED') FROM task_runs r
              WHERE r.task_id = t.id ORDER BY r.created_at DESC LIMIT 1)) IS TRUE AS stopped,
            (SELECT COALESCE(r.metadata ->> 'error', r.status) FROM task_runs r
              WHERE r.task_id = t.id AND r.handoff_id IS NOT NULL ORDER BY r.created_at DESC LIMIT 1) AS "lastError"
       FROM tasks t
       LEFT JOIN LATERAL (SELECT document FROM execution_blueprints WHERE task_id = t.id
                           ORDER BY revision DESC LIMIT 1) b ON TRUE
      WHERE t.order_id = $1 AND t.status <> 'REJECTED' ORDER BY t.created_at, t.id LIMIT 1`, [orderId]
  )).rows[0] as {
    id: string; title: string; risk: string; status: string; repositoryId: string; hasRun: boolean;
    retryable: boolean; /** Ended badly with a commit that may exist: its review decides. */ stopped: boolean; lastError: string | null;
    step: { step_id: string; objective: string; affected_resources: string[] } | null;
  } | undefined;
}

export function registerOrderStartRoutes(
  app: FastifyInstance, pool: Pool, options: ExecutionPlanServiceOptions = {}, developerRunner = false
): void {
  const budgets = new BudgetStore(pool);
  // Orders being started by this process. Each holds one connection, so they are few (the pool has 10).
  const starting = new Set<string>();

  function route<P>(method: "GET" | "POST", url: string, schema: object,
    run: (actor: AuthenticatedUser, request: FastifyRequest<{ Params: P; Body: any; Querystring: any }>, reply: FastifyReply) => Promise<object>) {
    app.route<{ Params: P; Body: any; Querystring: any }>({
      method, url, schema,
      handler: async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        try {
          const actor = await requireAuthenticatedUser(pool, request);
          await authorizeProject(pool, actor, (request.params as { projectId: string }).projectId, "project:write");
          return await run(actor, request, reply);
        } catch (error) {
          if (error instanceof AuthError) {
            return reply.code(error.code === "FORBIDDEN" ? 403 : 401).send({ error: error.code });
          }
          return fail(reply, error);
        }
      }
    });
  }

  route<{ projectId: string }>("GET", "/projects/:projectId/pending-orders", {
    params: { type: "object", required: ["projectId"], properties: { projectId: uuid } },
    querystring: { type: "object", additionalProperties: false,
      properties: { offset: { type: "integer", minimum: 0, maximum: 1_000_000, default: 0 } } }
  }, async (_actor, request) => {
    const { offset } = request.query as { offset: number };
    // Waiting: open, with an intent, and no task that moved on: none started, or only failed without a commit.
    const rows = (await pool.query(
      `SELECT o.id, o.objective, o.created_at AS "createdAt", (count(*) OVER())::int AS total
         FROM orders o
        WHERE o.project_id = $1 AND ${REAL_ORDER} AND o.status NOT IN ('COMPLETED', 'CANCELLED')
          AND EXISTS (SELECT 1 FROM intent_briefs i WHERE i.order_id = o.id)
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.order_id = o.id AND t.status <> 'REJECTED' AND NOT ${RETRYABLE}
            AND (t.status NOT IN ('PLANNED', 'READY', 'BLOCKED')
              OR EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = t.id)))
        ORDER BY o.created_at DESC, o.id LIMIT ${LIST_LIMIT} OFFSET $2`,
      [request.params.projectId, offset])).rows;
    return { developerRunner, offset, total: rows[0]?.total ?? 0, items: rows.map(({ total: _, ...row }) => row) };
  });

  route<{ projectId: string; orderId: string }>("GET", "/projects/:projectId/orders/:orderId", { params: orderParams },
    async (actor, { params: p }) => {
      const { order, brief, contract, blocked } = await readOrder(pool, actor, p.projectId, p.orderId);
      const task = await readTask(pool, p.orderId);
      const requirements = (await pool.query(
        "SELECT id, title, description FROM requirements WHERE order_id = $1 ORDER BY created_at, requirement_key LIMIT 100",
        [p.orderId])).rows;
      const repositories = (await pool.query(
        `SELECT id, full_name AS "fullName" FROM repositories WHERE project_id = $1
          ORDER BY primary_repository DESC, full_name LIMIT ${LIST_LIMIT}`, [p.projectId])).rows;
      return {
        developerRunner, order, requirements, repositories,
        intent: brief && {
          version: brief.version, needsClarification: blocked, goal: brief.document.goal,
          requestedChange: brief.document.requested_change, inScope: brief.document.in_scope,
          outOfScope: brief.document.out_of_scope, assumptions: brief.document.assumptions,
          openQuestions: brief.document.open_questions
        },
        contract: contract && { version: contract.version, criteria: contract.document.acceptance_criteria },
        task: task ? {
          id: task.id, title: task.title, risk: task.risk, status: task.status, hasRun: task.hasRun,
          failure: task.retryable ? task.lastError : null, stopped: task.stopped,
          resources: task.step?.affected_resources ?? null, objective: task.step?.objective ?? null
        } : null
      };
    });

  route<{ projectId: string; orderId: string }>("POST", "/projects/:projectId/orders/:orderId/start", {
    params: orderParams,
    body: {
      type: "object", additionalProperties: false,
      required: ["title", "risk", "resources", "objective", "intentVersion", "contractVersion"],
      properties: {
        title: line(512), objective: line(512), repositoryId: uuid, risk: { type: "string", enum: ["R0", "R1"] },
        resources: { type: "array", minItems: 1, maxItems: 50, items: line(512) },
        intentVersion: { type: "integer", minimum: 1 }, contractVersion: { type: "integer", minimum: 1 }
      }
    }
  }, async (actor, request, reply) => {
    // Before anything is created: without a runner nothing would execute it.
    if (!developerRunner) throw new Refused("DEVELOPER_RUNNER_DISABLED", 503);
    const { projectId, orderId } = request.params;
    const key = orderId.toLowerCase();
    if (starting.has(key) || starting.size >= 3) throw new Refused("START_IN_PROGRESS");
    starting.add(key);
    let client: PoolClient | undefined;
    let unlockError: Error | undefined;
    let locked = false;
    try {
      client = await pool.connect();
      locked = (await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [`jev:start:${key}`])).rows[0].ok;
      if (!locked) throw new Refused("START_IN_PROGRESS");
      // Everything runs on the locked connection, as ensureIntakeTask does: no second one to wait for.
      const db = singleClientPool(client);
      const result = await start(db, actor, projectId, orderId, request.body as StartBody, request.id);
      return reply.code(result.created ? 201 : 200).send({ taskId: result.taskId });
    } finally {
      if (locked) {
        await client!.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`jev:start:${key}`])
          .catch((error: Error) => { unlockError = error; });
      }
      // A session lock survives release(): destroy the connection if unlock failed.
      client?.release(unlockError);
      starting.delete(key);
    }
  });

  async function start(db: Pool, actor: AuthenticatedUser, projectId: string, orderId: string, input: StartBody,
    requestId: string): Promise<{ taskId: string; created: boolean }> {
    const { order, brief, contract, blocked } = await readOrder(db, actor, projectId, orderId);
    let task = await readTask(db, orderId);
    // Already asked for: repeating the request changes nothing. After a failure it is a new, confirmed attempt.
    if (task?.hasRun && !task.retryable) return { taskId: task.id, created: false };
    if (order.status === "COMPLETED" || order.status === "CANCELLED") throw new Refused("ORDER_CLOSED");
    if (!brief) throw new Refused("INTENT_REQUIRED");
    if (blocked) throw new Refused("INTENT_NEEDS_CLARIFICATION");
    if (!contract) throw new Refused("ACCEPTANCE_CONTRACT_REQUIRED");
    if (brief.version !== input.intentVersion || contract.version !== input.contractVersion) {
      throw new Refused("INTENT_CHANGED");
    }

    // The plan cannot be edited afterwards, so what would make it unrunnable is refused now.
    const signals = signalRisk(brief.document.risk_signals);
    if (signals !== "R0" && signals !== "R1") throw new Refused("RISK_NOT_ALLOWED");
    const resources = task?.step?.affected_resources ?? input.resources.map((entry) => normalizeResource(entry.trim()));
    const objective = task?.step?.objective ?? input.objective.trim();
    const title = task?.title ?? input.title.trim();
    if (!title || !objective) throw new Refused("INVALID_INPUT", 400);
    if ([title, objective, ...resources].some((text) => SECRET_PATTERN.test(text))) {
      throw new Refused("CREDENTIAL_IN_HANDOFF");
    }
    const [budget] = await budgets.overview(actor.organizationId, [projectId]);
    if (budget!.state === "NO_POLICY") throw new Refused("BUDGET_POLICY_REQUIRED");
    if (budget!.state === "EXCEEDED") throw new Refused("BUDGET_EXCEEDED");
    if (budget!.state === "BLOCKED_CURRENCY") throw new Refused("BUDGET_CURRENCY_UNSUPPORTED");
    const state = (await db.query(
      `SELECT p.status, EXISTS (SELECT 1 FROM github_user_identities g
          WHERE g.organization_id = p.organization_id AND g.user_id = $2) AS identity
         FROM projects p WHERE p.id = $1`, [projectId, actor.id])).rows[0];
    if (state?.status !== "ACTIVE") throw new Refused("PROJECT_NOT_ACTIVE");
    const repositories = (await db.query(
      `SELECT r.id, r.primary_repository AS main, i.repository_id IS NOT NULL AS connected,
              jev_is_self_repository(r.full_name) AS self
         FROM repositories r LEFT JOIN github_repository_installations i ON i.repository_id = r.id
        WHERE r.project_id = $1`, [projectId])).rows;
    const wanted = task?.repositoryId ?? input.repositoryId;
    const repository = wanted ? repositories.find((entry) => entry.id === wanted)
      : repositories.length === 1 ? repositories[0] : repositories.find((entry) => entry.main);
    if (!repository) throw new Refused("REPOSITORY_NOT_FOUND");
    if (!repository.connected) throw new Refused("GITHUB_NOT_CONNECTED");
    // The branch and the commit are made on behalf of this person.
    if (!state.identity) throw new Refused("GITHUB_IDENTITY_REQUIRED");
    if (repository.self && !options.selfDevelopment) throw new Refused("SELF_DEVELOPMENT_DISABLED");

    const orders = new WorkOrderService(db, undefined, { intentService: new IntentAcceptanceService(db) });
    const plan = new ExecutionPlanService(db, options);
    const requirements = (await db.query(
      "SELECT id, requirement_key AS key FROM requirements WHERE order_id = $1 ORDER BY requirement_key LIMIT 100",
      [orderId])).rows as { id: string; key: string }[];
    const taskId = task?.id ?? (await orders.createTask({
      projectId, orderId, repositoryId: repository.id, title, risk: input.risk,
      requirementIds: requirements.map((entry) => entry.id)
    })).id;
    if (!task?.step) {
      await plan.createBlueprint(actor, projectId, taskId, {
        objective, source_requirements: requirements.map((entry) => entry.key), constraints: [], assumptions: [],
        parallel_groups: [], required_capabilities: [], required_evidence: ["tests"],
        rollback_strategy: "revert", completion_criteria: contract.document.acceptance_criteria.map((entry) => entry.criterion),
        steps: [{ step_id: "a", objective, inputs: resources, outputs: ["diff"], dependencies: [],
          affected_resources: resources, capabilities: ["code_write", "command_execute"], evidence_required: ["tests"],
          exit_criteria: contract.document.acceptance_criteria.map((entry) => entry.criterion) }]
      });
      task = await readTask(db, orderId);
    }
    const pack = await plan.buildContextPack(actor, projectId, taskId);
    const handoff = await plan.createHandoff(actor, projectId, taskId, {
      stepId: task?.step?.step_id ?? "a", contextPackId: pack.id, agentRole: "developer", harness: "claude-code", authorizedResources: resources
    });
    // The human approval of this order, recorded before anything can run.
    await recordAudit(db, { actor, correlationId: requestId },
      { action: "ORDER_START_CONFIRMED", commandId: randomUUID(), projectId, targetId: orderId }, "SUCCESS", {
        taskId, intentId: brief.id, intentVersion: brief.version, contractId: contract.id,
        contractVersion: contract.version, resources, handoffId: handoff.handoff_id
      });
    await new DeveloperRunService(db, plan).enqueue(actor, projectId, handoff.handoff_id, requestId);
    return { taskId, created: true };
  }
}
