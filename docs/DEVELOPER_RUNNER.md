# PLT-014 — Developer runner

One approved handoff becomes: task branch, isolated workspace, one `EditPlan` from the model, the
repository's checks, one commit and one pull request. It never verifies, approves or merges; the task
moves at most to `VERIFYING`.

## Flow

`POST /projects/:projectId/handoffs/:handoffId/run` (`project:write`, once per handoff) records a
`task_runs` row and a `DEVELOPER_RUN` job (queue `developer`, payload `{handoffId}`, one attempt).
`GET` on the same path returns the status, the trace and the cost (from `cost_events`).

Asking for the run starts the task: from `PLANNED` or `READY` it moves to `RUNNING` in the same
transaction, as the requester. Any other status is refused with `TASK_NOT_RUNNING`.

Before spending and again before publishing the runner re-reads: latest blueprint revision, current
IntentBrief and AcceptanceContract, developer role, `GRANTED` composition with `code_write` and
`command_execute`, risk R0/R1 (task, brief signals, workflow and plan revisions; on JEV's own repositories
the forced R4 is set aside only with `JEV_SELF_DEVELOPMENT=1`, see [GITHUB_APP.md](GITHUB_APP.md#work-on-jevs-own-repositories-plt-038)), task `RUNNING`,
no credential-shaped text in the task title or the step,
requester (with the session that queued it) and handoff author active with `project:write`, and the
job not cancelled. The budget is enforced by the model gateway.

Order: `CREATE_BRANCH` → clone → read `package.json` and the authorized files → `npm ci` → model →
validate and apply the plan → `build` when declared, `npm test`, `lint` when declared → one commit with the
plan's content, expecting the cloned head → pull request. No `test` script, or red checks: nothing is
published.

A repository with `pnpm-lock.yaml` and no `package-lock.json` is installed with a pinned pnpm
(`PNPM_INSTALL_ARGV` in `packages/workspace/src/policy.ts`) instead of `npm ci`; its scripts still run
through `npm`. Only the install has network: a `build` that downloads something (for example
`next/font/google`) fails here, and the repository has to carry that file itself.

A rejected answer or failed check is retried in a new workspace with a bounded, delimited excerpt.
`BUDGET_*`, provider errors and lost authorization stop at once.

The plan may also carry `reuse_decisions` (`proposed_surface`, `rationale`) and `retained_for_compatibility`
(`item`, `reason`). They are stored in the run and the verifier checks them (PLT-048, VERIFIER_RUNNER.md).

## Starting work from the panel

The project view lists the orders with no job yet (`GET /projects/:projectId/pending-orders`, 20 per page) and
creates new ones through `POST .../work-orders`, each expected result being a requirement. The order screen
(`#pedido/<projectId>/<orderId>`, `GET .../orders/:orderId`) shows the intent brief and the acceptance criteria and
uses the existing clarification and contract routes. One confirmation calls `POST .../orders/:orderId/start`
(`apps/api/src/order-start.ts`, `project:write`):

- Refused before anything is created: runner disabled, intent unclear or changed since it was shown, no contract,
  brief signals above R1, whole-repository or malformed paths, credential-shaped text, no budget or budget
  exhausted, repository not connected to GitHub.
- Then, with the existing services: task (all the order's requirements), one-step blueprint, context pack,
  handoff (`developer`, `claude-code`), audit `ORDER_START_CONFIRMED` (who, intent and contract versions, paths)
  and the run.
- Idempotent: a task that already has a run is returned as is; a half-done attempt (context blocked, resources
  locked) keeps its task and plan and continues with their stored values. A per-order advisory lock answers
  `START_IN_PROGRESS` to a second request in flight.

Retry: when every developer run of the task ended `FAILED` or `CANCELLED` and no commit operation is pending,
unknown or successful, the task stays `RUNNING`, the order returns to the pending list and the same confirmation
queues a new run (new context pack and handoff, stored plan, another audit entry). `max_retries` still bounds the
attempts inside one run; the number of confirmed runs is bounded by the budget, not by a counter. With a commit the
existing rework path applies.

Not covered: a commit published whose pull request could not be opened has no retry here nor a rework (discard the
task). Provider key and worker configuration are only checked by the worker.

## Limits (`DEVELOPER_LIMITS`, apps/worker/src/developer-job.ts)

- Attempts: 1 + `tasks.max_retries` (1 when NULL), never more than 3.
- Actions (branch, each npm command, model call, edit application, commit, PR): `tasks.max_actions`,
  never more than 30. An attempt that could not reach the PR is refused before calling the model.
- Time: each attempt has its own workspace deadline (60 minutes); the runner's job limit covers the
  three of them plus 15 minutes. The heartbeat runs apart from the job, so a slow model call does not
  make other workers take it for lost.
- Command output is redacted before it is cut, stored or sent back to the model: the job token and the
  credential shapes of `SECRET_PATTERN` (`packages/execution-plan`). It is not a secret scanner.
- One model call: 200 000 prompt bytes, 16 000 output tokens, one provider attempt (the gateway may
  repeat it once without cache marks if the provider rejects them). Maximum cost per attempt:
  `200 256 × highest input or cache rate + 16 000 × output rate` per million.
- Files shown to the model: 20 files, 40 000 bytes each, 120 000 in total; no symlinks, binaries or
  credential-shaped content. Read from the pristine clone before `npm ci`.

## Activation

Off by default; `docker-compose.staging.yml` does not enable it. **The runner drives the Docker
daemon, which is equivalent to root: use a dedicated host and exactly one runner per host** (it removes
leftover `jev.workspace` containers on start). Do not mount the Docker socket into the staging stack.

Set `JEV_DEVELOPER_RUNNER=1` on the API (accepts runs) and on the runner worker. The runner worker
also needs `DATABASE_URL` (role `jev_runner`, [runner boundary](MODEL_GATEWAY.md#runner-boundary-plt-033)), a unique `WORKER_ID`, Docker CLI and daemon, egress to the
provider, GitHub and the npm registry, and:

| Variable | Content |
| --- | --- |
| `JEV_DEVELOPER_PROVIDER`, `JEV_DEVELOPER_MODEL` | No default |
| `JEV_MODEL_PRICING_JSON` | Must price that model |
| `JEV_RUNNER_API_URL` | Internal address of the API, never the public one |
| `JEV_RUNNER_SECRET` or `JEV_RUNNER_SECRET_FILE` | Same as the API, 32 characters or more |
| `JEV_TENANT_NAMESPACE_SECRET` | Prompt tenant namespace |
| `JEV_PROMPT_CACHE*` | Optional, as in `docs/MODEL_GATEWAY.md` |

An incomplete configuration stops the worker at start, and so does `JEV_SECRET_ENCRYPTION_KEY` (or
`_PREVIOUS`): the provider key comes from the API, one running job at a time
([runner credentials](MODEL_GATEWAY.md#runner-credentials-plt-032), including what this does not protect).
The API needs `JEV_RUNNER_SECRET` and the GitHub App too. The runner never holds the App key
(`JEV_GITHUB_APP_PRIVATE_KEY_FILE` stops it): the API publishes for it. Neither the provider
key nor the clone token enter the task container (the clone token
goes to the clone helper on stdin only).

Also required: migration `0037` and `0046`, the runtime and runner provisioning scripts, a budget policy and provider credential
for the organization, the repository linked to the App installation, the requester's GitHub identity
connected, and branch protection that keeps the default branch out of reach.

## Failure and cancellation

A run ends `SUCCEEDED`, `FAILED` or `CANCELLED` with an error code and is never executed again; a new
handoff is needed. Cancelling the job, the job timeout or a worker stop prevent publication. Runs of a
lost or restarted worker are closed by the runner's recovery cycle.

## Rework (same branch, same pull request)

`POST /projects/:projectId/tasks/:taskId/rework` (`project:write`), the "Volver a trabajar" button of
the review screen. Only a person launches it; nothing retries by itself.

- From `RUNNING` (a rejected verification or a failed correction), `CHANGES_REQUESTED`, `FAILED` or
  `BLOCKED`, with a pull request opened by the controlled path and no open run.
- The API reads the pull request and refuses `BRANCH_MOVED` unless its head is the last commit
  published by the controlled path. The runner checks it again before paying, and the commit is sent
  with that SHA as `expectedHeadSha`: no force push, nothing of anybody else is overwritten.
- It builds a new context pack and a new handoff with the step, harness and authorized resources of the
  last run, under the permissions of the person who asks. Task, run and job change in one transaction
  (`-> RUNNING`). Asking twice returns the same run.
- The runner creates no branch and no pull request. The model also receives, as delimited untrusted
  data, what is recorded against the current head: the review comment, the verifier's reasons, unmet
  criteria and failing output, the failed staging stage and a failed correction
  (`readReworkReasons`; secrets removed, 4000 characters each).
- Same limits and budget as a first run. Then `VERIFYING`; the new head needs its own CI, verification,
  signature and approval.
- Typed errors: `TASK_NOT_REWORKABLE`, `RUN_EXISTS`, `BRANCH_MOVED`, `NO_PULL_REQUEST`,
  `PULL_REQUEST_UNAVAILABLE`, `DEVELOPER_RUNNER_DISABLED` (503) and those of a handoff. Without budget
  the run ends `BUDGET_EXCEEDED` with no model call and can be asked again.

## Known limits

- Tests run code written by the model; they can influence their own result. The PR still needs
  independent verification and CI.
- Only the branch of the task is used. If an earlier run published a commit but no PR, the next one
  builds on it. A run of a task that already has its PR is a rework.
- A staging retry is only possible while the task stopped in `STAGING`: asking for a rework leaves that
  state, so a correction that fails needs another one before it can be verified and sent again.
- A commit whose publication was never confirmed (`UNKNOWN` in the ledger) reads as `BRANCH_MOVED`.
- Dependencies and `package.json` cannot be edited.
