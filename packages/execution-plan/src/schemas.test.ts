import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as api from "./index.js";

const copies = [
  ["execution-blueprint", api.EXECUTION_BLUEPRINT_SCHEMA, "82309113af67c7cfd972a95345ac919a84a7b8bb962a6280219c7daf87d5e0ec"],
  ["plan-revision", api.PLAN_REVISION_SCHEMA, "780b67e1e7ac55ccbb50083154df64a000fc507c228aec1acf11e96e7b5ec206"],
  ["adaptive-workflow", api.ADAPTIVE_WORKFLOW_SCHEMA, "76bd514fdc500c3717d3b699121927832176ed5be4fea075e203bac580ee05d6"],
  ["context-pack", api.CONTEXT_PACK_SCHEMA, "c6d1ef113fd863861b747b578716ad8bdbdbf0fa7c6738416df580a0aeee5e18"],
  ["context-retrieval-plan", api.CONTEXT_RETRIEVAL_PLAN_SCHEMA, "acc5199dbc71bce876c199c7e03986ebe620b62b05563a4c2ce2f852ae2d0e52"],
  ["execution-step-handoff", api.EXECUTION_STEP_HANDOFF_SCHEMA, "d4c0d1aa9cae1fea2cdd2288ef4f88ee36c94779a909495dc64d672120da8cad"],
  ["capability-composition", api.CAPABILITY_COMPOSITION_SCHEMA, "fe4a718e05f6e2cb6dd0b2e77561d240444edecb537a698caae3f744cf83d7c0"],
  ["harness-capability-contract", api.HARNESS_CONTRACT_SCHEMA, "cafabe30bc44dbc0d3ce32b770cea3db9d0543fd31518ba1f686f6e6b16c8b39"]
] as const;

// Runs only where a Foundation checkout is available (JEV_FOUNDATION_DIR, or a
// sibling base-skills_klever directory).
const foundation =
  process.env.JEV_FOUNDATION_DIR ?? path.resolve(process.cwd(), "../../../base-skills_klever");
const available = existsSync(path.join(foundation, "schemas", "execution-blueprint.schema.json"));
const read = (...parts: string[]) => JSON.parse(readFileSync(path.join(foundation, ...parts), "utf8"));

describe("versioned Foundation schemas", () => {
  it.each(copies)("%s matches its pinned Foundation copy", (_name, copy, pin) => {
    expect(createHash("sha256").update(JSON.stringify(copy)).digest("hex")).toBe(pin);
  });

  it.skipIf(!available)("do not diverge from the Foundation checkout", () => {
    for (const [name, copy] of copies) {
      expect(copy).toEqual(read("schemas", `${name}.schema.json`));
    }
  });

  it.skipIf(!available)("accept the Foundation adaptive examples", () => {
    for (const [name, validate] of [
      ["execution-blueprint", api.validateBlueprint],
      ["plan-revision", api.validatePlanRevisionDocument],
      ["context-pack", api.validateContextPackDocument]
    ] as const) {
      const { payload } = read("examples", "adaptive", `${name}.json`);
      expect(validate(payload)).toEqual(payload);
    }
  });

  // The example pack includes "component source" without provenance (REQ-CTX-003).
  it.skipIf(!available)("flag the Foundation context-pack example's missing provenance", () => {
    const { payload } = read("examples", "adaptive", "context-pack.json");
    expect(() => api.validateContextPack(payload)).toThrow(/CONTEXT_PROVENANCE_REQUIRED/);
  });
});
