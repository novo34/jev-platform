import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "check-security-findings.mjs");
const dir = mkdtempSync(path.join(tmpdir(), "jev-findings-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const finding = (extra = {}) => ({ id: "F-1", title: "t", severity: "high", status: "open", owner: "o", evidence: "e", ...extra });
const run = (content) => {
  const file = path.join(dir, "findings.json");
  if (content === undefined) rmSync(file, { force: true });
  else writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return spawnSync(process.execPath, [script, file], { encoding: "utf8" });
};
const acceptance = { by: "owner", date: "2026-01-01", reason: "r" };

test("blocks open critical and high findings", () => {
  for (const severity of ["critical", "high"]) {
    const result = run({ findings: [finding({ severity })] });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /blocks the release/);
  }
});

test("lets through fixed, explicitly accepted and lower severity findings", () => {
  for (const extra of [{ status: "fixed" }, { status: "accepted", acceptance }, { severity: "medium" }, { severity: "low" }]) {
    assert.equal(run({ findings: [finding(extra)] }).status, 0, JSON.stringify(extra));
  }
});

test("fails on a missing or malformed register", () => {
  for (const content of [undefined, "not json", {}, { findings: [] }, { findings: [null] },
    { findings: [finding({ severity: "High", status: "fixed" })] },
    { findings: [finding({ status: "mitigated" })] },
    { findings: [finding({ status: "accepted" })] },
    { findings: [finding({ status: "accepted", acceptance: { ...acceptance, date: "soon" } })] },
    { findings: [finding({ status: "fixed", evidence: "" })] },
    { findings: [finding({ status: "fixed" }), finding({ status: "fixed" })] }]) {
    assert.equal(run(content).status, 1, JSON.stringify(content));
  }
});

test("the versioned register is well formed", () => {
  const register = JSON.parse(readFileSync(path.join(here, "..", "docs", "security", "findings.json"), "utf8"));
  // Open blockers are the gate's business; here they are closed so that only the format is judged.
  const closed = register.findings.map((entry) => entry.status === "open" ? { ...entry, status: "fixed" } : entry);
  assert.equal(run({ findings: closed }).status, 0);
});
