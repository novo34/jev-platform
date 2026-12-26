import { EditPlanError, SECRET_PATTERN, checkPath, hasDuplicateKeys, normalizeResource } from "@jev/execution-plan";
import type { DiffEntry } from "@jev/workspace";

// PLT-015: the parts of a verification that need no I/O. Everything read here (diff, model answer)
// is untrusted data.

export type EvidenceType =
  | "CI" | "BUILD" | "TEST" | "LINT" | "DIFF" | "STAGING_DEPLOYMENT" | "API" | "BROWSER" | "E2E" | "DATABASE" | "HYGIENE"
  /** PLT-028: a binary of the diff is the image a person accepted. No required evidence asks for it. */
  | "ASSET" | "OTHER";

export interface Evidence {
  /** Cited by the model. */
  id: string;
  type: EvidenceType;
  origin: "github" | "workspace" | "staging" | "preview" | "none";
  sha: string;
  result: "PASS" | "FAIL" | "ABSENT";
  reference: string;
}

export interface FileDiff {
  path: string;
  status: string;
  /** Line number -> [text, changed], for the new and the old side of the hunks. */
  added: Map<number, [string, boolean]>;
  removed: Map<number, [string, boolean]>;
  /** Shown instead of lines: metadata of an approved binary. */
  note?: string;
}

/** Null when the patch cannot be read one section per changed file (binary, type change, truncated). */
export function parsePatch(entries: DiffEntry[], patch: string): FileDiff[] | null {
  const sections = patch ? patch.split(/^(?=diff --git )/m) : [];
  if (patch.includes("\0") || sections.length !== entries.length) return null;
  return entries.map((entry, i) => {
    const file: FileDiff = { path: entry.path, status: entry.status, added: new Map(), removed: new Map() };
    let oldLine = 0, newLine = 0, hunk = false;
    for (const line of sections[i]!.split("\n")) {
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (header) { [oldLine, newLine, hunk] = [Number(header[1]), Number(header[2]), true]; continue; }
      if (!hunk) continue;
      if (line.startsWith("+")) file.added.set(newLine++, [line.slice(1), true]);
      else if (line.startsWith("-")) file.removed.set(oldLine++, [line.slice(1), true]);
      else if (line.startsWith(" ")) {
        file.added.set(newLine++, [line.slice(1), false]);
        file.removed.set(oldLine++, [line.slice(1), false]);
      }
    }
    return file;
  });
}

/** The diff as shown to the model: every line carries the number it can be cited by. */
export function renderDiff(files: FileDiff[]): string {
  return files.map((file) => {
    const removed = [...file.removed].filter(([, [, changed]]) => changed).map(([n, [text]]) => `-${n}: ${text}`);
    const added = [...file.added].map(([n, [text, changed]]) => `${changed ? "+" : " "}${n}: ${text}`);
    return [`=== ${file.status} ${file.path}`, ...(file.note ? [file.note] : []), ...removed, ...added].join("\n");
  }).join("\n");
}

/** An image a controlled apply published for this task, as the server's GitHub ledger recorded it. */
export interface AppliedAsset { path: string; sha256: string; bytes: number }

/** PLT-028: a binary change passes only as the exact bytes of an accepted image at its own path. */
export function matchBinaries(entries: DiffEntry[], assets: readonly AppliedAsset[]) {
  const approved: DiffEntry[] = [], rejected: string[] = [];
  for (const entry of entries.filter((item) => item.binary)) {
    const { sha256, size } = entry.binary!;
    if ((entry.status === "A" || entry.status === "M") && entry.newMode.startsWith("100") &&
      assets.some((asset) => asset.path === entry.path && asset.sha256 === sha256 && asset.bytes === size)) approved.push(entry);
    else rejected.push(`BINARY_NOT_APPROVED:${entry.path}`);
  }
  return { approved, rejected: rejected.slice(0, 50) };
}

const TEST_FILE = /(^|\/)(__tests__|tests?|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$/i;
const TEST_CASE = /\b(it|test)(\.each\b.*)?\s*\(|\bexpect\s*\(|\bassert\b/;
const DISABLED = /\.(skip|only|todo|skipIf|runIf|fails)\b|\bx(it|describe|test)\s*\(|\bskip\s*:\s*true/;

/** Violations no model answer can lift: paths, modes and tests. */
export function diffViolations(entries: DiffEntry[], files: FileDiff[], authorizedResources: readonly string[]): string[] {
  const found = new Set<string>();
  let authorized: string[] = [];
  try { authorized = authorizedResources.map(normalizeResource); } catch { /* nothing is authorized */ }
  if (!entries.length) found.add("EMPTY_DIFF");
  for (const entry of entries) {
    try {
      checkPath(entry.path, authorized);
    } catch (error) {
      if (!(error instanceof EditPlanError)) throw error;
      found.add(`${error.code.toUpperCase()}:${entry.path}`);
    }
    if ([entry.oldMode, entry.newMode].some((mode) => mode === "120000" || mode === "160000")) {
      found.add(`SYMLINK_OR_SUBMODULE:${entry.path}`);
    }
  }
  for (const file of files.filter((entry) => TEST_FILE.test(entry.path))) {
    if (file.status === "D") { found.add(`TEST_DELETED:${file.path}`); continue; }
    const changed = (side: FileDiff["added"]) => [...side.values()].filter(([, is]) => is).map(([text]) => text.trim())
      .filter((text) => !text.startsWith("//"));
    const added = changed(file.added);
    if (added.some((line) => DISABLED.test(line))) found.add(`TEST_DISABLED:${file.path}`);
    // shortcut: counts lines that look like a test or an assertion; a refactor that merges them is rejected too.
    if (changed(file.removed).filter((line) => TEST_CASE.test(line)).length > added.filter((line) => TEST_CASE.test(line)).length) {
      found.add(`TEST_REMOVED:${file.path}`);
    }
  }
  return [...found].slice(0, 50);
}

export const hasSecret = (text: string) => SECRET_PATTERN.test(text);

const EXACT: Array<[RegExp, EvidenceType]> = [
  [/^(npm (run )?)?(unit |automated )?tests?( results?| pass(ing|es)?)?$/, "TEST"],
  [/^(npm run )?build( passes)?$/, "BUILD"],
  [/^lint(ing)?( passes)?$/, "LINT"],
  [/^ci( checks?| results?| passes)?$/, "CI"],
  [/^((git|code) )?diff( review)?$|^code review$/, "DIFF"],
  [/^staging( deployment)?$/, "STAGING_DEPLOYMENT"]
];
const KEYWORDS: Array<[RegExp, EvidenceType]> = [
  [/\b(browser|screenshot|playwright|visual)\b/, "BROWSER"],
  [/\b(e2e|end[- ]to[- ]end)\b/, "E2E"],
  [/\b(api|http)\b/, "API"],
  [/\b(database|db|sql|migration)\b/, "DATABASE"]
];

/**
 * What a required evidence name asks for. An unknown name is OTHER, which has no producer and blocks.
 * The free text of a criterion only asks for the types its words name.
 */
export function requiredTypes(required: readonly string[], verifications: readonly string[]): Map<EvidenceType, string> {
  const types = new Map<EvidenceType, string>();
  const keywords = (text: string) => KEYWORDS.filter(([pattern]) => pattern.test(text)).map(([, type]) => type);
  for (const name of required) {
    const text = name.trim().toLowerCase().replace(/[_\s]+/g, " ");
    const exact = EXACT.find(([pattern]) => pattern.test(text))?.[1];
    const matched = exact ? [exact] : keywords(text);
    for (const type of matched.length ? matched : ["OTHER" as const]) types.set(type, name);
  }
  for (const text of verifications) for (const type of keywords(text.toLowerCase())) types.set(type, text);
  return types;
}

export type CriterionVerdict = "SATISFIED" | "NOT_SATISFIED" | "UNVERIFIABLE";
export interface Judged { id: string; verdict: CriterionVerdict; reason: string; evidence: unknown[] }

const keys = (value: unknown, expected: string[]): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));

/** A citation counts only if the server finds it: real diff lines with a change, or a passed check. */
function cited(entry: unknown, files: FileDiff[], evidence: Evidence[]): boolean {
  if (keys(entry, ["check"])) {
    // Building, listing the diff, a clean hygiene run or a generic health answer proves no criterion.
    return evidence.some((item) => item.id === entry.check && item.result === "PASS" &&
      !["BUILD", "DIFF", "HYGIENE"].includes(item.type) && !(item.type === "API" && item.origin === "preview"));
  }
  if (!keys(entry, ["file", "side", "start", "end"]) || (entry.side !== "new" && entry.side !== "old")) return false;
  const { start, end } = entry as { start: number; end: number };
  const file = files.find((item) => item.path === entry.file);
  if (!file || !Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end - start > 2000) return false;
  const lines = entry.side === "new" ? file.added : file.removed;
  let changed = false;
  for (let n = start; n <= end; n++) {
    const line = lines.get(n);
    if (!line) return false;
    changed ||= line[1];
  }
  return changed;
}

/**
 * The model's answer as one verdict per criterion, or null if it is not exactly the requested JSON.
 * An omitted criterion, and a SATISFIED one without only real citations, become UNVERIFIABLE.
 */
export function judge(response: string, ids: readonly string[], files: FileDiff[], evidence: Evidence[]): Judged[] | null {
  let value: unknown;
  try {
    value = JSON.parse(response);
    if (hasDuplicateKeys(response)) return null;
  } catch {
    return null;
  }
  if (!keys(value, ["version", "criteria"]) || value.version !== 1 || !Array.isArray(value.criteria)) return null;
  const answers = new Map<string, Judged>();
  for (const entry of value.criteria as unknown[]) {
    if (!keys(entry, ["id", "verdict", "reason", "evidence"]) || typeof entry.id !== "string" || !ids.includes(entry.id) ||
      answers.has(entry.id) || !["SATISFIED", "NOT_SATISFIED", "UNVERIFIABLE"].includes(entry.verdict as string) ||
      typeof entry.reason !== "string" || !Array.isArray(entry.evidence) || entry.evidence.length > 20) return null;
    answers.set(entry.id, entry as unknown as Judged);
  }
  return ids.map((id) => {
    const answer = answers.get(id);
    if (!answer) return { id, verdict: "UNVERIFIABLE", reason: "omitted by the verifier model", evidence: [] };
    const proven = answer.evidence.length > 0 && answer.evidence.every((item) => cited(item, files, evidence));
    return answer.verdict === "SATISFIED" && !proven
      ? { ...answer, verdict: "UNVERIFIABLE", reason: "cited evidence does not exist", evidence: [] }
      : answer;
  });
}
