# PLT-015 — Verifier runner

One pull request head of a `VERIFYING` task becomes: fresh workspace, diff and checks of its own, the
CI of that SHA and, only if nothing deterministic fails, one model opinion per criterion. It writes
nothing to GitHub, approves nothing and merges nothing. The task moves to `VERIFIED` (passed) or back
to `RUNNING` (rejected, with reasons).

## Flow

`POST /projects/:projectId/tasks/:taskId/verification` (`project:write`) reads the pull request the
controlled path opened for the task, records a `task_runs` row with its head SHA and a `VERIFIER_RUN`
job (queue `verifier`, payload `{verificationId}`, one attempt). Refused, without creating a row, while CI is pending
(`CI_PENDING`) or has no result yet (`CI_ABSENT`: no checks, only skipped ones or an incomplete listing). `GET` on
the same path lists the runs with verdict, reasons, criteria, evidence records and cost.

Criteria: the acceptance criteria of the AcceptanceContract in force (`AC1`…) and the blueprint's
`completion_criteria` (`CC1`…). A criterion that cannot be judged before merge or deployment blocks.
Nothing of the developer run is read: no prompts, trace, PR text or commit messages.

The diff is `merge-base..head`, computed by git in a helper container from the objects copied right
after the clone, before any repository code runs.

## Rejections without a model call (it cannot lift them)

CI failed, pending, absent or incomplete; `npm ci`, `build`, `test` or `lint` red, or no `test` script;
a failed preview check; empty, unreadable or over-limit diff; a binary that is not an accepted image (below); a credential-shaped text in the diff (never sent); paths
outside the `authorized_resources` of the handoffs that ran or served to apply an accepted image; `.git`, workflows, actions, package
manifests and lockfiles; symlinks and submodules; deleted, disabled or removed tests; required
evidence that is absent.

Then the model answers `SATISFIED`, `NOT_SATISFIED` or `UNVERIFIABLE` per criterion. It passes only if
all are `SATISFIED` and every citation exists: diff lines that include a change, or a passed check
(a build or a health answer never proves a criterion). Omitted criteria, invented citations and any other format reject.

## Binary files (PLT-028)

Git prints no binary content: each binary of the diff (by content, or a PNG, JPEG or WebP by name) is listed with the
SHA-256 and size of its head blob. It passes only if added or modified as a regular file and the GitHub ledger of this
task records a controlled apply of an accepted asset with that path, hash and size. Anything else is
`BINARY_NOT_APPROVED:<path>`, including deletions and the old side of a rename. The model sees only path, size and hash,
plus one `ASSET` evidence record per approved file that a criterion may cite; no required evidence is satisfied by it.
The other files of the diff are checked as always.

## Repository hygiene (PLT-048)

Deterministic analysis of merge base against head (`apps/worker/src/hygiene.ts`), from git objects in a helper with no
network: no repository code, no model, nothing is ever deleted. It follows the Foundation contracts hygiene-report,
reuse-decision, cleanup-evidence and repository-health, and is stored in the run (`trace.hygiene`), which is immutable.

Blocking keys (they are rejection reasons): `HYGIENE_TEMPORARY`, `_DUPLICATE` (exact copy, or similarity >= 0.85 without
a `reuse_decisions` rationale), `_DUPLICATE_BLOCK` (10 added lines that already exist), `_UNUSED_SURFACE`, `_ABANDONED`
(lost its last reference and was not removed or declared in `retained_for_compatibility`), `_DEBT_REGRESSION` and
`_NOT_EVALUATED` (limits: see `HYGIENE_LIMITS`, 48 MiB of tree output). Candidates reachable by convention,
configuration, decorators or dynamic loading are only listed as `POSSIBLY_DYNAMIC`, pending review.

Cleanup debt is the number of unreferenced files and exported symbols, exact duplicates, temporary files, unused
`dependencies` and TODO/FIXME comments, computed the same way on both revisions. The developer's declarations never
lower it. A person with `project:admin` can accept one blocking key of one task with a reason and an expiry
(`POST /tasks/:taskId/hygiene-justifications`, audit action `hygiene.justified`); it applies to verifications queued
afterwards.

A head rejected by hygiene **alone** (`trace.hygieneOnly`) can be verified again once every recorded blocker has a
justification in force: the new run names the previous one (`task_runs.retry_of`) and the task goes from RUNNING back to
VERIFYING (cause `hygiene_reverification`). Migration 0048 enforces it in the database: unique index plus trigger, so
concurrent requests create one run and the rejected row stays as it was. Any other verdict keeps `RUN_EXISTS`; a mixed
rejection needs a new commit, where the justifications still apply.

## Evidence producers

| Type | Producer |
| --- | --- |
| CI | GitHub check runs, statuses and workflow runs of the head SHA |
| BUILD, TEST, LINT | the verifier's own workspace |
| DIFF | trusted git in the workspace |
| STAGING_DEPLOYMENT | `deployments` row of `STAGING_DEPLOY` for the task and SHA |
| DATABASE, API, E2E | the preview of the head, if the operator configured it for the repository |
| BROWSER | the preview, if the operator also set a browser image |

A required evidence name that is not recognised counts as `OTHER`, which has no producer. Without its
configuration a type has no producer either, and requiring it rejects.

## Preview

Set by the operator on the runner, never read from the repository, the task or the model:

- `JEV_VERIFIER_PREVIEW_JSON`: by repository full name. Unknown keys or bad values stop the runner.

```json
{"owner/repo": {
  "startCommand": "npm start", "migrationCommand": "node src/migrate.js", "seedCommand": "node src/seed.js",
  "appPort": 3000, "healthPath": "/health",
  "e2eRoutes": [{"path": "/", "status": 200, "bodyIncludes": "JEV staging demo"}],
  "expectedTables": ["greetings"]
}}
```

  `startCommand` is required; `appPort` (1024 or higher) defaults to 3000, `healthPath` to `/health` and `status`
  to 200. The application gets `DATABASE_URL`, `JEV_STAGING_REVISION` (the head), `PORT` and, with a seed,
  `STAGING_SEED_SYNTHETIC_ONLY=1`. No other secret or variable.
- `JEV_VERIFIER_BROWSER_IMAGE` (optional): an official Playwright image pinned by digest (`name@sha256:...`); it
  needs `node` 22 or later and Chromium under `/ms-playwright`. Tested with `mcr.microsoft.com/playwright:v1.62.1-noble`
  (about 950 MB to download, 3.5 GB on disk).

It runs only if CI passed and install, build, tests, lint and diff rules did not reject. The task container is
restarted (leftover processes die), joined to an `--internal` network without a host address
(`gateway_mode_ipv4=isolated`, **Docker 28 or later**, checked at start) and keeps its limits and restrictions.
A throwaway PostgreSQL (digest-pinned, data in memory, random one-use passwords, the application is not a
superuser) joins the same network; no port is published. Probes run in their own containers (the Node image, and
the browser image) and report only statuses and booleans. Everything is removed afterwards, also by the startup
sweep.

| Check | PASS means |
| --- | --- |
| DATABASE | migrate and seed exit 0, the database answers and has `expectedTables` (none configured: no evidence) |
| API | `healthPath` answers 200 and a declared revision (`revision` in JSON or `x-jev-staging-revision`) is the head |
| E2E | every configured route answers its status with its text in the body |
| BROWSER | every route with a status below 300 loads in headless Chromium with that status, its text visible and no uncaught errors |

A failed check rejects (`PREVIEW_FAILED:<type>`), required or not. A migration or seed failure stops there. A
failure of Docker (image pull, network, database start, a probe that cannot run) is not a rejection: the run ends
`CANCELLED` and the head can be queued again.

The model may cite E2E, BROWSER and DATABASE, and sees what each one checked. It may not cite API: a health
answer is generic. A citation proves only what the operator chose to check.

## Outcomes

A run is `SUCCEEDED` (verdict `PASSED` or `REJECTED`) or ends without verdict, leaving the task in
`VERIFYING`: `CANCELLED` if the model was not called (same head can be queued again), `FAILED` if it
was (stale head, changed criteria, provider error). A person can ask again for the same head after either,
and each attempt that calls the model is paid. There is one verdict and one open run per task and head SHA.
Finished rows are immutable.

## Signature

With `JEV_VERIFICATION_SIGNER_URL` and its secret on the runner worker, a passing run is signed by the separate
[signer](GITHUB_APP.md#the-jev-signer-plt-013) before the task becomes `VERIFIED`; one without the other stops the
start. Rejections are not signed.

| Signer | Run ends | Head |
| --- | --- | --- |
| not ready before the model call | `CANCELLED` (`SIGNER_UNAVAILABLE`, or `SIGNATURE_REFUSED` for a wrong secret), nothing spent | can be queued again |
| unreachable or `5xx` when signing | only the signature is retried (after 2, 10 and 30 s), then `FAILED` (`SIGNER_UNAVAILABLE`) | can be queued again, and paid again |
| refuses (`409`) | `FAILED` (`SIGNATURE_REFUSED`, `signerRefusal` in the trace) | can be queued again, and paid again |

A `FAILED` run keeps its cost and trace and leaves the task in `VERIFYING`. There is no later signature-only
retry: finished runs are immutable, so it takes another verification.

## Activation and cost

Off by default; `docker-compose.staging.yml` does not enable it. Set `JEV_VERIFIER_RUNNER=1` on the
API and on the runner worker, with `JEV_VERIFIER_PROVIDER` and `JEV_VERIFIER_MODEL` (no default; a
model other than the developer's is recommended) and the other variables and requirements of
[the developer runner](DEVELOPER_RUNNER.md), including the
[runner credentials](MODEL_GATEWAY.md#runner-credentials-plt-032) (no encryption key on the runner). One process cannot be both runners, and each host runs
one runner (start removes leftover workspaces). Needs migrations `0039` and `0046` and the `jev_runner` role
([runner boundary](MODEL_GATEWAY.md#runner-boundary-plt-033)); the GitHub App key is never set on the runner.

One model call per verification: at most 200 000 prompt bytes and 8 000 output tokens, one provider
attempt (the gateway may repeat it once without cache marks). Maximum cost:
`200 256 × highest input or cache rate + 8 000 × output rate` per million.

## Known limits

- Only R0 and R1, like the developer runner.
- Without a signer `VERIFIED` carries no `technicalVerification` and `GITHUB_INTEGRATE_STAGING` and
  `GITHUB_MERGE_PR` refuse the task. A task already `VERIFIED` that way needs a new verification cycle.
- The signer relies on what this worker recorded ([what it cannot detect](GITHUB_APP.md#the-jev-signer-plt-013)).
- CI passes when everything reported is green and at least one check succeeded; a required check that
  never reports is not noticed (branch protection covers it).
- The test-removal rule counts lines that look like tests or assertions, so some refactors are rejected.
- Tests run code written by another model; they can influence their own result. So can the previewed application:
  it can answer exactly the texts the routes look for.
- The preview supports one Node application (the workspace image) and PostgreSQL 16; no other services, secrets or
  extensions that need a superuser. It does not prove anything about the deployed staging.
- The whole history of the branch is cloned to find the merge base.
- After a rejection a person can send the task back with "Volver a trabajar"
  ([rework](DEVELOPER_RUNNER.md#rework-same-branch-same-pull-request)).
- Hygiene references are textual (names, not a parsed module graph): a homonym hides dead code, and code reached only
  through a path built at run time outside the loading directory can be reported as unused.
