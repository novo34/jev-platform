import { randomUUID } from "node:crypto";
import { validateEditPlan, type EditPlan, type EditPolicy, type FileEdit } from "@jev/execution-plan";
import type { DockerCli, DockerRunResult } from "./docker-cli.js";
import {
  APPLY_SCRIPT, COMMIT_DIFF_SCRIPT, DIFF_SCRIPT, MAX_DIFF_BYTES, MAX_TREE_OUTPUT_CHARS, READ_SCRIPT, TREE_SCRIPT,
  parseCommitDiff, parseDiffOutput, parseTrees, type DiffEntry, type RepositoryTree
} from "./edits.js";
import {
  BASE_DIR, COMMAND_ALLOWLIST, CONTAINER_USER, DEFAULT_GIT_IMAGE, DEFAULT_IMAGE, DEFAULT_LIMITS, HARDENING_FLAGS, PNPM_INSTALL, PNPM_INSTALL_ARGV,
  LABEL_TASK, LABEL_WORKSPACE, MAX_RECORD_OUTPUT_BYTES, TMPFS_SPEC, WORKSPACE_DIR,
  isRepoFullName, isTaskBranch, isTaskId, type WorkspaceLimits
} from "./policy.js";
import { runPreview, type PreviewOptions, type PreviewResult, type PreviewSpec } from "./preview.js";
import { sanitizeOutput } from "./sanitize.js";

export type WorkspaceErrorCode =
  | "invalid_spec" | "invalid_branch" | "command_not_allowed" | "use_install" | "install_required"
  | "already_installed" | "clone_failed" | "docker_failed" | "network_disconnect_failed"
  | "task_deadline_exceeded" | "aborted" | "workspace_destroyed" | "cleanup_failed"
  | "already_applied" | "apply_failed" | "diff_mismatch" | "diff_too_large";

export class WorkspaceError extends Error {
  constructor(readonly code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceError";
  }
}

export interface WorkspaceSpec {
  taskId: string;
  /** `owner/repo`. */
  repoFullName: string;
  /** Assigned task branch (feat|fix|chore/...). Never main/master. */
  branch: string;
  /** Clones with history and pins the merge base with this branch, for `commitDiff()`. */
  baseBranch?: string;
  /** Short-lived installation token. Sent only through the stdin of the clone helper. */
  token: string;
  signal?: AbortSignal;
}

export interface CommandRecord {
  command: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  /** Sanitized tail (last 16 KB) of stdout + stderr. */
  output: string;
}

export interface AppliedEdits {
  /** Commit the branch was cloned at; the diff is against it. */
  baseSha: string;
  files: { path: string; op: FileEdit["op"] }[];
  /** Complete diff, sanitized like every other text that leaves the executor. The plan is the authoritative content. */
  diff: string;
}

export interface ReadLimits { maxFiles: number; maxFileBytes: number; maxTotalBytes: number }
export interface SourceFiles {
  files: { path: string; content: string }[];
  omitted: { path: string; reason: "symlink" | "binary" | "too_large" | "file_limit" | "total_limit" }[];
}

export interface WorkspaceLogEvent { level: "info" | "warn"; message: string; workspaceId?: string }

export interface WorkspaceExecutorOptions {
  docker: DockerCli;
  image?: string;
  gitImage?: string;
  limits?: Partial<WorkspaceLimits>;
  logger?: (event: WorkspaceLogEvent) => void;
  now?: () => number;
  idGenerator?: () => string;
  cloneBaseUrl?: string;
  /**
   * TEST ONLY. Clone from a host directory mounted read-only into the clone helper
   * (never into the task container). Disabled unless explicitly provided.
   */
  unsafeLocalCloneSourceForTests?: { hostDir: string };
}

const LIMIT_RE = { cpus: /^\d+(\.\d+)?$/, memory: /^\d+[kmg]$/i };

function resolveLimits(partial: Partial<WorkspaceLimits> = {}): WorkspaceLimits {
  const limits = { ...DEFAULT_LIMITS, ...partial } as WorkspaceLimits;
  const ok = LIMIT_RE.cpus.test(limits.cpus) && LIMIT_RE.memory.test(limits.memory) &&
    LIMIT_RE.memory.test(limits.memorySwap) && Number.isInteger(limits.pidsLimit) && limits.pidsLimit > 0 &&
    limits.commandTimeoutMs > 0 && limits.taskTimeoutMs > 0;
  if (!ok) throw new WorkspaceError("invalid_spec", "invalid workspace limits");
  return limits;
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Clone helper script. The token is read from stdin and only lives in this process' memory. */
export const CLONE_SCRIPT = [
  "set -eu",
  "IFS= read -r JEV_GIT_TOKEN",
  "export JEV_GIT_TOKEN GIT_TERMINAL_PROMPT=0",
  "git -c credential.helper= -c 'credential.helper=!f() { echo username=x-access-token; echo \"password=$JEV_GIT_TOKEN\"; }; f' \"$@\"",
  // Printed before any repository code runs: later diffs are pinned to this commit.
  `git -C ${WORKSPACE_DIR} rev-parse HEAD`,
  `[ -z "\${JEV_BASE_BRANCH:-}" ] || git -C ${WORKSPACE_DIR} merge-base HEAD "refs/remotes/origin/$JEV_BASE_BRANCH"`,
  // Trusted copy for the diff: nothing that runs later can reach this volume.
  `cp -r ${WORKSPACE_DIR}/.git/objects ${BASE_DIR}/objects`,
  `chown -R ${CONTAINER_USER} ${WORKSPACE_DIR}`,
  `[ ! -f ${WORKSPACE_DIR}/pnpm-lock.yaml ] || [ -f ${WORKSPACE_DIR}/package-lock.json ] || echo pnpm`
].join("\n");

/**
 * Test-only: the local file:// clone spawns upload-pack, and git strips `-c`/GIT_CONFIG_PARAMETERS from
 * that child (local_repo_env), so safe.directory must be in the global config (HOME=/tmp tmpfs).
 */
export const LOCAL_CLONE_SCRIPT = ["set -eu", "git config --global --add safe.directory '*'", CLONE_SCRIPT].join("\n");

export class WorkspaceExecutor {
  private readonly docker: DockerCli;
  private readonly image: string;
  private readonly gitImage: string;
  private readonly limits: WorkspaceLimits;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly log: (event: WorkspaceLogEvent) => void;
  private readonly baseUrl: string;

  constructor(private readonly options: WorkspaceExecutorOptions) {
    this.docker = options.docker;
    this.image = options.image ?? DEFAULT_IMAGE;
    this.gitImage = options.gitImage ?? DEFAULT_GIT_IMAGE;
    this.limits = resolveLimits(options.limits);
    this.now = options.now ?? Date.now;
    this.newId = options.idGenerator ?? (() => randomUUID().replace(/-/g, "").slice(0, 16));
    // Default: warnings (e.g. failed cleanup) reach stderr, sanitized; info stays silent.
    this.log = options.logger ?? ((event) => {
      if (event.level === "warn") console.warn(JSON.stringify({
        level: "warn", component: "workspace", workspaceId: event.workspaceId, message: sanitizeOutput(event.message)
      }));
    });
    this.baseUrl = options.cloneBaseUrl ?? "https://github.com";
    if (!/^https:\/\/[A-Za-z0-9.-]+$/.test(this.baseUrl)) throw new WorkspaceError("invalid_spec", "invalid clone base URL");
  }

  /** Validates the spec, builds the volume, clones and starts the task container. Cleans up on failure. */
  async create(spec: WorkspaceSpec): Promise<Workspace> {
    if (!spec || !isTaskId(spec.taskId)) throw new WorkspaceError("invalid_spec", "invalid taskId");
    if (!isRepoFullName(spec.repoFullName)) throw new WorkspaceError("invalid_spec", "invalid repoFullName");
    if (!isTaskBranch(spec.branch)) throw new WorkspaceError("invalid_branch", "branch is not an allowed task branch");
    if (typeof spec.token !== "string" || !spec.token || spec.token.length > 1024 || /[\r\n\0]/.test(spec.token)) {
      throw new WorkspaceError("invalid_spec", "invalid token");
    }
    if (spec.baseBranch !== undefined && !/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,200}$/.test(spec.baseBranch)) {
      throw new WorkspaceError("invalid_spec", "invalid base branch");
    }
    const id = this.newId();
    if (!SAFE_NAME.test(id)) throw new WorkspaceError("invalid_spec", "invalid workspace id");
    // The task deadline starts here: it covers clone, container creation and every later command.
    const ws = new Workspace({
      id, taskId: spec.taskId, token: spec.token, signal: spec.signal, docker: this.docker, limits: this.limits, image: this.image, gitImage: this.gitImage,
      now: this.now, log: this.log, deadline: this.now() + this.limits.taskTimeoutMs
    });
    ws.armDeadlineTimer();
    try {
      await this.provision(ws, spec);
    } catch (error) {
      await ws.destroy(true);
      throw ws.wrap(error);
    }
    this.log({ level: "info", message: "workspace created", workspaceId: id });
    return ws;
  }

  /**
   * Creates, runs `fn` and always destroys (success, error, timeout or abort). If the destruction
   * fails (container or volume not removed) it throws `cleanup_failed`; when `fn` also threw, the
   * original error is kept and the cleanup error is attached as `cleanupError`.
   */
  async withWorkspace<T>(spec: WorkspaceSpec, fn: (workspace: Workspace) => Promise<T>): Promise<T> {
    const ws = await this.create(spec);
    let result: T;
    try {
      result = await fn(ws);
    } catch (error) {
      if (!(await ws.destroy())) {
        const cleanup = new WorkspaceError("cleanup_failed", "workspace cleanup failed; container or volume may remain");
        if (error instanceof Error) {
          Object.defineProperty(error, "cleanupError", { value: cleanup, enumerable: false, configurable: true, writable: true });
          throw error;
        }
        throw new AggregateError([error, cleanup], "workspace failed and cleanup failed");
      }
      throw error;
    }
    if (!(await ws.destroy())) {
      throw new WorkspaceError("cleanup_failed", "workspace cleanup failed; container or volume may remain");
    }
    return result;
  }

  /** Removes every container, volume and network labelled jev.workspace. Call at startup, not while tasks run. */
  async sweepOrphans(): Promise<{ containers: string[]; volumes: string[]; networks: string[] }> {
    const timeoutMs = 60_000;
    const list = async (args: string[]): Promise<string[]> => {
      const result = await this.docker.run(args, { timeoutMs });
      if (result.exitCode !== 0) throw new WorkspaceError("docker_failed", sanitizeOutput(`sweep list failed: ${result.stderr}`));
      return result.stdout.split(/\s+/).filter(Boolean).filter((name) => SAFE_NAME.test(name));
    };
    const containers = await list(["ps", "-a", "--filter", `label=${LABEL_WORKSPACE}`, "--format", "{{.ID}}"]);
    if (containers.length) {
      const result = await this.docker.run(["rm", "-f", ...containers], { timeoutMs });
      if (result.exitCode !== 0) throw new WorkspaceError("docker_failed", sanitizeOutput(`sweep rm failed: ${result.stderr}`));
    }
    const volumes = await list(["volume", "ls", "-q", "--filter", `label=${LABEL_WORKSPACE}`]);
    if (volumes.length) {
      const result = await this.docker.run(["volume", "rm", "-f", ...volumes], { timeoutMs });
      if (result.exitCode !== 0) throw new WorkspaceError("docker_failed", sanitizeOutput(`sweep volume rm failed: ${result.stderr}`));
    }
    // After the containers: a network with endpoints cannot be removed.
    const networks = await list(["network", "ls", "-q", "--filter", `label=${LABEL_WORKSPACE}`]);
    if (networks.length) {
      const result = await this.docker.run(["network", "rm", ...networks], { timeoutMs });
      if (result.exitCode !== 0) throw new WorkspaceError("docker_failed", sanitizeOutput(`sweep network rm failed: ${result.stderr}`));
    }
    this.log({ level: "info", message: `sweep removed ${containers.length} containers, ${volumes.length} volumes and ${networks.length} networks` });
    return { containers, volumes, networks };
  }

  private async provision(ws: Workspace, spec: WorkspaceSpec): Promise<void> {
    const labels = ["--label", `${LABEL_WORKSPACE}=${ws.id}`, "--label", `${LABEL_TASK}=${ws.taskId}`];
    const limitFlags = [
      "--cpus", this.limits.cpus, "--memory", this.limits.memory, "--memory-swap", this.limits.memorySwap,
      "--pids-limit", String(this.limits.pidsLimit)
    ];
    await ws.docker(["volume", "create", ...labels, ws.volumeName]);
    await ws.docker(["volume", "create", ...labels, ws.baseName]);

    const local = this.options.unsafeLocalCloneSourceForTests;
    const cloneUrl = local ? "file:///src" : `${this.baseUrl}/${spec.repoFullName}.git`;
    const cloneArgs = [
      "run", "--rm", "-i", "--name", ws.cloneName, ...labels,
      "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "DAC_OVERRIDE", "--cap-add", "FOWNER",
      "--security-opt", "no-new-privileges", "--read-only", "--tmpfs", TMPFS_SPEC,
      ...limitFlags, "-e", "HOME=/tmp", ...(spec.baseBranch ? ["-e", `JEV_BASE_BRANCH=${spec.baseBranch}`] : []),
      "-v", `${ws.volumeName}:${WORKSPACE_DIR}`, "-v", `${ws.baseName}:${BASE_DIR}`,
      ...(local ? ["-v", `${local.hostDir}:/src:ro`] : []),
      "--entrypoint", "sh", this.gitImage, "-c", local ? LOCAL_CLONE_SCRIPT : CLONE_SCRIPT, "sh",
      // shortcut: the full history is cloned to find the merge base; fetch by depth if repositories grow too large.
      "clone", ...(spec.baseBranch ? [] : ["--depth", "1"]), "--branch", spec.branch, "--", cloneUrl, WORKSPACE_DIR
    ];
    // The token travels only on stdin (first line), never in argv, env or files.
    const clone = await ws.docker(cloneArgs, { stdin: `${spec.token}\n`, allowFailure: true });
    if (clone.exitCode !== 0 || clone.timedOut) {
      throw new WorkspaceError("clone_failed", `clone failed (exit ${clone.exitCode}${clone.timedOut ? ", timeout" : ""}): ${ws.clean(clone.stderr).slice(-500)}`);
    }
    ws.pnpm = clone.stdout.trim().split("\n").at(-1)?.trim() === "pnpm";
    const [head, mergeBase] = clone.stdout.trim().split("\n").map((line) => /^[0-9a-f]{40}$/.exec(line.trim())?.[0]);
    ws.baseSha = head;
    ws.mergeBaseSha = mergeBase;

    await ws.docker([
      "create", "--name", ws.containerName, ...labels, ...HARDENING_FLAGS, ...limitFlags,
      "--network", "bridge", "-e", "HOME=/tmp", "-e", "npm_config_cache=/tmp/.npm", "-e", "CI=true",
      "-v", `${ws.volumeName}:${WORKSPACE_DIR}`, "-w", WORKSPACE_DIR,
      this.image, "sleep", "infinity"
    ]);
    await ws.docker(["start", ws.containerName]);
  }
}

interface WorkspaceInit {
  id: string; taskId: string; token: string; signal?: AbortSignal; docker: DockerCli;
  limits: WorkspaceLimits; image: string; gitImage: string; now: () => number; log: (event: WorkspaceLogEvent) => void; deadline: number;
}

type State = "created" | "installed" | "dead";

export class Workspace {
  readonly id: string;
  readonly taskId: string;
  readonly volumeName: string;
  readonly baseName: string;
  readonly containerName: string;
  readonly cloneName: string;
  readonly gitName: string;
  readonly editName: string;
  readonly netName: string;
  readonly dbName: string;
  readonly probeName: string;
  readonly browserName: string;
  /** @internal */
  baseSha: string | undefined;
  /** @internal */
  mergeBaseSha: string | undefined;
  /** @internal */
  pnpm = false;
  private applied = false;
  private previewed = false;
  readonly records: CommandRecord[] = [];
  private state: State = "created";
  private cleaned = false;
  private destroying: Promise<boolean> | undefined;
  private expired = false;
  private deadlineTimer: NodeJS.Timeout | undefined;
  private readonly deadlineAbort = new AbortController();
  private readonly signal: AbortSignal;

  constructor(private readonly init: WorkspaceInit) {
    this.signal = init.signal ? AbortSignal.any([init.signal, this.deadlineAbort.signal]) : this.deadlineAbort.signal;
    this.id = init.id;
    this.taskId = init.taskId;
    this.volumeName = `jev-ws-${init.id}`;
    this.baseName = `jev-base-${init.id}`;
    this.containerName = `jev-ws-${init.id}`;
    this.cloneName = `jev-clone-${init.id}`;
    this.gitName = `jev-git-${init.id}`;
    this.editName = `jev-edit-${init.id}`;
    this.netName = `jev-net-${init.id}`;
    this.dbName = `jev-db-${init.id}`;
    this.probeName = `jev-probe-${init.id}`;
    this.browserName = `jev-browser-${init.id}`;
  }

  /** @internal */
  get image(): string { return this.init.image; }

  /** @internal */
  limitFlags(): string[] {
    const { limits } = this.init;
    return ["--cpus", limits.cpus, "--memory", limits.memory, "--memory-swap", limits.memorySwap, "--pids-limit", String(limits.pidsLimit)];
  }

  /**
   * PLT-015: starts the installed application with a throwaway database on a network without way out and
   * probes it. A failure of the application is a failed check; a failure of Docker throws.
   */
  async preview(spec: PreviewSpec, options: PreviewOptions): Promise<PreviewResult> {
    await this.ensureWithinDeadline();
    if (this.state !== "installed") throw new WorkspaceError("install_required", "install() must succeed before preview()");
    if (this.previewed) throw new WorkspaceError("already_applied", "the preview already ran");
    // Set before anything is created, so that destroy() covers a half-made preview.
    this.previewed = true;
    try {
      return await runPreview(this, spec, options);
    } catch (error) {
      await this.destroy();
      throw this.wrap(error);
    }
  }

  /** @internal */
  clean(text: string): string { return sanitizeOutput(text, [this.init.token]); }

  /** @internal */
  wrap(error: unknown): WorkspaceError {
    if (error instanceof WorkspaceError) return new WorkspaceError(error.code, this.clean(error.message));
    return new WorkspaceError("docker_failed", this.clean(error instanceof Error ? error.message : String(error)));
  }

  /**
   * @internal Own timer for the total task deadline: destroys the workspace even if no exec() is
   * running (idle workspace). Cancelled by destroy(); unref'd so it never keeps the process alive.
   */
  armDeadlineTimer(): void {
    const remaining = Math.max(0, this.init.deadline - this.init.now());
    this.deadlineTimer = setTimeout(() => {
      this.deadlineTimer = undefined;
      this.expired = true;
      this.deadlineAbort.abort(new Error("task_deadline_exceeded"));
      this.init.log({ level: "warn", workspaceId: this.id, message: "task deadline exceeded; destroying workspace" });
      void this.destroy(true);
    }, remaining);
    this.deadlineTimer.unref?.();
  }

  private remainingMs(): number { return this.init.deadline - this.init.now(); }

  private checkDeadline(): void {
    if (this.expired || this.remainingMs() <= 0) {
      this.expired = true;
      throw new WorkspaceError("task_deadline_exceeded", "task time limit exceeded");
    }
  }

  /** Entry guard of install()/run(): past the deadline, make sure the workspace is destroyed, then fail. */
  private async ensureWithinDeadline(): Promise<void> {
    if (this.expired || this.remainingMs() <= 0) {
      this.expired = true;
      await this.destroy();
      this.checkDeadline();
    }
  }

  /** @internal Low-level call with abort/deadline checks; throws on failure unless allowFailure. */
  async docker(args: string[], opts: { stdin?: string; allowFailure?: boolean; timeoutMs?: number; maxOutputChars?: number } = {}): Promise<DockerRunResult> {
    this.checkAbort();
    // Never outlive the task deadline: the call gets the smaller of its own timeout and the time left.
    const timeoutMs = Math.min(opts.timeoutMs ?? this.init.limits.commandTimeoutMs, this.remainingMs());
    const result = await this.init.docker.run(args,
      { stdin: opts.stdin, timeoutMs, signal: this.signal, maxOutputChars: opts.maxOutputChars });
    this.checkAbort();
    if (!opts.allowFailure && (result.exitCode !== 0 || result.timedOut)) {
      throw new WorkspaceError("docker_failed", `docker ${args[0]} failed (exit ${result.exitCode}): ${this.clean(result.stderr).slice(-500)}`);
    }
    return result;
  }

  private checkAbort(): void {
    this.checkDeadline();
    if (this.init.signal?.aborted) throw new WorkspaceError("aborted", "workspace operation aborted");
  }

  /** `npm ci` (or its pnpm equivalent) with network, then removes every network and verifies it. Fails closed. */
  async install(): Promise<CommandRecord> {
    await this.ensureWithinDeadline();
    if (this.state === "dead") throw new WorkspaceError("workspace_destroyed", "workspace was destroyed");
    if (this.state === "installed") throw new WorkspaceError("already_installed", "dependencies already installed");
    let record: CommandRecord;
    try {
      record = await (this.pnpm ? this.exec(PNPM_INSTALL, PNPM_INSTALL_ARGV) : this.exec("npm ci"));
    } catch (error) {
      await this.destroy();
      throw this.wrap(error);
    }
    if (this.isDead()) return record; // killed by timeout
    try {
      await this.detachNetworks();
    } catch (error) {
      await this.destroy();
      throw new WorkspaceError("network_disconnect_failed", this.clean(error instanceof Error ? error.message : String(error)));
    }
    this.state = "installed";
    return record;
  }

  /** Runs one allowlisted command (not `npm ci`, see install()). Requires a detached network. */
  async run(command: string): Promise<CommandRecord> {
    if (typeof command !== "string" || !COMMAND_ALLOWLIST.has(command)) {
      throw new WorkspaceError("command_not_allowed", "command is not in the allowlist");
    }
    if (command === "npm ci") throw new WorkspaceError("use_install", "use install() for npm ci");
    await this.ensureWithinDeadline();
    if (this.state === "dead") throw new WorkspaceError("workspace_destroyed", "workspace was destroyed");
    if (this.state !== "installed") throw new WorkspaceError("install_required", "install() must succeed before run()");
    return this.exec(command);
  }

  private isDead(): boolean { return this.state === "dead"; }

  private async detachNetworks(): Promise<void> {
    const inspect = await this.docker(["inspect", "--format", "{{json .NetworkSettings.Networks}}", this.containerName], { allowFailure: true });
    let names: string[] = [];
    try {
      const parsed = JSON.parse(inspect.stdout.trim() || "null") as Record<string, unknown> | null;
      names = parsed ? Object.keys(parsed) : [];
    } catch {
      names = ["bridge"];
    }
    if (inspect.exitCode !== 0) names = ["bridge"];
    for (const network of names) {
      if (!SAFE_NAME.test(network)) throw new Error("unexpected network name");
      const result = await this.docker(["network", "disconnect", "--force", network, this.containerName], { allowFailure: true });
      if (result.exitCode !== 0) throw new Error(`network disconnect failed: ${this.clean(result.stderr).slice(-300)}`);
    }
    const verify = await this.docker(["inspect", "--format", "{{json .NetworkSettings.Networks}}", this.containerName], { allowFailure: true });
    const remaining = verify.exitCode === 0 ? verify.stdout.trim() : "";
    if (remaining !== "{}" && remaining !== "null") throw new Error("container still has network attachments");
  }

  /**
   * Writes a validated plan into the volume and returns the diff. Only after install(), so edited code
   * never runs with network here. All or nothing: any failure destroys the workspace.
   */
  async applyEdits(plan: EditPlan, policy: EditPolicy): Promise<AppliedEdits> {
    const { edits } = validateEditPlan(plan, policy);
    await this.ensureWithinDeadline();
    if (this.state === "dead") throw new WorkspaceError("workspace_destroyed", "workspace was destroyed");
    if (this.state !== "installed") throw new WorkspaceError("install_required", "install() must succeed before applyEdits()");
    if (this.applied) throw new WorkspaceError("already_applied", "edits were already applied");
    this.applied = true;
    try {
      const baseSha = this.baseSha;
      if (!baseSha) throw new WorkspaceError("apply_failed", "the cloned commit is unknown");
      // Kill whatever install or tests left running, so nothing can swap a path for a symlink meanwhile.
      await this.docker(["restart", "-t", "0", this.containerName]);
      await this.detachNetworks();

      const apply = await this.docker([
        ...this.helperArgs(this.editName, ""), "-i", "--entrypoint", "node", this.init.image, "-e", APPLY_SCRIPT, WORKSPACE_DIR
      ], { stdin: JSON.stringify({ edits }), allowFailure: true });
      if (apply.exitCode !== 0 || apply.timedOut) {
        const reason = /^[a-z_]{1,40}$/.exec(apply.stdout)?.[0] ?? "docker";
        throw new WorkspaceError("apply_failed", `edits could not be applied (${reason})`);
      }

      const creates = edits.filter((edit) => edit.op === "create").map((edit) => edit.path);
      const output = await this.docker([
        ...this.helperArgs(this.gitName, ":ro"), "-i", "-v", `${this.baseName}:${BASE_DIR}:ro`,
        "--entrypoint", "sh", this.init.gitImage, "-c", DIFF_SCRIPT, "sh", baseSha
      ], { stdin: creates.map((path) => `${path}\0`).join("") });
      const { changed, unignored, diff } = parseDiffOutput(output.stdout);
      const status = { create: "A", replace: "M", delete: "D" } as const;
      const expected = edits.map((edit) => `${status[edit.op]} ${edit.path}`).sort();
      // Unignored must be exactly the created files: anything else is an untracked file outside the plan.
      if (JSON.stringify([...changed].sort()) !== JSON.stringify(expected) ||
        JSON.stringify([...unignored].sort()) !== JSON.stringify([...creates].sort())) {
        throw new WorkspaceError("diff_mismatch", `changed files differ from the plan (${changed.length} changed, ${expected.length} planned)`);
      }
      if (Buffer.byteLength(diff) > MAX_DIFF_BYTES) throw new WorkspaceError("diff_too_large", "the diff exceeds its limit");
      this.init.log({ level: "info", workspaceId: this.id, message: `applied ${edits.length} edits` });
      return { baseSha, files: edits.map(({ path, op }) => ({ path, op })), diff: this.clean(diff) };
    } catch (error) {
      await this.destroy();
      throw this.wrap(error);
    }
  }

  /**
   * Complete diff of the cloned commit against its merge base with `spec.baseBranch`, computed by
   * trusted git from the objects copied at clone time. Unsanitized: the caller screens it.
   */
  async commitDiff(): Promise<{ headSha: string; mergeBaseSha: string; entries: DiffEntry[]; patch: string }> {
    await this.ensureWithinDeadline();
    if (this.state === "dead") throw new WorkspaceError("workspace_destroyed", "workspace was destroyed");
    const { baseSha: headSha, mergeBaseSha } = this;
    if (!headSha || !mergeBaseSha) throw new WorkspaceError("apply_failed", "the merge base is unknown");
    const output = await this.docker([
      ...this.helperArgs(this.gitName, ":ro"), "-v", `${this.baseName}:${BASE_DIR}:ro`,
      "--entrypoint", "sh", this.init.gitImage, "-c", COMMIT_DIFF_SCRIPT, "sh", mergeBaseSha, headSha
    ]);
    const parsed = parseCommitDiff(output.stdout);
    // A truncated output loses its BEGIN marker.
    if (!parsed || Buffer.byteLength(parsed.patch) > MAX_DIFF_BYTES) {
      throw new WorkspaceError("diff_too_large", "the diff exceeds its limit");
    }
    return { headSha, mergeBaseSha, ...parsed };
  }

  /**
   * PLT-048: file names and source texts of the merge base and of the head, read by trusted git from the
   * objects copied at clone time. Null when the output is incomplete (too large or too slow).
   */
  async readTrees(): Promise<{ base: RepositoryTree; head: RepositoryTree } | null> {
    await this.ensureWithinDeadline();
    if (this.state === "dead") throw new WorkspaceError("workspace_destroyed", "workspace was destroyed");
    const { baseSha: headSha, mergeBaseSha } = this;
    if (!headSha || !mergeBaseSha) throw new WorkspaceError("apply_failed", "the merge base is unknown");
    const output = await this.docker([
      ...this.helperArgs(this.gitName, ":ro"), "-v", `${this.baseName}:${BASE_DIR}:ro`,
      "--entrypoint", "sh", this.init.gitImage, "-c", TREE_SCRIPT, "sh", mergeBaseSha, headSha
    ], { timeoutMs: 120_000, maxOutputChars: MAX_TREE_OUTPUT_CHARS, allowFailure: true });
    return output.exitCode === 0 && !output.timedOut ? parseTrees(output.stdout) : null;
  }

  /**
   * Text files under `resources`, never through a symlink. Only before install(): the volume is then
   * exactly the cloned commit, untouched by repository code.
   */
  async readFiles(resources: readonly string[], limits: ReadLimits): Promise<SourceFiles> {
    await this.ensureWithinDeadline();
    if (this.state !== "created") throw new WorkspaceError("already_installed", "files are read before install()");
    const result = await this.docker([
      ...this.helperArgs(this.editName, ":ro"), "-i", "--entrypoint", "node", this.init.image, "-e", READ_SCRIPT, WORKSPACE_DIR
    ], { stdin: JSON.stringify({ resources, ...limits }) });
    try {
      const parsed = JSON.parse(result.stdout) as SourceFiles;
      if (!Array.isArray(parsed.files) || !Array.isArray(parsed.omitted)) throw new Error();
      return parsed;
    } catch {
      throw new WorkspaceError("docker_failed", "the workspace files could not be read");
    }
  }

  /** Ephemeral helper over the workspace volume: no network, unprivileged, read-only root. */
  private helperArgs(name: string, mountMode: "" | ":ro"): string[] {
    const { limits } = this.init;
    return [
      "run", "--rm", "--name", name,
      "--label", `${LABEL_WORKSPACE}=${this.id}`, "--label", `${LABEL_TASK}=${this.taskId}`,
      "--network", "none", "--user", CONTAINER_USER, "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--read-only", "--tmpfs", TMPFS_SPEC,
      "--cpus", limits.cpus, "--memory", limits.memory, "--memory-swap", limits.memorySwap, "--pids-limit", String(limits.pidsLimit),
      "-e", "HOME=/tmp", "-v", `${this.volumeName}:${WORKSPACE_DIR}${mountMode}`, "-w", WORKSPACE_DIR
    ];
  }

  /**
   * node:22-alpine has no git, so git commands run in an ephemeral helper of the git image:
   * no network, unprivileged, read-only root and the workspace volume mounted read-only.
   */
  private gitArgs(argv: readonly string[]): string[] {
    return [
      ...this.helperArgs(this.gitName, ":ro"),
      "--entrypoint", "git", this.init.gitImage,
      "--no-pager", "-c", `safe.directory=${WORKSPACE_DIR}`, ...argv.slice(1).filter((arg) => arg !== "--no-pager")
    ];
  }

  private async exec(command: string, argv = COMMAND_ALLOWLIST.get(command)!): Promise<CommandRecord> {
    this.checkAbort();
    const remaining = this.remainingMs();
    if (remaining <= 0) {
      this.expired = true;
      await this.destroy();
      throw new WorkspaceError("task_deadline_exceeded", "task time limit exceeded");
    }
    const timeoutMs = Math.min(this.init.limits.commandTimeoutMs, remaining);
    const started = this.init.now();
    const result = await this.init.docker.run(
      argv[0] === "git" ? this.gitArgs(argv) : ["exec", "--user", CONTAINER_USER, "-w", WORKSPACE_DIR, this.containerName, ...argv],
      { timeoutMs, signal: this.signal }
    );
    const durationMs = Math.max(0, this.init.now() - started);
    const combined = this.clean(`${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`);
    const output = combined.length > MAX_RECORD_OUTPUT_BYTES ? combined.slice(combined.length - MAX_RECORD_OUTPUT_BYTES) : combined;
    const record: CommandRecord = { command, exitCode: result.exitCode, durationMs, timedOut: result.timedOut, output };
    this.records.push(record);
    this.init.log({ level: "info", workspaceId: this.id, message: `command "${command}" exit=${result.exitCode} timedOut=${result.timedOut} ms=${durationMs}` });
    if (this.expired) {
      await this.destroy();
      throw new WorkspaceError("task_deadline_exceeded", "task time limit exceeded");
    }
    if (this.init.signal?.aborted) {
      await this.destroy();
      throw new WorkspaceError("aborted", "workspace operation aborted");
    }
    if (result.timedOut) {
      // The exec'd process may outlive the docker client: kill the whole container.
      await this.destroy();
    }
    return record;
  }

  /** Removes container(s), preview network and volume. Idempotent and never throws; resolves false if something could not be removed. */
  async destroy(again = false): Promise<boolean> {
    this.state = "dead";
    if (this.deadlineTimer) { clearTimeout(this.deadlineTimer); this.deadlineTimer = undefined; }
    // `again` (internal) re-runs cleanup after a deadline/abort raced an in-flight create call.
    if (this.cleaned && !again) return true;
    if (again && this.destroying) {
      // A sweep already in flight may have listed resources before the racing create call made them:
      // wait for it (never rejects) and run another full sweep afterwards.
      await this.destroying.catch(() => undefined);
    }
    this.destroying ??= this.doDestroy().finally(() => { this.destroying = undefined; });
    return this.destroying;
  }

  private async doDestroy(): Promise<boolean> {
    let ok = true;
    const steps: string[][] = [
      ["rm", "-f", this.cloneName, this.gitName, this.editName, this.containerName,
        ...(this.previewed ? [this.dbName, this.probeName, this.browserName] : [])],
      ...(this.previewed ? [["network", "rm", "-f", this.netName]] : []),
      ["volume", "rm", "-f", this.volumeName, this.baseName]
    ];
    for (const args of steps) {
      try {
        // Not tied to the task's abort signal: cleanup must still run after an abort.
        const result = await this.init.docker.run(args, { timeoutMs: 60_000 });
        if (result.exitCode !== 0) {
          ok = false;
          this.init.log({ level: "warn", workspaceId: this.id, message: `cleanup "${args[0]}" failed: ${this.clean(result.stderr).slice(-300)}` });
        }
      } catch (error) {
        ok = false;
        this.init.log({ level: "warn", workspaceId: this.id, message: `cleanup "${args[0]}" error: ${this.clean(error instanceof Error ? error.message : String(error))}` });
      }
    }
    this.cleaned = ok;
    return ok;
  }
}
