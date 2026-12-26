import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser, type ProjectPermission } from "@jev/auth";
import { SECRET_PATTERN } from "@jev/execution-plan";
import { requireAuthenticatedUser } from "./auth.js";
import { REAL_ORDER } from "./dashboard.js";

// PLT-043. Review surfaces over versioned artifacts and the documentation impact of each task. Document
// content lives in migration 0051; plans and evidence are read from their own immutable tables. All content
// is untrusted text: it is stored and returned as it is, never rendered.

type Db = Pick<PoolClient, "query">;
/** shortcut: newest only, no pagination. Page the list when a project outgrows it. */
const LIST_LIMIT = 200;

class ArtifactError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

const sha256 = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");

interface Source {
  kind: "PRD" | "SPEC" | "ROADMAP" | "ADR" | "PLAN" | "EVIDENCE";
  title: string;
  revisions: Array<{ revision: number; createdAt: Date; author: string | null; content: string }>;
}

/** The artifact as this project has it, revisions oldest first; anything else is not found. */
async function loadArtifact(db: Db, projectId: string, artifactId: string): Promise<Source> {
  const [type, id] = artifactId.split(":") as [string, string];
  if (type === "document") {
    const rows = (await db.query(
      `SELECT r.revision, r.kind, r.title, r.content, r.created_at, u.display_name FROM artifact_revisions r
         JOIN users u ON u.id = r.created_by WHERE r.project_id = $1 AND r.document_id = $2 ORDER BY r.revision`,
      [projectId, id])).rows;
    if (rows.length) {
      return { kind: rows.at(-1).kind, title: rows.at(-1).title, revisions: rows.map((row) =>
        ({ revision: row.revision, createdAt: row.created_at, author: row.display_name, content: row.content })) };
    }
  } else if (type === "plan") {
    const rows = (await db.query(
      `SELECT b.revision, b.document, b.created_by, b.created_at, t.title FROM execution_blueprints b
         JOIN tasks t ON t.id = b.task_id WHERE t.project_id = $1 AND b.blueprint_id = $2 ORDER BY b.revision`,
      [projectId, id])).rows;
    if (rows.length) {
      return { kind: "PLAN", title: `Plan: ${rows[0].title}`, revisions: rows.map((row) =>
        ({ revision: row.revision, createdAt: row.created_at, author: row.created_by, content: JSON.stringify(row.document, null, 2) })) };
    }
  } else {
    // Each finished verification of the task is one revision; migration 0039 makes them immutable.
    const rows = (await db.query(
      `SELECT r.head_sha, r.model, r.finished_at, r.metadata, t.title FROM task_runs r JOIN tasks t ON t.id = r.task_id
        WHERE t.project_id = $1 AND t.id = $2 AND r.head_sha IS NOT NULL AND r.finished_at IS NOT NULL
          AND r.status = 'SUCCEEDED' ORDER BY r.finished_at, r.id`, [projectId, id])).rows;
    if (rows.length) {
      return { kind: "EVIDENCE", title: `Evidencia: ${rows[0].title}`, revisions: rows.map((row, index) =>
        ({ revision: index + 1, createdAt: row.finished_at, author: row.model,
          content: JSON.stringify({ head_sha: row.head_sha, model: row.model, finished_at: row.finished_at, ...row.metadata }, null, 2) })) };
    }
  }
  throw new ArtifactError(404, "NOT_FOUND");
}

/** The revision a person says they are looking at, or a refusal. */
function exactRevision(source: Source, revision: number, hash: string) {
  const found = source.revisions.find((entry) => entry.revision === revision);
  if (!found) throw new ArtifactError(404, "REVISION_NOT_FOUND");
  if (sha256(found.content) !== hash) throw new ArtifactError(409, "REVISION_STALE");
  return found;
}

/** NOT_EVALUATED is not "no impact": nothing was recorded, and nothing blocks. */
export async function documentationState(db: Pick<Pool, "query">, taskId: string): Promise<string> {
  return (await db.query(`SELECT ${TASK_STATE} AS state FROM tasks t WHERE t.id = $1`, [taskId])).rows[0].state;
}
const TASK_STATE = `(SELECT CASE
    WHEN count(*) = 0 THEN 'NOT_EVALUATED'
    WHEN count(*) FILTER (WHERE i.severity = 'CRITICAL' AND x.impact_id IS NULL) > 0 THEN 'BLOCKING'
    WHEN count(*) FILTER (WHERE x.impact_id IS NULL AND i.document -> 'required_updates' || (i.document -> 'drift_findings') <> '[]'::jsonb) > 0
      THEN 'PENDING'
    ELSE 'EVALUATED' END
  FROM documentation_impacts i LEFT JOIN documentation_impact_resolutions x ON x.impact_id = i.id WHERE i.task_id = t.id)`;

async function transaction<T>(pool: Pool, begin: string, run: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query(begin);
    const result = await run(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

async function audit(db: Db, actor: AuthenticatedUser, projectId: string, action: string, targetType: string,
  targetId: string, metadata: object = {}) {
  await db.query(
    `INSERT INTO audit_events (organization_id, project_id, actor_type, actor_id, action, target_type, target_id, result, evidence)
     VALUES ($1, $2, 'USER', $3, $4, $5, $6, 'SUCCESS', $7::jsonb)`,
    [actor.organizationId, projectId, actor.id, action, targetType, targetId, JSON.stringify(metadata)]);
}

function assertSafeText(values: string[]): void {
  if (values.some((value) => !value.trim() || value.includes("\u0000"))) throw new ArtifactError(400, "INVALID_INPUT");
  if (values.some((value) => SECRET_PATTERN.test(value))) throw new ArtifactError(400, "CREDENTIAL_REJECTED");
}

const may = (db: Db, actor: AuthenticatedUser, projectId: string, permission: ProjectPermission) =>
  authorizeProject(db, actor, projectId, permission).then(() => true, (error: unknown) => {
    if (error instanceof AuthError) return false;
    throw error;
  });

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof AuthError) {
    const status = error.code === "UNAUTHENTICATED" || error.code === "INVALID_CREDENTIALS" ? 401 : 403;
    return reply.code(status).send({ error: error.code });
  }
  if (error instanceof ArtifactError) return reply.code(error.status).send({ error: error.code });
  // A concurrent request wrote the same revision, decision or resolution first.
  if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "CONFLICT" });
  reply.log.error(error);
  return reply.code(500).send({ error: "INTERNAL_ERROR" });
}

const uuid = { type: "string", format: "uuid" } as const;
const artifactIdPattern = "^(document|plan|evidence):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const object = (required: string[], properties: Record<string, object>) =>
  ({ type: "object", additionalProperties: false, required, properties }) as const;
const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength }) as const;
const textList = { type: "array", maxItems: 50, items: text(2000) } as const;
const uniqueList = { ...textList, uniqueItems: true } as const;
const revision = { type: "integer", minimum: 1, maximum: 1_000_000 } as const;
const hash = { type: "string", pattern: "^[a-f0-9]{64}$" } as const;
const IMPACT_LISTS = ["affected_artifacts", "required_updates", "optional_updates", "no_change_rationale", "trace_links", "drift_findings"] as const;

interface Request {
  Params: { projectId: string; artifactId: string; commentId: string; impactId: string };
  Querystring: { revision?: number };
  Body: Record<string, any>;
}

export function registerArtifactRoutes(app: FastifyInstance, pool: Pool): void {
  /** A project the actor cannot see is a 404; seeing it without the permission is a 403. CLIENT as in other reviews. */
  async function authorize(db: Db, actor: AuthenticatedUser, projectId: string, permission: ProjectPermission) {
    if (actor.role === "CLIENT") throw new AuthError("FORBIDDEN");
    if (!await may(db, actor, projectId, "project:read")) throw new ArtifactError(404, "NOT_FOUND");
    await authorizeProject(db, actor, projectId, permission);
  }

  function route(
    method: "GET" | "POST", url: string, schema: Record<string, object>,
    run: (actor: AuthenticatedUser, request: FastifyRequest<Request>) => Promise<object>
  ): void {
    app.route<Request>({
      method, url: `/projects/:projectId${url}`,
      schema: { params: { type: "object", required: ["projectId"], properties: {
        projectId: uuid, artifactId: { type: "string", pattern: artifactIdPattern }, commentId: uuid, impactId: uuid
      } }, ...schema },
      handler: async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        try {
          const actor = await requireAuthenticatedUser(pool, request);
          return reply.code(method === "POST" ? 201 : 200).send(await run(actor, request));
        } catch (error) {
          return fail(reply, error);
        }
      }
    });
  }

  /** Authorized, then serialized per project, also against approval and merge. */
  const write = <T>(actor: AuthenticatedUser, projectId: string, permission: ProjectPermission,
    run: (db: PoolClient) => Promise<T>) => transaction(pool, "BEGIN", async (db) => {
    await authorize(db, actor, projectId, permission);
    await db.query("SELECT jev_lock_project_scope($1::uuid)", [projectId]);
    return run(db);
  });
  /** Plans carry internal text: like the blueprint routes, they need project:write. */
  const permissionFor = (artifactId: string): ProjectPermission => artifactId.startsWith("plan:") ? "project:write" : "project:read";

  route("GET", "/artifacts", {}, async (actor, { params: { projectId } }) =>
    transaction(pool, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", async (db) => {
      await authorize(db, actor, projectId, "project:read");
      const canWrite = await may(db, actor, projectId, "project:write");
      const artifacts = (await db.query(
        `WITH sources AS (
           (SELECT DISTINCT ON (document_id) 'document:' || document_id AS id, kind, title, revision, created_at AS "updatedAt"
              FROM artifact_revisions WHERE project_id = $1 ORDER BY document_id, revision DESC)
           UNION ALL
           (SELECT DISTINCT ON (b.blueprint_id) 'plan:' || b.blueprint_id, 'PLAN', 'Plan: ' || t.title, b.revision, b.created_at
              FROM execution_blueprints b JOIN tasks t ON t.id = b.task_id
             WHERE t.project_id = $1 AND $2::boolean ORDER BY b.blueprint_id, b.revision DESC)
           UNION ALL
           (SELECT 'evidence:' || t.id, 'EVIDENCE', 'Evidencia: ' || t.title, count(*)::int, max(r.finished_at)
              FROM task_runs r JOIN tasks t ON t.id = r.task_id
             WHERE t.project_id = $1 AND r.head_sha IS NOT NULL AND r.finished_at IS NOT NULL AND r.status = 'SUCCEEDED'
             GROUP BY t.id)
         )
         SELECT s.id AS artifact_id, s.kind, s.title, s.revision, s."updatedAt",
                d.decision, d.revision AS "decisionRevision",
                (SELECT count(*)::int FROM artifact_comments c WHERE c.project_id = $1 AND c.artifact_id = s.id
                    AND c.resolves_id IS NULL
                    AND NOT EXISTS (SELECT 1 FROM artifact_comments x WHERE x.resolves_id = c.id)) AS "unresolvedComments"
           FROM sources s
           LEFT JOIN LATERAL (SELECT decision, revision FROM artifact_decisions
                 WHERE project_id = $1 AND artifact_id = s.id ORDER BY revision DESC LIMIT 1) d ON true
          ORDER BY s."updatedAt" DESC, s.id LIMIT ${LIST_LIMIT}`, [projectId, canWrite])).rows
        .map(({ decision, decisionRevision, ...row }) => ({ ...row, decision: decision ?? "PENDING",
          // A newer revision leaves the decision behind: it approved something else.
          stale: decision !== null && decisionRevision < row.revision, decisionRevision }));
      const impacts = (await db.query(
        `SELECT i.id AS impact_id, i.task_id AS "taskId", t.title AS "taskTitle", i.severity, i.document,
                i.created_at AS "createdAt", u.display_name AS "createdBy",
                x.outcome, x.reason, x.created_at AS "resolvedAt", v.display_name AS "resolvedBy"
           FROM documentation_impacts i JOIN tasks t ON t.id = i.task_id JOIN users u ON u.id = i.created_by
           LEFT JOIN documentation_impact_resolutions x ON x.impact_id = i.id LEFT JOIN users v ON v.id = x.resolved_by
          WHERE i.project_id = $1
          ORDER BY (x.impact_id IS NULL AND i.severity = 'CRITICAL') DESC, i.created_at DESC, i.id LIMIT ${LIST_LIMIT}`,
        [projectId])).rows
        .map((row) => ({ ...row, blocking: row.outcome === null && row.severity === "CRITICAL" }));
      const tasks = (await db.query(
        `SELECT t.id, t.title, t.status, ${TASK_STATE} AS documentation
           FROM tasks t LEFT JOIN orders o ON o.id = t.order_id
          WHERE t.project_id = $1 AND (o.id IS NULL OR ${REAL_ORDER})
          ORDER BY t.updated_at DESC, t.id LIMIT ${LIST_LIMIT}`, [projectId])).rows;
      const project = (await db.query("SELECT name FROM projects WHERE id = $1", [projectId])).rows[0];
      return { project: project.name, canWrite, canDecide: await may(db, actor, projectId, "project:admin"), artifacts, impacts, tasks };
    }));

  route("GET", "/artifacts/:artifactId", { querystring: object([], { revision }) },
    async (actor, { params: { projectId, artifactId }, query }) =>
      transaction(pool, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", async (db) => {
        await authorize(db, actor, projectId, permissionFor(artifactId));
        const source = await loadArtifact(db, projectId, artifactId);
        const latest = source.revisions.at(-1)!;
        const shown = query.revision === undefined ? latest : source.revisions.find((entry) => entry.revision === query.revision);
        if (!shown) throw new ArtifactError(404, "REVISION_NOT_FOUND");
        const hashes = new Map(source.revisions.map((entry) => [entry.revision, sha256(entry.content)]));
        const comments = (await db.query(
          `SELECT c.id AS comment_id, c.revision, c.selector, c.body AS text, u.display_name AS author, c.created_at AS "createdAt",
                  x.body AS resolution, v.display_name AS "resolvedBy"
             FROM artifact_comments c JOIN users u ON u.id = c.author_id
             LEFT JOIN artifact_comments x ON x.resolves_id = c.id LEFT JOIN users v ON v.id = x.author_id
            WHERE c.project_id = $1 AND c.artifact_id = $2 AND c.resolves_id IS NULL ORDER BY c.created_at, c.id`,
          [projectId, artifactId])).rows
          .map((row) => ({ ...row, status: row.resolution !== null ? "RESOLVED" : row.revision < latest.revision ? "SUPERSEDED" : "OPEN" }));
        const decisions = (await db.query(
          `SELECT d.revision, d.content_sha256, d.decision, d.reason, d.decided_by AS "decidedById",
                  u.display_name AS "decidedBy", d.created_at AS "createdAt"
             FROM artifact_decisions d JOIN users u ON u.id = d.decided_by
            WHERE d.project_id = $1 AND d.artifact_id = $2 ORDER BY d.revision DESC`, [projectId, artifactId])).rows
          .map(({ content_sha256, ...row }) => ({ ...row,
            stale: row.revision < latest.revision || content_sha256 !== hashes.get(row.revision) }));
        const current = decisions.find((entry) => entry.revision === shown.revision);
        return {
          artifact: { artifact_id: artifactId, kind: source.kind, title: source.title, latestRevision: latest.revision },
          canWrite: await may(db, actor, projectId, "project:write"),
          canDecide: await may(db, actor, projectId, "project:admin"),
          revisions: source.revisions.map(({ content: _content, ...entry }) => entry),
          revision: shown.revision, content: shown.content, content_sha256: hashes.get(shown.revision),
          // Exactly the shape of Foundation's artifact-review schema.
          review: {
            artifact_id: artifactId, revision: shown.revision,
            comments: comments.filter((entry) => entry.revision === shown.revision)
              .map(({ comment_id, selector, text: body, status }) => ({ comment_id, selector, text: body, status })),
            decision: current?.decision ?? "PENDING", decided_by: current?.decidedById ?? null,
            // The requested changes must arrive as the next revision; this one is never rewritten.
            resulting_revision: current?.decision === "REQUEST_CHANGES" ? shown.revision + 1 : null
          },
          comments, decisions
        };
      }));

  const content = { type: "string", minLength: 1, maxLength: 200_000 } as const;

  route("POST", "/documents",
    { body: object(["kind", "title", "content"], { kind: { enum: ["PRD", "SPEC", "ROADMAP", "ADR"] }, title: text(200), content }) },
    async (actor, { params: { projectId }, body }) => {
      assertSafeText([body.title, body.content]);
      return write(actor, projectId, "project:write", async (db) => {
        const id = randomUUID();
        await db.query(
          `INSERT INTO artifact_revisions (organization_id, project_id, document_id, revision, kind, title, content, content_sha256, created_by)
           VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8)`,
          [actor.organizationId, projectId, id, body.kind, body.title, body.content, sha256(body.content), actor.id]);
        await audit(db, actor, projectId, "artifact.document_created", "artifact", id, { revision: 1, sha256: sha256(body.content) });
        return { artifact_id: `document:${id}`, revision: 1 };
      });
    });

  route("POST", "/artifacts/:artifactId/revisions",
    { body: object(["baseRevision", "content"], { baseRevision: revision, title: text(200), content }) },
    async (actor, { params: { projectId, artifactId }, body }) => {
      assertSafeText([body.content, ...(body.title === undefined ? [] : [body.title])]);
      return write(actor, projectId, "project:write", async (db) => {
        const source = await loadArtifact(db, projectId, artifactId);
        // Plans and evidence are versioned where they are produced.
        if (!artifactId.startsWith("document:")) throw new ArtifactError(409, "READ_ONLY_ARTIFACT");
        const latest = source.revisions.at(-1)!;
        if (latest.revision !== body.baseRevision) throw new ArtifactError(409, "REVISION_STALE");
        const title = body.title ?? source.title;
        if (latest.content === body.content && source.title === title) throw new ArtifactError(409, "NO_CHANGES");
        const next = latest.revision + 1;
        await db.query(
          `INSERT INTO artifact_revisions (organization_id, project_id, document_id, revision, kind, title, content, content_sha256, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [actor.organizationId, projectId, artifactId.split(":")[1], next, source.kind, title, body.content,
            sha256(body.content), actor.id]);
        await audit(db, actor, projectId, "artifact.revision_created", "artifact", artifactId.split(":")[1]!,
          { revision: next, sha256: sha256(body.content) });
        return { artifact_id: artifactId, revision: next };
      });
    });

  const insertComment = async (db: PoolClient, actor: AuthenticatedUser, projectId: string, artifactId: string,
    comment: { revision: number; sha256: string; selector: string; text: string; resolves?: string }) => {
    const id = (await db.query(
      `INSERT INTO artifact_comments (organization_id, project_id, artifact_id, revision, content_sha256, selector, body,
         resolves_id, author_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [actor.organizationId, projectId, artifactId, comment.revision, comment.sha256, comment.selector, comment.text,
        comment.resolves ?? null, actor.id])).rows[0].id as string;
    await audit(db, actor, projectId, comment.resolves ? "artifact.comment_resolved" : "artifact.commented",
      "artifact_comment", id, { artifactId, revision: comment.revision });
    return { comment_id: id };
  };

  route("POST", "/artifacts/:artifactId/comments",
    { body: object(["revision", "sha256", "selector", "text"], { revision, sha256: hash, selector: text(500), text: text(5000) }) },
    async (actor, { params: { projectId, artifactId }, body }) => {
      assertSafeText([body.selector, body.text]);
      return write(actor, projectId, "project:write", async (db) => {
        const found = exactRevision(await loadArtifact(db, projectId, artifactId), body.revision, body.sha256);
        // The selector is a literal fragment of that revision.
        if (!found.content.includes(body.selector)) throw new ArtifactError(400, "SELECTOR_NOT_FOUND");
        return insertComment(db, actor, projectId, artifactId, body as Parameters<typeof insertComment>[4]);
      });
    });

  route("POST", "/artifacts/:artifactId/comments/:commentId/resolution",
    { body: object(["text"], { text: text(5000) }) },
    async (actor, { params: { projectId, artifactId, commentId }, body }) => {
      assertSafeText([body.text]);
      return write(actor, projectId, "project:write", async (db) => {
        const target = (await db.query(
          `SELECT revision, content_sha256 AS sha256, selector FROM artifact_comments
            WHERE project_id = $1 AND artifact_id = $2 AND id = $3 AND resolves_id IS NULL`,
          [projectId, artifactId, commentId])).rows[0];
        if (!target) throw new ArtifactError(404, "NOT_FOUND");
        return insertComment(db, actor, projectId, artifactId, { ...target, text: body.text, resolves: commentId });
      });
    });

  // Only a person has a session: no runner or agent route reaches this, and nothing decides on its own.
  route("POST", "/artifacts/:artifactId/decisions",
    { body: object(["revision", "sha256", "decision"], {
      revision, sha256: hash, decision: { enum: ["APPROVE", "REQUEST_CHANGES", "REJECT"] }, reason: { type: "string", maxLength: 5000 }
    }) },
    async (actor, { params: { projectId, artifactId }, body }) => {
      const reason: string = body.reason?.trim() ?? "";
      if (reason) assertSafeText([reason]);
      else if (body.decision !== "APPROVE") throw new ArtifactError(400, "REASON_REQUIRED");
      return write(actor, projectId, "project:admin", async (db) => {
        const source = await loadArtifact(db, projectId, artifactId);
        exactRevision(source, body.revision, body.sha256);
        if (source.revisions.at(-1)!.revision !== body.revision) throw new ArtifactError(409, "REVISION_STALE");
        const inserted = await db.query(
          `INSERT INTO artifact_decisions (organization_id, project_id, artifact_id, revision, content_sha256, decision, reason, decided_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (project_id, artifact_id, revision) DO NOTHING RETURNING id`,
          [actor.organizationId, projectId, artifactId, body.revision, body.sha256, body.decision, reason, actor.id]);
        if (!inserted.rows.length) throw new ArtifactError(409, "ALREADY_DECIDED");
        await audit(db, actor, projectId, "artifact.decided", "artifact_decision", inserted.rows[0].id,
          { artifactId, revision: body.revision, sha256: body.sha256, decision: body.decision });
        return { decision: body.decision, revision: body.revision };
      });
    });

  route("POST", "/documentation-impacts",
    { body: object(["taskId", "severity", ...IMPACT_LISTS], {
      taskId: uuid, severity: { enum: ["CRITICAL", "NON_CRITICAL"] }, affected_artifacts: uniqueList, required_updates: uniqueList,
      optional_updates: uniqueList, no_change_rationale: textList, trace_links: uniqueList, drift_findings: textList
    }) },
    async (actor, { params: { projectId }, body }) => {
      assertSafeText(IMPACT_LISTS.flatMap((name) => body[name] as string[]));
      // Living-document rules: an impact without updates says why, and a critical one names what is wrong.
      if (!body.required_updates.length && !body.optional_updates.length && !body.no_change_rationale.length) {
        throw new ArtifactError(400, "RATIONALE_REQUIRED");
      }
      if (body.severity === "CRITICAL" && !body.required_updates.length && !body.drift_findings.length) {
        throw new ArtifactError(400, "CRITICAL_WITHOUT_FINDINGS");
      }
      return write(actor, projectId, "project:write", async (db) => {
        const task = (await db.query("SELECT id FROM tasks WHERE project_id = $1 AND id = $2", [projectId, body.taskId])).rows[0];
        if (!task) throw new ArtifactError(404, "NOT_FOUND");
        const document = { change_id: task.id, ...Object.fromEntries(IMPACT_LISTS.map((name) => [name, body[name]])) };
        const id = (await db.query(
          `INSERT INTO documentation_impacts (organization_id, project_id, task_id, severity, document, created_by)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING id`,
          [actor.organizationId, projectId, task.id, body.severity, JSON.stringify(document), actor.id])).rows[0].id;
        await audit(db, actor, projectId, "documentation.impact_recorded", "documentation_impact", id,
          { taskId: task.id, severity: body.severity });
        return { impact_id: id };
      });
    });

  route("POST", "/documentation-impacts/:impactId/resolution",
    { body: object(["outcome", "reason"], { outcome: { enum: ["RESOLVED", "ACCEPTED"] }, reason: text(5000) }) },
    async (actor, { params: { projectId, impactId }, body }) => {
      assertSafeText([body.reason]);
      return write(actor, projectId, "project:admin", async (db) => {
        const impact = (await db.query("SELECT task_id FROM documentation_impacts WHERE project_id = $1 AND id = $2",
          [projectId, impactId])).rows[0];
        if (!impact) throw new ArtifactError(404, "NOT_FOUND");
        const inserted = await db.query(
          `INSERT INTO documentation_impact_resolutions (impact_id, outcome, reason, resolved_by) VALUES ($1, $2, $3, $4)
           ON CONFLICT (impact_id) DO NOTHING RETURNING impact_id`, [impactId, body.outcome, body.reason, actor.id]);
        if (!inserted.rows.length) throw new ArtifactError(409, "ALREADY_RESOLVED");
        await audit(db, actor, projectId, "documentation.impact_resolved", "documentation_impact", impactId,
          { taskId: impact.task_id, outcome: body.outcome });
        return { impact_id: impactId, outcome: body.outcome };
      });
    });
}
