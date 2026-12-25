import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, migrate } from "@jev/db";
import { hashPassword } from "@jev/auth";
import { buildApi } from "./app.js";

// PLT-017 routes. No provider is involved.
const pool = createDatabasePool();
const password = "budget-routes-password-1";
const orgA = randomUUID();
const orgB = randomUUID();
const project = randomUUID();
const users = {
  admin: [randomUUID(), orgA, "ADMIN"], dev: [randomUUID(), orgA, "DEVELOPER"],
  client: [randomUUID(), orgA, "CLIENT"], other: [randomUUID(), orgB, "ADMIN"]
} as const;
const app = buildApi({ pool });
const headers: Record<string, { authorization: string }> = {};
const url = `/projects/${project}/budget`;
const limits = { monthlyLimitChf: 20, dailyLimitChf: null, taskLimitChf: 1.5 };

beforeAll(async () => {
  await migrate(pool);
  for (const org of [orgA, orgB]) await pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Budget')", [org]);
  await pool.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'P')", [project, orgA]);
  for (const [name, [id, org, role]] of Object.entries(users)) {
    const email = `budget-${name}-${id}@test.local`;
    await pool.query(
      "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [id, org, email, role, hashPassword(password)]
    );
    if (role !== "ADMIN") {
      await pool.query("INSERT INTO project_memberships (project_id, user_id, role) VALUES ($1,$2,$3)", [project, id, role]);
    }
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { organizationId: org, email, password } });
    headers[name] = { authorization: `Bearer ${login.json().token}` };
  }
});

// Budget records are append-only: the disposable database keeps its rows.
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("PLT-017 budget routes", () => {
  it("only an ADMIN of the organization sets limits, audited with previous and new values", async () => {
    for (const who of ["dev", "client", "other"]) {
      const refused = await app.inject({ method: "PUT", url, payload: limits, headers: headers[who]! });
      expect(refused.statusCode).toBe(403);
    }
    expect((await app.inject({ method: "PUT", url, payload: limits })).statusCode).toBe(401);
    for (const payload of [
      { monthlyLimitChf: null, dailyLimitChf: null, taskLimitChf: null },
      { monthlyLimitChf: 1 },
      { ...limits, dailyLimitChf: -1 },
      { ...limits, warningThresholdPct: 0 }
    ]) {
      expect((await app.inject({ method: "PUT", url, payload, headers: headers.admin! })).statusCode).toBe(400);
    }
    const first = await app.inject({ method: "PUT", url, payload: limits, headers: headers.admin! });
    expect(first.json().policy).toMatchObject({ version: 1, ...limits, warningThresholdPct: 80 });
    const second = await app.inject({
      method: "PUT", url, headers: headers.admin!, payload: { ...limits, monthlyLimitChf: 30, warningThresholdPct: 50 }
    });
    expect(second.json().policy).toMatchObject({ version: 2, monthlyLimitChf: 30, warningThresholdPct: 50 });
    const audit = await pool.query(
      `SELECT actor_id, evidence FROM audit_events WHERE project_id=$1 AND action='BUDGET_POLICY_SET'
        ORDER BY (evidence->'next'->>'version')::int`, [project]
    );
    expect(audit.rows).toHaveLength(2);
    expect(audit.rows[0].evidence.previous).toBeNull();
    expect(audit.rows[1]).toMatchObject({
      actor_id: users.admin[0],
      evidence: { previous: { monthlyLimitChf: 20 }, next: { monthlyLimitChf: 30 } }
    });
  });

  it("GET reports spent, reserved and remaining; CLIENT and other organizations are refused", async () => {
    const response = await app.inject({ method: "GET", url, headers: headers.dev! });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ currency: "CHF", timeZone: "Europe/Zurich", policy: { version: 2 } });
    expect(response.json().periods).toEqual(expect.arrayContaining([
      expect.objectContaining({ period: "MONTH", limitChf: 30, spentChf: 0, reservedChf: 0, remainingChf: 30 }),
      expect.objectContaining({ period: "DAY", limitChf: null, remainingChf: null })
    ]));
    for (const who of ["client", "other"]) {
      expect((await app.inject({ method: "GET", url, headers: headers[who]! })).statusCode).toBe(403);
    }
    const unknown = await app.inject({ method: "GET", url: `${url}?taskId=${randomUUID()}`, headers: headers.admin! });
    expect(unknown.statusCode).toBe(404);
  });

  it("lists project notifications and marks them read, never across organizations", async () => {
    const id = (await pool.query(
      `INSERT INTO notifications (organization_id, project_id, kind, title, body)
       VALUES ($1,$2,'BUDGET_WARNING','t','b') RETURNING id`, [orgA, project]
    )).rows[0].id as string;
    const list = `/projects/${project}/notifications`;
    const read = (notification: string, who: string) =>
      app.inject({ method: "POST", url: `${list}/${notification}/read`, headers: headers[who]! });
    expect((await app.inject({ method: "GET", url: list, headers: headers.dev! })).json().notifications)
      .toEqual([expect.objectContaining({ id, status: "UNREAD" })]);
    expect((await read(id, "other")).statusCode).toBe(404);
    expect((await read(id, "dev")).statusCode).toBe(204);
    expect((await read(randomUUID(), "dev")).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: list, headers: headers.admin! })).json().notifications[0].status).toBe("UNREAD");
    expect((await app.inject({ method: "GET", url: list, headers: headers.dev! })).json().notifications[0].status).toBe("READ");
  });
});
