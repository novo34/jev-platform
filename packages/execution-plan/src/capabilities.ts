import type { ProjectPermission } from "@jev/auth";
import type { CapabilityCompositionDocument, ExecutionBlueprintDocument, HarnessContractDocument } from "./types.js";

/**
 * A harness integration declares here what it can really do (REQ-HRN-001). It can
 * only narrow the registered contract of its version, never widen it. Nothing
 * here runs a harness (PLT-014).
 */
export interface HarnessAdapter {
  readonly contract: HarnessContractDocument;
}

/**
 * Role permissions each capability needs. Platform policy: Foundation declares
 * the capability names (harnesses/*.yaml) but not this mapping. A capability not
 * listed here is denied; an empty list means it needs no permission by itself.
 */
export const CAPABILITY_PERMISSIONS: Readonly<Record<string, readonly string[]>> = {
  text: [],
  tool_use: [],
  code: ["repo_read"],
  repo_read: ["repo_read"],
  code_write: ["code_write"],
  command_execute: ["command_execute"]
};

/** Agent permissions a person can delegate with each of their project permissions. */
export const DELEGABLE_PERMISSIONS: Readonly<Partial<Record<ProjectPermission, readonly string[]>>> = {
  "project:read": ["repo_read", "diff_read"],
  "project:write": ["branch_create", "code_write", "command_execute", "test_execute", "pull_request_write",
    "pull_request_review", "docs_write", "issue_write", "browser_execute"],
  "project:admin": ["database_read"]
};

/** The step's capabilities, plus the blueprint's requirements that no step claims. All are mandatory. */
export function requiredCapabilities(blueprint: ExecutionBlueprintDocument, stepId: string): string[] {
  const claimed = new Set(blueprint.steps.flatMap((step) => step.capabilities));
  return [
    ...(blueprint.steps.find((step) => step.step_id === stepId)?.capabilities ?? []),
    ...blueprint.required_capabilities.filter((capability) => !claimed.has(capability))
  ];
}

export function composeCapabilities(input: {
  taskId: string;
  role: string;
  requested: readonly string[];
  harnessCapabilities: readonly string[];
  permissionCeiling: readonly string[];
}): { status: "GRANTED" | "BLOCKED" | "UNSUPPORTED"; document: CapabilityCompositionDocument } {
  const requested = [...new Set(input.requested)].sort();
  const available = new Set(input.harnessCapabilities);
  const ceiling = new Set(input.permissionCeiling);
  const granted: string[] = [];
  const denied: string[] = [];
  const rationale: string[] = [];
  let unsupported = false;
  for (const capability of requested) {
    const needed = Object.hasOwn(CAPABILITY_PERMISSIONS, capability) ? CAPABILITY_PERMISSIONS[capability] : undefined;
    const reason = !available.has(capability) ? "harness_unsupported"
      : !needed ? "undeclared_permissions"
      : needed.every((permission) => ceiling.has(permission)) ? undefined : "permission_ceiling";
    if (!reason) {
      granted.push(capability);
      continue;
    }
    unsupported ||= reason === "harness_unsupported";
    denied.push(capability);
    rationale.push(`${capability}:${reason}`);
  }
  return {
    status: unsupported ? "UNSUPPORTED" : denied.length ? "BLOCKED" : "GRANTED",
    document: {
      task_id: input.taskId,
      role: input.role,
      requested_capabilities: requested,
      granted_capabilities: granted,
      denied_capabilities: denied,
      permission_ceiling: [...ceiling].sort(),
      rationale
    }
  };
}
