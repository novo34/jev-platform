import {
  ExecutionPlanError,
  type AdaptiveWorkflowDocument,
  type BudgetClass,
  type ChangeRadius,
  type IntentDepth,
  type RiskLevel
} from "./types.js";
import { validateAdaptiveWorkflow } from "./validation.js";

const DEPTH_ORDER: Record<IntentDepth, number> = { L0: 0, L1: 1, L2: 2, L3: 3, L4: 4 };
const RISK_ORDER: Record<RiskLevel, number> = { R0: 0, R1: 1, R2: 2, R3: 3, R4: 4 };
const RADIUS_ORDER: Record<ChangeRadius, number> = {
  LOCAL: 0, COMPONENT: 1, CROSS_LAYER: 2, ARCHITECTURAL: 3, PRODUCT: 4
};
const BUDGET_CLASS: readonly BudgetClass[] = ["LIGHT", "STANDARD", "STANDARD", "DEEP", "CRITICAL"];

export interface CompileWorkflowInput {
  /** Id of the stored row; the database requires both to match. */
  workflowId: string;
  taskId: string;
  intentDepth: IntentDepth;
  risk: RiskLevel;
  changeRadius: ChangeRadius;
  capabilities: readonly string[];
  requiredEvidence: readonly string[];
  /** Gates imposed by policy; they can only add to the risk minimum (REQ-WFL-005). */
  mandatoryGates: readonly string[];
  browserDependent?: boolean;
  behaviorChange?: boolean;
  architecturalChange?: boolean;
}

export function compileWorkflow(input: CompileWorkflowInput): AdaptiveWorkflowDocument {
  const depth = DEPTH_ORDER[input.intentDepth];
  const risk = RISK_ORDER[input.risk];
  const radius = RADIUS_ORDER[input.changeRadius];
  // An unknown axis would turn the maximum into NaN; refuse it before using it.
  if (depth === undefined || risk === undefined || radius === undefined) {
    throw new ExecutionPlanError("INVALID_DOCUMENT", "unknown intent depth, risk or change radius");
  }
  const level = Math.max(depth, risk, radius);
  const capabilities = [...new Set(input.capabilities)].sort();
  if (capabilities.length === 0) {
    throw new ExecutionPlanError("WORKFLOW_CAPABILITY_REQUIRED", "a workflow needs at least one capability");
  }

  const evidence = new Set(input.requiredEvidence);
  if (input.behaviorChange) evidence.add("regression_evidence");
  if (input.browserDependent) evidence.add("browser_runtime_evidence");
  const architecture = input.architecturalChange === true || level >= 3;
  if (architecture) evidence.add("architecture_evidence");

  const gates = new Set(["no_direct_main_write"]);
  if (risk > 0) gates.add("independent_verification");
  if (input.risk === "R4") gates.add("human_approval");
  for (const gate of [...input.mandatoryGates].sort()) gates.add(gate);

  return validateAdaptiveWorkflow({
    workflow_id: input.workflowId,
    task_id: input.taskId,
    intent_depth: input.intentDepth,
    risk: input.risk,
    change_radius: input.changeRadius,
    capabilities,
    steps: [
      "ground_sources",
      ...(level >= 2 ? ["acceptance_contract_review"] : []),
      ...(architecture ? ["architecture_review"] : []),
      "execute_blueprint",
      "verify"
    ],
    gates: [...gates],
    evidence_requirements: [...evidence].sort(),
    budget_class: BUDGET_CLASS[level]
  });
}
