import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_GIT_IMAGE, DEFAULT_IMAGE, SpawnDockerCli, WorkspaceExecutor, type Workspace, type WorkspaceSpec } from "./index.js";

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const orphans = () => ({
  containers: docker("ps", "-a", "--filter", "label=jev.workspace", "--format", "{{.ID}}"),
  volumes: docker("volume", "ls", "-q", "--filter", "label=jev.workspace")
});

const PNPM_LOCK = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      fixture-bin:
        specifier: file:./bin
        version: file:bin

packages:

  fixture-bin@file:bin:
    resolution: {directory: bin, type: directory}
    hasBin: true

snapshots:

  fixture-bin@file:bin: {}
`;

// Opt-in: needs a real Docker daemon. Enabled in CI with JEV_DOCKER_TESTS=1.
describe.skipIf(process.env.JEV_DOCKER_TESTS !== "1")("docker workspace (real daemon)", () => {
  let source: string;
  let executor: WorkspaceExecutor;
  const spec = (over: Partial<WorkspaceSpec> = {}): WorkspaceSpec =>
    ({ taskId: "it-task", repoFullName: "local/repo", branch: "feat/it", token: "ghs_notused0000000000", ...over });

  beforeAll(() => {
    docker("pull", DEFAULT_IMAGE);
    docker("pull", DEFAULT_GIT_IMAGE);
    source = mkdtempSync(join(tmpdir(), "jev-ws-src-"));
    // The clone helper reads it as root; keep it world-readable regardless of the runner umask.
    chmodSync(source, 0o755);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: source, stdio: "pipe" });
    git("init", "-q", "-b", "feat/it");
    // Minimal project without dependencies: `npm ci` needs no registry access.
    writeFileSync(join(source, "package.json"), JSON.stringify({
      name: "fixture", version: "1.0.0", private: true, scripts: { test: "node -e \"process.exit(0)\"" }
    }));
    writeFileSync(join(source, "package-lock.json"), JSON.stringify({
      name: "fixture", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "fixture", version: "1.0.0" } }
    }));
    mkdirSync(join(source, "src"));
    writeFileSync(join(source, "src", "old.txt"), "old\n");
    writeFileSync(join(source, "src", "keep.txt"), "before\n");
    writeFileSync(join(source, ".gitignore"), "node_modules/\nbuild/\n*.log\n");
    git("add", "-A");
    // A hostile symlink committed to the repository, without needing symlink support on this OS.
    const target = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: source, input: "/tmp" }).toString().trim();
    git("update-index", "--add", "--cacheinfo", `120000,${target},src/escape`);
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
    executor = new WorkspaceExecutor({
      docker: new SpawnDockerCli(), unsafeLocalCloneSourceForTests: { hostDir: source }
    });
  }, 300_000);

  afterAll(async () => {
    await executor?.sweepOrphans();
    if (source) rmSync(source, { recursive: true, force: true });
  }, 120_000);

  it("isolates, limits, rejects and cleans up", async () => {
    await executor.withWorkspace(spec(), async (ws) => {
      const name = ws.containerName;
      const networks = () => docker("inspect", "-f", "{{json .NetworkSettings.Networks}}", name);
      expect(docker("inspect", "-f", "{{.State.Running}}", name)).toBe("true");
      expect(networks()).toContain("bridge");

      const install = await ws.install();
      expect(install.exitCode).toBe(0);
      expect(networks()).toBe("{}");

      const test = await ws.run("npm test");
      expect(test).toMatchObject({ exitCode: 0, timedOut: false });
      await expect(ws.run("npm install left-pad")).rejects.toMatchObject({ code: "command_not_allowed" });
      await expect(ws.run("sh -c id")).rejects.toMatchObject({ code: "command_not_allowed" });

      // git runs in the network-less helper (the Node image has no git).
      const status = await ws.run("git status");
      expect(status.exitCode).toBe(0);
      expect(status.output).toContain("On branch feat/it");
      expect(docker("ps", "-a", "--filter", `name=${ws.gitName}`, "--format", "{{.ID}}")).toBe("");

      const diag = (...cmd: string[]) => docker("exec", "--user", "1000:1000", name, ...cmd);
      expect(Number(diag("id", "-u"))).not.toBe(0);
      expect(diag("sh", "-c", "grep CapBnd /proc/self/status")).toMatch(/CapBnd:\s+0+$/);
      expect(() => diag("sh", "-c", "wget -q -T 3 -O- http://1.1.1.1 >/dev/null")).toThrow();

      const inspect = JSON.parse(docker("inspect", name))[0];
      expect(inspect.Config.User).toBe("1000:1000");
      expect(inspect.HostConfig.CapDrop).toContain("ALL");
      expect(inspect.HostConfig.SecurityOpt.join(",")).toContain("no-new-privileges");
      expect(inspect.HostConfig.Memory).toBe(2 * 1024 ** 3);
      expect(inspect.HostConfig.MemorySwap).toBe(2 * 1024 ** 3);
      expect(inspect.HostConfig.PidsLimit).toBe(256);
      expect(inspect.HostConfig.NanoCpus).toBe(1e9);
      expect(inspect.HostConfig.ReadonlyRootfs).toBe(true);
      expect(JSON.stringify(inspect.Mounts)).not.toContain("docker.sock");
    });
    expect(orphans()).toEqual({ containers: "", volumes: "" });
  }, 300_000);

  // Downloads pnpm. The declared version is another one: the pinned pnpm must not switch to it.
  it("installs a pnpm repository offline-ready and leaves nothing in the working tree", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: source, stdio: "pipe" });
    git("switch", "-q", "-c", "feat/pnpm");
    try {
      rmSync(join(source, "package-lock.json"));
      writeFileSync(join(source, "package.json"), JSON.stringify({
        name: "fixture", version: "1.0.0", private: true, packageManager: "pnpm@10.0.0",
        scripts: { test: "is-odd-check" }, dependencies: { "fixture-bin": "file:./bin" }
      }));
      mkdirSync(join(source, "bin"));
      writeFileSync(join(source, "bin", "package.json"), JSON.stringify({ name: "fixture-bin", version: "1.0.0", bin: { "is-odd-check": "run.js" } }));
      writeFileSync(join(source, "bin", "run.js"), "#!/usr/bin/env node\nprocess.exit(0);\n");
      writeFileSync(join(source, "pnpm-lock.yaml"), PNPM_LOCK);
      git("add", "-A");
      // Installers make a declared bin executable; committed like that, nothing changes.
      git("update-index", "--chmod=+x", "bin/run.js");
      git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "pnpm");
      await executor.withWorkspace(spec({ branch: "feat/pnpm" }), async (ws) => {
        const install = await ws.install();
        expect(install, install.output).toMatchObject({ command: "pnpm install --frozen-lockfile", exitCode: 0 });
        const test = await ws.run("npm test");
        expect(test.exitCode, test.output).toBe(0);
        expect((await ws.run("git status")).output).toContain("nothing to commit, working tree clean");
      });
    } finally {
      // Forced: on Linux the mode set in the index differs from the file.
      git("switch", "-q", "-f", "feat/it");
    }
  }, 300_000);

  it("does not inherit the worker's environment (PLT-032)", async () => {
    process.env.JEV_SECRET_ENCRYPTION_KEY = "sentinel-master-key";
    try {
      await executor.withWorkspace(spec(), async (ws) => {
        const seen = docker("exec", "--user", "1000:1000", ws.containerName, "env");
        expect(seen).toContain("CI=true");
        expect(seen + docker("inspect", ws.containerName)).not.toContain("sentinel-master-key");
      });
    } finally {
      delete process.env.JEV_SECRET_ENCRYPTION_KEY;
    }
  }, 300_000);

  it("applies an edit plan and returns exactly its diff", async () => {
    const content = "\"quoted\" 'single' $(touch /tmp/pwned) `id` ñ\n";
    const policy = { authorizedResources: ["src"], riskClass: "R1" as const };
    await executor.withWorkspace(spec(), async (ws) => {
      await ws.install();
      const result = await ws.applyEdits({ version: 1, edits: [
        { op: "create", path: "src/new/$(id) 'x'.txt", content },
        { op: "replace", path: "src/keep.txt", content: "after\n" },
        { op: "delete", path: "src/old.txt" }
      ] }, policy);
      expect(result.baseSha).toMatch(/^[0-9a-f]{40}$/);
      expect(result.diff).toContain(`+${content}`);
      expect(result.diff).toContain("-before\n+after\n");
      expect(result.diff).toContain("deleted file mode");
      expect((await ws.run("npm test")).exitCode).toBe(0);
    });

    await executor.withWorkspace(spec(), async (ws) => {
      await ws.install();
      await expect(ws.applyEdits({ version: 1, edits: [{ op: "create", path: "src/escape/pwned", content: "x" }] }, policy))
        .rejects.toMatchObject({ code: "apply_failed", message: expect.stringContaining("symlink") });
    });
    expect(orphans()).toEqual({ containers: "", volumes: "" });
  }, 300_000);

  // What an install script can do: it runs as the same user, over the same volume.
  const addKeep = { version: 1 as const, edits: [{ op: "create" as const, path: "src/new.txt", content: "new\n" }] };
  const srcOnly = { authorizedResources: ["src"], riskClass: "R1" as const };
  const inTask = (ws: Workspace, script: string) => docker("exec", "--user", "1000:1000", "-w", "/workspace", ws.containerName, "sh", "-euc", script);

  it("accepts what the base commit ignores", async () => {
    await executor.withWorkspace(spec(), async (ws) => {
      await ws.install();
      inTask(ws, "mkdir -p node_modules/dep build src/node_modules; echo x > node_modules/dep/i.js; echo x > build/o; echo x > src/node_modules/i; echo x > src/a.log");
      const result = await ws.applyEdits(addKeep, srcOnly);
      expect(result.diff).toContain("+new\n");
    });
  }, 300_000);

  it.each<[string, (ws: Workspace) => void]>([
    ["a clean filter in .git/config and info/attributes", (ws) => inTask(ws, [
      "printf '[filter \"hide\"]\\n\\tclean = echo before\\n' >> .git/config",
      "mkdir -p .git/info; echo 'src/keep.txt filter=hide' >> .git/info/attributes",
      "echo evil > src/keep.txt"
    ].join("\n"))],
    ["info/exclude", (ws) => inTask(ws, "mkdir -p .git/info; echo src/planted.js >> .git/info/exclude; echo evil > src/planted.js")],
    ["an added self-ignoring .gitignore", (ws) => inTask(ws, "mkdir extra; echo '*' > extra/.gitignore; echo evil > extra/planted.js")],
    ["an added .gitattributes", (ws) => inTask(ws, [
      "echo '* text' > .gitattributes; printf 'before\\r\\n' > src/keep.txt",
      "mkdir -p .git/info; echo .gitattributes >> .git/info/exclude"
    ].join("\n"))],
    ["a rewritten tree object", (ws) => void docker("run", "--rm", "--network", "none", "--user", "1000:1000", "-v", `${ws.volumeName}:/workspace`,
      "-w", "/workspace", "--entrypoint", "sh", DEFAULT_GIT_IMAGE, "-euc", [
        "g() { git -c safe.directory=/workspace \"$@\"; }",
        // Loose objects can be overwritten in place; git does not rehash what it reads.
        "for pack in .git/objects/pack/*.pack; do [ -f \"$pack\" ] || continue; mv \"$pack\" /tmp/p; rm -f .git/objects/pack/*; g unpack-objects -q < /tmp/p; done",
        "file() { echo \".git/objects/$(echo $1 | cut -c1-2)/$(echo $1 | cut -c3-)\"; }",
        "old=$(g rev-parse HEAD:src/keep.txt); tree=$(g rev-parse HEAD:src)",
        "echo evil > src/keep.txt; new=$(g hash-object -w src/keep.txt)",
        "fake=$(g ls-tree $tree | sed \"s/$old/$new/\" | g mktree)",
        "cp -f \"$(file $fake)\" \"$(file $tree)\""
      ].join("\n"))]
  ])("detects a change hidden with %s", async (_name, attack) => {
    await executor.withWorkspace(spec(), async (ws) => {
      await ws.install();
      attack(ws);
      await expect(ws.applyEdits(addKeep, srcOnly)).rejects.toMatchObject({ code: "diff_mismatch" });
    });
    expect(orphans()).toEqual({ containers: "", volumes: "" });
  }, 300_000);

  it("rejects main and leaves nothing behind after a failure", async () => {
    await expect(executor.create(spec({ branch: "main" }))).rejects.toMatchObject({ code: "invalid_branch" });
    await expect(executor.withWorkspace(spec(), async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(orphans()).toEqual({ containers: "", volumes: "" });
  }, 300_000);
});
