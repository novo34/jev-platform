# Cost Center and project report (PLT-023)

Read only, over canonical data. No new table and no migration. Screen: `#costes`.

## Routes

| Route | Returns |
|---|---|
| `GET /costs?groupBy&from&to&projectId` | Totals per currency, groups and, with `projectId`, the budget |
| `GET /costs.csv?from&to&projectId` | One row per cost event |
| `GET /projects/:projectId/report?from&to` | Orders and tasks by status, costs by model, verifications, latest deployment per environment |

- `groupBy`: `project` (default), `order`, `task`, `provider`, `model`, `day`, `month`.
- Visibility is the dashboard's: ADMIN sees the organization, other roles the projects they belong to,
  CLIENT gets 403. A project that is not visible answers 404. Costs without project are ADMIN only.
- `from` and `to` are **UTC** days (`YYYY-MM-DD`), both included, at most 366. Default: current month to today.
- Source of spend: `cost_events`. Open budget reservations and calls that could not be priced have no cost
  event, so they are not costs here; reservations show in the budget block.
- Amounts are added by PostgreSQL in `numeric`, never across currencies, and leave as decimal strings.
- At most 500 groups (`total` says how many there are; the totals include all). The CSV refuses more than
  20000 rows with 422 `TOO_MANY_ROWS` instead of truncating.
- CSV: UTF-8 with BOM, CRLF, every cell quoted; a cell starting with `=`, `+`, `-`, `@`, tab or CR gets a
  leading `'`.
- Budget periods keep the budget rule (`Europe/Zurich` day and month, CHF) of the day `to`.
- In the report, orders, tasks and deployments are the current state; costs and verifications follow the range.
  The intake order (`SYSTEM_INTAKE`) is not counted as work, but what it spent is a cost.
