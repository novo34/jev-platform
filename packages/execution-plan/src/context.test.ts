import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTEXT_BUDGETS,
  TOKEN_ESTIMATE_METHOD,
  contextBudgetFor,
  estimateTokens,
  evaluateContext,
  validateContextPack,
  validateContextReady,
  validateRetrievalPlan,
  type ContextCandidate,
  type ContextClass,
  type ContextEvaluationInput
} from "./index.js";

const candidate = (item: string, classification: ContextClass, size: number): ContextCandidate =>
  ({ item, classification, size, provenance: `repo:${item}` });
const evaluate = (candidates: ContextCandidate[], extra: Partial<ContextEvaluationInput> = {}) =>
  evaluateContext({
    taskId: "TASK-1", candidates, budget: 100, sizeMethod: TOKEN_ESTIMATE_METHOD, freshness: "current", ...extra
  });

describe("evaluateContext", () => {
  it("fills REQUIRED, USEFUL, OPTIONAL in a deterministic order and records truncations", () => {
    const candidates = [
      candidate("o-small", "OPTIONAL", 10), candidate("u-big", "USEFUL", 60),
      candidate("r-b", "REQUIRED", 30), candidate("r-a", "REQUIRED", 30),
      candidate("u-fits", "USEFUL", 30), candidate("x", "EXCLUDED", 999)
    ];
    const result = evaluate(candidates);
    expect(result.status).toBe("READY");
    expect(result.pack).toMatchObject({
      required: ["r-a", "r-b"], useful: ["u-fits"], optional: ["o-small"], excluded: ["x"], missing_required: []
    });
    expect(result.pack.truncation_decisions).toEqual(["USEFUL u-big: size 60, remaining 40 of 100"]);
    expect(result.pack.provenance.map((entry) => entry.item)).toEqual(["r-a", "r-b", "u-fits", "o-small"]);
    expect(result.measure).toEqual({ used: 100, budget: 100, method: TOKEN_ESTIMATE_METHOD });
    expect(validateContextPack(result.pack)).toEqual(result.pack);
    expect(evaluate([...candidates].reverse())).toEqual(result);
  });

  it("blocks when REQUIRED does not fit, without giving its room to lower classes", () => {
    const result = evaluate([candidate("a", "REQUIRED", 80), candidate("b", "REQUIRED", 80), candidate("c", "USEFUL", 5)]);
    expect(result.status).toBe("BLOCKED");
    expect(result.blockedReasons).toEqual(["REQUIRED_OVER_BUDGET: b"]);
    expect(result.pack).toMatchObject({ required: ["a"], useful: [], missing_required: ["b"] });
    expect(result.pack.truncation_decisions).toHaveLength(2);
  });

  it("blocks when a REQUIRED item could not be retrieved", () => {
    const result = evaluate([], { missingRequired: ["AcceptanceContract"] });
    expect(result.status).toBe("BLOCKED");
    expect(result.blockedReasons).toEqual(["REQUIRED_MISSING: AcceptanceContract"]);
    expect(result.pack.missing_required).toEqual(["AcceptanceContract"]);
  });

  it("rejects duplicates, missing provenance and bad numbers", () => {
    expect(() => evaluate([candidate("a", "REQUIRED", 1), candidate("a", "EXCLUDED", 1)])).toThrow(/DUPLICATE_CONTEXT_ITEM/);
    expect(() => evaluate([candidate("a", "REQUIRED", 1)], { missingRequired: ["a"] })).toThrow(/DUPLICATE_CONTEXT_ITEM/);
    expect(() => evaluate([{ item: "a", classification: "USEFUL", size: 1 }])).toThrow(/PROVENANCE/);
    expect(() => evaluate([candidate("a", "USEFUL", -1)])).toThrow(/CONTEXT_INPUT_INVALID/);
    expect(() => evaluate([candidate("a", "USEFUL", Number.NaN)])).toThrow(/CONTEXT_INPUT_INVALID/);
    expect(() => evaluate([], { budget: 0 })).toThrow(/CONTEXT_INPUT_INVALID/);
  });
});

describe("retrieval plan and readiness", () => {
  const plan = {
    task_id: "TASK-1", budget: 12000, max_iterations: 4, required_queries: ["contract", "implementation"],
    optional_queries: ["history"], stop_when: ["required context satisfied"]
  };
  const state = { missingRequired: [], budgetUsed: 100, budget: 1000, iterations: 1, maxIterations: 4 };

  it("accepts a bounded plan", () => {
    expect(validateRetrievalPlan(plan)).toEqual(plan);
    expect(() => validateContextReady(state)).not.toThrow();
  });

  it("rejects unbounded iterations and duplicate queries", () => {
    for (const max_iterations of [0, 9, 99]) {
      expect(() => validateRetrievalPlan({ ...plan, max_iterations })).toThrow(/ContextRetrievalPlan/);
    }
    expect(() => validateRetrievalPlan({ ...plan, required_queries: ["a", "a"] })).toThrow(/DUPLICATE_CONTEXT_QUERY/);
  });

  it("blocks missing context, budget overrun and too many iterations", () => {
    expect(() => validateContextReady({ ...state, missingRequired: ["AcceptanceContract"] })).toThrow(/REQUIRED_MISSING/);
    expect(() => validateContextReady({ ...state, budgetUsed: 1001 })).toThrow(/BUDGET_EXCEEDED/);
    expect(() => validateContextReady({ ...state, iterations: 5 })).toThrow(/ITERATION_LIMIT/);
  });
});

describe("budgets and estimate", () => {
  it("declares budgets per work type and fails for undeclared ones", () => {
    expect(contextBudgetFor("GENERAL")).toBe(DEFAULT_CONTEXT_BUDGETS.GENERAL);
    expect(contextBudgetFor("BUGFIX", { BUGFIX: 500 })).toBe(500);
    for (const unknown of ["BUGFIX", "toString"]) {
      expect(() => contextBudgetFor(unknown)).toThrow(/UNDECLARED_WORK_TYPE/);
    }
  });

  it("estimates by UTF-8 bytes, rounding up", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abc")).toBe(2);
    expect(estimateTokens("ñ€")).toBe(3);
  });
});
