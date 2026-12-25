import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import {
  MODEL_PROVIDERS,
  ModelGatewayError,
  type ModelProvider,
  type ProviderCredentialMetadata
} from "./types.js";

export function parseKey(value: string | undefined): Buffer {
  if (!value) {
    throw new ModelGatewayError(
      "SECRET_STORE_UNAVAILABLE",
      "JEV_SECRET_ENCRYPTION_KEY is required"
    );
  }

  // Node base64 decoding is permissive: reject ignored characters, bad padding
  // and non-canonical representations before treating the input as a key.
  if (!/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(value)) {
    throw new ModelGatewayError(
      "SECRET_STORE_UNAVAILABLE",
      "JEV_SECRET_ENCRYPTION_KEY must be canonical base64 for 32 bytes"
    );
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== 32 || decoded.toString("base64") !== value) {
    throw new ModelGatewayError(
      "SECRET_STORE_UNAVAILABLE",
      "JEV_SECRET_ENCRYPTION_KEY must be 32 bytes encoded as base64"
    );
  }
  return decoded;
}

function assertProvider(provider: string): asserts provider is ModelProvider {
  if (!MODEL_PROVIDERS.includes(provider as ModelProvider)) {
    throw new ModelGatewayError("INVALID_REQUEST", "unsupported provider");
  }
}

interface SealedSecret {
  ciphertext: string;
  iv: string;
  auth_tag: string;
}

/** Identifies which encryption key sealed a row without revealing the key. */
function keyId(key: Buffer): string {
  return createHmac("sha256", key).update("jev-provider-credential-key-id").digest("hex").slice(0, 16);
}

function seal(key: Buffer, secret: string): SealedSecret {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    auth_tag: cipher.getAuthTag().toString("base64")
  };
}

function open(key: Buffer, row: SealedSecret): string {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(row.iv, "base64"));
    decipher.setAuthTag(Buffer.from(row.auth_tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(row.ciphertext, "base64")),
      decipher.final()
    ]).toString("utf8");
  } catch {
    throw new ModelGatewayError(
      "SECRET_STORE_UNAVAILABLE",
      "stored credential cannot be decrypted with the current encryption key"
    );
  }
}

/**
 * Re-seals every credential not yet under `currentKey`, all or nothing.
 * Run it with API and worker stopped, after changing JEV_SECRET_ENCRYPTION_KEY.
 */
export async function reencryptCredentials(
  pool: Pool,
  previousKey: string | undefined,
  currentKey: string | undefined
): Promise<number> {
  const previous = parseKey(previousKey);
  const current = parseKey(currentKey);
  const id = keyId(current);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const { rows } = await client.query<SealedSecret & { organization_id: string; provider: string }>(
      `SELECT organization_id, provider, ciphertext, iv, auth_tag
         FROM provider_credential_secrets
        WHERE key_id IS DISTINCT FROM $1
          FOR UPDATE`,
      [id]
    );
    for (const row of rows) {
      let secret: string;
      try {
        secret = open(previous, row);
      } catch {
        throw new ModelGatewayError(
          "SECRET_STORE_UNAVAILABLE",
          `the previous key cannot decrypt ${row.provider} of organization ${row.organization_id}; nothing changed`
        );
      }
      const sealed = seal(current, secret);
      await client.query(
        `UPDATE provider_credential_secrets
            SET ciphertext = $3, iv = $4, auth_tag = $5, key_id = $6
          WHERE organization_id = $1 AND provider = $2`,
        [row.organization_id, row.provider, sealed.ciphertext, sealed.iv, sealed.auth_tag, id]
      );
      await client.query(
        `INSERT INTO audit_events (
           organization_id, actor_type, actor_id, action, target_type,
           target_id, result, evidence
         ) VALUES ($1, 'SYSTEM', 'reencrypt-credentials', 'PROVIDER_CREDENTIAL_REENCRYPTED',
                   'PROVIDER_CREDENTIAL', $2, 'SUCCESS', $3::jsonb)`,
        [row.organization_id, row.provider, JSON.stringify({ provider: row.provider, keyId: id })]
      );
    }
    await client.query("COMMIT");
    return rows.length;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export class ProviderCredentialStore {
  constructor(
    private readonly pool: Pool,
    private readonly encryptionKey?: string
  ) {}

  async configure(
    organizationId: string,
    providerInput: string,
    secretInput: string,
    actorUserId: string
  ): Promise<ProviderCredentialMetadata> {
    assertProvider(providerInput);
    const secret = secretInput.trim();
    if (secret.length < 8) {
      throw new ModelGatewayError("INVALID_REQUEST", "provider credential is too short");
    }

    // Anything else cannot travel in an HTTP header, and the client error would quote the key.
    if (!/^[\x21-\x7e]+$/.test(secret)) {
      throw new ModelGatewayError("INVALID_REQUEST", "provider credential has invalid characters");
    }

    const key = parseKey(this.encryptionKey);
    const sealed = seal(key, secret);
    const lastFour = secret.slice(-4);
    const client = await this.pool.connect();

    try {
      await client.query("BEGIN");
      // The metadata upsert locks the row, so concurrent rotations cannot interleave.
      const result = await client.query<{ updated_at: Date; rotated: boolean }>(
        `INSERT INTO provider_credentials (organization_id, provider, last_four, configured_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (organization_id, provider)
         DO UPDATE SET
           last_four = EXCLUDED.last_four,
           configured_by = EXCLUDED.configured_by,
           updated_at = NOW()
         RETURNING updated_at, (xmax <> 0) AS rotated`,
        [organizationId, providerInput, lastFour, actorUserId]
      );
      await client.query(
        `INSERT INTO provider_credential_secrets (
           organization_id, provider, ciphertext, iv, auth_tag, key_id
         ) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (organization_id, provider)
         DO UPDATE SET
           ciphertext = EXCLUDED.ciphertext,
           iv = EXCLUDED.iv,
           auth_tag = EXCLUDED.auth_tag,
           key_id = EXCLUDED.key_id`,
        [organizationId, providerInput, sealed.ciphertext, sealed.iv, sealed.auth_tag, keyId(key)]
      );

      await client.query(
        `INSERT INTO audit_events (
           organization_id, actor_type, actor_id, action, target_type,
           target_id, result, evidence
         ) VALUES ($1, 'USER', $2, 'PROVIDER_CREDENTIAL_CONFIGURED',
                   'PROVIDER_CREDENTIAL', $3, 'SUCCESS', $4::jsonb)`,
        [
          organizationId,
          actorUserId,
          providerInput,
          JSON.stringify({ provider: providerInput, lastFour, rotated: result.rows[0].rotated })
        ]
      );
      await client.query("COMMIT");

      return {
        provider: providerInput,
        configured: true,
        lastFour,
        updatedAt: result.rows[0].updated_at.toISOString()
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async list(organizationId: string): Promise<ProviderCredentialMetadata[]> {
    const result = await this.pool.query<{
      provider: ModelProvider;
      last_four: string;
      updated_at: Date;
    }>(
      `SELECT provider, last_four, updated_at
         FROM provider_credentials
        WHERE organization_id = $1
        ORDER BY provider`,
      [organizationId]
    );

    return result.rows.map((row) => ({
      provider: row.provider,
      configured: true,
      lastFour: row.last_four,
      updatedAt: row.updated_at.toISOString()
    }));
  }

  async getSecret(organizationId: string, providerInput: string): Promise<string> {
    assertProvider(providerInput);
    const key = parseKey(this.encryptionKey);
    const result = await this.pool.query<SealedSecret>(
      `SELECT ciphertext, iv, auth_tag
         FROM provider_credential_secrets
        WHERE organization_id = $1 AND provider = $2
        LIMIT 1`,
      [organizationId, providerInput]
    );

    const row = result.rows[0];
    if (!row) {
      throw new ModelGatewayError(
        "PROVIDER_CREDENTIAL_MISSING",
        `credential missing for ${providerInput}`
      );
    }

    return open(key, row);
  }

  async remove(
    organizationId: string,
    providerInput: string,
    actorUserId: string
  ): Promise<void> {
    assertProvider(providerInput);
    const client = await this.pool.connect();

    try {
      await client.query("BEGIN");
      const deleted = await client.query(
        "DELETE FROM provider_credentials WHERE organization_id = $1 AND provider = $2",
        [organizationId, providerInput]
      );
      if (!deleted.rowCount) {
        await client.query("COMMIT");
        return;
      }
      await client.query(
        `INSERT INTO audit_events (
           organization_id, actor_type, actor_id, action, target_type,
           target_id, result, evidence
         ) VALUES ($1, 'USER', $2, 'PROVIDER_CREDENTIAL_DELETED',
                   'PROVIDER_CREDENTIAL', $3, 'SUCCESS', $4::jsonb)`,
        [
          organizationId,
          actorUserId,
          providerInput,
          JSON.stringify({ provider: providerInput })
        ]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
