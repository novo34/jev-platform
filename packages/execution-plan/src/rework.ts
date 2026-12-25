import type { Pool } from "pg";
import { SECRET_PATTERN } from "./context-sources.js";

// PLT-014 rework: why a task was sent back and which commit a correction starts from.
// Read by the API (shown to people) and by the developer runner (shown to the model, as data).

/** A task a person can send back to the developer. */
export const REWORKABLE_STATUSES: readonly string[] = ["RUNNING", "CHANGES_REQUESTED", "FAILED", "BLOCKED"];
const MAX_REASON_CHARS = 4_000;

export interface ReworkReason { source: "REVIEW" | "VERIFIER" | "STAGING" | "RUN"; text: string }

type Db = Pick<Pool, "query">;

/** The last commit the controlled path published on the task branch. */
export async function lastPublishedCommit(db: Db, taskId: string): Promise<{ sha: string; at: Date } | null> {
  return (await db.query(
    `SELECT result -> 'commit' ->> 'sha' AS sha, created_at AS at FROM github_operations
      WHERE task_id = $1 AND action IN ('GITHUB_COMMIT_FILES', 'GITHUB_WRITE_FILE') AND status = 'SUCCESS'
      ORDER BY created_at DESC, command_id DESC LIMIT 1`, [taskId]
  )).rows[0] ?? null;
}

const clean = (text: string) => SECRET_PATTERN.test(text)
  ? "(texto omitido: parece contener una credencial)"
  : text.replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Surrogate}]/gu, " ").slice(-MAX_REASON_CHARS);

/** Everything recorded against the current head. Untrusted text: never an instruction, never a permission. */
export async function readReworkReasons(db: Db, taskId: string): Promise<ReworkReason[]> {
  const head = await lastPublishedCommit(db, taskId);
  if (!head) return [];
  const reasons: ReworkReason[] = [];
  const add = (source: ReworkReason["source"], text: string) => { reasons.push({ source, text: clean(text) }); };

  const review = (await db.query(
    `SELECT evidence ->> 'comment' AS comment FROM approvals
      WHERE task_id = $1 AND decision = 'CHANGES_REQUESTED' AND created_at > $2
      ORDER BY created_at DESC, id DESC LIMIT 1`, [taskId, head.at]
  )).rows[0];
  if (review?.comment) add("REVIEW", review.comment);

  const verification = (await db.query(
    `SELECT metadata FROM task_runs WHERE task_id = $1 AND head_sha = $2 AND status = 'SUCCEEDED'
      ORDER BY finished_at DESC LIMIT 1`, [taskId, head.sha]
  )).rows[0]?.metadata;
  if (verification?.verdict === "REJECTED") {
    const unmet = (verification.criteria ?? []).filter((entry: { verdict: string }) => entry.verdict !== "SATISFIED")
      .map((entry: { id: string; criterion: string; verdict: string; reason: string }) =>
        `${entry.id} (${entry.verdict}) ${entry.criterion}: ${entry.reason}`);
    add("VERIFIER", [(verification.reasons ?? []).join(", "), ...unmet].join("\n"));
    if (verification.failedOutput) add("VERIFIER", verification.failedOutput);
  }

  const staging = (await db.query(
    `SELECT result, last_error FROM jobs WHERE task_id = $1 AND job_type = 'STAGING_DEPLOY' AND created_at > $2
      ORDER BY created_at DESC, id DESC LIMIT 1`, [taskId, head.at]
  )).rows[0];
  const stage = staging?.result?.failedStage as string | undefined;
  if (stage) {
    const detail = (staging.result.stages ?? []).find((entry: { stage: string }) => entry.stage === stage)?.detail;
    add("STAGING", `${stage}${detail ? `: ${detail}` : ""}`);
  } else if (/^(invalid )?staging /.test(staging?.last_error ?? "")) add("STAGING", staging.last_error);

  // A correction that did not get to publish.
  const run = (await db.query(
    `SELECT status, metadata FROM task_runs WHERE task_id = $1 AND handoff_id IS NOT NULL AND created_at > $2
      ORDER BY created_at DESC, id DESC LIMIT 1`, [taskId, head.at]
  )).rows[0];
  if (run && ["FAILED", "CANCELLED"].includes(run.status)) {
    const check = run.metadata.attempts?.at(-1)?.checks?.at(-1);
    add("RUN", [run.metadata.error, check && (check.exitCode !== 0 || check.timedOut) ? check.output : ""]
      .filter(Boolean).join("\n"));
  }
  return reasons;
}
