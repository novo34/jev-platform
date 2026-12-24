import { ExecutionPlanError } from "./types.js";

/**
 * Canonical form of a repository-relative resource. Rejects what would make the
 * containment comparison lie: "..", absolute paths, globs and the bare root.
 * Comparison is case sensitive, like the repository.
 */
export function normalizeResource(resource: string): string {
  const unified = resource.replaceAll("\\", "/");
  const segments = unified.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (
    segments.length === 0 ||
    segments.includes("..") ||
    unified.startsWith("/") ||
    /^[A-Za-z]:/.test(unified) ||
    unified.includes("*")
  ) {
    throw new ExecutionPlanError("INVALID_RESOURCE", `invalid resource: ${JSON.stringify(resource)}`, [resource]);
  }
  return segments.join("/");
}

/** Both arguments already normalized: true if `inner` is `outer` or lives under it. */
export function resourceContains(outer: string, inner: string): boolean {
  return inner === outer || inner.startsWith(`${outer}/`);
}

export function resourcesOverlap(a: string, b: string): boolean {
  return resourceContains(a, b) || resourceContains(b, a);
}
