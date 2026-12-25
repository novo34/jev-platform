import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { RunError } from "./developer-job.js";

/** The shared secret of signer and verifier worker, from the variable or its file. */
export async function loadSignerSecret(env: Record<string, string | undefined>): Promise<string | undefined> {
  const file = env.JEV_VERIFICATION_SIGNER_SECRET_FILE;
  const secret = (file ? await readFile(file, "utf8") : env.JEV_VERIFICATION_SIGNER_SECRET)?.trim();
  if (secret && secret.length < 32) throw new Error("JEV_VERIFICATION_SIGNER_SECRET needs at least 32 characters");
  return secret || undefined;
}

export class SignerError extends RunError {
  constructor(code: "SIGNER_UNAVAILABLE" | "SIGNATURE_REFUSED", readonly reason?: string) {
    super(code);
  }
}

export interface SignedVerification { report: string; technicalVerification: { payload: string; signature: string } }

export interface VerificationSigner {
  ready(signal: AbortSignal): Promise<void>;
  sign(runId: string, signal: AbortSignal): Promise<SignedVerification>;
}

/** Undefined without a signer configured: the verifier then records VERIFIED without a signature. */
export async function loadSignerClient(
  env: Record<string, string | undefined>, retryDelaysMs: readonly number[] = [2_000, 10_000, 30_000]
): Promise<VerificationSigner | undefined> {
  const url = env.JEV_VERIFICATION_SIGNER_URL?.trim().replace(/\/+$/, "");
  const secret = await loadSignerSecret(env);
  if (!url && !secret) return undefined;
  if (!url || !secret || !/^https?:\/\//.test(url)) {
    throw new Error("JEV_VERIFICATION_SIGNER_URL (http) and JEV_VERIFICATION_SIGNER_SECRET go together");
  }
  /** Retries only what a restart can fix; signing costs nothing and can be repeated. */
  const call = async (method: "GET" | "POST", path: string, signal: AbortSignal): Promise<unknown> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(`${url}${path}`, {
          method, redirect: "error", headers: { authorization: `Bearer ${secret}` },
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        });
        if (response.ok) return await response.json();
        if (response.status === 409) {
          throw new SignerError("SIGNATURE_REFUSED", String(((await response.json()) as { reason?: unknown }).reason).slice(0, 100));
        }
        if (response.status < 500) throw new SignerError("SIGNATURE_REFUSED", `HTTP_${response.status}`);
      } catch (error) {
        if (error instanceof SignerError) throw error;
      }
      if (signal.aborted) throw new RunError("cancelled");
      if (attempt >= retryDelaysMs.length) throw new SignerError("SIGNER_UNAVAILABLE");
      await sleep(retryDelaysMs[attempt], undefined, { signal }).catch(() => { throw new RunError("cancelled"); });
    }
  };
  return {
    async ready(signal) { await call("GET", "/ready", signal); },
    async sign(runId, signal) { return await call("POST", `/verifications/${runId}/signature`, signal) as SignedVerification; }
  };
}
