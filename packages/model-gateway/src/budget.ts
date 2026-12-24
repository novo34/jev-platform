import type { Pool, PoolClient } from "pg";
import { ModelGatewayError, type ModelProvider } from "./types.js";

// PLT-017. CHF only; calendar day and month of this zone, computed by PostgreSQL.
export const BUDGET_TIME_ZONE = "Europe/Zurich";

export type BudgetPeriod = "DAY" | "MONTH" | "TASK";

export interface BudgetLimits {
  monthlyLimitChf: number | null;
  dailyLimitChf: number | null;
  taskLimitChf: number | null;
  warningThresholdPct: number;
}

export interface BudgetPolicy extends BudgetLimits {
  version: number;
  createdBy: string;
  createdAt: string;
}

export interface BudgetPeriodStatus {
  period: BudgetPeriod;
  // Local (Europe/Zurich) first day of the period; null for TASK.
  periodStart: string | null;
  limitChf: number | null;
  spentChf: number;
  reservedChf: number;
  remainingChf: number | null;
  // Cost events in another currency inside the period: calls stay blocked.
  foreignCurrencyEvents: number;
  exceeded: boolean;
  warning: boolean;
}

export interface BudgetScope {
  organizationId: string;
  projectId: string;
  taskId: string;
  provider: ModelProvider;
  model: string;
}

type Queryable = Pick<PoolClient, "query">;

// uuid::text: every spelling of the same id must share the lock (and the notice key).
const lock = (client: Queryable, projectId: string) =>
  client.query("SELECT pg_advisory_xact_lock(hashtextextended('jev:budget:' || $1::uuid::text, 0))", [projectId]);

async function latestPolicy(
  client: Queryable, organizationId: string, projectId: string
): Promise<BudgetPolicy | undefined> {
  const found = await client.query(
    `SELECT version, monthly_limit_chf::float8 AS "monthlyLimitChf",
            daily_limit_chf::float8 AS "dailyLimitChf", task_limit_chf::float8 AS "taskLimitChf",
            warning_threshold_pct AS "warningThresholdPct", created_by AS "createdBy",
            created_at AS "createdAt"
       FROM budget_policies WHERE project_id = $1 AND organization_id = $2
      ORDER BY version DESC LIMIT 1`,
    [projectId, organizationId]
  );
  return found.rows[0] as BudgetPolicy | undefined;
}

// One statement, hence one snapshot: a settlement committing meanwhile is seen
// either as the reservation or as its cost event, never both nor neither.
// $bound is the upper bound of the attempt about to be made (0 for reporting).
async function periods(
  client: Queryable, projectId: string, taskId: string | undefined,
  policy: BudgetLimits | undefined, bound: string, at: string | undefined
): Promise<BudgetPeriodStatus[]> {
  const result = await client.query(
    `WITH clock AS (SELECT COALESCE($3::timestamptz, clock_timestamp()) AS ts),
     periods AS (
       SELECT 'DAY' AS period, date_trunc('day', ts AT TIME ZONE $4) AS local_start,
              INTERVAL '1 day' AS length, $5::numeric AS max_chf FROM clock
       UNION ALL
       SELECT 'MONTH', date_trunc('month', ts AT TIME ZONE $4), INTERVAL '1 month', $6::numeric FROM clock
       UNION ALL
       -- LEAST ignores NULL: the stricter of the policy and tasks.max_cost (read as CHF).
       SELECT 'TASK', NULL::timestamp, NULL::interval,
              LEAST($7::numeric, (SELECT max_cost FROM tasks WHERE id = $2 AND project_id = $1))
        WHERE $2::uuid IS NOT NULL
     ),
     floor AS (SELECT (date_trunc('month', ts AT TIME ZONE $4) AT TIME ZONE $4) AS ts FROM clock),
     spend AS (
       SELECT c.amount, c.currency, c.task_id, c.created_at, FALSE AS reserved
         FROM cost_events c
        WHERE c.project_id = $1 AND (c.created_at >= (SELECT ts FROM floor) OR c.task_id = $2)
       UNION ALL
       SELECT r.amount_chf, 'CHF', r.task_id, r.created_at, TRUE
         FROM budget_reservations r
        WHERE r.project_id = $1 AND (r.created_at >= (SELECT ts FROM floor) OR r.task_id = $2)
          AND NOT EXISTS (SELECT 1 FROM cost_events c WHERE c.budget_reservation_id = r.id)
          AND NOT EXISTS (SELECT 1 FROM budget_releases x WHERE x.reservation_id = r.id)
     ),
     totals AS (
       SELECT p.period, p.local_start, p.max_chf,
              COALESCE(SUM(s.amount) FILTER (WHERE NOT s.reserved AND s.currency = 'CHF'), 0) AS spent,
              COALESCE(SUM(s.amount) FILTER (WHERE s.reserved), 0) AS reserved,
              COUNT(*) FILTER (WHERE s.currency <> 'CHF' AND s.amount > 0) AS foreign_events
         FROM periods p
         LEFT JOIN spend s ON CASE WHEN p.period = 'TASK' THEN s.task_id = $2
              ELSE s.created_at >= (p.local_start AT TIME ZONE $4)
               AND s.created_at < ((p.local_start + p.length) AT TIME ZONE $4) END
        GROUP BY p.period, p.local_start, p.max_chf
     )
     SELECT period, to_char(local_start, 'YYYY-MM-DD') AS "periodStart",
            max_chf::float8 AS "limitChf", spent::float8 AS "spentChf", reserved::float8 AS "reservedChf",
            CASE WHEN max_chf IS NOT NULL THEN GREATEST(max_chf - spent - reserved, 0)::float8 END AS "remainingChf",
            foreign_events::int AS "foreignCurrencyEvents",
            COALESCE(spent + reserved + $8::numeric > max_chf, FALSE) AS exceeded,
            COALESCE(spent + reserved + $8::numeric >= max_chf * $9::int / 100, FALSE) AS warning
       FROM totals ORDER BY period`,
    [projectId, taskId ?? null, at ?? null, BUDGET_TIME_ZONE,
      policy?.dailyLimitChf ?? null, policy?.monthlyLimitChf ?? null, policy?.taskLimitChf ?? null,
      bound, policy?.warningThresholdPct ?? 100]
  );
  return result.rows as BudgetPeriodStatus[];
}

type NoticeKind = "BUDGET_WARNING" | "BUDGET_HARD_STOP" | "BUDGET_COST_ABOVE_BOUND";

const NOTICE_TITLES: Record<NoticeKind, string> = {
  BUDGET_WARNING: "Budget warning threshold reached",
  BUDGET_HARD_STOP: "Budget hard stop",
  BUDGET_COST_ABOVE_BOUND: "Provider cost exceeded the reserved bound"
};

// Deduplicated notification; the audit event is written only with a new one
// (every blocked call is already a row of model_provider_calls).
async function notify(
  client: Queryable, scope: BudgetScope, kind: NoticeKind, period: BudgetPeriod,
  periodStart: string | null, body: string, evidence: Record<string, unknown>,
  // Warnings and stops: changed limits (a new version) notify again in the same period.
  policyVersion?: number
): Promise<void> {
  const taskId = period === "TASK" ? scope.taskId : null;
  const metadata = JSON.stringify({ period, periodStart, ...evidence });
  const created = await client.query(
    `INSERT INTO notifications (organization_id, project_id, task_id, kind, title, body, metadata, dedup_key)
     VALUES ($1, $2::uuid, $3::uuid, $4, $5, $6, $7::jsonb,
             concat_ws(':', 'budget', $2::uuid, COALESCE($3::uuid::text, '-'), $8::text))
     ON CONFLICT (dedup_key) DO NOTHING RETURNING id`,
    [scope.organizationId, scope.projectId, taskId, kind, NOTICE_TITLES[kind], body, metadata,
      [kind, period, periodStart ?? "-", policyVersion ?? "-"].join(":")]
  );
  if (!created.rows[0]) return;
  await client.query(
    `INSERT INTO audit_events (organization_id, project_id, task_id, actor_type, actor_id, action,
                               target_type, target_id, result, provider, model, evidence)
     VALUES ($1, $2, $3, 'SYSTEM', 'model-gateway', $4, 'notification', $5, $6, $7, $8, $9::jsonb)`,
    [scope.organizationId, scope.projectId, scope.taskId, kind, created.rows[0].id,
      kind === "BUDGET_HARD_STOP" ? "BLOCKED" : "WARNING", scope.provider, scope.model, metadata]
  );
}

export class BudgetStore {
  constructor(private readonly pool: Pool) {}

  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  // Before EVERY provider attempt. Returns the reservation id, or throws without
  // reserving; notices of a stop are committed before throwing. `at` is for tests.
  async reserve(scope: BudgetScope & { requestId: string }, boundChf: number, at?: string): Promise<string> {
    const outcome = await this.transaction<string | ModelGatewayError>(async (client) => {
      await lock(client, scope.projectId);
      const policy = await latestPolicy(client, scope.organizationId, scope.projectId);
      if (!policy) {
        return new ModelGatewayError("BUDGET_POLICY_REQUIRED", "the project has no budget policy");
      }
      const now = at ?? (await client.query("SELECT clock_timestamp()::text AS now")).rows[0].now as string;
      const bound = boundChf.toFixed(6);
      const status = await periods(client, scope.projectId, scope.taskId, policy, bound, now);
      const limited = status.filter(p => p.limitChf !== null);
      const foreign = limited.filter(p => p.foreignCurrencyEvents > 0);
      const stopped = foreign.length > 0 ? foreign : limited.filter(p => p.exceeded);
      for (const p of stopped.length > 0 ? stopped : limited.filter(p => p.warning)) {
        await notify(
          client, scope, stopped.length > 0 ? "BUDGET_HARD_STOP" : "BUDGET_WARNING", p.period, p.periodStart,
          `${p.period} budget CHF ${p.limitChf}: spent ${p.spentChf}, reserved ${p.reservedChf}, next call up to ${bound}` +
            (foreign.length > 0 ? "; costs in another currency cannot be added" : ""),
          { limitChf: p.limitChf, spentChf: p.spentChf, reservedChf: p.reservedChf, boundChf: Number(bound),
            policyVersion: policy.version, requestId: scope.requestId },
          policy.version
        );
      }
      if (foreign.length > 0) {
        return new ModelGatewayError(
          "BUDGET_CURRENCY_UNSUPPORTED", "the project has costs in a currency other than CHF"
        );
      }
      if (stopped.length > 0) {
        return new ModelGatewayError(
          "BUDGET_EXCEEDED", `budget exceeded: ${stopped.map(p => p.period).join(", ")}`
        );
      }
      const reserved = await client.query(
        `INSERT INTO budget_reservations
           (organization_id, project_id, task_id, request_id, provider, model, amount_chf, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [scope.organizationId, scope.projectId, scope.taskId, scope.requestId,
          scope.provider, scope.model, bound, now]
      );
      return reserved.rows[0].id as string;
    });
    if (outcome instanceof ModelGatewayError) throw outcome;
    return outcome;
  }

  // Only when it is certain the provider charged nothing.
  async release(reservationId: string, reason: "NOT_SENT" | "PROVIDER_REJECTED"): Promise<void> {
    await this.pool.query(
      "INSERT INTO budget_releases (reservation_id, reason) VALUES ($1, $2)", [reservationId, reason]
    );
  }

  async costAboveBound(scope: BudgetScope, boundChf: number, costChf: number): Promise<void> {
    await this.transaction(async (client) => {
      const day = (await client.query(
        "SELECT to_char(clock_timestamp() AT TIME ZONE $1, 'YYYY-MM-DD') AS day", [BUDGET_TIME_ZONE]
      )).rows[0].day as string;
      await notify(client, scope, "BUDGET_COST_ABOVE_BOUND", "DAY", day,
        `${scope.provider}/${scope.model} cost CHF ${costChf} against a reserved bound of CHF ${boundChf}; check the configured pricing`,
        { boundChf, costChf });
    });
  }

  async status(organizationId: string, projectId: string, taskId?: string, at?: string): Promise<{
    policy: BudgetPolicy | null; periods: BudgetPeriodStatus[];
  }> {
    const policy = await latestPolicy(this.pool, organizationId, projectId);
    return {
      policy: policy ?? null,
      periods: await periods(this.pool, projectId, taskId, policy, "0", at)
    };
  }

  // The caller authorizes (organization ADMIN). Append-only, audited.
  async setPolicy(
    organizationId: string, projectId: string, actorId: string, limits: BudgetLimits
  ): Promise<BudgetPolicy> {
    return this.transaction(async (client) => {
      await lock(client, projectId);
      const previous = await latestPolicy(client, organizationId, projectId);
      await client.query(
        `INSERT INTO budget_policies (organization_id, project_id, version, monthly_limit_chf,
           daily_limit_chf, task_limit_chf, warning_threshold_pct, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [organizationId, projectId, (previous?.version ?? 0) + 1, limits.monthlyLimitChf,
          limits.dailyLimitChf, limits.taskLimitChf, limits.warningThresholdPct, actorId]
      );
      const next = (await latestPolicy(client, organizationId, projectId))!;
      await client.query(
        `INSERT INTO audit_events (organization_id, project_id, actor_type, actor_id, action,
                                   target_type, target_id, result, evidence)
         VALUES ($1, $2::uuid, 'USER', $3, 'BUDGET_POLICY_SET', 'project', $2::text, 'SUCCESS', $4::jsonb)`,
        [organizationId, projectId, actorId, JSON.stringify({ previous: previous ?? null, next })]
      );
      return next;
    });
  }
}
