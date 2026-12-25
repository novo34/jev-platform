// PLT-032: fails when a tracked file holds a real-looking provider, GitHub or cloud credential,
// a private key, or an env file. Prints file and line, never the value.
// shortcut: tracked files only (not history) and *.test.ts is skipped because it holds fake
// tokens; use a dedicated scanner if that stops being enough.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const SHAPES = /-----BEGIN [A-Z ]*PRIVATE KEY-----\r?\n[A-Za-z0-9+/]{20}|\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{30,}|AKIA[0-9A-Z]{16}\b)/g;
assert.equal(`x ${"ghp_" + "a".repeat(36)}`.match(SHAPES)?.length, 1);
assert.equal("sk-short".match(SHAPES), null);

const findings = [];
for (const file of execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean)) {
  if (/(^|\/)\.env(\..+)?$/.test(file) && !file.endsWith(".env.example")) findings.push(`${file}: env file`);
  if (file.endsWith(".test.ts")) continue;
  let text;
  try { text = readFileSync(file, "utf8"); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
  for (const match of text.matchAll(SHAPES)) findings.push(`${file}:${text.slice(0, match.index).split("\n").length}`);
}
if (findings.length) {
  console.error(`Possible versioned secrets:\n${findings.join("\n")}`);
  process.exit(1);
}
console.log("check-secrets: no versioned secrets found");
