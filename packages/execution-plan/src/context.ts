import {
  ExecutionPlanError,
  type ContextPackDocument,
  type ContextRetrievalPlanDocument,
  type ExecutionPlanErrorCode
} from "./types.js";
import { validateContextPackDocument, validateRetrievalPlanDocument } from "./validation.js";

function fail(code: ExecutionPlanErrorCode, ...details: string[]): never {
  throw new ExecutionPlanError(code, `${code}: ${details.join(" ")}`, details);
}

/** Declared estimate (REQ-CTX-010): store the method next to every measure. */
export const TOKEN_ESTIMATE_METHOD = "utf8-bytes-div-2.v1";

// 2 bytes per token overestimates usual prose and code (~3-4); it is not a strict upper bound.
export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 2);
}

/**
 * Project decision, adjustable (REQ-CTX-009): conservative token budgets for the
 * work types the product creates today: GENERAL (default), SYSTEM_INTAKE and the visual
 * orders of PLT-025, whose images are not part of this text budget.
 */
export const DEFAULT_CONTEXT_BUDGETS: Readonly<Record<string, number>> = Object.freeze({
  GENERAL: 12000,
  SYSTEM_INTAKE: 4000,
  IMAGE_REPLACEMENT: 12000,
  IMAGE_GENERATION: 12000,
  IMAGE_EDIT: 12000,
  UI_REFERENCE_REDESIGN: 12000
});

export function contextBudgetFor(
  workType: string,
  budgets: Readonly<Record<string, number>> = DEFAULT_CONTEXT_BUDGETS
): number {
  const budget = Object.hasOwn(budgets, workType) ? budgets[workType]! : undefined;
  if (budget === undefined) fail("UNDECLARED_WORK_TYPE", workType);
  if (!Number.isSafeInteger(budget) || budget < 1) fail("CONTEXT_INPUT_INVALID", "budget", String(budget));
  return budget;
}

export function validateRetrievalPlan(document: unknown): ContextRetrievalPlanDocument {
  const plan = validateRetrievalPlanDocument(document);
  for (const queries of [plan.required_queries, plan.optional_queries]) {
    if (new Set(queries).size !== queries.length) fail("DUPLICATE_CONTEXT_QUERY", ...queries);
  }
  return plan;
}

export function validateContextReady(state: {
  missingRequired: readonly string[];
  budgetUsed: number;
  budget: number;
  iterations: number;
  maxIterations: number;
}): void {
  const { missingRequired, budgetUsed, budget, iterations, maxIterations } = state;
  if (!(budget >= 1) || !(budgetUsed >= 0)) fail("CONTEXT_INPUT_INVALID", "budget");
  if (budgetUsed > budget) fail("CONTEXT_BUDGET_EXCEEDED", String(budgetUsed), String(budget));
  if (!(iterations >= 0 && iterations <= maxIterations)) fail("CONTEXT_ITERATION_LIMIT_EXCEEDED", String(iterations));
  if (missingRequired.length > 0) fail("CONTEXT_REQUIRED_MISSING", ...[...new Set(missingRequired)].sort());
}

/** Schema plus REQ-CTX-002/003: one class per item, provenance for everything included. */
export function validateContextPack(document: unknown): ContextPackDocument {
  const pack = validateContextPackDocument(document);
  const items = [...pack.required, ...pack.useful, ...pack.optional, ...pack.excluded];
  if (new Set(items).size !== items.length) fail("DUPLICATE_CONTEXT_ITEM", "an item appears twice");
  const sourced = new Set(pack.provenance.filter((entry) => entry.source.trim()).map((entry) => entry.item));
  for (const item of [...pack.required, ...pack.useful, ...pack.optional]) {
    if (!sourced.has(item)) fail("CONTEXT_PROVENANCE_REQUIRED", item);
  }
  return pack;
}

export type ContextClass = "REQUIRED" | "USEFUL" | "OPTIONAL" | "EXCLUDED";

export interface ContextCandidate {
  item: string;
  classification: ContextClass;
  /** Origin of the item; mandatory for anything that ends up included. */
  provenance?: string;
  /** Measured with `sizeMethod`. */
  size: number;
}

export interface ContextEvaluationInput {
  taskId: string;
  candidates: readonly ContextCandidate[];
  /** REQUIRED items that retrieval could not obtain. */
  missingRequired?: readonly string[];
  budget: number;
  sizeMethod: string;
  freshness: string;
}

export interface ContextEvaluation {
  status: "READY" | "BLOCKED";
  blockedReasons: string[];
  pack: ContextPackDocument;
  /** The pack schema has no room for the measure; persist it with the pack. */
  measure: { used: number; budget: number; method: string };
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function evaluateContext(input: ContextEvaluationInput): ContextEvaluation {
  const { budget, candidates } = input;
  if (!Number.isSafeInteger(budget) || budget < 1) fail("CONTEXT_INPUT_INVALID", "budget", String(budget));
  if (!input.sizeMethod) fail("CONTEXT_INPUT_INVALID", "sizeMethod");
  const unavailable = [...new Set(input.missingRequired ?? [])].sort(byCodeUnit);
  const seen = new Set(unavailable);
  for (const { item, classification, size } of candidates) {
    if (seen.has(item)) fail("DUPLICATE_CONTEXT_ITEM", item);
    seen.add(item);
    if (!["REQUIRED", "USEFUL", "OPTIONAL", "EXCLUDED"].includes(classification)) {
      fail("CONTEXT_INPUT_INVALID", "classification", item);
    }
    if (!Number.isSafeInteger(size) || size < 0) fail("CONTEXT_INPUT_INVALID", "size", item);
  }
  const ofClass = (wanted: ContextClass) => candidates
    .filter((candidate) => candidate.classification === wanted)
    .sort((a, b) => byCodeUnit(a.item, b.item));

  let used = 0;
  let requiredDoesNotFit = false;
  const provenance: ContextPackDocument["provenance"] = [];
  const truncations: string[] = [];
  const tooBig: string[] = [];
  const take = (wanted: "REQUIRED" | "USEFUL" | "OPTIONAL"): string[] => {
    const included: string[] = [];
    for (const { item, size, provenance: source } of ofClass(wanted)) {
      // Once REQUIRED overflows the pack is blocked: nothing of lower priority takes its room.
      if (used + size > budget || (wanted !== "REQUIRED" && requiredDoesNotFit)) {
        truncations.push(`${wanted} ${item}: size ${size}, remaining ${budget - used} of ${budget}`);
        if (wanted === "REQUIRED") tooBig.push(item);
        continue;
      }
      if (!source?.trim()) fail("CONTEXT_PROVENANCE_REQUIRED", item);
      used += size;
      included.push(item);
      provenance.push({ item, source });
    }
    if (wanted === "REQUIRED") requiredDoesNotFit = tooBig.length > 0;
    return included;
  };
  const required = take("REQUIRED");
  const useful = take("USEFUL");
  const optional = take("OPTIONAL");

  const blockedReasons = [
    ...unavailable.map((item) => `REQUIRED_MISSING: ${item}`),
    ...tooBig.map((item) => `REQUIRED_OVER_BUDGET: ${item}`)
  ];
  const pack = validateContextPack({
    task_id: input.taskId,
    required,
    useful,
    optional,
    excluded: ofClass("EXCLUDED").map((candidate) => candidate.item),
    provenance,
    token_or_size_budget: budget,
    missing_required: [...unavailable, ...tooBig].sort(byCodeUnit),
    truncation_decisions: truncations,
    freshness: input.freshness
  });
  return {
    status: blockedReasons.length > 0 ? "BLOCKED" : "READY",
    blockedReasons,
    pack,
    measure: { used, budget, method: input.sizeMethod }
  };
}
