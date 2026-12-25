import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import { hashPassword } from "@jev/auth";
import {
  OpenAIAdapter, ProviderCredentialStore, ProviderRegistry, reencryptCredentials
} from "@jev/model-gateway";
import { buildApi } from "./app.js";

// PLT-032 end to end under the RESTRICTED runtime role (provisioned by the real
// script); fixtures are created as the migrator. The provider is simulated.
// Own database: re-encryption covers every organization, and other suites seal with other keys.
const database = `jev_secrets_${randomBytes(5).toString("hex")}`;
const databaseUrl = new URL(process.env.DATABASE_URL!);
databaseUrl.pathname = `/${database}`;
const maintenance = createDatabasePool();
const admin = createDatabasePool({ connectionString: databaseUrl.toString() });
const role = `jev_rt_sec_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
const password = "provider-secrets-password-1";
const org = randomUUID();
const otherOrg = randomUUID();
const key = randomBytes(32).toString("base64");
const newKey = randomBytes(32).toString("base64");
const FIRST = "sk-first-value-1111AAAA";
const SECOND = "sk-second-value-2222BBBB";
const users: Record<string, string> = {
  admin: org, pm: org, developer: org, client: org, outsider: otherOrg
};
const roles: Record<string, string> = {
  admin: "ADMIN", pm: "PROJECT_MANAGER", developer: "DEVELOPER", client: "CLIENT", outsider: "ADMIN"
};

// The provider answers 401 quoting the key back, the worst case for leaks.
const requests: { url: string; method?: string }[] = [];
const registry = new ProviderRegistry().register(new OpenAIAdapter(async (url, init) => {
  requests.push({ url: String(url), method: init?.method });
  const authorization = (init?.headers as Record<string, string>).Authorization;
  return authorization === `Bearer ${SECOND}`
    ? new Response("{}", { status: 200 })
    : new Response(JSON.stringify({ error: { message: `bad key ${authorization}` } }), { status: 401 });
}, "https://provider.test/v1"));

beforeAll(async () => {
  await maintenance.query(`CREATE DATABASE "${database}"`);
  await migrate(admin);
  await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  const script = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, "..", "security", "provision-runtime-role.sql"), "utf8");
  await admin.query(script.replaceAll("jev_runtime", role));
  const dbPassword = randomBytes(24).toString("hex");
  const literal = (await admin.query("SELECT quote_literal($1::text) AS v", [dbPassword])).rows[0].v;
  await admin.query(`ALTER ROLE "${role}" PASSWORD ${literal}`);
  const url = new URL(databaseUrl);
  url.username = role;
  url.password = dbPassword;
  runtime = createDatabasePool({ connectionString: url.toString() });

  await admin.query("INSERT INTO organizations (id, name) VALUES ($1,'Secrets'), ($2,'Other')", [org, otherOrg]);
  const hash = hashPassword(password);
  for (const [name, organizationId] of Object.entries(users)) {
    await admin.query(
      "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [randomUUID(), organizationId, `${name}@secrets.test`, roles[name], hash]
    );
  }
});

afterAll(async () => {
  await runtime?.end();
  await admin.query(`DROP OWNED BY "${role}"`);
  await admin.end();
  await maintenance.query(`DROP DATABASE "${database}" WITH (FORCE)`);
  await maintenance.query(`DROP ROLE "${role}"`);
  await maintenance.end();
});

async function client(name: string, encryptionKey = key) {
  const app = buildApi({ pool: runtime, providerEncryptionKey: encryptionKey, providerRegistry: registry });
  const login = await app.inject({
    method: "POST", url: "/auth/login",
    payload: { organizationId: users[name], email: `${name}@secrets.test`, password }
  });
  const headers = { authorization: `Bearer ${login.json().token}` };
  return (method: "GET" | "PUT" | "POST" | "DELETE", url: string, apiKey?: string) =>
    app.inject({ method, url, headers, ...(apiKey === undefined ? {} : { payload: { apiKey } }) });
}

const stored = async () => (await admin.query(
  `SELECT row_to_json(c)::text AS metadata, s.ciphertext, s.key_id
     FROM provider_credentials c JOIN provider_credential_secrets s USING (organization_id, provider)
    WHERE c.organization_id = $1`, [org])).rows;
const audit = async () => (await admin.query(
  `SELECT action, actor_type, actor_id, evidence FROM audit_events
    WHERE organization_id = $1 AND target_type = 'PROVIDER_CREDENTIAL' ORDER BY created_at`, [org])).rows;

const CREDENTIAL = "/providers/openai/credential";

describe("provider secrets (restricted runtime role)", () => {
  it("configures, tests, rotates and deletes without the value ever coming back", async () => {
    const call = await client("admin");
    const bodies: string[] = [];
    const run = async (...args: Parameters<typeof call>) => {
      const response = await call(...args);
      bodies.push(response.body);
      return response;
    };

    expect((await run("PUT", CREDENTIAL, FIRST)).statusCode).toBe(200);
    const [before] = await stored();
    expect(before.metadata).toContain("AAAA");
    expect(before.metadata).not.toContain(before.ciphertext);
    expect(JSON.parse(before.metadata).ciphertext).toBeNull();

    const failed = await run("POST", "/providers/openai/test");
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ ok: false, detail: "PROVIDER_HTTP_ERROR" });

    expect((await run("PUT", CREDENTIAL, SECOND)).statusCode).toBe(200);
    expect((await run("POST", "/providers/openai/test")).statusCode).toBe(200);
    // Testing only lists models: no generation, no tokens spent.
    expect(requests.every((r) => r.method === "GET" && r.url.endsWith("/models"))).toBe(true);
    const [after] = await stored();
    expect(after.ciphertext).not.toBe(before.ciphertext);
    await run("GET", "/providers");

    expect((await run("PUT", CREDENTIAL, "sk-with\nnewline-9999")).statusCode).toBe(400);
    expect((await run("DELETE", CREDENTIAL)).statusCode).toBe(204);
    // Nothing left to delete: nothing to audit.
    expect((await run("DELETE", CREDENTIAL)).statusCode).toBe(204);
    expect((await admin.query("SELECT 1 FROM provider_credential_secrets WHERE organization_id = $1", [org])).rows).toHaveLength(0);

    const events = await audit();
    expect(events.map((e) => [e.action, e.evidence.rotated])).toEqual([
      ["PROVIDER_CREDENTIAL_CONFIGURED", false],
      ["PROVIDER_CREDENTIAL_CONFIGURED", true],
      ["PROVIDER_CREDENTIAL_DELETED", undefined]
    ]);
    expect(events.every((e) => e.actor_type === "USER" && e.actor_id)).toBe(true);
    const everything = JSON.stringify([bodies, events, before, after]);
    for (const secret of [FIRST, SECOND]) expect(everything).not.toContain(secret);
  });

  it("keeps the provider's echo of the key out of gateway errors", async () => {
    await expect(registry.get("openai").execute(FIRST, { model: "m", prompt: "p", timeoutMs: 1000 }))
      .rejects.toMatchObject({ message: "bad key Bearer [REDACTED]" });
  });

  it("admits only the organization's ADMIN and never crosses organizations", async () => {
    expect((await (await client("admin"))("PUT", CREDENTIAL, FIRST)).statusCode).toBe(200);
    for (const name of ["pm", "developer", "client"]) {
      const call = await client(name);
      expect((await call("GET", "/providers")).statusCode).toBe(403);
      expect((await call("PUT", CREDENTIAL, SECOND)).statusCode).toBe(403);
      expect((await call("POST", "/providers/openai/test")).statusCode).toBe(403);
      expect((await call("DELETE", CREDENTIAL)).statusCode).toBe(403);
    }
    const outsider = await client("outsider");
    expect((await outsider("GET", "/providers")).body).not.toContain("AAAA");
    expect((await outsider("POST", "/providers/openai/test")).statusCode).toBe(404);
    expect((await outsider("DELETE", CREDENTIAL)).statusCode).toBe(204);
    expect(await stored()).toHaveLength(1);
  });

  it("changes nothing when the audit record cannot be written", async () => {
    const store = new ProviderCredentialStore(runtime, key);
    const before = await stored();
    await admin.query(`CREATE FUNCTION "${role}_fail"() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$`);
    await admin.query(`CREATE TRIGGER "${role}_fail" BEFORE INSERT ON audit_events FOR EACH ROW
      WHEN (NEW.organization_id = '${org}') EXECUTE FUNCTION "${role}_fail"()`);
    try {
      const actor = (await admin.query("SELECT id FROM users WHERE email = 'admin@secrets.test'")).rows[0].id;
      await expect(store.configure(org, "openai", SECOND, actor)).rejects.toThrow("audit unavailable");
      await expect(store.remove(org, "openai", actor)).rejects.toThrow("audit unavailable");
      await expect(reencryptCredentials(runtime, key, newKey)).rejects.toThrow("audit unavailable");
      expect(await stored()).toEqual(before);
    } finally {
      await admin.query(`DROP TRIGGER "${role}_fail" ON audit_events; DROP FUNCTION "${role}_fail"()`);
    }
  });

  it("re-encrypts after a key change, including credentials saved before key ids", async () => {
    await admin.query("UPDATE provider_credential_secrets SET key_id = NULL WHERE organization_id = $1", [org]);
    await expect(new ProviderCredentialStore(runtime, key).getSecret(org, "openai")).resolves.toBe(FIRST);

    const wrongKey = await (await client("admin", newKey))("POST", "/providers/openai/test");
    expect(wrongKey.statusCode).toBe(503);
    expect(wrongKey.json().error).toBe("SECRET_STORE_UNAVAILABLE");

    await expect(reencryptCredentials(runtime, newKey, newKey)).rejects.toMatchObject({ code: "SECRET_STORE_UNAVAILABLE" });
    expect(await reencryptCredentials(runtime, key, newKey)).toBe(1);
    expect(await reencryptCredentials(runtime, key, newKey)).toBe(0);
    await expect(new ProviderCredentialStore(runtime, newKey).getSecret(org, "openai")).resolves.toBe(FIRST);
    expect((await stored())[0].key_id).toMatch(/^[0-9a-f]{16}$/);
    const last = (await audit()).at(-1)!;
    expect(last).toMatchObject({ action: "PROVIDER_CREDENTIAL_REENCRYPTED", actor_type: "SYSTEM" });
    expect(JSON.stringify(last)).not.toContain(FIRST);
  });
});
