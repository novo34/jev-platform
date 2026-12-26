import { describe, expect, it } from "vitest";
import { validateEditPlan } from "@jev/execution-plan";
import type { RepositoryTree } from "@jev/workspace";
import { HYGIENE_LIMITS, analyzeHygiene, isTemporaryArtifact, type HygieneInput } from "./hygiene.js";
import type { FileDiff } from "./verification-checks.js";

// PLT-048: every finding next to its clean version.
const tree = (files: Record<string, string>): RepositoryTree =>
  ({ names: Object.keys(files), contents: new Map(Object.entries(files)) });
const body = (name: string, extra = "") => [`export function ${name}(invoice) {`,
  ...Array.from({ length: 12 }, (_, i) => `  const step${i} = invoice.lines.map((line) => line.amount * ${i});`),
  `  return step0.concat(step11);${extra}`, "}", ""].join("\n");
const BASE = {
  "package.json": JSON.stringify({ dependencies: {} }),
  "src/invoice.ts": body("totals"),
  "src/use.ts": 'import { totals } from "./invoice.js";\nexport const run = totals;\n',
  "src/main.ts": 'import { run } from "./use.js";\nrun();\n'
};

/** The head is the base plus `change` (null deletes); the diff entries follow from it. */
function analyze(change: Record<string, string | null>, over: Partial<HygieneInput> = {}, base: Record<string, string> = BASE) {
  const head: Record<string, string> = { ...base };
  for (const [path, content] of Object.entries(change)) {
    if (content === null) delete head[path];
    else head[path] = content;
  }
  const entries = Object.entries(change).map(([path, content]) =>
    ({ path, status: content === null ? "D" : path in base ? "M" : "A", oldMode: "100644", newMode: "100644" }));
  const files: FileDiff[] = entries.map(({ path, status }) => ({ path, status, removed: new Map(), added: new Map(
    (change[path] ?? "").split("\n").filter((line) => !base[path]?.includes(line)).map((line, i) => [i + 1, [line, true]])) }));
  return analyzeHygiene({ base: tree(base), head: tree(head), entries, files, declared: {}, justified: new Set(), ...over });
}
const keys = (result: ReturnType<typeof analyze>) => result.blockers.map((key) => key.replace(/:[0-9a-f]{16}$/, ""));
const useIt = (path: string, name: string) => ({ "src/main.ts": `import { run } from "./use.js";\nimport { ${name} } from "./${path}.js";\nrun(${name});\n` });

describe("repository hygiene (PLT-048)", () => {
  it("is clean for a used change, with contract-shaped evidence", () => {
    const result = analyze({ "src/tax.ts": "export const tax = (amount) => amount * 0.21;\n", ...useIt("tax", "tax") });
    expect(result).toMatchObject({ status: "CLEAN", blockers: [] });
    expect(Object.keys(result.report!).sort()).toEqual(["classifications", "cleanup_debt_score", "dead_code_candidates",
      "generated_drift", "orphan_files", "stale_todos", "temporary_artifacts", "unused_dependencies"]);
    expect(Object.keys(result.cleanup!).sort()).toEqual(["added", "removed", "replaced", "residual_debt",
      "retained_for_compatibility", "temporary_created", "temporary_removed"]);
    expect(result.reuse).toEqual([expect.objectContaining({ proposed_surface: "src/tax.ts", decision: "CREATE_NEW", selected_candidate: null })]);
    expect(result.health).toMatchObject({ cleanup_debt_score: 0, baseline_cleanup_debt_score: 0 });
  });

  it("blocks temporary artifacts the task adds, not the ones it removes or the repository already had", () => {
    const result = analyze({ "debug.log": "x\n", "src/invoice.ts.bak": "x\n" });
    expect(keys(result)).toEqual(expect.arrayContaining(
      ["HYGIENE_TEMPORARY:debug.log", "HYGIENE_TEMPORARY:src/invoice.ts.bak", "HYGIENE_DEBT_REGRESSION"]));
    expect(analyze({ "old.tmp": null }, {}, { ...BASE, "old.tmp": "x" })).toMatchObject({ status: "CLEAN",
      cleanup: { temporary_removed: ["old.tmp"] } });
    expect(analyze({ "src/use.ts": `${BASE["src/use.ts"]}// touched\n` }, {}, { ...BASE, "old.tmp": "x" }).status).toBe("CLEAN");
    expect(["a/tmp/x.ts", "tmp/notes.md", "x_copy.php", "output.json"].every(isTemporaryArtifact)).toBe(true);
    expect(["src/template.ts", "src/copy.ts", "logger.ts"].some(isTemporaryArtifact)).toBe(false);
  });

  it("blocks an exact duplicate whatever the developer says", () => {
    const result = analyze({ "src/bill.ts": BASE["src/invoice.ts"], ...useIt("bill", "totals") },
      { declared: { reuse_decisions: [{ proposed_surface: "src/bill.ts", rationale: "another boundary" }] } });
    expect(keys(result)).toContain("HYGIENE_DUPLICATE:src/bill.ts == src/invoice.ts");
    expect(result.reuse![0]).toMatchObject({ decision: "BLOCK_DUPLICATE", selected_candidate: "src/invoice.ts" });
  });

  it("blocks a near copy until the developer says why it is a separate surface", () => {
    const change = { "src/bill.ts": body("totals", " // bill"), ...useIt("bill", "totals") };
    expect(keys(analyze(change))).toEqual(["HYGIENE_DUPLICATE:src/bill.ts ~ src/invoice.ts"]);
    const explained = analyze(change, { declared: { reuse_decisions: [{ proposed_surface: "src/bill.ts", rationale: "another boundary" }] } });
    expect(explained).toMatchObject({ status: "CLEAN", reuse: [{ decision: "CREATE_NEW", rationale: "another boundary" }] });
  });

  it("blocks a block of code copied into an existing file", () => {
    const result = analyze({ "src/use.ts": `${BASE["src/use.ts"]}${body("again")}run(again);\n` });
    expect(keys(result)).toEqual(["HYGIENE_DUPLICATE_BLOCK:src/use.ts == src/invoice.ts"]);
  });

  it("blocks a new surface nobody uses and a new unused dependency", () => {
    expect(keys(analyze({ "src/spare.ts": "export const spare = 1;\n" })))
      .toEqual(["HYGIENE_UNUSED_SURFACE:src/spare.ts", "HYGIENE_DEBT_REGRESSION"]);
    expect(keys(analyze({ "src/use.ts": `${BASE["src/use.ts"]}export const unused = 2;\n` })))
      .toEqual(["HYGIENE_UNUSED_SURFACE:src/use.ts#unused", "HYGIENE_DEBT_REGRESSION"]);
    const manifest = { "package.json": JSON.stringify({ dependencies: { leftpad: "1" } }) };
    expect(analyze(manifest)).toMatchObject({ status: "BLOCKED", report: { unused_dependencies: ["package.json#leftpad"] } });
    expect(analyze({ ...manifest, "src/use.ts": `import pad from "leftpad";\n${BASE["src/use.ts"]}pad(run);\n` }).status).toBe("CLEAN");
  });

  it("blocks replaced code left behind, unless it is removed or retained for a declared reason", () => {
    const replacement = { "src/totals2.ts": "export const fresh = (invoice) => invoice.total;\n",
      "src/use.ts": 'import { fresh } from "./totals2.js";\nexport const run = fresh;\n' };
    const left = analyze(replacement);
    expect(keys(left)).toEqual(["HYGIENE_ABANDONED:src/invoice.ts", "HYGIENE_DEBT_REGRESSION"]);
    expect(left.cleanup!.replaced).toEqual(["src/invoice.ts"]);
    expect(analyze({ ...replacement, "src/invoice.ts": null })).toMatchObject({ status: "CLEAN", cleanup: { removed: ["src/invoice.ts"] } });
    // A declared reason answers the cleanup finding; the higher debt still needs a person.
    const kept = analyze(replacement, { declared: { retained_for_compatibility: [{ item: "src/invoice.ts", reason: "old clients" }] } });
    expect(keys(kept)).toEqual(["HYGIENE_DEBT_REGRESSION"]);
    expect(kept.cleanup!.retained_for_compatibility).toEqual([{ item: "src/invoice.ts", reason: "old clients" }]);
  });

  it("reports dynamic, reflective and configured candidates for review without blocking or calling them dead", () => {
    const result = analyze({
      "src/plugins/pdf.ts": "export const pdf = 1;\n",
      "src/entity.ts": "@Entity()\nexport class Entity {}\n",
      "src/loaders/load.ts": 'export const load = (name) => import(name);\n',
      "src/loaders/csv.ts": "export const csv = 1;\n",
      ...useIt("loaders/load", "load")
    });
    expect(result).toMatchObject({ status: "CLEAN", report: { dead_code_candidates: [], orphan_files: [] } });
    expect(result.report!.classifications.filter((entry) => entry.classification === "POSSIBLY_DYNAMIC").map((entry) => entry.item))
      .toEqual(expect.arrayContaining(["src/plugins/pdf.ts", "src/entity.ts", "src/loaders/csv.ts"]));
    // Configuration that names a file is a reference.
    expect(analyze({ "src/spare.ts": "export const a = 1;\n", "jobs.json": '{"handler":"src/spare","fn":"a"}' }).status).toBe("CLEAN");
  });

  it("cannot regress the debt silently: an authorized key lifts exactly that regression", () => {
    const change = { "src/use.ts": `${BASE["src/use.ts"]}// TODO later\n` };
    const blocked = analyze(change);
    expect(blocked).toMatchObject({ status: "BLOCKED", health: { cleanup_debt_score: 1, baseline_cleanup_debt_score: 0 } });
    expect(analyze(change, { justified: new Set(blocked.blockers) })).toMatchObject({ status: "CLEAN", justified: blocked.blockers });
    // Another debt is another key.
    expect(analyze({ "src/use.ts": `${BASE["src/use.ts"]}// FIXME other\n` }, { justified: new Set(blocked.blockers) }).status).toBe("BLOCKED");
    // Paying debt off is always allowed.
    expect(analyze({ "src/use.ts": BASE["src/use.ts"] }, {}, { ...BASE, "src/use.ts": change["src/use.ts"] }).status).toBe("CLEAN");
  });

  it("is never clean over a limit", () => {
    const big = analyze({ "src/big.ts": "x".repeat(HYGIENE_LIMITS.maxFileBytes + 1) });
    expect(big).toEqual({ status: "NOT_EVALUATED", blockers: ["HYGIENE_NOT_EVALUATED:file_size"], justified: [] });
    const many = Object.fromEntries(Array.from({ length: HYGIENE_LIMITS.maxNewSurfaces + 1 }, (_, i) => [`src/n${i}.ts`, "1;\n"]));
    expect(analyze(many).blockers).toEqual(["HYGIENE_NOT_EVALUATED:new_surfaces"]);
    let time = 0;
    expect(analyze({}, { now: () => (time += HYGIENE_LIMITS.maxMillis) }).blockers).toEqual(["HYGIENE_NOT_EVALUATED:time"]);
    expect(analyze(many, { justified: new Set(["HYGIENE_NOT_EVALUATED:new_surfaces"]) }))
      .toMatchObject({ status: "NOT_EVALUATED", blockers: [] });
  });

  it("treats hostile names as data", () => {
    const result = analyze({ "src/__proto__.ts": "export const constructor = 1;\n", "src/(a+)+$\u202e.tmp": "x" });
    expect(result.status).toBe("BLOCKED");
    expect(result.blockers.join()).not.toMatch(/\u202e/);
  });

  it("accepts the developer's declarations in the edit plan and nothing else", () => {
    const policy = { authorizedResources: ["src"], riskClass: "R1" as const };
    const plan = { version: 1, edits: [{ op: "delete", path: "src/a.ts" }],
      reuse_decisions: [{ proposed_surface: "src/b.ts", rationale: "r" }], retained_for_compatibility: [{ item: "src/c.ts", reason: "r" }] };
    expect(validateEditPlan(plan, policy)).toEqual(plan);
    for (const bad of [{ reuse_decisions: [{ proposed_surface: "a" }] }, { retained_for_compatibility: "x" }, { other: [] },
      { reuse_decisions: [{ proposed_surface: "a", rationale: `key sk-${"a1B2".repeat(8)}` }] }]) {
      expect(() => validateEditPlan({ version: 1, edits: plan.edits, ...bad }, policy)).toThrow();
    }
  });
});
