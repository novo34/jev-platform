import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { ControlError, GitHubError, type ControlService, type GitHubFailureCode } from "@jev/control";
import { ModelGatewayError, type ProviderCredentialStore } from "@jev/model-gateway";
import { loadSharedSecret } from "@jev/shared";
import type { JobContext, JobHandler } from "./runtime.js";

/**
 * PLT-032/033: the runner gets provider keys, clone tokens and GitHub operations from the API, one job
 * at a time; the job it is asking for is the one whose handler is running. Nothing is kept: every
 * model call and every clone asks again.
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
  /** Failures carry only codes: a network or parser message could quote the response. */
  const post = async (path: string, body: Record<string, unknown>): Promise<Record<string, any>> => {
    const job = current.getStore();
    if (!job?.workerId) throw new ControlError("FORBIDDEN", "run request refused: no job");
    let status = 503;
    let data: Record<string, any> = {};
    try {
      const response = await fetch(`${url}/internal/runs/${job.jobId}/${path}`, {
        method: "POST", redirect: "error",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ workerId: job.workerId, ...body }),
        signal: AbortSignal.any([job.signal, AbortSignal.timeout(120_000)])
      });
      status = response.status;
      data = await response.json() as Record<string, any>;
      if (response.ok) return data;
    } catch {
      status = 503;
    }
    if (data.error === "GITHUB") throw new GitHubError(data.code as GitHubFailureCode);
    if (data.error === "CONTROL") throw new ControlError(data.code, String(data.message));
    if (status >= 500) throw new GitHubError("GITHUB_UNAVAILABLE");
    throw new ControlError("FORBIDDEN", `run request refused: ${String(data.reason ?? status)}`);
  };
  // The requester is the run's, read by the API from its records; the runner cannot choose one.
  const control: Pick<ControlService, "execute"> = {
    execute: async <T>(command: Parameters<ControlService["execute"]>[0]) => await post("github",
      { action: command.action, commandId: command.commandId, payload: command.payload }) as Awaited<ReturnType<ControlService["execute"]>> & { data: T }
  };
  return {
    control,
    /** PLT-016: no choice travels with the request; the API computes the step or does nothing. */
    chain: () => post("next-step", {}),
    /** PLT-029: the screenshots of this run's UI redesign; the runner never reads them from the database. */
    async visual() {
      const body = await post("visual", {});
      return {
        workType: String(body.workType), targetArea: typeof body.targetArea === "string" ? body.targetArea : null,
        images: (body.images as Array<{ role: string; mimeType: string; data: string }>).map((image) =>
          ({ role: image.role, mimeType: image.mimeType, data: Buffer.from(image.data, "base64") }))
      };
    },
    async cloneToken(_projectId: string, repoFullName: string): Promise<{ token: string }> {
      const body = await post("clone-token", {});
      if (body.repoFullName !== repoFullName || typeof body.token !== "string") {
        throw new ControlError("FORBIDDEN", "run request refused: another repository");
      }
      return { token: body.token };
    },
    store,
    scope: (handler: JobHandler): JobHandler =>
      (job, context) => current.run({ ...context, jobId: job.id }, () => handler(job, context))
  };
}
