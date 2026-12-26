import React, { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api.js";
import { Badge } from "./Dashboard.js";

// PLT-022. Renders GET /requirement-trace: states, filter and counts are all decided by the server.
type State = "PRESENT" | "VERIFIED" | "UNVERIFIED" | "MISSING" | "FAILED";
type LinkName = "goal" | "prd" | "spec" | "adr" | "roadmap" | "task" | "code" | "test" | "evidence" | "release";
interface Link { status: State; nodeIds: string[] }
interface Requirement {
  id: string; key: string; title: string; state: State; verification: State; missing: LinkName[];
  links: Record<LinkName, Link>;
}
interface Node { id: string; type: string; label: string; state: State; taskId?: string }
interface Trace {
  requirements: Requirement[]; nodes: Node[]; nextCursor: string | null;
  counts: Record<"total" | "VERIFIED" | "UNVERIFIED" | "MISSING" | "FAILED", number>;
}

const PAGE = 25;
const STATES = { PRESENT: "Presente", VERIFIED: "Verificado", UNVERIFIED: "Sin verificar", MISSING: "Ausente", FAILED: "Fallido" };
const FILTERS = [["ALL", "Todos"], ["VERIFIED", "Verificados"], ["UNVERIFIED", "No verificados"], ["MISSING", "Ausentes"],
  ["FAILED", "Fallidos"]] as const;
const LINKS: Record<LinkName, string> = {
  goal: "Objetivo de negocio", prd: "Capacidad del PRD", spec: "Requisito", adr: "Decisión (ADR)", roadmap: "Fase del roadmap",
  task: "Tarea", code: "Código", test: "Pruebas", evidence: "Verificación", release: "Entrega a producción"
};
const DOCUMENTS: LinkName[] = ["goal", "prd", "adr", "roadmap"];
const STEPS: LinkName[] = ["code", "test", "evidence", "release"];

const Status = ({ state }: { state: State }) => <Badge state={state} labels={STATES} />;
// Node labels are written by the API in English and carry full commit SHAs.
const text = (label: string) => label.replace(/^verification of/, "verificación de").replace(/^deployment of/, "despliegue de")
  .replace("unconfirmed publication", "publicación sin confirmar").replace(/[0-9a-f]{40}/, (sha) => sha.slice(0, 7));

export function Quality({ projectId = "", onExpired }: { projectId?: string; onExpired: () => void }) {
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>();
  // One cursor per page already visited, so "Anterior" needs nothing from the server.
  const [view, setView] = useState({ projectId, state: "ALL", cursors: [""] });
  const [loaded, setLoaded] = useState<{ view: typeof view; data: Trace }>();
  const [open, setOpen] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const detail = useRef<HTMLHeadingElement>(null);

  const fail = useCallback((caught: unknown) => {
    if (caught instanceof ApiError && caught.status === 401) return onExpired();
    const known: Record<string, string> = {
      FORBIDDEN: "Tu rol no tiene acceso a la calidad de este proyecto.",
      GRAPH_TOO_LARGE: "El proyecto supera el máximo de 5000 elementos que se pueden evaluar a la vez. " +
        "No se muestra una matriz recortada porque los recuentos y filtros serían falsos."
    };
    setError((caught instanceof ApiError && known[caught.message]) || "No se pudo cargar la matriz de calidad.");
  }, [onExpired]);

  // The visible projects are the same as in Costes, which already lists them.
  useEffect(() => {
    api<{ projects: Array<{ id: string; name: string }> }>("/costs").then((found) => {
      setError("");
      setProjects(found.projects);
      setView((old) => ({ ...old, projectId: old.projectId || (found.projects[0]?.id ?? "") }));
    }, fail);
  }, [fail, attempt]);

  useEffect(() => {
    if (!view.projectId) return;
    // A late answer of an earlier selection is dropped.
    let current = true;
    setOpen(""); setError("");
    const after = view.cursors.at(-1);
    api<Trace>(`/projects/${view.projectId}/requirement-trace?state=${view.state}&limit=${PAGE}` +
      (after ? `&after=${encodeURIComponent(after)}` : ""))
      .then((data) => { if (current) setLoaded({ view, data }); }, (caught: unknown) => {
        if (current) { setLoaded(undefined); fail(caught); }
      });
    return () => { current = false; };
  }, [view, attempt, fail]);

  useEffect(() => { detail.current?.focus(); }, [open]);

  // Counts and filters stay while another page or state loads, so keyboard focus is not lost.
  const data = loaded?.view.projectId === view.projectId ? loaded.data : undefined;
  const stale = loaded?.view !== view;
  const nodes = new Map((data?.nodes ?? []).map((node) => [node.id, node]));
  const of = (link: Link) => link.nodeIds.map((id) => nodes.get(id)!);
  const selected = data?.requirements.find((entry) => entry.id === open);
  const cell = (link: Link, show: (found: Node[]) => string) => <td>
    <Status state={link.status} />
    {link.nodeIds.length ? <p className="small muted">{show(of(link))}</p> : null}
  </td>;
  const count = (found: Node[]) => found.length === 1 ? text(found[0]!.label) : `${found.length} registros`;

  return (
    <>
      <h1>Calidad</h1>
      <p className="muted">Matriz de cada requisito: tareas, código, pruebas, verificación y entrega, según lo registrado
        al trabajar. El estado de cada requisito reúne tareas, código, pruebas y verificación; una entrega pendiente
        no cuenta, una fallida sí.</p>
      <p className="status-message"><strong>Criterios de aceptación: sin demostrar.</strong> JEV no registra qué prueba
        cubre cada criterio. «Verificado» se refiere a la verificación de las tareas, no a que los criterios estén
        cubiertos.</p>
      {error ? <p className="error" role="alert">{error}{" "}
        <button type="button" onClick={() => { setError(""); setAttempt(attempt + 1); }}>Reintentar</button></p> : null}
      {projects?.length === 0 ? <p className="muted">No tienes proyectos.</p> : null}
      {projects?.length ? <div className="filters">
        <label>Proyecto
          <select value={view.projectId}
            onChange={(event) => setView({ projectId: event.target.value, state: view.state, cursors: [""] })}>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
      </div> : null}
      {!error && (!projects || (view.projectId && stale)) ? <p role="status">Cargando…</p> : null}

      {data ? <>
        <section className="panel" aria-labelledby="matrix-title">
          <h2 id="matrix-title">Requisitos</h2>
          <div className="actions" role="group" aria-label="Filtrar por estado">
            {FILTERS.map(([state, label]) => <button type="button" key={state} aria-pressed={view.state === state}
              onClick={() => setView({ ...view, state, cursors: [""] })}>
              {label} ({data.counts[state === "ALL" ? "total" : state]})
            </button>)}
          </div>
          {stale ? null : data.requirements.length === 0 ? <p className="muted">
            {data.counts.total === 0 ? "Este proyecto no tiene requisitos registrados." : "Ningún requisito en este estado."}
          </p> : <div className="table-scroll" role="region" aria-labelledby="matrix-title" tabIndex={0}>
            <table className="costs matrix">
              <thead><tr>{["Requisito", "Tareas", "Código", "Pruebas", "Verificación", "Entrega"]
                .map((title) => <th scope="col" key={title}>{title}</th>)}</tr></thead>
              <tbody>
                {data.requirements.map((entry) => <tr key={entry.id}>
                  <th scope="row">
                    <button type="button" aria-expanded={open === entry.id}
                      onClick={() => setOpen(open === entry.id ? "" : entry.id)}>{entry.key}</button>
                    <p className="small">{entry.title}</p>
                    <Status state={entry.state} />
                  </th>
                  {cell(entry.links.task, count)}
                  {cell(entry.links.code, count)}
                  {cell(entry.links.test, count)}
                  <td><Status state={entry.verification} /></td>
                  {cell(entry.links.release, count)}
                </tr>)}
              </tbody>
            </table>
          </div>}
          <div className="actions">
            {view.cursors.length > 1 ? <button type="button"
              onClick={() => setView({ ...view, cursors: view.cursors.slice(0, -1) })}>Página anterior</button> : null}
            {!stale && data.nextCursor ? <button type="button"
              onClick={() => setView({ ...view, cursors: [...view.cursors, data.nextCursor!] })}>Página siguiente</button> : null}
          </div>
        </section>

        {selected ? <section className="panel" aria-labelledby="detail-title">
          <h2 id="detail-title" ref={detail} tabIndex={-1}>{selected.key}: {selected.title}</h2>
          <p><Status state={selected.state} /></p>
          <p>{selected.missing.length ? `Falta: ${selected.missing.map((name) => LINKS[name]).join(", ")}.`
            : "No falta ningún eslabón."} Criterios de aceptación: sin demostrar.</p>
          <h3>Documentos</h3>
          <ul className="counts">
            {DOCUMENTS.map((name) => <li key={name}>{LINKS[name]}: <Status state={selected.links[name].status} />{" "}
              {of(selected.links[name]).map((node) => text(node.label)).join("; ")}</li>)}
          </ul>
          <h3>Tareas y sus eslabones</h3>
          {selected.links.task.nodeIds.length === 0 ? <p className="muted">Ninguna tarea implementa este requisito.</p>
            : of(selected.links.task).map((task) => <div key={task.id}>
              <h4>{task.label} <a href={`#revision/${task.id}`}>Ver revisión</a></h4>
              <ul className="counts">
                {STEPS.map((name) => {
                  const found = of(selected.links[name]).filter((node) => node.taskId === task.id);
                  return <li key={name}>{LINKS[name]}: {found.length === 0 ? <Status state="MISSING" />
                    : <ul>{found.map((node) => <li key={node.id}>{text(node.label)} <Status state={node.state} /></li>)}</ul>}</li>;
                })}
              </ul>
            </div>)}
        </section> : null}
      </> : null}
    </>
  );
}
