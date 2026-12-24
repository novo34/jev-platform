import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_MIGRATIONS_DIR } from "@jev/db";
import {
  CAPABILITY_PERMISSIONS, composeCapabilities, requiredCapabilities,
  validateCapabilityComposition, validateHarnessContract, type ExecutionBlueprintDocument
} from "./index.js";

const compose = (requested: string[], harnessCapabilities: string[], permissionCeiling: string[]) =>
  composeCapabilities({ taskId: "t", role: "developer", requested, harnessCapabilities, permissionCeiling });

describe("composeCapabilities", () => {
  it("grants only what the harness has, is declared and fits the ceiling", () => {
    const result = compose(["code_write", "code_write", "text"], ["code_write", "text"], ["code_write"]);
    expect(result.status).toBe("GRANTED");
    expect(validateCapabilityComposition(result.document)).toMatchObject(
      { granted_capabilities: ["code_write", "text"], denied_capabilities: [], permission_ceiling: ["code_write"] });
  });

  it("denies by default and tells UNSUPPORTED from BLOCKED", () => {
    expect(compose(["command_execute"], ["command_execute"], ["repo_read"])).toMatchObject(
      { status: "BLOCKED", document: { rationale: ["command_execute:permission_ceiling"] } });
    // Declared by the harness but with no permissions declared: stricter than Foundation's governance.py.
    for (const unknown of ["production_merge", "constructor", "__proto__"]) {
      expect(compose([unknown], [unknown], ["code_write"]), unknown).toMatchObject(
        { status: "BLOCKED", document: { rationale: [`${unknown}:undeclared_permissions`] } });
    }
    expect(compose(["browser", "code_write"], ["text"], [])).toMatchObject({
      status: "UNSUPPORTED",
      document: { denied_capabilities: ["browser", "code_write"],
        rationale: ["browser:harness_unsupported", "code_write:harness_unsupported"] }
    });
    expect(Object.keys(CAPABILITY_PERMISSIONS)).not.toContain("browser");
  });

  it("requires the step's capabilities and the blueprint's unclaimed ones", () => {
    const blueprint = {
      required_capabilities: ["code_write", "repo_read", "browser"],
      steps: [{ step_id: "a", capabilities: ["code_write"] }, { step_id: "b", capabilities: ["browser"] }]
    } as ExecutionBlueprintDocument;
    expect(requiredCapabilities(blueprint, "a")).toEqual(["code_write", "repo_read"]);
    expect(requiredCapabilities(blueprint, "b")).toEqual(["browser", "repo_read"]);
  });
});

const foundation =
  process.env.JEV_FOUNDATION_DIR ?? path.resolve(process.cwd(), "../../../base-skills_klever");

/** The seeded files are flat: scalars and lists of strings. */
function yaml(file: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  let list: string[] | undefined;
  for (const line of readFileSync(path.join(foundation, file), "utf8").split(/\r?\n/)) {
    const entry = /^  - (.*)$/.exec(line);
    const key = /^([a-z_]+):\s*(.*)$/.exec(line);
    const value = (text: string) => text === "true" ? true : text === "false" ? false : text.replace(/^"(.*)"$/, "$1");
    if (entry) list?.push(value(entry[1]!) as string);
    else if (key) result[key[1]!] = key[2] ? value(key[2]) : (list = []);
  }
  return result;
}

function seeds() {
  const sql = readFileSync(path.join(DEFAULT_MIGRATIONS_DIR, "0035_capability_composition.sql"), "utf8");
  const roles: Record<string, object> = {};
  for (const [, id, permissions, forbidden] of sql.matchAll(/\('([a-z]+)',\s+'(\[.*\])',\s+'(\[.*\])',/g)) {
    roles[id!] = { permissions: JSON.parse(permissions!), forbidden_actions: JSON.parse(forbidden!) };
  }
  const harnesses: Record<string, object> = {};
  const row = /\('([a-z-]+)', '([a-z0-9-]+)', \d+,\s+'(\[.*\])',\s+'(\[.*\])',\s+(\w+), (\w+), (\w+),/g;
  for (const [, harness, version, capabilities, limitations, browser, tools, structured] of sql.matchAll(row)) {
    harnesses[harness!] = {
      harness, version, capabilities: JSON.parse(capabilities!), limitations: JSON.parse(limitations!),
      supports_browser: browser === "TRUE", supports_tools: tools === "TRUE",
      supports_structured_output: structured === "TRUE"
    };
  }
  return { roles, harnesses };
}

describe("migration 0035 seeds", () => {
  it.skipIf(!existsSync(path.join(foundation, "harnesses")))("match the Foundation agents and harnesses", () => {
    const { roles, harnesses } = seeds();
    for (const name of ["architect", "developer", "integrator", "verifier"]) {
      const source = yaml(`agents/${name}.yaml`);
      expect(roles[name]).toEqual({ permissions: source.permissions, forbidden_actions: source.forbidden_actions });
    }
    expect(Object.keys(roles)).toHaveLength(4);
    for (const name of ["claude-code", "codex", "cursor"]) {
      expect(validateHarnessContract(harnesses[name])).toEqual(yaml(`harnesses/${name}.yaml`));
    }
    expect(Object.keys(harnesses)).toHaveLength(3);
  });
});
