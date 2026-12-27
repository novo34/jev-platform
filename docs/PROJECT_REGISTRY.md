# Project Registry and multi-repository model

## Registration from the panel

Ajustes → «Nuevo proyecto» (`POST /projects`), organization `ADMIN` only: name, one repository `owner/name` and an
optional staging URL. It is `ACTIVE` only with an https staging URL and its own staging database, else `SETUP`; the
project view completes it (`POST /projects/:projectId/activate`). Names and repositories are unique per organization
(checked under an advisory lock, no unique index). Organization from the session; audit `PROJECT_REGISTERED` /
`PROJECT_ACTIVATED` in the same transaction. The repository is then connected with the GitHub form in Ajustes.

Limits: it creates no users or memberships (an `ADMIN` sees every project of the organization; other roles still
need a membership inserted by SQL), one repository per project, and no editing of name or URL afterwards. The older
`RESUME_PROJECT` command still sets `ACTIVE` from any status, `SETUP` included, without these checks.

PLT-007 makes PostgreSQL the canonical Project Registry for project, repository and environment configuration.

## Project model

A project has one or more repositories and exactly one primary repository. Repository roles are:

- `frontend`
- `backend`
- `infra`
- `other`

Every repository stores its own production branch, staging branch, production/staging URLs, deployment provider, staging-database capability and metadata.

## Multi-repository targeting

When a project contains more than one repository, work must resolve an explicit repository ID. JEV does not guess which repository should be modified.

Single-repository projects may resolve their sole repository implicitly.

## Environments

Environment records belong to both a project and a repository. This allows frontend, backend and infrastructure repositories to use different staging URLs, providers and metadata.

An environment cannot point to a repository outside its project.

## Active project invariant

A project may be registered in `SETUP` while infrastructure is incomplete.

Before a project is registered as `ACTIVE`, its primary repository must have:

- a staging URL;
- staging database capability enabled;
- a staging branch different from production.

Permanent staging deployment itself is implemented in a later Platform task; PLT-007 stores the configuration required by that runtime.

## Project Control Center (PLT-020)

`#proyecto/<id>`, reached from the project name in the panel. ADMIN sees every project of the organization, other roles
their memberships; CLIENT is refused, and an invisible project answers 404.

`GET /projects/:projectId/overview` returns budget, orders, tasks, GitHub (repositories, connection, branches and PRs
confirmed in the operation ledger) and agent runs (status and verdict only, no run metadata). Lists have pages of 20
(`ordersOffset`, `tasksOffset`, `branchesOffset`, `runsOffset`) with totals of the whole project; repositories show
the first 20 and their total. A section that cannot be read is `null` and the rest is returned. Requirements/quality come
from `/requirement-trace` and activity from `/audit`, with their own permissions (DEVELOPER and AUDITOR differ there).

Actions are the existing ones: review, Calidad, Costes, budget (ADMIN) and order creation
(`POST /projects/:projectId/work-orders`, project:write, confirmed because it spends). Registering or connecting a
project is not done here.
