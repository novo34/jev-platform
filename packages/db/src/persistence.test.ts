import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertRestrictedRuntimeRole, createDatabasePool } from "./index.js";
import { migrate } from "./migrations.js";

const pool = createDatabasePool();

beforeAll(async () => {
  await migrate(pool);
});

afterAll(async () => {
  await pool.end();
});

describe("canonical PostgreSQL persistence", () => {
  it("rejects the migration owner as a restricted application runtime", async () => {
    await expect(assertRestrictedRuntimeRole(pool)).rejects.toThrow(
      "Unsafe JEV runtime database role"
    );
  });

  it("creates the canonical tables and persists one connected record graph", async () => {
    const organizationId = randomUUID();
    const userId = randomUUID();
    const clientId = randomUUID();
    const projectId = randomUUID();
    const repositoryId = randomUUID();
    const environmentId = randomUUID();
    const orderId = randomUUID();
    const requirementId = randomUUID();
    const taskId = randomUUID();
    const taskRunId = randomUUID();
    const auditEventId = randomUUID();
    const costEventId = randomUUID();
    const notificationId = randomUUID();
    const deploymentId = randomUUID();

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      await client.query(
        "INSERT INTO organizations (id, name) VALUES ($1, $2)",
        [organizationId, "JEV Test Organization"]
      );
      await client.query(
        `INSERT INTO users (id, organization_id, email, display_name, role)
         VALUES ($1, $2, $3, $4, $5)`,
        [userId, organizationId, "owner@example.test", "Owner", "ADMIN"]
      );
      await client.query(
        "INSERT INTO clients (id, organization_id, name) VALUES ($1, $2, $3)",
        [clientId, organizationId, "Test Client"]
      );
      await client.query(
        `INSERT INTO projects (id, organization_id, client_id, name)
         VALUES ($1, $2, $3, $4)`,
        [projectId, organizationId, clientId, "Test Project"]
      );
      await client.query(
        `INSERT INTO repositories (
           id, project_id, full_name, role, default_branch, staging_branch
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          repositoryId,
          projectId,
          "novo34/test-project",
          "backend",
          "main",
          "staging"
        ]
      );
      await client.query(
        `INSERT INTO environments (
           id, project_id, repository_id, kind, name, url
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          environmentId,
          projectId,
          repositoryId,
          "staging",
          "Staging",
          "https://staging.example.test"
        ]
      );
      await client.query(
        `INSERT INTO orders (
           id, project_id, author_user_id, objective, priority, status
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          orderId,
          projectId,
          userId,
          "Create canonical persistence",
          "P0",
          "READY"
        ]
      );
      await client.query(
        `INSERT INTO requirements (
           id, project_id, order_id, requirement_key, title, description
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          requirementId,
          projectId,
          orderId,
          "REQ-TEST-001",
          "Persistence",
          "Persist canonical records"
        ]
      );
      await client.query(
        `INSERT INTO tasks (
           id, project_id, order_id, repository_id, title, status, risk
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [taskId, projectId, orderId, repositoryId, "Task", "PLANNED", "R2"]
      );
      await client.query(
        `INSERT INTO task_runs (
           id, task_id, status, correlation_id, provider, model
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [taskRunId, taskId, "RUNNING", "corr-test", "openai", "test-model"]
      );
      // A canonical persistence graph must not manufacture an approval outside
      // AWAITING_HUMAN. Approval insertion is exercised by lifecycle tests.
      await client.query(
        `INSERT INTO audit_events (
           id, organization_id, project_id, task_id, actor_type,
           actor_id, action, target_type, target_id, result, risk
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          auditEventId,
          organizationId,
          projectId,
          taskId,
          "USER",
          userId,
          "TASK_CREATED",
          "TASK",
          taskId,
          "SUCCESS",
          "R2"
        ]
      );
      await client.query(
        `INSERT INTO cost_events (
           id, organization_id, project_id, order_id, task_id,
           provider, model, amount
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          costEventId,
          organizationId,
          projectId,
          orderId,
          taskId,
          "openai",
          "test-model",
          0.25
        ]
      );
      await client.query(
        `INSERT INTO notifications (
           id, organization_id, project_id, task_id, user_id,
           kind, title, body
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          notificationId,
          organizationId,
          projectId,
          taskId,
          userId,
          "APPROVAL_REQUIRED",
          "Approval required",
          "Review the task"
        ]
      );
      await client.query(
        `INSERT INTO deployments (
           id, project_id, repository_id, environment_id, task_id,
           provider, revision, status, url
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          deploymentId,
          projectId,
          repositoryId,
          environmentId,
          taskId,
          "test-provider",
          "rev-1",
          "READY",
          "https://staging.example.test"
        ]
      );

      const tables = [
        "organizations",
        "users",
        "clients",
        "projects",
        "repositories",
        "environments",
        "orders",
        "requirements",
        "tasks",
        "task_runs",
        "audit_events",
        "cost_events",
        "notifications",
        "deployments"
      ];

      for (const table of tables) {
        const result = await client.query(
          `SELECT COUNT(*)::int AS count FROM ${table}`
        );
        expect(result.rows[0].count).toBeGreaterThan(0);
      }

      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("tracks versioned migrations and is idempotent", async () => {
    const secondRun = await migrate(pool);
    expect(secondRun).toEqual([]);

    const result = await pool.query(
      "SELECT version FROM schema_migrations ORDER BY version"
    );
    expect(result.rows.map((row) => row.version)).toEqual([
      "0001_canonical_persistence.sql",
      "0002_auth_rbac.sql",
      "0003_queue_worker.sql",
      "0004_project_registry.sql",
      "0005_work_order_task_lifecycle.sql",
      "0006_work_order_task_review_remediation.sql",
      "0007_staging_requirement_approved_guard.sql",
      "0008_serialize_staging_requirement.sql",
        "0009_harden_trigger_function_search_path.sql",
        "0010_controlled_deployment_status_writer.sql",
        "0011_scope_controlled_writer_to_schema.sql",
      "0012_controlled_task_transition.sql",
      "0013_controlled_task_environment_writers.sql",
      "0014_controlled_project_scope_lock.sql",
      "0015_controlled_approval_deployment_creation.sql",
      "0016_deployment_order_and_approval_references.sql",
      "0017_atomic_approved_task_rework.sql",
      "0018_pin_order_status_trigger_search_path.sql",
      "0019_reject_whitespace_only_approval_evidence.sql",
      "0020_model_gateway.sql",
      "0021_github_app_installation.sql",
      "0022_github_operation_idempotency.sql",
        "0023_github_verified_identities.sql",
      "0024_github_authorization_serialization.sql",
      "0025_immutable_task_verification_history.sql",
      "0026_github_immutable_identity_and_ledger.sql",
      "0027_password_recovery.sql",
      "0028_github_integrate_staging_action.sql",
      "0029_model_gateway_prompt_cache.sql",
      "0030_model_gateway_cache_metrics.sql",
      "0031_intent_acceptance_storage.sql",
      "0032_task_history_commit_order.sql",
      "0033_execution_blueprint_storage.sql",
      "0034_project_budgets.sql",
      "0035_capability_composition.sql",
      "0036_github_commit_files_action.sql",
      "0037_developer_runs.sql",
      "0038_notification_events.sql",
      "0039_verification_runs.sql",
      "0040_audit_append_only.sql",
      "0041_provider_credential_secrets.sql",
      "0042_retry_staging_deployment.sql",
      "0043_retry_failed_verification.sql",
      "0044_task_promotion.sql",
      "0045_requirement_graph.sql",
      "0046_runner_boundary.sql",
      "0047_resource_locks.sql",
      "0048_hygiene_reverification.sql",
      "0049_command_proposals.sql",
      "0050_multimodal_intake.sql",
      "0051_artifact_review.sql",
      "0052_visual_assets.sql",
      "0053_skill_learning.sql",
      "0054_channel_adapters.sql",
      "0055_replay_evaluation_canary.sql",
      "0056_self_development_safety.sql",
      "0057_staging_target_guard.sql"
    ]);
  });
});

