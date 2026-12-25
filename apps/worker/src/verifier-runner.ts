import type { Pool } from "pg";
import { ExecutionPlanService, VERIFIER_RUN_JOB_TYPE, VERIFIER_RUN_QUEUE, closeOrphanedVerifierRuns } from "@jev/execution-plan";
import { DEFAULT_LIMITS, SpawnDockerCli, type DockerCli } from "@jev/workspace";
import { loadModelRunner } from "./developer-runner.js";
import type { WorkerRuntimeOptions } from "./runtime.js";
import { createVerifierRunHandler } from "./verifier-job.js";

/** PLT-015 activation. Off unless JEV_VERIFIER_RUNNER=1; same requirements as the developer runner. */
export async function loadVerifierRunner(
  env: Record<string, string | undefined>, pool: Pool, docker: DockerCli = new SpawnDockerCli()
): Promise<Pick<WorkerRuntimeOptions, "queue" | "handlers" | "onRecovery" | "jobTimeoutMs"> | undefined> {
  if (env.JEV_VERIFIER_RUNNER !== "1") return undefined;
  const base = await loadModelRunner(env, pool, docker, "JEV_VERIFIER_RUNNER", "JEV_VERIFIER");
  return {
    queue: VERIFIER_RUN_QUEUE,
    jobTimeoutMs: DEFAULT_LIMITS.taskTimeoutMs + 15 * 60_000,
    handlers: { [VERIFIER_RUN_JOB_TYPE]: createVerifierRunHandler({ pool, plan: new ExecutionPlanService(pool), ...base }) },
    onRecovery: () => closeOrphanedVerifierRuns(pool)
  };
}
