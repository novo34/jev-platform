import React, { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api.js";

// The way from an order to a running job: what is asked, what JEV understood and one confirmation.
// The server decides and repeats every check; this only shows it and says what to do when it refuses.

const ERRORS: Record<string, string> = {
  FORBIDDEN: "Tu rol no puede hacer esto en este proyecto. Pídeselo a un responsable.",
  DEVELOPER_RUNNER_DISABLED: "Los agentes están apagados en esta instalación. No se ha creado nada; pide al administrador que los active.",
  BUDGET_POLICY_REQUIRED: "El proyecto no tiene presupuesto. Pide a un administrador que lo defina en el apartado Costes del proyecto.",
  BUDGET_EXCEEDED: "El presupuesto del proyecto está agotado. Un administrador puede ampliarlo en el apartado Costes.",
  BUDGET_CURRENCY_UNSUPPORTED: "Hay costes en una moneda distinta de CHF y no se puede comprobar el presupuesto. Avisa al administrador.",
  CONTEXT_BLOCKED: "Falta información obligatoria del proyecto para preparar el trabajo. Revisa el apartado Documentos y vuelve a intentarlo.",
  STALE_CONTEXT: "Algo ha cambiado mientras se preparaba. Vuelve a confirmar.",
  RESOURCE_LOCKED: "Otro trabajo está usando esos archivos o carpetas. Espera a que termine (o descártalo) y vuelve a confirmar.",
  RISK_NOT_ALLOWED: "JEV considera este pedido de riesgo alto y no puede ejecutarlo por sí solo. Pide ayuda a un responsable técnico.",
  INTENT_NEEDS_CLARIFICATION: "Antes hay que responder las preguntas abiertas.",
  INTENT_CHANGED: "Lo que JEV había entendido ha cambiado. Revísalo de nuevo antes de confirmar.",
  INTENT_ALREADY_CLEAR: "El pedido ya no necesita aclaraciones.",
  ACCEPTANCE_CONTRACT_REQUIRED: "Faltan los criterios de aceptación. Prepáralos antes de empezar.",
  PROJECT_NOT_ACTIVE: "El proyecto está en pausa o sin activar. Un administrador puede activarlo desde su página.",
  GITHUB_IDENTITY_REQUIRED: "Primero vincula tu cuenta de GitHub en Ajustes: los cambios se publican en tu nombre.",
  SELF_DEVELOPMENT_DISABLED: "Trabajar sobre el propio JEV está apagado en el servidor.",
  GITHUB_NOT_CONNECTED: "El repositorio no está conectado a GitHub. Un administrador puede conectarlo en Ajustes.",
  REPOSITORY_NOT_FOUND: "El proyecto no tiene ese repositorio: hay que registrarlo antes.",
  CAPABILITY_BLOCKED: "Tu permiso no alcanza para encargar este trabajo. Pídeselo a un responsable.",
  REQUESTER_NOT_ALLOWED: "Tu sesión o tu permiso ya no permiten encargar este trabajo. Vuelve a entrar.",
  CREDENTIAL_IN_HANDOFF: "El texto parece contener una clave o contraseña. Quítala y vuelve a confirmar.",
  SECRET_REJECTED: "El texto parece contener una clave o contraseña. No se ha guardado.",
  INVALID_RESOURCE: "Escribe carpetas o archivos concretos del proyecto, como src/pagos. No vale todo el repositorio, ni «..», «*» o rutas desde la raíz.",
  TASK_NOT_RUNNING: "El trabajo preparado ya no se puede ejecutar. Descártalo desde su revisión y empieza de nuevo.",
  START_IN_PROGRESS: "Ya se está preparando. Espera unos segundos y pulsa Actualizar.",
  ORDER_CLOSED: "El pedido está cerrado.",
  RATE_LIMITED: "Demasiados envíos seguidos. Espera un minuto.",
  INTENT_MODEL_NOT_CONFIGURED: "No hay modelo configurado para interpretar pedidos. No se ha gastado nada.",
  INTENT_GATEWAY_NOT_CONFIGURED: "La interpretación de pedidos no está configurada en esta instalación.",
  PRICING_REQUIRED: "Falta el precio verificado del modelo. Avisa al administrador."
};
// Why a run ended, as the worker records it.
const FAILURES: Record<string, string> = {
  CHECKS_FAILED: "las comprobaciones del proyecto (compilar o pruebas) no pasaron.",
  INSTALL_FAILED: "no se pudieron instalar las dependencias del proyecto.",
  NO_TEST_SCRIPT: "el proyecto no tiene pruebas que ejecutar.",
  PROMPT_TOO_LARGE: "había demasiado que leer. Indica menos carpetas en un pedido nuevo.",
  MAX_ACTIONS: "se alcanzó el máximo de pasos permitido.",
  BUDGET_EXCEEDED: "se agotó el presupuesto.",
  cancelled: "se canceló.",
  CANCELLED: "se canceló.",
  worker_lost: "el servicio que lo ejecutaba se detuvo."
};

const DISABLED = "Los agentes están apagados en esta instalación: se pueden preparar pedidos, pero no empezarlos.";

/** The message of a refusal, or null after sending an expired session to the login. */
function explain(caught: unknown, onExpired: () => void, fallback: string): string | null {
  if (!(caught instanceof ApiError)) return fallback;
  if (caught.status === 401) { onExpired(); return null; }
  return ERRORS[caught.code] ?? fallback;
}

/** A status or error that takes the focus when it appears, so it is read and seen. */
function Outcome({ error, children }: { error?: string; children?: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (error || children) box.current?.focus(); }, [error, !!children]);
  return (
    <div ref={box} tabIndex={-1}>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {children ? <p className="status-message" role="status">{children}</p> : null}
    </div>
  );
}

export function NewRequest({ projectId, onExpired }: { projectId: string; onExpired: () => void }) {
  const [outcomes, setOutcomes] = useState([0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const requirements = outcomes.map((key) => String(values.get(`outcome-${key}`)).trim()).filter(Boolean)
      .map((description) => ({ key: `REQ-${crypto.randomUUID().slice(0, 8)}`, title: description.slice(0, 200), description }));
    const objective = String(values.get("objective")).trim();
    if (!objective || !requirements.length) return setError("Escribe qué quieres y al menos un resultado.");
    if (!window.confirm("JEV va a leer el pedido con un modelo, y eso gasta del presupuesto del proyecto. ¿Continuar?")) return;
    setBusy(true); setError("");
    try {
      const { order } = await api<{ order: { id: string } }>(`/projects/${projectId}/work-orders`,
        { method: "POST", body: JSON.stringify({ objective, requirements }) });
      window.location.hash = `#pedido/${projectId}/${order.id}`;
    } catch (caught) {
      const message = explain(caught, onExpired, "No se pudo confirmar. Mira la lista de pedidos antes de repetirlo.");
      if (message) setError(message);
      setBusy(false);
    }
  }

  return (
    <details>
      <summary>Nuevo pedido</summary>
      <form className="budget-form" onSubmit={create}>
        <label>¿Qué quieres?<textarea name="objective" required maxLength={20000} rows={3} /></label>
        {outcomes.map((key, index) => (
          <label key={key}>Resultado esperado {index + 1}
            <textarea name={`outcome-${key}`} required maxLength={20000} rows={2} autoFocus={index > 0}
              placeholder="Cómo sabrás que está bien hecho" />
          </label>
        ))}
        <div className="actions">
          {outcomes.length < 20 ? <button type="button" onClick={() => setOutcomes([...outcomes, outcomes.at(-1)! + 1])}>
            Añadir otro resultado</button> : null}
          {outcomes.length > 1 ? <button type="button" onClick={() => setOutcomes(outcomes.slice(0, -1))}>
            Quitar el último resultado</button> : null}
        </div>
        <button type="submit" className="primary" disabled={busy}>Enviar pedido</button>
        {busy ? <p role="status">JEV está leyendo el pedido…</p> : null}
        <Outcome error={error} />
      </form>
    </details>
  );
}

interface Detail {
  developerRunner: boolean;
  order: { id: string; objective: string; status: string };
  requirements: { id: string; title: string; description: string }[];
  repositories: { id: string; fullName: string }[];
  intent: null | { version: number; needsClarification: boolean; goal: string; requestedChange: string;
    inScope: string[]; outOfScope: string[]; assumptions: string[]; openQuestions: string[] };
  contract: null | { version: number; criteria: { criterion: string; verification: string }[] };
  task: null | { id: string; title: string; risk: string; status: string; hasRun: boolean; failure: string | null; stopped?: boolean;
    resources: string[] | null; objective: string | null };
}

const List = ({ title, items, empty }: { title: string; items: string[]; empty: string }) => <>
  <h3>{title}</h3>
  {items.length ? <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul> : <p className="muted">{empty}</p>}
</>;

export function Order({ projectId, orderId, onExpired }: { projectId: string; orderId: string; onExpired: () => void }) {
  const base = `/projects/${projectId}/orders/${orderId}`;
  const [data, setData] = useState<Detail>();
  const [failure, setFailure] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState("");

  const load = useCallback(() => api<Detail>(base).then((value) => { setData(value); setFailure(""); }, (caught) => {
    const message = explain(caught, onExpired, "No se pudo cargar el pedido.");
    if (message) setFailure(caught instanceof ApiError && caught.status === 404 ? "No se encontró el pedido." : message);
  }), [base, onExpired]);
  useEffect(() => { void load(); }, [load]);

  async function run(task: () => Promise<void>) {
    setBusy(true); setError("");
    try {
      await task();
    } catch (caught) {
      const message = explain(caught, onExpired, "No se pudo completar. Pulsa Actualizar y vuelve a intentarlo.");
      if (message) setError(message);
    }
    await load();
    setBusy(false);
  }

  const prepareContract = () => api(`${base}/acceptance-contract`, { method: "POST" });

  function clarify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const answers = String(new FormData(event.currentTarget).get("answers")).trim();
    if (!answers || !window.confirm("JEV va a releer el pedido con un modelo, y eso gasta del presupuesto. ¿Continuar?")) return;
    void run(async () => {
      const { stillBlocked } = await api<{ stillBlocked: boolean }>(`${base}/clarifications`,
        { method: "POST", body: JSON.stringify({ answers }) });
      if (!stillBlocked) await prepareContract();
    });
  }

  function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const { task, intent, contract } = data!;
    const field = (name: string) => String(values.get(name) ?? "").trim();
    void run(async () => {
      const { taskId } = await api<{ taskId: string }>(`${base}/start`, { method: "POST", body: JSON.stringify({
        title: task?.title ?? field("title"), risk: task ? (task.risk === "R0" ? "R0" : "R1") : field("risk"),
        objective: task?.objective ?? field("objective"),
        resources: task?.resources ?? field("resources").split("\n").map((entry) => entry.trim()).filter(Boolean),
        ...(field("repository") ? { repositoryId: field("repository") } : {}),
        intentVersion: intent!.version, contractVersion: contract!.version
      }) });
      setStarted(taskId);
    });
  }

  const header = <header>
    <p className="eyebrow"><a href={`#proyecto/${projectId}`}>Proyecto</a> · Pedido</p>
    <h1>{data?.order.objective ?? "Pedido"}</h1>
    <button type="button" disabled={busy} onClick={() => void load()}>Actualizar</button>
  </header>;
  if (failure) return <>{header}<p className="error" role="alert">{failure}</p></>;
  if (!data) return <>{header}<p role="status">Cargando pedido…</p></>;
  const { intent, contract, task } = data;
  const running = task?.hasRun ? (task.failure ? "" : task.id) : started;

  return (
    <>
      {header}
      {!data.developerRunner ? <p className="error" role="alert">{DISABLED}</p> : null}
      {intent ? <section className="panel" aria-labelledby="intent-title">
        <h2 id="intent-title">Lo que JEV ha entendido</h2>
        <p><strong>Objetivo:</strong> {intent.goal}</p>
        <p><strong>Cambio pedido:</strong> {intent.requestedChange}</p>
        <List title="Incluye" items={intent.inScope} empty="Sin detallar." />
        <List title="Fuera de alcance" items={intent.outOfScope} empty="No se ha excluido nada." />
        {intent.assumptions.length ? <List title="Da por supuesto" items={intent.assumptions} empty="" /> : null}
        <List title="Preguntas abiertas" items={intent.openQuestions} empty="Ninguna." />
        <List title="Resultados que pediste" items={data.requirements.map((item) => item.description)} empty="Ninguno." />
      </section> : <p className="error" role="alert">Este pedido no tiene una lectura de JEV: crea uno nuevo para empezar un trabajo.</p>}

      {contract ? <section className="panel" aria-labelledby="criteria-title">
        <h2 id="criteria-title">Criterios de aceptación</h2>
        <ul className="rows">{contract.criteria.map((item, index) => <li key={index}>
          {item.criterion}<p className="muted small">Se comprueba: {item.verification}</p>
        </li>)}</ul>
      </section> : null}

      <section className="panel" aria-labelledby="start-title">
        <h2 id="start-title">{task?.stopped ? "Trabajo detenido" : running ? "Trabajo en marcha" : intent?.needsClarification ? "Faltan aclaraciones" : "Empezar el trabajo"}</h2>
        {running ? null : !intent ? <p className="muted">No se puede empezar.</p>
          : intent.needsClarification ? <form className="budget-form" onSubmit={clarify}>
            <label>Responde a las preguntas abiertas<textarea name="answers" required maxLength={10000} rows={4} /></label>
            <button type="submit" className="primary" disabled={busy}>Enviar respuestas</button>
          </form>
          : !contract ? <>
            <p>Antes de empezar, JEV tiene que escribir cómo se dará por bueno el resultado.</p>
            <button type="button" className="primary" disabled={busy} onClick={() => {
              if (window.confirm("Preparar los criterios usa un modelo y gasta del presupuesto. ¿Continuar?")) {
                void run(async () => { await prepareContract(); });
              }
            }}>Preparar los criterios de aceptación</button>
          </>
          : <form className="budget-form" onSubmit={start}>
            {task ? <>
              {task.failure ? <p className="error" role="alert">El intento anterior falló:{" "}
                {FAILURES[task.failure] ?? `hubo un problema técnico (${task.failure}).`}</p> : null}
              <p>{task.failure ? "Puedes intentarlo otra vez con lo mismo, sin crear otra tarea. Puede gastar de nuevo."
                : "Ya hay un trabajo preparado a medias. Se continúa con lo mismo, sin crear otro."}</p>
              <p className="small"><strong>{task.title}</strong> · riesgo {task.risk}
                {task.resources ? ` · puede tocar: ${task.resources.join(", ")}` : ""}</p>
              <p className="small"><a href={`#revision/${task.id}`}>Ver la tarea preparada</a> (desde ahí se puede descartar)</p>
            </> : null}
            {!task ? <label>Título del trabajo<input name="title" required maxLength={512} /></label> : null}
            {!task ? <label>Riesgo
              <select name="risk" defaultValue="R1" aria-describedby="risk-help">
                <option value="R0">R0 · mínimo</option>
                <option value="R1">R1 · bajo</option>
              </select>
            </label> : null}
            {!task ? <p id="risk-help" className="muted small">R0: textos o documentación. R1: un cambio pequeño y fácil de deshacer.
              Los cambios de más riesgo (datos, accesos, producción) no se ejecutan desde aquí.</p> : null}
            {!task && data.repositories.length > 1 ? <label>Repositorio
              <select name="repository">{data.repositories.map((item) => <option key={item.id} value={item.id}>{item.fullName}</option>)}</select>
            </label> : null}
            {!task?.resources ? <label>Carpetas o archivos que puede tocar (uno por línea)
              <textarea name="resources" required rows={3} maxLength={5000} placeholder="src/pagos" />
            </label> : null}
            {!task?.objective ? <label>Qué debe conseguir este paso
              <input name="objective" required maxLength={512} defaultValue={intent.requestedChange.slice(0, 512)} />
            </label> : null}
            <label className="check"><input type="checkbox" required />
              He revisado lo que JEV ha entendido y autorizo este trabajo; puede gastar del presupuesto</label>
            <button type="submit" className="primary" disabled={busy || !data.developerRunner}>Empezar el trabajo</button>
          </form>}
        {busy ? <p role="status">Preparando…</p> : null}
        <Outcome error={error}>
          {running ? <>{task?.stopped ? "El trabajo se paró y puede haber publicado un cambio. Decide desde su revisión qué hacer." : "El trabajo está pedido."}{" "}<a href={`#revision/${running}`}>Ver la revisión de la tarea</a></> : null}
        </Outcome>
      </section>
    </>
  );
}
