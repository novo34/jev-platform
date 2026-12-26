// PLT-033: blocks the release while a critical or high finding is open. Only the owner's explicit
// acceptance, written in the register, lets one through. A missing or malformed register also fails.
import { readFileSync } from "node:fs";

const SEVERITIES = ["critical", "high", "medium", "low"];
const STATUSES = ["open", "fixed", "accepted"];
const file = process.argv[2] ?? "docs/security/findings.json";
const text = (value) => typeof value === "string" && value.trim() !== "";

const problems = [];
let findings = [];
try {
  findings = JSON.parse(readFileSync(file, "utf8")).findings;
  if (!Array.isArray(findings) || findings.length === 0) throw new Error('"findings" must be a non-empty array');
} catch (error) {
  problems.push(`${file}: ${error.message}`);
  findings = [];
}

const seen = new Set();
for (const [index, finding] of findings.entries()) {
  const name = finding?.id ?? `#${index}`;
  const missing = ["id", "title", "owner", "evidence"].filter((key) => !text(finding?.[key]));
  if (missing.length) problems.push(`${name}: missing ${missing.join(", ")}`);
  if (seen.has(name)) problems.push(`${name}: repeated id`);
  seen.add(name);
  if (!SEVERITIES.includes(finding?.severity)) problems.push(`${name}: severity must be one of ${SEVERITIES.join(", ")}`);
  if (!STATUSES.includes(finding?.status)) problems.push(`${name}: status must be one of ${STATUSES.join(", ")}`);
  const accepted = finding?.acceptance;
  if (finding?.status === "accepted" &&
      !(text(accepted?.by) && text(accepted?.reason) && /^\d{4}-\d{2}-\d{2}$/.test(accepted?.date ?? ""))) {
    problems.push(`${name}: accepted needs acceptance.by, acceptance.reason and acceptance.date (YYYY-MM-DD)`);
  }
  if (finding?.status === "open" && ["critical", "high"].includes(finding.severity)) {
    problems.push(`${name}: ${finding.severity} finding is open and blocks the release: ${finding.title}`);
  }
}

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`check-security-findings: ${findings.length} findings, none blocks the release`);
