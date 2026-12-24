-- PLT-017: project budgets. Forward-only and additive. No GRANT is issued here
-- (privileges live in the two provisioning scripts). CHF only.
--
--  * budget_policies: append-only versions; the highest version is in force.
--    hard_stop is not a column: it cannot be turned off.
--  * budget_reservations: upper bound of one provider attempt, written BEFORE the
--    call. It counts in full until it has an outcome: the real cost
--    (cost_events.budget_reservation_id) or a release saying why nothing was
--    charged (budget_releases). Neither rows nor outcomes can be changed.
--  * notifications.dedup_key: one budget notice per project, kind, period and task
--    (warnings and stops: also per policy version).

ALTER TABLE projects ADD CONSTRAINT projects_id_organization_key UNIQUE (id, organization_id);

CREATE TABLE budget_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  project_id UUID NOT NULL,
  version INTEGER NOT NULL,
  monthly_limit_chf NUMERIC(14,6),
  daily_limit_chf NUMERIC(14,6),
  task_limit_chf NUMERIC(14,6),
  warning_threshold_pct INTEGER NOT NULL DEFAULT 80,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id),
  UNIQUE (project_id, version),
  CONSTRAINT budget_policies_version_check CHECK (version >= 1),
  CONSTRAINT budget_policies_monthly_limit_chf_check CHECK (monthly_limit_chf >= 0),
  CONSTRAINT budget_policies_daily_limit_chf_check CHECK (daily_limit_chf >= 0),
  CONSTRAINT budget_policies_task_limit_chf_check CHECK (task_limit_chf >= 0),
  CONSTRAINT budget_policies_warning_threshold_pct_check CHECK (warning_threshold_pct BETWEEN 1 AND 100),
  CONSTRAINT budget_policies_limits_check
    CHECK (num_nonnulls(monthly_limit_chf, daily_limit_chf, task_limit_chf) >= 1)
);

CREATE TABLE budget_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  project_id UUID NOT NULL,
  task_id UUID NOT NULL REFERENCES tasks(id),
  request_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  amount_chf NUMERIC(14,6) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id),
  UNIQUE (id, project_id),
  CONSTRAINT budget_reservations_amount_chf_check CHECK (amount_chf >= 0)
);

CREATE TABLE budget_releases (
  reservation_id UUID PRIMARY KEY REFERENCES budget_reservations(id),
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT budget_releases_reason_check CHECK (reason IN ('NOT_SENT', 'PROVIDER_REJECTED'))
);

ALTER TABLE cost_events ADD COLUMN budget_reservation_id UUID UNIQUE;
ALTER TABLE cost_events ADD CONSTRAINT cost_events_budget_reservation_fk
  FOREIGN KEY (budget_reservation_id, project_id) REFERENCES budget_reservations(id, project_id);
ALTER TABLE cost_events ADD CONSTRAINT cost_events_budget_currency_check
  CHECK (budget_reservation_id IS NULL OR (currency = 'CHF' AND project_id IS NOT NULL));

ALTER TABLE notifications ADD COLUMN dedup_key TEXT;
CREATE UNIQUE INDEX idx_notifications_dedup_key ON notifications(dedup_key);

CREATE INDEX idx_cost_events_project_created ON cost_events(project_id, created_at);
CREATE INDEX idx_budget_reservations_project_created ON budget_reservations(project_id, created_at);
CREATE INDEX idx_budget_reservations_task ON budget_reservations(task_id);

CREATE FUNCTION jev_immutable_budget_record()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
BEGIN
  RAISE EXCEPTION 'budget records are append-only; insert a new row'
    USING ERRCODE='23514';
END;
$jev$;

CREATE TRIGGER trg_immutable_budget_policies
BEFORE UPDATE OR DELETE ON budget_policies
FOR EACH ROW EXECUTE FUNCTION jev_immutable_budget_record();
CREATE TRIGGER trg_immutable_budget_reservations
BEFORE UPDATE OR DELETE ON budget_reservations
FOR EACH ROW EXECUTE FUNCTION jev_immutable_budget_record();
CREATE TRIGGER trg_immutable_budget_releases
BEFORE UPDATE OR DELETE ON budget_releases
FOR EACH ROW EXECUTE FUNCTION jev_immutable_budget_record();
