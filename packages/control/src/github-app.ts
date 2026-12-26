import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";

// Deep allowlists: repository objects embedded in PRs and workflow runs can
// contain temporary credentials too. TypeScript annotations do not strip JSON.
const publicId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const publicUser = z.object({ id: publicId, login: z.string() });
const publicPullRequest = z.object({
  number: publicId, state: z.string(), draft: z.boolean(), html_url: z.string(),
  head: z.object({ sha: z.string(), ref: z.string(), repo: z.object({ id: publicId }).nullable() }),
  base: z.object({ ref: z.string(), repo: z.object({ id: publicId }).nullable() }),
  user: publicUser.nullable(),
  merged: z.boolean().optional(), merge_commit_sha: z.string().nullable().optional()
});
const publicReview = z.object({
  id: publicId, commit_id: z.string(), state: z.string(), user: publicUser.nullable()
});
const publicChecks = z.object({ total_count: z.number().int().nonnegative(), check_runs: z.array(z.object({
  id: publicId, name: z.string(), head_sha: z.string(), status: z.string(),
  conclusion: z.string().nullable(), app: z.object({ id: publicId }).nullable()
})) });
const publicStatuses = z.object({
  state: z.string(), total_count: z.number().int().nonnegative().optional(),
  statuses: z.array(z.object({
    id: publicId.optional(), context: z.string().optional(), state: z.string(),
    description: z.string().nullable().optional(), target_url: z.string().nullable().optional()
  }))
});
const publicWorkflows = z.object({ total_count: z.number().int().nonnegative(), workflow_runs: z.array(z.object({
  id: publicId.optional(), name: z.string().nullable().optional(), head_sha: z.string().optional(),
  status: z.string(), conclusion: z.string().nullable(), path: z.string().optional(),
  event: z.string().optional(), run_number: publicId.optional(), html_url: z.string().optional()
})) });

function publicResponse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new GitHubError("GITHUB_UNAVAILABLE");
  return result.data;
}

export type GitHubFailureCode =
  | "GITHUB_INVALID_CONFIGURATION"
  | "GITHUB_INVALID_REQUEST"
  | "GITHUB_FORBIDDEN"
  | "GITHUB_UNAVAILABLE"
  | "GITHUB_RATE_LIMITED"
  | "GITHUB_CONFLICT";

export class GitHubError extends Error {
  readonly code: GitHubFailureCode;
  readonly retryAfterSeconds?: number;

  constructor(code: GitHubFailureCode, retryAfterSeconds?: number) {
    // Upstream bodies, URLs and credentials must never enter error messages.
    super(code);
    this.name = "GitHubError";
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface GitHubAppConfiguration {
  appId: string;
  privateKey: string;
}

export interface GitHubRepositoryScope {
  installationId: number;
  repositoryId: number;
  fullName: string;
}

type Fetch = typeof globalThis.fetch;
type GitHubPermissions = Partial<Record<"contents" | "pull_requests" | "checks" | "actions", "read" | "write">> & { administration?: "read"; statuses?: "read" };

function positiveId(id: number): void {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new GitHubError("GITHUB_INVALID_REQUEST");
  }
}

export type GitHubFileRead =
  | { status: "file"; content: string }
  | { status: "absent" | "too-large" | "unsupported" };

const gitSha = z.string().regex(/^[a-f0-9]{40}$/);
const publicTree = z.object({ truncated: z.boolean().optional(),
  tree: z.array(z.object({ path: z.string(), mode: z.string(), type: z.string(), sha: gitSha })) });
const publicCommit = z.object({ message: z.string(), tree: z.object({ sha: gitSha }), parents: z.array(z.object({ sha: gitSha })) });
const createdObject = z.object({ sha: gitSha });

/** `binary` never comes from a command: GitHubOperations fills it from an accepted visual asset (PLT-028). */
export type GitHubFileChange = { path: string; content: string } | { path: string; delete: true } | { path: string; binary: Buffer };
const MAX_BINARY_BYTES = 5 * 1024 * 1024;

/** Names that a case- and normalization-insensitive checkout would treat as one. */
const foldName = (name: string) => name.normalize("NFC").toLowerCase();

function assertFileChanges(files: readonly GitHubFileChange[]): void {
  const spelling = new Map<string, string>(), leaves = new Set<string>(), directories = new Set<string>();
  let bytes = 0;
  for (const file of files) {
    const parts = file.path.split("/"), folded = foldName(file.path);
    // Stricter than writeFile: also Windows/HFS aliases of .git, invisible characters and code that CI runs.
    if (file.path.length > 1024 || /[\\\x00-\x1f\x7f]|[\p{Cf}\p{Cs}]/u.test(file.path) ||
        parts.some((part) => !part || /[. ]$/.test(part) || /^(\.git|git~\d+)$/i.test(part)) ||
        folded === ".github" || /^\.github\/(workflows|actions)(\/|$)/.test(folded)) {
      throw new GitHubError("GITHUB_INVALID_REQUEST");
    }
    for (let end = 1; end <= parts.length; end++) {
      const prefix = parts.slice(0, end).join("/"), key = foldName(prefix);
      if ((spelling.get(key) ?? prefix) !== prefix) throw new GitHubError("GITHUB_INVALID_REQUEST");
      spelling.set(key, prefix);
      if (end < parts.length) directories.add(key);
    }
    if (leaves.has(folded)) throw new GitHubError("GITHUB_INVALID_REQUEST");
    leaves.add(folded);
    if ("content" in file) bytes += Buffer.byteLength(file.content);
    if ("binary" in file && (!file.binary.length || file.binary.length > MAX_BINARY_BYTES)) {
      throw new GitHubError("GITHUB_INVALID_REQUEST");
    }
  }
  if (!files.length || files.length > 100 || bytes > 1_000_000 || [...leaves].some((leaf) => directories.has(leaf))) {
    throw new GitHubError("GITHUB_INVALID_REQUEST");
  }
}

export function assertGitHubRepositoryName(fullName: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/.test(fullName) ||
      [".", ".."].includes(fullName.split("/")[1])) {
    throw new GitHubError("GITHUB_INVALID_REQUEST");
  }
}

function repositoryPath(scope: GitHubRepositoryScope): string {
  positiveId(scope.installationId);
  positiveId(scope.repositoryId);
  assertGitHubRepositoryName(scope.fullName);
  return `/repos/${scope.fullName}`;
}

export function assertTaskBranch(branch: string): void {
  // Canonicalize nothing: refs/heads/main and other ref aliases must fail closed.
  if (
    typeof branch !== "string" || branch.length > 200 ||
    !/^(feat|fix|chore)\/[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(branch) ||
    branch.includes("..") || branch.includes("//") || branch.includes("@{") ||
    branch.endsWith("/") || branch.split("/").some((part) =>
      part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))
  ) {
    throw new GitHubError("GITHUB_FORBIDDEN");
  }
}

function assertSha(sha: string): void {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new GitHubError("GITHUB_INVALID_REQUEST");
}

/** Transport only. The ControlService owns actor, tenant, task and merge policy. */
export class GitHubAppClient {
  private readonly key: KeyObject;
  private readonly appId: string;
  private readonly fetcher: Fetch;
  private readonly now: () => number;

  constructor(
    configuration: GitHubAppConfiguration,
    options: { fetch?: Fetch; now?: () => number } = {}
  ) {
    this.fetcher = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.appId = configuration.appId;
    try {
      if (!/^[1-9][0-9]*$/.test(this.appId)) throw new Error();
      this.key = createPrivateKey(configuration.privateKey);
      if (this.key.asymmetricKeyType !== "rsa" ||
          (this.key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error();
    } catch {
      throw new GitHubError("GITHUB_INVALID_CONFIGURATION");
    }
  }

  private jwt(): string {
    const now = Math.floor(this.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.appId })).toString("base64url");
    const unsigned = `${header}.${payload}`;
    return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), this.key).toString("base64url")}`;
  }

  private async request<T>(path: string, token: string, method = "GET", body?: unknown, beforeSend?: () => Promise<void>, allowNotFound = false): Promise<T> {
    if (beforeSend) await beforeSend();
    let response: Response;
    try {
      response = await this.fetcher(`https://api.github.com${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          Authorization: `Bearer ${token}`,
          "User-Agent": "JEV-GitHub-App",
          ...(body === undefined ? {} : { "Content-Type": "application/json" })
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
    } catch {
      // Mutations are never retried automatically: timeout may follow a committed write.
      throw new GitHubError("GITHUB_UNAVAILABLE");
    }
    if (allowNotFound && response.status === 404) return null as T;
    if (!response.ok) {
      if (response.status === 429 ||
          (response.status === 403 && (response.headers.has("retry-after") ||
            response.headers.get("x-ratelimit-remaining") === "0"))) {
        const seconds = Number(response.headers.get("retry-after"));
        throw new GitHubError("GITHUB_RATE_LIMITED",
          Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.ceil(seconds), 3600) : undefined);
      }
      if ([401, 403, 404].includes(response.status)) throw new GitHubError("GITHUB_FORBIDDEN");
      if ([409, 422].includes(response.status)) throw new GitHubError("GITHUB_CONFLICT");
      throw new GitHubError("GITHUB_UNAVAILABLE");
    }
    try {
      const result: unknown = await response.json();
      if (result === null || typeof result !== "object") throw new Error();
      return result as T;
    } catch {
      throw new GitHubError("GITHUB_UNAVAILABLE");
    }
  }

  async installation(installationId: number): Promise<{ id: number; account: { id: number; login: string }; suspended_at: string | null }> {
    positiveId(installationId);
    return this.request(`/app/installations/${installationId}`, this.jwt());
  }

  private async token(scope: GitHubRepositoryScope, permissions: GitHubPermissions): Promise<string> {
    return (await this.issueToken(scope, permissions)).token;
  }

  /**
   * Read-only clone credential for exactly one repository (`contents: read`). The caller
   * must hand it only to the workspace clone helper and must never log or persist it.
   */
  async cloneToken(scope: GitHubRepositoryScope): Promise<{ token: string; expiresAt: string }> {
    return this.issueToken(scope, { contents: "read" });
  }

  private async issueToken(scope: GitHubRepositoryScope, permissions: GitHubPermissions): Promise<{ token: string; expiresAt: string }> {
    repositoryPath(scope);
    const result = await this.request<{
      token: string;
      expires_at: string;
      repositories?: Array<{ id: number }>;
      permissions?: Record<string, string>;
    }>(`/app/installations/${scope.installationId}/access_tokens`, this.jwt(), "POST", {
      repository_ids: [scope.repositoryId],
      permissions
    });
    const expiry = Date.parse(result.expires_at);
    if (typeof result.token !== "string" || !result.token ||
        !Number.isFinite(expiry) || expiry <= this.now() + 30_000 ||
        expiry > this.now() + 3_660_000 ||
        !Array.isArray(result.repositories) || result.repositories.length !== 1 ||
        result.repositories[0]?.id !== scope.repositoryId ||
        !result.permissions || typeof result.permissions !== "object" ||
        Object.entries(permissions).some(([name, value]) => result.permissions?.[name] !== value) ||
        Object.entries(result.permissions).some(([name, value]) =>
          !(name === "metadata" && value === "read") &&
          permissions[name as keyof GitHubPermissions] !== value)) {
      throw new GitHubError("GITHUB_FORBIDDEN");
    }
    // No persistent cache. Each operation obtains a fresh repository-scoped token.
    return { token: result.token, expiresAt: new Date(expiry).toISOString() };
  }

  async repository(scope: GitHubRepositoryScope): Promise<{ id: number; full_name: string; default_branch: string }> {
    const path = repositoryPath(scope);
    const result = await this.request<{ id: number; full_name: string; default_branch: string }>(path, await this.token(scope, { contents: "read" }));
    if (result.id !== scope.repositoryId || typeof result.full_name !== "string" ||
        result.full_name.toLowerCase() !== scope.fullName.toLowerCase() || typeof result.default_branch !== "string") {
      throw new GitHubError("GITHUB_FORBIDDEN");
    }
    // GitHub can include temporary credentials (for example temp_clone_token).
    // Return only the public contract, never the upstream response object.
    return { id: result.id, full_name: result.full_name, default_branch: result.default_branch };
  }

  async createBranch(scope: GitHubRepositoryScope, branch: string, baseSha: string, beforeSend?: () => Promise<void>): Promise<{ ref: string; object: { sha: string } }> {
    assertTaskBranch(branch);
    assertSha(baseSha);
    const result = await this.request<{ ref: string; object: { sha: string } }>(`${repositoryPath(scope)}/git/refs`, await this.token(scope, { contents: "write" }), "POST", {
      ref: `refs/heads/${branch}`, sha: baseSha
    }, beforeSend);
    if (result?.ref !== `refs/heads/${branch}` || result?.object?.sha !== baseSha) throw new GitHubError("GITHUB_UNAVAILABLE");
    return { ref: result.ref, object: { sha: result.object.sha } };
  }

  async branch(scope: GitHubRepositoryScope, branch: string): Promise<{ commit: { sha: string } }> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) || branch.includes("..")) {
      throw new GitHubError("GITHUB_INVALID_REQUEST");
    }
    const result = await this.request<{ commit: { sha: string } }>(
      `${repositoryPath(scope)}/branches/${encodeURIComponent(branch)}`, await this.token(scope, { contents: "read" }));
    if (!result.commit || !/^[a-f0-9]{40}$/.test(result.commit.sha)) throw new GitHubError("GITHUB_UNAVAILABLE");
    return result;
  }

  /**
   * Reads fixed paths of one repository at the commit its branch points to now, with a single
   * `contents: read` token. A 404 is absence; every other failure throws. The content is UNTRUSTED.
   */
  async readFiles(scope: GitHubRepositoryScope, branch: string, paths: readonly string[], maxBytes: number):
    Promise<{ sha: string; files: GitHubFileRead[] }> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) || branch.includes("..") ||
        paths.some((path) => !/^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/.test(path))) {
      throw new GitHubError("GITHUB_INVALID_REQUEST");
    }
    const repository = repositoryPath(scope);
    const token = await this.token(scope, { contents: "read" });
    const head = publicResponse(z.object({ commit: z.object({ sha: gitSha }) }),
      await this.request(`${repository}/branches/${encodeURIComponent(branch)}`, token));
    const { sha } = head.commit;
    const read = async (path: string): Promise<GitHubFileRead> => {
      const found = await this.request<Record<string, unknown> | null>(
        `${repository}/contents/${path}?ref=${sha}`, token, "GET", undefined, undefined, true);
      if (found === null) return { status: "absent" };
      if (found.type !== "file") return { status: "unsupported" };
      if (typeof found.size !== "number" || found.size > maxBytes) return { status: "too-large" };
      // The Contents API follows a symlink and answers "file": only the Git tree shows the real mode.
      let tree = sha;
      const segments = path.split("/");
      for (const [index, segment] of segments.entries()) {
        const entry = publicResponse(publicTree, await this.request(`${repository}/git/trees/${tree}`, token))
          .tree.find((candidate) => candidate.path === segment);
        const last = index === segments.length - 1;
        if (!entry || (last
          ? !["100644", "100755"].includes(entry.mode) || entry.sha !== found.sha
          : entry.type !== "tree")) return { status: "unsupported" };
        tree = entry.sha;
      }
      if (found.encoding !== "base64" || typeof found.content !== "string") return { status: "unsupported" };
      const bytes = Buffer.from(found.content, "base64");
      if (bytes.length > maxBytes) return { status: "too-large" };
      try {
        return { status: "file", content: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
      } catch {
        return { status: "unsupported" };
      }
    };
    const files: GitHubFileRead[] = [];
    for (const path of paths) files.push(await read(path));
    return { sha, files };
  }

  async writeFile(scope: GitHubRepositoryScope, input: {
    branch: string; path: string; content: string; message: string; previousBlobSha?: string;
  }, beforeSend?: () => Promise<void>): Promise<{ commit: { sha: string } }> {
    assertTaskBranch(input.branch);
    if (!input.path || input.path.length > 1024 ||
        input.path.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git") ||
        /[\\\x00-\x1f\x7f]/.test(input.path) ||
        !input.message.trim() || input.message.length > 4096 ||
        Buffer.byteLength(input.content) > 1_000_000) throw new GitHubError("GITHUB_INVALID_REQUEST");
    if (input.previousBlobSha !== undefined) assertSha(input.previousBlobSha);
    return this.request(`${repositoryPath(scope)}/contents/${input.path.split("/").map(encodeURIComponent).join("/")}`,
      await this.token(scope, { contents: "write" }), "PUT", {
        branch: input.branch, message: input.message,
        content: Buffer.from(input.content).toString("base64"),
        ...(input.previousBlobSha ? { sha: input.previousBlobSha } : {})
      }, beforeSend);
  }

  /**
   * One commit for several files through the Git Data API. Blobs, tree and commit are unreachable
   * until the final non-force ref update, so `beforeSend` guards only that call. A branch head that
   * already is this operation's commit (parent, tree and marked message) is returned as success.
   * `publish: false` only looks for that commit and never moves the ref.
   */
  async commitFiles(scope: GitHubRepositoryScope, input: {
    branch: string; expectedHeadSha: string; message: string; operationId: string;
    files: readonly GitHubFileChange[]; publish: boolean;
  }, beforeSend?: () => Promise<void>): Promise<{ sha: string }> {
    assertTaskBranch(input.branch);
    assertSha(input.expectedHeadSha);
    if (!input.message.trim() || input.message.length > 4096) throw new GitHubError("GITHUB_INVALID_REQUEST");
    assertFileChanges(input.files);
    const repository = repositoryPath(scope);
    const token = await this.token(scope, { contents: "write" });
    const get = async <T>(schema: z.ZodType<T>, path: string) =>
      publicResponse(schema, await this.request(`${repository}${path}`, token));
    const post = async (path: string, body: unknown) =>
      publicResponse(createdObject, await this.request(`${repository}${path}`, token, "POST", body)).sha;

    const branch = await get(z.object({ protected: z.boolean(), commit: z.object({ sha: gitSha }) }),
      `/branches/${encodeURIComponent(input.branch)}`);
    if (branch.protected) throw new GitHubError("GITHUB_FORBIDDEN");
    const head = branch.commit.sha;
    const message = `${input.message.trimEnd()}\n\nJEV-Operation: ${input.operationId}`;
    let published: z.infer<typeof publicCommit> | undefined;
    if (head !== input.expectedHeadSha) {
      published = await get(publicCommit, `/git/commits/${head}`);
      if (published.parents.length !== 1 || published.parents[0].sha !== input.expectedHeadSha ||
          published.message.trimEnd() !== message) throw new GitHubError("GITHUB_CONFLICT");
    } else if (!input.publish) throw new GitHubError("GITHUB_CONFLICT");

    const baseTree = (await get(publicCommit, `/git/commits/${input.expectedHeadSha}`)).tree.sha;
    const trees = new Map<string, z.infer<typeof publicTree>["tree"]>();
    const entries = async (sha: string) => {
      let found = trees.get(sha);
      if (!found) {
        const tree = await get(publicTree, `/git/trees/${sha}`);
        if (tree.truncated) throw new GitHubError("GITHUB_FORBIDDEN");
        trees.set(sha, found = tree.tree);
      }
      return found;
    };
    /** Mode of the regular file at `path` in the parent commit; undefined when the path is new. */
    const existingMode = async (path: string): Promise<string | undefined> => {
      const parts = path.split("/");
      let tree = baseTree;
      for (const [index, part] of parts.entries()) {
        const matches = (await entries(tree)).filter((entry) => foldName(entry.path) === foldName(part));
        if (!matches.length) return undefined;
        const entry = matches.find((candidate) => candidate.path === part);
        const last = index === parts.length - 1;
        // Case collision, symlink, submodule or file/directory clash.
        if (!entry || matches.length > 1 || (last ? !["100644", "100755"].includes(entry.mode) : entry.type !== "tree")) {
          throw new GitHubError("GITHUB_CONFLICT");
        }
        if (last) return entry.mode;
        tree = entry.sha;
      }
      return undefined;
    };
    const modes: Array<string | undefined> = [];
    for (const file of input.files) {
      const mode = await existingMode(file.path);
      if ("delete" in file && !mode) throw new GitHubError("GITHUB_CONFLICT");
      modes.push(mode);
    }
    const changes = [];
    for (const [index, file] of input.files.entries()) {
      const sha = "delete" in file ? null
        : await post("/git/blobs", { content: ("binary" in file ? file.binary : Buffer.from(file.content)).toString("base64"),
          encoding: "base64" });
      changes.push({ path: file.path, mode: modes[index] ?? "100644", type: "blob", sha });
    }
    const tree = await post("/git/trees", { base_tree: baseTree, tree: changes });
    if (published) {
      if (published.tree.sha !== tree) throw new GitHubError("GITHUB_CONFLICT");
      return { sha: head };
    }
    const sha = await post("/git/commits", { message, tree, parents: [input.expectedHeadSha] });
    const updated = publicResponse(z.object({ object: createdObject }), await this.request(
      `${repository}/git/refs/heads/${input.branch.split("/").map(encodeURIComponent).join("/")}`,
      token, "PATCH", { sha, force: false }, beforeSend));
    if (updated.object.sha !== sha) throw new GitHubError("GITHUB_UNAVAILABLE");
    return { sha };
  }

  async createPullRequest(scope: GitHubRepositoryScope, input: {
    branch: string; base: string; title: string; body: string;
  }, beforeSend?: () => Promise<void>): Promise<{ number: number; html_url: string; head: { sha: string } }> {
    assertTaskBranch(input.branch);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(input.base) ||
        input.base.includes("..") || input.base === input.branch ||
        !input.title.trim() || input.title.length > 256 || input.body.length > 65_536) {
      throw new GitHubError("GITHUB_INVALID_REQUEST");
    }
    return this.request(`${repositoryPath(scope)}/pulls`, await this.token(scope, { contents: "read", pull_requests: "write" }), "POST", {
      head: input.branch, base: input.base, title: input.title, body: input.body
    }, beforeSend);
  }

  async pullRequest(scope: GitHubRepositoryScope, number: number): Promise<z.infer<typeof publicPullRequest>> {
    positiveId(number);
    return publicResponse(publicPullRequest, await this.request(`${repositoryPath(scope)}/pulls/${number}`, await this.token(scope, { pull_requests: "read" })));
  }

  async mergePullRequest(scope: GitHubRepositoryScope, number: number, approvedSha: string, beforeSend?: () => Promise<void>): Promise<{ merged: boolean; sha: string }> {
    positiveId(number); assertSha(approvedSha);
    const result = await this.request<{ merged: boolean; sha: string }>(`${repositoryPath(scope)}/pulls/${number}/merge`,
      await this.token(scope, { contents: "write", pull_requests: "write" }), "PUT", { sha: approvedSha, merge_method: "squash" }, beforeSend);
    if (result.merged === false) throw new GitHubError("GITHUB_CONFLICT");
    if (result.merged !== true || !/^[a-f0-9]{40}$/.test(result.sha)) throw new GitHubError("GITHUB_UNAVAILABLE");
    return { merged: result.merged, sha: result.sha };
  }

  /**
   * Merges an exact commit SHA into `base` (the repository staging branch) via the Merges API.
   * 201 = new merge commit, 204 = already contained (`sha` is then the current tip of `base`). A 409 conflict is never retried.
   * Only `sha` is returned; the upstream response and the token never leave this method.
   */
  async mergeIntoBranch(scope: GitHubRepositoryScope, base: string, headSha: string, beforeSend?: () => Promise<void>):
    Promise<{ merged: true; sha: string; headSha: string; alreadyIntegrated: boolean }> {
    assertSha(headSha);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(base) || base.includes("..")) throw new GitHubError("GITHUB_INVALID_REQUEST");
    const path = `${repositoryPath(scope)}/merges`;
    const token = await this.token(scope, { contents: "write" });
    if (beforeSend) await beforeSend();
    let response: Response;
    try {
      response = await this.fetcher(`https://api.github.com${path}`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
          Authorization: `Bearer ${token}`, "User-Agent": "JEV-GitHub-App", "Content-Type": "application/json" },
        body: JSON.stringify({ base, head: headSha, commit_message: `chore: integrate ${headSha.slice(0, 12)} into ${base}` })
      });
    } catch { throw new GitHubError("GITHUB_UNAVAILABLE"); }
    if (response.status === 204) {
      // headSha is already contained, but it may not be the tip: `sha` is the revision staging must build, so
      // record the current tip of `base` (same token), never the older contained head.
      const tip = await this.request<{ commit?: { sha?: unknown } }>(`${repositoryPath(scope)}/branches/${encodeURIComponent(base)}`, token);
      const tipSha = tip?.commit?.sha;
      if (typeof tipSha !== "string" || !/^[a-f0-9]{40}$/.test(tipSha)) throw new GitHubError("GITHUB_UNAVAILABLE");
      return { merged: true, sha: tipSha, headSha, alreadyIntegrated: true };
    }
    if (response.status === 409 || response.status === 422) throw new GitHubError("GITHUB_CONFLICT");
    if (response.status === 429 || (response.status === 403 && (response.headers.has("retry-after") ||
        response.headers.get("x-ratelimit-remaining") === "0"))) {
      const seconds = Number(response.headers.get("retry-after"));
      throw new GitHubError("GITHUB_RATE_LIMITED", Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.ceil(seconds), 3600) : undefined);
    }
    if ([401, 403, 404].includes(response.status)) throw new GitHubError("GITHUB_FORBIDDEN");
    if (response.status !== 201) throw new GitHubError("GITHUB_UNAVAILABLE");
    let body: unknown;
    try { body = await response.json(); } catch { throw new GitHubError("GITHUB_UNAVAILABLE"); }
    const parsed = z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }).safeParse(body);
    if (!parsed.success) throw new GitHubError("GITHUB_UNAVAILABLE");
    return { merged: true, sha: parsed.data.sha, headSha, alreadyIntegrated: false };
  }

  async checks(scope: GitHubRepositoryScope, sha: string): Promise<{
    checkRuns: unknown; status: unknown; workflowRuns: unknown; observationsOnly: true;
  }> {
    assertSha(sha);
    const path = repositoryPath(scope);
    const token = await this.token(scope, { contents: "read", checks: "read", actions: "read", statuses: "read" });
    const [checkRuns, status, workflowRuns] = await Promise.all([
      this.request(`${path}/commits/${sha}/check-runs?per_page=100`, token),
      this.request(`${path}/commits/${sha}/status?per_page=100`, token),
      this.request(`${path}/actions/runs?head_sha=${sha}&per_page=100`, token)
    ]);
    // Filtered observations are evidence, never an automatic merge authorization.
    return { checkRuns: publicResponse(publicChecks, checkRuns),
      status: publicResponse(publicStatuses, status),
      workflowRuns: publicResponse(publicWorkflows, workflowRuns), observationsOnly: true };
  }

  async pullRequestCommits(scope: GitHubRepositoryScope, number: number): Promise<unknown[]> {
    positiveId(number);
    const path = repositoryPath(scope);
    const token = await this.token(scope, { pull_requests: "read" });
    const commits: unknown[] = [];
    for (let page = 1; page <= 3; page++) {
      const result = await this.request<unknown[]>(`${path}/pulls/${number}/commits?per_page=100&page=${page}`, token);
      if (!Array.isArray(result)) throw new GitHubError("GITHUB_UNAVAILABLE");
      commits.push(...result);
      // GitHub caps this endpoint at 250 commits; never accept its truncated limit.
      if (commits.length >= 250) throw new GitHubError("GITHUB_FORBIDDEN");
      if (result.length < 100) return commits;
    }
    throw new GitHubError("GITHUB_UNAVAILABLE");
  }

  async branchProtection(scope: GitHubRepositoryScope, branch: string): Promise<unknown> {
    return this.request(`${repositoryPath(scope)}/branches/${encodeURIComponent(branch)}/protection`, await this.token(scope, { administration: "read" }));
  }

  async branchBypassAllowances(scope: GitHubRepositoryScope, branch: string): Promise<unknown> {
    repositoryPath(scope);
    const [owner, name] = scope.fullName.split("/");
    return this.request("/graphql", await this.token(scope, { administration: "read", contents: "read" }), "POST", {
      query: "query JEVBranchBypass($owner:String!,$name:String!,$ref:String!){repository(owner:$owner,name:$name){ref(qualifiedName:$ref){branchProtectionRule{bypassPullRequestAllowances(first:1){totalCount}}}}}",
      variables: { owner, name, ref: `refs/heads/${branch}` }
    });
  }

  async codeOwnerErrors(scope: GitHubRepositoryScope, branch: string): Promise<unknown> {
    return this.request(`${repositoryPath(scope)}/codeowners/errors?ref=${encodeURIComponent(branch)}`, await this.token(scope, { contents: "read" }));
  }

  async collaboratorPermission(scope: GitHubRepositoryScope, login: string): Promise<unknown> {
    if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) throw new GitHubError("GITHUB_INVALID_REQUEST");
    return this.request(`${repositoryPath(scope)}/collaborators/${login}/permission`, await this.token(scope, {}));
  }

  async codeOwners(scope: GitHubRepositoryScope, branch: string): Promise<unknown> {
    return this.request(`${repositoryPath(scope)}/contents/.github/CODEOWNERS?ref=${encodeURIComponent(branch)}`,
      await this.token(scope, { contents: "read" }));
  }

  async publicIdentity(scope: GitHubRepositoryScope, login: string): Promise<unknown> {
    if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) throw new GitHubError("GITHUB_INVALID_REQUEST");
    return this.request(`/users/${login}`, await this.token(scope, {}));
  }

  async reviews(scope: GitHubRepositoryScope, number: number): Promise<unknown[]> {
    positiveId(number);
    const path = repositoryPath(scope);
    const token = await this.token(scope, { pull_requests: "read" });
    const reviews: unknown[] = [];
    for (let page = 1; page <= 10; page++) {
      const result = await this.request<unknown[]>(`${path}/pulls/${number}/reviews?per_page=100&page=${page}`, token);
      if (!Array.isArray(result)) throw new GitHubError("GITHUB_UNAVAILABLE");
      reviews.push(...publicResponse(z.array(publicReview), result));
      if (result.length < 100) return reviews;
    }
    // Bounded retrieval must not silently report a partial review history as complete.
    throw new GitHubError("GITHUB_UNAVAILABLE");
  }
}
