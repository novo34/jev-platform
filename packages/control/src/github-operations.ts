import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { authorizeProject, lockActorAuthorization, type AuthenticatedUser, type ProjectPermission } from "@jev/auth";
import { z } from "zod";
import { GitHubAppClient, GitHubError, assertGitHubRepositoryName, assertTaskBranch,
  type GitHubFileChange, type GitHubRepositoryScope } from "./github-app.js";
import { ControlError, type ControlCommand, type ControlContext } from "./types.js";
import { documentationBlocked, VISUAL_WORK_TYPES, assertMigrationsConfirmed,
  readReviewState, readTaskMigrations, visualStagingBlockers } from "./review.js";
import { recordAudit } from "./audit.js";
import { GitHubTechnicalVerification } from "./github-verification.js";

const number = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const taskPayload = z.object({ taskId: z.uuid() }).strict();
const pullPayload = z.object({ number }).strict();
const filePayload = taskPayload.extend({ path: z.string().min(1).max(1024), content: z.string().max(1_000_000),
  message: z.string().min(1).max(4096), previousBlobSha: sha.optional() }).strict();
const commitPayload = taskPayload.extend({ expectedHeadSha: sha, message: z.string().min(1).max(4096),
  files: z.array(z.union([
    z.object({ path: z.string().min(1).max(1024), content: z.string().max(1_000_000) }).strict(),
    z.object({ path: z.string().min(1).max(1024), delete: z.literal(true) }).strict(),
    // Only the apply route sends this form (public and runner routes refuse assetId); handoffId is the step it served.
    z.object({ path: z.string().min(1).max(1024), assetId: z.uuid(), handoffId: z.uuid() }).strict()
  ])).min(1).max(100) }).strict();
const prPayload = taskPayload.extend({ title: z.string().min(1).max(256), body: z.string().max(65_536) }).strict();
const mergePayload = taskPayload.extend({ number, approvedSha: sha,
  migrationIds: z.array(z.string().max(1024)).max(1000).optional(), migrationsUndetermined: z.boolean().optional() }).strict();
const integratePayload = taskPayload.extend({ headSha: sha }).strict();
/** main is production (PLT-013): the only branch a merge promotes to. */
const PRODUCTION_BRANCH = "main";
/** Branches that can never be a staging integration target, whatever the repository row says. */
const protectedTargets = ["main", "master", "production", "prod"];

const writes = new Set<string>(["GITHUB_CREATE_BRANCH", "GITHUB_WRITE_FILE", "GITHUB_COMMIT_FILES", "GITHUB_CREATE_PR", "GITHUB_MERGE_PR", "GITHUB_INTEGRATE_STAGING"]);
const requiredChecks = z.array(z.object({ name: z.string().min(1), appId: number }).strict()).min(1);
const mergePolicySchema = z.union([
  z.object({ approvalMode: z.literal("independent").optional(),
    trustedReviewerIds: z.array(number).min(1), requiredChecks }).strict(),
  z.object({ approvalMode: z.literal("single_operator"), requiredChecks }).strict()
]);
export type GitHubMergePolicy = z.infer<typeof mergePolicySchema>;
type Scope = GitHubRepositoryScope & { organizationId: string; repositoryKey: string; defaultBranch: string; stagingBranch: string | null;
  selfRepository: boolean };

/** PLT-028: the file name must say what the bytes are. */
export function matchesImagePath(path: string, mime: string): boolean {
  const pattern: Record<string, RegExp> = { "image/png": /\.png$/i, "image/jpeg": /\.jpe?g$/i, "image/webp": /\.webp$/i };
  return pattern[mime]?.test(path) === true;
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new GitHubError("GITHUB_INVALID_REQUEST");
  return result.data;
}

/** Subordinate to ControlService authorization; no independently exposed API. */
export class GitHubOperations {
  private readonly policy?: GitHubMergePolicy;
  private readonly verification: GitHubTechnicalVerification;
  constructor(private readonly pool: Pool, private readonly app: GitHubAppClient, policy?: GitHubMergePolicy,
    verificationKeys: unknown = [],
    /** PLT-038: `JEV_SELF_DEVELOPMENT=1`. Without it nothing is written to JEV's own repositories. */
    private readonly selfDevelopment = false) {
    this.verification = new GitHubTechnicalVerification(verificationKeys);
    if (policy !== undefined) {
      const result = mergePolicySchema.safeParse(policy);
      if (!result.success) throw new GitHubError("GITHUB_INVALID_CONFIGURATION");
      this.policy = result.data;
    }
  }

  private async scope(db: Pool | PoolClient, command: ControlCommand, context: ControlContext): Promise<Scope> {
    const repositoryKey = parse(z.uuid(), command.targetId);
    const result = await db.query(
      `SELECT r.id,r.full_name,r.external_repository_id,r.default_branch,r.staging_branch,g.installation_id,
          jev_is_self_repository(r.full_name) AS self_repository
        FROM repositories r JOIN projects p ON p.id=r.project_id
        JOIN github_repository_installations l ON l.repository_id=r.id
        JOIN github_installations g ON g.installation_id=l.installation_id AND g.organization_id=p.organization_id
        WHERE r.id=$1 AND r.project_id=$2 AND p.organization_id=$3 AND p.status='ACTIVE'`,
      [repositoryKey, command.projectId, context.actor.organizationId]
    );
    const row = result.rows[0];
    if (!row) throw new GitHubError("GITHUB_FORBIDDEN");
    return { installationId: parse(number, Number(row.installation_id)),
      repositoryId: parse(number, Number(row.external_repository_id)), fullName: row.full_name,
      organizationId: context.actor.organizationId, repositoryKey, defaultBranch: row.default_branch, stagingBranch: row.staging_branch,
      selfRepository: row.self_repository };
  }

  /**
   * Read-only clone token for a repository registered to the project (system call for the
   * workspace job; no actor). The repository must belong to the project, be linked to an
   * installation of the project's organization and the project must be ACTIVE.
   * The token is returned to the caller only; it is never logged, audited or stored.
   */
  async cloneToken(projectId: string, repoFullName: string): Promise<{ token: string; expiresAt: string }> {
    const project = parse(z.uuid(), projectId);
    assertGitHubRepositoryName(repoFullName);
    const result = await this.pool.query(
      `SELECT r.id,r.full_name,r.external_repository_id,g.installation_id
        FROM repositories r JOIN projects p ON p.id=r.project_id
        JOIN github_repository_installations l ON l.repository_id=r.id
        JOIN github_installations g ON g.installation_id=l.installation_id AND g.organization_id=p.organization_id
        WHERE r.project_id=$1 AND lower(r.full_name)=lower($2) AND p.status='ACTIVE'`,
      [project, repoFullName]
    );
    if (result.rows.length !== 1) throw new GitHubError("GITHUB_FORBIDDEN");
    const row = result.rows[0];
    return this.app.cloneToken({ installationId: parse(number, Number(row.installation_id)),
      repositoryId: parse(number, Number(row.external_repository_id)), fullName: row.full_name });
  }

  /**
   * Read-only files of a repository registered to the project (system call for context
   * building; the caller has authorized the project). Null: the repository is not connected to
   * an installation of the project's organization. Every other problem throws.
   */
  async readRepositoryFiles(projectId: string, repoFullName: string, paths: readonly string[], maxBytes: number) {
    const row = (await this.pool.query(
      `SELECT r.full_name,r.external_repository_id,r.default_branch,g.installation_id,p.status
        FROM repositories r JOIN projects p ON p.id=r.project_id
        LEFT JOIN github_repository_installations l ON l.repository_id=r.id
        LEFT JOIN github_installations g ON g.installation_id=l.installation_id AND g.organization_id=p.organization_id
        WHERE r.project_id=$1 AND r.full_name=$2 AND r.provider='github'`,
      [parse(z.uuid(), projectId), repoFullName]
    )).rows[0];
    if (!row?.installation_id) return null;
    if (row.status !== "ACTIVE") throw new GitHubError("GITHUB_FORBIDDEN");
    return this.app.readFiles({ installationId: parse(number, Number(row.installation_id)),
      repositoryId: parse(number, Number(row.external_repository_id)), fullName: row.full_name },
    row.default_branch, paths, maxBytes);
  }

  private async task(db: Pool | PoolClient, command: ControlCommand, scope: Scope, taskId: string, ...expected: string[]): Promise<string> {
    const result = await db.query<{ branch_name: string | null; status: string }>(
      `SELECT t.branch_name,t.status FROM tasks t JOIN projects p ON p.id=t.project_id
        WHERE t.id=$1 AND t.project_id=$2 AND t.repository_id=$3 AND p.organization_id=$4
          AND NOT EXISTS (SELECT 1 FROM tasks other WHERE other.project_id=t.project_id
            AND other.repository_id=t.repository_id AND other.id<>t.id
            AND COALESCE(other.branch_name,'feat/jev-'||other.id::text)=COALESCE(t.branch_name,'feat/jev-'||t.id::text))`,
      [taskId, command.projectId, scope.repositoryKey, scope.organizationId]
    );
    const row = result.rows[0];
    if (!row || !expected.includes(row.status)) throw new GitHubError("GITHUB_FORBIDDEN");
    const branch = row.branch_name ?? `feat/jev-${taskId}`;
    assertTaskBranch(branch);
    if ([scope.defaultBranch, scope.stagingBranch, "main", "master"].includes(branch)) throw new GitHubError("GITHUB_FORBIDDEN");
    return branch;
  }

  async execute(command: ControlCommand, context: ControlContext, permission: ProjectPermission): Promise<unknown> {
    const scope = await this.scope(this.pool, command, context);
    if (!writes.has(command.action)) {
      switch (command.action) {
        case "GITHUB_READ_REPOSITORY":
          parse(z.object({}).strict(), command.payload ?? {});
          return this.app.repository(scope);
        case "GITHUB_READ_PR": return this.app.pullRequest(scope, parse(pullPayload, command.payload).number);
        case "GITHUB_READ_REVIEWS": return this.app.reviews(scope, parse(pullPayload, command.payload).number);
        case "GITHUB_READ_CHECKS": return this.app.checks(scope, parse(z.object({ sha }).strict(), command.payload).sha);
        default: throw new GitHubError("GITHUB_INVALID_REQUEST");
      }
    }
    if (scope.selfRepository && !this.selfDevelopment) throw new ControlError("CONFLICT", "SELF_DEVELOPMENT_DISABLED");
    // It records no path, so the approver would not see a gate being changed: use GITHUB_COMMIT_FILES.
    if (scope.selfRepository && command.action === "GITHUB_WRITE_FILE") throw new ControlError("CONFLICT", "USE_COMMIT_FILES");
    const payload = command.action === "GITHUB_WRITE_FILE" ? parse(filePayload, command.payload) :
      command.action === "GITHUB_COMMIT_FILES" ? parse(commitPayload, command.payload) :
      command.action === "GITHUB_CREATE_PR" ? parse(prPayload, command.payload) :
      command.action === "GITHUB_MERGE_PR" ? parse(mergePayload, command.payload) :
      command.action === "GITHUB_INTEGRATE_STAGING" ? parse(integratePayload, command.payload) : parse(taskPayload, command.payload);
    const requiredStatus = command.action === "GITHUB_MERGE_PR" ? "APPROVED" : command.action === "GITHUB_INTEGRATE_STAGING" ? "VERIFIED" : "RUNNING";
    // A merged task is DONE: repeating its command must still return the recorded result.
    await this.task(this.pool, command, scope, payload.taskId, requiredStatus,
      ...(command.action === "GITHUB_MERGE_PR" ? ["DONE"] : []));
    // The migration confirmation is checked on every attempt; it does not identify the merge.
    const { migrationIds: _ids, migrationsUndetermined: _undetermined, ...identity } = payload as z.infer<typeof mergePayload>;
    const fingerprint = createHash("sha256").update(JSON.stringify({ action: command.action, repository: scope.repositoryKey, payload: identity })).digest("hex");
    // An image serves one step; its handoff is reserved with the operation (migration 0052).
    const handoffs = new Set(command.action === "GITHUB_COMMIT_FILES"
      ? (payload as z.infer<typeof commitPayload>).files.flatMap((file) => "handoffId" in file ? [file.handoffId.toLowerCase()] : []) : []);
    if (handoffs.size > 1) throw new GitHubError("GITHUB_INVALID_REQUEST");
    const db = await this.pool.connect();
    let sent = false;
    let ownedReservation = false;
    let reconcile = false;
    try {
      await db.query("BEGIN");
      const reserved = await db.query(
        `INSERT INTO github_operations(organization_id,project_id,repository_id,task_id,actor_id,command_id,action,request_hash,status,handoff_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',$9) ON CONFLICT(organization_id,command_id) DO NOTHING RETURNING command_id`,
        [context.actor.organizationId, command.projectId, scope.repositoryKey, payload.taskId,
          context.actor.id, command.commandId, command.action, fingerprint, [...handoffs][0] ?? null]
      );
      if (reserved.rowCount !== 1) {
        const old = (await db.query(
          `SELECT actor_id,request_hash,status,result FROM github_operations WHERE organization_id=$1 AND command_id=$2`,
          [context.actor.organizationId, command.commandId])).rows[0];
        if (old?.actor_id !== context.actor.id || old.request_hash !== fingerprint) throw new GitHubError("GITHUB_CONFLICT");
        if (old.status === "SUCCESS") { await db.query("ROLLBACK"); return old.result; }
        if (old.status === "FAILED") {
          const retried = await db.query(
            "UPDATE github_operations SET status='PENDING',result=NULL WHERE organization_id=$1 AND command_id=$2 AND status='FAILED' RETURNING command_id",
            [context.actor.organizationId, command.commandId]);
          if (retried.rowCount !== 1) throw new GitHubError("GITHUB_CONFLICT");
        } else if (command.action === "GITHUB_COMMIT_FILES" || command.action === "GITHUB_MERGE_PR") {
          // PENDING/UNKNOWN: only adopt what this command already published or merged; never send again.
          reconcile = true;
        } else throw new GitHubError("GITHUB_CONFLICT");
      }
      await recordAudit(db, context, { ...command, action: "GITHUB_OPERATION_AUTHORIZED" }, "SUCCESS", {
        requestedAction: command.action, taskId: payload.taskId
      });
      await db.query("COMMIT");
      ownedReservation = !reconcile;
      await db.query("BEGIN");
      await db.query("SELECT jev_lock_project_scope($1::uuid)", [command.projectId]);
      await lockActorAuthorization(db, context.actor.id, command.projectId);
      const activeActor = await this.activeActor(db, context, command.projectId, permission);
      const lockedScope = await this.scope(db, command, context);
      if (JSON.stringify(lockedScope) !== JSON.stringify(scope)) throw new GitHubError("GITHUB_CONFLICT");
      if (reconcile) {
        // The original request may have finished while this one waited for the project lock.
        const current = (await db.query("SELECT status,result FROM github_operations WHERE organization_id=$1 AND command_id=$2",
          [context.actor.organizationId, command.commandId])).rows[0];
        if (current.status === "SUCCESS") { await db.query("ROLLBACK"); return current.result; }
        if (current.status === "FAILED") throw new GitHubError("GITHUB_CONFLICT");
      }
      const branch = await this.task(db, command, scope, payload.taskId, requiredStatus);
      let verifyBeforeMerge: (() => void) | undefined;
      const beforeSend = async () => {
        const current = await this.activeActor(db, context, command.projectId, permission);
        if ((command.action === "GITHUB_MERGE_PR" || command.action === "GITHUB_INTEGRATE_STAGING") && current.role !== "ADMIN") throw new GitHubError("GITHUB_FORBIDDEN");
        verifyBeforeMerge?.();
        sent = true;
      };
      let result: unknown;
      let promotion: Record<string, unknown> | undefined;
      switch (command.action) {
        case "GITHUB_CREATE_BRANCH": {
          const base = await this.app.branch(scope, scope.defaultBranch);
          result = await this.app.createBranch(scope, branch, base.commit.sha, beforeSend); break;
        }
        case "GITHUB_WRITE_FILE": {
          const input = parse(filePayload, payload);
          const written = await this.app.writeFile(scope, { ...input, branch }, beforeSend);
          result = { commit: { sha: parse(sha, written.commit?.sha) }, branch }; break;
        }
        case "GITHUB_COMMIT_FILES": {
          const input = parse(commitPayload, payload);
          const operationId = createHash("sha256")
            .update(JSON.stringify([context.actor.organizationId, command.commandId, fingerprint])).digest("hex");
          const files = await this.changes(db, command.projectId, input.taskId, input.files);
          const commit = await this.app.commitFiles(scope, { ...input, files, branch, operationId, publish: !reconcile }, beforeSend);
          // Paths, sizes and SHAs only: this is what reaches the ledger and the audit trail. For an image it is
          // also the evidence the verifier and the plan rely on: which bytes, for which step.
          result = { commit, branch, expectedHeadSha: input.expectedHeadSha, files: files.map((file, index) =>
            "delete" in file ? { path: file.path, deleted: true }
              : "binary" in file ? { path: file.path, bytes: file.binary.length, assetId: (input.files[index] as { assetId: string }).assetId,
                sha256: createHash("sha256").update(file.binary).digest("hex"), handoffId: (input.files[index] as { handoffId: string }).handoffId.toLowerCase() }
                : { path: file.path, bytes: Buffer.byteLength(file.content) }) };
          break;
        }
        case "GITHUB_CREATE_PR": {
          const input = parse(prPayload, payload);
          const pr = await this.app.createPullRequest(scope, { ...input, branch, base: scope.defaultBranch }, beforeSend);
          const prNumber = parse(number, pr.number);
          result = { number: prNumber, html_url: `https://github.com/${scope.fullName}/pull/${prNumber}`, head: { sha: parse(sha, pr.head?.sha) } }; break;
        }
        case "GITHUB_MERGE_PR": {
          const input = parse(mergePayload, payload);
          let merged: { merged: boolean; sha: string };
          let migrations: { ids: string[]; undetermined: boolean };
          if (reconcile) {
            // Authorized before it was sent. GitHub is asked first: an unmerged request is released even if its
            // approval predates the migration list; adopting a merge still needs that approval.
            if (activeActor.role !== "ADMIN") throw new GitHubError("GITHUB_FORBIDDEN");
            const pr = await this.app.pullRequest(scope, input.number);
            if (pr.merged === false) {
              // shortcut: after 10 minutes an unmerged request is taken as never applied; GitHub merges synchronously.
              await db.query(`UPDATE github_operations SET status='FAILED' WHERE organization_id=$1 AND command_id=$2
                AND created_at < NOW() - INTERVAL '10 minutes'`, [context.actor.organizationId, command.commandId]);
              await db.query("COMMIT");
              throw new ControlError("CONFLICT", "MERGE_NOT_CONFIRMED");
            }
            if (pr.merged !== true || pr.head.sha !== input.approvedSha || pr.head.ref !== branch ||
                pr.head.repo?.id !== scope.repositoryId || pr.base.repo?.id !== scope.repositoryId ||
                pr.base.ref !== PRODUCTION_BRANCH) throw new GitHubError("GITHUB_FORBIDDEN");
            migrations = await this.confirmedApproval(db, command, context, scope, input);
            merged = { merged: true, sha: parse(sha, pr.merge_commit_sha) };
          } else {
            const authorized = await this.authorizeMerge(db, command, { ...context, actor: activeActor }, scope, branch, input);
            verifyBeforeMerge = authorized.verify;
            migrations = authorized.migrations;
            merged = await this.app.mergePullRequest(scope, input.number, input.approvedSha, beforeSend);
          }
          promotion = { status: "PROMOTED_TO_MAIN", source_commit: input.approvedSha,
            production_pr: `https://github.com/${scope.fullName}/pull/${input.number}`, promoted_commit: merged.sha,
            promoted_migration_ids: migrations.ids, migrations_undetermined: migrations.undetermined };
          result = { ...merged, promotion };
          break;
        }
        case "GITHUB_INTEGRATE_STAGING": {
          const input = parse(integratePayload, payload);
          const target = scope.stagingBranch;
          // Never main/master/default/production; the task branch itself is rejected by task().
          if (!target || target === branch || [scope.defaultBranch, ...protectedTargets].includes(target)) throw new GitHubError("GITHUB_FORBIDDEN");
          verifyBeforeMerge = await this.authorizeIntegration(db, command, scope, branch, input);
          result = await this.app.mergeIntoBranch(scope, target, input.headSha, beforeSend);
          break;
        }
        default: throw new GitHubError("GITHUB_INVALID_REQUEST");
      }
      await db.query("UPDATE github_operations SET status='SUCCESS',result=$3::jsonb WHERE organization_id=$1 AND command_id=$2",
        [context.actor.organizationId, command.commandId, JSON.stringify(result)]);
      // Same transaction as the ledger result: DONE and its promotion exist together or not at all.
      if (promotion) {
        await db.query("SELECT jev_transition_task($1,'DONE','USER',$2,'production_promotion',$3::jsonb)",
          [payload.taskId, context.actor.id, JSON.stringify({ promotion })]);
      }
      await recordAudit(db, context, command, "SUCCESS", { taskId: payload.taskId,
        ...(command.action === "GITHUB_COMMIT_FILES" ? result as object : {}), ...(promotion ? { promotion } : {}) });
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      const definitelyRejected = error instanceof GitHubError &&
        ["GITHUB_FORBIDDEN", "GITHUB_RATE_LIMITED", "GITHUB_CONFLICT"].includes(error.code);
      if (ownedReservation) await db.query("UPDATE github_operations SET status=$3 WHERE organization_id=$1 AND command_id=$2",
        [context.actor.organizationId, command.commandId, sent && !definitelyRejected ? "UNKNOWN" : "FAILED"]);
      // Migration 0047: another active task holds these files; repeating the command would not help.
      if ((error as { code?: string }).code === "JV001") throw new ControlError("CONFLICT", "RESOURCE_LOCKED");
      // Migration 0051: the merge was not sent.
      // Migration 0056: the merge was not sent.
      if ((error as { code?: string }).code === "JV003") throw new ControlError("CONFLICT", "ROLLBACK_NOT_PROVEN");
      if ((error as { code?: string }).code === "JV002") throw new ControlError("CONFLICT", "DOCUMENTATION_IMPACT_UNRESOLVED");
      throw error instanceof GitHubError || error instanceof ControlError ? error : new GitHubError("GITHUB_UNAVAILABLE");
    } finally { db.release(); }
  }

  /** PLT-028: an asset reference becomes bytes only for an accepted asset of this task, under its own extension. */
  private async changes(db: PoolClient, projectId: string, taskId: string,
    files: z.infer<typeof commitPayload>["files"]): Promise<GitHubFileChange[]> {
    return Promise.all(files.map(async (file) => {
      if (!("assetId" in file)) return file;
      const asset = (await db.query(
        `SELECT a.content, a.mime_type FROM visual_assets a
           JOIN visual_asset_reviews r ON r.asset_id = a.id AND r.decision = 'ACCEPTED'
           JOIN execution_step_handoffs h ON h.id = $4 AND h.task_id = a.task_id
          WHERE a.id = $1 AND a.task_id = $2 AND a.project_id = $3`, [file.assetId, taskId, projectId, file.handoffId])).rows[0];
      if (!asset) throw new ControlError("CONFLICT", "ASSET_NOT_ACCEPTED");
      if (!matchesImagePath(file.path, asset.mime_type)) throw new ControlError("CONFLICT", "ASSET_PATH_TYPE_MISMATCH");
      return { path: file.path, binary: asset.content as Buffer };
    }));
  }

  private async activeActor(db: PoolClient, context: ControlContext, projectId: string, permission: ProjectPermission): Promise<AuthenticatedUser> {
    const result = await db.query(
      `SELECT u.* FROM users u JOIN auth_sessions s ON s.user_id=u.id
        JOIN github_user_identities i ON i.user_id=u.id AND i.organization_id=u.organization_id
        WHERE u.id=$1 AND u.organization_id=$2 AND u.status='ACTIVE' AND s.id=$3 AND s.expires_at>clock_timestamp()
        FOR SHARE OF s`, [context.actor.id, context.actor.organizationId, context.actor.sessionId]);
    const row = result.rows[0];
    if (!row) throw new GitHubError("GITHUB_FORBIDDEN");
    const actor: AuthenticatedUser = { id: row.id, organizationId: row.organization_id,
      role: row.role, sessionId: context.actor.sessionId, email: row.email, displayName: row.display_name };
    try { await authorizeProject(db, actor, projectId, permission); }
    catch { throw new GitHubError("GITHUB_FORBIDDEN"); }
    return actor;
  }

  /**
   * PLT-021, read only: which local evidence GITHUB_MERGE_PR would miss right now. Empty does not
   * authorize anything: the merge repeats these checks under lock and also asks GitHub.
   */
  async mergeBlockers(input: { organizationId: string; projectId: string; repositoryId: string; repositoryFullName: string;
    taskId: string; userId: string; pullRequestNumber: number; commitSha: string }): Promise<string[]> {
    const reasons: string[] = [];
    if (!this.policy) reasons.push("MERGE_POLICY_NOT_CONFIGURED");
    const local = (await this.pool.query(
      `SELECT EXISTS (SELECT 1 FROM github_user_identities WHERE organization_id=$1 AND user_id=$2) AS identity,
              EXISTS (SELECT 1 FROM github_repository_installations WHERE repository_id=$3) AS connected,
              (SELECT default_branch FROM repositories WHERE id=$3) AS branch,
              (SELECT jev_is_self_repository(full_name) FROM repositories WHERE id=$3) AS self,
              jev_rollback_proven($3) AS rollback_proven,
              (SELECT evidence FROM approvals WHERE task_id=$4 AND decision='APPROVED' AND NOT stale
                AND commit_sha=$5 AND pull_request_url=$6 LIMIT 1) AS approval`,
      [input.organizationId, input.userId, input.repositoryId, input.taskId, input.commitSha,
        `https://github.com/${input.repositoryFullName}/pull/${input.pullRequestNumber}`])).rows[0];
    if (!local.identity) reasons.push("GITHUB_IDENTITY_REQUIRED");
    if (!local.connected) reasons.push("REPOSITORY_NOT_CONNECTED");
    if (local.self && !this.selfDevelopment) reasons.push("SELF_DEVELOPMENT_DISABLED");
    if (local.self && !local.rollback_proven) reasons.push("ROLLBACK_NOT_PROVEN");
    if (local.branch !== PRODUCTION_BRANCH) reasons.push("PRODUCTION_BRANCH_NOT_MAIN");
    if (!local.approval) reasons.push("APPROVAL_MISSING");
    else {
      try { this.approvedMigrations(local.approval, await readTaskMigrations(this.pool, input.taskId)); }
      catch (error) {
        if (!(error instanceof ControlError)) throw error;
        reasons.push(error.message);
      }
    }
    const state = await readReviewState(this.pool, input.projectId, input.taskId);
    if (state) reasons.push(...visualStagingBlockers(state));
    try {
      await this.verificationAssertion(this.pool,
        { organizationId: input.organizationId, repositoryKey: input.repositoryId, fullName: input.repositoryFullName },
        input.projectId, input.taskId, input.pullRequestNumber, input.commitSha);
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      reasons.push("SIGNED_EVIDENCE_MISSING");
    }
    return reasons;
  }

  /**
   * Read only, for a typed refusal before GITHUB_INTEGRATE_STAGING: the branch moved or the signed evidence
   * does not hold. It authorizes nothing; the integration repeats both checks under lock.
   */
  async integrationRefusal(command: ControlCommand, context: ControlContext, taskId: string,
    pullRequestNumber: number, commitSha: string): Promise<"SHA_MOVED" | "NOT_SIGNED" | null> {
    const scope = await this.scope(this.pool, command, context);
    const branch = await this.task(this.pool, command, scope, taskId, "VERIFIED");
    if ((await this.app.branch(scope, branch)).commit.sha !== commitSha) return "SHA_MOVED";
    try {
      await this.verificationAssertion(this.pool, scope, command.projectId, taskId, pullRequestNumber, commitSha);
    } catch (error) {
      if (error instanceof GitHubError && error.code === "GITHUB_FORBIDDEN") return "NOT_SIGNED";
      throw error;
    }
    return null;
  }

  /** Signed independent verification for the task's current cycle; merges read it under the project lock. */
  private async verificationAssertion(db: Pool | PoolClient, scope: Pick<Scope, "organizationId" | "repositoryKey" | "fullName">, projectId: string, taskId: string,
    pullRequestNumber: number, commitSha: string): Promise<() => void> {
    // Read under the existing project lock: Task transitions cannot substitute
    // evidence or start a new verification cycle while a merge is authorized.
    const verification = (await db.query(
      `SELECT h.evidence->'technicalVerification' AS evidence,h.created_at,
        v.id AS cycle_id,v.created_at AS cycle_started_at,
        (SELECT count(*) FROM task_state_history x WHERE x.task_id=h.task_id
          AND x.to_status='VERIFYING' AND x.created_at=v.created_at) AS cycle_count,
        (SELECT count(*) FROM task_state_history x WHERE x.task_id=h.task_id
          AND x.to_status='VERIFIED' AND x.created_at=h.created_at) AS report_count
        FROM task_state_history h
        CROSS JOIN LATERAL (SELECT id,created_at FROM task_state_history
          WHERE task_id=$1 AND to_status='VERIFYING' ORDER BY created_at DESC,id DESC LIMIT 1) v
        WHERE h.task_id=$1 AND h.to_status='VERIFIED'
        ORDER BY h.created_at DESC,h.id DESC LIMIT 1`, [taskId])).rows[0];
    if (!verification?.cycle_started_at || Number(verification.cycle_count) !== 1 || Number(verification.report_count) !== 1 ||
        verification.created_at < verification.cycle_started_at) {
      throw new GitHubError("GITHUB_FORBIDDEN");
    }
    const assertVerification = () => this.verification.assert(verification.evidence, { organizationId: scope.organizationId,
      projectId: projectId, repositoryId: scope.repositoryKey, taskId: taskId,
      verificationCycleId: verification.cycle_id,
      repositoryFullName: scope.fullName, pullRequestNumber: pullRequestNumber, commitSha: commitSha },
      verification.cycle_started_at, verification.created_at);
    assertVerification();
    return assertVerification;
  }

  /** Integration into staging: VERIFIED task, exact head SHA on the task branch, signed evidence bound to that SHA. */
  private async authorizeIntegration(db: PoolClient, command: ControlCommand, scope: Scope, branch: string,
    input: z.infer<typeof integratePayload>): Promise<() => void> {
    const head = await this.app.branch(scope, branch);
    if (head.commit.sha !== input.headSha) throw new GitHubError("GITHUB_FORBIDDEN");
    // The signed report is bound to the pull request this task opened through the controlled path.
    const prs = await db.query(
      `SELECT result->>'number' AS number FROM github_operations
        WHERE organization_id=$1 AND project_id=$2 AND repository_id=$3 AND task_id=$4
          AND action='GITHUB_CREATE_PR' AND status='SUCCESS'`,
      [scope.organizationId, command.projectId, scope.repositoryKey, input.taskId]);
    if (prs.rowCount !== 1) throw new GitHubError("GITHUB_FORBIDDEN");
    const number = Number(prs.rows[0].number);
    if (!Number.isSafeInteger(number) || number <= 0) throw new GitHubError("GITHUB_FORBIDDEN");
    return this.verificationAssertion(db, scope, command.projectId, input.taskId, number, input.headSha);
  }

  /** The list the approval recorded must still be what the task changes. Older approvals recorded none. */
  private approvedMigrations(evidence: { migrationIds?: string[]; migrationsUndetermined?: boolean },
    actual: { ids: string[]; undetermined: boolean }): void {
    if (!Array.isArray(evidence.migrationIds)) throw new ControlError("CONFLICT", "APPROVAL_WITHOUT_MIGRATIONS");
    assertMigrationsConfirmed(evidence, actual);
  }

  /** Current approval of exactly this SHA and pull request, with the migrations confirmed again for the merge. */
  private async confirmedApproval(db: PoolClient, command: ControlCommand, context: ControlContext, scope: Scope,
    input: z.infer<typeof mergePayload>): Promise<{ ids: string[]; undetermined: boolean }> {
    const approval = await db.query(
      `SELECT a.evidence FROM approvals a JOIN tasks t ON t.id=a.task_id JOIN projects p ON p.id=t.project_id
        WHERE a.task_id=$1 AND t.project_id=$2 AND p.organization_id=$3 AND t.status='APPROVED'
          AND a.decision='APPROVED' AND NOT a.stale AND a.commit_sha=$4 AND a.pull_request_url=$5`,
      [input.taskId, command.projectId, context.actor.organizationId, input.approvedSha,
        `https://github.com/${scope.fullName}/pull/${input.number}`]
    );
    if (approval.rowCount !== 1) throw new GitHubError("GITHUB_FORBIDDEN");
    const actual = await readTaskMigrations(db, input.taskId);
    const evidence = approval.rows[0].evidence;
    this.approvedMigrations(evidence, actual);
    assertMigrationsConfirmed(input, actual);
    return { ids: evidence.migrationIds, undetermined: actual.undetermined };
  }

  /** Check merge policy, signed cycle evidence, and GitHub state while the project row is locked. */
  private async authorizeMerge(db: PoolClient, command: ControlCommand, context: ControlContext, scope: Scope, branch: string,
    input: z.infer<typeof mergePayload>): Promise<{ verify: () => void; migrations: { ids: string[]; undetermined: boolean } }> {
    if (!this.policy || context.actor.role !== "ADMIN" || scope.defaultBranch !== PRODUCTION_BRANCH) throw new GitHubError("GITHUB_FORBIDDEN");
    const pr = await this.app.pullRequest(scope, input.number);
    if (pr.state !== "open" || pr.draft !== false || pr.head?.sha !== input.approvedSha || pr.head.ref !== branch ||
        pr.head.repo?.id !== scope.repositoryId || pr.base?.repo?.id !== scope.repositoryId ||
        pr.base.ref !== scope.defaultBranch || !pr.user || !number.safeParse(pr.user.id).success) throw new GitHubError("GITHUB_FORBIDDEN");
    // Again under the project lock: an impact may have been recorded after the reservation.
    if (await documentationBlocked(db, input.taskId)) throw new ControlError("CONFLICT", "DOCUMENTATION_IMPACT_UNRESOLVED");
    const migrations = await this.confirmedApproval(db, command, context, scope, input);
    // PLT-028/029: the person who approved compared this commit on staging, and it is still what staging shows.
    const state = await readReviewState(db, command.projectId, input.taskId);
    if (!state || visualStagingBlockers(state).length || (VISUAL_WORK_TYPES.includes(state.workType) && state.commitSha !== input.approvedSha)) {
      throw new ControlError("CONFLICT", "VISUAL_STAGING_REQUIRED");
    }
    const assertVerification = await this.verificationAssertion(db, scope, command.projectId, input.taskId, input.number, input.approvedSha);
    const observations = await this.app.checks(scope, input.approvedSha);
    const checks = z.object({ total_count: z.number().int().nonnegative(), check_runs: z.array(z.object({
      id: number, name: z.string(), head_sha: sha, status: z.string(), conclusion: z.string().nullable(), app: z.object({ id: number })
    })) }).safeParse(observations.checkRuns);
    if (!checks.success || checks.data.total_count !== checks.data.check_runs.length) throw new GitHubError("GITHUB_FORBIDDEN");
    for (const required of this.policy.requiredChecks) {
      const latest = checks.data.check_runs.filter((item) => item.name === required.name && item.app.id === required.appId)
        .sort((a, b) => b.id - a.id)[0];
      if (!latest || latest.head_sha !== input.approvedSha || latest.status !== "completed" || latest.conclusion !== "success") {
        throw new GitHubError("GITHUB_FORBIDDEN");
      }
    }
    const reviews = z.array(z.object({ id: number, commit_id: sha, state: z.string(), user: z.object({ id: number, login: z.string() }) })).safeParse(await this.app.reviews(scope, input.number));
    if (!reviews.success) throw new GitHubError("GITHUB_FORBIDDEN");
    const writers = await db.query(
      `SELECT DISTINCT o.actor_id,i.github_user_id FROM github_operations o
        LEFT JOIN github_user_identities i ON i.organization_id=o.organization_id AND i.user_id=o.actor_id
        WHERE o.organization_id=$1 AND o.project_id=$2 AND o.repository_id=$3 AND o.task_id=$4
          AND o.action IN ('GITHUB_CREATE_BRANCH','GITHUB_WRITE_FILE','GITHUB_COMMIT_FILES','GITHUB_CREATE_PR')
          AND o.status IN ('PENDING','SUCCESS','UNKNOWN')`,
      [context.actor.organizationId, command.projectId, scope.repositoryKey, input.taskId]);
    if (!writers.rowCount || writers.rows.some((row) => !row.github_user_id)) throw new GitHubError("GITHUB_FORBIDDEN");
    // Every PR commit must have been produced by the controlled App path.
    // This rejects any unrecorded direct GitHub writer.
    const commits = z.array(z.object({ sha })).min(1).max(249).safeParse(await this.app.pullRequestCommits(scope, input.number));
    if (!commits.success || commits.data.at(-1)?.sha !== input.approvedSha) throw new GitHubError("GITHUB_FORBIDDEN");
    const recorded = await db.query(
      `SELECT result->'commit'->>'sha' AS sha FROM github_operations
        WHERE organization_id=$1 AND project_id=$2 AND repository_id=$3 AND task_id=$4
          AND action IN ('GITHUB_WRITE_FILE','GITHUB_COMMIT_FILES') AND status='SUCCESS'`,
      [context.actor.organizationId, command.projectId, scope.repositoryKey, input.taskId]);
    const controlledCommits = new Set(recorded.rows.map(row => row.sha));
    if (commits.data.some(commit => !controlledCommits.has(commit.sha))) throw new GitHubError("GITHUB_FORBIDDEN");
    const writerIdentities = new Set(writers.rows.map((row) => Number(row.github_user_id)));
    const prAuthorId = pr.user.id;
    await this.assertServerMergePolicy(scope, writerIdentities, prAuthorId);
    const latest = new Map<number, typeof reviews.data[number]>();
    for (const review of reviews.data.sort((a, b) => a.id - b.id)) {
      if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) latest.set(review.user.id, review);
    }
    if ([...latest.values()].some((item) => item.state === "CHANGES_REQUESTED")) throw new GitHubError("GITHUB_FORBIDDEN");
    // Explicit owner-approved mode: the canonical SHA-bound human approval above
    // remains mandatory, but no second GitHub account is required.
    if (this.policy.approvalMode === "single_operator") return { verify: assertVerification, migrations };
    if (!this.policy.trustedReviewerIds.some((id) => {
          const review = latest.get(id);
          return review?.state === "APPROVED" && review.commit_id === input.approvedSha &&
            review.user.id !== prAuthorId && !writerIdentities.has(review.user.id);
        })) throw new GitHubError("GITHUB_FORBIDDEN");
    return { verify: assertVerification, migrations };
  }

  /** Read-only Administration permission inspects complete classic protection;
   * GitHub enforces these requirements atomically at merge. No bypass is granted.
   */
  private async assertServerMergePolicy(scope: Scope, writers: Set<number>, prAuthorId: number): Promise<void> {
    if (!this.policy) throw new GitHubError("GITHUB_FORBIDDEN");
    const empty = z.array(z.unknown()).max(0);
    const bypassAllowances = z.object({ users: empty, teams: empty, apps: empty }).optional();
    const reviewProtection = this.policy.approvalMode === "single_operator"
      ? z.object({ required_approving_review_count: z.literal(0),
          require_code_owner_reviews: z.literal(false), require_last_push_approval: z.literal(false),
          bypass_pull_request_allowances: bypassAllowances })
      : z.object({ required_approving_review_count: z.number().int().min(1),
          dismiss_stale_reviews: z.literal(true), require_code_owner_reviews: z.literal(true), require_last_push_approval: z.literal(true),
          bypass_pull_request_allowances: bypassAllowances });
    const protection = z.object({
      enforce_admins: z.object({ enabled: z.literal(true) }),
      allow_force_pushes: z.object({ enabled: z.literal(false) }),
      allow_deletions: z.object({ enabled: z.literal(false) }),
      required_status_checks: z.object({ strict: z.literal(true), checks: z.array(z.object({ context: z.string(), app_id: number })) }),
      required_pull_request_reviews: reviewProtection
    }).safeParse(await this.app.branchProtection(scope, scope.defaultBranch));
    if (!protection.success || !this.policy.requiredChecks.every(required => protection.data.required_status_checks.checks.some(check => check.context === required.name && check.app_id === required.appId))) throw new GitHubError("GITHUB_FORBIDDEN");
    if (protection.data.required_pull_request_reviews.bypass_pull_request_allowances === undefined) {
      // REST may omit this optional field. Require an explicit zero from the
      // matching GraphQL rule; unknown, hidden, null or partial data is denied.
      const bypass = z.object({ errors: empty.optional(), data: z.object({ repository: z.object({ ref: z.object({
        branchProtectionRule: z.object({ bypassPullRequestAllowances: z.object({ totalCount: z.literal(0) }) })
      }) }) }) }).safeParse(await this.app.branchBypassAllowances(scope, scope.defaultBranch));
      if (!bypass.success) throw new GitHubError("GITHUB_FORBIDDEN");
    }
    if (this.policy.approvalMode === "single_operator") return;
    const errors = z.object({ errors: empty }).safeParse(await this.app.codeOwnerErrors(scope, scope.defaultBranch));
    if (!errors.success) throw new GitHubError("GITHUB_FORBIDDEN");
    const file = z.object({ type: z.literal("file"), encoding: z.literal("base64"), content: z.string(), size: z.number().int().min(1).max(8192) })
      .safeParse(await this.app.codeOwners(scope, scope.defaultBranch));
    if (!file.success) throw new GitHubError("GITHUB_FORBIDDEN");
    const lines = Buffer.from(file.data.content, "base64").toString("utf8").split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
    if (lines.length !== 1 || !/^\*\s+@[A-Za-z0-9-]+(?:\s+@[A-Za-z0-9-]+)*$/.test(lines[0])) throw new GitHubError("GITHUB_FORBIDDEN");
    const owners = lines[0].split(/\s+/).slice(1);
    if (!owners.length || owners.length > 20) throw new GitHubError("GITHUB_FORBIDDEN");
    for (const owner of owners) {
      const identity = z.object({ id: number }).safeParse(await this.app.publicIdentity(scope, owner.slice(1)));
      if (!identity.success || !this.policy.trustedReviewerIds.includes(identity.data.id) || writers.has(identity.data.id) || identity.data.id === prAuthorId) throw new GitHubError("GITHUB_FORBIDDEN");
      const access = z.object({ permission: z.enum(["admin", "write", "maintain"]), user: z.object({ id: number }) })
        .safeParse(await this.app.collaboratorPermission(scope, owner.slice(1)));
      if (!access.success || access.data.user.id !== identity.data.id) throw new GitHubError("GITHUB_FORBIDDEN");
    }
  }

}
