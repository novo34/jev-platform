import { SECRET_PATTERN } from "@jev/execution-plan";

export const REDACTED = "[REDACTED]";

const PATTERNS: RegExp[] = [
  /github_pat_[A-Za-z0-9_]{10,}/g,
  /\bgh[pousr]_[A-Za-z0-9_]{10,}/g,
  /x-access-token:[^@\s'"]+@/gi,
  // Header-style lines: the whole value is dropped (Basic/Bearer/token ...).
  /authorization\s*[:=]\s*[^\r\n]*/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g
];
const SHAPES = new RegExp(SECRET_PATTERN.source, "g");
// The END line of a key whose BEGIN was cut away: everything before it may be key material.
const KEY_TAIL = /^[\s\S]*-----END [A-Z ]*PRIVATE KEY-----/;

/**
 * Removes the concrete secrets and known credential shapes from any text that
 * leaves the executor (command output, logs, error messages).
 */
export function sanitizeOutput(text: string, secrets: readonly string[] = []): string {
  let result = String(text);
  for (const secret of secrets) {
    if (!secret) continue;
    const variants = new Set([
      secret,
      encodeURIComponent(secret),
      Buffer.from(secret).toString("base64"),
      Buffer.from(`x-access-token:${secret}`).toString("base64")
    ]);
    for (const variant of variants) if (variant) result = result.split(variant).join(REDACTED);
  }
  for (const pattern of PATTERNS) result = result.replace(pattern, (m) => m.endsWith("@") && /^x-access-token/i.test(m) ? `x-access-token:${REDACTED}@` : REDACTED);
  return result.replace(SHAPES, REDACTED).replace(KEY_TAIL, REDACTED);
}
