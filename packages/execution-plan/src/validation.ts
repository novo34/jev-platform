import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject } from "ajv";
import {
  ADAPTIVE_WORKFLOW_SCHEMA,
  CAPABILITY_COMPOSITION_SCHEMA,
  CONTEXT_PACK_SCHEMA,
  CONTEXT_RETRIEVAL_PLAN_SCHEMA,
  EXECUTION_BLUEPRINT_SCHEMA,
  EXECUTION_STEP_HANDOFF_SCHEMA,
  HARNESS_CONTRACT_SCHEMA,
  PLAN_REVISION_SCHEMA
} from "./schemas.js";
import {
  ExecutionPlanError,
  type AdaptiveWorkflowDocument,
  type CapabilityCompositionDocument,
  type ContextPackDocument,
  type ContextRetrievalPlanDocument,
  type ExecutionBlueprintDocument,
  type ExecutionStepHandoffDocument,
  type HarnessContractDocument,
  type PlanRevisionDocument
} from "./types.js";

// Same settings as @jev/work-orders: the Foundation schemas use bare `enum`.
const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false });

function schemaValidator<T>(name: string, schema: object): (document: unknown) => T {
  const validate = ajv.compile(schema);
  return (document) => {
    if (!validate(document)) {
      throw new ExecutionPlanError(
        "INVALID_DOCUMENT",
        `${name} does not match its schema`,
        (validate.errors ?? []).map(
          (error: ErrorObject) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`
        )
      );
    }
    return document as T;
  };
}

export const validateBlueprintDocument =
  schemaValidator<ExecutionBlueprintDocument>("ExecutionBlueprint", EXECUTION_BLUEPRINT_SCHEMA);
export const validatePlanRevisionDocument =
  schemaValidator<PlanRevisionDocument>("PlanRevision", PLAN_REVISION_SCHEMA);
export const validateAdaptiveWorkflow =
  schemaValidator<AdaptiveWorkflowDocument>("AdaptiveWorkflow", ADAPTIVE_WORKFLOW_SCHEMA);
export const validateContextPackDocument =
  schemaValidator<ContextPackDocument>("ContextPack", CONTEXT_PACK_SCHEMA);
export const validateRetrievalPlanDocument =
  schemaValidator<ContextRetrievalPlanDocument>("ContextRetrievalPlan", CONTEXT_RETRIEVAL_PLAN_SCHEMA);
export const validateStepHandoff =
  schemaValidator<ExecutionStepHandoffDocument>("ExecutionStepHandoff", EXECUTION_STEP_HANDOFF_SCHEMA);
export const validateCapabilityComposition =
  schemaValidator<CapabilityCompositionDocument>("CapabilityComposition", CAPABILITY_COMPOSITION_SCHEMA);
export const validateHarnessContract =
  schemaValidator<HarnessContractDocument>("HarnessCapabilityContract", HARNESS_CONTRACT_SCHEMA);
