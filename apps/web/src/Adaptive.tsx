import React, { useEffect, useState } from "react";
import { api, ApiError } from "./api.js";

// PLT-049. Renders the adaptive read models. States and blocks come from the server; null reads "sin datos".
export interface Hygiene { commitSha: string; status: string; blockers: number; baseline: number | null; score: number | null }
export interface TaskAdaptive {
  intentDepth: string | null; blueprintRevision: number | null;
  context: { state: string; reason: string | null } | null;
  workflow: { version: number; budgetClass: string; steps: string[]; gates: string[]; evidence: string[] } | null;
  hygiene: Hygiene | null;
  blockers: string[];
}
export interface Blocker {
  kind: string; projectId: string; projectName: string; taskId: string; title: string;
  handoffRevision?: number; revision?: number; count?: number;
}

const BLOCKER: Record<string, [string, (item: Blocker) => string]> = {
  CONTEXT_BLOCKED: ["Falta contexto obligatorio", () =>
    "La última recogida de contexto quedó bloqueada y no se puede preparar un encargo. Completa lo que falta y vuelve a reunir el contexto."],
  STALE_CONTEXT: ["Contexto obsoleto", () =>
    "La intención o el contrato de aceptación cambiaron después de preparar el encargo, así que no se ejecutará. Prepara un encargo nuevo."],
  INTENT_NEEDS_CLARIFICATION: ["La intención necesita una aclaración", () =>
    "El encargo preparado no se puede ejecutar. Responde a lo que queda sin aclarar y prepara un encargo nuevo."],
  STALE_PLAN: ["Plan obsoleto", (item) =>
    `El encargo se preparó con la revisión ${item.handoffRevision ?? "anterior"} del plan y ahora rige la ${item.revision ?? "nueva"}. Prepara un encargo nuevo.`],
  HYGIENE: ["Higiene sin resolver", (item) =>
    `La última verificación dejó ${item.count === 1 ? "1 bloqueo" : `${item.count ?? "varios"} bloqueos`} de higiene. Corrígelos o justifícalos en la tarea y repite la verificación.`]
};
const CONTEXT: Record<string, string> = {
  READY: "al día", BLOCKED: "bloqueado", STALE_CONTEXT: "obsoleto", INTENT_NEEDS_CLARIFICATION: "pendiente de aclaración"
};
const MODE: Record<string, string> = { LIGHT: "ligero", STANDARD: "estándar", DEEP: "profundo", CRITICAL: "crítico" };
const NONE = "sin datos";

export const hygieneText = (hygiene: Hygiene | null) => !hygiene ? NONE
  : hygiene.score === null || hygiene.baseline === null ? `sin medida de deuda, ${hygiene.blockers} bloqueos`
    : `deuda ${hygiene.score} (base ${hygiene.baseline}, variación ${hygiene.score - hygiene.baseline > 0 ? "+" : ""}${hygiene.score - hygiene.baseline}), ${hygiene.blockers} bloqueos`;

export function Blockers({ items, total }: { items: Blocker[]; total: number }) {
  if (total === 0) return null;
  return <>
    <h3>Bloqueos adaptativos ({total})</h3>
    <ul className="rows">{items.map((item, index) => {
      const [title, explain] = BLOCKER[item.kind] ?? [item.kind, () => ""];
      return <li key={index}>
        <div className="row-heading"><h4>{title}</h4><span className="badge warn">Bloqueo</span></div>
        <p className="muted small">{item.projectName} · {item.title}</p>
        <p className="small">{explain(item)}</p>
        <p className="small"><a href={`#revision/${item.taskId}`}>Abrir la tarea<span className="sr-only"> {item.title}: {title}</span></a></p>
      </li>;
    })}</ul>
    {total > items.length ? <p className="muted small">Se muestran {items.length} de {total}.</p> : null}
  </>;
}

export const blockerNames = (kinds: string[]) => kinds.map((kind) => BLOCKER[kind]?.[0] ?? kind).join(", ");

export const adaptiveLine = (item: TaskAdaptive) =>
  `Intención: ${item.intentDepth ?? NONE} · Plan: ${item.blueprintRevision === null ? NONE : `revisión ${item.blueprintRevision}`}` +
  ` · Contexto: ${item.context ? CONTEXT[item.context.state] ?? item.context.state : NONE}` +
  ` · Flujo: ${item.workflow ? MODE[item.workflow.budgetClass] ?? item.workflow.budgetClass : NONE}` +
  ` · Higiene: ${hygieneText(item.hygiene)}`;

export function AdaptiveDetail({ item }: { item: TaskAdaptive }) {
  const list = (title: string, values: string[]) => <>
    <h3>{title}</h3>
    {values.length ? <ul>{values.map((value, index) => <li key={index}><code>{value}</code></li>)}</ul>
      : <p className="muted small">Ninguno.</p>}
  </>;
  return <>
    <p className="small">{adaptiveLine(item)}</p>
    {item.blockers.length ? <p className="status-message"><strong>Bloqueado: {blockerNames(item.blockers)}.</strong></p> : null}
    {item.context?.reason ? <p className="small">Motivo del contexto: <code>{item.context.reason}</code></p> : null}
    {item.workflow ? <>
      <p className="muted small">Flujo adaptativo, versión {item.workflow.version}</p>
      {list("Pasos", item.workflow.steps)}
      {list("Puertas", item.workflow.gates)}
      {list("Evidencia exigida", item.workflow.evidence)}
    </> : <p className="muted small">Flujo adaptativo: sin datos.</p>}
  </>;
}

interface Skill { skill_id: string; activation_count: number | null; benchmark_status: string }
const BENCHMARK: Record<string, string> = { NOT_RUN: "no ejecutado", PASS: "favorable", FAIL: "con regresiones", INCONCLUSIVE: "sin conclusión" };

/** Skill health and proposals of one project, from the routes that own them. Read only. */
export function LearningSummary({ projectId, onExpired, version }: { projectId: string; onExpired: () => void; version: number }) {
  const [state, setState] = useState<{ skills: Skill[]; proposals: string } | "error">();
  useEffect(() => {
    let current = true;
    Promise.all([
      api<{ skills: Skill[] }>(`/projects/${projectId}/skill-health`),
      api<{ candidates: unknown[]; truncated: boolean }>(`/projects/${projectId}/improvement-candidates`)
    ]).then(([health, found]) => {
      if (current) setState({ skills: health.skills, proposals: `${found.candidates.length}${found.truncated ? " o más" : ""}` });
    }, (failure: unknown) => {
      if (!current) return;
      if (failure instanceof ApiError && failure.status === 401) return onExpired();
      setState("error");
    });
    return () => { current = false; };
  }, [projectId, onExpired, version]);
  return (
    <section className="panel" aria-labelledby="skills-title">
      <h2 id="skills-title">Salud de habilidades y mejoras</h2>
      {!state ? <p role="status">Cargando aprendizaje…</p> : null}
      {state === "error" ? <p className="error" role="alert">No se pudo cargar esta sección.</p> : null}
      {state && state !== "error" ? <>
        {state.skills.length === 0 ? <p className="muted">Sin datos.</p> : <ul className="rows">
          {state.skills.map((skill) => <li key={skill.skill_id}><p className="small"><strong>{skill.skill_id}</strong>:
            activaciones {skill.activation_count ?? NONE} · banco de pruebas {BENCHMARK[skill.benchmark_status] ?? skill.benchmark_status}</p></li>)}
        </ul>}
        <p className="small">Mejoras propuestas: {state.proposals}. Verlas no promueve ni gasta nada.</p>
        <p><a href={`#aprendizaje/${projectId}`}>Abrir Aprendizaje de este proyecto</a></p>
      </> : null}
    </section>
  );
}
