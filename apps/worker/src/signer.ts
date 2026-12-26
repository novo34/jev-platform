import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import Fastify from "fastify";
import type { Pool, PoolConfig } from "pg";
import { createDatabasePool } from "@jev/db";
import { GITHUB_VERIFICATION_DOMAIN } from "@jev/control";
import {
  ExecutionPlanService, ExecutionPlanServiceError, VERIFIER_RUN_JOB_TYPE, VERIFIER_RUN_QUEUE
} from "@jev/execution-plan";
import { LOG_OPTIONS, bearerMatcher } from "@jev/shared";
import { loadSignerSecret } from "./signer-client.js";
import { requiredTypes, type Evidence, type Judged } from "./verification-checks.js";

// The independent signer of technical verifications (docs/GITHUB_APP.md). It is the only process
// with the private key. It runs no repository code, no Docker and no model, only reads the database
// and takes nothing from the caller but a run id.

/** The longest the validator accepts: merge waits for a human approval after the signature. */
export const SIGNATURE_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** Variables of a runner or of the API: a process holding any of them is not an independent signer. */
const FORBIDDEN = ["JEV_DEVELOPER_RUNNER", "JEV_VERIFIER_RUNNER", "JEV_SECRET_ENCRYPTION_KEY",
  "JEV_SECRET_ENCRYPTION_KEY_PREVIOUS", "JEV_GITHUB_APP_PRIVATE_KEY_FILE", "JEV_GITHUB_CLIENT_SECRET",
  "JEV_RUNNER_SECRET", "JEV_RUNNER_SECRET_FILE"];

export interface SignerConfig { privateKey: KeyObject; keyId: string; issuer: string; secret: string; selfDevelopment?: boolean }

export async function loadSignerConfig(env: Record<string, string | undefined>): Promise<SignerConfig> {
  const forbidden = FORBIDDEN.filter((name) => env[name]);
  if (forbidden.length) throw new Error(`the signer cannot start with ${forbidden.join(", ")}`);
  const file = env.JEV_VERIFICATION_SIGNING_KEY_FILE;
  const keyId = env.JEV_VERIFICATION_SIGNING_KEY_ID;
  const issuer = env.JEV_VERIFICATION_SIGNING_ISSUER;
  const secret = await loadSignerSecret(env);
  if (!file || !keyId || !issuer || !secret) {
    throw new Error("the signer needs JEV_VERIFICATION_SIGNING_KEY_FILE, _KEY_ID, _ISSUER and JEV_VERIFICATION_SIGNER_SECRET");
  }
  let privateKey: KeyObject;
  // The parser's message could echo the file.
  try { privateKey = createPrivateKey(await readFile(file, "utf8")); } catch { throw new Error("the signing key file is not readable"); }
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("the signing key must be Ed25519");
  return { privateKey, keyId, issuer, secret, selfDevelopment: env.JEV_SELF_DEVELOPMENT === "1" };
}

export class SigningRefused extends Error {
  constructor(readonly reason: string) { super(reason); }
}

/** Sorted keys: the same records always give the same bytes. */
export const canonicalJson = (value: unknown): string => JSON.stringify(value, (_key, entry) =>
  entry && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, (entry as Record<string, unknown>)[key]]))
    : entry);

interface Proposal {
  jobId: string; pullRequest: number; proposedVerdict?: string; reasons?: unknown[]; basis?: string; error?: string;
  criteria?: Array<Judged & { criterion: string }>; evidence?: Evidence[]; files?: string[]; mergeBaseSha?: string;
}

/**
 * Rebuilds the report of one open verification from the database and signs it. It cannot see GitHub,
 * the workspace or the model answer: what the verifier recorded about them is checked for
 * consistency, not for truth.
 */
export async function signVerification(pool: Pool, config: SignerConfig, runId: string) {
  const refuse = (reason: string): never => { throw new SigningRefused(reason); };
  const run = (await pool.query(
    `SELECT r.task_id, t.project_id, r.head_sha, r.status, r.finished_at, r.provider, r.model, r.metadata, r.created_at
       FROM task_runs r JOIN tasks t ON t.id = r.task_id WHERE r.id = $1 AND r.head_sha IS NOT NULL`, [runId]
  )).rows[0] ?? refuse("RUN_NOT_FOUND");
  if (run.status !== "RUNNING" || run.finished_at) refuse("RUN_NOT_OPEN");
  const proposal = run.metadata as Proposal;
  const job = (await pool.query(
    `SELECT 1 FROM jobs WHERE id::text = $1 AND queue = $2 AND job_type = $3 AND status = 'RUNNING'
        AND payload ->> 'verificationId' = $4 AND task_id = $5`,
    [proposal.jobId, VERIFIER_RUN_QUEUE, VERIFIER_RUN_JOB_TYPE, runId, run.task_id]
  )).rowCount;
  if (!job) refuse("JOB_MISMATCH");

  // VERIFYING task, active project, low risk and the criteria in force, all read again here.
  const task = await new ExecutionPlanService(pool, { selfDevelopment: config.selfDevelopment }).loadVerifiableTask(run.project_id, run.task_id).catch((error) => {
    if (error instanceof ExecutionPlanServiceError) refuse(error.code);
    throw error;
  });

  if (proposal.proposedVerdict !== "PASSED" || proposal.error || !Array.isArray(proposal.reasons) || proposal.reasons.length) {
    refuse("NOT_PASSED");
  }
  const judged = proposal.criteria ?? [];
  const evidence = proposal.evidence ?? [];
  const passed = (id: unknown) => evidence.some((item) => item.id === id && item.result === "PASS");
  if (proposal.basis !== task.basis || judged.length !== task.criteria.length || !task.criteria.every((criterion, i) => {
    const entry = judged[i]!;
    return entry.id === criterion.id && entry.criterion === criterion.criterion && entry.verdict === "SATISFIED" &&
      entry.evidence.every((cited) => !(cited as { check?: string }).check || passed((cited as { check: string }).check));
  })) refuse("CRITERIA_NOT_SATISFIED");

  // A recorded FAIL that the verifier does not reject either: an individual CI check ("skipped" or "neutral"; the
  // "ci" record is their sum) and a staging deployment nobody requires (a required one must PASS below).
  const tolerated = (item: Evidence) => (item.type === "CI" && item.id !== "ci") || item.type === "STAGING_DEPLOYMENT";
  const required = requiredTypes(task.requiredEvidence, task.criteria.map((entry) => entry.verification));
  if (evidence.some((item) => item.sha !== run.head_sha || (item.result !== "PASS" && !tolerated(item))) ||
    ["CI", "TEST", ...required.keys()].some((type) => !evidence.some((item) => item.type === type && item.result === "PASS"))) {
    refuse("EVIDENCE_NOT_PASSED");
  }

  const ledger = [task.organizationId, task.projectId, task.repositoryId, task.taskId];
  const prs = (await pool.query(
    `SELECT result ->> 'number' AS number FROM github_operations
      WHERE organization_id = $1 AND project_id = $2 AND repository_id = $3 AND task_id = $4
        AND action = 'GITHUB_CREATE_PR' AND status = 'SUCCESS'`, ledger
  )).rows;
  if (prs.length !== 1 || Number(prs[0].number) !== proposal.pullRequest) refuse("PULL_REQUEST_MISMATCH");
  // The controlled path published the head and no later commit on top of it. created_at is the reservation, not
  // the publication, so it cannot order them. (The verifier has just compared the head with GitHub's.)
  const { published, superseded } = (await pool.query(
    `SELECT coalesce(bool_or(result -> 'commit' ->> 'sha' = $5), false) AS published,
            coalesce(bool_or(result ->> 'expectedHeadSha' = $5), false) AS superseded
       FROM github_operations
      WHERE organization_id = $1 AND project_id = $2 AND repository_id = $3 AND task_id = $4
        AND action IN ('GITHUB_COMMIT_FILES', 'GITHUB_WRITE_FILE') AND status = 'SUCCESS'`, [...ledger, run.head_sha]
  )).rows[0];
  if (!published || superseded) refuse("HEAD_NOT_CURRENT");

  const call = (await pool.query(
    `SELECT 1 FROM model_provider_calls WHERE request_id = $1 AND organization_id = $2 AND project_id = $3 AND task_id = $4
        AND provider = $5 AND model = $6 AND outcome = 'SUCCESS' LIMIT 1`,
    [runId, task.organizationId, task.projectId, task.taskId, run.provider, run.model]
  )).rowCount;
  if (!call) refuse("MODEL_CALL_MISSING");

  // Database time: the validator compares it with the history rows the database stamps.
  const { cycle, now } = (await pool.query(
    `SELECT (SELECT jsonb_build_object('id', id, 'current', created_at <= $2) FROM task_state_history
              WHERE task_id = $1 AND to_status = 'VERIFYING' ORDER BY created_at DESC, id DESC LIMIT 1) AS cycle,
            clock_timestamp() AS now`, [task.taskId, run.created_at]
  )).rows[0] as { cycle: { id: string; current: boolean } | null; now: Date };
  if (!cycle?.current) refuse("CYCLE_MISMATCH");

  const scope = {
    organizationId: task.organizationId, projectId: task.projectId, repositoryId: task.repositoryId, taskId: task.taskId,
    verificationCycleId: cycle!.id, repositoryFullName: task.repoFullName, pullRequestNumber: proposal.pullRequest,
    commitSha: run.head_sha as string
  };
  const report = canonicalJson({
    version: 1, verificationId: runId, ...scope, basis: task.basis, provider: run.provider, model: run.model,
    mergeBaseSha: proposal.mergeBaseSha, files: proposal.files, evidence,
    criteria: task.criteria.map((criterion, i) => ({ ...criterion, verdict: judged[i]!.verdict, reason: judged[i]!.reason,
      evidence: judged[i]!.evidence }))
  });
  const payload = Buffer.from(JSON.stringify({
    version: 1, keyId: config.keyId, issuer: config.issuer, ...scope, result: "PASS",
    reportSha256: createHash("sha256").update(report).digest("hex"),
    issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + SIGNATURE_LIFETIME_MS).toISOString()
  }));
  const signature = sign(null, Buffer.concat([Buffer.from(GITHUB_VERIFICATION_DOMAIN), payload]), config.privateKey);
  return { report, technicalVerification: { payload: payload.toString("base64url"), signature: signature.toString("base64url") } };
}

/** Read-only sessions. Defense in depth, not a boundary: the session can switch it off; grants are the boundary. */
export const createSignerPool = (config?: PoolConfig): Pool => createDatabasePool({
  ...config, onConnect: async (client) => { await client.query("SET default_transaction_read_only = on"); }
});

/** One operation, plus an authenticated readiness probe so nothing is paid while it is down. */
export function buildSignerServer(pool: Pool, config: SignerConfig) {
  const app = Fastify({ logger: LOG_OPTIONS, bodyLimit: 1024 });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "NOT_FOUND" }));
  const authorized = bearerMatcher(config.secret);
  app.addHook("onRequest", async (request, reply) => {
    if (!authorized(request.headers.authorization)) {
      return reply.code(401).send({ error: "UNAUTHORIZED" });
    }
  });
  app.get("/ready", async () => {
    await pool.query("SELECT 1");
    return { status: "ready" };
  });
  app.post<{ Params: { runId: string } }>("/verifications/:runId/signature", async (request, reply) => {
    const { runId } = request.params;
    try {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)) throw new SigningRefused("RUN_NOT_FOUND");
      const signed = await signVerification(pool, config, runId);
      request.log.info({ runId }, "verification signed");
      return signed;
    } catch (error) {
      if (error instanceof SigningRefused) {
        request.log.warn({ runId, reason: error.reason }, "signature refused");
        return reply.code(409).send({ error: "REFUSED", reason: error.reason });
      }
      request.log.error({ err: error, runId }, "signing failed");
      return reply.code(503).send({ error: "UNAVAILABLE" });
    }
  });
  return app;
}
