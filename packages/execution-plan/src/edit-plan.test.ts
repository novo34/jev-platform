import { describe, expect, it } from "vitest";
import { access } from "node:fs/promises";
import { checkPath, MAX_EDIT_FILE_BYTES, MAX_EDITS, parseEditPlan, SELF_PROTECTED, type EditPlanError, type EditPolicy } from "./edit-plan.js";

const policy: EditPolicy = { authorizedResources: ["src", "docs/a.md", ".github", "package.json", "node_modules"], riskClass: "R1" };
const response = (...edits: unknown[]) => JSON.stringify({ version: 1, edits });
const create = (path: string, content = "x\n") => ({ op: "create", path, content });
const code = (text: string, over: Partial<EditPolicy> = {}) => {
  try { parseEditPlan(text, { ...policy, ...over }); } catch (error) { return (error as { code: string }).code; }
  return "accepted";
};

describe("parseEditPlan", () => {
  it("accepts create, replace and delete, keeping content byte for byte", () => {
    const content = "a \"quoted\" $(id) `x` \\ ñ 😀\r\n{\"k\":\"k\",\"k\":1}";
    const plan = parseEditPlan(` ${response(create("src/a b.ts", content), { op: "replace", path: "docs/a.md", content: "" }, { op: "delete", path: "src/old.ts" })}\n`, policy);
    expect(plan.edits.map((e) => e.op)).toEqual(["create", "replace", "delete"]);
    expect(plan.edits[0]).toEqual(create("src/a b.ts", content));
  });

  it.each([
    ["", "invalid_response"],
    [response(create("src/a.ts")).slice(0, -3), "invalid_response"],
    [`\`\`\`json\n${response(create("src/a.ts"))}\n\`\`\``, "invalid_response"],
    [`Here: ${response(create("src/a.ts"))}`, "invalid_response"],
    [response(create("src/a.ts")) + response(create("src/b.ts")), "invalid_response"],
    ['{"version":1,"edits":[],"edits":[{"op":"delete","path":"src/a"}]}', "ambiguous_response"],
    ['{"version":1,"edits":[{"op":"delete","path":"src/a","p\\u0061th":"src/b"}]}', "ambiguous_response"],
    ['{"version":1,"edits":[{"op":"delete","path":"src/a"}],"note":"x"}', "invalid_shape"],
    ['[1]', "invalid_shape"],
    ['null', "invalid_shape"],
    [JSON.stringify({ version: 2, edits: [create("src/a")] }), "invalid_shape"],
    [response({ op: "rename", path: "src/a", content: "" }), "invalid_shape"],
    [response({ op: "delete", path: "src/a", content: "" }), "invalid_shape"],
    [response({ op: "create", path: "src/a" }), "invalid_shape"],
    [response({ ...create("src/a"), mode: "755" }), "invalid_shape"],
    [response(create("src/a", "a\u0000")), "invalid_shape"],
    [response(create("src/a", "\ud800")), "invalid_shape"],
    [response(), "limit_exceeded"],
    [response(...Array.from({ length: MAX_EDITS + 1 }, (_, i) => create(`src/${i}`))), "limit_exceeded"],
    [response(create("src/a", "x".repeat(MAX_EDIT_FILE_BYTES + 1))), "limit_exceeded"],
    [response(...Array.from({ length: 5 }, (_, i) => create(`src/${i}`, "x".repeat(MAX_EDIT_FILE_BYTES)))), "limit_exceeded"]
  ])("rejects %#", (text, expected) => expect(code(text)).toBe(expected));

  it.each([
    "", ".", "/etc/passwd", "C:/x", "src/../x", "../src/a", "./src/a", "src//a", "src/a/", "src\\a", "src/a\n", "src/\u007f",
    "src/.g\u200cit/x", "src/a.", "src/a ", "src/a::$DATA", "src/*", "src/n\u0303", `src/${"a".repeat(256)}`
  ])("rejects the path %j", (path) => expect(code(response(create(path)))).toBe("invalid_path"));

  it.each([".git", ".git/config", "src/.GIT/hooks/x", "src/git~1/x", ".github/workflows/ci.yml", ".GitHub/Workflows/a", ".github/actions/a/action.yml", ".github/workflows"])(
    "protects %s", (path) => expect(code(response(create(path)))).toBe("protected_path"));

  it.each(["package.json", "src/Package.JSON", "src/package-lock.json", "src/.npmrc", "src/binding.gyp", "src/pnpm-lock.yaml", "node_modules/x/index.js", "src/.yarn/releases/y.cjs"])(
    "refuses execution configuration %s", (path) => expect(code(response(create(path)))).toBe("execution_config_forbidden"));

  it.each([["src/a", "src/a"], ["src/a", "src/A"], ["src/Dir/a", "src/dir/b"], ["src/a", "src/a/b"], ["src/a/b", "src/a"]])(
    "rejects the collision %s + %s", (a, b) => expect(code(response(create(a), create(b)))).toBe("path_collision"));

  it("stays inside the authorized resources", () => {
    for (const path of ["srcx/a", "docs/b.md", "Src/a", "README.md"]) expect(code(response(create(path)))).toBe("outside_authorized_resources");
    expect(code(response(create("src/a")), { authorizedResources: [] })).toBe("outside_authorized_resources");
    expect(code(response(create("src/a")), { authorizedResources: ["../x"] })).toBe("outside_authorized_resources");
  });

  it("only R0 and R1", () => {
    expect(code(response(create("src/a")), { riskClass: "R0" })).toBe("accepted");
    for (const riskClass of ["R2", "R3", "R4"] as const) expect(code(response(create("src/a")), { riskClass })).toBe("risk_not_allowed");
  });

  it("rejects credentials without echoing anything from the response", () => {
    const secret = `ghp_${"a1".repeat(15)}`;
    expect(() => parseEditPlan(response(create("src/a", `const t = "${secret}";`)), policy)).toThrowError(
      expect.objectContaining({ code: "credential_detected", message: expect.not.stringContaining("ghp_") }));
    for (const text of [`{"version":1,"${secret}`, response(create(`../${secret}`))]) {
      expect(() => parseEditPlan(text, policy)).toThrowError(expect.objectContaining({ message: expect.not.stringContaining(secret) }));
    }
  });
});

describe("JEV's own repositories (PLT-038)", () => {
  const verdict = (path: string, resources: string[], selfRepository = true) => {
    try {
      checkPath(path, resources, selfRepository);
      return "accepted";
    } catch (error) {
      return (error as EditPlanError).code;
    }
  };
  it.each([
    ["packages/db/security/provision-runtime-role.sql", "packages", "packages/db/security"],
    ["packages/db/migrations/0099_x.sql", "packages/db", "packages/db/migrations/0099_x.sql"],
    ["apps/api/src/run-credentials.ts", "apps", "apps/api/src/run-credentials.ts"],
    ["apps/worker/src/verifier-job.ts", "apps/worker/src", "apps/worker/src/verifier-job.ts"],
    ["packages/control/src/github-operations.ts", "packages/control", "packages/control/src/github-operations.ts"],
    ["packages/control/src/github-app.ts", "packages/control/src", "packages/control/src/github-app.ts"],
    ["packages/execution-plan/src/resources.ts", "packages/execution-plan/src", "packages/execution-plan/src/resources.ts"],
    ["packages/auth/src/service.ts", "packages", "packages/auth/src/service.ts"],
    ["apps/worker/src/staging-runner.ts", "apps/worker/src", "apps/worker/src/staging-runner.ts"],
    ["packages/work-orders/src/service.ts", "packages", "packages/work-orders/src"]
  ])("edits %s only when it is authorized by name", (path, parent, named) => {
    expect(verdict(path, [parent])).toBe("protected_path");
    expect(verdict(path, [parent, named])).toBe("accepted");
    expect(verdict(path, [parent], false)).toBe("accepted");
  });
  it("lists only files that exist, so a renamed gate is noticed", async () => {
    const root = new URL("../../../", import.meta.url);
    // `policies` belongs to the other own repository.
    for (const entry of SELF_PROTECTED.filter((item) => item !== "policies")) await expect(access(new URL(entry, root)), entry).resolves.toBeUndefined();
  });
  it("leaves the rest under the usual rule, keeps workflows closed and accepts R4 only here", () => {
    expect(verdict("apps/web/src/main.tsx", ["apps"])).toBe("accepted");
    expect(verdict(".github/workflows/ci.yml", [".github/workflows/ci.yml"])).toBe("protected_path");
    const edit = JSON.stringify({ version: 1, edits: [{ op: "create", path: "src/a.ts", content: "x" }] });
    expect(parseEditPlan(edit, { authorizedResources: ["src"], riskClass: "R4", selfRepository: true }).edits).toHaveLength(1);
  });
});

