import { isDeepStrictEqual } from "node:util";
import { normalizeResource, resourceContains, resourcesOverlap } from "./resources.js";
import {
  ExecutionPlanError,
  type BlueprintStep,
  type ExecutionBlueprintDocument,
  type ExecutionPlanErrorCode,
  type ExecutionStepHandoffDocument,
  type PlanOperation,
  type PlanRevisionDocument
} from "./types.js";
import {
  validateBlueprintDocument,
  validatePlanRevisionDocument,
  validateStepHandoff
} from "./validation.js";

function fail(code: ExecutionPlanErrorCode, ...details: string[]): never {
  throw new ExecutionPlanError(code, `${code}: ${details.join(" ")}`, details);
}

/** Schema plus the graph rules of validate_blueprint (REQ-BLP-004/005). */
export function validateBlueprint(document: unknown): ExecutionBlueprintDocument {
  const blueprint = validateBlueprintDocument(document);
  const byId = new Map<string, BlueprintStep>();
  for (const step of blueprint.steps) {
    if (byId.has(step.step_id)) fail("DUPLICATE_STEP_ID", step.step_id);
    byId.set(step.step_id, step);
  }
  const resources = new Map<string, string[]>();
  for (const step of blueprint.steps) {
    resources.set(step.step_id, step.affected_resources.map(normalizeResource));
    for (const dependency of step.dependencies) {
      if (dependency === step.step_id) fail("SELF_DEPENDENCY", step.step_id);
      if (!byId.has(dependency)) fail("UNKNOWN_DEPENDENCY", step.step_id, dependency);
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (stepId: string, path: string[]): void => {
    if (visited.has(stepId)) return;
    if (visiting.has(stepId)) fail("DEPENDENCY_CYCLE", [...path, stepId].join("->"));
    visiting.add(stepId);
    for (const dependency of byId.get(stepId)!.dependencies) visit(dependency, [...path, stepId]);
    visiting.delete(stepId);
    visited.add(stepId);
  };
  for (const stepId of [...byId.keys()].sort()) visit(stepId, []);

  const grouped = new Set<string>();
  for (const group of blueprint.parallel_groups) {
    for (const stepId of group) {
      if (!byId.has(stepId)) fail("PARALLEL_UNKNOWN_STEP", stepId);
      if (grouped.has(stepId)) fail("PARALLEL_STEP_REPEATED", stepId);
      grouped.add(stepId);
    }
    for (const stepId of group) {
      if (byId.get(stepId)!.dependencies.some((dependency) => group.includes(dependency))) {
        fail("PARALLEL_DEPENDENCY_CONFLICT", stepId);
      }
    }
    group.forEach((first, index) => {
      for (const second of group.slice(index + 1)) {
        for (const a of resources.get(first)!) {
          const b = resources.get(second)!.find((other) => resourcesOverlap(a, other));
          if (b !== undefined) fail("PARALLEL_RESOURCE_CONFLICT", first, second, a, b);
        }
      }
    });
  }
  return blueprint;
}

/** What REQ-PLN-004 demands and a pure function cannot verify. */
export type RevisionServiceRequirement =
  | "PERSIST_APPEND_ONLY"
  | "REASSESS_RISK_AND_RECOMPILE_WORKFLOW"
  | "CHECK_BUDGET"
  | "CHECK_LOCKS_AGAINST_RUNNING_WORK"
  | "REVALIDATE_APPROVALS"
  | "APPLY_BLOCK_STATE"
  | "APPROVE_DROPPED_REQUIREMENTS";

export interface PlanRevisionResult {
  revision: PlanRevisionDocument;
  blueprint: ExecutionBlueprintDocument;
  /** Evidence or criteria the new blueprint no longer has, all declared. */
  droppedRequirements: string[];
  serviceRequirements: RevisionServiceRequirement[];
}

/**
 * Project convention, the schema has no field for it: a removed evidence or
 * criterion is declared with a line "drop:<exact text>" in the details of any
 * operation.
 */
const DROP_PREFIX = "drop:";

// Compared by their own rules; every other field, including future ones, is compared generically.
const STEP_FIELDS_WITH_OWN_RULE = new Set(["dependencies", "evidence_required", "exit_criteria"]);
const BLUEPRINT_FIELDS_WITH_OWN_RULE = new Set(["blueprint_id", "task_id", "revision", "steps", "parallel_groups"]);

/** What only REORDER (or a SPLIT keeping the id) may change on a kept step. */
function placement(blueprint: ExecutionBlueprintDocument, step: BlueprintStep): string[][] {
  const group = blueprint.parallel_groups.find((members) => members.includes(step.step_id)) ?? [];
  return [[...step.dependencies].sort(), [...group].sort()];
}

export function validatePlanRevision(
  document: unknown,
  context: { currentRevision: number; previousBlueprint: unknown; newBlueprint: unknown }
): PlanRevisionResult {
  const revision = validatePlanRevisionDocument(document);
  if (revision.from_revision !== context.currentRevision) fail("STALE_PLAN_REVISION", String(revision.from_revision));
  if (revision.to_revision !== revision.from_revision + 1) {
    fail("NON_SEQUENTIAL_PLAN_REVISION", String(revision.to_revision));
  }
  const previous = validateBlueprint(context.previousBlueprint);
  const next = validateBlueprint(context.newBlueprint);
  if (
    previous.revision !== revision.from_revision ||
    next.revision !== revision.to_revision ||
    previous.blueprint_id !== revision.blueprint_id ||
    next.blueprint_id !== revision.blueprint_id ||
    previous.task_id !== next.task_id
  ) {
    fail("PLAN_REVISION_MISMATCH", "blueprint id, task id or revision");
  }

  const before = new Map(previous.steps.map((step) => [step.step_id, step]));
  const after = new Map(next.steps.map((step) => [step.step_id, step]));
  const declaredAdded = new Set<string>();
  const declaredRemoved = new Set<string>();
  for (const operation of revision.operations) {
    checkOperation(operation, previous, next);
    const { operation: kind, step_id: stepId } = operation;
    if (kind === "INSERT") declaredAdded.add(stepId);
    if (kind === "REMOVE" || kind === "REPLACE" || kind === "SPLIT") declaredRemoved.add(stepId);
    for (const id of operation.replacement_step_ids ?? []) declaredAdded.add(id);
  }
  for (const id of after.keys()) {
    if (!before.has(id) && !declaredAdded.has(id)) fail("UNDECLARED_STEP_CHANGE", "added", id);
  }
  for (const id of before.keys()) {
    if (!after.has(id) && !declaredRemoved.has(id)) fail("UNDECLARED_STEP_CHANGE", "removed", id);
  }

  const reordered = new Set(
    revision.operations.filter((operation) => operation.operation === "REORDER").map((operation) => operation.step_id)
  );
  const dropped = new Set<string>();
  const requireKept = (old: string[], kept: Iterable<string>): void => {
    const present = new Set(kept);
    for (const value of old) if (!present.has(value)) dropped.add(value);
  };
  // Top level: no operation describes these, so whatever is removed or replaced must be declared.
  for (const [field, old] of Object.entries(previous)) {
    if (BLUEPRINT_FIELDS_WITH_OWN_RULE.has(field)) continue;
    const current: unknown = next[field as keyof ExecutionBlueprintDocument];
    if (Array.isArray(old)) requireKept(old, Array.isArray(current) ? current : []);
    else if (!isDeepStrictEqual(old, current)) dropped.add(String(old));
  }
  // Step evidence may move to another step; it may not vanish.
  requireKept(
    previous.steps.flatMap((step) => step.evidence_required),
    [...next.required_evidence, ...next.steps.flatMap((step) => step.evidence_required)]
  );
  for (const [id, step] of before) {
    const kept = after.get(id);
    // A removed step, or a split one that keeps its id, is declared by the operation itself.
    if (!kept || declaredRemoved.has(id)) continue;
    for (const field of new Set([...Object.keys(step), ...Object.keys(kept)])) {
      const key = field as keyof BlueprintStep;
      if (!STEP_FIELDS_WITH_OWN_RULE.has(field) && !isDeepStrictEqual(step[key], kept[key])) {
        fail("UNDECLARED_STEP_CHANGE", "changed", id, field);
      }
    }
    if (!reordered.has(id) && !isDeepStrictEqual(placement(previous, step), placement(next, kept))) {
      fail("UNDECLARED_STEP_CHANGE", "moved", id);
    }
    requireKept(step.exit_criteria, kept.exit_criteria);
  }
  const declaredDrops = new Set(
    revision.operations
      .flatMap((operation) => (operation.details ?? "").split("\n"))
      .map((line) => line.trim())
      .filter((line) => line.startsWith(DROP_PREFIX))
      .map((line) => line.slice(DROP_PREFIX.length).trim())
  );
  const undeclared = [...dropped].filter((value) => !declaredDrops.has(value)).sort();
  if (undeclared.length > 0) fail("UNDECLARED_REQUIREMENT_DROP", ...undeclared);

  const serviceRequirements: RevisionServiceRequirement[] = [
    "PERSIST_APPEND_ONLY",
    "REASSESS_RISK_AND_RECOMPILE_WORKFLOW",
    "CHECK_BUDGET",
    "CHECK_LOCKS_AGAINST_RUNNING_WORK",
    "REVALIDATE_APPROVALS"
  ];
  if (revision.operations.some((operation) => operation.operation === "BLOCK")) {
    serviceRequirements.push("APPLY_BLOCK_STATE");
  }
  if (dropped.size > 0) serviceRequirements.push("APPROVE_DROPPED_REQUIREMENTS");
  return { revision, blueprint: next, droppedRequirements: [...dropped].sort(), serviceRequirements };
}

function checkOperation(
  { operation, step_id: stepId, replacement_step_ids: replacements = [] }: PlanOperation,
  previous: ExecutionBlueprintDocument,
  next: ExecutionBlueprintDocument
): void {
  const oldIndex = previous.steps.findIndex((step) => step.step_id === stepId);
  const newIndex = next.steps.findIndex((step) => step.step_id === stepId);
  const existed = oldIndex >= 0;
  const exists = newIndex >= 0;
  const replaces = operation === "REPLACE" || operation === "SPLIT";
  const mismatch = (): never => fail("PLAN_OPERATION_MISMATCH", operation, stepId);
  if (!replaces && replacements.length > 0) mismatch();
  switch (operation) {
    case "INSERT":
      if (existed || !exists) mismatch();
      break;
    case "REMOVE":
      if (!existed || exists) mismatch();
      break;
    case "BLOCK":
      if (!existed || !exists) mismatch();
      break;
    case "REORDER": {
      if (!existed || !exists) mismatch();
      const shape = (blueprint: ExecutionBlueprintDocument, index: number) => JSON.stringify([
        index,
        [...blueprint.steps[index]!.dependencies].sort(),
        [...(blueprint.parallel_groups.find((group) => group.includes(stepId)) ?? [])].sort()
      ]);
      if (shape(previous, oldIndex) === shape(next, newIndex)) mismatch();
      break;
    }
    case "REPLACE":
    case "SPLIT": {
      // A split may keep the original id as one of its parts; a replacement may not.
      const keepsOriginal = replacements.includes(stepId);
      if (
        !existed ||
        replacements.length < (operation === "SPLIT" ? 2 : 1) ||
        (operation === "REPLACE" && keepsOriginal) ||
        (exists && !keepsOriginal) ||
        !replacements.every((id) => next.steps.some((step) => step.step_id === id))
      ) {
        mismatch();
      }
    }
  }
}

export interface StepHandoffInput {
  blueprint: unknown;
  stepId: string;
  handoffId: string;
  agentRole: string;
  contextPackRef: string;
  authorizedResources: readonly string[];
}

/** REQ-BLP-006/007: authorized_resources must cover the step's resources and never exceed them. */
export function buildStepHandoff(input: StepHandoffInput): ExecutionStepHandoffDocument {
  const blueprint = validateBlueprint(input.blueprint);
  const step = blueprint.steps.find((candidate) => candidate.step_id === input.stepId);
  if (!step) fail("STEP_NOT_FOUND", input.stepId);
  const affected = step.affected_resources.map(normalizeResource);
  const authorized = [...new Set(input.authorizedResources.map(normalizeResource))].sort();
  const missing = affected.filter((resource) => !authorized.some((outer) => resourceContains(outer, resource)));
  if (missing.length > 0) fail("MISSING_AUTHORIZED_RESOURCE", ...missing.sort());
  const excess = authorized.filter((resource) => !affected.some((outer) => resourceContains(outer, resource)));
  if (excess.length > 0) fail("RESOURCE_SCOPE_EXCEEDED", ...excess);
  return validateStepHandoff({
    handoff_id: input.handoffId,
    task_id: blueprint.task_id,
    blueprint_id: blueprint.blueprint_id,
    blueprint_revision: blueprint.revision,
    step_id: step.step_id,
    agent_role: input.agentRole,
    context_pack_ref: input.contextPackRef,
    objective: step.objective,
    inputs: [...step.inputs],
    expected_outputs: [...step.outputs],
    evidence_required: [...step.evidence_required],
    exit_criteria: [...step.exit_criteria],
    authorized_resources: authorized
  });
}
