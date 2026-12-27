import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@jev/auth";
import { createDatabasePool, migrate } from "@jev/db";
import { buildApi } from "./app.js";
import { runtimePool } from "./runtime-role.fixture.js";

const owner = createDatabasePool();
const password = "project-registration-password-1";
const orgA = randomUUID(), orgB = randomUUID();
const tag = randomUUID().slice(0, 8);
const headers: Record<string, { authorization: string }> = {};
let runtime: Awaited<ReturnType<typeof runtimePool>>;
let app: ReturnType<typeof buildApi>;

beforeAll(async () => {
  await migrate(owner);
  runtime = await runtimePool(owner);
  app = buildApi({ pool: runtime.pool });
  await owner.query("INSERT INTO organizations (id, name) VALUES ($1,'PR A'), ($2,'PR B')", [orgA, orgB]);
  for (const [name, org, role] of [["admin", orgA, "ADMIN"], ["manager", orgA, "PROJECT_MANAGER"], ["dev", orgA, "DEVELOPER"],
    ["auditor", orgA, "AUDITOR"], ["client", orgA, "CLIENT"], ["other", orgB, "ADMIN"]] as const) {
    await owner.query("INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [randomUUID(), org, `pr-${name}-${tag}@test.local`, role, hashPassword(password)]);
    const login = await app.inject({ method: "POST", url: "/auth/login",
      payload: { organizationId: org, email: `pr-${name}-${tag}@test.local`, password } });
    headers[name] = { authorization: `Bearer ${login.json().token}` };
  }
});
afterAll(async () => {
  await app.close();
  await runtime.drop();
  await owner.end();
});

const post = (url: string, payload: object, who = "admin") => app.inject({ method: "POST", url, payload, headers: headers[who] });
const project = (extra: object = {}) => ({ name: `P ${tag}`, repository: `acme/app-${tag}`, ...extra });
const staging = (host: string) => ({ stagingUrl: `https://${host}-${tag}.example.test/`, stagingDatabase: true });
const stored = async (id: string) => (await owner.query(
  `SELECT p.organization_id AS org, p.status, r.full_name AS repository, r.staging_url AS url, r.staging_database_enabled AS db
     FROM projects p JOIN repositories r ON r.project_id = p.id WHERE p.id = $1`, [id])).rows[0];
const total = async () => (await owner.query("SELECT count(*)::int AS n FROM projects WHERE organization_id=$1", [orgA])).rows[0].n;

describe("project registration", () => {
  it("is for the organization ADMIN only", async () => {
    for (const who of ["manager", "dev", "auditor", "client"]) {
      expect([who, (await post("/projects", project(), who)).statusCode]).toEqual([who, 403]);
    }
    expect((await app.inject({ method: "POST", url: "/projects", payload: project() })).statusCode).toBe(401);
    expect(await total()).toBe(0);
  });

  it("registers in the session's organization, refuses duplicates and activates a SETUP project once", async () => {
    const created = await post("/projects", { ...project(), organizationId: orgB });
    expect(created.statusCode).toBe(201);
    const id = created.json().project.id as string;
    expect(await stored(id)).toMatchObject({ org: orgA, status: "SETUP", url: null, db: false });
    for (const [extra, error] of [[{ repository: `other/x-${tag}`, name: `p ${tag}` }, "PROJECT_NAME_IN_USE"],
      [{ name: "Another", repository: `ACME/app-${tag}` }, "REPOSITORY_IN_USE"]] as const) {
      const response = await post("/projects", project(extra));
      expect([response.statusCode, response.json().error]).toEqual([409, error]);
    }
    expect(await total()).toBe(1);
    expect((await post("/projects", project({ name: "Bad", stagingUrl: "http://x.test" }))).json().error).toBe("INVALID_STAGING_URL");
    expect((await post("/projects", project({ repository: "no-slash" }))).statusCode).toBe(400);

    // The same names in another organization are its own business.
    expect((await post("/projects", project(), "other")).statusCode).toBe(201);
    for (const who of ["manager", "other"]) {
      expect([who, (await post(`/projects/${id}/activate`, staging("a"), who)).statusCode]).toEqual([who, 403]);
    }
    expect((await post(`/projects/${id}/activate`, { ...staging("a"), stagingDatabase: false })).statusCode).toBe(400);
    // Pausing and resuming is not a way around it.
    for (const action of ["RESUME_PROJECT", "PAUSE_PROJECT"]) {
      expect((await post("/control/commands", { action, projectId: id, payload: {} })).statusCode).toBe(409);
    }
    expect((await stored(id)).status).toBe("SETUP");
    expect((await post(`/projects/${id}/activate`, staging("a"))).statusCode).toBe(200);
    expect(await stored(id)).toMatchObject({ status: "ACTIVE", url: `https://a-${tag}.example.test`, db: true });
    expect((await post(`/projects/${id}/activate`, staging("b"))).json().error).toBe("PROJECT_NOT_IN_SETUP");
    // Nor can the application move the staging of an active project.
    await expect(runtime.pool.query("UPDATE repositories SET staging_url='https://x.test' WHERE project_id=$1", [id]))
      .rejects.toMatchObject({ code: "42501" });

    const second = await post("/projects", { name: "Second", repository: `acme/two-${tag}` });
    const taken = await post(`/projects/${second.json().project.id}/activate`, staging("a"));
    expect(taken.json().error).toBe("STAGING_URL_IN_USE");
    expect(await stored(second.json().project.id)).toMatchObject({ status: "SETUP", url: null });
    // Nor may the primary repository take the host of another one of its own project.
    await owner.query("INSERT INTO repositories (project_id, full_name, role, staging_url) VALUES ($1,$2,'other',$3)",
      [second.json().project.id, `acme/two-api-${tag}`, `https://D-${tag}.example.test`]);
    expect((await post(`/projects/${second.json().project.id}/activate`, staging("d"))).json().error).toBe("STAGING_URL_IN_USE");
    const active = await post("/projects", { name: "Third", repository: `acme/three-${tag}`, ...staging("c") });
    expect(active.json().project.status).toBe("ACTIVE");

    const audit = (await owner.query("SELECT action FROM audit_events WHERE project_id=$1 AND result='SUCCESS' ORDER BY created_at", [id])).rows;
    expect(audit.map((row) => row.action)).toEqual(["PROJECT_REGISTERED", "PROJECT_ACTIVATED"]);
  });

  it("creates one project on a double click", async () => {
    const payload = { name: `Twice ${tag}`, repository: `acme/twice-${tag}` };
    const [a, b] = await Promise.all([post("/projects", payload), post("/projects", payload)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
  });
});
