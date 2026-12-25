# PLT-015 — Verifier runner

One pull request head of a `VERIFYING` task becomes: fresh workspace, diff and checks of its own, the
CI of that SHA and, only if nothing deterministic fails, one model opinion per criterion. It writes
nothing to GitHub, approves nothing and merges nothing. The task moves to `VERIFIED` (passed) or back
to `RUNNING` (rejected, with reasons).

## Flow

`POST /projects/:projectId/tasks/:taskId/verification` (`project:write`) reads the pull request the
controlled path opened for the task, records a `task_runs` row with its head SHA and a `VERIFIER_RUN`
job (queue `verifier`, payload `{verificationId}`, one attempt). Refused while CI is pending. `GET` on
the same path lists the runs with verdict, reasons, criteria, evidence records and cost.

Criteria: the acceptance criteria of the AcceptanceContract in force (`AC1`…) and the blueprint's
`completion_criteria` (`CC1`…). A criterion that cannot be judged before merge or deployment blocks.
Nothing of the developer run is read: no prompts, trace, PR text or commit messages.

The diff is `merge-base..head`, computed by git in a helper container from the objects copied right
after the clone, before any repository code runs.

## Rejections without a model call (it cannot lift them)

CI failed, pending, absent or incomplete; `npm ci`, `build`, `test` or `lint` red, or no `test` script;
empty, binary, unreadable or over-limit diff; a credential-shaped text in the diff (never sent); paths
outside the `authorized_resources` of the handoffs that ran; `.git`, workflows, actions, package
manifests and lockfiles; symlinks and submodules; deleted, disabled or removed tests; required
evidence that is absent.

Then the model answers `SATISFIED`, `NOT_SATISFIED` or `UNVERIFIABLE` per criterion. It passes only if
all are `SATISFIED` and every citation exists: diff lines that include a change, or a passed check
(a build never proves a criterion). Omitted criteria, invented citations and any other format reject.

## Evidence producers

| Type | Producer |
| --- | --- |
| CI | GitHub check runs, statuses and workflow runs of the head SHA |
| BUILD, TEST, LINT | the verifier's own workspace |
| DIFF | trusted git in the workspace |
| STAGING_DEPLOYMENT | `deployments` row of `STAGING_DEPLOY` for the task and SHA |
| API, BROWSER, E2E, DATABASE | **none**: requiring it rejects |

A required evidence name that is not recognised counts as `OTHER`, which has no producer either.

## Outcomes

A run is `SUCCEEDED` (verdict `PASSED` or `REJECTED`) or ends without verdict, leaving the task in
`VERIFYING`: `CANCELLED` if the model was not called (same head can be queued again), `FAILED` if it
was (stale head, changed criteria, provider error). There is one verification per task and head SHA.
Finished rows are immutable.

## Activation and cost

Off by default; `docker-compose.staging.yml` does not enable it. Set `JEV_VERIFIER_RUNNER=1` on the
API and on the runner worker, with `JEV_VERIFIER_PROVIDER` and `JEV_VERIFIER_MODEL` (no default; a
model other than the developer's is recommended) and the other variables and requirements of
[the developer runner](DEVELOPER_RUNNER.md). One process cannot be both runners, and each host runs
one runner (start removes leftover workspaces). Needs migration `0039`; no new privileges.

One model call per verification: at most 200 000 prompt bytes and 8 000 output tokens, one provider
attempt (the gateway may repeat it once without cache marks). Maximum cost:
`200 256 × highest input or cache rate + 8 000 × output rate` per million.

## Known limits

- Only R0 and R1, like the developer runner.
- `VERIFIED` here carries no signed `technicalVerification`: `GITHUB_INTEGRATE_STAGING` and
  `GITHUB_MERGE_PR` still refuse the task until a signing producer exists.
- CI passes when everything reported is green and at least one check succeeded; a required check that
  never reports is not noticed (branch protection covers it).
- The test-removal rule counts lines that look like tests or assertions, so some refactors are rejected.
- Tests run code written by another model; they can influence their own result.
- The whole history of the branch is cloned to find the merge base.
- After a rejection the developer runner cannot rework the same pull request (PLT-014 limit).
