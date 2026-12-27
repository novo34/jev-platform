-- PLT-008 F-04: one-time role provisioning template.
-- Execute as a database administrator, NOT as the application.
-- This script is intentionally NOT a numbered schema migration because
-- managed PostgreSQL migrators often cannot CREATE ROLE.
-- Requires the application write endpoints to be converted to controlled
-- SECURITY DEFINER functions BEFORE enabling this role for live traffic.
DO $jev_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jev_runtime') THEN
    CREATE ROLE jev_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
END;
$jev_role$;

-- Fail closed for pre-existing dangerous role attributes or membership.
-- NOINHERIT does not prevent SET ROLE in PostgreSQL 16.
ALTER ROLE jev_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOINHERIT NOREPLICATION NOBYPASSRLS;
DO $jev_memberships$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.member
    WHERE r.rolname = 'jev_runtime'
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    WHERE r.rolname = 'jev_runtime'
  ) THEN
    RAISE EXCEPTION
      'jev_runtime must have no inbound or outbound role memberships; revoke them before provisioning'
      USING ERRCODE = '42501';
  END IF;
END;
$jev_memberships$;

-- Never embed a password here. Provision credentials using a secret manager.
-- Do not grant jev_runtime membership in the schema-owner or migrator role.
-- In PostgreSQL 16, NOINHERIT alone does not prevent SET ROLE: membership
-- grants must also exclude SET privileges.

-- PUBLIC grants also apply to jev_runtime, even if its own grants are revoked.
-- TRUNCATE can erase immutable human decisions; TRIGGER allows DDL.
REVOKE TRUNCATE, TRIGGER, REFERENCES ON TABLE tasks, approvals, deployments, environments
  FROM PUBLIC;
REVOKE ALL ON TABLE tasks, approvals, deployments, environments FROM jev_runtime;
-- Table REVOKE does NOT revoke historical column-level INSERT/UPDATE grants.
DO $jev_revoke_cols$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT t.relname AS table_name, a.attname AS column_name
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid
    WHERE n.nspname = 'public' AND t.relkind IN ('r','p')
      AND t.relname IN ('tasks','approvals','deployments','environments','task_state_history','github_operations','github_user_identities','audit_events')
      AND a.attnum > 0 AND NOT a.attisdropped
  LOOP
    EXECUTE format(
      'REVOKE INSERT (%I), UPDATE (%I), REFERENCES (%I) ON TABLE public.%I FROM jev_runtime',
      c.column_name, c.column_name, c.column_name, c.table_name
    );

    EXECUTE format(
      'REVOKE INSERT (%I), UPDATE (%I), REFERENCES (%I) ON TABLE public.%I FROM PUBLIC',
      c.column_name, c.column_name, c.column_name, c.table_name
    );
  END LOOP;
END;
$jev_revoke_cols$;
-- A schema-CREATE grant allows shadowing catalog relations if search_path
-- is manipulated; deny it both through PUBLIC and directly to the runtime.
-- Remove stale table and column grants before restoring exact GitHub rights.
REVOKE ALL ON TABLE task_state_history, github_operations, github_user_identities FROM PUBLIC, jev_runtime;
-- PLT-040 append-only tables (migration 0031): drop stale rights, then INSERT only
-- below. Guarded so the script stays usable against a schema older than 0031.
DO $jev_intent_revoke$
BEGIN
  IF pg_catalog.to_regclass('public.intent_briefs') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.intent_briefs, public.acceptance_contracts
      FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_intent_revoke$;
-- PLT-041 append-only tables (migration 0033): drop stale rights, then INSERT only
-- below. Guarded so the script stays usable against a schema older than 0033.
DO $jev_blueprint_revoke$
BEGIN
  IF pg_catalog.to_regclass('public.execution_blueprints') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.execution_blueprints, public.plan_revisions, public.adaptive_workflows,
      public.context_retrieval_runs, public.context_packs, public.execution_step_handoffs
      FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_blueprint_revoke$;
-- PLT-042 (migration 0035): roles and harness contracts are read-only for the
-- runtime; compositions are INSERT only (below).
DO $jev_capability_revoke$
BEGIN
  IF pg_catalog.to_regclass('public.capability_compositions') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.agent_roles, public.harness_contracts, public.capability_compositions
      FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_capability_revoke$;
-- PLT-018 (migration 0038): per-user read marks, INSERT only (below).
DO $jev_notification_revoke$
BEGIN
  IF pg_catalog.to_regclass('public.notification_reads') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.notification_reads FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_notification_revoke$;
DO $jev_budget_revoke$
BEGIN
  IF pg_catalog.to_regclass('public.budget_reservations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.budget_policies, public.budget_reservations, public.budget_releases,
      public.notifications FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_budget_revoke$;
-- PLT-044 (migration 0045): graph and decision ledger, INSERT only (below).
DO $jev_graph_revoke$
BEGIN
  IF pg_catalog.to_regclass('public.decision_records') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.requirement_graph_nodes, public.requirement_graph_edges, public.decision_records
      FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_graph_revoke$;
-- PLT-024 command proposals: the runtime records them and marks them used; nothing else changes.
DO $jev_command_proposals$
BEGIN
  IF pg_catalog.to_regclass('public.command_proposals') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.command_proposals FROM PUBLIC, jev_runtime;
    REVOKE UPDATE (organization_id, user_id, session_id, project_id, action, params, fingerprint, expires_at)
      ON TABLE public.command_proposals FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_command_proposals$;
-- PLT-025 intake attachments: append-only (INSERT below, SELECT from the schema-wide grant).
DO $jev_intake_revoke$
BEGIN
  IF pg_catalog.to_regclass('public.intake_attachments') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.intake_attachments FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_intake_revoke$;
-- PLT-043 (migration 0051): artifact reviews and documentation impacts, INSERT only (below).
DO $jev_artifact_revoke$
BEGIN
  IF pg_catalog.to_regclass('public.artifact_revisions') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.artifact_revisions, public.artifact_comments, public.artifact_decisions,
      public.documentation_impacts, public.documentation_impact_resolutions FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_artifact_revoke$;
-- PLT-045 (migration 0053): observations and candidates are append-only proposals.
DO $jev_learning_revoke$
BEGIN
  IF pg_catalog.to_regclass('public.improvement_candidates') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.skill_observations, public.learning_candidates, public.improvement_candidates
      FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_learning_revoke$;
-- PLT-028 generated images and their one review: append-only (INSERT below).
DO $jev_visual_revoke$
BEGIN
  IF pg_catalog.to_regclass('public.visual_assets') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.visual_assets, public.visual_asset_reviews FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_visual_revoke$;
-- PLT-026/027 channels: nothing is deleted; only the columns below ever change.
DO $jev_channel_revoke$
BEGIN
  IF pg_catalog.to_regclass('public.channel_links') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.channel_link_codes, public.channel_links, public.channel_messages
      FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_channel_revoke$;
-- PLT-046/047 (migration 0055): corpora, evaluations and release events are append-only.
DO $jev_evaluation_revoke$
BEGIN
  IF pg_catalog.to_regclass('public.release_events') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.replay_corpora, public.evaluation_runs, public.evaluation_spend_approvals, public.evaluation_results, public.counterfactual_reports, public.release_events
      FROM PUBLIC, jev_runtime;
  END IF;
END;
$jev_evaluation_revoke$;
-- PLT-030: audit history. Clear stale rights; only INSERT is granted again (below).
REVOKE ALL ON TABLE audit_events FROM PUBLIC, jev_runtime;
-- PLT-014: developer runs. Clear stale rights, then INSERT and a few columns only (below).
REVOKE ALL ON TABLE task_runs FROM PUBLIC, jev_runtime;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM jev_runtime;
GRANT USAGE ON SCHEMA public TO jev_runtime;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO jev_runtime;

-- Definer writer privileges are explicit and non-delegable. Historical
-- PUBLIC/foreign grants must fail the verifier; sanitize PUBLIC and runtime
-- GRANT OPTION before reinstating the approved EXECUTE grants.
DO $jev_writers$
DECLARE
  signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'jev_set_deployment_status(uuid,uuid[],text)',
    'jev_transition_task(uuid,text,text,text,text,jsonb)',
    'jev_create_task(uuid,uuid,uuid,text,text,jsonb)',
    'jev_create_environment(uuid,uuid,text,text,text,jsonb)',
    'jev_lock_project_scope(uuid)',
    'jev_lock_actor_authorization(uuid,uuid)',
    'jev_create_deployment(uuid,uuid,uuid,uuid,text,text,text,text,jsonb)',
    'jev_create_approval(uuid,uuid,uuid,text,text,text,text,text,jsonb)',
    'jev_issue_password_reset(uuid,text,text)',
    'jev_consume_password_reset(text,text)'
  ]
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE EXECUTE ON FUNCTION public.%s FROM PUBLIC', signature
    );
    EXECUTE pg_catalog.format(
      'REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION public.%s FROM jev_runtime CASCADE',
      signature
    );
  END LOOP;
END;
$jev_writers$;

-- Only this controlled operation is granted at this stage.
GRANT EXECUTE ON FUNCTION jev_set_deployment_status(uuid, uuid[], text)
  TO jev_runtime;
GRANT EXECUTE ON FUNCTION jev_transition_task(uuid, text, text, text, text, jsonb)
  TO jev_runtime;
-- Only non-guarded service tables receive DML permissions.
GRANT INSERT ON TABLE projects, repositories, requirements, task_requirements,
  order_state_history TO jev_runtime;
-- orders: INSERT by column, excluding intent_legacy (PLT-040), so the runtime role
-- cannot create an order marked LEGACY (which would skip the IntentBrief
-- requirement). REVOKE first: it also clears any earlier table-level INSERT and is
-- idempotent on every re-run. Columns are listed from the catalog so future
-- columns keep working.
DO $jev_orders_insert$
DECLARE column_list text;
BEGIN
  REVOKE INSERT ON TABLE public.orders FROM PUBLIC, jev_runtime;
  SELECT pg_catalog.string_agg(pg_catalog.quote_ident(a.attname), ', ' ORDER BY a.attnum)
    INTO column_list
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.orders'::pg_catalog.regclass
     AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> 'intent_legacy';
  EXECUTE pg_catalog.format(
    'GRANT INSERT (%s) ON TABLE public.orders TO jev_runtime', column_list);
END;
$jev_orders_insert$;
GRANT UPDATE (status) ON TABLE orders TO jev_runtime;
-- API authentication and audit paths; no guarded-table privileges.
GRANT INSERT ON TABLE auth_sessions, audit_events TO jev_runtime;
GRANT EXECUTE ON FUNCTION jev_issue_password_reset(uuid, text, text) TO jev_runtime;
GRANT EXECUTE ON FUNCTION jev_consume_password_reset(text, text) TO jev_runtime;
GRANT UPDATE (last_seen_at) ON TABLE auth_sessions TO jev_runtime;
GRANT DELETE ON TABLE auth_sessions TO jev_runtime;
-- Control API changes only project operational state.
GRANT UPDATE (status, updated_at) ON TABLE projects TO jev_runtime;
-- Activating a SETUP project sets the staging of its primary repository; migration 0057 refuses any other row.
GRANT UPDATE (staging_url, staging_database_enabled) ON TABLE repositories TO jev_runtime;
-- Queue workers need to claim jobs and record worker heartbeats.
GRANT INSERT, UPDATE ON TABLE jobs, worker_instances TO jev_runtime;
GRANT EXECUTE ON FUNCTION jev_create_task(uuid, uuid, uuid, text, text, jsonb) TO jev_runtime;
GRANT EXECUTE ON FUNCTION jev_create_environment(uuid, uuid, text, text, text, jsonb) TO jev_runtime;
GRANT EXECUTE ON FUNCTION jev_lock_project_scope(uuid) TO jev_runtime;
GRANT EXECUTE ON FUNCTION jev_lock_actor_authorization(uuid,uuid) TO jev_runtime;
GRANT EXECUTE ON FUNCTION jev_create_deployment(uuid,uuid,uuid,uuid,text,text,text,text,jsonb)
  TO jev_runtime;
GRANT EXECUTE ON FUNCTION jev_create_approval(uuid,uuid,uuid,text,text,text,text,text,jsonb)
  TO jev_runtime;
-- Model Gateway runtime contracts. Provider secrets are encrypted in the DB;
-- never grant runtime schema ownership or DML on guarded lifecycle tables.
GRANT INSERT, UPDATE, DELETE ON TABLE provider_credentials TO jev_runtime;
DO $jev_secret_grant$
BEGIN
  IF pg_catalog.to_regclass('public.provider_credential_secrets') IS NOT NULL THEN
    GRANT INSERT, UPDATE, DELETE ON TABLE public.provider_credential_secrets TO jev_runtime;
  END IF;
END;
$jev_secret_grant$;
GRANT INSERT ON TABLE model_provider_calls, cost_events TO jev_runtime;
-- IntentBrief and AcceptanceContract: INSERT only (SELECT comes from the schema-wide
-- grant). No UPDATE or DELETE: rows are immutable and versioned (PLT-040).
DO $jev_intent_grant$
BEGIN
  IF pg_catalog.to_regclass('public.intent_briefs') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.intent_briefs, public.acceptance_contracts TO jev_runtime;
  END IF;
END;
$jev_intent_grant$;
-- PLT-041 records: INSERT only (SELECT comes from the schema-wide grant).
DO $jev_blueprint_grant$
BEGIN
  IF pg_catalog.to_regclass('public.execution_blueprints') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.execution_blueprints, public.plan_revisions, public.adaptive_workflows,
      public.context_retrieval_runs, public.context_packs, public.execution_step_handoffs
      TO jev_runtime;
  END IF;
END;
$jev_blueprint_grant$;
-- PLT-042: the runtime records compositions; it can never write a role or contract.
DO $jev_capability_grant$
BEGIN
  IF pg_catalog.to_regclass('public.capability_compositions') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.capability_compositions TO jev_runtime;
  END IF;
END;
$jev_capability_grant$;
-- PLT-052 cache metrics: read-only views (migration 0030). SELECT only, never
-- DML; each view exposes organization_id and callers must filter by it. The
-- guard keeps the script usable against a schema older than 0030.
DO $jev_cache_views$
DECLARE view_name text;
BEGIN
  FOREACH view_name IN ARRAY ARRAY[
    'model_cache_metrics_by_call', 'model_cache_metrics_by_task',
    'model_cache_metrics_by_project'
  ]
  LOOP
    IF pg_catalog.to_regclass('public.' || view_name) IS NOT NULL THEN
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON TABLE public.%I FROM PUBLIC, jev_runtime', view_name
      );
      EXECUTE pg_catalog.format('GRANT SELECT ON TABLE public.%I TO jev_runtime', view_name);
    END IF;
  END LOOP;
END;
$jev_cache_views$;
-- PLT-017 budgets: append-only, INSERT only (SELECT comes from the schema-wide
-- grant). The runtime can never delete or lower spend or reservations.
DO $jev_budget_grant$
BEGIN
  IF pg_catalog.to_regclass('public.budget_reservations') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.budget_policies, public.budget_reservations, public.budget_releases,
      public.notifications TO jev_runtime;
    GRANT UPDATE (status, read_at) ON TABLE public.notifications TO jev_runtime;
  END IF;
END;
$jev_budget_grant$;
-- PLT-014: a run's identity (task, handoff, requester) is immutable for the runtime; never DELETE.
GRANT INSERT ON TABLE task_runs TO jev_runtime;
GRANT UPDATE (status, provider, model, started_at, finished_at, metadata) ON TABLE task_runs TO jev_runtime;
DO $jev_notification_grant$
BEGIN
  IF pg_catalog.to_regclass('public.notification_reads') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.notification_reads TO jev_runtime;
  END IF;
END;
$jev_notification_grant$;
-- PLT-044: append-only for the runtime (SELECT comes from the schema-wide grant).
DO $jev_graph_grant$
BEGIN
  IF pg_catalog.to_regclass('public.decision_records') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.requirement_graph_nodes, public.requirement_graph_edges, public.decision_records
      TO jev_runtime;
  END IF;
END;
$jev_graph_grant$;
DO $jev_command_proposals_grant$
BEGIN
  IF pg_catalog.to_regclass('public.command_proposals') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.command_proposals TO jev_runtime;
    GRANT UPDATE (consumed_at) ON TABLE public.command_proposals TO jev_runtime;
  END IF;
END;
$jev_command_proposals_grant$;
DO $jev_intake_grant$
BEGIN
  IF pg_catalog.to_regclass('public.intake_attachments') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.intake_attachments TO jev_runtime;
  END IF;
  IF pg_catalog.to_regclass('public.visual_assets') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.visual_assets, public.visual_asset_reviews TO jev_runtime;
  END IF;
END;
$jev_intake_grant$;
-- PLT-043: append-only for the runtime (SELECT comes from the schema-wide grant).
DO $jev_artifact_grant$
BEGIN
  IF pg_catalog.to_regclass('public.artifact_revisions') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.artifact_revisions, public.artifact_comments, public.artifact_decisions,
      public.documentation_impacts, public.documentation_impact_resolutions TO jev_runtime;
  END IF;
END;
$jev_artifact_grant$;
DO $jev_learning_grant$
BEGIN
  IF pg_catalog.to_regclass('public.improvement_candidates') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.skill_observations, public.learning_candidates, public.improvement_candidates
      TO jev_runtime;
  END IF;
END;
$jev_learning_grant$;
DO $jev_channel_grant$
BEGIN
  IF pg_catalog.to_regclass('public.channel_links') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.channel_link_codes, public.channel_links, public.channel_messages TO jev_runtime;
    GRANT UPDATE (consumed_at) ON TABLE public.channel_link_codes TO jev_runtime;
    GRANT UPDATE (revoked_at) ON TABLE public.channel_links TO jev_runtime;
    GRANT UPDATE (payload, locked_until, attempts, processed_at) ON TABLE public.channel_messages TO jev_runtime;
  END IF;
END;
$jev_channel_grant$;
DO $jev_evaluation_grant$
BEGIN
  IF pg_catalog.to_regclass('public.release_events') IS NOT NULL THEN
    GRANT INSERT ON TABLE public.replay_corpora, public.evaluation_runs, public.evaluation_spend_approvals, public.evaluation_results, public.counterfactual_reports, public.release_events
      TO jev_runtime;
  END IF;
END;
$jev_evaluation_grant$;
-- GitHub installation state contains only expiring hashes, scope and identifiers.
GRANT INSERT, UPDATE, DELETE ON TABLE github_installation_requests TO jev_runtime;
GRANT INSERT, UPDATE ON TABLE github_installations, github_repository_installations TO jev_runtime;
GRANT UPDATE (external_repository_id) ON TABLE repositories TO jev_runtime;
GRANT INSERT ON TABLE github_operations, github_user_identities TO jev_runtime;
GRANT UPDATE (status, result) ON TABLE github_operations TO jev_runtime;
GRANT UPDATE (github_login, verified_at) ON TABLE github_user_identities TO jev_runtime;
-- Controlled Approval and Deployment creation is available only via the
-- named definer writers above; direct guarded INSERT remains forbidden.
-- Never use GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public.
-- Keep real deployment blocked until the production checker and operator
-- checklist #11 have passed with the actual application credentials.

