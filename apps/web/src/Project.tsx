import React, { useCallback, useEffect, useState } from "react";
import { adaptiveLine, blockerNames, hygieneText, LearningSummary, type Hygiene, type TaskAdaptive } from "./Adaptive.js";
import { api, ApiError } from "./api.js";
import { Attachments, NewOrder } from "./Intake.js";
import { NewRequest } from "./Order.js";
import { ActivateProject } from "./NewProject.js";
import { Badge, BUDGET, BudgetForm, money, when, type Policy } from "./Dashboard.js";

// PLT-020. One project. Mounted with key={projectId}, so nothing of another project can stay on screen or
// arrive late. Each source loads on its own; states and counts come from the server.
interface Count { status: string; count: number }
interface Paged<T> { total: number; offset: number; byStatus: Count[]; items: T[] }
interface Overview {
  generatedAt: string; project: { id: string; name: string; status: string };
  canCreateOrder: boolean; canSetBudget: boolean;
  budget: {
    state: string; policy: Policy | null; timeZone: string;
    daySpentChf: number; dayReservedChf: number; monthSpentChf: number; monthReservedChf: number;
  } | null;
  orders: Paged<{ id: string; objective: string; status: string; priority: string; updatedAt: string; attachments: number }> | null;
  tasks: Paged<{ id: string; title: string; status: string; risk: string; updatedAt: string }> | null;
  github: {
    repositories: { total: number; items: Array<{ id: string; fullName: string; role: string; defaultBranch: string;
      stagingBranch: string | null; connected: boolean }> };
    branches: { total: number; offset: number; items: Array<{ taskId: string; title: string; repository: string;
      branch: string; merged: boolean; pullRequest: { number: number; url: string } | null }> };
  } | null;
  agents: Paged<{ id: string; taskId: string; title: string; status: string; model: string | null;
    kind: "VERIFIER" | "DEVELOPER" | null; verdict: "PASSED" | "REJECTED" | null; createdAt: string }> | null;
  adaptive: Record<string, TaskAdaptive> | null;
  hygiene: { latest: (Hygiene & { taskId: string; title: string }) | null } | null;
}
type Quality = Record<"total" | "VERIFIED" | "UNVERIFIED" | "MISSING" | "FAILED", number>;
interface Event { id: string; createdAt: string; actorType: string; action: string; result: string | null }

// The page size of the server.
const PAGE = 20;
const RUN = { QUEUED: "En cola", RUNNING: "En ejecución", SUCCEEDED: "Terminado", FAILED: "Fallido", CANCELLED: "Cancelado" };
const KIND = { VERIFIER: "Verificador", DEVELOPER: "Desarrollador" };
const VERDICT = { PASSED: "aprobado", REJECTED: "rechazado" };
/** `value` stays while the same project reloads; an answer of a superseded request is dropped. */
function useLoad<T>(path: string, onExpired: () => void, version: number) {
  const [state, setState] = useState<{ value?: T; failure?: ApiError | Error; loading: boolean }>({ loading: true });
  useEffect(() => {
    let current = true;
    setState((old) => ({ value: old.value, loading: true }));
    api<T>(path).then((value) => { if (current) setState({ value, loading: false }); }, (failure: Error) => {
      if (!current) return;
      if (failure instanceof ApiError && failure.status === 401) return onExpired();
      setState({ failure, loading: false });
    });
    return () => { current = false; };
  }, [path, onExpired, version]);
  return state;
}

const Counts = ({ rows, labels }: { rows: Count[]; labels?: Record<string, string> }) => rows.length === 0 ? null
  : <ul className="counts">{rows.map((row) => <li key={row.status}><Badge state={row.status} labels={labels} /> {row.count}</li>)}</ul>;

function Pager({ name, offset, shown, total, go }: {
  name: string; offset: number; shown: number; total: number; go: (offset: number) => void;
}) {
  if (total <= shown && offset === 0) return null;
  return (
    <div className="actions">
      <p className="muted small">{shown ? `${offset + 1}–${offset + shown} de ${total}` : `0 de ${total}`}</p>
      {offset > 0 ? <button type="button" onClick={() => go(Math.max(0, offset - PAGE))}>
        Anteriores<span className="sr-only"> {name}</span></button> : null}
      {offset + shown < total ? <button type="button" onClick={() => go(offset + PAGE)}>
        Siguientes<span className="sr-only"> {name}</span></button> : null}
    </div>
  );
}

function Panel({ id, title, total, data, children }: {
  id: string; title: string; total?: number; data: unknown; children: () => React.ReactNode;
}) {
  return (
    <section className="panel" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{title}{total === undefined ? null : <span className="muted"> ({total})</span>}</h2>
      {data ? children() : <p className="error" role="alert">No se pudo cargar esta sección.</p>}
    </section>
  );
}

function Activity({ projectId, onExpired, version }: { projectId: string; onExpired: () => void; version: number }) {
  // One cursor per page already visited.
  const [cursors, setCursors] = useState([""]);
  const before = cursors.at(-1);
  const { value, failure, loading } = useLoad<{ events: Event[]; nextCursor: string | null }>(
    `/audit?projectId=${projectId}&limit=${PAGE}${before ? `&before=${before}` : ""}`, onExpired, version);
  const forbidden = failure instanceof ApiError && (failure.status === 403 || failure.status === 404);
  return (
    <section className="panel" aria-labelledby="activity-title">
      <h2 id="activity-title">Actividad</h2>
      {loading ? <p role="status">Cargando actividad…</p> : null}
      {forbidden ? <p className="muted">Tu rol no puede ver la actividad de auditoría de este proyecto.</p>
        : failure ? <p className="error" role="alert">No se pudo cargar la actividad.</p> : null}
      {value ? <>
        {value.events.length === 0 ? <p className="muted">No hay actividad registrada.</p> : <ul className="rows">
          {value.events.map((event) => <li key={event.id}>
            <code>{event.action}</code>
            <p className="muted small">{when(event.createdAt)} · {event.actorType}{event.result ? ` · ${event.result}` : ""}</p>
          </li>)}
        </ul>}
        <div className="actions">
          {cursors.length > 1 ? <button type="button" disabled={loading} onClick={() => setCursors(cursors.slice(0, -1))}>
            Actividad más reciente</button> : null}
          {value.nextCursor ? <button type="button" disabled={loading}
            onClick={() => setCursors([...cursors, value.nextCursor!])}>Actividad anterior</button> : null}
        </div>
      </> : null}
    </section>
  );
}

function QualitySummary({ projectId, onExpired, version }: { projectId: string; onExpired: () => void; version: number }) {
  const { value, failure, loading } = useLoad<{ counts: Quality }>(
    `/projects/${projectId}/requirement-trace?state=ALL&limit=1`, onExpired, version);
  const counts = value?.counts;
  return (
    <section className="panel" aria-labelledby="quality-title">
      <h2 id="quality-title">Requisitos y calidad{counts ? <span className="muted"> ({counts.total})</span> : null}</h2>
      {loading ? <p role="status">Cargando requisitos…</p> : null}
      {failure ? <p className="error" role="alert">{failure.message === "GRAPH_TOO_LARGE"
        ? "El proyecto supera el máximo de elementos que se pueden evaluar a la vez; no se muestran recuentos parciales."
        : "No se pudieron cargar los requisitos."}</p> : null}
      {counts?.total === 0 ? <p className="muted">Trazabilidad sin datos: el proyecto no tiene requisitos registrados.</p> : null}
      {counts ? <>
        {counts.total === 0 ? null : <ul className="counts">
          <li><Badge state="VERIFIED" /> {counts.VERIFIED}</li>
          <li><Badge state="UNVERIFIED" labels={{ UNVERIFIED: "Sin verificar" }} /> {counts.UNVERIFIED}</li>
          <li><Badge state="MISSING" labels={{ MISSING: "Ausentes" }} /> {counts.MISSING}</li>
          <li><Badge state="FAILED" /> {counts.FAILED}</li>
        </ul>}
        <p><a href={`#calidad/${projectId}`}>Abrir Calidad de este proyecto</a></p>
      </> : null}
    </section>
  );
}

/** Orders that have no job running yet, and the way to write a new one. */
function Waiting({ projectId, onExpired, version }: { projectId: string; onExpired: () => void; version: number }) {
  const [offset, setOffset] = useState(0);
  const { value, failure } = useLoad<{ developerRunner: boolean; offset: number; total: number;
    items: { id: string; objective: string; createdAt: string }[] }>(
    `/projects/${projectId}/pending-orders?offset=${offset}`, onExpired, version);
  return (
    <section className="panel" aria-labelledby="waiting-title">
      <h2 id="waiting-title">Pedidos por empezar{value ? <span className="muted"> ({value.total})</span> : null}</h2>
      {value && !value.developerRunner ? <p className="error" role="alert">
        Los agentes están apagados en esta instalación: se pueden preparar pedidos, pero no empezarlos.</p> : null}
      <NewRequest projectId={projectId} onExpired={onExpired} />
      {failure ? <p className="error" role="alert">No se pudieron cargar los pedidos por empezar.</p> : null}
      {value?.total === 0 ? <p className="muted">No hay pedidos esperando.</p> : null}
      {value ? <>
        <ul className="rows">{value.items.map((order) => <li key={order.id}>
          <h3><a href={`#pedido/${projectId}/${order.id}`}>{order.objective}</a></h3>
          <p className="muted small">{when(order.createdAt)}</p>
        </li>)}</ul>
        <Pager name="pedidos por empezar" offset={value.offset} shown={value.items.length} total={value.total} go={setOffset} />
      </> : null}
    </section>
  );
}

export function Project({ projectId, onExpired }: { projectId: string; onExpired: () => void }) {
  const [offsets, setOffsets] = useState({ orders: 0, tasks: 0, branches: 0, runs: 0 });
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((old) => old + 1), []);
  const { value: data, failure, loading } = useLoad<Overview>(`/projects/${projectId}/overview?` +
    Object.entries(offsets).map(([name, offset]) => `${name}Offset=${offset}`).join("&"), onExpired, version);
  const go = (name: keyof typeof offsets) => (offset: number) => setOffsets({ ...offsets, [name]: offset });
  const status = failure instanceof ApiError ? failure.status : 0;

  return (
    <>
      <header>
        <p className="eyebrow"><a href="#panel">Panel</a> · Proyecto</p>
        <h1>{data?.project.name ?? "Proyecto"}</h1>
        {data ? <p><Badge state={data.project.status} />{" "}
          <span className="muted small">Actualizado: {when(data.generatedAt)}</span></p> : null}
        <button type="button" onClick={reload} disabled={loading}>Actualizar</button>
      </header>
      {loading ? <p role="status">Cargando proyecto…</p> : null}
      {failure ? <p className="error" role="alert">{status === 404 ? "No se encontró el proyecto."
        : status === 403 ? "Tu rol no tiene acceso a este proyecto." : "No se pudo cargar el proyecto."}</p> : null}
      {data && !failure ? <>
        {data.project.status === "SETUP" && data.canSetBudget
          ? <ActivateProject projectId={projectId} onDone={reload} onExpired={onExpired} /> : null}
        <Panel id="budget" title="Costes" data={data.budget}>{() => {
          const budget = data.budget!;
          const limit = (value: number | null | undefined) => value == null ? "sin tope" : `límite ${money(value)}`;
          return <>
            <p><Badge state={budget.state} labels={BUDGET} /></p>
            <p className="small">
              Mes: {money(budget.monthSpentChf)} gastado, {money(budget.monthReservedChf)} reservado,{" "}
              {limit(budget.policy?.monthlyLimitChf)}<br />
              Hoy: {money(budget.daySpentChf)} gastado, {money(budget.dayReservedChf)} reservado,{" "}
              {limit(budget.policy?.dailyLimitChf)}
            </p>
            <p className="muted small">Periodos en hora de {budget.timeZone}.</p>
            <p><a href={`#costes/${projectId}`}>Abrir Costes de este proyecto</a></p>
            {data.canSetBudget ? <BudgetForm project={{ ...data.project, budget }} onSaved={async () => reload()} /> : null}
          </>;
        }}</Panel>

        {data.canCreateOrder ? <Waiting projectId={projectId} onExpired={onExpired} version={version} /> : null}

        <Panel id="orders" title="Órdenes" total={data.orders?.total} data={data.orders}>{() => <>
          {data.canCreateOrder ? <NewOrder projectId={projectId} repositories={data.github?.repositories.items ?? []} onCreated={reload} onExpired={onExpired} /> : null}
          {data.orders!.total === 0 ? <p className="muted">No hay órdenes.</p> : <>
            <Counts rows={data.orders!.byStatus} />
            <ul className="rows">{data.orders!.items.map((order) => <li key={order.id}>
              <div className="row-heading"><h3>{order.objective}</h3><Badge state={order.status} /></div>
              <p className="muted small">{order.priority} · {when(order.updatedAt)}</p>
              {order.attachments ? <Attachments projectId={projectId} orderId={order.id} count={order.attachments}
                onExpired={onExpired} /> : null}
            </li>)}</ul>
            <Pager name="órdenes" offset={data.orders!.offset} shown={data.orders!.items.length}
              total={data.orders!.total} go={go("orders")} />
          </>}
        </>}</Panel>

        <QualitySummary projectId={projectId} onExpired={onExpired} version={version} />

        <section className="panel" aria-labelledby="documents-title">
          <h2 id="documents-title">Documentos</h2>
          <p><a href={`#documentos/${projectId}`}>Abrir documentos y revisiones</a></p>
        </section>

        <Panel id="hygiene" title="Higiene del repositorio" data={data.hygiene}>{() => {
          const latest = data.hygiene!.latest;
          return latest ? <>
            <p className="small">Última verificación analizada: {hygieneText(latest)}.</p>
            <p className="small"><a href={`#revision/${latest.taskId}`}>Ver higiene de {latest.title}</a></p>
          </> : <p className="muted">Sin datos: ninguna verificación ha analizado la higiene.</p>;
        }}</Panel>

        <LearningSummary projectId={projectId} onExpired={onExpired} version={version} />

        <Panel id="tasks" title="Tareas" total={data.tasks?.total} data={data.tasks}>{() =>
          data.tasks!.total === 0 ? <p className="muted">No hay tareas.</p> : <>
            <Counts rows={data.tasks!.byStatus} />
            <ul className="rows">{data.tasks!.items.map((task) => <li key={task.id}>
              <div className="row-heading"><h3>{task.title}</h3><Badge state={task.status} /></div>
              <p className="muted small">Riesgo {task.risk} · {when(task.updatedAt)}</p>
              {data.adaptive?.[task.id] ? <>
                <p className="small">{adaptiveLine(data.adaptive[task.id]!)}</p>
                {data.adaptive[task.id]!.blockers.length ? <p className="small"><strong>Bloqueado: {blockerNames(data.adaptive[task.id]!.blockers)}.</strong></p> : null}
              </> : <p className="muted small">Estado adaptativo: sin datos.</p>}
              <p className="small"><a href={`#revision/${task.id}`}>Revisar<span className="sr-only"> {task.title}</span></a></p>
            </li>)}</ul>
            <Pager name="tareas" offset={data.tasks!.offset} shown={data.tasks!.items.length}
              total={data.tasks!.total} go={go("tasks")} />
          </>}</Panel>

        <Panel id="github" title="GitHub" data={data.github}>{() => {
          const { repositories, branches } = data.github!;
          return <>
            <h3>Repositorios ({repositories.total})</h3>
            {repositories.total === 0 ? <p className="muted">No hay repositorios registrados.</p> : <ul className="rows">
              {repositories.items.map((repository) => <li key={repository.id}>
                <div className="row-heading">
                  <strong>{repository.fullName}</strong>
                  <span className={repository.connected ? "badge ok" : "badge warn"}>
                    {repository.connected ? "Conectado" : "Sin conectar"}</span>
                </div>
                {!repository.connected && data.canSetBudget
                  ? <p className="small"><a href={`#ajustes/${projectId}/${repository.id}`}>
                    Conectar con GitHub<span className="sr-only"> {repository.fullName}</span></a></p> : null}
                <p className="muted small">{repository.role} · rama principal {repository.defaultBranch}
                  {repository.stagingBranch ? ` · staging ${repository.stagingBranch}` : ""}</p>
              </li>)}
            </ul>}
            {repositories.total > repositories.items.length
              ? <p className="muted small">Se muestran {repositories.items.length} de {repositories.total}.</p> : null}
            <h3>Ramas y PR ({branches.total})</h3>
            {branches.total === 0 ? <p className="muted">No hay operaciones de GitHub confirmadas.</p> : <>
              <ul className="rows">{branches.items.map((entry) => <li key={entry.taskId}>
                <code>{entry.branch}</code>
                <p className="muted small">{entry.repository} · <a href={`#revision/${entry.taskId}`}>{entry.title}</a></p>
                <p className="small">{entry.pullRequest
                  ? <a href={entry.pullRequest.url} target="_blank" rel="noreferrer">PR #{entry.pullRequest.number}</a>
                  : "Sin PR"}{entry.merged ? " · fusionada" : ""}</p>
              </li>)}</ul>
              <Pager name="ramas" offset={branches.offset} shown={branches.items.length} total={branches.total}
                go={go("branches")} />
            </>}
          </>;
        }}</Panel>

        <Panel id="agents" title="Agentes" total={data.agents?.total} data={data.agents}>{() =>
          data.agents!.total === 0 ? <p className="muted">Ningún agente ha trabajado en este proyecto.</p> : <>
            <Counts rows={data.agents!.byStatus} labels={RUN} />
            <ul className="rows">{data.agents!.items.map((run) => <li key={run.id}>
              <div className="row-heading"><h3>{run.title}</h3><Badge state={run.status} labels={RUN} /></div>
              <p className="muted small">{run.kind ? KIND[run.kind] : "Ejecución"}{run.model ? ` · ${run.model}` : ""}
                {run.verdict ? ` · veredicto: ${VERDICT[run.verdict]}` : ""} · {when(run.createdAt)}</p>
              <p className="small"><a href={`#revision/${run.taskId}`}>Ver revisión<span className="sr-only"> de {run.title}</span></a></p>
            </li>)}</ul>
            <Pager name="ejecuciones" offset={data.agents!.offset} shown={data.agents!.items.length}
              total={data.agents!.total} go={go("runs")} />
          </>}</Panel>

        <Activity projectId={projectId} onExpired={onExpired} version={version} />
      </> : null}
    </>
  );
}
