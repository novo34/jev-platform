import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { ModelGatewayError, type ProviderCredentialStore } from "@jev/model-gateway";
import { loadSharedSecret } from "@jev/shared";
import type { JobContext, JobHandler } from "./runtime.js";

/**
 * PLT-032: the runner's only source of provider keys is the API, one job at a time. The gateway asks
 * by organization and provider; the job it is asking for is the one whose handler is running.
 * Nothing is kept: every model call asks again.
 */
export async function loadRunCredentials(
  env: Record<string, string | undefined>, retryDelaysMs: readonly number[] = [2_000, 10_000, 30_000]
) {
  const url = env.JEV_RUNNER_API_URL?.trim().replace(/\/+$/, "");
  const secret = await loadSharedSecret(env, "JEV_RUNNER_SECRET");
  if (!url || !/^https?:\/\//.test(url) || !secret) return undefined;
  const current = new AsyncLocalStorage<{ jobId: string } & JobContext>();
  const refused = (reason: string, code: "SECRET_STORE_UNAVAILABLE" | "PROVIDER_CREDENTIAL_MISSING" = "SECRET_STORE_UNAVAILABLE") =>
    new ModelGatewayError(code, `run credential refused: ${reason}`);

  const store: Pick<ProviderCredentialStore, "getSecret"> = {
    async getSecret(organizationId, provider) {
      const job = current.getStore();
      if (!job?.workerId) throw refused("no job");
      // Retries only what a restart of the API can fix.
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await fetch(`${url}/internal/runs/${job.jobId}/credential`, {
            method: "POST", redirect: "error",
            headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
            body: JSON.stringify({ workerId: job.workerId }),
            signal: AbortSignal.any([job.signal, AbortSignal.timeout(30_000)])
          });
          if (response.status < 500) {
            const body = await response.json() as Record<string, unknown>;
            if (!response.ok) {
              throw body.reason === "CREDENTIAL_MISSING"
                ? refused("CREDENTIAL_MISSING", "PROVIDER_CREDENTIAL_MISSING") : refused(`HTTP ${response.status}`);
            }
            if (body.organizationId !== organizationId || body.provider !== provider || typeof body.apiKey !== "string") {
              throw refused("another organization or provider");
            }
            return body.apiKey;
          }
        } catch (error) {
          if (error instanceof ModelGatewayError) throw error;
          // Anything else is dropped: a parser message could quote the response.
        }
        if (job.signal.aborted || attempt >= retryDelaysMs.length) throw refused("API unavailable");
        await sleep(retryDelaysMs[attempt], undefined, { signal: job.signal }).catch(() => undefined);
      }
    }
  };
  return {
    store,
    scope: (handler: JobHandler): JobHandler =>
      (job, context) => current.run({ ...context, jobId: job.id }, () => handler(job, context))
  };
}
