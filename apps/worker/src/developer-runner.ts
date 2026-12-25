import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { ControlService, GitHubAppClient, GitHubOperations } from "@jev/control";
import {
  DEVELOPER_RUN_JOB_TYPE, DEVELOPER_RUN_QUEUE, ExecutionPlanService, closeOrphanedDeveloperRuns
} from "@jev/execution-plan";
import {
  CachePolicy, MODEL_PROVIDERS, ModelGateway, PricingCatalog, ProviderCredentialStore, createDefaultProviderRegistry,
  parseKey, type ModelProvider
} from "@jev/model-gateway";
import { DEFAULT_LIMITS, SpawnDockerCli, WorkspaceExecutor, type DockerCli } from "@jev/workspace";
import { DEVELOPER_LIMITS, createDeveloperRunHandler } from "./developer-job.js";
import type { WorkerRuntimeOptions } from "./runtime.js";

const REQUIRED = [
  "JEV_SECRET_ENCRYPTION_KEY", "JEV_TENANT_NAMESPACE_SECRET", "JEV_MODEL_PRICING_JSON",
  "JEV_DEVELOPER_PROVIDER", "JEV_DEVELOPER_MODEL", "JEV_GITHUB_APP_ID", "JEV_GITHUB_APP_PRIVATE_KEY_FILE"
] as const;

/**
 * PLT-014 activation. Off unless JEV_DEVELOPER_RUNNER=1. Needs Docker, which is equivalent to root
 * on its host: run it on a dedicated host, one runner per host (start removes leftover workspaces).
 * There is no default model, so nothing can spend without an explicit choice.
 */
export async function loadDeveloperRunner(
  env: Record<string, string | undefined>, pool: Pool, docker: DockerCli = new SpawnDockerCli()
): Promise<Pick<WorkerRuntimeOptions, "queue" | "handlers" | "onRecovery" | "jobTimeoutMs"> | undefined> {
  if (env.JEV_DEVELOPER_RUNNER !== "1") return undefined;
  const invalid = (reason: string): never => { throw new Error(`JEV_DEVELOPER_RUNNER=1 cannot start: ${reason}`); };
  const missing = REQUIRED.filter((name) => !env[name]?.trim());
  if (missing.length) invalid(`missing ${missing.join(", ")}`);
  const provider = env.JEV_DEVELOPER_PROVIDER as ModelProvider;
  const model = env.JEV_DEVELOPER_MODEL!;
  if (!MODEL_PROVIDERS.includes(provider)) invalid("JEV_DEVELOPER_PROVIDER is not a known provider");
  parseKey(env.JEV_SECRET_ENCRYPTION_KEY);
  const pricing = PricingCatalog.fromJson(env.JEV_MODEL_PRICING_JSON);
  if (!pricing.has(provider, model)) invalid("JEV_MODEL_PRICING_JSON has no complete price for the developer model");
  const privateKey = await readFile(env.JEV_GITHUB_APP_PRIVATE_KEY_FILE!, "utf8")
    .catch(() => invalid("JEV_GITHUB_APP_PRIVATE_KEY_FILE cannot be read"));
  const github = new GitHubOperations(pool, new GitHubAppClient({ appId: env.JEV_GITHUB_APP_ID!, privateKey }));
  const daemon = await docker.run(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 15_000 });
  if (daemon.exitCode !== 0 || daemon.timedOut) invalid("the Docker daemon is not reachable");

  const executor = new WorkspaceExecutor({ docker });
  await executor.sweepOrphans();
  const gateway = new ModelGateway(
    pool, new ProviderCredentialStore(pool, env.JEV_SECRET_ENCRYPTION_KEY), createDefaultProviderRegistry(), pricing,
    undefined, undefined, undefined, CachePolicy.fromEnv(env), env.JEV_TENANT_NAMESPACE_SECRET
  );
  return {
    // The runner processes only developer runs; other jobs stay with the ordinary workers.
    queue: DEVELOPER_RUN_QUEUE,
    // Every attempt has its own workspace deadline; the default job limit would cut a healthy run.
    jobTimeoutMs: (1 + DEVELOPER_LIMITS.maxRetries) * DEFAULT_LIMITS.taskTimeoutMs + 15 * 60_000,
    handlers: {
      [DEVELOPER_RUN_JOB_TYPE]: createDeveloperRunHandler({
        pool, plan: new ExecutionPlanService(pool), executor, gateway,
        control: new ControlService(pool, undefined, github),
        cloneToken: (projectId, repoFullName) => github.cloneToken(projectId, repoFullName),
        target: { provider, model }
      })
    },
    onRecovery: () => closeOrphanedDeveloperRuns(pool)
  };
}
