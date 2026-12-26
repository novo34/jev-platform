import type { Pool } from "pg";
import { ExecutionPlanService, VERIFIER_RUN_JOB_TYPE, VERIFIER_RUN_QUEUE, closeOrphanedVerifierRuns } from "@jev/execution-plan";
import { DEFAULT_LIMITS, SpawnDockerCli, parseBrowserImage, parsePreviewConfig, type DockerCli } from "@jev/workspace";
import { loadModelRunner } from "./developer-runner.js";
import type { WorkerRuntimeOptions } from "./runtime.js";
import { loadSignerClient } from "./signer-client.js";
import { createVerifierRunHandler } from "./verifier-job.js";

/** PLT-015 activation. Off unless JEV_VERIFIER_RUNNER=1; same requirements as the developer runner. */
export async function loadVerifierRunner(
  env: Record<string, string | undefined>, pool: Pool, docker: DockerCli = new SpawnDockerCli()
): Promise<Pick<WorkerRuntimeOptions, "queue" | "handlers" | "onRecovery" | "jobTimeoutMs"> | undefined> {
  if (env.JEV_VERIFIER_RUNNER !== "1") return undefined;
  // Validated before anything starts; only the operator's environment configures previews.
  const json = env.JEV_VERIFIER_PREVIEW_JSON?.trim();
  const image = env.JEV_VERIFIER_BROWSER_IMAGE?.trim();
  const preview = json ? { repositories: parsePreviewConfig(json), ...(image ? { browserImage: parseBrowserImage(image) } : {}) } : undefined;
  const signer = await loadSignerClient(env);
  const { scope, ...base } = await loadModelRunner(env, pool, docker, "JEV_VERIFIER_RUNNER", "JEV_VERIFIER");
  if (preview) {
    // Older daemons keep a host address on internal networks: the application could reach the runner.
    const version = await docker.run(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 15_000 });
    if (!(Number.parseInt(version.stdout, 10) >= 28)) {
      throw new Error("JEV_VERIFIER_RUNNER=1 cannot start: previews need Docker 28 or later");
    }
  }
  return {
    queue: VERIFIER_RUN_QUEUE,
    jobTimeoutMs: DEFAULT_LIMITS.taskTimeoutMs + 15 * 60_000,
    handlers: { [VERIFIER_RUN_JOB_TYPE]: scope(createVerifierRunHandler({ pool, plan: new ExecutionPlanService(pool, { selfDevelopment: env.JEV_SELF_DEVELOPMENT === "1" }), ...base, preview, signer })) },
    onRecovery: () => closeOrphanedVerifierRuns(pool)
  };
}
