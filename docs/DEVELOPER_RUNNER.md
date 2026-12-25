# PLT-014 — Developer runner

One approved handoff becomes: task branch, isolated workspace, one `EditPlan` from the model, the
repository's checks, one commit and one pull request. It never verifies, approves or merges; the task
moves at most to `VERIFYING`.

## Flow

`POST /projects/:projectId/handoffs/:handoffId/run` (`project:write`, once per handoff) records a
`task_runs` row and a `DEVELOPER_RUN` job (queue `developer`, payload `{handoffId}`, one attempt).
`GET` on the same path returns the status, the trace and the cost (from `cost_events`).

Before spending and again before publishing the runner re-reads: latest blueprint revision, current
IntentBrief and AcceptanceContract, developer role, `GRANTED` composition with `code_write` and
`command_execute`, risk R0/R1 (task, brief signals, workflow and plan revisions), task `RUNNING`,
no credential-shaped text in the task title or the step,
requester (with the session that queued it) and handoff author active with `project:write`, and the
job not cancelled. The budget is enforced by the model gateway.

Order: `CREATE_BRANCH` → clone → read `package.json` and the authorized files → `npm ci` → model →
validate and apply the plan → `build` when declared, `npm test`, `lint` when declared → one commit with the
plan's content, expecting the cloned head → pull request. No `test` script, or red checks: nothing is
published.

A rejected answer or failed check is retried in a new workspace with a bounded, delimited excerpt.
`BUDGET_*`, provider errors and lost authorization stop at once.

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
also needs `DATABASE_URL` (`jev_runtime`), a unique `WORKER_ID`, Docker CLI and daemon, egress to the
provider, GitHub and the npm registry, and:

| Variable | Content |
| --- | --- |
| `JEV_DEVELOPER_PROVIDER`, `JEV_DEVELOPER_MODEL` | No default |
| `JEV_MODEL_PRICING_JSON` | Must price that model |
| `JEV_RUNNER_API_URL` | Internal address of the API, never the public one |
| `JEV_RUNNER_SECRET` or `JEV_RUNNER_SECRET_FILE` | Same as the API, 32 characters or more |
| `JEV_TENANT_NAMESPACE_SECRET` | Prompt tenant namespace |
| `JEV_GITHUB_APP_ID`, `JEV_GITHUB_APP_PRIVATE_KEY_FILE` | Same App as the API |
| `JEV_PROMPT_CACHE*` | Optional, as in `docs/MODEL_GATEWAY.md` |

An incomplete configuration stops the worker at start, and so does `JEV_SECRET_ENCRYPTION_KEY` (or
`_PREVIOUS`): the provider key comes from the API, one running job at a time
([runner credentials](MODEL_GATEWAY.md#runner-credentials-plt-032), including what this does not protect).
The API needs `JEV_RUNNER_SECRET` too. The runner still holds the GitHub App key; neither it, the provider
key nor the installation tokens enter the task container (the clone token
goes to the clone helper on stdin only).

Also required: migration `0037` and both provisioning scripts, a budget policy and provider credential
for the organization, the repository linked to the App installation, the requester's GitHub identity
connected, and branch protection that keeps the default branch out of reach.

## Failure and cancellation

A run ends `SUCCEEDED`, `FAILED` or `CANCELLED` with an error code and is never executed again; a new
handoff is needed. Cancelling the job, the job timeout or a worker stop prevent publication. Runs of a
lost or restarted worker are closed by the runner's recovery cycle.

## Known limits

- Tests run code written by the model; they can influence their own result. The PR still needs
  independent verification and CI.
- Only the branch of the task is used. If an earlier run published a commit but no PR, the next one
  builds on it. A second run after a PR exists fails at PR creation (rework is not covered).
- Dependencies and `package.json` cannot be edited.
