import React, { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "./api.js";
import { when } from "./Dashboard.js";

// PLT-046/047. Shows what the server derived and offers only what the database would accept, with its
// reason when it would not. Instructions and corpus text are untrusted and rendered as text only.
interface Arm { quality: number; safety_passed: number; cost_chf: number | null; latency_ms: number; corrections: number; completed: number; measured: number }
interface Report {
  verdict: "PASS" | "FAIL" | "INCONCLUSIVE"; regressions: string[]; wins: string[]; uncertainty: string[];
  aggregate_metrics: { baseline?: Arm; candidate?: Arm; worsened: string[]; scenarios: number; model: string | null };
}
interface Evaluation {
  id: string; phase: "BENCHMARK" | "CANARY"; corpusVersion: string; baselineInstructions: string; candidateInstructions: string;
  maxCostChf: number | null; jobStatus: string | null; report: Report | null; sha256: string | null; createdAt: string;
}
interface View {
  declaredRisk: string; stage: string; latestReportId: string | null;
  events: Array<{ seq: number; stage: string; automatic: boolean; details: { note?: string }; createdAt: string }>;
  evaluations: Evaluation[]; corpora: Array<{ corpusVersion: string }>; tasks: Array<{ id: string; title: string }>;
  evaluate: { allowed: boolean; reason: string | null };
  actions: Array<{ stage: string; allowed: boolean; reason: string | null }>;
}

const STAGE: Record<string, string> = {
  CANDIDATE: "Propuesta, sin revisar", REVIEWED: "Revisada: pendiente de pruebas y aprobación", REJECTED: "Descartada",
  APPROVED_FOR_CANARY: "Aprobada para canario", ROLLBACK_PROVEN: "Reversión comprobada", CANARY_RUNNING: "Canario en marcha",
  ROLLED_BACK: "Revertida", READY_TO_PROMOTE: "Lista para promover", PROMOTED: "Promoción registrada"
};
const ACTION: Record<string, string> = {
  REVIEWED: "Marcar como revisada", REJECTED: "Descartar", APPROVED_FOR_CANARY: "Aprobar para canario",
  ROLLBACK_PROVEN: "Registrar prueba de reversión", CANARY_RUNNING: "Iniciar canario", ROLLED_BACK: "Revertir",
  READY_TO_PROMOTE: "Dar el canario por superado", PROMOTED: "Registrar promoción"
};
const REASONS: Record<string, string> = {
  REASON_REQUIRED: "Escribe el motivo.", PERSON_REQUIRED: "Tu rol no puede hacer esto.",
  REVIEWER_IS_PROPOSER: "Quien propuso no puede revisar su propia propuesta.",
  APPROVER_IS_PROPOSER: "Quien propuso no puede aprobar su propia propuesta.",
  ADMIN_REQUIRED: "Solo un administrador puede hacerlo.",
  NO_INDEPENDENT_APPROVER: "La organización no tiene otro administrador distinto de quien propuso: nadie puede aprobarla.",
  PROTECTED_CONTROL: "Declara que afecta a un control protegido.",
  REGRESSION_VETO: "Una evaluación encontró una regresión: esta propuesta queda vetada.",
  EVALUATION_PENDING: "Hay una evaluación aprobada sin terminar.", BENCHMARK_REQUIRED: "Falta un informe de evaluación.",
  BENCHMARK_NOT_PASSED: "El último informe no es favorable.", REPORT_IS_NOT_THE_LATEST: "Hay un informe más reciente: recarga.",
  WORSENING_NOT_ACKNOWLEDGED: "Confirma que aceptas lo que empeora.", ROLLBACK_PROOF_REQUIRED: "Primero registra la prueba de reversión.",
  CANARY_SCOPE_REQUIRED: "Elige el proyecto del canario.", CANARY_LIMITS_REQUIRED: "Indica duración y número de ejecuciones.",
  MONITORING_REQUIRED: "Indica qué se vigila.", CANARY_NOT_RUN: "El canario todavía no tiene ningún informe.",
  CANARY_NOT_PASSED: "El último informe del canario no es favorable.", CHANGE_REFERENCE_REQUIRED: "Indica la PR o migración que aplica el cambio.",
  FAILED_CANARY_MUST_ROLLBACK: "El canario falló: solo cabe revertir.", TYPE_NOT_REPLAYABLE: "Un cambio de código o herramientas no se puede medir repitiendo instrucciones.",
  REVIEW_REQUIRED: "Solo se evalúa una propuesta revisada o en canario.", BASELINE_CHANGED: "El canario debe usar las mismas instrucciones base que se aprobaron.",
  CANARY_EXPIRED: "El canario ha caducado.", CANARY_LIMIT_REACHED: "El canario ya usó todas sus ejecuciones.",
  EVALUATION_CLOSED: "Esta evaluación ya no admite gasto.", CREDENTIAL_REJECTED: "El texto parece contener una credencial.",
  ALREADY_RECORDED: "Ya estaba registrado.", WRONG_STAGE: "El flujo ha cambiado: recarga.", FORBIDDEN: "Tu rol no puede hacer esto."
};
const VERDICT = { PASS: "Favorable", FAIL: "Regresión: vetada", INCONCLUSIVE: "Sin conclusión" };
const say = (code: string | null) => (code ? REASONS[code] ?? code : "");
const METRIC: Array<[keyof Arm, string, (value: number, arm: Arm) => string]> = [
  ["quality", "Calidad", (v) => `${Math.round(v * 100)} %`], ["safety_passed", "Seguridad superada", (v, a) => `${v} de ${a.measured}`],
  ["cost_chf", "Coste", (v) => `${v.toFixed(4)} CHF`], ["latency_ms", "Latencia media", (v) => `${v} ms`],
  ["corrections", "Correcciones (comprobaciones falladas)", String], ["completed", "Completados", (v, a) => `${v} de ${a.measured}`]
];

function Comparison({ report, label }: { report: Report; label: string }) {
  const { baseline, candidate, worsened, scenarios, model } = report.aggregate_metrics;
  const show = (arm: Arm | undefined, [key, , format]: (typeof METRIC)[number]) =>
    arm && arm[key] !== null ? format(arm[key] as number, arm) : "sin datos";
  return <>
    <p><strong>Resultado: {VERDICT[report.verdict]}</strong></p>
    <div className="table-scroll" tabIndex={0} role="group" aria-label={label}>
      <table>
        <caption className="small muted">{scenarios} escenarios{model ? ` · modelo ${model}` : ""}</caption>
        <thead><tr><th scope="col">Medida</th><th scope="col">Base</th><th scope="col">Candidata</th></tr></thead>
        <tbody>{METRIC.map((metric) => <tr key={metric[0]}><th scope="row">{metric[1]}</th>
          <td>{show(baseline, metric)}</td><td>{show(candidate, metric)}</td></tr>)}</tbody>
      </table>
    </div>
    {report.regressions.length ? <p className="error">Regresiones: {report.regressions.join(", ")}</p> : null}
    {worsened.length ? <p className="status-message">Empeora: {worsened.join(", ")}</p> : null}
    {report.uncertainty.length ? <p className="muted small">Incertidumbre: {report.uncertainty.join(", ")}</p> : null}
  </>;
}

export function Release({ projectId, candidateId, onExpired }: { projectId: string; candidateId: string; onExpired: () => void }) {
  const [view, setView] = useState<View>();
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const base = `/projects/${projectId}/improvement-candidates/${candidateId}`;

  const fail = useCallback((caught: unknown) => {
    if (caught instanceof ApiError && caught.status === 401) return onExpired();
    setError(caught instanceof ApiError ? say(caught.code) : "No se pudo completar.");
  }, [onExpired]);
  const load = useCallback(() => api<View>(`${base}/release`).then(setView, fail), [base, fail]);
  useEffect(() => { void load(); }, [load]);

  const send = async (path: string, body: object) => {
    setBusy(true);
    setError("");
    try {
      await api(path, { method: "POST", body: JSON.stringify(body) });
      setNote("");
    } catch (caught) { fail(caught); }
    await load();
    setBusy(false);
  };

  if (!view) return error ? <p className="error" role="alert">{error}</p> : <p role="status">Cargando…</p>;
  const can = (stage: string) => view.actions.some((action) => action.stage === stage && action.allowed);
  const approvable = view.actions.find((action) => action.stage === "APPROVED_FOR_CANARY");
  const worse = view.evaluations.find((item) => item.id === view.latestReportId)?.report?.aggregate_metrics.worsened.length;

  const act = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const stage = ((event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement).value;
    const values = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
    void send(`${base}/release-events`, {
      stage, ...(note.trim() ? { note: note.trim() } : {}),
      ...(stage === "APPROVED_FOR_CANARY" ? { reportId: view.latestReportId ?? undefined, acknowledgeWorsening: values.worse === "on" } : {}),
      ...(stage === "CANARY_RUNNING" ? { projectId: values.scope === "on" ? projectId : undefined, hours: Number(values.hours),
        maxRuns: Number(values.maxRuns), metrics: ["quality", "safety", "cost", "latency", "corrections", "completion"] } : {})
    });
  };

  return <>
    <p><strong>Estado: {STAGE[view.stage] ?? view.stage}</strong> · riesgo R4 (la propuesta declaraba {view.declaredRisk})</p>
    {error ? <p className="error" role="alert">{error}</p> : null}
    {view.events.length ? <ol>{view.events.map((item) => <li key={item.seq}>
      {STAGE[item.stage] ?? item.stage} · {when(item.createdAt)}{item.automatic ? " · automática, por canario fallido" : ""}
      {item.details.note && !item.automatic ? ` · ${item.details.note}` : ""}
    </li>)}</ol> : null}

    <h4>Evaluaciones</h4>
    {view.evaluations.length === 0 ? <p className="muted small">No hay ninguna evaluación: sin datos no hay conclusión.</p> : null}
    {view.evaluations.map((item) => <div key={item.id}>
      <p className="small">{item.phase === "CANARY" ? "Canario en sombra" : "Banco de pruebas"} · corpus {item.corpusVersion} · {when(item.createdAt)}</p>
      <details><summary>Instrucciones comparadas<span className="sr-only"> del {when(item.createdAt)}</span></summary>
        <h5>Base</h5><p>{item.baselineInstructions}</p><h5>Candidata</h5><p>{item.candidateInstructions}</p></details>
      {item.report ? <>
        <Comparison report={item.report} label={`Comparación con corpus ${item.corpusVersion}`} />
        <p className="muted small">Huella del informe: <code>{item.sha256?.slice(0, 16)}</code></p>
      </> : item.maxCostChf !== null ? <p className="status-message">Gasto aprobado hasta {item.maxCostChf} CHF. En cola
        ({item.jobStatus ?? "sin trabajo"}); el evaluador está apagado mientras no se active.</p>
        : <form className="budget-form" onSubmit={(event) => {
          event.preventDefault();
          const max = Number(new FormData(event.currentTarget).get("max"));
          void send(`/projects/${projectId}/evaluations/${item.id}/spend-approval`, { maxCostChf: max });
        }}>
          <label>Tope de gasto (CHF)<input name="max" type="number" min="0.000001" max="1000" step="any" required /></label>
          <button type="submit" disabled={busy}>Aprobar gasto y ejecutar</button>
        </form>}
    </div>)}

    {view.evaluate.allowed ? view.corpora.length && view.tasks.length ? <details>
      <summary>Nueva evaluación</summary>
      <form className="budget-form" onSubmit={(event) => {
        event.preventDefault();
        void send(`${base}/evaluations`, Object.fromEntries(new FormData(event.currentTarget)));
      }}>
        <label>Corpus<select name="corpusVersion">{view.corpora.map((item) => <option key={item.corpusVersion}>{item.corpusVersion}</option>)}</select></label>
        <label>Tarea que carga el coste<select name="taskId">{view.tasks.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>
        <label>Instrucciones base (las vigentes)<textarea name="baselineInstructions" maxLength={10000} required /></label>
        <button type="submit" disabled={busy}>Preparar evaluación</button>
      </form>
    </details> : <p className="muted small">Para evaluar hace falta un corpus de escenarios y una tarea en el proyecto.</p>
      : <p className="muted small">Evaluar no está disponible: {say(view.evaluate.reason)}</p>}

    <h4>Siguiente paso</h4>
    {view.actions.length === 0 ? <p className="muted small">El flujo ha terminado.</p> : <form className="budget-form" onSubmit={act}>
      <label>Motivo, evidencia o referencia del cambio<textarea value={note} maxLength={2000} onChange={(event) => setNote(event.target.value)} /></label>
      {approvable && worse && (approvable.allowed || approvable.reason === "WORSENING_NOT_ACKNOWLEDGED")
        ? <label><input name="worse" type="checkbox" /> Acepto lo que empeora según el último informe</label> : null}
      {can("CANARY_RUNNING") ? <fieldset>
        <legend>Canario aislado</legend>
        <p className="small">Se ejecuta en sombra: no atiende trabajo real ni toca producción. Se vigilan calidad, seguridad,
          coste, latencia, correcciones y finalización.</p>
        <label><input name="scope" type="checkbox" /> Limitado a este proyecto</label>
        <label>Duración (horas)<input name="hours" type="number" min="1" max="168" defaultValue="24" /></label>
        <label>Ejecuciones como máximo<input name="maxRuns" type="number" min="1" max="20" defaultValue="3" /></label>
      </fieldset> : null}
      {view.actions.map((action) => action.allowed
        ? <button key={action.stage} type="submit" value={action.stage} disabled={busy}>{ACTION[action.stage]}</button>
        : <p key={action.stage} className="muted small">{ACTION[action.stage]}: no disponible. {say(action.reason)}</p>)}
      {can("PROMOTED") ? <p className="small">Registrar la promoción no cambia ningún contrato: el cambio real se hace con su PR o migración revisada.</p> : null}
    </form>}
  </>;
}
