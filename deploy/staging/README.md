# Dokploy JEV staging

- Dokploy project: JEV Platform / staging / JEV Staging (Compose from GitHub `novo34/jev-platform`, branch `main`).
- Set Compose Path to `./docker-compose.staging.yml` only after this deployment PR is merged and reviewed.
- Deploy is **not safe** using the root `./docker-compose.yml` (development-only).
- Configure secrets in Dokploy's Compose-specific protected environment, **not** shared project-wide:
  - `JEV_STAGING_DB_BOOTSTRAP_PASSWORD`: distinct private bootstrap superuser secret, stored exclusively in postgres (not API, worker or migrator).
  - `JEV_STAGING_DB_OWNER_PASSWORD`: high-entropy, unique private PostgreSQL owner password.
  - `JEV_STAGING_RUNTIME_DB_PASSWORD`: distinct high-entropy runtime role password; script percent-encodes URL special characters.
  - `JEV_STAGING_ENCRYPTION_KEY`: exactly 32 random bytes encoded as base64. Preserve this permanently with encrypted database backups.
  - `JEV_STAGING_ADMIN_PASSWORD`: unique >=16-character administrator initial password. First setup inserts admin if absent, does not overwrite an existing admin.
- Do not submit keys over plaintext HTTP. Access Dokploy admin over trusted TLS (or a protected private tunnel), and enable HTTPS for `jev.iare.io` before submitting provider keys.
- Route domain `jev.iare.io` to Compose service `web`, internal container port **8080**; do not publish host ports. Dokploy's existing Traefik must use `dokploy-network`.
- TLS terminates at Cloudflare (tunnel). The web nginx answers 308 to `https://` when Cloudflare's `Cf-Visitor` header says `http`, and sends `Strict-Transport-Security` (`max-age=86400`) when it says `https`; `X-Forwarded-Proto` is not used because Traefik rewrites it to `http`. Requests without `Cf-Visitor` (healthcheck, CI, internal) are not redirected. Before entering keys or passwords, deploy this change and verify that `http://jev.iare.io` answers 308 (on 2026-12-24 it still answered 200).
- Generic service names collide between applications on the shared `dokploy-network`, so the web proxy reaches the API through the alias `jev-staging-api`, never `api`.
- Postgres is private on isolated network, persistent volume `jev_staging_pgdata`. Migrator runs controlled schema migrations, provisions restricted role and initial admin before API/worker; website waits for API and Worker readiness.
- Admin login: organization `00000000-0000-4000-8000-000000000001`, email `admin@jev.local`, initial password supplied above.
- Do not change database role passwords on a running persistent volume without an explicit rotation procedure; Postgres bootstrap env variables do not reset existing database passwords.
- Never regenerate `JEV_STAGING_ENCRYPTION_KEY` when preserving database data.
- Before production promotion: independent review, image/build CI, restricted role and schema topology gate, real backup/restore evidence, TLS checks, runtime browser acceptance, separate production gates.

## Backup, restore and rollback

[docs/BACKUP_RECOVERY.md](../../docs/BACKUP_RECOVERY.md): `db-backup.sh` for the JEV database and the rollback of a
project's staging.

## Password recovery in staging

Set all three variables on the staging API to enable email delivery:

- `JEV_STAGING_RESET_ORIGIN`: the public HTTPS origin, `https://jev.iare.io` for JEV Staging.
- `JEV_STAGING_RESET_FROM`: a sender on a verified Resend domain.
- `JEV_STAGING_RESET_RESEND_API_KEY`: a sending key scoped to that domain, stored in the staging secret configuration.

Keep link tracking disabled for the sending domain. The reset token is carried in the URL fragment and submitted in a POST body. All three values must be configured together. With no settings, existing sign-in remains available and recovery requests report temporary unavailability.

After the authorized deployment, request a recovery link for a staging account and check actual email delivery. Confirm the link can change the password once, rejects reuse, and revokes a previously active session. Cover expired links using a dedicated acceptance account and report the result without copying the link or credentials into logs or issue trackers.

## Automatic IntentBrief generation (optional)

The API receives these variables; all are empty by default, which keeps generation off (`POST /projects/:id/work-orders` answers 503 and nothing is spent). **Setting them allows real, paid calls to the provider.**

- `JEV_STAGING_INTENT_MODEL`: `provider:model`, or several separated by commas (tried as gateway targets in that order). Providers: `openai`, `deepseek`, `qwen`, `glm`, `anthropic`.
- `JEV_STAGING_MODEL_PRICING_JSON`: one-line JSON object keyed by `provider:model` (or `provider:*`), with verified CHF rates per million tokens: `{"<provider>:<model>":{"inputPerMillionChf":<n>,"outputPerMillionChf":<n>,"cacheReadPerMillionChf":<n>}}`. Input and output are required for every target; `cacheReadPerMillionChf` is also required for `openai` and `deepseek`.

**Generation also needs a project budget (PLT-017).** The `migrator` service runs `provision.mjs` on every deployment, so migration `0034` and its permissions need no manual step; only the budget does: an organization ADMIN sets one per project, or every generation answers 409 `BUDGET_POLICY_REQUIRED`: `PUT /projects/<projectId>/budget` with `{"monthlyLimitChf":<n>,"dailyLimitChf":<n|null>,"taskLimitChf":<n|null>}`. Generation is billed to the project's intake task, so a task limit applies to all of its generations together. See [MODEL_GATEWAY.md](../../docs/MODEL_GATEWAY.md#project-budgets-plt-017).
- `JEV_STAGING_TENANT_NAMESPACE_SECRET`: **secret**, used as the HMAC-SHA256 key of the tenant namespace. The code only requires it to be non-empty; use a long random value and store it only in Dokploy.

The organization also needs the provider API key configured in JEV. `JEV_PROMPT_CACHE*` is not passed to the API, so JEV's prompt cache marks stay off.

## Telegram and WhatsApp channels (optional)

Off while the `JEV_STAGING_TELEGRAM_*` / `JEV_STAGING_WHATSAPP_*` variables are empty. They also need
`JEV_STAGING_PANEL_ORIGIN`, migration `0054` and the runtime grants. Steps: [docs/CHANNELS.md](../../docs/CHANNELS.md).

## Verified circuit (optional)

`circuit.compose.yml` turns on the signer, the staging deployments and the private ports that runners on
**another machine** need. It goes after `docker-compose.staging.yml` and `github-app.compose.yml`. Without it nothing changes.

Set on the Compose environment in Dokploy (each secret random, 32 characters or more, different from the others):

| Variable | Content |
| --- | --- |
| `JEV_STAGING_RUNNER_BIND` | Private address of this host (Tailscale). **Never `0.0.0.0`**: it opens the API with `/internal` (3001), the signer (3003) and PostgreSQL (5432) |
| `JEV_STAGING_RUNNER_SECRET` | **Secret** shared by API and runners |
| `JEV_STAGING_SIGNER_SECRET` | **Secret** shared by signer and verifier runner |
| `JEV_STAGING_SIGNING_KEY_FILE`, `_SIGNING_KEY_ID`, `_SIGNING_ISSUER` | Private key file on the host, readable by uid 1000, and the names used to create it (`scripts/generate-verification-keys.mjs`) |
| `JEV_STAGING_GITHUB_VERIFICATION_KEYS` | The public JSON that script prints |
| `JEV_STAGING_DOKPLOY_URL`, `_DOKPLOY_API_KEY`, `_DOKPLOY_ENVIRONMENT_ID`, `_BASE_DOMAIN`, `_REPOSITORIES_JSON` | [docs/STAGING_SEND.md](../../docs/STAGING_SEND.md#activación). From this stack Dokploy is `http://dokploy:3000`, which also needs `JEV_STAGING_DOKPLOY_CONTAINER_HOST=dokploy` |
| `JEV_STAGING_REPOSITORY_SECRETS_FILE` | Optional: env file on the host with one `JEV_STAGING_SECRET_<REF>=value` per name in `secretRefs`. **Secret**, readable only by the user that deploys. Without it a repository with `secretRefs` stops the worker at start |

Restrict the three ports with the tailnet ACL to the runner machine. Traffic is plain HTTP and PostgreSQL inside the
Tailscale tunnel, so the address must belong to it.

**Runners never run in this stack.** They drive Docker, which is equivalent to root, and need about 4 GB of free memory
with the browser preview. A rootless Docker-in-Docker is not a substitute: without systemd it applies no memory, CPU
or process limit to each task (checked on 2026-12-25 with `docker:29-dind-rootless`). Use one machine per runner, or a developer and a
verifier runner that never overlap: each one removes leftover `jev.workspace` containers when it starts. Configuration:
[DEVELOPER_RUNNER.md](../../docs/DEVELOPER_RUNNER.md) and [VERIFIER_RUNNER.md](../../docs/VERIFIER_RUNNER.md), with
`DATABASE_URL`, `JEV_RUNNER_API_URL` and `JEV_VERIFICATION_SIGNER_URL` pointing at `JEV_STAGING_RUNNER_BIND`.

The runners connect as `jev_runner`, never `jev_runtime`. On a fresh volume set `JEV_STAGING_RUNNER_DB_PASSWORD`
(**secret**) and `init-db.sh` creates the role. On an existing volume an administrator creates it once, inside the
postgres container, then deploys again so the migrator grants its privileges:

```sh
psql -U "$POSTGRES_USER" -d jev_staging -c "CREATE ROLE jev_runner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS"
psql -U "$POSTGRES_USER" -d jev_staging -c "\password jev_runner"
```

Without the role nothing changes and the stack starts as before.

To turn it off, remove the overlay from the Compose command and deploy again.
