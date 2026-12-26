import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { HygieneDeclarations } from "@jev/execution-plan";
import type { DiffEntry, RepositoryTree } from "@jev/workspace";
import type { FileDiff } from "./verification-checks.js";

// PLT-048: deterministic hygiene, reuse and cleanup debt of one task diff (Foundation contracts
// hygiene-report, reuse-decision, cleanup-evidence and repository-health; skills 91 and 92).
// Names and contents are hostile data: they are only compared and counted, nothing is executed or
// resolved on the host, and nothing is ever deleted. Over a limit the result is NOT_EVALUATED, never clean.

export const HYGIENE_LIMITS = Object.freeze({
  maxNames: 20_000,
  maxFileBytes: 500_000,
  maxNewSurfaces: 200,
  maxTodos: 2_000,
  maxMillis: 30_000,
  /** contract: agents_runtime/hygiene.py and scripts/validate_repository_hygiene.py */
  strongSimilarity: 0.85,
  minDuplicateBytes: 240,
  /** Consecutive meaningful added lines that make a copied block. */
  blockLines: 10
});

const CODE = /\.(tsx?|[cm]?jsx?|py|php|vue|svelte)$/i;
const SCRIPT_LIKE = /\.(tsx?|[cm]?jsx?|vue|svelte)$/i;
const TEST_FILE = /(^|\/)(__tests__|__mocks__|tests?|e2e|(test-)?fixtures)\/|[._](test|spec)\.\w+$|(^|\/)(test_[^/]*|conftest)\.py$/i;
/** Loaded by convention or configuration: static references prove nothing about them. */
const CONVENTION = /(^|\/)(migrations?|seeds?|routes?|pages|api|app|plugins?|commands?|controllers?|handlers?|listeners|middlewares?|providers|models|jobs|hooks|public|scripts|bin|config|locales)\/|(^|\/)(index|main|server|cli|app|setup|bootstrap|worker|artisan|manage|__init__|__main__)\.\w+$|\.(config|d|stories|setup)\.[cm]?[jt]sx?$|(^|\/)\.[^/]+$/i;
const DYNAMIC_LOAD = /\bimport\s*\(\s*[^"'\s)]|\brequire\s*\(\s*[^"'\s)]|\breaddir(Sync)?\s*\(|\bimport\.meta\.glob\b|\bglob(Sync)?\s*\(|\bgetattr\s*\(|\bimportlib\b|\b__import__\b|\bcall_user_func|\bReflect\.|\bnew\s+\$\w|\bspl_autoload_register\b/;
const DECORATED = /^[ \t]*@[A-Za-z_][\w.]*(\(|[ \t\r]*$)/m;
const GENERATED = /@generated|DO NOT EDIT|auto-generated/i;
/** A marker counts only when it opens a comment: the same word is also an ordinary status value. */
const TODO = /(\/\/|\/\*|<!--|#|^[ \t]*\*)[ \t]*@?(TODO|FIXME)\b/;

// contract: agents_runtime/hygiene.py detect_temporary_artifacts
const TEMP_NAMES = new Set(["debug.txt", "debug.log", "tmp.json", "output.json", "test123.php"]);
export function isTemporaryArtifact(path: string): boolean {
  const lower = path.toLowerCase();
  const name = posix.basename(lower);
  return TEMP_NAMES.has(name) || /\.(tmp|temp|bak|backup|old|orig|log)$/.test(name) ||
    /\/(tmp|temp|debug|scratch)\//.test(`/${lower}`) || /[_-](copy|backup)\./.test(name);
}

export interface ReuseDecision {
  proposed_surface: string; candidates: string[]; similarity_evidence: string[];
  decision: "REUSE" | "EXTEND" | "CREATE_NEW" | "BLOCK_DUPLICATE"; selected_candidate: string | null; rationale: string;
}
type Classification = "SAFE_TO_DELETE" | "LIKELY_DEAD" | "POSSIBLY_DYNAMIC" | "GENERATED_REQUIRED" | "TEST_ARTIFACT" | "UNKNOWN";
export interface HygieneResult {
  status: "CLEAN" | "BLOCKED" | "NOT_EVALUATED";
  /** Keys that still block; an authorized person justifies one key at a time. */
  blockers: string[];
  justified: string[];
  report?: {
    dead_code_candidates: string[]; orphan_files: string[]; temporary_artifacts: string[]; unused_dependencies: string[];
    stale_todos: string[]; generated_drift: string[];
    classifications: Array<{ item: string; classification: Classification; evidence: string[] }>; cleanup_debt_score: number;
  };
  reuse?: ReuseDecision[];
  cleanup?: {
    added: string[]; replaced: string[]; removed: string[]; retained_for_compatibility: Array<{ item: string; reason: string }>;
    temporary_created: string[]; temporary_removed: string[]; residual_debt: string[];
  };
  health?: {
    dead_code_candidates: number; duplicate_blocks: number; orphan_files: number; temporary_artifacts: number;
    unused_dependencies: number; stale_todos: number; generated_drift: number;
    cleanup_debt_score: number; baseline_cleanup_debt_score: number;
  };
}

class OverLimit extends Error {}

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const meaningful = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
const stemOf = (path: string) => {
  const name = posix.basename(path).replace(/(\.d)?\.\w+$/, "");
  return name === "index" || name === "__init__" ? posix.basename(posix.dirname(path)) : name;
};
/** A key or item can end up in a reason, a prompt and a page: bounded and without control characters. */
const clip = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, "?").slice(0, 300);

function shingles(content: string): Set<string> {
  const tokens = content.match(/\w+|[^\w\s]/g) ?? [];
  const found = new Set<string>();
  for (let i = 0; i + 5 <= tokens.length; i++) found.add(tokens.slice(i, i + 5).join(" "));
  return found;
}

function similarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size || Math.min(a.size, b.size) / Math.max(a.size, b.size) < 0.3) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared++;
  return shared / (a.size + b.size - shared);
}

interface Snapshot {
  /** Debt identities: `kind:detail`. */
  debt: Set<string>;
  dynamic: Map<string, string>;
}

/** The mechanical cleanup debt of one revision; computed the same way for the base and the head. */
function snapshot(tree: RepositoryTree, check: () => void): Snapshot {
  const debt = new Set<string>();
  const dynamic = new Map<string, string>();
  const words = new Map<string, number>();
  /** Last segment of a quoted path or module name -> files that write it. */
  const mentioned = new Map<string, Set<string>>();
  const mention = (name: string, from: string) => {
    let found = mentioned.get(name);
    if (!found) mentioned.set(name, found = new Set());
    found.add(from);
  };
  const loaders: Array<{ dir: string; content: string }> = [];
  const code = [...tree.contents].filter(([path]) => CODE.test(path));
  for (const [path, content] of tree.contents) {
    check();
    for (const word of content.match(/[A-Za-z_$][\w$]*/g) ?? []) words.set(word, (words.get(word) ?? 0) + 1);
    for (const [, , literal] of content.matchAll(/(["'`])((?:(?!\1)[^\n]){1,300})\1/g)) {
      const last = literal!.split("/").at(-1)!;
      mention(last, path);
      mention(last.replace(/\.\w+$/, ""), path);
    }
    // Python and PHP name modules without quotes.
    for (const [, name] of content.matchAll(/^[ \t]*(?:from|import|use)[ \t]+([\w.\\]+)/gm)) {
      for (const part of name!.split(/[.\\]/)) mention(part, path);
    }
    if (CODE.test(path) && DYNAMIC_LOAD.test(content)) loaders.push({ dir: posix.dirname(path), content });
  }

  /** Why a lack of static references would not prove `path` dead. */
  const why = (path: string, content: string): string | undefined => {
    if (CONVENTION.test(path)) return "loaded_by_convention_or_configuration";
    if (DECORATED.test(content)) return "decorator_registration";
    const dir = posix.dirname(path);
    const base = posix.basename(dir);
    return loaders.some((loader) => loader.dir === dir || (loader.dir !== "." && dir.startsWith(`${loader.dir}/`)) ||
      (base !== "." && new RegExp(`["'\`/]${base.replace(/[^\w-]/g, "\\$&")}["'\`/]`).test(loader.content)))
      ? "dynamic_loading_in_reach" : undefined;
  };

  const duplicates = new Map<string, string[]>();
  for (const [path, content] of code) {
    check();
    if (TEST_FILE.test(path)) continue;
    const normalized = meaningful(content).join("\n");
    if (Buffer.byteLength(content) >= HYGIENE_LIMITS.minDuplicateBytes) {
      const digest = sha(posix.extname(path).toLowerCase() + normalized);
      duplicates.set(digest, [...duplicates.get(digest) ?? [], path]);
    }
    const reason = why(path, content);
    const stem = stemOf(path);
    if (![...mentioned.get(stem) ?? []].some((from) => from !== path)) {
      if (reason) dynamic.set(path, reason);
      else debt.add(`orphan:${path}`);
      continue;
    }
    const declared = SCRIPT_LIKE.test(path)
      ? content.matchAll(/^export[ \t]+(?:declare[ \t]+)?(?:abstract[ \t]+)?(?:async[ \t]+)?(?:function\*?|class|const|let|var|interface|type|enum)[ \t]+([A-Za-z_$][\w$]*)/gm)
      : content.matchAll(/^(?:async[ \t]+)?(?:def|class|function)[ \t]+([A-Za-z_]\w*)/gm);
    for (const [, name] of declared) {
      if ((words.get(name!) ?? 0) > 1) continue;
      if (reason) dynamic.set(`${path}#${name}`, reason);
      else debt.add(`dead:${path}#${name}`);
    }
  }
  for (const [digest, paths] of duplicates) if (paths.length > 1) debt.add(`duplicate:${digest}`);

  for (const name of tree.names) if (isTemporaryArtifact(name)) debt.add(`temporary:${name}`);

  for (const [path, content] of tree.contents) {
    check();
    for (const line of CODE.test(path) && !TEST_FILE.test(path) ? content.split("\n") : []) {
      if (TODO.test(line)) debt.add(`todo:${path}:${sha(line.trim())}`);
    }
    if (posix.basename(path) !== "package.json") continue;
    let manifest: { dependencies?: Record<string, unknown> };
    try { manifest = JSON.parse(content) ?? {}; } catch { continue; }
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith("@types/")) continue;
      const used = [...tree.contents].some(([other, text]) => posix.basename(other) !== "package.json"
        ? text.includes(dependency)
        : text.split(dependency).length > (other === path ? 2 : 1));
      if (!used) debt.add(`dependency:${path}#${dependency}`);
    }
    check();
  }
  return { debt, dynamic };
}

export interface HygieneInput {
  base: RepositoryTree;
  head: RepositoryTree;
  entries: DiffEntry[];
  files: FileDiff[];
  /** What the developer declared: untrusted text, it only answers reuse and retention questions. */
  declared: HygieneDeclarations;
  /** Keys an authorized person justified. */
  justified: ReadonlySet<string>;
  now?: () => number;
}

export function notEvaluated(limit: string, justified: ReadonlySet<string>): HygieneResult {
  const key = `HYGIENE_NOT_EVALUATED:${limit}`;
  const lifted = justified.has(key);
  return { status: "NOT_EVALUATED", blockers: lifted ? [] : [key], justified: lifted ? [key] : [] };
}

export function analyzeHygiene(input: HygieneInput): HygieneResult {
  try {
    return analyze(input);
  } catch (error) {
    if (!(error instanceof OverLimit)) throw error;
    return notEvaluated(error.message, input.justified);
  }
}

function analyze({ base, head, entries, files, declared, justified, now = Date.now }: HygieneInput): HygieneResult {
  const deadline = now() + HYGIENE_LIMITS.maxMillis;
  const check = () => { if (now() > deadline) throw new OverLimit("time"); };
  for (const tree of [base, head]) {
    if (tree.names.length > HYGIENE_LIMITS.maxNames) throw new OverLimit("file_count");
    for (const content of tree.contents.values()) {
      if (Buffer.byteLength(content) > HYGIENE_LIMITS.maxFileBytes) throw new OverLimit("file_size");
    }
  }
  const before = snapshot(base, check);
  const after = snapshot(head, check);
  const newItems = [...after.debt].filter((item) => !before.debt.has(item)).sort();

  const inBase = new Set(base.names);
  const added = entries.filter((entry) => entry.status === "A").map((entry) => entry.path);
  const removed = entries.filter((entry) => entry.status === "D").map((entry) => entry.path);
  const rationales = new Map((declared.reuse_decisions ?? []).map((entry) => [entry.proposed_surface, entry.rationale]));
  const retained = new Map((declared.retained_for_compatibility ?? []).map((entry) => [entry.item, entry.reason]));
  const found: string[] = [];
  const block = (kind: string, item: string) => found.push(clip(`HYGIENE_${kind}:${item}`));
  const classifications = new Map<string, { classification: Classification; evidence: string[] }>();
  const classify = (item: string, classification: Classification, ...evidence: string[]) =>
    classifications.set(clip(item), { classification, evidence });

  const temporaries = added.filter(isTemporaryArtifact);
  for (const path of temporaries) {
    block("TEMPORARY", path);
    classify(path, TEST_FILE.test(path) ? "TEST_ARTIFACT" : "UNKNOWN", "temporary_name_added_by_task");
  }

  // Reuse: every new code file is a proposed surface, compared with everything that already existed.
  const surfaces = added.filter((path) => CODE.test(path) && !TEST_FILE.test(path) && head.contents.has(path));
  if (surfaces.length > HYGIENE_LIMITS.maxNewSurfaces) throw new OverLimit("new_surfaces");
  const existing = [...head.contents].filter(([path]) => CODE.test(path) && !TEST_FILE.test(path) && inBase.has(path))
    .map(([path, content]) => ({ path, shingles: shingles(content), text: meaningful(content).join("\n") }));
  const reuse = surfaces.map((path): ReuseDecision => {
    check();
    const content = head.contents.get(path)!;
    const own = shingles(content);
    const text = meaningful(content).join("\n");
    const exact = (other: { path: string; text: string }) => Buffer.byteLength(content) >= HYGIENE_LIMITS.minDuplicateBytes &&
      posix.extname(other.path) === posix.extname(path) && other.text === text;
    const ranked = existing.map((other) => ({ ...other, score: exact(other) ? 1 : similarity(own, other.shingles) }))
      .filter((other) => other.score >= 0.3).sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1)).slice(0, 5);
    const base_ = { proposed_surface: clip(path), candidates: ranked.map((other) => clip(other.path)),
      similarity_evidence: ranked.map((other) => clip(`${other.path}:${other.score.toFixed(3)}`)) };
    const best = ranked[0];
    const rationale = rationales.get(path);
    if (best && exact(best)) {
      block("DUPLICATE", `${path} == ${best.path}`);
      return { ...base_, decision: "BLOCK_DUPLICATE", selected_candidate: clip(best.path), rationale: "exact_duplicate_of_existing_file" };
    }
    if (best && best.score >= HYGIENE_LIMITS.strongSimilarity) {
      if (rationale) return { ...base_, decision: "CREATE_NEW", selected_candidate: null, rationale };
      block("DUPLICATE", `${path} ~ ${best.path}`);
      return { ...base_, decision: "BLOCK_DUPLICATE", selected_candidate: clip(best.path),
        rationale: "strong_equivalent_candidate_requires_reuse_or_explicit_rationale" };
    }
    return best
      ? { ...base_, decision: "EXTEND", selected_candidate: clip(best.path), rationale: rationale ?? "existing_candidate_preferred_for_review" }
      : { ...base_, decision: "CREATE_NEW", selected_candidate: null, rationale: rationale ?? "no_existing_candidate_found" };
  });

  // A block of added lines that already exists elsewhere.
  const windows = new Map<string, string>();
  const size = HYGIENE_LIMITS.blockLines;
  const noise = /^(import\b|export\s+(\*|\{)|use\s|from\s|[\W_]*$|\*|\/\/)/;
  const solid = (lines: string[]) => lines.map((line) => line.trim()).filter((line) => !noise.test(line));
  for (const file of files.filter((entry) => CODE.test(entry.path) && !TEST_FILE.test(entry.path) && entry.status !== "A")) {
    const lines = solid([...file.added.values()].filter(([, changed]) => changed).map(([text]) => text));
    for (let i = 0; i + size <= lines.length; i++) windows.set(lines.slice(i, i + size).join("\n"), file.path);
  }
  if (windows.size) {
    const copied = new Set<string>();
    for (const [path, content] of head.contents) {
      if (!CODE.test(path) || TEST_FILE.test(path)) continue;
      check();
      const lines = solid(content.split("\n"));
      const seen = new Set<string>();
      for (let i = 0; i + size <= lines.length; i++) {
        const window = lines.slice(i, i + size).join("\n");
        const target = windows.get(window);
        // In its own file the added block itself is one occurrence.
        if (target && !rationales.has(target) && (target !== path || seen.has(window))) copied.add(`${target} == ${path}`);
        seen.add(window);
      }
    }
    for (const pair of [...copied].slice(0, 20)) block("DUPLICATE_BLOCK", pair);
  }

  // New mechanical debt: what a new surface leaves unused and what the change left without callers.
  const abandoned: string[] = [];
  for (const item of newItems) {
    const [kind, ...rest] = item.split(":");
    if (kind !== "orphan" && kind !== "dead") continue;
    const name = rest.join(":");
    const path = name.split("#")[0]!;
    // A symbol or file that already existed lost its last reference; otherwise it was born unused.
    const symbol = name.split("#")[1];
    const existed = inBase.has(path) && (!symbol || new RegExp(`\\b${symbol.replace(/\$/g, "\\$")}\\b`).test(base.contents.get(path) ?? ""));
    classify(name, "LIKELY_DEAD", "no_static_reference");
    if (existed) {
      abandoned.push(name);
      if (!retained.has(name)) block("ABANDONED", name);
    } else block("UNUSED_SURFACE", name);
  }
  for (const [item, reason] of after.dynamic) {
    if (!before.dynamic.has(item)) classify(item, "POSSIBLY_DYNAMIC", reason, "pending_review");
  }
  for (const entry of entries) {
    if (entry.status !== "D" && GENERATED.test((head.contents.get(entry.path) ?? "").slice(0, 2000))) {
      classify(entry.path, "GENERATED_REQUIRED", entry.status === "M" ? "generated_file_edited_in_diff" : "generated_file_added");
    }
  }
  if (after.debt.size > before.debt.size) block("DEBT_REGRESSION", sha(newItems.join("\n")));

  const of = (debt: Set<string>, kind: string) => [...debt].filter((item) => item.startsWith(`${kind}:`))
    .map((item) => clip(item.slice(kind.length + 1))).sort().slice(0, HYGIENE_LIMITS.maxTodos);
  const report = {
    dead_code_candidates: of(after.debt, "dead"),
    orphan_files: of(after.debt, "orphan"),
    temporary_artifacts: of(after.debt, "temporary"),
    unused_dependencies: of(after.debt, "dependency"),
    stale_todos: of(after.debt, "todo"),
    generated_drift: entries.filter((entry) => entry.status === "M" && GENERATED.test((base.contents.get(entry.path) ?? "").slice(0, 2000)))
      .map((entry) => clip(entry.path)),
    classifications: [...classifications].slice(0, 500).map(([item, value]) => ({ item, ...value })),
    cleanup_debt_score: after.debt.size
  };
  const blockers = found.filter((key) => !justified.has(key));
  return {
    status: blockers.length ? "BLOCKED" : "CLEAN",
    blockers: [...new Set(blockers)].slice(0, 50),
    justified: found.filter((key) => justified.has(key)),
    report,
    reuse,
    cleanup: {
      added: added.map(clip), removed: removed.map(clip),
      replaced: [...abandoned, ...removed].map(clip),
      retained_for_compatibility: abandoned.filter((item) => retained.has(item)).map((item) => ({ item: clip(item), reason: retained.get(item)! })),
      temporary_created: temporaries.map(clip), temporary_removed: removed.filter(isTemporaryArtifact).map(clip),
      residual_debt: newItems.map(clip).slice(0, 200)
    },
    health: {
      dead_code_candidates: report.dead_code_candidates.length,
      duplicate_blocks: of(after.debt, "duplicate").length,
      orphan_files: report.orphan_files.length,
      temporary_artifacts: report.temporary_artifacts.length,
      unused_dependencies: report.unused_dependencies.length,
      stale_todos: report.stale_todos.length,
      generated_drift: report.generated_drift.length,
      cleanup_debt_score: after.debt.size,
      baseline_cleanup_debt_score: before.debt.size
    }
  };
}
