import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser } from "@jev/auth";
import { recordAudit } from "@jev/control";
import { ProjectRegistryError, ProjectRegistryService } from "@jev/projects";
import { requireAuthenticatedUser } from "./auth.js";

// PLT-035. Registering a project from the panel, organization ADMIN only. The registry keeps its own rules;
// the organization always comes from the session. It creates no user and no membership.

const line = (maxLength: number) => ({ type: "string", minLength: 1, maxLength }) as const;

class Refused extends Error {
  constructor(readonly code: string, readonly status = 409) { super(code); }
}

/** An https address without credentials, or a refusal. */
function httpsUrl(value: string): string {
  let url: URL | undefined;
  try { url = new URL(value); } catch { /* refused below */ }
  if (url?.protocol !== "https:" || url.username || url.password) throw new Refused("INVALID_STAGING_URL", 400);
  return url.href.replace(/\/$/, "");
}

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof AuthError) return reply.code(error.code === "FORBIDDEN" ? 403 : 401).send({ error: error.code });
  if (error instanceof Refused) return reply.code(error.status).send({ error: error.code });
  if (error instanceof ProjectRegistryError) {
    return reply.code(error.code === "INVALID_PROJECT" ? 400 : 409).send({ error: error.code, message: error.message });
  }
  reply.log.error(error);
  return reply.code(500).send({ error: "INTERNAL_ERROR" });
}

export function registerProjectRegistrationRoutes(app: FastifyInstance, pool: Pool): void {
  const registry = new ProjectRegistryService(pool);
  const audit = (client: PoolClient, actor: AuthenticatedUser, request: FastifyRequest, action: string,
    projectId: string, details: Record<string, unknown>) =>
    recordAudit(client, { actor, correlationId: request.id },
      { action, commandId: randomUUID(), projectId, targetId: projectId }, "SUCCESS", details);
  const admin = async (request: FastifyRequest) => {
    const actor = await requireAuthenticatedUser(pool, request);
    if (actor.role !== "ADMIN") throw new AuthError("FORBIDDEN");
    return actor;
  };

  app.post<{ Body: { name: string; repository: string; stagingUrl?: string; stagingDatabase?: boolean } }>("/projects", {
    schema: { body: {
      type: "object", additionalProperties: false, required: ["name", "repository"],
      properties: {
        name: line(200), stagingUrl: line(2000), stagingDatabase: { type: "boolean" },
        repository: { ...line(200), pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$" }
      }
    } }
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const actor = await admin(request);
      const { repository, stagingDatabase = false } = request.body;
      const name = request.body.name.trim();
      const stagingUrl = request.body.stagingUrl ? httpsUrl(request.body.stagingUrl) : undefined;
      // ACTIVE only with what the registry demands of it; otherwise it waits in SETUP.
      const status = stagingUrl && stagingDatabase ? "ACTIVE" as const : "SETUP" as const;
      const project = await registry.register({
        organizationId: actor.organizationId, name, status,
        repositories: [{ fullName: repository, role: "other", primary: true, stagingUrl, stagingDatabaseEnabled: stagingDatabase }]
      }, async (client, projectId) => {
        // No unique index covers these: the lock serializes this organization's registrations until COMMIT.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`jev:register:${actor.organizationId}`]);
        const taken = (await client.query(
          `SELECT bool_or(lower(p.name) = lower($3)) AS name, bool_or(lower(r.full_name) = lower($4)) AS repository
             FROM projects p LEFT JOIN repositories r ON r.project_id = p.id
            WHERE p.organization_id = $1 AND p.id <> $2`, [actor.organizationId, projectId, name, repository])).rows[0];
        if (taken.name) throw new Refused("PROJECT_NAME_IN_USE");
        if (taken.repository) throw new Refused("REPOSITORY_IN_USE");
        await audit(client, actor, request, "PROJECT_REGISTERED", projectId, { name, repository, status });
      });
      return reply.code(201).send({ project: { id: project.id, status: project.status,
        repositoryId: project.repositories[0]!.id } });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { projectId: string }; Body: { stagingUrl: string; stagingDatabase: true } }>(
    "/projects/:projectId/activate", {
      schema: {
        params: { type: "object", required: ["projectId"], properties: { projectId: { type: "string", format: "uuid" } } },
        body: { type: "object", additionalProperties: false, required: ["stagingUrl", "stagingDatabase"],
          properties: { stagingUrl: line(2000), stagingDatabase: { type: "boolean", const: true } } }
      }
    }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const actor = await admin(request);
        const { projectId } = request.params;
        await authorizeProject(pool, actor, projectId, "project:admin");
        const stagingUrl = httpsUrl(request.body.stagingUrl);
        await registry.activate(actor.organizationId, projectId, stagingUrl,
          (client) => audit(client, actor, request, "PROJECT_ACTIVATED", projectId, { stagingUrl }));
        return reply.code(200).send({ status: "ACTIVE" });
      } catch (error) {
        return fail(reply, error);
      }
    });
}
