import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser } from "@jev/auth";
import {
  INTAKE_WORK_TYPE,
  IntentAcceptanceService,
  isImplementationBlocked,
  lockOrderIntentVersions,
  resolveAmbiguityThreshold
} from "@jev/work-orders";
import { buildStepHandoff, validateBlueprint, validatePlanRevision } from "./blueprint.js";
import {
  composeCapabilities,
  DELEGABLE_PERMISSIONS,
  requiredCapabilities,
  type HarnessAdapter
} from "./capabilities.js";
import {
  CONTEXT_PREAMBLE,
  isSafeContextItem,
  SECRET_PATTERN,
  MAX_ITEMS_PER_QUERY,
  productContextSources,
  recordProvenance,
  renderItem,
  type ContextItem,
  type ContextSource
} from "./context-sources.js";
import {
  contextBudgetFor,
  DEFAULT_CONTEXT_BUDGETS,
  estimateTokens,
  evaluateContext,
  TOKEN_ESTIMATE_METHOD,
  validateRetrievalPlan,
  type ContextClass
} from "./context.js";
import type {
  AdaptiveWorkflowDocument,
  CapabilityCompositionDocument,
  ContextPackDocument,
  ExecutionBlueprintDocument,
  ExecutionStepHandoffDocument,
  PlanRevisionDocument,
  RiskLevel
} from "./types.js";
import { validateCapabilityComposition, validateHarnessContract } from "./validation.js";
import { compileWorkflow } from "./workflow.js";
import { APPLIED_HANDOFF, stepStates, succeededSteps } from "./coordination.js";

export type ExecutionPlanServiceErrorCode =
  | "INVALID_INPUT"
  | "TASK_NOT_FOUND"
  | "BLUEPRINT_NOT_FOUND"
  | "CONTEXT_PACK_NOT_FOUND"
  | "HANDOFF_NOT_FOUND"
  | "SYSTEM_TASK"
  | "BLUEPRINT_EXISTS"
  | "BLUEPRINT_REQUIRED"
  | "INTENT_REQUIRED"
  | "INTENT_NEEDS_CLARIFICATION"
  | "DROP_APPROVAL_REQUIRED"
  | "CONTEXT_BLOCKED"
  | "STALE_CONTEXT"
  | "CAPABILITY_BLOCKED"
  | "CAPABILITY_UNSUPPORTED"
  | "STALE_BLUEPRINT"
  | "ROLE_NOT_ALLOWED"
  | "RISK_NOT_ALLOWED"
  | "SELF_DEVELOPMENT_DISABLED"
  | "CREDENTIAL_IN_HANDOFF"
  | "TASK_NOT_RUNNING"
  | "TASK_NOT_REWORKABLE"
  | "BRANCH_MOVED"
  | "NO_REPOSITORY"
  | "REQUESTER_NOT_ALLOWED"
  | "RUN_EXISTS"
  | "RUN_NOT_FOUND"
  | "TASK_NOT_VERIFYING"
  | "NO_PULL_REQUEST"
  | "PULL_REQUEST_UNAVAILABLE"
  | "CI_PENDING"
  | "CI_ABSENT"
  | "DEPENDENCIES_PENDING"
  | "RESOURCE_LOCKED"
  | "NO_NEXT_STEP";

export class ExecutionPlanServiceError extends Error {
  constructor(
    public readonly code: ExecutionPlanServiceErrorCode,
    message: string = code,
    public readonly details: string[] = []
  ) {
    super(message);
    this.name = "ExecutionPlanServiceError";
  }
}

export interface ExecutionPlanServiceOptions {
  /** Extra sources (repository rules, specifications, GitHub reads). */
  contextSources?: ContextSource[];
  /** What each harness can really do at runtime; narrows the registered contract. */
  harnessAdapters?: readonly HarnessAdapter[];
  contextBudgets?: Readonly<Record<string, number>>;
  ambiguityThreshold?: number;
  /** PLT-038: agents may work on JEV's own repositories (`JEV_SELF_DEVELOPMENT=1`). Off by default. */
  selfDevelopment?: boolean;
}

/** Everything a developer run needs, read from server records. */
export interface VerifiableTask {
  organizationId: string;
  projectId: string;
  taskId: string;
  orderId: string | null;
  repositoryId: string;
  repoFullName: string;
  defaultBranch: string;
  branch: string;
  title: string;
  risk: RiskLevel;
  criteria: Array<{ id: string; criterion: string; verification: string }>;
  requiredEvidence: string[];
  authorizedResources: string[];
  basis: string;
}

export interface RunnableHandoff {
  organizationId: string;
  projectId: string;
  taskId: string;
  orderId: string | null;
  repositoryId: string;
  repoFullName: string;
  branch: string;
  title: string;
  /** Above R1 only for JEV's own repositories with self development on (PLT-038). */
  risk: RiskLevel;
  selfRepository: boolean;
  maxActions: number | null;
  maxRetries: number | null;
  handoff: ExecutionStepHandoffDocument;
  contextPack: string;
  /** Person who created the handoff. */
  createdBy: string;
}

export interface PendingRevalidation {
  requirement: string;
  reason: string;
}

export interface ContextPackRecord {
  id: string;
  taskId: string;
  version: number;
  status: "READY" | "BLOCKED";
  blockReason: string | null;
  tokenBudget: number;
  measuredTokens: number;
  measurementMethod: string;
  document: ContextPackDocument;
  /** The text that was measured and would be sent. */
  rendered: string;
}

interface TaskScope {
  taskId: string;
  projectId: string;
  organizationId: string;
  orderId: string | null;
  workType: string;
  risk: RiskLevel;
}

type Db = Pick<PoolClient, "query">;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RISKS: readonly RiskLevel[] = ["R0", "R1", "R2", "R3", "R4"];

/** automatic_minimums of Foundation policies/risk-levels.yaml: a brief's risk_signals can only raise the risk. */
const RISK_SIGNAL_MINIMUMS: Readonly<Record<string, RiskLevel>> = {
  production_deploy: "R4", destructive_data_change: "R4", persistent_memory_promotion: "R4",
  auth_or_authorization_change: "R3", multi_tenant_isolation_change: "R3", database_schema_change: "R2",
  public_api_contract_change: "R2", high_ambiguity_intent: "R2", cross_layer_change: "R2",
  architectural_change: "R3", product_change: "R3", plan_mutation: "R2", self_improvement: "R4",
  repository_cleanup_delete: "R2", uncertain_code_deletion: "R3"
};

const maxRisk = (risks: RiskLevel[]): RiskLevel =>
  RISKS[Math.max(...risks.map((risk) => RISKS.indexOf(risk)))]!;

/** The lowest risk a brief's signals allow. */
export const signalRisk = (signals: readonly string[]): RiskLevel =>
  maxRisk(["R0", ...signals.flatMap((signal) =>
    Object.hasOwn(RISK_SIGNAL_MINIMUMS, signal) ? [RISK_SIGNAL_MINIMUMS[signal]!] : [])]);

const asObject = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ExecutionPlanServiceError("INVALID_INPUT", "a JSON object is required");
  }
  return value as Record<string, unknown>;
};

const pgCode = (error: unknown): string | undefined => (error as { code?: string } | null)?.code;

/**
 * Why a handoff built on `pack` is refused today, given the brief and contract in force. One rule for the
 * service and for the read models that report the block (PLT-049).
 */
export function contextIntentRefusal(
  pack: ContextPackDocument,
  brief: { id: string; version: number; document: Parameters<typeof isImplementationBlocked>[0] } | null,
  contract: { id: string; version: number } | null,
  ambiguityThreshold?: number
): "INTENT_NEEDS_CLARIFICATION" | "STALE_CONTEXT" | null {
  if (brief && isImplementationBlocked(brief.document, resolveAmbiguityThreshold(ambiguityThreshold))) {
    return "INTENT_NEEDS_CLARIFICATION";
  }
  const packed = (item: string) => pack.provenance.find((entry) => entry.item === item)?.source;
  return !brief || !contract ||
    packed("intent_brief") !== recordProvenance("intent-brief", brief) ||
    packed("acceptance_contract") !== recordProvenance("acceptance-contract", contract)
    ? "STALE_CONTEXT" : null;
}

/**
 * Persistence of blueprints, workflows, context and handoffs (PLT-041 PR 3).
 * Callers name a project; the organization is always read from the task on the
 * server and every lookup is filtered by that project and the actor's
 * organization. Route-level project authorization is the caller's job; only the
 * approval of dropped requirements is authorized here. Nothing runs an agent or
 * calls a model.
 */
export class ExecutionPlanService {
  private readonly intents: IntentAcceptanceService;
  private readonly sources: ContextSource[];
  private readonly adapters: ReadonlyMap<string, HarnessAdapter>;
  private readonly budgets: Readonly<Record<string, number>>;
  private readonly ambiguityThreshold: number;

  private readonly selfDevelopment: boolean;

  constructor(private readonly pool: Pool, options: ExecutionPlanServiceOptions = {}) {
    this.intents = new IntentAcceptanceService(pool);
    this.selfDevelopment = options.selfDevelopment === true;
    this.sources = [...productContextSources(pool, this.intents), ...(options.contextSources ?? [])];
    this.adapters = new Map((options.harnessAdapters ?? []).map((adapter) =>
      [validateHarnessContract(adapter.contract).harness, adapter]));
    this.budgets = options.contextBudgets ?? DEFAULT_CONTEXT_BUDGETS;
    this.ambiguityThreshold = resolveAmbiguityThreshold(options.ambiguityThreshold);
  }

  async createBlueprint(
    actor: AuthenticatedUser, projectId: string, taskId: string, input: unknown
  ): Promise<ExecutionBlueprintDocument> {
    const task = await this.task(this.pool, actor, projectId, taskId);
    const document = validateBlueprint({
      ...asObject(input), blueprint_id: randomUUID(), task_id: task.taskId, revision: 1
    });
    try {
      await this.transaction(async (client) => {
        await this.insertBlueprint(client, task, document, actor);
        await audit(client, task, actor, "execution_blueprint.created", "execution_blueprint", document.blueprint_id,
          { revision: 1 });
      });
    } catch (error) {
      if (pgCode(error) === "23505") throw new ExecutionPlanServiceError("BLUEPRINT_EXISTS", "the task already has a blueprint");
      throw error;
    }
    return document;
  }

  async getBlueprint(actor: AuthenticatedUser, projectId: string, blueprintId: string) {
    const rows = !UUID_PATTERN.test(blueprintId) ? [] : (await this.pool.query(
      `SELECT b.task_id, b.revision, b.document, b.created_by, b.created_at, r.document AS plan_revision
         FROM execution_blueprints b
         JOIN tasks t ON t.id = b.task_id
         JOIN projects p ON p.id = t.project_id AND p.organization_id = b.organization_id
         LEFT JOIN plan_revisions r ON r.blueprint_id = b.blueprint_id AND r.to_revision = b.revision
        WHERE b.blueprint_id = $1 AND p.id = $2 AND p.organization_id = $3
        ORDER BY b.revision`,
      [blueprintId, projectId, actor.organizationId]
    )).rows;
    if (!rows.length) throw new ExecutionPlanServiceError("BLUEPRINT_NOT_FOUND");
    return {
      blueprintId: blueprintId.toLowerCase(),
      taskId: rows[0].task_id as string,
      revisions: rows.map((row) => ({
        revision: row.revision as number,
        blueprint: row.document as ExecutionBlueprintDocument,
        planRevision: (row.plan_revision ?? null) as PlanRevisionDocument | null,
        createdBy: row.created_by as string,
        createdAt: new Date(row.created_at).toISOString()
      }))
    };
  }

  async revisePlan(
    actor: AuthenticatedUser,
    projectId: string,
    blueprintId: string,
    input: { revision: unknown; blueprint: unknown; approveDroppedRequirements?: string[] }
  ) {
    const taskId = (await this.getBlueprint(actor, projectId, blueprintId)).taskId;
    return this.transaction(async (client) => {
      await lock(client, `jev:blueprint:${blueprintId.toLowerCase()}`);
      const task = await this.task(client, actor, projectId, taskId);
      const previous = (await this.latestBlueprint(client, task))!;
      const revisionInput = asObject(input.revision);
      const from = revisionInput.from_revision;
      const toRevision = typeof from === "number" ? from + 1 : from;
      const result = validatePlanRevision(
        {
          ...revisionInput,
          revision_id: randomUUID(),
          blueprint_id: previous.blueprint_id,
          to_revision: toRevision,
          actor: actor.id
        },
        {
          currentRevision: previous.revision,
          previousBlueprint: previous,
          newBlueprint: {
            ...asObject(input.blueprint),
            blueprint_id: previous.blueprint_id, task_id: task.taskId, revision: toRevision
          }
        }
      );
      const dropped = result.droppedRequirements;
      if (dropped.length > 0) {
        const approved = new Set(input.approveDroppedRequirements ?? []);
        if (!dropped.every((value) => approved.has(value))) {
          throw new ExecutionPlanServiceError("DROP_APPROVAL_REQUIRED",
            "removing evidence or completion criteria needs explicit approval", dropped);
        }
        // The product has no dedicated approval permission: project:admin, as merges do.
        await authorizeProject(client, actor, task.projectId, "project:admin");
      }

      await this.insertBlueprint(client, task, result.blueprint, actor);
      const revision = result.revision;
      await client.query(
        `INSERT INTO plan_revisions (id, organization_id, blueprint_id, from_revision, to_revision, actor, reason, document)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [revision.revision_id, task.organizationId, revision.blueprint_id, revision.from_revision,
          revision.to_revision, revision.actor, revision.reason, JSON.stringify(revision)]
      );
      const hadWorkflow = await this.latestWorkflow(client, task);
      const workflow = hadWorkflow ? await this.compileIn(client, task, result.blueprint, actor) : null;

      const reasons: Record<string, string> = {
        CHECK_BUDGET: "no budget enforcement yet (PLT-017)",
        CHECK_LOCKS_AGAINST_RUNNING_WORK: "no resource locks yet (scheduler phase)",
        REVALIDATE_APPROVALS: "approvals are not bound to a blueprint revision yet",
        APPLY_BLOCK_STATE: "steps have no runtime state yet",
        ...(workflow ? {} : { REASSESS_RISK_AND_RECOMPILE_WORKFLOW: "the task has no workflow to recompile" })
      };
      const pending: PendingRevalidation[] = result.serviceRequirements
        .filter((requirement) => requirement in reasons)
        .map((requirement) => ({ requirement, reason: reasons[requirement]! }));
      await audit(client, task, actor, "execution_blueprint.revised", "execution_blueprint", revision.blueprint_id, {
        fromRevision: revision.from_revision,
        toRevision: revision.to_revision,
        revisionId: revision.revision_id,
        droppedRequirements: dropped,
        droppedApprovedBy: dropped.length ? actor.id : null,
        pending: pending.map((entry) => entry.requirement)
      });
      return { revision, blueprint: result.blueprint, droppedRequirements: dropped, workflow, pending };
    });
  }

  async compileWorkflow(actor: AuthenticatedUser, projectId: string, taskId: string): Promise<AdaptiveWorkflowDocument> {
    const task = await this.task(this.pool, actor, projectId, taskId);
    return this.transaction(async (client) => {
      const found = await this.latestBlueprint(client, task);
      if (!found) throw new ExecutionPlanServiceError("BLUEPRINT_REQUIRED", "capabilities come from the blueprint");
      await lock(client, `jev:blueprint:${found.blueprint_id}`);
      return this.compileIn(client, task, (await this.latestBlueprint(client, task))!, actor);
    });
  }

  async buildContextPack(
    actor: AuthenticatedUser, projectId: string, taskId: string, options: { maxIterations?: number } = {}
  ): Promise<ContextPackRecord> {
    const task = await this.task(this.pool, actor, projectId, taskId);
    const budget = contextBudgetFor(task.workType, this.budgets);
    const plan = validateRetrievalPlan({
      task_id: task.taskId,
      budget,
      max_iterations: options.maxIterations ?? 3,
      required_queries: this.sources.filter((source) => source.required).map((source) => source.query),
      optional_queries: this.sources.filter((source) => !source.required).map((source) => source.query),
      stop_when: ["every query answered", "token budget used up", "max_iterations reached"]
    });

    const items: Array<ContextItem & { classification: ContextClass }> = [
      { ...CONTEXT_PREAMBLE, classification: "REQUIRED" }
    ];
    const unusableItems: string[] = [];
    const names = new Set([CONTEXT_PREAMBLE.item]);
    let rejected = 0;
    let rejectedRequired = 0;
    const unusable: ContextSource[] = [];
    const rounds: object[] = [];
    let pending = [...this.sources];
    let used = estimateTokens(renderItem(CONTEXT_PREAMBLE));
    const scope = {
      organizationId: task.organizationId, projectId: task.projectId, taskId: task.taskId, orderId: task.orderId
    };
    // dispatch -> evaluate -> refine: each round asks only what is still unanswered.
    for (let iteration = 1; iteration <= plan.max_iterations && pending.length > 0 && used < budget; iteration++) {
      const dispatched = pending;
      const unanswered: ContextSource[] = [];
      for (const source of dispatched) {
        let found: ContextItem[] = [];
        try {
          found = await source.fetch(scope);
        } catch {
          // The error text is not recorded: it may carry secrets.
        }
        if (!found.length) unanswered.push(source);
        let usable = false;
        for (const [index, entry] of found.entries()) {
          if (index >= MAX_ITEMS_PER_QUERY || !isSafeContextItem(entry)) {
            // Over the limit or unsafe. The name is untrusted too: only counted (audit), never stored.
            rejected += 1;
            if (entry.classification === "REQUIRED" || entry.classification === "MISSING") rejectedRequired += 1;
          } else {
            usable = true;
            if (names.has(entry.item)) continue;
            names.add(entry.item);
            const { classification } = entry;
            if (classification === "MISSING") {
              unusableItems.push(entry.item);
              continue;
            }
            items.push({ ...entry, classification });
            if (classification !== "EXCLUDED") used += estimateTokens(renderItem(entry));
          }
        }
        // It answered, but nothing could be kept: not retried, and missing if required.
        if (found.length && !usable) unusable.push(source);
      }
      rounds.push({
        iteration,
        queries: dispatched.map((source) => source.query),
        unanswered: unanswered.map((source) => source.query)
      });
      pending = unanswered;
    }

    const missing = [
      ...[...pending, ...unusable].filter((source) => source.required).map((source) => source.query),
      ...unusableItems,
      ...Array.from({ length: rejectedRequired }, (_, i) => `rejected-required-item-${i + 1}`)
    ];
    const brief = task.orderId
      ? await this.intents.getLatestIntentBriefForOrder(task.organizationId, task.orderId)
      : null;
    if (brief && isImplementationBlocked(brief.document, this.ambiguityThreshold)) {
      missing.push("intent_clarification");
    }
    const evaluated = evaluateContext({
      taskId: task.taskId,
      candidates: items.map((entry) => ({
        item: entry.item,
        classification: entry.classification,
        provenance: entry.provenance,
        size: estimateTokens(renderItem(entry))
      })),
      missingRequired: missing,
      budget,
      sizeMethod: TOKEN_ESTIMATE_METHOD,
      freshness: new Date().toISOString()
    });
    const document = evaluated.pack;
    const rendered = renderContext(document, items);
    const measured = estimateTokens(rendered);
    const blockReason = evaluated.status === "BLOCKED" ? evaluated.blockedReasons.join("; ") : null;
    const included = new Set([...document.required, ...document.useful, ...document.optional]);

    return this.transaction(async (client) => {
      await lock(client, `jev:context:${task.taskId}`);
      const runId = randomUUID();
      const id = randomUUID();
      await client.query(
        `INSERT INTO context_retrieval_runs
           (id, organization_id, task_id, plan, iterations_used, budget_used, status, block_reason, rounds)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9::jsonb)`,
        [runId, task.organizationId, task.taskId, JSON.stringify(plan), rounds.length, measured, evaluated.status,
          blockReason,
          // The last entry keeps the exact content included, so the measured text can be rebuilt.
          JSON.stringify([...rounds, { items: items.filter((entry) => included.has(entry.item)) }])]
      );
      const version: number = (await client.query(
        `INSERT INTO context_packs (id, organization_id, task_id, retrieval_run_id, version, document,
           token_budget, measured_tokens, measurement_method, status, block_reason)
         VALUES ($1, $2, $3, $4, (SELECT COALESCE(MAX(version), 0) + 1 FROM context_packs WHERE task_id = $3),
           $5::jsonb, $6, $7, $8, $9, $10)
         RETURNING version`,
        [id, task.organizationId, task.taskId, runId, JSON.stringify(document), budget, measured,
          TOKEN_ESTIMATE_METHOD, evaluated.status, blockReason]
      )).rows[0].version;
      await audit(client, task, actor, "context_pack.built", "context_pack", id,
        { version, status: evaluated.status, budget, measuredTokens: measured, rejectedItems: rejected });
      return {
        id, taskId: task.taskId, version, status: evaluated.status, blockReason, tokenBudget: budget,
        measuredTokens: measured, measurementMethod: TOKEN_ESTIMATE_METHOD, document, rendered
      };
    });
  }

  async getContextPack(actor: AuthenticatedUser, projectId: string, contextPackId: string): Promise<ContextPackRecord> {
    const row = !UUID_PATTERN.test(contextPackId) ? undefined : (await this.pool.query(
      `SELECT c.*, r.rounds FROM context_packs c
         JOIN tasks t ON t.id = c.task_id
         JOIN projects p ON p.id = t.project_id AND p.organization_id = c.organization_id
         LEFT JOIN context_retrieval_runs r ON r.id = c.retrieval_run_id
        WHERE c.id = $1 AND p.id = $2 AND p.organization_id = $3`,
      [contextPackId, projectId, actor.organizationId]
    )).rows[0];
    if (!row) throw new ExecutionPlanServiceError("CONTEXT_PACK_NOT_FOUND");
    return {
      id: row.id,
      taskId: row.task_id,
      version: row.version,
      status: row.status,
      blockReason: row.block_reason,
      tokenBudget: row.token_budget,
      measuredTokens: row.measured_tokens,
      measurementMethod: row.measurement_method,
      document: row.document,
      rendered: renderContext(row.document, row.rounds?.at(-1)?.items ?? [])
    };
  }

  /**
   * The caller only names a role and a harness. Their ceiling and capabilities
   * come from server records; no prompt, context or blueprint text changes them.
   * A missing capability refuses the handoff (BLOCKED or UNSUPPORTED), and the
   * composition is recorded either way.
   */
  async createHandoff(
    actor: AuthenticatedUser,
    projectId: string,
    taskId: string,
    input: {
      stepId: string; contextPackId: string; agentRole: string; harness: string;
      authorizedResources: readonly string[];
    }
  ): Promise<ExecutionStepHandoffDocument> {
    const task = await this.task(this.pool, actor, projectId, taskId);
    try {
      const outcome = await this.transaction(async (client) => {
        // The order's intent lock always goes first (see lockOrderIntentVersions).
        if (task.orderId) await lockOrderIntentVersions(client, task.orderId);
        const found = await this.latestBlueprint(client, task);
        if (!found) throw new ExecutionPlanServiceError("BLUEPRINT_REQUIRED");
        await lock(client, `jev:blueprint:${found.blueprint_id}`);
        const blueprint = (await this.latestBlueprint(client, task))!;
        // Always after the blueprint lock; buildContextPack takes only this one.
        await lock(client, `jev:context:${task.taskId}`);
        const pack = !UUID_PATTERN.test(input.contextPackId) ? undefined : (await client.query(
          `SELECT id, status, document,
                  version = (SELECT MAX(version) FROM context_packs l WHERE l.task_id = c.task_id) AS latest
             FROM context_packs c WHERE id = $1 AND task_id = $2 AND organization_id = $3`,
          [input.contextPackId, task.taskId, task.organizationId]
        )).rows[0];
        if (!pack) throw new ExecutionPlanServiceError("CONTEXT_PACK_NOT_FOUND");
        if (pack.status !== "READY") throw new ExecutionPlanServiceError("CONTEXT_BLOCKED", "the context pack is BLOCKED");
        if (!pack.latest) throw new ExecutionPlanServiceError("STALE_CONTEXT", "the task has a newer context pack");
        await this.assertCurrentIntent(client, task, pack.document);
        const document = buildStepHandoff({
          blueprint,
          stepId: input.stepId,
          handoffId: randomUUID(),
          agentRole: input.agentRole,
          contextPackRef: pack.id,
          authorizedResources: input.authorizedResources
        });
        const composed = await this.composeFor(client, actor, task, blueprint, input);
        const record = async (handoffId: string | null) => {
          const id = randomUUID();
          await client.query(
            `INSERT INTO capability_compositions (id, organization_id, task_id, blueprint_id, blueprint_revision,
               step_id, agent_role, harness, harness_version, status, handoff_id, document, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13)`,
            [id, task.organizationId, task.taskId, blueprint.blueprint_id, blueprint.revision, input.stepId,
              input.agentRole, input.harness, composed.version, composed.status, handoffId,
              JSON.stringify(validateCapabilityComposition(composed.document)), actor.id]
          );
          return id;
        };
        if (composed.status !== "GRANTED") {
          // Without a registered contract there is no version to record: only the audit.
          const compositionId = composed.version === null ? null : await record(null);
          await audit(client, task, actor, "execution_step_handoff.refused",
            compositionId ? "capability_composition" : "task", compositionId ?? task.taskId, {
            blueprintId: blueprint.blueprint_id, revision: blueprint.revision, stepId: input.stepId,
            agentRole: input.agentRole, harness: input.harness, harnessVersion: composed.version,
            missing: composed.document.rationale
          }, composed.status);
          // Returned, not thrown: the refusal and its audit must commit.
          return { refused: composed };
        }
        await client.query(
          `INSERT INTO execution_step_handoffs (id, organization_id, task_id, blueprint_id, blueprint_revision,
             step_id, context_pack_id, document, authorized_resources)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)`,
          [document.handoff_id, task.organizationId, task.taskId, document.blueprint_id, document.blueprint_revision,
            document.step_id, pack.id, JSON.stringify(document), JSON.stringify(document.authorized_resources)]
        );
        const compositionId = await record(document.handoff_id);
        await audit(client, task, actor, "execution_step_handoff.created", "execution_step_handoff", document.handoff_id, {
          compositionId, agentRole: input.agentRole, harness: input.harness, harnessVersion: composed.version,
          blueprintId: document.blueprint_id, revision: document.blueprint_revision,
          stepId: document.step_id, contextPackId: pack.id
        });
        return { document };
      });
      if (outcome.document) return outcome.document;
      const { status, document: composition } = outcome.refused!;
      throw new ExecutionPlanServiceError(`CAPABILITY_${status}` as "CAPABILITY_BLOCKED" | "CAPABILITY_UNSUPPORTED",
        `missing required capabilities: ${composition.denied_capabilities.join(", ")}`, composition.rationale);
    } catch (error) {
      // Never retried here: the caller must look at the new revision first.
      if (pgCode(error) === "40001") throw new ExecutionPlanServiceError("STALE_BLUEPRINT", "a newer blueprint revision exists");
      throw error;
    }
  }

  /** The composition that authorized a handoff. Handoffs older than 0035 have none. */
  async getHandoffComposition(actor: AuthenticatedUser, projectId: string, handoffId: string) {
    const row = !UUID_PATTERN.test(handoffId) ? undefined : (await this.pool.query(
      `SELECT c.harness, c.harness_version, c.step_id, c.document
         FROM capability_compositions c
         JOIN tasks t ON t.id = c.task_id
         JOIN projects p ON p.id = t.project_id AND p.organization_id = c.organization_id
        WHERE c.handoff_id = $1 AND p.id = $2 AND p.organization_id = $3`,
      [handoffId, projectId, actor.organizationId]
    )).rows[0];
    if (!row) throw new ExecutionPlanServiceError("HANDOFF_NOT_FOUND");
    return {
      harness: row.harness as string,
      harnessVersion: row.harness_version as string,
      stepId: row.step_id as string,
      composition: row.document as CapabilityCompositionDocument
    };
  }

  /**
   * REQ-CTX-010: the measured ContextPack against the normalized usage the Model
   * Gateway recorded. Convention for the future executor: requestId = handoff_id.
   * The provider input covers the whole prompt, not only the ContextPack.
   */
  async compareHandoffUsage(actor: AuthenticatedUser, projectId: string, handoffId: string) {
    const row = !UUID_PATTERN.test(handoffId) ? undefined : (await this.pool.query(
      `SELECT h.id, h.task_id, c.measured_tokens, c.token_budget, c.measurement_method
         FROM execution_step_handoffs h
         JOIN context_packs c ON c.id = h.context_pack_id
         JOIN tasks t ON t.id = h.task_id
         JOIN projects p ON p.id = t.project_id AND p.organization_id = h.organization_id
        WHERE h.id = $1 AND p.id = $2 AND p.organization_id = $3`,
      [handoffId, projectId, actor.organizationId]
    )).rows[0];
    if (!row) throw new ExecutionPlanServiceError("HANDOFF_NOT_FOUND");
    const calls = (await this.pool.query(
      `SELECT (usage ->> 'totalInputTokens')::bigint AS input FROM model_provider_calls
        WHERE request_id = $1 AND task_id = $2 AND project_id = $3 AND outcome = 'SUCCESS' ORDER BY created_at`,
      [row.id, row.task_id, projectId]
    )).rows;
    return {
      measuredTokens: row.measured_tokens as number,
      tokenBudget: row.token_budget as number,
      measurementMethod: row.measurement_method as string,
      providerInputTokens: calls.map((call) => Number(call.input))
    };
  }

  /**
   * PLT-014: whether a handoff can be executed by the developer now. Fails closed; called before
   * anything is spent and again before anything is published.
   */
  async loadRunnableHandoff(handoffId: string, statuses: readonly string[] = ["RUNNING"]): Promise<RunnableHandoff> {
    const row = !UUID_PATTERN.test(handoffId) ? undefined : (await this.pool.query(
      `SELECT h.document, h.blueprint_revision, t.id AS task_id, t.project_id, t.order_id, t.status, t.title,
              t.risk, t.requested_risk, t.branch_name, t.max_actions, t.max_retries, t.repository_id, p.organization_id,
              p.status AS project_status, o.work_type, r.full_name, jev_is_self_repository(r.full_name) AS self_repository,
              c.document AS pack, c.rounds,
              k.agent_role, k.status AS composition_status, k.document AS composition, k.created_by
         FROM execution_step_handoffs h
         JOIN tasks t ON t.id = h.task_id
         JOIN projects p ON p.id = t.project_id AND p.organization_id = h.organization_id
         LEFT JOIN orders o ON o.id = t.order_id
         LEFT JOIN repositories r ON r.id = t.repository_id AND r.project_id = p.id
         LEFT JOIN capability_compositions k ON k.handoff_id = h.id
         JOIN LATERAL (SELECT cp.document, rr.rounds FROM context_packs cp
                  LEFT JOIN context_retrieval_runs rr ON rr.id = cp.retrieval_run_id
                 WHERE cp.id = h.context_pack_id AND cp.status = 'READY') c ON TRUE
        WHERE h.id = $1`, [handoffId]
    )).rows[0];
    if (!row) throw new ExecutionPlanServiceError("HANDOFF_NOT_FOUND");
    if (row.work_type === INTAKE_WORK_TYPE) throw new ExecutionPlanServiceError("SYSTEM_TASK");
    if (!statuses.includes(row.status) || row.project_status !== "ACTIVE") throw new ExecutionPlanServiceError("TASK_NOT_RUNNING");
    if (!row.full_name) throw new ExecutionPlanServiceError("NO_REPOSITORY");
    if (row.self_repository && !this.selfDevelopment) throw new ExecutionPlanServiceError("SELF_DEVELOPMENT_DISABLED");
    const task: TaskScope = {
      taskId: row.task_id, projectId: row.project_id, organizationId: row.organization_id,
      orderId: row.order_id, workType: row.work_type ?? "GENERAL", risk: row.risk
    };
    const latest = await this.latestBlueprint(this.pool, task);
    if (!latest || latest.blueprint_id !== row.document.blueprint_id || latest.revision !== row.blueprint_revision) {
      throw new ExecutionPlanServiceError("STALE_BLUEPRINT");
    }
    await this.assertCurrentIntent(this.pool, task, row.pack);
    // PLT-016: the one dependency check, run both when queueing and by the worker before it spends.
    const waiting = stepStates(latest, await succeededSteps(this.pool, task.taskId, latest))
      .find((step) => step.stepId === row.document.step_id)!.waitingOn;
    if (waiting.length) {
      throw new ExecutionPlanServiceError("DEPENDENCIES_PENDING", `waiting for ${waiting.join(", ")}`, waiting);
    }

    const role = (await this.pool.query(
      "SELECT permissions, forbidden_actions FROM agent_roles WHERE id = 'developer'"
    )).rows[0] as { permissions: string[]; forbidden_actions: string[] } | undefined;
    const needed = ["code_write", "command_execute"];
    if (row.agent_role !== "developer" || row.document.agent_role !== "developer" || !role ||
      !needed.every((entry) => role.permissions.includes(entry) && !role.forbidden_actions.includes(entry))) {
      throw new ExecutionPlanServiceError("ROLE_NOT_ALLOWED");
    }
    if (row.composition_status !== "GRANTED" ||
      !needed.every((entry) => (row.composition as CapabilityCompositionDocument).granted_capabilities.includes(entry))) {
      throw new ExecutionPlanServiceError("CAPABILITY_BLOCKED");
    }

    const brief = task.orderId
      ? await this.intents.getLatestIntentBriefForOrder(task.organizationId, task.orderId)
      : null;
    const risk = await this.effectiveRisk(task, latest, brief?.document.risk_signals ?? []);
    const gated = row.self_repository ? await this.requestedRisk(task, row.requested_risk, latest) : risk;
    if (gated !== "R0" && gated !== "R1") throw new ExecutionPlanServiceError("RISK_NOT_ALLOWED");

    // This text goes to the model provider and into the pull request; context sources and output are screened apart.
    const step = row.document as ExecutionStepHandoffDocument;
    if ([row.title as string, step.objective, ...step.inputs, ...step.expected_outputs, ...step.exit_criteria,
      ...(step.authorized_resources ?? [])].some((text) => SECRET_PATTERN.test(text))) {
      throw new ExecutionPlanServiceError("CREDENTIAL_IN_HANDOFF");
    }

    return {
      organizationId: task.organizationId, projectId: task.projectId, taskId: task.taskId, orderId: task.orderId,
      repositoryId: row.repository_id, repoFullName: row.full_name, branch: row.branch_name ?? `feat/jev-${task.taskId}`,
      title: row.title, risk, selfRepository: row.self_repository, maxActions: row.max_actions, maxRetries: row.max_retries,
      handoff: row.document, contextPack: renderContext(row.pack, row.rounds?.at(-1)?.items ?? []),
      createdBy: row.created_by
    };
  }

  private async effectiveRisk(task: TaskScope, blueprint: ExecutionBlueprintDocument, signals: readonly string[]): Promise<RiskLevel> {
    const workflow = await this.latestWorkflow(this.pool, task);
    return maxRisk([
      task.risk,
      ...signals.flatMap((signal) =>
        Object.hasOwn(RISK_SIGNAL_MINIMUMS, signal) ? [RISK_SIGNAL_MINIMUMS[signal]!] : []),
      ...(blueprint.revision > 1 ? [RISK_SIGNAL_MINIMUMS.plan_mutation!] : []),
      ...(workflow ? [workflow.document.risk] : [])
    ]);
  }

  /**
   * PLT-038: on JEV's own repositories R4 is the repository's policy, so the R0/R1 limit judges the request:
   * what was asked, the signals of every brief of the order and plan revisions. The compiled workflow is
   * left out (it is always R4 there), hence every brief: an earlier signal still counts.
   */
  private async requestedRisk(
    task: TaskScope, requested: RiskLevel | null, blueprint: ExecutionBlueprintDocument
  ): Promise<RiskLevel> {
    const briefs = (await this.pool.query(
      "SELECT document -> 'risk_signals' AS signals FROM intent_briefs WHERE order_id = $1 AND organization_id = $2",
      [task.orderId, task.organizationId]
    )).rows as Array<{ signals: string[] | null }>;
    return maxRisk([
      requested ?? "R4",
      ...briefs.flatMap((brief) => brief.signals ?? []).flatMap((signal) =>
        Object.hasOwn(RISK_SIGNAL_MINIMUMS, signal) ? [RISK_SIGNAL_MINIMUMS[signal]!] : []),
      ...(blueprint.revision > 1 ? [RISK_SIGNAL_MINIMUMS.plan_mutation!] : [])
    ]);
  }

  /** PLT-015: everything a verification judges against, from the records in force. */
  async loadVerifiableTask(projectId: string, taskId: string, statuses: readonly string[] = ["VERIFYING"]): Promise<VerifiableTask> {
    const row = !UUID_PATTERN.test(taskId) || !UUID_PATTERN.test(projectId) ? undefined : (await this.pool.query(
      `SELECT t.id, t.project_id, t.order_id, t.status, t.title, t.risk, t.requested_risk, t.branch_name, t.repository_id,
              p.organization_id, p.status AS project_status, o.work_type, r.full_name, r.default_branch,
              jev_is_self_repository(r.full_name) AS self_repository
         FROM tasks t JOIN projects p ON p.id = t.project_id
         LEFT JOIN orders o ON o.id = t.order_id
         LEFT JOIN repositories r ON r.id = t.repository_id AND r.project_id = p.id
        WHERE t.id = $1 AND p.id = $2`, [taskId, projectId]
    )).rows[0];
    if (!row) throw new ExecutionPlanServiceError("TASK_NOT_FOUND");
    if (row.work_type === INTAKE_WORK_TYPE) throw new ExecutionPlanServiceError("SYSTEM_TASK");
    if (!statuses.includes(row.status) || row.project_status !== "ACTIVE") throw new ExecutionPlanServiceError("TASK_NOT_VERIFYING");
    if (!row.full_name) throw new ExecutionPlanServiceError("NO_REPOSITORY");
    if (row.self_repository && !this.selfDevelopment) throw new ExecutionPlanServiceError("SELF_DEVELOPMENT_DISABLED");
    const task: TaskScope = {
      taskId: row.id, projectId: row.project_id, organizationId: row.organization_id,
      orderId: row.order_id, workType: row.work_type ?? "GENERAL", risk: row.risk
    };
    const blueprint = await this.latestBlueprint(this.pool, task);
    if (!blueprint) throw new ExecutionPlanServiceError("BLUEPRINT_REQUIRED");
    const brief = task.orderId
      ? await this.intents.getLatestIntentBriefForOrder(task.organizationId, task.orderId)
      : null;
    const contract = brief && !isImplementationBlocked(brief.document, this.ambiguityThreshold)
      ? await this.intents.getLatestAcceptanceContractForIntent(task.organizationId, brief.id)
      : null;
    if (!brief || !contract) throw new ExecutionPlanServiceError("INTENT_REQUIRED", "no clear intent with an acceptance contract");

    const risk = await this.effectiveRisk(task, blueprint, brief.document.risk_signals);
    const gated = row.self_repository ? await this.requestedRisk(task, row.requested_risk, blueprint) : risk;
    if (gated !== "R0" && gated !== "R1") throw new ExecutionPlanServiceError("RISK_NOT_ALLOWED");

    // The verifier reads and runs tests; a role that could write or publish is not independent.
    const role = (await this.pool.query(
      "SELECT permissions, forbidden_actions FROM agent_roles WHERE id = 'verifier'"
    )).rows[0] as { permissions: string[]; forbidden_actions: string[] } | undefined;
    if (!role || !["repo_read", "diff_read", "test_execute"].every((entry) =>
      role.permissions.includes(entry) && !role.forbidden_actions.includes(entry)) ||
      !role.forbidden_actions.includes("code_write") ||
      role.permissions.some((entry) => ["code_write", "branch_create", "pull_request_write", "production_merge"].includes(entry))) {
      throw new ExecutionPlanServiceError("ROLE_NOT_ALLOWED");
    }

    // Only the handoffs that were actually run, or served to apply an accepted image, authorize changes.
    const handoffs = (await this.pool.query(
      `SELECT h.document FROM execution_step_handoffs h
        WHERE h.task_id = $1 AND h.document ->> 'agent_role' = 'developer'
          AND (EXISTS (SELECT 1 FROM task_runs r WHERE r.handoff_id = h.id) OR ${APPLIED_HANDOFF})`, [taskId]
    )).rows as Array<{ document: ExecutionStepHandoffDocument }>;

    const document = contract.document as {
      acceptance_criteria: Array<{ criterion: string; verification: string }>; required_evidence: string[];
    };
    const criteria = [
      ...document.acceptance_criteria.map((entry, i) => ({ id: `AC${i + 1}`, criterion: entry.criterion, verification: entry.verification })),
      ...blueprint.completion_criteria.map((criterion, i) => ({ id: `CC${i + 1}`, criterion, verification: "" }))
    ];
    const requiredEvidence = [...new Set([
      ...document.required_evidence, ...blueprint.required_evidence, ...blueprint.steps.flatMap((step) => step.evidence_required)
    ])];
    if ([row.title as string, ...requiredEvidence, ...criteria.flatMap((entry) => [entry.criterion, entry.verification])]
      .some((text) => SECRET_PATTERN.test(text))) {
      throw new ExecutionPlanServiceError("CREDENTIAL_IN_HANDOFF", "the criteria hold a credential-shaped text");
    }
    return {
      organizationId: task.organizationId, projectId: task.projectId, taskId: task.taskId, orderId: task.orderId,
      repositoryId: row.repository_id, repoFullName: row.full_name, defaultBranch: row.default_branch,
      branch: row.branch_name ?? `feat/jev-${task.taskId}`, title: row.title, risk, criteria, requiredEvidence,
      authorizedResources: [...new Set(handoffs.flatMap((entry) => entry.document.authorized_resources ?? []))],
      /** Changes when the criteria in force change. */
      basis: `${contract.id}:${blueprint.blueprint_id}:${blueprint.revision}`
    };
  }

  private async composeFor(
    client: PoolClient, actor: AuthenticatedUser, task: TaskScope, blueprint: ExecutionBlueprintDocument,
    input: { stepId: string; agentRole: string; harness: string }
  ) {
    const role = (await client.query(
      "SELECT permissions, forbidden_actions FROM agent_roles WHERE id = $1", [input.agentRole]
    )).rows[0] as { permissions: string[]; forbidden_actions: string[] } | undefined;
    if (!role) throw new ExecutionPlanServiceError("INVALID_INPUT", "unknown agent role");
    const versions = (await client.query(
      "SELECT version, capabilities FROM harness_contracts WHERE harness = $1 ORDER BY revision DESC", [input.harness]
    )).rows as Array<{ version: string; capabilities: string[] }>;
    if (!versions.length) throw new ExecutionPlanServiceError("INVALID_INPUT", "unknown harness");
    const adapter = this.adapters.get(input.harness)?.contract;
    const contract = adapter ? versions.find((entry) => entry.version === adapter.version) : versions[0];
    const requested = requiredCapabilities(blueprint, input.stepId);
    if (!contract) {
      return {
        version: null,
        status: "UNSUPPORTED" as const,
        document: {
          denied_capabilities: requested,
          rationale: [`${input.harness}@${adapter!.version}:unregistered_version`]
        }
      };
    }

    const delegable = new Set<string>();
    for (const [permission, granted] of Object.entries(DELEGABLE_PERMISSIONS)) {
      try {
        await authorizeProject(client, actor, task.projectId, permission as keyof typeof DELEGABLE_PERMISSIONS);
        for (const entry of granted) delegable.add(entry);
      } catch (error) {
        if (!(error instanceof AuthError)) throw error;
      }
    }
    return {
      version: contract.version,
      ...composeCapabilities({
        taskId: task.taskId,
        role: input.agentRole,
        requested,
        harnessCapabilities: adapter
          ? contract.capabilities.filter((capability) => adapter.capabilities.includes(capability))
          : contract.capabilities,
        permissionCeiling: role.permissions.filter((permission) =>
          delegable.has(permission) && !role.forbidden_actions.includes(permission))
      })
    };
  }

  private async task(db: Db, actor: AuthenticatedUser, projectId: string, taskId: string): Promise<TaskScope> {
    const row = !UUID_PATTERN.test(taskId) || !UUID_PATTERN.test(projectId) ? undefined : (await db.query(
      `SELECT t.id, t.project_id, t.order_id, t.risk, p.organization_id, o.work_type
         FROM tasks t JOIN projects p ON p.id = t.project_id
         LEFT JOIN orders o ON o.id = t.order_id
        WHERE t.id = $1 AND p.id = $2 AND p.organization_id = $3`,
      [taskId, projectId, actor.organizationId]
    )).rows[0];
    if (!row) throw new ExecutionPlanServiceError("TASK_NOT_FOUND");
    if (row.work_type === INTAKE_WORK_TYPE) throw new ExecutionPlanServiceError("SYSTEM_TASK", "the intake task is never executed");
    return {
      taskId: row.id,
      projectId: row.project_id,
      organizationId: row.organization_id,
      orderId: row.order_id,
      workType: row.work_type ?? "GENERAL",
      risk: row.risk
    };
  }

  private async assertCurrentIntent(client: Db, task: TaskScope, pack: ContextPackDocument): Promise<void> {
    const brief = task.orderId
      ? await this.intents.getLatestIntentBriefForOrder(task.organizationId, task.orderId, client)
      : null;
    const contract = brief &&
      await this.intents.getLatestAcceptanceContractForIntent(task.organizationId, brief.id, client);
    const refusal = contextIntentRefusal(pack, brief, contract, this.ambiguityThreshold);
    if (refusal === "INTENT_NEEDS_CLARIFICATION") {
      throw new ExecutionPlanServiceError(refusal, "the IntentBrief needs clarification");
    }
    if (refusal) {
      throw new ExecutionPlanServiceError(refusal, "the intent or acceptance contract changed after the context pack");
    }
  }

  private async insertBlueprint(
    client: Db, task: TaskScope, document: ExecutionBlueprintDocument, actor: AuthenticatedUser
  ): Promise<void> {
    await client.query(
      `INSERT INTO execution_blueprints (organization_id, task_id, blueprint_id, revision, document, created_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [task.organizationId, task.taskId, document.blueprint_id, document.revision, JSON.stringify(document), actor.id]
    );
  }

  /**
   * The basis in force, read under the locks every writer of intents, contracts and blueprints takes:
   * it cannot change until this transaction ends. Call it before any row lock.
   */
  async lockVerificationBasis(client: Db, task: VerifiableTask): Promise<string | undefined> {
    const scope = { taskId: task.taskId, organizationId: task.organizationId } as TaskScope;
    if (!task.orderId) return undefined;
    await lockOrderIntentVersions(client, task.orderId);
    await lock(client, `jev:blueprint:${task.basis.split(":")[1]}`);
    const brief = await this.intents.getLatestIntentBriefForOrder(task.organizationId, task.orderId, client);
    const contract = brief && await this.intents.getLatestAcceptanceContractForIntent(task.organizationId, brief.id, client);
    const blueprint = await this.latestBlueprint(client, scope);
    return contract && blueprint ? `${contract.id}:${blueprint.blueprint_id}:${blueprint.revision}` : undefined;
  }

  private async latestBlueprint(db: Db, task: TaskScope): Promise<ExecutionBlueprintDocument | undefined> {
    return (await db.query(
      `SELECT document FROM execution_blueprints WHERE task_id = $1 AND organization_id = $2
        ORDER BY revision DESC LIMIT 1`,
      [task.taskId, task.organizationId]
    )).rows[0]?.document;
  }

  private async latestWorkflow(db: Db, task: TaskScope) {
    return (await db.query(
      `SELECT version, document FROM adaptive_workflows WHERE task_id = $1 AND organization_id = $2
        ORDER BY version DESC LIMIT 1`,
      [task.taskId, task.organizationId]
    )).rows[0] as { version: number; document: AdaptiveWorkflowDocument } | undefined;
  }

  /** Caller holds the blueprint lock. Fails closed without a clear IntentBrief. */
  private async compileIn(
    client: PoolClient, task: TaskScope, blueprint: ExecutionBlueprintDocument, actor: AuthenticatedUser
  ): Promise<AdaptiveWorkflowDocument> {
    const brief = task.orderId
      ? await this.intents.getLatestIntentBriefForOrder(task.organizationId, task.orderId, client)
      : null;
    if (!brief) throw new ExecutionPlanServiceError("INTENT_REQUIRED", "the order has no IntentBrief");
    if (isImplementationBlocked(brief.document, this.ambiguityThreshold)) {
      throw new ExecutionPlanServiceError("INTENT_NEEDS_CLARIFICATION", "the IntentBrief needs clarification");
    }
    const contract = await this.intents.getLatestAcceptanceContractForIntent(task.organizationId, brief.id, client);
    const previous = await this.latestWorkflow(client, task);
    const capabilities = [...blueprint.required_capabilities, ...blueprint.steps.flatMap((step) => step.capabilities)];
    const workflow = compileWorkflow({
      workflowId: randomUUID(),
      taskId: task.taskId,
      intentDepth: brief.document.documentation_depth,
      changeRadius: brief.document.change_radius,
      risk: maxRisk([
        task.risk,
        ...brief.document.risk_signals.flatMap((signal) =>
          Object.hasOwn(RISK_SIGNAL_MINIMUMS, signal) ? [RISK_SIGNAL_MINIMUMS[signal]!] : []),
        ...(blueprint.revision > 1 ? [RISK_SIGNAL_MINIMUMS.plan_mutation!] : []),
        ...(previous ? [previous.document.risk] : [])
      ]),
      capabilities,
      requiredEvidence: [
        ...blueprint.required_evidence,
        ...blueprint.steps.flatMap((step) => step.evidence_required),
        ...brief.document.evidence_needed,
        ...((contract?.document.required_evidence as string[] | undefined) ?? [])
      ],
      // The product has no gate policy source; a gate once compiled is never dropped.
      mandatoryGates: previous?.document.gates ?? [],
      // No source says whether behaviour changes: assume it does (only adds evidence).
      behaviorChange: true,
      browserDependent: capabilities.some((capability) => /browser|frontend|\bui\b/i.test(capability))
    });
    const version = (previous?.version ?? 0) + 1;
    await client.query(
      `INSERT INTO adaptive_workflows (id, organization_id, task_id, version, document, intent_id,
         risk, change_radius, intent_depth, budget_class)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)`,
      [workflow.workflow_id, task.organizationId, task.taskId, version, JSON.stringify(workflow), brief.id,
        workflow.risk, workflow.change_radius, workflow.intent_depth, workflow.budget_class]
    );
    await audit(client, task, actor, "adaptive_workflow.compiled", "adaptive_workflow", workflow.workflow_id,
      { version, risk: workflow.risk, blueprintRevision: blueprint.revision });
    return workflow;
  }

  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      // NUL characters: JSONB and TEXT refuse them.
      if (pgCode(error) === "22P05" || pgCode(error) === "22021") {
        throw new ExecutionPlanServiceError("INVALID_INPUT", "unsupported characters");
      }
      throw error;
    } finally {
      client.release();
    }
  }
}

function renderContext(pack: ContextPackDocument, items: ContextItem[]): string {
  const byName = new Map(items.map((entry) => [entry.item, entry]));
  const order = [...pack.required, ...pack.useful, ...pack.optional]
    .sort((a, b) => Number(b === CONTEXT_PREAMBLE.item) - Number(a === CONTEXT_PREAMBLE.item));
  return order.flatMap((name) => {
    const entry = byName.get(name);
    return entry ? [renderItem(entry)] : [];
  }).join("");
}

async function lock(client: Db, key: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [key]);
}

async function audit(
  client: Db,
  task: TaskScope,
  actor: AuthenticatedUser,
  action: string,
  targetType: string,
  targetId: string,
  evidence: Record<string, unknown>,
  result = "SUCCESS"
): Promise<void> {
  await client.query(
    `INSERT INTO audit_events (organization_id, project_id, task_id, actor_type, actor_id, action,
       target_type, target_id, result, evidence)
     VALUES ($1, $2, $3, 'USER', $4, $5, $6, $7, $9, $8::jsonb)`,
    [task.organizationId, task.projectId, task.taskId, actor.id, action, targetType, targetId, JSON.stringify(evidence), result]
  );
}
