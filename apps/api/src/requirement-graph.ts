import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser, type ProjectPermission } from "@jev/auth";
import { SECRET_PATTERN } from "@jev/execution-plan";
import { requireAuthenticatedUser } from "./auth.js";

// PLT-044. Stored: document nodes, their edges and decisions (migration 0045). Everything else is
// derived from the canonical tables on each read. What cannot be related with certainty is MISSING.

/** A graph that does not fit is refused: a cut one would show traces as missing that exist. */
const MAX_ROWS = 5000;

type NodeType = "BUSINESS_GOAL" | "PRD_CAPABILITY" | "SPEC_REQUIREMENT" | "ADR" | "ROADMAP_PHASE"
  | "TASK" | "CODE" | "TEST" | "EVIDENCE" | "RELEASE";
type State = "FAILED" | "MISSING" | "UNVERIFIED" | "VERIFIED" | "PRESENT";
interface Node { id: string; type: NodeType; label: string; state: State; taskId?: string }
interface Edge { from: string; to: string; relation: string }
interface Graph { nodes: Map<string, Node>; edges: Edge[] }

class GraphError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

async function rows(db: PoolClient, sql: string, values: unknown[]): Promise<any[]> {
  const found = (await db.query(`${sql} LIMIT ${MAX_ROWS + 1}`, values)).rows;
  if (found.length > MAX_ROWS) throw new GraphError(422, "GRAPH_TOO_LARGE");
  return found;
}

/** `requirementIds` limits the requirements and what is derived from them; null means the whole project. */
async function loadGraph(db: PoolClient, projectId: string, requirementIds: string[] | null): Promise<Graph> {
  const graph: Graph = { nodes: new Map(), edges: [] };
  const add = (node: Node) => graph.nodes.set(node.id, node);
  const link = (from: string, relation: string, to: string) => graph.edges.push({ from, to, relation });

  for (const row of await rows(db,
    "SELECT id, node_type, label FROM requirement_graph_nodes WHERE project_id = $1 ORDER BY created_at, id", [projectId])) {
    add({ id: row.id, type: row.node_type, label: row.label, state: "PRESENT" });
  }
  for (const row of await rows(db,
    `SELECT id, requirement_key, title FROM requirements
      WHERE project_id = $1 AND ($2::uuid[] IS NULL OR id = ANY($2)) ORDER BY requirement_key`, [projectId, requirementIds])) {
    add({ id: row.id, type: "SPEC_REQUIREMENT", label: `${row.requirement_key}: ${row.title}`, state: "PRESENT" });
  }
  for (const row of await rows(db,
    `SELECT relation, COALESCE(from_node_id, from_requirement_id) AS from_id, COALESCE(to_node_id, to_requirement_id) AS to_id
       FROM requirement_graph_edges WHERE project_id = $1 ORDER BY created_at, id`, [projectId])) {
    if (graph.nodes.has(row.from_id) && graph.nodes.has(row.to_id)) link(row.from_id, row.relation, row.to_id);
  }

  const taskIds: string[] = [];
  for (const row of await rows(db,
    `SELECT t.id, t.title, r.requirement_id FROM task_requirements r JOIN tasks t ON t.id = r.task_id
      WHERE t.project_id = $1 AND t.status NOT IN ('REJECTED', 'CANCELLED') AND ($2::uuid[] IS NULL OR r.requirement_id = ANY($2))
      ORDER BY t.created_at, t.id`, [projectId, requirementIds])) {
    if (!graph.nodes.has(row.id)) {
      taskIds.push(row.id);
      add({ id: row.id, type: "TASK", label: row.title, state: "PRESENT" });
    }
    if (graph.nodes.has(row.requirement_id)) link(row.id, "IMPLEMENTS", row.requirement_id);
  }

  const codeId = (taskId: string, sha: string) => `code:${taskId}:${sha}`;
  /** Newest published commit of each task, "" while unconfirmed: a verification of another head is stale. */
  const head = new Map<string, string>();
  const unordered = new Set<string>();
  for (const row of await rows(db,
    `SELECT task_id, action, status, result #>> '{commit,sha}' AS sha, command_id FROM github_operations
      WHERE project_id = $1 AND task_id = ANY($2) AND action IN ('GITHUB_COMMIT_FILES', 'GITHUB_WRITE_FILE')
        AND status <> 'FAILED' ORDER BY created_at, command_id`, [projectId, taskIds])) {
    // PENDING or UNKNOWN: something may be on the branch, but no SHA is confirmed.
    const id = row.sha ? codeId(row.task_id, row.sha) : `code:${row.task_id}:op:${row.command_id}`;
    add({ id, type: "CODE", label: row.sha ? `commit ${row.sha}` : "unconfirmed publication",
      state: row.status === "SUCCESS" ? "PRESENT" : "UNVERIFIED", taskId: row.task_id });
    // COMMIT_FILES names its predecessor, so reservation order is commit order. A WRITE_FILE retried later keeps
    // its first date: next to any other publication, nothing says which one is the head.
    if (row.action === "GITHUB_WRITE_FILE") unordered.add(row.task_id);
    head.set(row.task_id, head.has(row.task_id) && unordered.has(row.task_id) ? "" : row.sha ?? "");
  }
  for (const node of [...graph.nodes.values()]) if (node.type === "CODE") link(node.id, "IMPLEMENTS", node.taskId!);
  const target = (taskId: string, sha: string) => graph.nodes.has(codeId(taskId, sha)) ? codeId(taskId, sha) : taskId;

  // The newest verification of each task; a CANCELLED one ended without a verdict and replaces nothing.
  for (const run of await rows(db,
    `SELECT DISTINCT ON (task_id) id, task_id, status, head_sha, metadata FROM task_runs
      WHERE task_id = ANY($1) AND head_sha IS NOT NULL AND status <> 'CANCELLED'
      ORDER BY task_id, created_at DESC, id DESC`, [taskIds])) {
    const stale = head.has(run.task_id) && head.get(run.task_id) !== run.head_sha;
    const state = (passed: boolean | null): State => stale || passed === null ? "UNVERIFIED" : passed ? "VERIFIED" : "FAILED";
    const under = target(run.task_id, run.head_sha);
    const tests: string[] = [];
    for (const item of Array.isArray(run.metadata.evidence) ? run.metadata.evidence : []) {
      if (!["TEST", "E2E"].includes(item?.type) || !["PASS", "FAIL", "ABSENT"].includes(item.result)) continue;
      const id = `test:${run.id}:${item.id}`;
      add({ id, type: "TEST", label: `${item.type} ${item.id}`,
        // Required but never run: the tests that did pass do not cover it.
        state: item.result === "ABSENT" ? "MISSING" : state(item.result === "PASS"), taskId: run.task_id });
      link(id, "VERIFIES", under);
      tests.push(id);
    }
    const id = `evidence:${run.id}`;
    const verdict = run.status === "SUCCEEDED" ? run.metadata.verdict : null;
    add({ id, type: "EVIDENCE", label: `verification of ${run.head_sha}`,
      state: state(verdict === "PASSED" ? true : verdict === "REJECTED" ? false : null), taskId: run.task_id });
    for (const to of tests.length ? tests : [under]) link(id, "EVIDENCES", to);
  }

  // A release is a production deployment; the newest one of each task decides.
  for (const row of await rows(db,
    `SELECT DISTINCT ON (d.task_id) d.id, d.task_id, d.revision, d.status FROM deployments d
       JOIN environments e ON e.id = d.environment_id AND e.kind = 'production'
      WHERE d.project_id = $1 AND d.task_id = ANY($2) ORDER BY d.task_id, d.insertion_seq DESC`, [projectId, taskIds])) {
    const id = `release:${row.id}`;
    const state: State = row.status === "VERIFIED" ? "VERIFIED"
      : ["FAILED", "REJECTED", "BLOCKED"].includes(row.status) ? "FAILED" : "UNVERIFIED";
    add({ id, type: "RELEASE", label: `deployment of ${row.revision}`, state, taskId: row.task_id });
    link(id, "RELEASES", target(row.task_id, row.revision));
  }
  return graph;
}

const FILTERS = ["VERIFIED", "UNVERIFIED", "MISSING", "FAILED"] as const;
const ORDER: State[] = ["FAILED", "MISSING", "UNVERIFIED", "VERIFIED", "PRESENT"];
const worst = (states: State[]): State => ORDER.find((state) => states.includes(state)) ?? "MISSING";

/**
 * Which links of Goal -> ... -> Release each requirement has, and in what state. The graph is indexed
 * once: a state filter traces every requirement of the project.
 */
function tracer(graph: Graph) {
  const into = new Map<string, string[]>();
  const out = new Map<string, string[]>();
  const derivedNodes = new Map<string, Node[]>();
  const push = <T>(map: Map<string, T[]>, key: string, value: T) => {
    const list = map.get(key);
    if (list) list.push(value); else map.set(key, [value]);
  };
  for (const { from, to, relation } of graph.edges) {
    push(into, `${relation}:${to}`, from);
    push(out, `${relation}:${from}`, to);
  }
  for (const node of graph.nodes.values()) if (node.taskId) push(derivedNodes, `${node.type}:${node.taskId}`, node);

  return (requirementId: string) => {
  const sources = (relation: string, to: string[], type: NodeType) => [...new Set(to
    .flatMap((id) => into.get(`${relation}:${id}`) ?? []).filter((id) => graph.nodes.get(id)!.type === type))];
  const refined = (from: string[]) => [...new Set(from.flatMap((id) => out.get(`REFINES:${id}`) ?? []))];
  const prd = refined([requirementId]);
  const goal = refined(prd);
  const adr = sources("DECIDES", [requirementId], "ADR");
  const roadmap = sources("PLANS", [requirementId, ...adr], "ROADMAP_PHASE");
  const task = sources("IMPLEMENTS", [requirementId], "TASK");

  const document = (nodeIds: string[]) => ({ status: (nodeIds.length ? "PRESENT" : "MISSING") as State, nodeIds });
  // Worst over the implementing tasks: one task without the link leaves the requirement without it.
  const derived = (type: NodeType) => {
    const perTask = task.map((taskId) => {
      const found = derivedNodes.get(`${type}:${taskId}`) ?? [];
      const states = found.map((node) => node.state);
      // One confirmed commit is enough for CODE; every test must pass for TEST.
      return { found, state: type === "CODE" && states.includes("PRESENT") ? "PRESENT" as State : worst(states) };
    });
    return { status: worst(perTask.map((entry) => entry.state)), nodeIds: perTask.flatMap((entry) => entry.found.map((node) => node.id)) };
  };

  const links = {
    goal: document(goal), prd: document(prd), spec: document([requirementId]), adr: document(adr),
    roadmap: document(roadmap), task: document(task), code: derived("CODE"), test: derived("TEST"),
    evidence: derived("EVIDENCE"), release: derived("RELEASE")
  };
  return {
    links,
    // What the matrix filters by. Documents and a release not made yet do not count against it.
    state: links.release.status === "FAILED" ? "FAILED" as State
      : worst([links.task.status, links.code.status, links.test.status, links.evidence.status]),
    missing: Object.entries(links).filter(([, entry]) => entry.status === "MISSING").map(([name]) => name),
    verification: worst([links.test.status, links.evidence.status]),
    // Nothing canonical says which test covers which acceptance criterion or requirement.
    criterionCoverage: "MISSING" as const
  };
  };
}

/**
 * Everything a change of `start` reaches. Cycle-safe: each node is visited once. Besides its dependants,
 * a phase or an ADR reaches what it plans or decides; one found along the way does not, or changing one
 * requirement would report every other requirement of its phase.
 */
function impact(graph: Graph, start: string, depth: number) {
  const dependants = new Map<string, string[]>();
  const governed = new Map<string, string[]>();
  for (const edge of graph.edges) {
    dependants.set(edge.to, [...(dependants.get(edge.to) ?? []), edge.from]);
    if (edge.relation === "DECIDES" || edge.relation === "PLANS") governed.set(edge.from, [...(governed.get(edge.from) ?? []), edge.to]);
  }
  const governing = new Set([start]);
  const reached = (id: string) => {
    const targets = governing.has(id) ? governed.get(id) ?? [] : [];
    for (const target of targets) governing.add(target);
    return [...targets, ...(dependants.get(id) ?? [])];
  };
  const seen = new Set([start]);
  const impacted: Array<{ id: string; type: NodeType; label: string; distance: number }> = [];
  let frontier = [start];
  for (let distance = 1; frontier.length && distance <= depth; distance++) {
    frontier = frontier.flatMap(reached).filter((id) => !seen.has(id) && seen.add(id));
    for (const id of frontier) {
      const { type, label } = graph.nodes.get(id)!;
      impacted.push({ id, type, label, distance });
    }
  }
  const truncated = frontier.some((id) => reached(id).some((next) => !seen.has(next)));
  return { nodeId: start, impacted, truncated };
}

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
const read = <T>(pool: Pool, run: (db: PoolClient) => Promise<T>) =>
  transaction(pool, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", run);

async function audit(db: PoolClient, actor: AuthenticatedUser, projectId: string, action: string, targetType: string, targetId: string) {
  await db.query(
    `INSERT INTO audit_events (organization_id, project_id, actor_type, actor_id, action, target_type, target_id, result)
     VALUES ($1, $2, 'USER', $3, $4, $5, $6, 'SUCCESS')`,
    [actor.organizationId, projectId, actor.id, action, targetType, targetId]);
}

function assertSafeText(values: string[]): void {
  if (values.some((value) => !value.trim() || value.includes("\u0000"))) throw new GraphError(400, "INVALID_INPUT");
  if (values.some((value) => SECRET_PATTERN.test(value))) throw new GraphError(400, "CREDENTIAL_REJECTED");
}

const DECISION = `d.id AS decision_id, d.topic, d.scope, d.actor_user_id AS actor, d.alternatives, d.selected, d.rationale,
  d.evidence, d.affected_artifacts, CASE WHEN d.supersedes_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(d.supersedes_id) END AS supersedes,
  CASE WHEN s.id IS NULL THEN d.status ELSE 'SUPERSEDED' END AS status, d.created_at AS "createdAt"`;

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof AuthError) {
    const status = error.code === "UNAUTHENTICATED" || error.code === "INVALID_CREDENTIALS" ? 401 : 403;
    return reply.code(status).send({ error: error.code });
  }
  if (error instanceof GraphError) return reply.code(error.status).send({ error: error.code });
  reply.log.error(error);
  return reply.code(500).send({ error: "INTERNAL_ERROR" });
}

const uuid = { type: "string", format: "uuid" } as const;
const object = (required: string[], properties: Record<string, object>) =>
  ({ type: "object", additionalProperties: false, required, properties }) as const;
const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength }) as const;
const textList = { type: "array", maxItems: 50, items: text(2000) } as const;
const limit = { type: "integer", minimum: 1, maximum: 100, default: 50 } as const;

interface Request {
  Params: { projectId: string; nodeId: string };
  Querystring: Record<string, any>;
  Body: Record<string, any>;
}

export function registerRequirementGraphRoutes(app: FastifyInstance, pool: Pool): void {
  function route(
    method: "GET" | "POST", url: string, permission: ProjectPermission, schema: Record<string, object>,
    run: (actor: AuthenticatedUser, request: FastifyRequest<Request>) => Promise<object>
  ): void {
    app.route<Request>({
      method, url: `/projects/:projectId${url}`,
      schema: { params: { type: "object", required: ["projectId"], properties: { projectId: uuid, nodeId: text(300) } }, ...schema },
      handler: async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        try {
          const actor = await requireAuthenticatedUser(pool, request);
          if (actor.role === "CLIENT") throw new AuthError("FORBIDDEN");
          await authorizeProject(pool, actor, request.params.projectId, permission);
          return reply.code(method === "POST" ? 201 : 200).send(await run(actor, request));
        } catch (error) {
          return fail(reply, error);
        }
      }
    });
  }

  route("GET", "/requirement-graph", "project:read", {}, async (_actor, { params }) => {
    const graph = await read(pool, (db) => loadGraph(db, params.projectId, null));
    // Exactly the shape of Foundation's requirement-graph schema.
    return { nodes: [...graph.nodes.values()].map(({ id, type, label }) => ({ id, type, label })), edges: graph.edges };
  });

  route("GET", "/requirement-graph/nodes/:nodeId/impact", "project:read",
    { querystring: object([], { depth: { type: "integer", minimum: 1, maximum: 20, default: 10 } }) },
    async (_actor, { params, query }) => {
      const graph = await read(pool, (db) => loadGraph(db, params.projectId, null));
      if (!graph.nodes.has(params.nodeId)) throw new GraphError(404, "NODE_NOT_FOUND");
      return impact(graph, params.nodeId, query.depth);
    });

  route("GET", "/requirement-trace", "project:read",
    { querystring: object([], { limit, after: text(1000), state: { enum: ["ALL", ...FILTERS] } }) },
    async (_actor, { params, query }) => read(pool, async (db) => {
      // With `state` the whole project is traced, so the filter and the counts never depend on the page.
      const whole = query.state !== undefined;
      const sql = `SELECT id, requirement_key AS key, title, ($2::text IS NULL OR requirement_key > $2) AS after
          FROM requirements WHERE project_id = $1`;
      const values = [params.projectId, query.after ?? null];
      const found = whole
        ? await rows(db, `${sql} ORDER BY requirement_key`, values)
        : (await db.query(`${sql} AND ($2::text IS NULL OR requirement_key > $2) ORDER BY requirement_key LIMIT $3`,
          [...values, query.limit + 1])).rows;
      const graph = await loadGraph(db, params.projectId, whole ? null : found.slice(0, query.limit).map((row) => row.id));
      const trace = tracer(graph);
      const traced = (whole ? found : found.slice(0, query.limit))
        .map(({ after, ...row }) => ({ after, entry: { ...row, ...trace(row.id) } }));
      const matching = whole
        ? traced.filter(({ after, entry }) => after && (query.state === "ALL" || entry.state === query.state))
        : traced;
      const requirements = matching.slice(0, query.limit).map(({ entry }) => entry);
      const more = whole ? matching.length > query.limit : found.length > query.limit;
      const linked = new Set(requirements.flatMap((entry) => Object.values(entry.links as Record<string, { nodeIds: string[] }>).flatMap((link) => link.nodeIds)));
      return {
        requirements,
        nodes: [...linked].map((id) => graph.nodes.get(id)!),
        nextCursor: more ? requirements.at(-1)!.key as string : null,
        ...(whole ? { counts: Object.fromEntries([["total", traced.length],
          ...FILTERS.map((state) => [state, traced.filter(({ entry }) => entry.state === state).length])]) } : {})
      };
    }));

  route("POST", "/requirement-graph/nodes", "project:write",
    {
      body: object(["type", "key", "label"], {
        type: { enum: ["BUSINESS_GOAL", "PRD_CAPABILITY", "ADR", "ROADMAP_PHASE"] }, key: text(100), label: text(500)
      })
    },
    async (actor, { params, body }) => {
      assertSafeText([body.key, body.label]);
      return transaction(pool, "BEGIN", async (db) => {
        const inserted = await db.query(
          `INSERT INTO requirement_graph_nodes (organization_id, project_id, node_type, node_key, label, created_by)
           VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (project_id, node_type, node_key) DO NOTHING
           RETURNING id, node_type AS type, label`,
          [actor.organizationId, params.projectId, body.type, body.key, body.label, actor.id]);
        if (!inserted.rows.length) throw new GraphError(409, "NODE_EXISTS");
        await audit(db, actor, params.projectId, "requirement_graph.node_created", "requirement_graph_node", inserted.rows[0].id);
        return { node: inserted.rows[0] };
      });
    });

  route("POST", "/requirement-graph/edges", "project:write",
    {
      body: object(["from", "to", "relation"],
        { from: uuid, to: uuid, relation: { enum: ["REFINES", "DECIDES", "PLANS", "DEPENDS_ON"] } })
    },
    async (actor, { params, body }) => transaction(pool, "BEGIN", async (db) => {
      const endpoint = async (id: string) => {
        const found = (await db.query(
          `SELECT node_type AS type, id AS node, NULL::uuid AS requirement FROM requirement_graph_nodes WHERE project_id = $1 AND id = $2
           UNION ALL SELECT 'SPEC_REQUIREMENT', NULL, id FROM requirements WHERE project_id = $1 AND id = $2`,
          [params.projectId, id])).rows[0];
        if (!found) throw new GraphError(404, "NODE_NOT_FOUND");
        return found as { type: string; node: string | null; requirement: string | null };
      };
      const from = await endpoint(body.from);
      const to = await endpoint(body.to);
      try {
        const inserted = await db.query(
          `INSERT INTO requirement_graph_edges (organization_id, project_id, relation, from_type, from_node_id,
             from_requirement_id, to_type, to_node_id, to_requirement_id, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
          [actor.organizationId, params.projectId, body.relation, from.type, from.node, from.requirement,
            to.type, to.node, to.requirement, actor.id]);
        await audit(db, actor, params.projectId, "requirement_graph.edge_created", "requirement_graph_edge", inserted.rows[0].id);
      } catch (error) {
        const { code } = error as { code?: string };
        if (code === "23505") throw new GraphError(409, "EDGE_EXISTS");
        if (code === "23514") throw new GraphError(400, "INVALID_RELATION");
        throw error;
      }
      return { edge: { from: body.from, to: body.to, relation: body.relation } };
    }));

  route("GET", "/decisions", "project:read",
    { querystring: object([], { current: { type: "boolean", default: true }, scope: text(200), limit, before: uuid }) },
    async (_actor, { params, query }) => {
      // In force: approved or locked, and nothing supersedes it.
      const found = (await pool.query(
        `SELECT ${DECISION} FROM decision_records d LEFT JOIN decision_records s ON s.supersedes_id = d.id
          WHERE d.project_id = $1 AND ($2::text IS NULL OR d.scope = $2)
            AND (NOT $3::boolean OR (s.id IS NULL AND d.status IN ('APPROVED', 'LOCKED')))
            AND ($4::uuid IS NULL OR (d.created_at, d.id) <
                 (SELECT c.created_at, c.id FROM decision_records c WHERE c.id = $4 AND c.project_id = $1))
          ORDER BY d.created_at DESC, d.id DESC LIMIT $5`,
        [params.projectId, query.scope ?? null, query.current, query.before ?? null, query.limit + 1])).rows;
      const decisions = found.slice(0, query.limit);
      return { decisions, nextCursor: found.length > query.limit ? decisions.at(-1)!.decision_id as string : null };
    });

  route("POST", "/decisions", "project:write",
    {
      body: object(["topic", "scope", "alternatives", "selected", "rationale", "evidence", "affected_artifacts", "status"], {
        topic: text(200), scope: text(200), alternatives: textList, selected: text(2000), rationale: text(10000),
        evidence: { ...textList, minItems: 1 }, affected_artifacts: { ...textList, uniqueItems: true },
        status: { enum: ["PROPOSED", "APPROVED", "REJECTED", "LOCKED"] },
        // shortcut: one superseded decision per record; a link table if merging several is ever needed.
        supersedes: { type: "array", maxItems: 1, items: uuid }
      })
    },
    async (actor, { params, body }) => {
      assertSafeText([body.topic, body.scope, body.selected, body.rationale,
        ...body.alternatives, ...body.evidence, ...body.affected_artifacts]);
      const supersedes: string | null = body.supersedes?.[0] ?? null;
      return transaction(pool, "BEGIN", async (db) => {
        let locked = body.status === "LOCKED";
        if (supersedes) {
          const old = (await db.query("SELECT scope, status FROM decision_records WHERE id = $1 AND project_id = $2",
            [supersedes, params.projectId])).rows[0];
          if (!old) throw new GraphError(404, "DECISION_NOT_FOUND");
          if (old.scope !== body.scope) throw new GraphError(409, "SCOPE_MISMATCH");
          if (["APPROVED", "LOCKED"].includes(old.status) && !["APPROVED", "LOCKED"].includes(body.status)) {
            throw new GraphError(409, "INVALID_SUPERSESSION");
          }
          locked ||= old.status === "LOCKED";
        }
        // Locking a decision, or reopening a locked one, needs supervision.
        if (locked) await authorizeProject(db, actor, params.projectId, "project:admin");
        let id: string;
        try {
          id = (await db.query(
            `INSERT INTO decision_records (organization_id, project_id, scope, topic, actor_user_id, alternatives,
               selected, rationale, evidence, affected_artifacts, status, supersedes_id)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10::jsonb, $11, $12) RETURNING id`,
            [actor.organizationId, params.projectId, body.scope, body.topic, actor.id, JSON.stringify(body.alternatives),
              body.selected, body.rationale, JSON.stringify(body.evidence), JSON.stringify(body.affected_artifacts),
              body.status, supersedes])).rows[0].id;
        } catch (error) {
          if ((error as { code?: string }).code === "23505") throw new GraphError(409, "ALREADY_SUPERSEDED");
          throw error;
        }
        await audit(db, actor, params.projectId, "decision.recorded", "decision_record", id);
        return { decision: (await db.query(
          `SELECT ${DECISION} FROM decision_records d LEFT JOIN decision_records s ON s.supersedes_id = d.id WHERE d.id = $1`,
          [id])).rows[0] };
      });
    });
}
