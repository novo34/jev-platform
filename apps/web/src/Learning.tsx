import React, { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "./api.js";
import { when } from "./Dashboard.js";
import { Release } from "./Release.js";

// PLT-045. Health per skill or role and the proposals, as the server says them (flow: Release.tsx). null is
// "nothing measured", never zero. Candidate text is untrusted and rendered as text only.
interface Health {
  skill_id: string; subject: "AGENT_ROLE" | "SKILL"; activation_count: number | null; successful_activations: number | null;
  false_activations: number | null; missed_activations: number | null; verifier_failure_rate: number | null;
  correction_rate: number | null; average_cost: number | null; average_latency_ms: number | null; overlap_score: number | null;
  freshness: string | null; evidence: string[]; benchmark_status: string; recommendation: string;
}
interface Learned {
  candidate_id: string; version: number; kind: string; scope: "PROJECT" | "ORGANIZATION"; statement: string; confidence: number;
  evidence: string[]; contradictions: string[]; source_events: string[]; status: string; reason: string | null;
}
interface Improvement {
  candidate_id: string; problem: string; evidence: string[]; improvement_type: string; proposed_change: string;
  expected_benefit: string; risk: string; affected_contracts: string[]; rollback_concept: string; evaluation_plan: string;
}
interface Data { skills: Health[]; learning: Learned[]; improvements: Improvement[]; truncated: boolean }

const KINDS: Record<string, string> = {
  OBSERVATION: "Observación", HYPOTHESIS: "Hipótesis", PATTERN: "Patrón", PROJECT_RULE: "Regla de proyecto",
  GLOBAL_RULE: "Regla global", SKILL_CANDIDATE: "Propuesta de habilidad", POLICY_CANDIDATE: "Propuesta de política"
};
const STATUS: Record<string, string> = {
  CANDIDATE: "Propuesta, sin confirmar", EVALUATING: "En evaluación", APPROVED: "Aprobado", REJECTED: "Descartado",
  SUPERSEDED: "Sustituido"
};
const BENCHMARK: Record<string, string> = { NOT_RUN: "no ejecutado", PASS: "favorable", FAIL: "con regresiones", INCONCLUSIVE: "sin conclusión" };
const percent = (value: number) => `${Math.round(value * 100)} %`;
const METRICS: Array<[keyof Health, string, (value: number) => string]> = [
  ["activation_count", "Activaciones", String], ["successful_activations", "Con éxito", String],
  ["false_activations", "Activaciones falsas", String], ["missed_activations", "Activaciones perdidas", String],
  ["verifier_failure_rate", "Rechazos del verificador", percent], ["correction_rate", "Correcciones", percent],
  ["average_cost", "Coste medio", (value) => `${value.toFixed(4)} CHF`],
  ["average_latency_ms", "Duración media", (value) => `${(value / 1000).toFixed(1)} s`],
  ["overlap_score", "Solapamiento", percent]
];

const Texts = ({ title, items, empty }: { title: string; items: string[]; empty?: string }) => <>
  <h4>{title}</h4>
  {items.length ? <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul> : <p className="muted small">{empty}</p>}
</>;

export function Learning({ projectId: chosen, onExpired }: { projectId?: string; onExpired: () => void }) {
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>();
  const [projectId, setProjectId] = useState(chosen ?? "");
  const [loaded, setLoaded] = useState<{ projectId: string; data: Data }>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [opened, setOpened] = useState<Record<string, boolean>>({});

  const fail = useCallback((caught: unknown) => {
    if (caught instanceof ApiError && caught.status === 401) return onExpired();
    setError(caught instanceof ApiError && caught.status === 403 ? "Tu rol no tiene acceso al aprendizaje de este proyecto."
      : "No se pudo cargar el aprendizaje.");
  }, [onExpired]);

  // The visible projects are the same as in Costes, which already lists them.
  useEffect(() => {
    api<{ projects: Array<{ id: string; name: string }> }>("/costs").then((found) => {
      setError("");
      setProjects(found.projects);
      setProjectId((old) => old || (found.projects[0]?.id ?? ""));
    }, fail);
  }, [fail, attempt]);

  useEffect(() => {
    if (!projectId) return;
    // A late answer of an earlier selection is dropped.
    let current = true;
    setError("");
    const get = <T,>(path: string) => api<T>(`/projects/${projectId}/${path}`);
    Promise.all([
      get<{ skills: Health[] }>("skill-health"),
      get<{ candidates: Learned[]; truncated: boolean }>("learning-candidates"),
      get<{ candidates: Improvement[]; truncated: boolean }>("improvement-candidates")
    ]).then(([health, learning, improvements]) => {
      if (current) setLoaded({ projectId, data: { skills: health.skills, learning: learning.candidates,
        improvements: improvements.candidates, truncated: learning.truncated || improvements.truncated } });
    }, (caught: unknown) => { if (current) { setLoaded(undefined); fail(caught); } });
    return () => { current = false; };
  }, [projectId, attempt, fail]);

  const data = loaded?.projectId === projectId ? loaded.data : undefined;
  return (
    <>
      <h1>Aprendizaje</h1>
      <p className="muted">Salud de cada habilidad o rol y propuestas de aprendizaje y mejora. Nada de esta pantalla cambia
        habilidades, roles ni políticas: una promoción solo queda registrada.</p>
      {error ? <p className="error" role="alert">{error}{" "}
        <button type="button" onClick={() => { setError(""); setAttempt(attempt + 1); }}>Reintentar</button></p> : null}
      {projects?.length === 0 ? <p className="muted">No tienes proyectos.</p> : null}
      {projects?.length ? <div className="filters">
        <label>Proyecto
          <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
      </div> : null}
      {!error && (!projects || (projectId && !data)) ? <p role="status">Cargando…</p> : null}

      {data ? <>
        <section className="panel" aria-labelledby="health-title">
          <h2 id="health-title">Salud por habilidad o rol</h2>
          <p className="muted small">«Sin datos» significa que nada lo ha medido, no que sea cero. Solo un banco de pruebas
            favorable permite recomendar mejorar; lo demás se aplaza.</p>
          <ul className="rows">{data.skills.map((skill) => <li key={skill.skill_id}>
            <h3>{skill.skill_id} <span className="muted small">{skill.subject === "AGENT_ROLE" ? "rol de agente" : "habilidad"}</span></h3>
            <ul className="counts">{METRICS.map(([key, label, show]) => <li key={key}>
              {label}: {skill[key] === null ? <span className="muted">sin datos</span> : <strong>{show(skill[key] as number)}</strong>}
            </li>)}</ul>
            <p className="muted small">Último dato: {skill.freshness ? when(skill.freshness) : "sin datos"} · Banco de
              pruebas: {BENCHMARK[skill.benchmark_status] ?? skill.benchmark_status} · Recomendación:{" "}
              {skill.recommendation === "IMPROVE" ? "mejorar" : "aplazar"}</p>
            {skill.evidence.length ? <details><summary>Evidencia ({skill.evidence.length})<span className="sr-only"> de {skill.skill_id}</span></summary>
              <ul>{skill.evidence.map((ref) => <li key={ref}><code>{ref}</code></li>)}</ul></details> : null}
          </li>)}</ul>
        </section>

        {data.truncated ? <p className="status-message">Se muestran solo las 100 propuestas más recientes de cada tipo.</p> : null}

        <section className="panel" aria-labelledby="learning-title">
          <h2 id="learning-title">Aprendizajes propuestos ({data.learning.length})</h2>
          {data.learning.length === 0 ? <p className="muted">No hay aprendizajes propuestos.</p> : <ul className="rows">
            {data.learning.map((item) => <li key={item.candidate_id}>
              <h3>{item.statement}</h3>
              <p className="small">{KINDS[item.kind] ?? item.kind} · alcance: {item.scope === "PROJECT" ? "este proyecto" : "toda la organización"}
                {" "}· confianza: {percent(item.confidence)} · {STATUS[item.status] ?? item.status} · versión {item.version}</p>
              {item.contradictions.length ? <p className="status-message"><strong>Con contradicciones: no está confirmado.</strong></p> : null}
              {item.reason ? <p className="muted small">Último cambio: {item.reason}</p> : null}
              <details><summary>Evidencia y contradicciones<span className="sr-only"> de {item.statement}</span></summary>
                <Texts title="Evidencia" items={item.evidence} />
                <Texts title="Contradicciones" items={item.contradictions} empty="Ninguna registrada." />
                <Texts title="Eventos de origen" items={item.source_events} />
              </details>
            </li>)}
          </ul>}
        </section>

        <section className="panel" aria-labelledby="improvement-title">
          <h2 id="improvement-title">Mejoras propuestas ({data.improvements.length})</h2>
          {data.improvements.length === 0 ? <p className="muted">No hay mejoras propuestas.</p> : <ul className="rows">
            {data.improvements.map((item) => <li key={item.candidate_id}>
              <h3>{item.problem}</h3>
              <p className="small">{item.improvement_type} · riesgo R4 (declarado {item.risk}) · sin aplicar</p>
              <details><summary>Detalle y evidencia<span className="sr-only"> de {item.problem}</span></summary>
                <Texts title="Cambio propuesto" items={[item.proposed_change]} />
                <Texts title="Beneficio esperado" items={[item.expected_benefit]} />
                <Texts title="Contratos afectados" items={item.affected_contracts} empty="Ninguno declarado." />
                <Texts title="Cómo se deshace" items={[item.rollback_concept]} />
                <Texts title="Plan de evaluación" items={[item.evaluation_plan]} />
                <Texts title="Evidencia" items={item.evidence} />
              </details>
              <details onToggle={(event) => { const open = event.currentTarget.open; setOpened((old) => ({ ...old, [item.candidate_id]: open })); }}>
                <summary>Evaluación y promoción<span className="sr-only"> de {item.problem}</span></summary>
                {opened[item.candidate_id] ? <Release projectId={projectId} candidateId={item.candidate_id} onExpired={onExpired} /> : null}
              </details>
            </li>)}
          </ul>}
        </section>
      </> : null}
    </>
  );
}
