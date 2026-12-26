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
  `orders.constraints` the target area and repository. A visual order is answered with `manualStagingReview: true`;
  PLT-025 does not enforce it anywhere else.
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

## Audit invariant

A denied command produces a BLOCKED audit event. A failed authorized command produces FAILED. A successful command produces SUCCESS.

Successful mutations and their SUCCESS audit record are atomic. There is no exported mutation service that bypasses the authorization-and-audit sequence.
