import { describe, expect, it } from "vitest";
import {
  ExecutionPlanError,
  buildStepHandoff,
  normalizeResource,
  validateBlueprint,
  validatePlanRevision,
  validateStepHandoff,
  type BlueprintStep,
  type ExecutionBlueprintDocument,
  type ExecutionPlanErrorCode,
  type PlanOperation
} from "./index.js";

function rejects(fn: () => unknown, code: ExecutionPlanErrorCode): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ExecutionPlanError);
    expect((error as ExecutionPlanError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

const step = (step_id: string, extra: Partial<BlueprintStep> = {}): BlueprintStep => ({
  step_id, objective: step_id, inputs: [], outputs: [], dependencies: [],
  affected_resources: [], capabilities: [], evidence_required: [], exit_criteria: ["done"], ...extra
});
const blueprint = (
  steps: BlueprintStep[], extra: Partial<ExecutionBlueprintDocument> = {}
): ExecutionBlueprintDocument => ({
  blueprint_id: "BP-1", task_id: "TASK-1", revision: 1, objective: "Implement safely",
  source_requirements: [], constraints: [], assumptions: [], steps, parallel_groups: [],
  required_capabilities: [], required_evidence: [], rollback_strategy: "restore",
  completion_criteria: ["verified"], ...extra
});
const sample = (extra: Partial<ExecutionBlueprintDocument> = {}) => blueprint([
  step("A"),
  step("B", {
    dependencies: ["A"], affected_resources: ["src/app.py"], inputs: ["spec"], outputs: ["patch"],
    evidence_required: ["unit"], exit_criteria: ["tests pass"]
  }),
  step("C", { dependencies: ["B"], evidence_required: ["independent"] })
], { required_evidence: ["unit", "independent"], ...extra });
const parallel = (a: string, b: string) => blueprint(
  [step("A", { affected_resources: [a] }), step("B", { affected_resources: [b] })],
  { parallel_groups: [["A", "B"]] }
);

describe("validateBlueprint", () => {
  it("accepts the Foundation sample", () => {
    expect(validateBlueprint(sample())).toEqual(sample());
  });

  it.each<[string, unknown, ExecutionPlanErrorCode]>([
    ["no completion criteria", blueprint([step("A")], { completion_criteria: [] }), "INVALID_DOCUMENT"],
    ["step without exit criteria", blueprint([step("A", { exit_criteria: [] })]), "INVALID_DOCUMENT"],
    ["duplicate ids", blueprint([step("A"), step("A")]), "DUPLICATE_STEP_ID"],
    ["self dependency", blueprint([step("A", { dependencies: ["A"] })]), "SELF_DEPENDENCY"],
    ["unknown dependency", blueprint([step("A", { dependencies: ["Z"] })]), "UNKNOWN_DEPENDENCY"],
    ["cycle", blueprint([step("A", { dependencies: ["B"] }), step("B", { dependencies: ["A"] })]), "DEPENDENCY_CYCLE"],
    ["group of one", blueprint([step("A")], { parallel_groups: [["A"]] }), "INVALID_DOCUMENT"],
    ["unknown step in group", blueprint([step("A")], { parallel_groups: [["A", "Z"]] }), "PARALLEL_UNKNOWN_STEP"],
    ["step in two groups", blueprint([step("A"), step("B"), step("C")], { parallel_groups: [["A", "B"], ["A", "C"]] }), "PARALLEL_STEP_REPEATED"],
    ["dependency inside group", blueprint([step("A"), step("B", { dependencies: ["A"] })], { parallel_groups: [["A", "B"]] }), "PARALLEL_DEPENDENCY_CONFLICT"],
    ["same resource", parallel("x.py", "x.py"), "PARALLEL_RESOURCE_CONFLICT"],
    ["contained resource", parallel("src/", "src/app.py"), "PARALLEL_RESOURCE_CONFLICT"],
    ["contained, reversed and unnormalized", parallel(".\\src\\app.py", "src"), "PARALLEL_RESOURCE_CONFLICT"],
    ["parent traversal", blueprint([step("A", { affected_resources: ["src/../secrets"] })]), "INVALID_RESOURCE"]
  ])("rejects %s", (_name, document, code) => {
    rejects(() => validateBlueprint(document), code);
  });

  it("does not confuse sibling prefixes and normalizes paths", () => {
    expect(() => validateBlueprint(parallel("src/a", "src/ab"))).not.toThrow();
    expect(normalizeResource("./src//app/")).toBe("src/app");
    for (const bad of ["", ".", "/etc", "C:\\x", "src/*", "..\\x"]) {
      rejects(() => normalizeResource(bad), "INVALID_RESOURCE");
    }
  });
});

describe("validatePlanRevision", () => {
  const revision = (operations: PlanOperation[], extra: object = {}) => ({
    revision_id: "REV-2", blueprint_id: "BP-1", from_revision: 1, to_revision: 2,
    actor: "architect", reason: "change", evidence: [], operations,
    dependency_impact: [], risk_impact: "none", budget_impact: "none", ...extra
  });
  const next = (steps: BlueprintStep[], extra: Partial<ExecutionBlueprintDocument> = {}) =>
    ({ ...sample(), revision: 2, steps, ...extra });
  const [a, b, c] = sample().steps as [BlueprintStep, BlueprintStep, BlueprintStep];
  const insert: PlanOperation = { operation: "INSERT", step_id: "D", replacement_step_ids: [] };
  const run = (document: unknown, newBlueprint: unknown, currentRevision = 1) =>
    validatePlanRevision(document, { currentRevision, previousBlueprint: sample(), newBlueprint });

  it("accepts a sequential revision and reports what the service must still check", () => {
    const result = run(revision([insert]), next([a, b, c, step("D")]));
    expect(result.droppedRequirements).toEqual([]);
    expect(result.serviceRequirements).toContain("REVALIDATE_APPROVALS");
    expect(result.serviceRequirements).not.toContain("APPLY_BLOCK_STATE");
  });

  it.each<[string, PlanOperation, BlueprintStep[]]>([
    ["REMOVE", { operation: "REMOVE", step_id: "C" }, [a, { ...b, evidence_required: ["unit", "independent"] }]],
    ["REPLACE", { operation: "REPLACE", step_id: "C", replacement_step_ids: ["D"] }, [a, b, step("D", { evidence_required: ["independent"] })]],
    ["SPLIT keeping the id", { operation: "SPLIT", step_id: "C", replacement_step_ids: ["C", "D"] }, [a, b, c, step("D")]],
    ["REORDER", { operation: "REORDER", step_id: "C" }, [a, b, { ...c, dependencies: ["A"] }]],
    ["BLOCK", { operation: "BLOCK", step_id: "C" }, [a, b, c]]
  ])("accepts %s", (_name, operation, steps) => {
    expect(() => run(revision([operation]), next(steps))).not.toThrow();
  });

  it.each<[string, PlanOperation]>([
    ["INSERT of an existing step", { operation: "INSERT", step_id: "A" }],
    ["REMOVE of a step still there", { operation: "REMOVE", step_id: "A" }],
    ["REPLACE without replacements", { operation: "REPLACE", step_id: "C" }],
    ["REPLACE with unknown replacement", { operation: "REPLACE", step_id: "C", replacement_step_ids: ["Z"] }],
    ["SPLIT into one", { operation: "SPLIT", step_id: "C", replacement_step_ids: ["C"] }],
    ["REORDER without change", { operation: "REORDER", step_id: "C" }],
    ["BLOCK of unknown step", { operation: "BLOCK", step_id: "Z" }]
  ])("rejects %s", (_name, operation) => {
    rejects(() => run(revision([operation]), next([a, b, c])), "PLAN_OPERATION_MISMATCH");
  });

  it("rejects stale, skipped, foreign and invalid revisions", () => {
    const ok = next([a, b, c, step("D")]);
    rejects(() => run(revision([insert]), ok, 2), "STALE_PLAN_REVISION");
    rejects(() => run(revision([insert], { to_revision: 3 }), ok), "NON_SEQUENTIAL_PLAN_REVISION");
    rejects(() => run(revision([insert], { blueprint_id: "BP-2" }), ok), "PLAN_REVISION_MISMATCH");
    rejects(() => run(revision([insert]), { ...ok, revision: 3 }), "PLAN_REVISION_MISMATCH");
    rejects(() => run(revision([]), ok), "INVALID_DOCUMENT");
    rejects(() => run(revision([insert]), next([a, b, c, step("D", { dependencies: ["Z"] })])), "UNKNOWN_DEPENDENCY");
  });

  it("rejects step changes that no operation declares", () => {
    rejects(() => run(revision([insert]), next([a, b, c, step("D"), step("E")])), "UNDECLARED_STEP_CHANGE");
    rejects(() => run(revision([insert]), next([a, b, step("D", { evidence_required: ["independent"] })])), "UNDECLARED_STEP_CHANGE");
  });

  it.each<[string, Partial<ExecutionBlueprintDocument>, BlueprintStep[], string]>([
    ["required_evidence", { required_evidence: ["unit"] }, [a, b, c], "independent"],
    ["completion criteria", { completion_criteria: ["other"] }, [a, b, c], "verified"],
    ["a kept step's exit criteria", {}, [a, { ...b, exit_criteria: ["other"] }, c], "tests pass"],
    ["evidence gone from the whole blueprint", { required_evidence: ["independent"] }, [a, { ...b, evidence_required: [] }, c], "unit"],
    ["a top-level constraint list", { constraints: [] }, [a, b, c], "no new deps"],
    ["the objective", { objective: "Something else" }, [a, b, c], "Implement safely"],
    ["the rollback strategy", { rollback_strategy: "none" }, [a, b, c], "restore"]
  ])("requires declaring the removal of %s", (_name, extra, steps, dropped) => {
    const block: PlanOperation = { operation: "BLOCK", step_id: "C" };
    const previousBlueprint = sample({ constraints: ["no new deps"] });
    const attempt = (operation: PlanOperation) => validatePlanRevision(revision([operation]), {
      currentRevision: 1, previousBlueprint,
      newBlueprint: { ...previousBlueprint, revision: 2, steps, ...extra }
    });
    rejects(() => attempt(block), "UNDECLARED_REQUIREMENT_DROP");
    const declared = attempt({ ...block, details: `why\ndrop:${dropped}` });
    expect(declared.droppedRequirements).toEqual([dropped]);
    expect(declared.serviceRequirements).toContain("APPROVE_DROPPED_REQUIREMENTS");
  });

  const blockC: PlanOperation = { operation: "BLOCK", step_id: "C" };

  it.each<[string, Partial<BlueprintStep>]>([
    ["objective", { objective: "other" }],
    ["inputs", { inputs: ["other"] }],
    ["outputs", { outputs: [] }],
    ["affected_resources", { affected_resources: ["src"] }],
    ["capabilities", { capabilities: ["deploy"] }],
    ["dependencies", { dependencies: [] }]
  ])("rejects an undeclared change of %s on a kept step, even a blocked one", (_field, change) => {
    for (const target of ["B", "C"]) {
      rejects(
        () => run(revision([{ ...blockC, step_id: target }]), next([a, { ...b, ...change }, c])),
        "UNDECLARED_STEP_CHANGE"
      );
    }
  });

  it("requires REORDER or an id-keeping SPLIT to change dependencies or parallel group", () => {
    const d = step("D", { dependencies: ["A"] });
    const grouped = next([a, b, c, d], { parallel_groups: [["B", "D"]] });
    rejects(() => run(revision([insert]), grouped), "UNDECLARED_STEP_CHANGE");
    expect(() => run(revision([insert, { operation: "REORDER", step_id: "B" }]), grouped)).not.toThrow();

    const moved = next([a, { ...b, dependencies: ["D", "A"] }, c, step("D")]);
    rejects(() => run(revision([insert]), moved), "UNDECLARED_STEP_CHANGE");
    expect(() => run(revision([insert, { operation: "REORDER", step_id: "B" }]), moved)).not.toThrow();
    expect(() => run(
      revision([{ operation: "SPLIT", step_id: "B", replacement_step_ids: ["B", "D"] }]),
      next([a, { ...b, objective: "half", dependencies: ["D"] }, c, step("D")])
    )).not.toThrow();
  });

  it("does not let REORDER change other fields, but lets an index shift pass", () => {
    rejects(
      () => run(revision([{ operation: "REORDER", step_id: "C" }]), next([a, b, { ...c, dependencies: ["A"], objective: "other" }])),
      "UNDECLARED_STEP_CHANGE"
    );
    expect(() => run(revision([insert]), next([step("D"), a, b, c]))).not.toThrow();
  });

  it("does not count evidence moved between kept steps as dropped, and allows additions", () => {
    const moved = next(
      [{ ...a, evidence_required: ["unit"] }, { ...b, evidence_required: ["lint"], exit_criteria: ["tests pass", "more"] }, c],
      { required_evidence: ["unit", "independent"], constraints: ["new"] }
    );
    expect(run(revision([blockC]), moved).droppedRequirements).toEqual([]);
  });

  it("does not let REPLACE make step evidence vanish", () => {
    const document = revision([{ operation: "REPLACE", step_id: "C", replacement_step_ids: ["D"] }]);
    rejects(
      () => run(document, next([a, b, step("D")], { required_evidence: ["unit"] })),
      "UNDECLARED_REQUIREMENT_DROP"
    );
  });
});

describe("buildStepHandoff", () => {
  const build = (authorizedResources: string[], stepId = "B", source: unknown = sample()) =>
    buildStepHandoff({
      blueprint: source, stepId, handoffId: "HO-B", agentRole: "developer",
      contextPackRef: "CTX-1", authorizedResources
    });

  it("binds revision, inputs, outputs and authorized resources", () => {
    const handoff = build(["src/app.py"]);
    expect(validateStepHandoff(handoff)).toEqual(handoff);
    expect(handoff).toMatchObject({
      blueprint_revision: 1, step_id: "B", context_pack_ref: "CTX-1", inputs: ["spec"],
      expected_outputs: ["patch"], evidence_required: ["unit"], authorized_resources: ["src/app.py"]
    });
  });

  it("covers by containment and narrows inside a directory step", () => {
    const directory = blueprint([step("B", { affected_resources: ["src/"] })]);
    expect(build(["src", "src/app.py"], "B", directory).authorized_resources).toEqual(["src", "src/app.py"]);
  });

  it("rejects missing or widened authorization and unknown input", () => {
    rejects(() => build([]), "MISSING_AUTHORIZED_RESOURCE");
    rejects(() => build(["src"]), "RESOURCE_SCOPE_EXCEEDED");
    rejects(() => build(["src/app.py", "other.py"]), "RESOURCE_SCOPE_EXCEEDED");
    rejects(() => build(["src/app.py/.."]), "INVALID_RESOURCE");
    rejects(() => build(["src/app.py"], "Z"), "STEP_NOT_FOUND");
  });
});
