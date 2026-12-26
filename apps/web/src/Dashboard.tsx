import React, { FormEvent, useCallback, useEffect, useState } from "react";
import { api, ApiError } from "./api.js";
import { Blockers, type Blocker } from "./Adaptive.js";
import { CommandBox } from "./CommandBox.js";

// PLT-019. Renders the server read models (GET /dashboard, GET /notifications).
// No business state is computed here: counts, order and states come from the API.
interface Page<T> { total: number; items: T[] }
interface Task {
  id: string; projectId: string; projectName: string; title: string;
  status: string; risk: string; updatedAt: string;
}
export interface Policy {
  monthlyLimitChf: number | null; dailyLimitChf: number | null; taskLimitChf: number | null;
  warningThresholdPct: number;
}
interface Project {
  id: string; name: string; status: string; openOrders: number; runningTasks: number;
  problemTasks: number; pendingApprovals: number;
  budget: {
    state: string; policy: Policy | null; daySpentChf: number; dayReservedChf: number;
    monthSpentChf: number; monthReservedChf: number;
  };
}
interface DashboardData {
  generatedAt: string;
  canSetBudget: boolean;
  attention: { critical: number; warning: number; info: number };
  adaptive: Page<Blocker>;
  costs: { spentChf: number; reservedChf: number; foreignCurrencyEvents: number };
  projects: Page<Project> & { active: number; withoutBudget: number };
  orders: Page<{
    id: string; projectId: string; projectName: string; objective: string;
    status: string; priority: string; updatedAt: string;
  }> & { blocked: number };
  running: Page<Task>;
  problems: Page<Task> & { blocked: number; failed: number; changesRequested: number };
  approvals: Page<Task>;
  verified: Page<Task>;
  staging: Page<{
    id: string; projectId: string; projectName: string; taskId: string | null; environment: string;
    status: string; revision: string; url: string | null; createdAt: string;
  }> & { ready: number; failed: number };
}
interface Notification {
  id: string; projectId: string | null; taskId: string | null; kind: string; severity: string;
  target: { type: string; id: string | null }; title: string; createdAt: string;
}

const chf = new Intl.NumberFormat("de-CH", { style: "currency", currency: "CHF" });
const date = new Intl.DateTimeFormat("es-CH", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Zurich" });
export const money = (value: number) => chf.format(value);
export const when = (value: string) => date.format(new Date(value));

const STATUS: Record<string, string> = {
  ACTIVE: "Activo", SETUP: "En preparación", PAUSED: "En pausa", PLANNED: "Planificado", READY: "Listo",
  IN_PROGRESS: "En curso", RUNNING: "En ejecución", VERIFYING: "Verificando", VERIFIED: "Verificado",
  STAGING: "Desplegando en staging", AWAITING_HUMAN: "Espera aprobación", BLOCKED: "Bloqueado",
  FAILED: "Fallido", CHANGES_REQUESTED: "Cambios solicitados", REJECTED: "Rechazado", APPROVED: "Aprobado", DONE: "Terminado",
  COMPLETED: "Completado", CANCELLED: "Cancelado"
};
const KIND: Record<string, string> = {
  APPROVAL_REQUIRED: "Aprobación necesaria", STAGING_READY: "Staging listo para revisar",
  VERIFICATION_FAILED: "Verificación fallida", TASK_BLOCKED: "Tarea bloqueada",
  BUDGET_WARNING: "Aviso de presupuesto", BUDGET_HARD_STOP: "Presupuesto agotado",
  BUDGET_COST_ABOVE_BOUND: "Coste por encima de lo reservado", CRITICAL_FAILURE: "Fallo crítico"
};
// Fixed titles written by migration 0038; more specific than the kind.
const TITLE: Record<string, string> = {
  "Task failed": "Tarea fallida", "Staging deployment failed": "Despliegue de staging fallido",
  "GitHub operation failed": "Operación de GitHub fallida",
  "GitHub operation outcome unknown": "Operación de GitHub con resultado desconocido",
  "Background job failed": "Proceso interno fallido", "Agent run failed": "Encargo del agente fallido",
  "Step handoff refused": "Encargo rechazado por permisos",
  // Migration 0055.
  "Improvement canary started": "Canario de una mejora en marcha", "Improvement rolled back": "Canario revertido",
  "Improvement ready to promote": "Mejora lista para promover", "Improvement promotion recorded": "Promoción registrada"
};
// An automatic rollback is the only critical one: the canary failed.
const heading = (notice: Notification) => notice.title === "Improvement rolled back" && notice.kind === "CRITICAL_FAILURE"
  ? "Canario fallido y revertido" : TITLE[notice.title] ?? KIND[notice.kind] ?? notice.title;
const SEVERITY: Record<string, string> = { CRITICAL: "Crítico", WARNING: "Atención", INFO: "Información" };
export const BUDGET: Record<string, string> = {
  NO_POLICY: "Sin límite definido: la IA está bloqueada",
  BLOCKED_CURRENCY: "Bloqueado: hay costes en una moneda distinta de CHF",
  EXCEEDED: "Límite superado: la IA está bloqueada",
  WARNING: "Cerca del límite", OK: "Dentro del límite"
};
const tone = (state: string) =>
  ["CRITICAL", "BLOCKED", "FAILED", "EXCEEDED", "BLOCKED_CURRENCY", "NO_POLICY"].includes(state) ? "badge bad"
    : ["WARNING", "CHANGES_REQUESTED", "AWAITING_HUMAN", "MISSING", "UNVERIFIED"].includes(state) ? "badge warn"
      : ["OK", "READY", "VERIFIED", "APPROVED"].includes(state) ? "badge ok" : "badge";

export const Badge = ({ state, labels = STATUS }: { state: string; labels?: Record<string, string> }) =>
  <span className={tone(state)}>{labels[state] ?? state}</span>;

function Section<T extends { id: string }>({ id, title, page, empty, render }: {
  id: string; title: string; page: Page<T>; empty: string; render: (item: T) => React.ReactNode;
}) {
  return (
    <section className="panel" id={id} tabIndex={-1} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{title} <span className="muted">({page.total})</span></h2>
      {page.items.length === 0 ? <p className="muted">{empty}</p>
        : <ul className="rows">{page.items.map(render)}</ul>}
      {page.total > page.items.length
        ? <p className="muted small">Se muestran {page.items.length} de {page.total}.</p> : null}
    </section>
  );
}

export function BudgetForm({ project, onSaved }: {
  project: { id: string; name: string; budget: { policy: Policy | null } }; onSaved: () => Promise<void>;
}) {
  const policy = project.budget.policy;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const limit = (name: string) => values.get(name) === "" ? null : Number(values.get(name));
    const body = {
      monthlyLimitChf: limit("monthly"), dailyLimitChf: limit("daily"), taskLimitChf: limit("task"),
      warningThresholdPct: Number(values.get("threshold"))
    };
    if (body.monthlyLimitChf === null && body.dailyLimitChf === null && body.taskLimitChf === null) {
      setError("Indica al menos un límite.");
      return;
    }
    setBusy(true); setError("");
    try {
      await api(`/projects/${project.id}/budget`, { method: "PUT", body: JSON.stringify(body) });
      await onSaved();
    } catch (caught) {
      setError(caught instanceof ApiError && caught.status === 401
        ? "La sesión ha caducado. Vuelve a iniciar sesión."
        : "No se pudo guardar el límite. Revisa los importes e inténtalo de nuevo.");
      if (caught instanceof ApiError && caught.status === 401) await onSaved();
    } finally {
      setBusy(false);
    }
  }

  const field = (name: string, label: string, value: number | null | undefined) => (
    <label>{label}
      <input name={name} type="number" inputMode="decimal" min="0" max="99999999" step="any" defaultValue={value ?? ""} />
    </label>
  );
  return (
    <details>
      <summary>{policy ? "Cambiar límite" : "Definir límite"}<span className="sr-only"> de {project.name}</span></summary>
      <form className="budget-form" onSubmit={save}>
        <p className="muted small">Deja vacío el límite que no quieras aplicar.</p>
        {field("monthly", "Límite mensual (CHF)", policy?.monthlyLimitChf)}
        {field("daily", "Límite diario (CHF)", policy?.dailyLimitChf)}
        {field("task", "Límite por tarea (CHF)", policy?.taskLimitChf)}
        <label>Avisar al llegar al (%)
          <input name="threshold" type="number" min="1" max="100" required defaultValue={policy?.warningThresholdPct ?? 80} />
        </label>
        {error ? <p className="error" role="alert">{error}</p> : null}
        <button type="submit" className="primary" disabled={busy}>Guardar límite</button>
      </form>
    </details>
  );
}

function ProjectRow({ project, canSetBudget, reload }: {
  project: Project; canSetBudget: boolean; reload: () => Promise<void>;
}) {
  const { budget } = project;
  const limit = (value: number | null | undefined) => value == null ? "sin tope" : `límite ${money(value)}`;
  return (
    <li id={`project-${project.id}`} tabIndex={-1}>
      <div className="row-heading"><h3><a href={`#proyecto/${project.id}`}>{project.name}</a></h3><Badge state={project.status} /></div>
      <p className="small">
        Pedidos abiertos: {project.openOrders} · Tareas en marcha: {project.runningTasks} · Con problemas:{" "}
        {project.problemTasks} · Por aprobar: {project.pendingApprovals}
      </p>
      <p><Badge state={budget.state} labels={BUDGET} /></p>
      <p className="muted small">
        Mes: {money(budget.monthSpentChf)} gastado, {money(budget.monthReservedChf)} reservado
        {budget.policy ? ` · ${limit(budget.policy.monthlyLimitChf)}` : ""}<br />
        Hoy: {money(budget.daySpentChf)} gastado, {money(budget.dayReservedChf)} reservado
        {budget.policy ? ` · ${limit(budget.policy.dailyLimitChf)}` : ""}
        {budget.policy?.taskLimitChf != null ? <><br />Límite por tarea: {money(budget.policy.taskLimitChf)}</> : null}
      </p>
      {canSetBudget ? <BudgetForm project={project} onSaved={reload} /> : null}
    </li>
  );
}

const reviewLink = (taskId: string, name: string) =>
  <a href={`#revision/${taskId}`}>Revisar<span className="sr-only"> {name}</span></a>;

const taskRow = (task: Task) => (
  <li key={task.id} id={`task-${task.id}`} tabIndex={-1}>
    <div className="row-heading"><h3>{task.title}</h3><Badge state={task.status} /></div>
    <p className="muted small">{task.projectName} · Riesgo {task.risk} · {when(task.updatedAt)}</p>
    {["RUNNING", "VERIFYING", "VERIFIED", "STAGING", "BLOCKED", "FAILED", "CHANGES_REQUESTED"].includes(task.status)
      ? <p className="small">{reviewLink(task.id, task.title)}</p> : null}
  </li>
);

// The first element of the notice that the panel is showing.
function destination(notice: Notification, data: DashboardData): string | undefined {
  const tasks = [...data.approvals.items, ...data.verified.items, ...data.problems.items, ...data.running.items];
  if (notice.target.type === "STAGING_REVIEW" && data.staging.items.some((d) => d.id === notice.target.id)) {
    return `deployment-${notice.target.id}`;
  }
  if (tasks.some((t) => t.id === notice.taskId)) return `task-${notice.taskId}`;
  if (data.projects.items.some((p) => p.id === notice.projectId)) return `project-${notice.projectId}`;
  return undefined;
}

export function Dashboard({ onExpired }: { onExpired: () => void }) {
  const [data, setData] = useState<DashboardData>();
  const [notices, setNotices] = useState<Notification[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const fail = useCallback((caught: unknown, message: string) => {
    if (caught instanceof ApiError && caught.status === 401) return onExpired();
    setError(caught instanceof ApiError && caught.status === 403 ? "Tu rol no tiene acceso al panel." : message);
  }, [onExpired]);

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const [dashboard, unread] = await Promise.all([
        api<DashboardData>("/dashboard"),
        api<{ notifications: Notification[] }>("/notifications?unread=true&sort=severity&limit=20")
      ]);
      setData(dashboard);
      setNotices(unread.notifications);
    } catch (caught) {
      fail(caught, "No se pudo cargar el panel.");
    } finally {
      setLoading(false);
    }
  }, [fail]);

  useEffect(() => { void load(); }, [load]);

  async function markRead(id: string) {
    try {
      await api(`/notifications/${id}/read`, { method: "POST" });
      await load();
      document.getElementById("attention")?.focus();
    } catch (caught) {
      fail(caught, "No se pudo marcar el aviso como leído.");
    }
  }

  const unread = data ? data.attention.critical + data.attention.warning + data.attention.info : 0;

  return (
    <>
      <header>
        <p className="eyebrow">Panel</p>
        <h1>Estado del trabajo</h1>
        {data ? <p className="muted small">Actualizado: {when(data.generatedAt)}</p> : null}
        <button type="button" onClick={() => void load()} disabled={loading}>Actualizar</button>
      </header>
      {loading && !data ? <p role="status">Cargando panel…</p> : null}
      {error ? <p className="error" role="alert">{error}</p> : null}
      {data ? <>
        <CommandBox projects={data.projects.items} onExpired={onExpired} onDone={() => void load()} />
        <ul className="summary" aria-label="Resumen">
          {([
            ["attention", "Avisos sin leer", unread, `Críticos: ${data.attention.critical}`],
            ["approvals", "Aprobaciones pendientes", data.approvals.total, "esperan una persona"],
            ["problems", "Tareas bloqueadas", data.problems.blocked,
              `Fallidas: ${data.problems.failed} · con cambios: ${data.problems.changesRequested}`],
            ["running", "Tareas en marcha", data.running.total, "ejecución, verificación o staging"],
            ["orders", "Pedidos abiertos", data.orders.total, `Bloqueados: ${data.orders.blocked}`],
            ["staging", "Staging listo", data.staging.ready, `Fallidos: ${data.staging.failed}`],
            ["projects", "Proyectos", data.projects.total,
              `Activos: ${data.projects.active} · sin límite: ${data.projects.withoutBudget}`],
            ["projects", "Coste del mes", money(data.costs.spentChf),
              `${money(data.costs.reservedChf)} reservado` +
              (data.costs.foreignCurrencyEvents > 0 ? " · hay costes en otra moneda sin sumar" : "")]
          ] as const).map(([target, label, value, detail]) => (
            <li key={label}>
              <a href={`#${target}`}><span>{label}</span><strong>{value}</strong><span className="muted small">{detail}</span></a>
            </li>
          ))}
        </ul>

        <section className="panel" id="attention" tabIndex={-1} aria-labelledby="attention-title">
          <h2 id="attention-title">Centro de atención <span className="muted">({unread})</span></h2>
          <Blockers items={data.adaptive.items} total={data.adaptive.total} />
          {notices.length === 0 ? <p className="muted">No hay avisos sin leer.</p> : <ul className="rows">
            {notices.map((notice) => {
              const target = destination(notice, data);
              const projectName = data.projects.items.find((p) => p.id === notice.projectId)?.name;
              return (
                <li key={notice.id}>
                  <div className="row-heading">
                    <h3>{heading(notice)}</h3>
                    <Badge state={notice.severity} labels={SEVERITY} />
                  </div>
                  <p className="muted small">{projectName ? `${projectName} · ` : ""}{when(notice.createdAt)}</p>
                  {notice.title === "Improvement rolled back" ? <p className="small">
                    Lee el informe y comprueba que sigue en uso la versión anterior.</p> : null}
                  <div className="actions">
                    {notice.title.startsWith("Improvement ") ? <a href={`#aprendizaje/${notice.projectId}`}>
                      Abrir Aprendizaje<span className="sr-only">: {heading(notice)}</span></a>
                      : target ? <a href={`#${target}`}>Ver en el panel</a> : null}
                    <button type="button" onClick={() => void markRead(notice.id)}>
                      Marcar como leído<span className="sr-only">: {heading(notice)}</span>
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>}
          {unread > notices.length ? <p className="muted small">Se muestran {notices.length} de {unread}, primero los críticos.</p> : null}
        </section>

        <Section id="approvals" title="Aprobaciones pendientes" page={data.approvals}
          empty="No hay nada pendiente de aprobar." render={(task) => (
            <li key={task.id} id={`task-${task.id}`} tabIndex={-1}>
              <div className="row-heading"><h3>{task.title}</h3><Badge state={task.status} /></div>
              <p className="muted small">{task.projectName} · Riesgo {task.risk} · {when(task.updatedAt)}</p>
              <p className="small">{reviewLink(task.id, task.title)}</p>
            </li>
          )} />
        <Section id="verified" title="Listas para staging" page={data.verified}
          empty="No hay tareas verificadas pendientes de enviar." render={taskRow} />
        <Section id="problems" title="Tareas bloqueadas o con problemas" page={data.problems}
          empty="No hay tareas bloqueadas, fallidas ni con cambios solicitados." render={taskRow} />
        <Section id="running" title="Tareas en marcha" page={data.running}
          empty="No hay tareas en marcha." render={taskRow} />
        <Section id="orders" title="Pedidos abiertos" page={data.orders} empty="No hay pedidos abiertos."
          render={(order) => (
            <li key={order.id} id={`order-${order.id}`} tabIndex={-1}>
              <div className="row-heading"><h3>{order.objective}</h3><Badge state={order.status} /></div>
              <p className="muted small">{order.projectName} · {when(order.updatedAt)}</p>
            </li>
          )} />
        <Section id="staging" title="Staging" page={data.staging} empty="No hay despliegues de staging."
          render={(deployment) => (
            <li key={deployment.id} id={`deployment-${deployment.id}`} tabIndex={-1}>
              <div className="row-heading">
                <h3>{deployment.projectName} · {deployment.environment}</h3><Badge state={deployment.status} />
              </div>
              <p className="muted small">Revisión {deployment.revision.slice(0, 7)} · {when(deployment.createdAt)}</p>
              {deployment.url ? <p className="small">
                <a href={deployment.url} target="_blank" rel="noreferrer">{deployment.url}</a>
              </p> : null}
              {deployment.taskId ? <p className="small">
                {reviewLink(deployment.taskId, `la tarea de ${deployment.projectName}`)}
              </p> : null}
            </li>
          )} />
        <Section id="projects" title="Proyectos y costes" page={data.projects} empty="No tienes proyectos."
          render={(project) => (
            <ProjectRow key={project.id} project={project} canSetBudget={data.canSetBudget} reload={load} />
          )} />
      </> : null}
    </>
  );
}
