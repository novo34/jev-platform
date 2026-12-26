# Local development

## Requirements

- Node.js 22 or newer
- npm 10 or newer
- PostgreSQL available through `DATABASE_URL`

## Install

```bash
npm install
```

## Prepare local admin access

The seed is destructive to an existing local admin credential. It runs only
with `NODE_ENV=development`, an explicit `JEV_ALLOW_DEV_SEED=1` acknowledgement,
and a locally addressed PostgreSQL `DATABASE_URL` (localhost/loopback), without query parameters or fragments that could override the effective connection target.
Do not forward a production database through a local tunnel when seeding.

```bash
export NODE_ENV=development
export JEV_ALLOW_DEV_SEED=1
export DATABASE_URL="postgresql://<local-user>:<local-password>@127.0.0.1:5432/<local-dev-db>"
```

Local test identity:

- Organization ID: `00000000-0000-4000-8000-000000000001`
- Email: `admin@jev.local`

No test password is committed to the repository. Choose one locally before seeding:

```bash
export JEV_DEV_ADMIN_PASSWORD="$(openssl rand -base64 24)"
echo "$JEV_DEV_ADMIN_PASSWORD"
npm run seed:dev
```

Use the printed value on the login screen.

## Configure the local encryption key

Provider API keys are encrypted with AES-256-GCM. Generate a 32-byte base64 master key outside the repository and export it before starting JEV:

```bash
export JEV_SECRET_ENCRYPTION_KEY="$(openssl rand -base64 32)"
```

Do not commit this value. The repository ignores `.env` files.

## Start all services

```bash
npm run dev
```

Services:

- Web UI: http://localhost:3000
- API health: http://localhost:3001/health
- Worker health: http://localhost:3002/health

Open the Web UI, sign in with the local admin above, then go to **Settings → Providers**. OpenAI and DeepSeek keys can be added, replaced, tested, or deleted there. The browser never receives the stored secret after submission.

## Validate

```bash
npm run check
```

This runs workspace type checks, PostgreSQL-backed tests and production builds for the current JEV Platform baseline.

## PLT-035 end-to-end rehearsal

`apps/worker/src/pilot.test.ts` (part of the worker suite; disposable PostgreSQL, `git`, no Docker) takes one
order to `main`: intent brief and acceptance contract, the panel's confirmed start (task, one-step blueprint,
handoff), branch, commit and pull request,
signed verification, staging, human approval, promotion of the approved commit, and then traceability, audit
and costs through the API. It uses the real API routes, worker runners and queues, Model Gateway and Anthropic
adapter, signer (ephemeral key) and both restricted database roles.

Simulated: the model's HTTP API, GitHub (backed by a local bare git repository; CI is always green), Dokploy,
the staging health URL, and the Docker daemon (the workspace scripts do not run: no `npm ci`, tests or preview).
SQL as the owner is used only for what has no route: organizations, users, memberships and the project registry
(`ProjectRegistryService`). The order is created by a person's request; the approval of its intent brief and
contract is the confirmation recorded by `start` (`ORDER_START_CONFIRMED`).

The rehearsal does not fulfil PLT-035: the real run on the test repository needs the operator's authorization.
