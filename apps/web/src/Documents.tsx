import React, { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api.js";
import { when } from "./Dashboard.js";

// PLT-043. Documents, plans and evidence of one project, and the documentation impact of its tasks. States,
// staleness and permissions come from the server. Artifact content is untrusted: always shown as plain text.
type Decision = "PENDING" | "APPROVE" | "REQUEST_CHANGES" | "REJECT";
interface Item {
  artifact_id: string; kind: string; title: string; revision: number; updatedAt: string; decision: Decision;
  stale: boolean; decisionRevision: number | null; unresolvedComments: number;
}
interface Impact {
  impact_id: string; taskId: string; taskTitle: string; severity: "CRITICAL" | "NON_CRITICAL"; blocking: boolean;
  document: Record<string, string[]>; createdAt: string; createdBy: string; outcome: "RESOLVED" | "ACCEPTED" | null;
  reason: string | null; resolvedBy: string | null;
}
interface List {
  project: string; canWrite: boolean; canDecide: boolean; artifacts: Item[]; impacts: Impact[];
  tasks: Array<{ id: string; title: string; status: string; documentation: string }>;
}
interface Detail {
  artifact: { artifact_id: string; kind: string; title: string; latestRevision: number };
  canWrite: boolean; canDecide: boolean; revision: number; content: string; content_sha256: string;
  revisions: Array<{ revision: number; createdAt: string; author: string | null }>;
  review: { decision: Decision };
  comments: Array<{ comment_id: string; revision: number; selector: string; text: string; author: string; createdAt: string;
    status: "OPEN" | "RESOLVED" | "SUPERSEDED"; resolution: string | null; resolvedBy: string | null }>;
  decisions: Array<{ revision: number; decision: Decision; reason: string; decidedBy: string; createdAt: string; stale: boolean }>;
}
/** Sends one write and reloads; false when it was not done. */
type Send = (path: string, body: object, done: string) => Promise<boolean>;

const KIND: Record<string, string> = { PRD: "PRD", SPEC: "SPEC", ROADMAP: "Roadmap", ADR: "ADR", PLAN: "Plan", EVIDENCE: "Evidencia" };
const DECISION = { PENDING: "Sin decidir", APPROVE: "Aprobado", REQUEST_CHANGES: "Cambios solicitados", REJECT: "Rechazado" };
const DECIDE = { APPROVE: "Aprobar", REQUEST_CHANGES: "Pedir cambios", REJECT: "Rechazar" };
const TONE = { PENDING: "badge", APPROVE: "badge ok", REQUEST_CHANGES: "badge warn", REJECT: "badge bad" };
const COMMENT = { OPEN: "Abierto", RESOLVED: "Resuelto", SUPERSEDED: "De una revisión anterior" };
const STATE: Record<string, [string, string]> = {
  NOT_EVALUATED: ["Sin evaluar", "badge"], BLOCKING: ["Bloquea la entrega", "badge bad"],
  PENDING: ["Pendiente, no bloquea", "badge warn"], EVALUATED: ["Evaluado", "badge ok"]
};
const LISTS = [["affected_artifacts", "Documentos afectados"], ["required_updates", "Actualizaciones obligatorias"],
  ["optional_updates", "Actualizaciones opcionales"], ["no_change_rationale", "Por qué no hace falta cambiar"],
  ["trace_links", "Trazas"], ["drift_findings", "Desfases encontrados"]] as const;
const ERRORS: Record<string, string> = {
  FORBIDDEN: "Tu rol no permite esta acción.",
  NOT_FOUND: "No se encontró. Puede que no exista o que no tengas acceso.",
  REVISION_STALE: "Hay una revisión más nueva que la que estabas viendo. Vuelve a cargarla y revísala.",
  SELECTOR_NOT_FOUND: "El fragmento citado no aparece tal cual en esta revisión.",
  CREDENTIAL_REJECTED: "El texto parece contener una clave o contraseña. No se ha guardado.",
  ALREADY_DECIDED: "Esta revisión ya tiene una decisión. Para cambiarla hace falta una revisión nueva.",
  ALREADY_RESOLVED: "Este impacto ya estaba resuelto.",
  NO_CHANGES: "La revisión es igual a la anterior.",
  RATIONALE_REQUIRED: "Si no hay actualizaciones, explica por qué.",
  CRITICAL_WITHOUT_FINDINGS: "Un impacto crítico necesita una actualización obligatoria o un desfase encontrado.",
  REASON_REQUIRED: "Escribe el motivo.",
  CONFLICT: "Alguien se adelantó. Revisa el estado antes de repetirlo."
};
const message = (caught: unknown) => (caught instanceof ApiError && ERRORS[caught.message]) || "No se pudo completar. Inténtalo de nuevo.";
const fields = (form: HTMLFormElement) => Object.fromEntries(new FormData(form)) as Record<string, string>;
const lines = (value: string) => [...new Set(value.split("\n").map((line) => line.trim()).filter(Boolean))];

/** A form that stays filled when the server refuses it. */
function Form({ send, path, body, done, label, busy, children }: {
  send: Send; path: string; body: (values: Record<string, string>) => object; done: string; label: string;
  busy: boolean; children: React.ReactNode;
}) {
  return (
    <form className="budget-form" onSubmit={(event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const form = event.currentTarget;
      void send(path, body(fields(form)), done).then((ok) => { if (ok) form.reset(); });
    }}>
      {children}
      <button type="submit" className="primary" disabled={busy}>{label}</button>
    </form>
  );
}

export function Documents({ projectId, onExpired }: { projectId: string; onExpired: () => void }) {
  const base = `/projects/${projectId}`;
  const [list, setList] = useState<List>();
  const [chosen, setChosen] = useState<{ id: string; revision?: number }>();
  const [detail, setDetail] = useState<Detail>();
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selector, setSelector] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLPreElement>(null);

  const fail = useCallback((caught: unknown) => {
    if (caught instanceof ApiError && caught.status === 401) return onExpired();
    setError(message(caught));
  }, [onExpired]);

  useEffect(() => {
    let current = true;
    api<List>(`${base}/artifacts`).then((value) => { if (current) setList(value); }, (caught: unknown) => { if (current) fail(caught); });
    return () => { current = false; };
  }, [base, version, fail]);

  useEffect(() => {
    if (!chosen) return;
    // A late answer of an earlier selection is dropped.
    let current = true;
    api<Detail>(`${base}/artifacts/${chosen.id}${chosen.revision ? `?revision=${chosen.revision}` : ""}`)
      .then((value) => { if (current) setDetail(value); }, (caught: unknown) => { if (current) fail(caught); });
    return () => { current = false; };
  }, [base, chosen, version, fail]);

  const open = (id: string, revision?: number) => {
    setError(""); setNotice(""); setSelector("");
    if (detail?.artifact.artifact_id !== id) setDetail(undefined);
    setChosen({ id, revision });
  };
  const shownId = detail?.artifact.artifact_id;
  useEffect(() => { heading.current?.focus(); }, [shownId]);

  const send: Send = async (path, body, done) => {
    setBusy(true); setError(""); setNotice("");
    try {
      await api(`${base}${path}`, { method: "POST", body: JSON.stringify(body) });
      setNotice(done);
      return true;
    } catch (caught) {
      fail(caught);
      return false;
    } finally {
      setBusy(false);
      setVersion((old) => old + 1);
    }
  };

  const view = detail && chosen && detail.artifact.artifact_id === chosen.id ? detail : undefined;
  const latest = view?.revision === view?.artifact.latestRevision;
  const source = view && `/artifacts/${view.artifact.artifact_id}`;
  const exact = view && { revision: view.revision, sha256: view.content_sha256 };
  const quoteSelection = () => {
    const selection = window.getSelection();
    const found = selection && content.current?.contains(selection.anchorNode) && content.current.contains(selection.focusNode)
      ? selection.toString() : "";
    if (found.trim()) setSelector(found.slice(0, 500));
    else setError("Selecciona antes un fragmento del texto de la revisión.");
  };

  return (
    <>
      <header>
        <p className="eyebrow"><a href={`#proyecto/${projectId}`}>Proyecto{list ? ` ${list.project}` : ""}</a> · Documentos</p>
        <h1>Documentos y revisiones</h1>
      </header>
      {error ? <p className="error" role="alert">{error}</p> : null}
      <p className="status-message" role="status">{notice || (!list && !error ? "Cargando documentos…" : "")}</p>

      {list ? <>
        <section className="panel" aria-labelledby="impacts-title">
          <h2 id="impacts-title">Impacto en la documentación</h2>
          <p className="muted small">Un impacto crítico sin resolver impide aprobar y fusionar su tarea. «Sin evaluar» no
            significa que no haya impacto: nadie lo ha registrado todavía, y no bloquea.</p>
          {list.impacts.length === 0 ? <p className="muted">No hay impactos registrados.</p> : <ul className="rows">
            {list.impacts.map((impact) => <li key={impact.impact_id}>
              <div className="row-heading"><h3>{impact.taskTitle}</h3>
                <span className={impact.blocking ? "badge bad" : impact.outcome ? "badge ok" : "badge warn"}>
                  {impact.blocking ? "Bloquea la entrega" : impact.outcome === "RESOLVED" ? "Resuelto"
                    : impact.outcome === "ACCEPTED" ? "Aceptado" : "No bloquea"}</span></div>
              <p className="muted small">{impact.severity === "CRITICAL" ? "Crítico" : "No crítico"} · {impact.createdBy} ·{" "}
                {when(impact.createdAt)} · <a href={`#revision/${impact.taskId}`}>Ver la tarea</a></p>
              <dl className="small">{LISTS.filter(([name]) => impact.document[name]?.length).map(([name, title]) =>
                <React.Fragment key={name}><dt>{title}</dt><dd>{impact.document[name]!.join(" · ")}</dd></React.Fragment>)}</dl>
              {impact.outcome ? <p className="small">{impact.resolvedBy}: {impact.reason}</p>
                : list.canDecide ? <details>
                  <summary>Resolver o aceptar<span className="sr-only"> el impacto de {impact.taskTitle}</span></summary>
                  <Form send={send} busy={busy} path={`/documentation-impacts/${impact.impact_id}/resolution`}
                    body={(values) => values} done="Impacto cerrado." label="Guardar">
                    <label>Cómo se cierra
                      <select name="outcome">
                        <option value="RESOLVED">Resuelto: la documentación ya está al día</option>
                        <option value="ACCEPTED">Aceptado: se entrega así</option>
                      </select>
                    </label>
                    <label>Motivo<textarea name="reason" required maxLength={5000} rows={3} /></label>
                  </Form>
                </details> : null}
            </li>)}
          </ul>}
          {list.tasks.length ? <details>
            <summary>Estado por tarea</summary>
            <ul className="rows">{list.tasks.map((task) => <li key={task.id}>
              <div className="row-heading"><a href={`#revision/${task.id}`}>{task.title}</a>
                <span className={STATE[task.documentation]?.[1] ?? "badge"}>{STATE[task.documentation]?.[0] ?? task.documentation}</span></div>
            </li>)}</ul>
          </details> : null}
          {list.canWrite && list.tasks.length ? <details>
            <summary>Registrar impacto</summary>
            <Form send={send} busy={busy} path="/documentation-impacts" done="Impacto registrado." label="Registrar"
              body={(values) => ({ taskId: values.taskId, severity: values.severity,
                ...Object.fromEntries(LISTS.map(([name]) => [name, lines(values[name]!)])) })}>
              <label>Tarea<select name="taskId">{list.tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}</select></label>
              <label>Gravedad<select name="severity">
                <option value="NON_CRITICAL">No crítico</option>
                <option value="CRITICAL">Crítico: bloquea la entrega</option>
              </select></label>
              {LISTS.map(([name, title]) => <label key={name}>{title} (uno por línea)<textarea name={name} rows={2} /></label>)}
            </Form>
          </details> : null}
        </section>

        <section className="panel" aria-labelledby="artifacts-title">
          <h2 id="artifacts-title">Documentos, planes y evidencia</h2>
          {list.artifacts.length === 0 ? <p className="muted">Todavía no hay nada que revisar.</p> : <ul className="rows">
            {list.artifacts.map((item) => <li key={item.artifact_id}>
              <div className="row-heading">
                <h3><button type="button" aria-current={chosen?.id === item.artifact_id ? "true" : undefined}
                  onClick={() => open(item.artifact_id)}>{item.title}</button></h3>
                <span className={item.stale ? "badge warn" : TONE[item.decision]}>
                  {item.stale ? `Desfasado: la decisión era de la revisión ${item.decisionRevision}` : DECISION[item.decision]}</span>
              </div>
              <p className="muted small">{KIND[item.kind]} · revisión {item.revision} · {when(item.updatedAt)}
                {item.unresolvedComments ? ` · comentarios sin resolver: ${item.unresolvedComments}` : ""}</p>
            </li>)}
          </ul>}
          {list.canWrite ? <details>
            <summary>Nuevo documento</summary>
            <Form send={send} busy={busy} path="/documents" body={(values) => values} done="Documento creado." label="Crear">
              <label>Tipo<select name="kind">{["PRD", "SPEC", "ROADMAP", "ADR"].map((kind) =>
                <option key={kind} value={kind}>{KIND[kind]}</option>)}</select></label>
              <label>Título<input name="title" required maxLength={200} /></label>
              <label>Contenido (Markdown, se muestra como texto)<textarea name="content" required maxLength={200000} rows={8} /></label>
            </Form>
          </details> : null}
        </section>
      </> : null}

      {chosen && !view && !error ? <p role="status">Cargando revisión…</p> : null}
      {view ? <section className="panel" aria-labelledby="revision-title">
        <h2 id="revision-title" ref={heading} tabIndex={-1}>{view.artifact.title}</h2>
        <label>Revisión
          <select value={view.revision} onChange={(event) => open(view.artifact.artifact_id, Number(event.target.value))}>
            {view.revisions.map((entry) => <option key={entry.revision} value={entry.revision}>
              {entry.revision} · {when(entry.createdAt)}{entry.author ? ` · ${entry.author}` : ""}</option>)}
          </select>
        </label>
        <p><span className={TONE[view.review.decision]}>{DECISION[view.review.decision]}</span>{" "}
          {latest ? null : <span className="badge warn">Hay una revisión más nueva</span>}</p>
        <p className="muted small">SHA-256 <code>{view.content_sha256}</code></p>
        <pre className="reason" ref={content} tabIndex={0} aria-label={`Contenido de la revisión ${view.revision}`}>{view.content}</pre>

        <h3>Comentarios</h3>
        {view.comments.length === 0 ? <p className="muted">No hay comentarios.</p> : <ul className="rows">
          {view.comments.map((comment) => <li key={comment.comment_id}>
            <div className="row-heading"><strong>{comment.author}</strong>
              <span className={comment.status === "RESOLVED" ? "badge ok" : "badge warn"}>{COMMENT[comment.status]}</span></div>
            <p className="muted small">Revisión {comment.revision} · {when(comment.createdAt)}</p>
            <blockquote><pre className="reason">{comment.selector}</pre></blockquote>
            <p>{comment.text}</p>
            {comment.resolution !== null ? <p className="small">Resuelto por {comment.resolvedBy}: {comment.resolution}</p>
              : view.canWrite ? <details>
                <summary>Resolver<span className="sr-only"> el comentario de {comment.author}</span></summary>
                <Form send={send} busy={busy} path={`${source}/comments/${comment.comment_id}/resolution`}
                  body={(values) => values} done="Comentario resuelto." label="Marcar como resuelto">
                  <label>Cómo se ha resuelto<textarea name="text" required maxLength={5000} rows={2} /></label>
                </Form>
              </details> : null}
          </li>)}
        </ul>}

        {view.canWrite ? <details key={`comment-${view.artifact.artifact_id}-${view.revision}`}>
          <summary>Comentar un fragmento</summary>
          <Form send={(path, body, done) => send(path, body, done).then((ok) => { if (ok) setSelector(""); return ok; })}
            busy={busy} path={`${source}/comments`} body={(values) => ({ ...exact!, selector, text: values.text })}
            done="Comentario añadido." label="Comentar">
            <button type="button" onClick={quoteSelection}>Usar el texto seleccionado</button>
            <label>Fragmento citado (tal como aparece)
              <textarea required maxLength={500} rows={2} value={selector} onChange={(event) => setSelector(event.target.value)} />
            </label>
            <label>Comentario<textarea name="text" required maxLength={5000} rows={3} /></label>
          </Form>
        </details> : null}

        {view.canWrite && latest && view.artifact.artifact_id.startsWith("document:")
          ? <details key={`revise-${view.artifact.artifact_id}-${view.revision}`}>
            <summary>Nueva revisión</summary>
            <Form send={send} busy={busy} path={`${source}/revisions`} done="Revisión creada." label="Guardar revisión"
              body={(values) => ({ baseRevision: view.revision, content: values.content })}>
              <label>Contenido<textarea name="content" required maxLength={200000} rows={8} defaultValue={view.content} /></label>
            </Form>
          </details> : null}

        <h3>Decisiones</h3>
        {view.decisions.length === 0 ? <p className="muted">Todavía no hay decisiones.</p> : <ul className="rows">
          {view.decisions.map((decision) => <li key={decision.revision}>
            <strong>{DECISION[decision.decision]}</strong> por {decision.decidedBy}
            <span className="muted small"> · revisión {decision.revision} · {when(decision.createdAt)}
              {decision.stale ? " · ya no vigente" : ""}</span>
            {decision.reason ? <p>{decision.reason}</p> : null}
          </li>)}
        </ul>}
        {view.canDecide && latest && view.review.decision === "PENDING"
          ? <form className="budget-form" key={`decide-${view.artifact.artifact_id}-${view.revision}`}
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              const decision = (event.nativeEvent as SubmitEvent).submitter!.getAttribute("value") as keyof typeof DECIDE;
              const reason = fields(event.currentTarget).reason!.trim();
              if (decision !== "APPROVE" && !reason) return setError(ERRORS.REASON_REQUIRED!);
              if (!window.confirm(`${DECIDE[decision]} la revisión ${view.revision}. No se puede deshacer. ¿Continuar?`)) return;
              void send(`${source}/decisions`, { ...exact!, decision, reason }, "Decisión registrada.");
            }}>
            <label>Motivo (obligatorio para pedir cambios o rechazar)<textarea name="reason" maxLength={5000} rows={3} /></label>
            <div className="actions">
              {(Object.keys(DECIDE) as Array<keyof typeof DECIDE>).map((decision) =>
                <button key={decision} type="submit" value={decision} disabled={busy}
                  className={decision === "APPROVE" ? "primary" : decision === "REJECT" ? "danger" : undefined}>{DECIDE[decision]}</button>)}
            </div>
          </form> : null}
      </section> : null}
    </>
  );
}
