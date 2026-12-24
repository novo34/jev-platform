import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EditPlan, EditPolicy, FileEdit } from "@jev/execution-plan";
import { APPLY_SCRIPT, FakeDockerCli, READ_SCRIPT, SpawnDockerCli, WorkspaceExecutor, parseDiffOutput } from "./index.js";

const SHA = "a".repeat(40);
const policy: EditPolicy = { authorizedResources: ["src"], riskClass: "R1" };
const content = "\"q\" 'q' $(id) `id` ${HOME} ñ\n";
const plan: EditPlan = { version: 1, edits: [{ op: "create", path: "src/$(id).txt", content }, { op: "delete", path: "src/old" }] };
const names = "A\0src/$(id).txt\0D\0src/old\0\0";
const checked = "\0\0\0src/$(id).txt\0.gitignore\x001\0node_modules/\0node_modules/\0END\0";
const diffOutput = `${names}${checked}diff --git a/x b/x\n`;

async function installed(diff = diffOutput, sha = SHA) {
  const fake = new FakeDockerCli();
  fake.when(["run"], (call) => ({
    stdout: call.args.includes("jev-clone-abc123") ? `${sha}\n` : call.args.includes("jev-git-abc123") ? diff : ""
  }));
  fake.when(["inspect"], { stdout: "{}" });
  const ws = await new WorkspaceExecutor({ docker: fake, idGenerator: () => "abc123" })
    .create({ taskId: "t", repoFullName: "acme/app", branch: "feat/x", token: "ghs_x" });
  await ws.install();
  return { fake, ws };
}

describe("applyEdits", () => {
  it("writes offline and unprivileged, with plan data only on stdin", async () => {
    const { fake, ws } = await installed();
    const result = await ws.applyEdits(plan, policy);
    expect(result).toEqual({
      baseSha: SHA, diff: "diff --git a/x b/x\n",
      files: [{ path: "src/$(id).txt", op: "create" }, { path: "src/old", op: "delete" }]
    });
    const apply = fake.callsMatching(["run", "--rm", "--name", "jev-edit-abc123"])[0]!;
    for (const flag of ["--network none", "--user 1000:1000", "--cap-drop ALL", "--security-opt no-new-privileges", "--read-only", "--pids-limit 256", "-v jev-ws-abc123:/workspace -w"]) {
      expect(apply.args.join(" ")).toContain(flag);
    }
    expect(JSON.parse(apply.stdin!)).toEqual({ edits: plan.edits });
    expect(JSON.stringify(fake.calls.map((c) => c.args))).not.toContain("$(id)");
    // stray processes are killed before anything is written
    // the diff reads the trusted objects and gets the created paths on stdin
    const diffCall = fake.callsMatching(["run", "--rm", "--name", "jev-git-abc123"])[0]!;
    expect(diffCall.args.join(" ")).toContain("-v jev-base-abc123:/base:ro");
    expect(diffCall.stdin).toBe("src/$(id).txt\0");
    const order = fake.calls.map((c) => c.args[0] === "restart" ? "restart" : c.args[3]);
    expect(order.indexOf("restart")).toBeLessThan(order.indexOf("jev-edit-abc123"));
    expect(fake.callsMatching(["volume", "rm"])).toHaveLength(0);
    await expect(ws.applyEdits(plan, policy)).rejects.toMatchObject({ code: "already_applied" });
    await ws.destroy();
  });

  it("requires install() and revalidates the plan before touching docker", async () => {
    const fake = new FakeDockerCli();
    const ws = await new WorkspaceExecutor({ docker: fake }).create({ taskId: "t", repoFullName: "acme/app", branch: "feat/x", token: "ghs_x" });
    await expect(ws.applyEdits(plan, policy)).rejects.toMatchObject({ code: "install_required" });
    const before = fake.calls.length;
    await expect(ws.applyEdits({ version: 1, edits: [{ op: "delete", path: ".git/config" }] }, policy)).rejects.toMatchObject({ code: "protected_path" });
    expect(fake.calls.length).toBe(before);
    await ws.destroy();
  });

  it.each([
    ["an extra file", `M\0package-lock.json\0${diffOutput}`, "diff_mismatch"],
    ["a missing file", `D\0src/old\0\0${checked}d`, "diff_mismatch"],
    ["another status", `M\0src/$(id).txt\0D\0src/old\0\0${checked}d`, "diff_mismatch"],
    ["an untracked file no base rule ignores", `${names}\0\0\0planted\0${checked}d`, "diff_mismatch"],
    ["a created file that is ignored", `${names}.gitignore\x001\0*.txt\0src/$(id).txt\0END\0d`, "diff_mismatch"],
    ["truncated output", `old\0\0${checked}d`, "diff_mismatch"],
    ["a huge diff", diffOutput + "x".repeat(1_000_001), "diff_too_large"]
  ])("destroys the workspace on %s", async (_name, diff, code) => {
    const { fake, ws } = await installed(diff);
    await expect(ws.applyEdits(plan, policy)).rejects.toMatchObject({ code });
    expect(fake.callsMatching(["volume", "rm"])).toHaveLength(1);
    await expect(ws.run("npm test")).rejects.toMatchObject({ code: "workspace_destroyed" });
  });

  it("destroys when the write is refused or the cloned commit is unknown", async () => {
    const refused = await installed();
    refused.fake.when(["run", "--rm", "--name", "jev-edit-abc123"], { exitCode: 3, stdout: "symlink" });
    await expect(refused.ws.applyEdits(plan, policy)).rejects.toMatchObject({ code: "apply_failed", message: expect.stringContaining("symlink") });
    expect(refused.fake.callsMatching(["volume", "rm"])).toHaveLength(1);

    const unknown = await installed(diffOutput, "not a sha");
    await expect(unknown.ws.applyEdits(plan, policy)).rejects.toMatchObject({ code: "apply_failed" });
    expect(unknown.fake.callsMatching(["run", "--rm", "--name", "jev-edit-abc123"])).toHaveLength(0);
  });

  it("reads an empty change list", () => {
    expect(parseDiffOutput("\0END\0")).toEqual({ changed: [], unignored: [], diff: "" });
  });
});

/** The script itself, run with the local Node over a temporary directory. */
describe("APPLY_SCRIPT", () => {
  let dir: string;
  let root: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "jev-apply-"));
    root = join(dir, "repo");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(dir, "outside"));
    writeFileSync(join(dir, "outside", "victim"), "safe");
    writeFileSync(join(root, "src", "old"), "old");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const apply = (...edits: FileEdit[]) =>
    spawnSync(process.execPath, ["-e", APPLY_SCRIPT, root], { input: JSON.stringify({ edits }), encoding: "utf8" });

  it("creates, replaces and deletes, breaking hard links", () => {
    linkSync(join(dir, "outside", "victim"), join(root, "src", "linked"));
    const done = apply(
      { op: "create", path: "src/new dir/$(id).txt", content }, { op: "delete", path: "src/old" },
      { op: "replace", path: "src/linked", content: "new" });
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(readFileSync(join(root, "src", "new dir", "$(id).txt"), "utf8")).toBe(content);
    expect(existsSync(join(root, "src", "old"))).toBe(false);
    expect(readFileSync(join(root, "src", "linked"), "utf8")).toBe("new");
    expect(readFileSync(join(dir, "outside", "victim"), "utf8")).toBe("safe");
  });

  it.each<[string, FileEdit]>([
    ["symlink", { op: "create", path: "src/link/x", content: "" }],
    ["symlink", { op: "replace", path: "src/link/victim", content: "pwned" }],
    ["symlink", { op: "delete", path: "src/link" }],
    ["case_collision", { op: "create", path: "src/OLD", content: "" }],
    ["case_collision", { op: "create", path: "SRC/x", content: "" }],
    ["already_exists", { op: "create", path: "src/old", content: "" }],
    ["not_a_file", { op: "replace", path: "src/none", content: "" }],
    ["not_a_file", { op: "delete", path: "src" }],
    ["not_a_directory", { op: "create", path: "src/old/x", content: "" }]
  ])("refuses with %s and writes nothing", (reason, edit) => {
    // A junction needs no privileges on Windows and is an ordinary symlink elsewhere.
    symlinkSync(join(dir, "outside"), join(root, "src", "link"), "junction");
    const done = apply({ op: "create", path: "src/first", content: "x" }, edit);
    expect([done.status, done.stdout]).toEqual([3, reason]);
    expect(existsSync(join(root, "src", "first"))).toBe(false);
    expect(readFileSync(join(dir, "outside", "victim"), "utf8")).toBe("safe");
  });
});

describe("READ_SCRIPT", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "jev-read-"));
    for (const folder of ["repo/src/node_modules", "repo/.git", "outside"]) mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, "outside", "secret"), "outside");
    writeFileSync(join(dir, "repo", ".git", "config"), "git");
    writeFileSync(join(dir, "repo", "src", "node_modules", "x.js"), "dep");
    writeFileSync(join(dir, "repo", "src", "a.txt"), "a ñ");
    writeFileSync(join(dir, "repo", "src", "b.bin"), Buffer.from([0, 1]));
    writeFileSync(join(dir, "repo", "src", "c.txt"), "x".repeat(11));
    writeFileSync(join(dir, "repo", "src", "d.txt"), "d");
    symlinkSync(join(dir, "outside"), join(dir, "repo", "src", "link"), "junction");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reads only text under the resources, within the limits and never through a symlink", () => {
    const done = spawnSync(process.execPath, ["-e", READ_SCRIPT, join(dir, "repo")], {
      input: JSON.stringify({ resources: ["src", "src/link/secret", ".git", "src/missing"], maxFiles: 1, maxFileBytes: 10, maxTotalBytes: 100 }),
      encoding: "utf8"
    });
    expect(JSON.parse(done.stdout)).toEqual({
      files: [{ path: "src/a.txt", content: "a ñ" }],
      omitted: [{ path: "src/b.bin", reason: "file_limit" }, { path: "src/c.txt", reason: "file_limit" },
        { path: "src/d.txt", reason: "file_limit" }, { path: "src/link", reason: "symlink" },
        { path: "src/link/secret", reason: "symlink" }]
    });
    const bySize = spawnSync(process.execPath, ["-e", READ_SCRIPT, join(dir, "repo")], {
      input: JSON.stringify({ resources: ["src"], maxFiles: 9, maxFileBytes: 10, maxTotalBytes: 4 }), encoding: "utf8"
    });
    expect(JSON.parse(bySize.stdout).omitted.map((o: { reason: string }) => o.reason)).toEqual(["total_limit", "too_large", "total_limit", "symlink"]);
  });

  it("runs offline over a read-only volume and only before install()", async () => {
    const fake = new FakeDockerCli();
    fake.when(["run"], (call) => ({ stdout: call.args.includes(READ_SCRIPT) ? '{"files":[],"omitted":[]}' : "" }));
    fake.when(["inspect"], { stdout: "{}" });
    const ws = await new WorkspaceExecutor({ docker: fake, idGenerator: () => "abc123" })
      .create({ taskId: "t", repoFullName: "acme/app", branch: "feat/x", token: "ghs_x" });
    await ws.readFiles(["src"], { maxFiles: 1, maxFileBytes: 1, maxTotalBytes: 1 });
    const call = fake.calls.find((c) => c.args.includes(READ_SCRIPT))!;
    for (const flag of ["--network none", "--user 1000:1000", "--read-only", "-v jev-ws-abc123:/workspace:ro"]) {
      expect(call.args.join(" ")).toContain(flag);
    }
    await ws.install();
    await expect(ws.readFiles(["src"], { maxFiles: 1, maxFileBytes: 1, maxTotalBytes: 1 }))
      .rejects.toMatchObject({ code: "already_installed" });
    await ws.destroy();
  });
});

describe("SpawnDockerCli output", () => {
  it("keeps a multibyte character split between chunks", async () => {
    const script = 'process.stdout.write(Buffer.from([0xc3])); setTimeout(() => process.stdout.write(Buffer.from([0xb1])), 100)';
    const result = await new SpawnDockerCli({ binary: process.execPath }).run(["-e", script], { timeoutMs: 10_000 });
    expect(result.stdout).toBe("ñ");
  });
});
