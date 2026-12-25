export type ServiceName = "web" | "api" | "worker";

export interface HealthStatus {
  service: ServiceName;
  status: "ok";
  timestamp: string;
}

/** The verifier's private key belongs to the signer process only (docs/GITHUB_APP.md). */
export function assertNoSigningKey(env: Record<string, string | undefined>): void {
  if (env.JEV_VERIFICATION_SIGNING_KEY_FILE) {
    throw new Error("JEV_VERIFICATION_SIGNING_KEY_FILE belongs to the signer process, never to the API or a worker");
  }
}

export function createHealthStatus(service: ServiceName): HealthStatus {
  return {
    service,
    status: "ok",
    timestamp: new Date().toISOString()
  };
}

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An identifier that may enter the logs: a UUID, so it cannot carry text or secrets. */
export const asUuid = (value: unknown): string | undefined =>
  typeof value === "string" && REQUEST_ID.test(value) ? value.toLowerCase() : undefined;

const CODE_LIKE = /^[A-Za-z0-9_.:-]{1,100}$/;
const codeLike = (value: unknown) => typeof value === "string" && CODE_LIKE.test(value) ? value : undefined;

/**
 * Errors leave the process without free text: database, provider and parser messages can echo
 * input values. Only the class, code-like fields and the stack frames are logged.
 */
function serializeError(error: any) {
  const message = String(error?.message ?? "");
  const stack = typeof error?.stack === "string" ? error.stack : "";
  return {
    type: String(error?.name ?? "Error"),
    code: codeLike(error?.code),
    message: codeLike(message) ?? "[redacted]",
    stack: stack.slice(stack.indexOf(message) + message.length).split("\n").filter((line: string) => /^\s+at /.test(line)).join("\n")
  };
}

/** pino options shared by every service (PLT-031). */
export const LOG_OPTIONS = {
  serializers: { err: serializeError },
  hooks: {
    // Without an explicit message pino would use the error's own message.
    logMethod(this: unknown, args: any[], method: (...values: any[]) => void) {
      const [first, message] = args;
      method.apply(this, message === undefined && (first instanceof Error || first?.err) ? [first, "error"] : args);
    }
  }
};
