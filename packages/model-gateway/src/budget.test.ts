import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, migrate } from "@jev/db";
import {
  BudgetStore, DEFAULT_MAX_OUTPUT_TOKENS, ModelGateway, ModelGatewayError, PricingCatalog,
  ProviderCredentialStore, ProviderRegistry, IMAGE_OUTPUT_TOKEN_BOUND, inputTokenUpperBound, plainUsage,
  type AdapterExecuteInput, type AdapterResult, type BudgetLimits, type GatewayAlert,
  type ModelGatewayRequest
} from "./index.js";

// PLT-017 against real PostgreSQL. Simulated adapters only.
const pool = createDatabasePool();
const credentials = new ProviderCredentialStore(pool, randomBytes(32).toString("base64"));
const budgets = new BudgetStore(pool);
const org = randomUUID();
const otherOrg = randomUUID();
const user = randomUUID();
const PROMPT = "budget prompt";
// 1 CHF per token keeps every amount an integer.
const pricing = new PricingCatalog({
  "openai:*": { inputPerMillionChf: 1_000_000, outputPerMillionChf: 1_000_000, cacheReadPerMillionChf: 0 }
});
const INPUT_BOUND = inputTokenUpperBound(PROMPT);
const BOUND = INPUT_BOUND + 10; // CHF, with maxOutputTokens 10

interface Project { id: string; task: string }

async function project(limits?: Partial<BudgetLimits>, taskMaxCost?: number): Promise<Project> {
  const p = { id: randomUUID(), task: randomUUID() };
  const repo = randomUUID();
  await pool.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'P')", [p.id, org]);
  await pool.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,$3,'backend')",
    [repo, p.id, `novo34/budget-${repo}`]);
  await pool.query("INSERT INTO tasks (id, project_id, repository_id, title, max_cost) VALUES ($1,$2,$3,'T',$4)",
    [p.task, p.id, repo, taskMaxCost ?? null]);
  if (limits) await budgets.setPolicy(org, p.id, user, {
    monthlyLimitChf: null, dailyLimitChf: null, taskLimitChf: null, warningThresholdPct: 80, ...limits
  });
  return p;
}

function setup(execute: (input: AdapterExecuteInput) => Promise<AdapterResult>, catalog = pricing) {
  const calls: AdapterExecuteInput[] = [];
  const alerts: GatewayAlert[] = [];
  const gateway = new ModelGateway(pool, credentials, new ProviderRegistry().register({
    provider: "openai",
    async execute(_key, input) { calls.push(input); return execute(input); },
    async health() { return { ok: true }; }
  }), catalog, 100, 30_000, a => { alerts.push(a); });
  return { gateway, calls, alerts };
}
const ok = (input = 3, output = 2) => async (): Promise<AdapterResult> => ({ content: "ok", usage: plainUsage(input, output) });
const fails = (code: "PROVIDER_HTTP_ERROR" | "PROVIDER_TIMEOUT", status?: number) => async (): Promise<AdapterResult> => {
  throw new ModelGatewayError(code, "simulated", code === "PROVIDER_TIMEOUT" || status! >= 500, status);
};
const request = (p: Project, extra: Partial<ModelGatewayRequest> = {}): ModelGatewayRequest => ({
  requestId: randomUUID(), organizationId: org, projectId: p.id, taskId: p.task, agentRole: "DEVELOPER",
  prompt: PROMPT, maxOutputTokens: 10, maxRetries: 0, targets: [{ provider: "openai", model: "m1" }], ...extra
});
const scope = (p: Project) => ({
  organizationId: org, projectId: p.id, taskId: p.task, requestId: randomUUID(), provider: "openai" as const, model: "m1"
});
const month = async (p: Project, at?: string) =>
  (await budgets.status(org, p.id, p.task, at)).periods.find(x => x.period === "MONTH")!;
const rows = async (sql: string, p: Project) => (await pool.query(sql, [p.id])).rows;
const notices = (p: Project) =>
  rows("SELECT kind, metadata->>'period' AS period, task_id FROM notifications WHERE project_id=$1 ORDER BY created_at", p);
const audits = (p: Project) => rows(
  "SELECT action, result FROM audit_events WHERE project_id=$1 AND action<>'BUDGET_POLICY_SET' ORDER BY created_at", p);
const callRows = (p: Project) => rows(
  "SELECT outcome, error_code, model FROM model_provider_calls WHERE project_id=$1 ORDER BY created_at, outcome", p);
const spend = (p: Project, amount: number, at: string, currency = "CHF") => pool.query(
  `INSERT INTO cost_events (organization_id, project_id, task_id, provider, model, currency, amount, created_at)
   VALUES ($1,$2,$3,'openai','m1',$4,$5,$6)`, [org, p.id, p.task, currency, amount, at]);

beforeAll(async () => {
  await migrate(pool);
  await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'Budget'), ($2,'Other')", [org, otherOrg]);
  await pool.query("INSERT INTO users (id, organization_id, email, display_name, role) VALUES ($1,$2,$3,'U','ADMIN')",
    [user, org, `budget-${user}@test.local`]);
  await credentials.configure(org, "openai", "sk-test-budget-secret-1234", user);
});
// Budget records are append-only: the disposable database keeps its rows.
afterAll(async () => { await pool.end(); });

describe("PLT-017 budget guard", () => {
  it("blocks a project without policy before the provider", async () => {
    const p = await project();
    const { gateway, calls } = setup(ok());
    await expect(gateway.execute(request(p))).rejects.toMatchObject({ code: "BUDGET_POLICY_REQUIRED" });
    expect(calls).toHaveLength(0);
    expect(await callRows(p)).toEqual([{ outcome: "BLOCKED", error_code: "BUDGET_POLICY_REQUIRED", model: "m1" }]);
  });

  it("allows exactly the limit, blocks above it, and the real cost replaces the reservation", async () => {
    const p = await project({ monthlyLimitChf: BOUND + 5 });
    const { gateway, calls } = setup(ok(3, 2));
    await gateway.execute(request(p));
    expect(await month(p)).toMatchObject({ spentChf: 5, reservedChf: 0 });
    await gateway.execute(request(p)); // 5 + BOUND = limit
    expect(calls).toHaveLength(2);
    await expect(gateway.execute(request(p))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" }); // 10 + BOUND
    expect(calls).toHaveLength(2);
    expect(await month(p)).toMatchObject({ spentChf: 10, reservedChf: 0, remainingChf: BOUND - 5 });
  });

  it("sends a default output cap to the provider and reserves for it", async () => {
    const p = await project({ monthlyLimitChf: INPUT_BOUND + DEFAULT_MAX_OUTPUT_TOKENS });
    const { gateway, calls } = setup(ok());
    await gateway.execute(request(p, { maxOutputTokens: undefined }));
    expect(calls[0]!.maxOutputTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
    await expect(gateway.execute(request(p, { maxOutputTokens: undefined })))
      .rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("two simultaneous calls with room for one: only one reaches the provider", async () => {
    const p = await project({ dailyLimitChf: BOUND });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { gateway, calls } = setup(async () => { await gate; return ok()(); });
    const both = [request(p), request(p)].map(r => gateway.execute(r).then(() => "ok", e => e.code as string));
    await Promise.race(both); // the blocked one finishes while the other is in flight
    release();
    expect((await Promise.all(both)).sort()).toEqual(["BUDGET_EXCEEDED", "ok"]);
    expect(calls).toHaveLength(1);
  });

  it("shares the project lock and the notice between spellings of the same UUID", async () => {
    const p = await project({ dailyLimitChf: BOUND - 1 });
    const upper = { ...request(p), projectId: request(p).projectId.toUpperCase(), taskId: request(p).taskId.toUpperCase() };
    const { gateway, calls } = setup(ok());
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('jev:budget:' || $1, 0))",
        [request(p).projectId.toLowerCase()]);
      let settled = false;
      const call = gateway.execute(upper).catch(e => e.code as string).finally(() => { settled = true; });
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      await holder.query("COMMIT");
      expect(await call).toBe("BUDGET_EXCEEDED");
    } finally {
      holder.release();
    }
    await expect(gateway.execute(request(p))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(calls).toHaveLength(0);
    const notices = await pool.query("SELECT 1 FROM notifications WHERE project_id = $1", [request(p).projectId]);
    expect(notices.rowCount).toBe(1);
  });

  it("counts Zurich calendar days and months, including the daylight-saving changes", async () => {
    const p = await project({ dailyLimitChf: 1000, monthlyLimitChf: 1000 });
    // 2027-03-28 has 23 h (CET -> CEST); 2027-10-31 has 25 h.
    await spend(p, 1, "2027-03-27T22:59:59Z"); // 27th 23:59 local
    await spend(p, 2, "2027-03-27T23:00:00Z"); // 28th 00:00
    await spend(p, 4, "2027-03-28T21:59:59Z"); // 28th 23:59
    await spend(p, 8, "2027-03-28T22:00:00Z"); // 29th 00:00
    await spend(p, 16, "2027-03-31T22:00:00Z"); // 1 April local
    await spend(p, 32, "2027-10-30T22:00:00Z"); // 31 Oct 00:00
    await spend(p, 64, "2027-10-31T22:59:59Z"); // 31 Oct 23:59
    await spend(p, 128, "2027-10-31T23:00:00Z"); // 1 Nov
    const at = async (instant: string) => {
      const found = (await budgets.status(org, p.id, undefined, instant)).periods;
      return Object.fromEntries(found.map(x => [x.period, [x.periodStart, x.spentChf]]));
    };
    expect(await at("2027-03-28T10:00:00Z")).toEqual({ DAY: ["2027-03-28", 6], MONTH: ["2027-03-01", 15] });
    expect((await at("2027-03-31T22:00:00Z")).MONTH).toEqual(["2027-04-01", 16]);
    expect(await at("2027-10-31T12:00:00Z")).toEqual({ DAY: ["2027-10-31", 96], MONTH: ["2027-10-01", 96] });
    expect((await at("2027-10-31T23:00:00Z")).DAY).toEqual(["2027-11-01", 128]);
  });

  it("applies the stricter of the policy task limit and tasks.max_cost", async () => {
    const strict = await project({ taskLimitChf: 1_000_000 }, BOUND - 1);
    const { gateway, calls } = setup(ok());
    await expect(gateway.execute(request(strict))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(await notices(strict)).toEqual([{ kind: "BUDGET_HARD_STOP", period: "TASK", task_id: strict.task }]);
    const loose = await project({ taskLimitChf: BOUND }, 9_999_999);
    await gateway.execute(request(loose));
    expect(calls).toHaveLength(1);
  });

  it("a timeout consumes the reservation and the retry that no longer fits is not made", async () => {
    const p = await project({ monthlyLimitChf: BOUND });
    const { gateway, calls } = setup(fails("PROVIDER_TIMEOUT"));
    await expect(gateway.execute(request(p, { maxRetries: 2 }))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(calls).toHaveLength(1);
    expect(await month(p)).toMatchObject({ spentChf: 0, reservedChf: BOUND, remainingChf: 0 });
    expect((await callRows(p)).map(r => [r.outcome, r.error_code]).sort()).toEqual(
      [["BLOCKED", "BUDGET_EXCEEDED"], ["TIMEOUT", "PROVIDER_TIMEOUT"]]);
  });

  it("stops the whole execution: a fallback that does not fit is not replaced by another", async () => {
    const p = await project({ monthlyLimitChf: BOUND });
    const { gateway, calls } = setup(fails("PROVIDER_HTTP_ERROR", 503));
    const targets = ["m1", "m2", "m3"].map(model => ({ provider: "openai" as const, model }));
    await expect(gateway.execute(request(p, { targets }))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(calls.map(c => c.model)).toEqual(["m1"]);
    expect((await callRows(p)).map(r => r.model)).not.toContain("m3");
  });

  it("releases only certain non-charges", async () => {
    const p = await project({ monthlyLimitChf: 1_000_000 });
    for (const status of [400, 401, 403, 404, 413, 422]) {
      const { gateway } = setup(fails("PROVIDER_HTTP_ERROR", status));
      await expect(gateway.execute(request(p))).rejects.toMatchObject({ code: "ALL_PROVIDERS_FAILED" });
    }
    expect((await month(p)).reservedChf).toBe(0);
    for (const status of [408, 409, 429, 500, undefined]) {
      const { gateway } = setup(async () => {
        throw new ModelGatewayError("PROVIDER_HTTP_ERROR", "simulated", false, status);
      });
      await expect(gateway.execute(request(p))).rejects.toMatchObject({ code: "ALL_PROVIDERS_FAILED" });
    }
    expect((await month(p)).reservedChf).toBe(5 * BOUND);
  });

  it("keeps the reservation when the cost is not estimable or cannot be stored", async () => {
    const p = await project({ monthlyLimitChf: 1_000_000 });
    const unpriced = { ...plainUsage(3, 2), cacheWriteTokens: 4, totalInputTokens: 7, totalTokens: 9 };
    await setup(async () => ({ content: "ok", usage: unpriced })).gateway.execute(request(p));
    expect(await month(p)).toMatchObject({ spentChf: 0, reservedChf: BOUND });
    // jsonb rejects \\u0000, so recording the success fails after the paid call.
    const first = request(p);
    const { gateway } = setup(ok());
    await gateway.execute(first);
    const broken = setup(async () => ({ content: "ok", usage: { ...plainUsage(3, 2), note: "\u0000" } }));
    await expect(broken.gateway.execute(request(p))).rejects.toThrow();
    expect((await month(p)).reservedChf).toBe(2 * BOUND);
  });

  it("an orphan reservation of a crashed process keeps counting", async () => {
    const p = await project({ monthlyLimitChf: BOUND });
    await budgets.reserve(scope(p), 1);
    const { gateway, calls } = setup(ok());
    await expect(gateway.execute(request(p))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(calls).toHaveLength(0);
  });

  it("warns once, then stops with one notification and audit however often it repeats", async () => {
    const p = await project({ monthlyLimitChf: 100 });
    await budgets.reserve(scope(p), 79);
    expect(await notices(p)).toEqual([]);
    await budgets.reserve(scope(p), 1); // 80 %
    await budgets.reserve(scope(p), 1);
    expect(await notices(p)).toEqual([{ kind: "BUDGET_WARNING", period: "MONTH", task_id: null }]);
    const { gateway } = setup(ok());
    for (let i = 0; i < 3; i += 1) {
      await expect(gateway.execute(request(p))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    }
    expect((await notices(p)).map(n => n.kind)).toEqual(["BUDGET_WARNING", "BUDGET_HARD_STOP"]);
    expect(await audits(p)).toEqual([
      { action: "BUDGET_WARNING", result: "WARNING" }, { action: "BUDGET_HARD_STOP", result: "BLOCKED" }
    ]);
    expect((await callRows(p)).filter(r => r.outcome === "BLOCKED")).toHaveLength(3);
  });

  it("notifies a stop again after the limits change, once per policy version", async () => {
    const p = await project({ monthlyLimitChf: 1 });
    const stop = () => expect(budgets.reserve(scope(p), 50)).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await stop();
    await stop();
    expect(await notices(p)).toHaveLength(1);
    await budgets.setPolicy(org, p.id, user, {
      monthlyLimitChf: 2, dailyLimitChf: null, taskLimitChf: null, warningThresholdPct: 80
    });
    await stop();
    await stop();
    expect((await notices(p)).map(n => n.kind)).toEqual(["BUDGET_HARD_STOP", "BUDGET_HARD_STOP"]);
    expect(await audits(p)).toHaveLength(2);
  });

  it("never adds another currency: it blocks", async () => {
    const p = await project({ monthlyLimitChf: 1_000_000 });
    await spend(p, 1, new Date().toISOString(), "USD");
    const { gateway, calls } = setup(ok());
    await expect(gateway.execute(request(p))).rejects.toMatchObject({ code: "BUDGET_CURRENCY_UNSUPPORTED" });
    expect(calls).toHaveLength(0);
    expect(await month(p)).toMatchObject({ spentChf: 0, foreignCurrencyEvents: 1 });
    expect((await notices(p)).map(n => n.kind)).toEqual(["BUDGET_HARD_STOP"]);
  });

  it("records a real cost above the bound and warns", async () => {
    const p = await project({ monthlyLimitChf: 1_000_000 });
    const { gateway, alerts } = setup(ok(BOUND, 100));
    await gateway.execute(request(p));
    expect(await month(p)).toMatchObject({ spentChf: BOUND + 100, reservedChf: 0 });
    expect((await notices(p)).map(n => n.kind)).toEqual(["BUDGET_COST_ABOVE_BOUND"]);
    expect(alerts.map(a => a.code)).toEqual(["COST_ABOVE_BUDGET_BOUND"]);
  });

  it("keeps PRICING_REQUIRED and never exposes another organization's budget", async () => {
    const p = await project({ monthlyLimitChf: 1_000_000 });
    const unpriced = setup(ok(), new PricingCatalog());
    await expect(unpriced.gateway.execute(request(p))).rejects.toMatchObject({ code: "PRICING_REQUIRED" });
    expect((await budgets.status(otherOrg, p.id)).policy).toBeNull();
    await expect(budgets.reserve({ ...scope(p), organizationId: otherOrg }, 1))
      .rejects.toMatchObject({ code: "BUDGET_POLICY_REQUIRED" });
    await expect(budgets.setPolicy(otherOrg, p.id, user, {
      monthlyLimitChf: 1, dailyLimitChf: null, taskLimitChf: null, warningThresholdPct: 80
    })).rejects.toThrow();
  });

  it("rejects changing or deleting budget records", async () => {
    const p = await project({ monthlyLimitChf: 100 });
    await budgets.reserve(scope(p), 1);
    for (const sql of [
      "UPDATE budget_reservations SET amount_chf = 0 WHERE project_id=$1",
      "DELETE FROM budget_reservations WHERE project_id=$1",
      "UPDATE budget_policies SET monthly_limit_chf = 1000 WHERE project_id=$1"
    ]) {
      await expect(pool.query(sql, [p.id])).rejects.toMatchObject({ code: "23514" });
    }
  });
});

describe("PLT-028/029 pictures", () => {
  const images = [{ label: "STYLE_REFERENCE", mimeType: "image/png", data: Buffer.from("x") }];
  const catalog = new PricingCatalog({ "openai:*": {
    inputPerMillionChf: 1_000_000, outputPerMillionChf: 1_000_000, cacheReadPerMillionChf: 0, imageInputTokens: 1000 } });
  const withPictures = (execute: (input: AdapterExecuteInput) => Promise<AdapterResult>, prices = catalog, reads = true) => {
    const calls: AdapterExecuteInput[] = [];
    const gateway = new ModelGateway(pool, credentials, new ProviderRegistry().register({
      provider: "openai", supportsImageInput: reads, supportsImageOutput: reads,
      async execute(_key, input) { calls.push(input); return execute(input); },
      async health() { return { ok: true }; }
    }), prices, 100, 30_000, () => undefined);
    return { gateway, calls };
  };

  it("refuses before spending when the model is not declared to read pictures", async () => {
    const p = await project({ monthlyLimitChf: 1_000_000 });
    for (const { gateway, calls } of [withPictures(ok(), pricing), withPictures(ok(), catalog, false)]) {
      await expect(gateway.execute(request(p, { images }))).rejects.toMatchObject({ code: "VISION_UNSUPPORTED" });
      expect(calls).toHaveLength(0);
    }
    await expect(withPictures(ok(), catalog, false).gateway.execute(
      request(p, { imageOutput: { size: "1024x1024", format: "png" } }))).rejects.toMatchObject({ code: "IMAGE_OUTPUT_UNSUPPORTED" });
    expect(await month(p)).toMatchObject({ spentChf: 0, reservedChf: 0 });
  });

  it("reserves the declared bound of every picture and the image output bound", async () => {
    // Text bound + one picture + output cap (CHF 1 per token).
    const limit = BOUND + 1000;
    const tight = await project({ monthlyLimitChf: limit - 1 });
    await expect(withPictures(ok()).gateway.execute(request(tight, { images }))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    const enough = await project({ monthlyLimitChf: limit });
    const { gateway, calls } = withPictures(ok());
    await gateway.execute(request(enough, { images }));
    expect(calls[0]!.images).toEqual(images);
    const image = await project({ monthlyLimitChf: INPUT_BOUND + IMAGE_OUTPUT_TOKEN_BOUND - 1 });
    await expect(withPictures(ok()).gateway.execute(request(image, { imageOutput: { size: "1024x1024", format: "png" } })))
      .rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });
});
