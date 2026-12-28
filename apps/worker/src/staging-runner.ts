import { readFile } from "node:fs/promises";
import type { Pool, PoolClient } from "pg";
import {
  STAGING_DEPLOY_JOB_TYPE, STAGING_DEPLOY_QUEUE, STAGING_ROLLBACK_JOB_TYPE, readRollbackState, recordAudit
} from "@jev/control";
import {
  DokployClient, PgDeploymentRegistry, StagingConfigError, createDokployAdapterFactory, loadIntegratedRevision,
  loadProjectStagingConfig, validateStagingRequest, type DokployAdapterOverrides, type StagingDeploymentSettings
} from "@jev/staging";
import { assertNoSigningKey } from "@jev/shared";
import { loadRunCredentials } from "./run-credentials.js";
import type { JobHandler, WorkerRuntimeOptions } from "./runtime.js";
import { createStagingJobHandler, parseStagingPayload, type StagingJobDeps, type StagingJobPayload } from "./staging-job.js";

type Env = Record<string, string | undefined>;
type RepositorySettings = Omit<StagingDeploymentSettings, "stagingBaseDomain" | "edgeTls" | "dokployEnvironmentId" | "secretValues">;

const isText = (value: unknown) => typeof value === "string" && value.trim() !== "";
const isTexts = (value: unknown) => Array.isArray(value) && value.every(isText);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
// Same names as StagingDeploymentSettings. secretValues is not accepted: secrets travel by reference.
const FIELDS: Record<keyof RepositorySettings, (value: unknown) => boolean> = {
  dokployServerId: isText, migrationCommand: isText, seedCommand: isText, healthPath: isText, appImage: isText,
  secretRefs: (v) => isTexts(v) && (v as string[]).every((ref) => /^[A-Z_][A-Z0-9_]*$/.test(ref)),
  productionMarkers: isTexts,
  privateSource: (v) => typeof v === "boolean",
  appPort: (v) => Number.isInteger(v) && (v as number) > 0 && (v as number) < 65_536,
  extraEnv: (v) => isRecord(v) && Object.values(v).every((value) => typeof value === "string"),
  e2eRoutes: (v) => Array.isArray(v) && v.every((route) => isRecord(route) && isText(route.path)
    && Object.keys(route).every((key) => key === "path" || (key === "bodyIncludes" && isText(route.bodyIncludes))))
};

/** `JEV_STAGING_REPOSITORIES_JSON`: `{"owner/name": {…}}`. Errors name fields, never values. */
export function parseStagingRepositories(json: string, env: Env): Map<string, RepositorySettings & { secretValues: Record<string, string> }> {
  const invalid = (reason: string): never => { throw new Error(`JEV_STAGING_REPOSITORIES_JSON ${reason}`); };
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return invalid("is not JSON"); }
  if (!isRecord(parsed) || Object.keys(parsed).length === 0) return invalid("must map owner/name to settings");
  return new Map(Object.entries(parsed).map(([name, settings]) => {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name) || !isRecord(settings)) return invalid("has an invalid repository entry");
    for (const [key, value] of Object.entries(settings)) {
      if (!Object.hasOwn(FIELDS, key)) return invalid(`has an unknown field in ${name}`);
      if (!FIELDS[key as keyof RepositorySettings](value)) return invalid(`has an invalid ${key} in ${name}`);
    }
    const secretValues = Object.fromEntries(((settings.secretRefs ?? []) as string[]).map((ref) => {
      const value = env[`JEV_STAGING_SECRET_${ref}`];
      return [ref, value || invalid(`references ${ref} but JEV_STAGING_SECRET_${ref} is empty`)];
    }));
    return [name.toLowerCase(), { ...settings as RepositorySettings, secretValues }];
  }));
}

/**
 * Moves a STAGING task according to the latest deployment of its current staging entry. READY and FAILED are
 * definitive; BLOCKED only counts when no further attempt is coming (`final`). One transaction under the
 * project lock, so it is safe to call again and from several places.
 */
export async function settleStagingTask(pool: Pool, ids: Omit<StagingJobPayload, "repositoryId">, final: boolean): Promise<string | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT jev_lock_project_scope($1::uuid)", [ids.projectId]);
    const d = (await client.query(
      `SELECT d.id, d.status, d.url, d.revision FROM tasks t JOIN deployments d ON d.task_id = t.id
         JOIN environments e ON e.id = d.environment_id AND e.kind = 'staging'
        WHERE t.id = $1 AND t.project_id = $2 AND t.status = 'STAGING' AND d.revision = $3
          AND d.created_at >= (SELECT max(h.created_at) FROM task_state_history h
                                WHERE h.task_id = t.id AND h.to_status = 'STAGING')
        ORDER BY d.insertion_seq DESC LIMIT 1`, [ids.taskId, ids.projectId, ids.revision])).rows[0];
    const next = d?.status === "READY" ? "AWAITING_HUMAN" : d?.status === "FAILED" ? "FAILED"
      : d?.status === "BLOCKED" && final ? "BLOCKED" : null;
    if (next) {
      await client.query("SELECT jev_transition_task($1,$2,'SYSTEM',NULL,'staging_deployment',$3::jsonb)",
        [ids.taskId, next, JSON.stringify({ stagingDeploymentId: d.id, revision: d.revision, url: d.url })]);
    }
    await client.query("COMMIT");
    return next;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** A worker that died between the deployment and the transition leaves a STAGING task with a finished job. */
export async function settleOrphanedStagingTasks(pool: Pool): Promise<void> {
  const rows = (await pool.query(
    `SELECT j.payload FROM tasks t CROSS JOIN LATERAL (
       SELECT status, payload FROM jobs WHERE task_id = t.id AND job_type = $1 ORDER BY created_at DESC, id LIMIT 1) j
      WHERE t.status = 'STAGING' AND j.status IN ('SUCCEEDED','FAILED')`, [STAGING_DEPLOY_JOB_TYPE])).rows;
  for (const row of rows) await settleStagingTask(pool, parseStagingPayload(row.payload), true);
}

/**
 * STAGING_ROLLBACK: the deployment pipeline over the last READY revision, recorded with no task. No task moves and
 * no migration is reverted. Each result is audited with the person who asked and both revisions.
 */
function rollbackHandler(pool: Pool, deps: Omit<StagingJobDeps, "registry" | "integratedRevision">): JobHandler {
  return async (job, context) => {
    const { requestedBy, fromRevision, ...rest } = job.payload as Record<string, unknown>;
    const ids = parseStagingPayload(rest);
    const organizationId = (await pool.query("SELECT organization_id AS id FROM projects WHERE id=$1", [ids.projectId])).rows[0].id;
    let audited = false;
    const audit = async (client: Pool | PoolClient, result: "SUCCESS" | "BLOCKED" | "FAILED", details: Record<string, unknown>) => {
      await recordAudit(client, { actor: { id: requestedBy as string, organizationId }, correlationId: job.correlationId ?? job.id },
        { action: "ROLLBACK_STAGING_RESULT", commandId: job.id, projectId: ids.projectId, targetId: ids.taskId }, result,
        { jobId: job.id, taskId: ids.taskId, fromRevision, toRevision: ids.revision, ...details });
      audited = true;
    };
    const registry = new PgDeploymentRegistry(pool, {
      taskless: { pipeline: STAGING_ROLLBACK_JOB_TYPE, rollbackOfTaskId: ids.taskId, fromRevision },
      onFinish: (client, deploymentId, status) =>
        audit(client, status === "READY" ? "SUCCESS" : status === "BLOCKED" ? "BLOCKED" : "FAILED", { deploymentId, status })
    });
    const integratedRevision = async () => (await readRollbackState(pool, ids.projectId, ids.taskId))?.to?.revision
      // Its own deployment is already READY: a repeated job redeploys the same revision.
      ?? (await pool.query(
        `SELECT revision FROM deployments WHERE project_id=$1 AND repository_id=$2 AND status='READY'
           ORDER BY insertion_seq DESC LIMIT 1`, [ids.projectId, ids.repositoryId])).rows[0]?.revision ?? null;
    try {
      return await createStagingJobHandler({ ...deps, registry, integratedRevision })({ ...job, payload: rest }, context);
    } catch (error) {
      // Nothing was deployed and no attempt is left: the failure is still on record.
      if (!audited && job.attemptCount >= job.maxAttempts) {
        await audit(pool, "FAILED", { reason: (error as { code?: string }).code ?? "rollback_failed" });
      }
      throw error;
    }
  };
}

/**
 * Activation of STAGING_DEPLOY. Off unless JEV_STAGING_DEPLOYER=1. Such a process serves only the staging
 * queue and is never a developer or verifier runner (those drive Docker).
 */
export async function loadStagingDeployer(
  env: Env, pool: Pool, overrides: DokployAdapterOverrides = {}
): Promise<Pick<WorkerRuntimeOptions, "queue" | "handlers" | "onRecovery"> | undefined> {
  if (env.JEV_STAGING_DEPLOYER !== "1") return undefined;
  const invalid = (reason: string): never => { throw new Error(`JEV_STAGING_DEPLOYER=1 cannot start: ${reason}`); };
  if (env.JEV_DEVELOPER_RUNNER === "1" || env.JEV_VERIFIER_RUNNER === "1") invalid("it cannot share a process with a runner");
  assertNoSigningKey(env);
  const keyFile = env.JEV_STAGING_DOKPLOY_API_KEY_FILE;
  const apiKey = (keyFile
    ? await readFile(keyFile, "utf8").catch(() => invalid("JEV_STAGING_DOKPLOY_API_KEY_FILE cannot be read"))
    : env.JEV_STAGING_DOKPLOY_API_KEY)?.trim();
  const required = ["JEV_STAGING_DOKPLOY_URL", "JEV_STAGING_BASE_DOMAIN", "JEV_STAGING_DOKPLOY_ENVIRONMENT_ID",
    "JEV_STAGING_REPOSITORIES_JSON"];
  const missing = required.filter((name) => !env[name]?.trim());
  if (!apiKey) missing.push("JEV_STAGING_DOKPLOY_API_KEY");
  if (missing.length) invalid(`missing ${missing.join(", ")}`);
  const stagingBaseDomain = env.JEV_STAGING_BASE_DOMAIN!.trim().toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(stagingBaseDomain)) invalid("JEV_STAGING_BASE_DOMAIN is not a domain");
  const edge = env.JEV_STAGING_EDGE_TLS?.trim();
  if (edge && edge !== "0" && edge !== "1") invalid("JEV_STAGING_EDGE_TLS must be 0 or 1");
  const edgeTls = edge === "1";
  const repositories = parseStagingRepositories(env.JEV_STAGING_REPOSITORIES_JSON!, env);
  const client = new DokployClient({ baseUrl: env.JEV_STAGING_DOKPLOY_URL!.trim(), apiKey: apiKey!,
    containerHost: env.JEV_STAGING_DOKPLOY_CONTAINER_HOST?.trim() || undefined });
  const credentials = [...repositories.values()].some((settings) => settings.privateSource)
    ? await loadRunCredentials(env)
      ?? invalid("privateSource needs JEV_RUNNER_API_URL (http) and JEV_RUNNER_SECRET or JEV_RUNNER_SECRET_FILE")
    : undefined;
  const adapterFactory: StagingJobDeps["adapterFactory"] = (config) => createDokployAdapterFactory(client, {
    ...overrides,
    ...(config.settings.privateSource ? { sourceToken: async () =>
      (await credentials!.cloneToken(config.request.projectId, config.request.repository)).token } : {})
  })(config);

  const deps: Omit<StagingJobDeps, "registry" | "integratedRevision"> = {
    async configProvider(ids) {
      const name = (await pool.query("SELECT full_name FROM repositories WHERE id=$1", [ids.repositoryId])).rows[0]?.full_name;
      const settings = repositories.get(String(name).toLowerCase());
      if (!settings) throw new StagingConfigError("repository_not_configured");
      const config = await loadProjectStagingConfig(pool, ids,
        { ...settings, stagingBaseDomain, edgeTls, dokployEnvironmentId: env.JEV_STAGING_DOKPLOY_ENVIRONMENT_ID!.trim() });
      // Checked before any deployment row: a configuration mistake must not fail the task.
      try {
        validateStagingRequest(config.request, {
          databaseRefs: new Set([config.request.databaseRef]), secretRefs: new Set(settings.secretRefs),
          stagingBaseDomain, edgeTls, protectedBranches: new Set([config.defaultBranch])
        });
      } catch (error) {
        throw new StagingConfigError((error as { code: string }).code.split(":")[0]!);
      }
      return config;
    },
    adapterFactory,
    redact: [apiKey!]
  };
  const deploy = createStagingJobHandler({
    ...deps,
    integratedRevision: (ids) => loadIntegratedRevision(pool, ids),
    registry: new PgDeploymentRegistry(pool)
  });

  const handler: JobHandler = async (job, context) => {
    const payload = parseStagingPayload(job.payload);
    // A previous attempt may have deployed and died before or after the transition: do not deploy again.
    await settleStagingTask(pool, payload, false);
    const status = (await pool.query("SELECT status FROM tasks WHERE id=$1 AND project_id=$2", [payload.taskId, payload.projectId])).rows[0]?.status;
    if (status !== "STAGING") return { recovered: true, taskStatus: status ?? null };
    let result: unknown;
    try {
      result = await deploy(job, context);
    } catch (error) {
      await settleStagingTask(pool, payload, job.attemptCount >= job.maxAttempts);
      throw error;
    }
    await settleStagingTask(pool, payload, true);
    return result;
  };
  const scope = credentials?.scope ?? ((unchanged: JobHandler) => unchanged);
  return {
    queue: STAGING_DEPLOY_QUEUE,
    handlers: { [STAGING_DEPLOY_JOB_TYPE]: scope(handler), [STAGING_ROLLBACK_JOB_TYPE]: scope(rollbackHandler(pool, deps)) },
    onRecovery: () => settleOrphanedStagingTasks(pool)
  };
}
