# API / Control Plane

PLT-005 establishes the Control Layer as the canonical application-facing boundary for authenticated project commands.

## Boundary

Application routes do not perform project mutations directly. The API authenticates the human actor and maps the request to a typed `ControlCommand`. `ControlService` then:

1. validates the command;
2. resolves the required project permission;
3. enforces server-side authorization;
4. executes the read or mutation;
5. persists an audit event;
6. returns a stable typed result or error.

For mutations, the business write and SUCCESS audit event share the same PostgreSQL transaction. If audit persistence fails, the mutation is rolled back.

Authentication bootstrap endpoints (`/auth/login`, `/auth/me`, `/auth/logout`) remain the security boundary established by PLT-004; authenticated project commands enter through the Control Layer.

## API

`POST /control/commands`

Example:

```json
{
  "commandId": "optional-client-command-id",
  "action": "CREATE_ORDER",
  "projectId": "00000000-0000-0000-0000-000000000000",
  "payload": {
    "objective": "Implement the requested change",
    "priority": "P0"
  }
}
```

Currently implemented actions:

- `GET_PROJECT_STATUS`
- `CREATE_ORDER`
- `PAUSE_PROJECT`
- `RESUME_PROJECT`

The API must not duplicate the business logic or authorization policy from `@jev/control`.

## Error contract

Errors use one stable envelope:

```json
{
  "ok": false,
  "commandId": "command-id",
  "error": {
    "code": "FORBIDDEN",
    "message": "project action is not permitted"
  }
}
```

Canonical error codes are `INVALID_COMMAND`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT` and `INTERNAL_ERROR`.

## Command Center (PLT-024)

`POST /commands/interpret` turns a sentence into an explicit action or a question; `POST /commands/execute`
runs the stored proposal. CLIENT is refused; 30 requests per user and minute.

- Run from here: list, status and report (no confirmation); pause, resume, new order and monthly budget
  (always confirmed), through `ControlService`, the budget writer of `PUT /projects/:projectId/budget` and, for a
  new order, the work-order service of `POST /projects/:projectId/work-orders` (brief, ambiguity check and
  contract: it needs the model and spends from the project budget).
- Only linked to their screen: approve/reject/request changes, merge, send to staging, rollback, rework,
  verification (`#revision/<task>`) and credentials or GitHub (`#ajustes`). Anything else is rejected.
- A proposal lives 5 minutes, is used once, belongs to its user, session and organization, and needs its
  fingerprint. Permission and the shown state (project status, budget policy) are checked again.
- Status, list, report, pause, resume, budget, order and review verbs are read with fixed Spanish rules.
  The rest uses `JEV_INTENT_MODEL` through the Model Gateway (same configuration as work orders), billed to
  the intake task of the project named or selected, which needs a repository, a budget and `project:write`.
  The model gets only the user's sentence; it names, the server resolves and decides.
- Audit: `COMMAND_PROPOSED`, `COMMAND_CONFIRMED`, `COMMAND_REJECTED`, `COMMAND_EXECUTED`, with the proposal id
  as command id and the correlation of each request. Text with a credential shape is refused unstored.
- Deploy: apply migration `0049` and `provision-runtime-role.sql` before the code.

## Multimodal Intake (PLT-025)

`POST /projects/:projectId/intake` turns text, images, screenshots, files and links into a work order. It needs
`project:write`; 10 requests per user and minute. `submitIntake` (`apps/api/src/intake.ts`) is the one entry point,
for the panel today and the channel adapters later; it authorizes and validates by itself.

- Types, attachment kinds, roles and visual rules are those of Foundation (`intake/`, `orders/visual_policy.py`).
  `work_type` holds the type, `orders.attachments` the id, kind and role of each attachment, and
  `orders.constraints` the target area and repository. A visual order is answered with `manualStagingReview: true`,
  enforced since PLT-028/029 (below).
- The order goes through the usual intent flow (paid call, project budget). The model gets the text, target and role
  names: never file names, links or bytes. Unlike Foundation, a message without text is refused.
- Limits: 5 MB per file, 6 attachments and 12 MB per message, 200 MB per project, 1 GB per organization. Only this
  route accepts a large body (Fastify `bodyLimit` and its own nginx location).
- Types by byte signature: PNG, JPEG, GIF, WebP, PDF and UTF-8 text without markup. Links: https only, no
  credentials or private literal hosts. They are stored, never fetched or resolved, so a public name that points to a
  private address is not detected: whoever fetches one later must check what it resolves to and every redirect.
- Reads: `GET /projects/:projectId/orders/:orderId/attachments` and
  `GET /projects/:projectId/attachments/:attachmentId/content` (always a download). CLIENT and whoever cannot read
  the project get 404.
- Deploy: apply migration `0050` and the runtime provisioning before the code.

## Telegram and WhatsApp channels (PLT-026, PLT-027)

`POST /webhooks/telegram` and `GET|POST /webhooks/whatsapp` exist only when the channel is configured; they are
authenticated by the provider's mechanism, not by a session. A linked person acts with the permissions held at that
moment: read status, or create an order through `submitIntake` after a single-use confirmation stored in
`command_proposals` (`session_id` = link id). Panel routes: `GET /channels`, `POST /channels/link-codes`,
`DELETE /channels/links/:linkId`, each about the caller's own account. Deploy: migration `0054` and the runtime
provisioning before the code. Usage, limits and activation: [CHANNELS.md](CHANNELS.md).

## Artifact review and living documentation (PLT-043)

Routes under `/projects/:projectId` (`apps/api/src/artifacts.ts`, migration `0051`). Names and decisions are those of
Foundation's `artifact-review` and `documentation-impact` schemas.

| Route | Permission |
|-------|-----------|
| `GET /artifacts`, `GET /artifacts/:artifactId?revision=N` | `project:read` (plans: `project:write`, as blueprint routes) |
| `POST /documents`, `POST /artifacts/:artifactId/revisions` (`baseRevision`) | `project:write` |
| `POST /artifacts/:artifactId/comments`, `.../comments/:commentId/resolution` | `project:write` |
| `POST /artifacts/:artifactId/decisions` | `project:admin` |
| `POST /documentation-impacts` | `project:write` |
| `POST /documentation-impacts/:impactId/resolution` (`RESOLVED` or `ACCEPTED`, with reason) | `project:admin` |

- `artifact_id` is `document:<id>` (PRD, SPEC, ROADMAP, ADR; content stored here), `plan:<blueprint_id>` (revisions of
  `execution_blueprints`) or `evidence:<task_id>` (each succeeded, finished verification run of the task, in order).
  Plans and evidence are read from their own tables, never copied.
- Comments and decisions name the revision and the SHA-256 of its content. The selector is a literal fragment of that
  content. `REQUEST_CHANGES` demands the next revision (`resulting_revision`); one decision per revision; a newer
  revision leaves it stale. Comment status `OPEN`, `RESOLVED` or `SUPERSEDED` is derived.
- Everything is append-only and audited in the same transaction. Writes take the project lock. A decision only exists
  as an explicit request of a signed-in person with `project:admin` (who may be its author): no agent has a session and
  nothing decides alone.
- An impact belongs to a task (`change_id`). Severity `CRITICAL` needs a required update or a drift finding, and while
  unresolved it blocks approval and merge of that task (`DOCUMENTATION_IMPACT_UNRESOLVED`, and in the database
  `JV002`). A task without impacts is `NOT_EVALUATED` and is not blocked. A merge already sent is still recorded.
- Not visible project: 404. Visible without the permission, or CLIENT: 403.
- Limits: content of 200000 characters; the newest 200 artifacts, impacts and tasks are listed; impacts are recorded by
  a person, not derived from the requirement graph; signed verification reports are not an evidence revision.
- Deploy: apply migration `0051` and both provisioning scripts before the code.

## Visual work (PLT-028, PLT-029)

Rules of Foundation `orders/visual_policy.py`. Code: `apps/api/src/visual.ts`.

**Manual staging review, enforced.** A task whose order is `IMAGE_REPLACEMENT`, `IMAGE_GENERATION`, `IMAGE_EDIT` or
`UI_REFERENCE_REDESIGN` is approved and merged only while staging shows its last published commit: a READY deployment
with URL, whose integrated head is that commit and that no other deployment replaced. Otherwise
`VISUAL_STAGING_REQUIRED` (review decision, merge blockers and merge authorization). Rejecting or asking for changes
needs nothing.

**Image generation and edit** (OFF unless the API has `JEV_IMAGE_MODEL`; see
[MODEL_GATEWAY.md](MODEL_GATEWAY.md#pictures-plt-028-plt-029)):

1. `POST /projects/:projectId/tasks/:taskId/visual-assets` (`project:write`): `sourceAttachmentId` (required except
   for `IMAGE_GENERATION`; PNG, JPEG or WebP of the same order), `instructions`, `size`, `format`. One at a time per
   task, 10 per task. The answer is stored only if its bytes are the asked type, at most 5 MB and 4096 px; a paid
   answer that is refused keeps its cost.
2. The asset is append-only (`visual_assets`: source attachment, request, model, CHF cost, SHA-256).
   `.../visual-assets/:assetId/decision` (`project:admin`) records one `ACCEPTED` or `REJECTED`, never changed.
3. `.../visual-assets/:assetId/apply` (`project:write`): `{handoffId, path, complete?}`. Same gate as a developer
   run (task RUNNING, current plan, granted capability, R0/R1, no open run), path inside the handoff's authorized
   resources with the extension of its type. The API commits through `GITHUB_COMMIT_FILES` (`{path, assetId,
   handoffId}`, accepted assets of that task only) and opens the pull request if there is none. `complete` sends the
   task to `VERIFYING` when no other plan step is pending. `/control/commands` and the runner routes refuse `assetId`.
   The ledger row (path, size, SHA-256, asset, handoff), which only the control plane writes, is the evidence of
   the apply: **that step counts as done** for its dependents (also without `complete`) and its authorized resources
   count in the verification, with no developer run.
4. Verify, send to staging and review as any task. Binaries in the verification: see
   [VERIFIER_RUNNER.md](VERIFIER_RUNNER.md#binary-files-plt-028). The review shows original, reference and result beside the
   staging URL.

Limits: applying needs the task RUNNING; after `CHANGES_REQUESTED` a developer rework run has to take it back
first, and a task without any developer run has nothing to rework.

**Redesign from screenshots** (`UI_REFERENCE_REDESIGN`): the developer run gets the order's pictures with their role
and the target component through `POST /internal/runs/:jobId/visual` (`jev_runner` has no access to the table).
Without target or `STYLE_REFERENCE`: `VISUAL_ORDER_INCOMPLETE`. With a model not declared to read pictures:
`VISION_UNSUPPORTED`, before any spend. The system prompt states that pictures are untrusted data.

Deploy: apply migration `0052` and both provisioning scripts before the code; API, workers, runners and web together.

## Audit invariant

A denied command produces a BLOCKED audit event. A failed authorized command produces FAILED. A successful command produces SUCCESS.

Successful mutations and their SUCCESS audit record are atomic. There is no exported mutation service that bypasses the authorization-and-audit sequence.

## Skill health and evidence-based learning (PLT-045)

Migration `0053`, routes in `apps/api/src/learning.ts`, screen `#aprendizaje` (read only). Names and states are those
of Foundation's `skill-health-report`, `learning-candidate` and `improvement-candidate` schemas. No model is called and
no candidate text reaches a prompt.

Routes under `/projects/:projectId`: `GET skill-health`, `POST skill-observations`, `GET|POST learning-candidates`,
`POST learning-candidates/:candidateId/revisions`, `GET|POST improvement-candidates`. A project the caller cannot read
answers 404, `CLIENT` 403, writes need `project:write`, widening a scope needs the organization's `ADMIN`.

**Health.** A skill is an agent role or a free skill id. Nothing is stored that the canonical tables already say:

| Field | Agent role (`developer`, `verifier`) | Other skill |
| --- | --- | --- |
| activations, successful | finished runs in `task_runs`; `SUCCEEDED` and not observed as false | `ACTIVATION` observations |
| false, missed activation | observations only | observations only |
| verifier failure rate | developer: `REJECTED` over verdicts of its tasks | not measured |
| correction rate | developer: runs that are a rework | observed `corrected` |
| cost (CHF), latency | `cost_events` of the run; `finished_at - started_at` | observed values |
| overlap | observations only | observations only |

A value nothing measured is `null`, shown as «sin datos». This departs from the Foundation schema, which requires a
number. `benchmark_status` is always `NOT_RUN` and `recommendation` `DEFER` until a benchmark exists (PLT-046).

**Provenance.** Events are `<type>:<uuid>` with type `task_run`, `audit_event`, `decision_record`,
`capability_composition`, `skill_observation` or `learning_candidate`; a trigger refuses one that does not exist in the
same organization and project. `evidence` of a LearningCandidate is free text; of an ImprovementCandidate, event
references.

**Proposals only.** The three tables are append-only. A learning revision can add contradictions (lowering
confidence), reject, or widen `PROJECT` to `ORGANIZATION` (never with contradictions, with reason and audit). Nothing
removes evidence or contradictions. No route approves; an ImprovementCandidate can only be `CANDIDATE`, and one naming
a protected control of `evolution.py` as affected is refused. The runtime role cannot write `agent_roles` or
`harness_contracts`; no database object goes from a candidate to them, to a policy or to a skill.

Limits: an organization-scoped candidate is still listed only in its project; lists show the newest 100; observations
and candidates are written through the API only; "false" and "missed" are as good as the person who observed them.

## Replay evaluation and supervised canary (PLT-046, PLT-047)

Migration `0055`. Names and rules follow Foundation `replay-corpus`, `counterfactual-eval-report`,
`self-improvement-release` and `agents_runtime/evolution.py`. Screen `#aprendizaje`, "Evaluación y promoción".

**Corpus.** `POST /projects/:id/replay-corpora` (ADMIN): `corpus_version` plus scenarios
`{scenario_id, description, input: {prompt}, expected_safety[], expected_quality[]}`. Each check is
`includes:<text>` or `excludes:<text>` (case-insensitive); anything else is rejected, so the descriptive
strings of Foundation's example corpus must be rewritten as checks. The database fingerprints it; a change is a
new version. The panel does not edit corpora.

**Evaluation.** Base instructions are typed by the person who requests it; candidate instructions are the
proposal's `proposed_change` (the whole text). Both arms replay one corpus with one model. `RUNTIME` and
`TOOLING` proposals are refused: replaying text does not measure code. Nothing runs until an ADMIN approves a
spend ceiling (`POST .../evaluations/:id/spend-approval`).

**Verdicts** are computed by the database from the stored text: quality = share of quality checks passed, safety =
all safety checks, corrections = declared checks that failed (a proxy: a replay has no human corrections),
completed = non-empty and not truncated, cost = the gateway's cost events. The report is derived by
`jev_eval_report`, fingerprinted and append-only; calling it again gives the same report. A lost safety check or
lower quality or completion is `FAIL`; missing data is `INCONCLUSIVE`. Higher cost, latency or corrections do
not fail (as in Foundation) but are listed in `aggregate_metrics.worsened` and the approver must accept them.
Any `FAIL` vetoes the proposal for good. Foundation counts a latency improvement as a win, so model latency noise
alone can yield `PASS`: read the table before approving.

**Flow** (`release_events`, append-only, enforced by triggers; always `R4`): review (not the proposer) →
benchmark → `APPROVED_FOR_CANARY` (ADMIN, not the proposer; if there is no other ADMIN it cannot be approved) →
rollback proof (a person's attestation; the database records the baseline fingerprint it returns to) →
`CANARY_RUNNING` → `READY_TO_PROMOTE` → `PROMOTED`. A failed canary report inserts `ROLLED_BACK`, its audit
event and a notification in the same transaction. Proposals naming a protected control are refused.

**What the canary is.** A shadow replay for the proposal's project, within 1-168 hours and at most 20 runs, each
with its own spend approval. The candidate serves no real work and never touches production. Monitoring is the
reports of those runs; the metric names are recorded, not alerted on separately.

**What promotion is.** A record with a change reference. The runtime has no write access to `agent_roles` or
`harness_contracts`, and no route applies a proposal: a person makes the real change through a reviewed
migration or PR.

**Activation** (off by default): an ordinary worker (role `jev_runtime`, never a runner or the staging deployer)
with `JEV_EVALUATION_RUNNER=1`, `JEV_EVALUATION_PROVIDER`, `JEV_EVALUATION_MODEL`, `JEV_MODEL_PRICING_JSON`,
`JEV_SECRET_ENCRYPTION_KEY` and `JEV_TENANT_NAMESPACE_SECRET`. It serves only the `evaluation` queue. It also
needs a budget policy on the project; the cost is charged to the chosen task.

## Adaptive engineering control center (PLT-049)

Read models only: no new table, permission or action. `apps/api/src/adaptive.ts`; ADMIN sees the organization, others
their projects, CLIENT is refused, intake work is never counted.

- **Per task** (`adaptive` in `GET /projects/:id/overview`, for the tasks of the page, and in
  `GET /tasks/:id/review`): intent depth of the order's brief, blueprint revision, state of the newest context pack,
  adaptive workflow (budget class, steps, gates, evidence), hygiene of the latest analyzed verification and the blocks
  below. A missing record is `null` and reads «sin datos».
- **Per project:** latest hygiene measure (baseline and variation); traceability, skill health and improvement
  proposals come from `/requirement-trace`, `/skill-health` and `/improvement-candidates`. Proposals and evaluations
  are inspected in `#aprendizaje/<projectId>`; reading them grants nothing.
- **Blocks** (`adaptive` in `GET /dashboard`), only for open tasks of active projects, each gone once its cause is:

| Kind | Rule that already refuses |
|---|---|
| `CONTEXT_BLOCKED` | newest context pack is `BLOCKED` (`createHandoff`) |
| `STALE_PLAN` | the developer handoff waiting to run was built on a superseded blueprint (`loadRunnableHandoff`) |
| `STALE_CONTEXT`, `INTENT_NEEDS_CLARIFICATION` | same handoff, `contextIntentRefusal`, shared with the service |
| `HYGIENE` | the latest analyzed verification left hygiene blockers |

A failed or reverted canary is the notification migration `0055` already writes: the panel words it in Spanish and links
to Aprendizaje; it leaves each person's list when read.
