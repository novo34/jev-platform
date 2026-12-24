// Document types mirror the Foundation schemas (snake_case on purpose).

export type RiskLevel = "R0" | "R1" | "R2" | "R3" | "R4";
export type IntentDepth = "L0" | "L1" | "L2" | "L3" | "L4";
export type ChangeRadius = "LOCAL" | "COMPONENT" | "CROSS_LAYER" | "ARCHITECTURAL" | "PRODUCT";
export type BudgetClass = "LIGHT" | "STANDARD" | "DEEP" | "CRITICAL";
export type PlanOperationKind = "INSERT" | "SPLIT" | "REORDER" | "BLOCK" | "REPLACE" | "REMOVE";

export interface BlueprintStep {
  step_id: string;
  objective: string;
  inputs: string[];
  outputs: string[];
  dependencies: string[];
  affected_resources: string[];
  capabilities: string[];
  evidence_required: string[];
  exit_criteria: string[];
}

export interface ExecutionBlueprintDocument {
  blueprint_id: string;
  task_id: string;
  revision: number;
  objective: string;
  source_requirements: string[];
  constraints: string[];
  assumptions: string[];
  steps: BlueprintStep[];
  parallel_groups: string[][];
  required_capabilities: string[];
  required_evidence: string[];
  rollback_strategy: string;
  completion_criteria: string[];
}

export interface PlanOperation {
  operation: PlanOperationKind;
  step_id: string;
  replacement_step_ids?: string[];
  details?: string;
}

export interface PlanRevisionDocument {
  revision_id: string;
  blueprint_id: string;
  from_revision: number;
  to_revision: number;
  actor: string;
  reason: string;
  evidence: string[];
  operations: PlanOperation[];
  dependency_impact: string[];
  risk_impact: string;
  budget_impact: string;
}

export interface AdaptiveWorkflowDocument {
  workflow_id: string;
  task_id: string;
  intent_depth: IntentDepth;
  risk: RiskLevel;
  change_radius: ChangeRadius;
  capabilities: string[];
  steps: string[];
  gates: string[];
  evidence_requirements: string[];
  budget_class: BudgetClass;
}

export interface ContextPackDocument {
  task_id: string;
  required: string[];
  useful: string[];
  optional: string[];
  excluded: string[];
  provenance: { item: string; source: string }[];
  token_or_size_budget: number;
  missing_required: string[];
  truncation_decisions: string[];
  freshness: string;
}

export interface ContextRetrievalPlanDocument {
  task_id: string;
  budget: number;
  max_iterations: number;
  required_queries: string[];
  optional_queries: string[];
  stop_when: string[];
}

export interface ExecutionStepHandoffDocument {
  handoff_id: string;
  task_id: string;
  blueprint_id: string;
  blueprint_revision: number;
  step_id: string;
  agent_role: string;
  context_pack_ref: string;
  objective: string;
  inputs: string[];
  expected_outputs: string[];
  evidence_required: string[];
  exit_criteria: string[];
  authorized_resources?: string[];
}

export interface CapabilityCompositionDocument {
  task_id: string;
  role: string;
  requested_capabilities: string[];
  granted_capabilities: string[];
  denied_capabilities: string[];
  permission_ceiling: string[];
  rationale: string[];
}

export interface HarnessContractDocument {
  harness: string;
  version: string;
  capabilities: string[];
  limitations: string[];
  supports_browser: boolean;
  supports_tools: boolean;
  supports_structured_output: boolean;
}

export type ExecutionPlanErrorCode =
  | "INVALID_DOCUMENT"
  | "INVALID_RESOURCE"
  | "DUPLICATE_STEP_ID"
  | "SELF_DEPENDENCY"
  | "UNKNOWN_DEPENDENCY"
  | "DEPENDENCY_CYCLE"
  | "PARALLEL_UNKNOWN_STEP"
  | "PARALLEL_STEP_REPEATED"
  | "PARALLEL_DEPENDENCY_CONFLICT"
  | "PARALLEL_RESOURCE_CONFLICT"
  | "STALE_PLAN_REVISION"
  | "NON_SEQUENTIAL_PLAN_REVISION"
  | "PLAN_REVISION_MISMATCH"
  | "PLAN_OPERATION_MISMATCH"
  | "UNDECLARED_STEP_CHANGE"
  | "UNDECLARED_REQUIREMENT_DROP"
  | "WORKFLOW_CAPABILITY_REQUIRED"
  | "DUPLICATE_CONTEXT_QUERY"
  | "DUPLICATE_CONTEXT_ITEM"
  | "CONTEXT_PROVENANCE_REQUIRED"
  | "CONTEXT_INPUT_INVALID"
  | "CONTEXT_BUDGET_EXCEEDED"
  | "CONTEXT_ITERATION_LIMIT_EXCEEDED"
  | "CONTEXT_REQUIRED_MISSING"
  | "UNDECLARED_WORK_TYPE"
  | "STEP_NOT_FOUND"
  | "MISSING_AUTHORIZED_RESOURCE"
  | "RESOURCE_SCOPE_EXCEEDED";

export class ExecutionPlanError extends Error {
  constructor(
    public readonly code: ExecutionPlanErrorCode,
    message: string,
    public readonly details: string[] = []
  ) {
    super(message);
    this.name = "ExecutionPlanError";
  }
}
