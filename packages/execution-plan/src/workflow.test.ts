import { describe, expect, it } from "vitest";
import {
  compileWorkflow,
  validateAdaptiveWorkflow,
  type CompileWorkflowInput
} from "./index.js";

const compile = (extra: Partial<CompileWorkflowInput> = {}) => compileWorkflow({
  workflowId: "WF-9", taskId: "TASK-9", intentDepth: "L0", risk: "R0", changeRadius: "LOCAL",
  capabilities: ["verifier", "developer", "developer"], requiredEvidence: [], mandatoryGates: [], ...extra
});

describe("compileWorkflow", () => {
  it("compiles a schema-valid minimal workflow", () => {
    const workflow = compile();
    expect(validateAdaptiveWorkflow(workflow)).toEqual(workflow);
    expect(workflow).toMatchObject({
      workflow_id: "WF-9",
      budget_class: "LIGHT", gates: ["no_direct_main_write"], capabilities: ["developer", "verifier"],
      steps: ["ground_sources", "execute_blueprint", "verify"]
    });
  });

  it("never under-scopes R4", () => {
    const workflow = compile({ risk: "R4" });
    expect(workflow.budget_class).toBe("CRITICAL");
    expect(workflow.gates).toEqual(["no_direct_main_write", "independent_verification", "human_approval"]);
  });

  it.each<[Partial<CompileWorkflowInput>, string]>([
    [{ intentDepth: "L3" }, "DEEP"],
    [{ risk: "R2" }, "STANDARD"],
    [{ changeRadius: "PRODUCT" }, "CRITICAL"]
  ])("takes the maximum of the three axes: %o", (extra, budget) => {
    expect(compile(extra).budget_class).toBe(budget);
  });

  it("always contains the policy gates without dropping the risk minimum", () => {
    expect(compile({ risk: "R1", mandatoryGates: ["security_review", "no_direct_main_write"] }).gates)
      .toEqual(["no_direct_main_write", "independent_verification", "security_review"]);
  });

  it("adds regression, browser and architecture evidence", () => {
    const workflow = compile({ browserDependent: true, behaviorChange: true, architecturalChange: true });
    expect(workflow.evidence_requirements)
      .toEqual(["architecture_evidence", "browser_runtime_evidence", "regression_evidence"]);
    expect(workflow.steps).toContain("architecture_review");
    expect(compile({ changeRadius: "ARCHITECTURAL" }).steps).toEqual([
      "ground_sources", "acceptance_contract_review", "architecture_review", "execute_blueprint", "verify"
    ]);
  });

  it("rejects unknown axes and missing capabilities", () => {
    expect(() => compile({ risk: "R9" as never })).toThrow(/unknown/);
    expect(() => compile({ capabilities: [] })).toThrow(/capability/);
  });
});
