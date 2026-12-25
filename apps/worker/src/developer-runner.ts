import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { ControlService, GitHubAppClient, GitHubOperations } from "@jev/control";
import {
  DEVELOPER_RUN_JOB_TYPE, DEVELOPER_RUN_QUEUE, ExecutionPlanService, closeOrphanedDeveloperRuns
} from "@jev/execution-plan";
import {
  CachePolicy, MODEL_PROVIDERS, ModelGateway, PricingCatalog, createDefaultProviderRegistry, type ModelProvider
} from "@jev/model-gateway";
import { DEFAULT_LIMITS, SpawnDockerCli, WorkspaceExecutor, type DockerCli } from "@jev/workspace";
import { DEVELOPER_LIMITS, createDeveloperRunHandler } from "./developer-job.js";
import { loadRunCredentials } from "./run-credentials.js";
import type { WorkerRuntimeOptions } from "./runtime.js";

type Env = Record<string, string | undefined>;

/**
 * Startup requirements shared by the runners that pay for a model and drive Docker (PLT-014/015).
 * There is no default model, so nothing can spend without an explicit choice.
 */
export async function loadModelRunner(env: Env, pool: Pool, docker: DockerCli, flag: string, prefix: string) {
  const invalid = (reason: string): never => { throw new Error(`${flag}=1 cannot start: ${reason}`); };
  const providerName = `${prefix}_PROVIDER`, modelName = `${prefix}_MODEL`;
  // A runner drives Docker and runs model-written code: it must not be able to decrypt any organization's key.
  const forbidden = ["JEV_SECRET_ENCRYPTION_KEY", "JEV_SECRET_ENCRYPTION_KEY_PREVIOUS"].filter((name) => env[name]);
  if (forbidden.length) invalid(`a runner never holds ${forbidden.join(", ")}`);
  const missing = ["JEV_RUNNER_API_URL", "JEV_TENANT_NAMESPACE_SECRET", "JEV_MODEL_PRICING_JSON",
    providerName, modelName, "JEV_GITHUB_APP_ID", "JEV_GITHUB_APP_PRIVATE_KEY_FILE"].filter((name) => !env[name]?.trim());
  if (missing.length) invalid(`missing ${missing.join(", ")}`);
  const provider = env[providerName] as ModelProvider;
  const model = env[modelName]!;
  if (!MODEL_PROVIDERS.includes(provider)) invalid(`${providerName} is not a known provider`);
  const credentials = await loadRunCredentials(env) ??
    invalid("it needs JEV_RUNNER_API_URL (http) and JEV_RUNNER_SECRET or JEV_RUNNER_SECRET_FILE");
  const pricing = PricingCatalog.fromJson(env.JEV_MODEL_PRICING_JSON);
  if (!pricing.has(provider, model)) invalid(`JEV_MODEL_PRICING_JSON has no complete price for ${modelName}`);
  const privateKey = await readFile(env.JEV_GITHUB_APP_PRIVATE_KEY_FILE!, "utf8")
    .catch(() => invalid("JEV_GITHUB_APP_PRIVATE_KEY_FILE cannot be read"));
  const github = new GitHubOperations(pool, new GitHubAppClient({ appId: env.JEV_GITHUB_APP_ID!, privateKey }));
  const daemon = await docker.run(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 15_000 });
  if (daemon.exitCode !== 0 || daemon.timedOut) invalid("the Docker daemon is not reachable");

  const executor = new WorkspaceExecutor({ docker });
  await executor.sweepOrphans();
  return {
    executor,
    gateway: new ModelGateway(
      pool, credentials.store, createDefaultProviderRegistry(), pricing,
      undefined, undefined, undefined, CachePolicy.fromEnv(env), env.JEV_TENANT_NAMESPACE_SECRET
    ),
    control: new ControlService(pool, undefined, github),
    cloneToken: (projectId: string, repoFullName: string) => github.cloneToken(projectId, repoFullName),
    target: { provider, model },
    scope: credentials.scope
  };
}

/**
 * PLT-014 activation. Off unless JEV_DEVELOPER_RUNNER=1. Needs Docker, which is equivalent to root
 * on its host: run it on a dedicated host, one runner per host (start removes leftover workspaces).
 */
export async function loadDeveloperRunner(
  env: Env, pool: Pool, docker: DockerCli = new SpawnDockerCli()
): Promise<Pick<WorkerRuntimeOptions, "queue" | "handlers" | "onRecovery" | "jobTimeoutMs"> | undefined> {
  if (env.JEV_DEVELOPER_RUNNER !== "1") return undefined;
  const { scope, ...base } = await loadModelRunner(env, pool, docker, "JEV_DEVELOPER_RUNNER", "JEV_DEVELOPER");
  return {
    // The runner processes only developer runs; other jobs stay with the ordinary workers.
    queue: DEVELOPER_RUN_QUEUE,
    // Every attempt has its own workspace deadline; the default job limit would cut a healthy run.
    jobTimeoutMs: (1 + DEVELOPER_LIMITS.maxRetries) * DEFAULT_LIMITS.taskTimeoutMs + 15 * 60_000,
    handlers: {
      [DEVELOPER_RUN_JOB_TYPE]: scope(createDeveloperRunHandler({ pool, plan: new ExecutionPlanService(pool), ...base }))
    },
    onRecovery: () => closeOrphanedDeveloperRuns(pool)
  };
}
