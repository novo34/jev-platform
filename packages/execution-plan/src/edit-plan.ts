import { isSafeContextItem } from "./context-sources.js";
import { normalizeResource, resourceContains } from "./resources.js";
import type { RiskLevel } from "./types.js";

/** PLT-014: a model response (UNTRUSTED text) turned into a bounded set of file changes. */

export type FileEdit =
  | { op: "create" | "replace"; path: string; content: string }
  | { op: "delete"; path: string };

/** PLT-048: what the developer declares about reuse and compatibility (Foundation field names). */
export interface HygieneDeclarations {
  reuse_decisions?: Array<{ proposed_surface: string; rationale: string }>;
  retained_for_compatibility?: Array<{ item: string; reason: string }>;
}

export interface EditPlan extends HygieneDeclarations {
  version: 1;
  edits: FileEdit[];
}

export interface EditPolicy {
  /** `authorized_resources` of the handoff. Empty authorizes nothing. */
  authorizedResources: readonly string[];
  riskClass: RiskLevel;
  /** PLT-038: one of JEV's own repositories: always R4, and its gates need explicit authorization. */
  selfRepository?: boolean;
}

export type EditPlanErrorCode =
  | "invalid_response" | "ambiguous_response" | "invalid_shape" | "limit_exceeded" | "risk_not_allowed"
  | "invalid_path" | "protected_path" | "execution_config_forbidden" | "outside_authorized_resources"
  | "path_collision" | "credential_detected";

/** Messages never carry anything taken from the response. */
export class EditPlanError extends Error {
  constructor(readonly code: EditPlanErrorCode, message: string) {
    super(message);
    this.name = "EditPlanError";
  }
}

export const MAX_EDIT_RESPONSE_CHARS = 2_000_000;
export const MAX_EDITS = 20;
export const MAX_EDIT_FILE_BYTES = 100_000;
export const MAX_EDIT_TOTAL_BYTES = 400_000;

/** These decide what `npm ci` (the only phase with network) or an equivalent installer runs. */
const EXECUTION_CONFIG = new Set([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", ".npmrc", "binding.gyp",
  "yarn.lock", ".yarnrc", ".yarnrc.yml", ".pnp.cjs",
  "pnpm-lock.yaml", "pnpm-workspace.yaml", ".pnpmfile.cjs",
  "bun.lock", "bun.lockb", "bunfig.toml"
]);

/** PLT-038: in JEV's own repositories these hold the gates; authorizing a parent directory is not enough. */
export const SELF_PROTECTED = [
  ".github", "deploy", "scripts", "policies", "packages/db/migrations", "packages/db/security",
  // Server code: any of it can reach a gate, so at least its own source directory is named.
  "apps/api/src", "apps/worker/src",
  ...["auth", "control", "db", "execution-plan", "model-gateway", "projects", "queue", "shared", "staging", "work-orders", "workspace"]
    .map((name) => `packages/${name}/src`),
  // The gates themselves: file by file, not even with their source directory.
  ...["developer-job", "developer-runner", "hygiene", "runner-role", "signer", "signer-client", "signer-server",
    "staging-job", "staging-runner", "verifier-job", "verifier-runner", "verification-checks"]
    .map((name) => `apps/worker/src/${name}.ts`),
  ...["app", "auth", "control", "review", "run-credentials", "server", "visual"].map((name) => `apps/api/src/${name}.ts`),
  ...["audit", "github-app", "github-operations", "github-verification", "review", "service"]
    .map((name) => `packages/control/src/${name}.ts`),
  ...["edit-plan", "resources", "service", "verification-runs", "workflow"].map((name) => `packages/execution-plan/src/${name}.ts`),
  ...["edits", "executor"].map((name) => `packages/workspace/src/${name}.ts`),
  "packages/auth/src/service.ts"
];

const fail = (code: EditPlanErrorCode, message: string): never => { throw new EditPlanError(code, message); };

/** JSON.parse keeps the last of two equal keys, so a response with duplicates reads two ways. */
export function hasDuplicateKeys(json: string): boolean {
  const tokens = json.match(/"(?:[^"\\]+|\\.)*"|[{}:]/g) ?? [];
  const objects: Set<string>[] = [];
  return tokens.some((token, index) => {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token !== ":" && tokens[index + 1] === ":") {
      const key = JSON.parse(token) as string;
      const seen = objects[objects.length - 1]!;
      if (seen.has(key)) return true;
      seen.add(key);
    }
    return false;
  });
}

/** Accepts only a bare JSON object: no prose, no code fences, nothing truncated. */
export function parseEditPlan(response: string, policy: EditPolicy): EditPlan {
  if (typeof response !== "string" || response.length > MAX_EDIT_RESPONSE_CHARS) {
    fail("limit_exceeded", "response is missing or too large");
  }
  let value: unknown;
  try {
    value = JSON.parse(response);
  } catch {
    fail("invalid_response", "response is not one complete JSON document (truncated, fenced or with extra text)");
  }
  if (hasDuplicateKeys(response)) fail("ambiguous_response", "response repeats a key");
  return validateEditPlan(value, policy);
}

const hasExactKeys = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

export function checkPath(path: string, authorized: readonly string[], selfRepository = false): void {
  let canonical: string | null = null;
  try { canonical = normalizeResource(path); } catch { /* rejected below */ }
  if (
    canonical !== path || path.includes("\\") || /[\p{Cc}\p{Cf}\p{Cs}:]/u.test(path) || path.normalize("NFC") !== path ||
    Buffer.byteLength(path) > 400 || path.split("/").some((part) => Buffer.byteLength(part) > 255 || /[. ]$/.test(part))
  ) fail("invalid_path", "a path is not a plain relative POSIX path");
  const parts = path.toLowerCase().split("/");
  if (parts.some((part, i) =>
    part === ".git" || part === "git~1" || (part === ".github" && ["workflows", "actions"].includes(parts[i + 1] ?? "")))) {
    fail("protected_path", "git metadata, GitHub workflows and GitHub actions cannot be edited");
  }
  if (parts.includes("node_modules") || parts.includes(".yarn") || EXECUTION_CONFIG.has(parts.at(-1)!)) {
    fail("execution_config_forbidden",
      "package manifests, lockfiles and installer configuration change what runs with network access; this version does not edit them");
  }
  if (!authorized.some((resource) => resourceContains(resource, path))) {
    fail("outside_authorized_resources", "a path is outside the authorized resources of the handoff");
  }
  const gates = selfRepository ? SELF_PROTECTED.filter((entry) => resourceContains(entry, path.toLowerCase())) : [];
  if (!gates.every((gate) => authorized.some((resource) =>
    resourceContains(resource, path) && resourceContains(gate, resource.toLowerCase())))) {
    fail("protected_path", "JEV's own gates are edited only when the handoff authorizes them by name");
  }
}

export function validateEditPlan(value: unknown, policy: EditPolicy): EditPlan {
  if (!policy.selfRepository && policy.riskClass !== "R0" && policy.riskClass !== "R1") fail("risk_not_allowed", "only R0 and R1 work can be edited");
  let authorized: string[] = [];
  try {
    authorized = policy.authorizedResources.map(normalizeResource);
  } catch {
    fail("outside_authorized_resources", "the handoff has an invalid authorized resource");
  }
  const declarations = readDeclarations(value);
  if (!hasExactKeys(value, ["version", "edits", ...Object.keys(declarations)]) || value.version !== 1 || !Array.isArray(value.edits)) {
    fail("invalid_shape", 'expected exactly {"version":1,"edits":[...]}');
  }
  const raw = (value as { edits: unknown[] }).edits;
  if (raw.length === 0 || raw.length > MAX_EDITS) fail("limit_exceeded", `a plan has 1 to ${MAX_EDITS} edits`);

  // Every file and parent directory of the plan, by lowercase name.
  const names = new Map<string, { spelled: string; file: boolean }>();
  let total = 0;
  const edits = raw.map((entry): FileEdit => {
    const op = (entry as { op?: unknown } | null)?.op;
    const keys = op === "delete" ? ["op", "path"] : ["op", "path", "content"];
    if ((op !== "create" && op !== "replace" && op !== "delete") || !hasExactKeys(entry, keys) ||
      !keys.every((key) => typeof entry[key] === "string")) {
      fail("invalid_shape", "an edit is create or replace (op, path, content) or delete (op, path)");
    }
    const edit = { ...(entry as FileEdit) };
    checkPath(edit.path, authorized, policy.selfRepository);

    const parts = edit.path.split("/");
    parts.forEach((_, i) => {
      const spelled = parts.slice(0, i + 1).join("/");
      const file = i === parts.length - 1;
      const seen = names.get(spelled.toLowerCase());
      if (seen && (seen.spelled !== spelled || seen.file || file)) {
        fail("path_collision", "paths repeat, differ only in case or use a file as a directory");
      }
      names.set(spelled.toLowerCase(), { spelled, file });
    });

    const content = edit.op === "delete" ? "" : edit.content;
    const bytes = Buffer.byteLength(content);
    total += bytes;
    if (bytes > MAX_EDIT_FILE_BYTES || total > MAX_EDIT_TOTAL_BYTES) fail("limit_exceeded", "file content is too large");
    // A lone surrogate would be written as a different character than the one received.
    if (Buffer.from(content).toString() !== content || content.includes("\u0000")) fail("invalid_shape", "content is not valid text");
    if (!isSafeContextItem({ item: edit.path, classification: "USEFUL", content, provenance: "edit-plan" })) {
      fail("credential_detected", "an edit contains something shaped like a credential");
    }
    return edit;
  });
  return { version: 1, edits, ...declarations };
}

function readDeclarations(value: unknown): HygieneDeclarations {
  const found: Record<string, Array<Record<string, string>>> = {};
  for (const [field, name, why] of [["reuse_decisions", "proposed_surface", "rationale"],
    ["retained_for_compatibility", "item", "reason"]] as const) {
    const list = (value as Record<string, unknown> | null)?.[field];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > MAX_EDITS || !list.every((entry) => hasExactKeys(entry, [name, why]) &&
      [entry[name], entry[why]].every((text) => typeof text === "string" && text.trim() !== "" && text.length <= 500))) {
      fail("invalid_shape", `${field} is a short list of {${name}, ${why}}`);
    }
    const entries = list as Array<Record<string, string>>;
    if (!isSafeContextItem({ item: field, classification: "USEFUL", content: JSON.stringify(entries), provenance: "edit-plan" })) {
      fail("credential_detected", "a declaration contains something shaped like a credential");
    }
    found[field] = entries;
  }
  return found as HygieneDeclarations;
}
