import React, { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { AdaptiveDetail, type TaskAdaptive } from "./Adaptive.js";
import { api, ApiError } from "./api.js";
import { Badge, when } from "./Dashboard.js";
import { VisualReview, type VisualData } from "./Visual.js";

// PLT-021. Human review of one task. The server says what exists and what is
// allowed; a decision carries the deployment and SHA shown on this screen.
type Decision = "APPROVED" | "CHANGES_REQUESTED" | "REJECTED";
interface Action { allowed: boolean; reasons: string[] }
interface AgentRun { status: string; error: string | null; verdict: string | null }
type Launch = "REWORK" | "VERIFY" | "NEXT";
interface Coordination {
  roles: Array<{ role: string; state: string }>;
  turn: string | null;
  stepId: string | null;
  blockers: Array<{ code: string; stepIds?: string[]; taskId?: string; taskTitle?: string }>;
  steps: Array<{ stepId: string; objective: string; state: string; waitingOn: string[] }>;
  holds: string[];
  handovers: Array<{ at: string; to: string; actorType: string | null; cause: string | null }>;
}
interface ReviewData {
  task: { id: string; projectId: string; projectName: string; title: string; status: string; risk: string;
    criteria: unknown[]; objective: string | null };
  repository: { id: string; fullName: string } | null;
  staging: { id: string; status: string; url: string | null; revision: string; createdAt: string; environment: string;
    newerRevision: string | null; stages: Array<{ stage: string; status: string }> | null } | null;
  commitSha: string | null;
  stagingRun: { status: string; reason: string | null } | null;
  rollback?: (Action & { fromRevision: string | null; toRevision: string | null; migrationsApplied: boolean;
    run: { status: string; reason: string | null; outcome: string | null } | null }) | null;
  pullRequest: { number: number; url: string } | null;
  changes: { complete: boolean; files: Array<{ path: string; deleted: boolean }> } | null;
  migrations: { ids: string[]; undetermined: boolean };
  promotion: { production_pr: string; promoted_commit: string; source_commit: string;
    promoted_migration_ids: string[]; migrations_undetermined: boolean } | null;
  report: { source: "SIGNED_REPORT" | "VERIFIER_RUN"; verdict: string | null; commitSha: string | null; issuer: string | null; issuedAt: string | null;
    reasons: string[]; criteria: Array<{ id: string; criterion: string; verdict: string; reason: string }>;
    evidence: Array<{ id: string; result: string; reference: string }> } | null;
  selfDevelopment?: { enabled: boolean; rollbackProven: boolean } | null;
  canJustify: boolean;
  canWrite?: boolean;
  adaptive?: TaskAdaptive | null;
  visual?: VisualData | null;
  hygiene: { commitSha: string; status: string; blockers: string[]; hygieneOnly: boolean;
    health?: { cleanup_debt_score: number; baseline_cleanup_debt_score: number };
    report?: { classifications: Array<{ item: string; classification: string }> };
    justifications: Array<{ key: string; reason: string; expiresAt: string; actorName: string | null }> } | null;
  agents: { rework: Action & { motive: Array<{ source: string; text: string }>; run: AgentRun | null };
    verify: Action & { sameHead: boolean; run: AgentRun | null } };
  decisions: Array<{ id: string; decision: Decision; stale: boolean; commitSha: string | null; createdAt: string;
    comment: string | null; actorName: string }>;
  actions: { sendToStaging: Action & { commitSha: string | null }; approve: Action; requestChanges: Action; reject: Action;
    merge: Action & { unconfirmedCommandId: string | null }; discard?: Action; nextStep?: Action };
  coordination?: Coordination;
}

const REASON: Record<string, string> = {
  ROLE_NOT_ALLOWED: "Tu rol no puede decidir en este proyecto (se necesita ADMIN o PROJECT_MANAGER).",
  ADMIN_REQUIRED: "Solo un ADMIN puede fusionar a producción.",
  TASK_NOT_IN_REVIEW: "La tarea no admite esta decisión en su estado actual.",
  TASK_NOT_APPROVED: "La tarea todavía no está aprobada.",
  NO_STAGING_DEPLOYMENT: "La tarea no tiene un despliegue de staging.",
  STAGING_NOT_READY: "El despliegue de staging no está listo.",
  STAGING_URL_MISSING: "El despliegue no tiene una URL web válida.",
  VISUAL_STAGING_REQUIRED: "Es un pedido visual: hace falta un despliegue de staging listo, con URL, del último commit de la tarea y sin otro despliegue posterior.",
  REVISION_NOT_INTEGRATED: "No consta qué commit de la tarea contiene la revisión desplegada.",
  NO_PULL_REQUEST: "La tarea no tiene una única pull request registrada.",
  ALREADY_MERGED: "La pull request ya se fusionó.",
  MERGE_OUTCOME_UNKNOWN: "Hay una fusión anterior sin resultado confirmado; quien la lanzó puede comprobarla en Producción.",
  MERGE_NOT_CONFIRMED: "GitHub todavía no muestra la pull request como fusionada. Pasados 10 minutos, al comprobarlo de nuevo se da por no hecha.",
  MIGRATIONS_NOT_CONFIRMED: "Falta confirmar las migraciones de la tarea.",
  MIGRATIONS_MISMATCH: "La lista de migraciones confirmada no coincide con la que cambia la tarea.",
  APPROVAL_WITHOUT_MIGRATIONS: "La aprobación es anterior a la confirmación de migraciones. Pide cambios y vuelve a aprobar.",
  PRODUCTION_BRANCH_NOT_MAIN: "Solo se promociona a main y la rama principal del repositorio es otra.",
  GITHUB_NOT_CONFIGURED: "La conexión con GitHub no está configurada en el servidor.",
  DOCUMENTATION_IMPACT_UNRESOLVED: "Hay un impacto crítico en la documentación sin resolver. Revísalo en Documentos del proyecto.",
  MERGE_POLICY_NOT_CONFIGURED: "El servidor no tiene configurada la política de fusión.",
  GITHUB_IDENTITY_REQUIRED: "Conecta tu identidad de GitHub en Ajustes.",
  REPOSITORY_NOT_CONNECTED: "El repositorio no está conectado a la GitHub App.",
  APPROVAL_MISSING: "No hay una aprobación vigente para este commit y esta pull request.",
  SIGNED_EVIDENCE_MISSING: "Falta una verificación independiente firmada y vigente para este commit. " +
    "JEV todavía no tiene un componente que la produzca.",
  REVIEW_STALE: "El despliegue o el commit cambiaron desde que cargaste la página.",
  COMMENT_REQUIRED: "Escribe un comentario.",
  GITHUB_CONFLICT: "GitHub informa de un conflicto o de una operación ya en curso.",
  STAGING_DISABLED: "El envío a staging está desactivado en el servidor.",
  STAGING_IN_PROGRESS: "Ya hay un despliegue de staging en curso en este repositorio.",
  STAGING_NOT_CONFIGURED: "El repositorio no tiene staging configurado (rama, URL y base de datos de pruebas).",
  PROJECT_NOT_ACTIVE: "El proyecto está en pausa.",
  TASK_NOT_VERIFIED: "La tarea ya no está verificada y pendiente de envío.",
  NOT_SIGNED: "La tarea no tiene una verificación firmada vigente para este commit. Sin firma no se puede integrar.",
  SHA_MOVED: "La rama de la tarea ha cambiado desde la verificación: ese commit ya no es el último.",
  GITHUB_FORBIDDEN: "GitHub o el servidor han rechazado la integración: revisa la firma, la rama de staging y tus permisos.",
  GITHUB_UNAVAILABLE: "GitHub no responde. Vuelve a intentarlo: no se duplica nada.",
  GITHUB_RATE_LIMITED: "GitHub limita las peticiones. Espera unos minutos y vuelve a intentarlo.",
  DEVELOPER_RUNNER_DISABLED: "El agente desarrollador está apagado en el servidor.",
  VERIFIER_RUNNER_DISABLED: "El agente verificador está apagado en el servidor.",
  TASK_NOT_REWORKABLE: "La tarea no admite una corrección en su estado actual.",
  TASK_NOT_VERIFYING: "La tarea no está pendiente de verificación.",
  RUN_EXISTS: "Ya hay un agente trabajando en esta tarea, o este commit ya tiene verificación.",
  BRANCH_MOVED: "Alguien ha subido a la rama un commit que no publicó JEV. No se sobrescribe: revísalo en GitHub.",
  PULL_REQUEST_UNAVAILABLE: "No se pudo leer la pull request en GitHub. Vuelve a intentarlo.",
  CI_PENDING: "El CI del último commit sigue en curso. Vuelve a intentarlo cuando termine.",
  CI_ABSENT: "Todavía no hay resultado de CI para el último commit.",
  STALE_CONTEXT: "El pedido o sus criterios cambiaron mientras se preparaba. Vuelve a intentarlo.",
  STALE_BLUEPRINT: "El plan de la tarea cambió mientras se preparaba. Vuelve a intentarlo.",
  CONTEXT_BLOCKED: "No se puede reunir el contexto que necesita el agente.",
  CAPABILITY_BLOCKED: "Tus permisos o los del agente no alcanzan para este paso.",
  RISK_NOT_ALLOWED: "El riesgo de la tarea ya no permite que la haga un agente.",
  REQUESTER_NOT_ALLOWED: "Tu sesión o tus permisos no permiten lanzar el agente.",
  CREDENTIAL_IN_HANDOFF: "El paso contiene un texto con forma de credencial.",
  DEPENDENCIES_PENDING: "El paso depende de otros que no han terminado bien.",
  RESOURCE_LOCKED: "Otra tarea activa del repositorio está usando estos archivos.",
  NO_NEXT_STEP: "No queda ningún paso del plan por ejecutar.",
  TASK_NOT_RUNNING: "La tarea no está en ejecución.",
  TASK_NOT_DISCARDABLE: "Solo se descarta una tarea con cambios solicitados, bloqueada o fallida.",
  NOTHING_TO_ROLL_BACK: "Staging no está roto por esta tarea: no hay nada que deshacer.",
  NO_PREVIOUS_READY: "No hay ninguna versión anterior de este entorno que se desplegara correctamente.",
  SELF_DEVELOPMENT_DISABLED: "Trabajar sobre el propio JEV está apagado en el servidor.",
  ROLLBACK_NOT_PROVEN: "Antes de llevar JEV a main hay que probar una vuelta atrás en el staging de este repositorio."
};
const ROLLBACK_HINT = "Vuelve a desplegar en staging la última versión que funcionó. No toca ramas, main ni producción, " +
  "y la tarea sigue como está. Los datos se conservan y las migraciones de base de datos NO se deshacen: " +
  "comprueba que la versión anterior funciona con el esquema actual.";
const SOURCE: Record<string, string> = { REVIEW: "Comentario de la revisión", VERIFIER: "Verificador",
  STAGING: "Envío a staging", RUN: "Último intento del agente" };
const RUN_STATUS: Record<string, string> = { QUEUED: "En cola", RUNNING: "Trabajando", SUCCEEDED: "Terminado",
  FAILED: "Fallido", CANCELLED: "Cancelado" };
const LAUNCH: Record<Launch, { path: string; title: string; done: string; hint: string }> = {
  REWORK: { path: "rework", title: "Volver a trabajar", done: "El agente desarrollador tiene la tarea.",
    hint: "El agente corrige sobre la misma rama y la misma pull request, con el motivo delante. " +
      "Llama al modelo y gasta presupuesto. La tarea pasa a En ejecución: si había fallado el envío a staging, " +
      "ya no se podrá reintentar ese envío y habrá que verificar el commit nuevo." },
  VERIFY: { path: "verification", title: "Verificar", done: "Verificación en cola.",
    hint: "El verificador revisa el último commit de la pull request. Llama al modelo y gasta presupuesto." },
  NEXT: { path: "next-step", title: "Ejecutar siguiente paso", done: "El siguiente paso está en cola.",
    hint: "El agente desarrollador ejecuta el siguiente paso del plan sobre la misma rama. " +
      "Llama al modelo y gasta presupuesto." }
};
const ROLE: Record<string, string> = { architect: "Arquitecto", developer: "Desarrollador", verifier: "Verificador",
  integrator: "Integrador", person: "Una persona" };
const ROLE_STATE: Record<string, string> = { DONE: "Hecho", WORKING: "Trabajando", TURN: "Le toca", BLOCKED: "Bloqueado",
  PENDING: "Pendiente" };
const STEP_STATE: Record<string, string> = { DONE: "Hecho", READY: "Listo", BLOCKED: "Esperando" };
const DISCARD_HINT = "La tarea pasa a Rechazada y libera sus archivos. No se puede deshacer. " +
  "La rama y la pull request siguen en GitHub: ciérralas allí.";
const DECISION: Record<Decision, string> = { APPROVED: "Aprobar", CHANGES_REQUESTED: "Pedir cambios", REJECTED: "Rechazar" };
const DONE: Record<Decision, string> = { APPROVED: "Aprobada", CHANGES_REQUESTED: "Cambios solicitados", REJECTED: "Rechazada" };
const ACTION: Record<Decision, "approve" | "requestChanges" | "reject"> =
  { APPROVED: "approve", CHANGES_REQUESTED: "requestChanges", REJECTED: "reject" };
const VERDICT: Record<string, string> = { PASSED: "Superada", PASS: "Superada", REJECTED: "Rechazada", FAIL: "Fallida",
  ABSENT: "Ausente", SATISFIED: "Cumplido", NOT_SATISFIED: "No cumplido", UNVERIFIABLE: "No se pudo comprobar" };
const verdict = (code: string) => VERDICT[code] ?? code;
const why = (code: string) => REASON[code] ?? code;
// Who may send is not who may decide: the generic role texts would mislead here.
const whySend = (code: string) => code === "ADMIN_REQUIRED" ? "Solo un ADMIN puede integrar en la rama de staging."
  : code === "ROLE_NOT_ALLOWED" ? "Tu rol no puede enviar tareas de este proyecto a staging." : why(code);
const deploying = (data?: ReviewData) =>
  data?.task.status === "STAGING" && ["QUEUED", "RUNNING"].includes(data.stagingRun?.status ?? "");
const busyRun = (run?: { status: string } | null) => ["QUEUED", "RUNNING"].includes(run?.status ?? "");
const working = (data?: ReviewData) => deploying(data) || busyRun(data?.agents.rework.run) || busyRun(data?.agents.verify.run)
  || busyRun(data?.rollback?.run);
/** What the person confirms when approving and when merging. */
function Migrations({ migrations }: { migrations: ReviewData["migrations"] }) {
  return <>
    <h3 className="small">Migraciones de base de datos</h3>
    {migrations.ids.length ? <ul className="small">{migrations.ids.map((id) => <li key={id}><code>{id}</code></li>)}</ul>
      : <p className="small">{migrations.undetermined ? "No consta ninguna." : "Esta tarea no cambia migraciones."}</p>}
    {migrations.undetermined ? <p className="error small">
      No se puede determinar la lista completa: parte de los cambios no registró los nombres de archivo.
    </p> : null}
  </>;
}
const item = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value);

const List = ({ values }: { values: unknown[] }) =>
  <ul>{values.map((value, index) => <li key={index}>{item(value)}</li>)}</ul>;

function Panel({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section className="panel" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{title}</h2>
      {children}
    </section>
  );
}

const HYGIENE_STATUS: Record<string, string> = { CLEAN: "Limpio", BLOCKED: "Bloqueado", NOT_EVALUATED: "No evaluado" };

/** PLT-048: debt of the diff, what blocks it and what a person still has to look at. */
function Hygiene({ data, onJustify }: { data: ReviewData; onJustify: (key: string, reason: string) => void }) {
  const { hygiene, canJustify } = data;
  if (!hygiene) return <p className="muted">No hay análisis de higiene.</p>;
  const { health } = hygiene;
  const pending = hygiene.report?.classifications.filter((entry) => entry.classification === "POSSIBLY_DYNAMIC") ?? [];
  return <>
    <p>Resultado: <strong>{HYGIENE_STATUS[hygiene.status] ?? hygiene.status}</strong> · Commit <code>{hygiene.commitSha}</code></p>
    {health ? <p className="small">Deuda de limpieza: {health.baseline_cleanup_debt_score} en la base, {health.cleanup_debt_score} en
      este commit (variación {health.cleanup_debt_score - health.baseline_cleanup_debt_score}).</p> : null}
    {hygiene.blockers.length ? <><h3>Bloqueos</h3><ul>{hygiene.blockers.map((key) => <li key={key}>
      <code>{key}</code>
      {hygiene.justifications.some((entry) => entry.key === key && Date.parse(entry.expiresAt) > Date.now())
        ? <p className="muted small">{hygiene.hygieneOnly
          ? "Justificado. Cuando todos los bloqueos lo estén, se puede verificar de nuevo este mismo commit."
          : "Justificado: se aplica en la verificación del siguiente commit."}</p>
        : canJustify ? <form onSubmit={(event) => {
          event.preventDefault();
          onJustify(key, String(new FormData(event.currentTarget).get("reason")));
        }}>
          <label>Motivo para aceptarlo (caduca en 30 días)<input name="reason" required maxLength={1000} /></label>
          <button type="submit">Justificar</button>
        </form> : null}
    </li>)}</ul></> : null}
    {pending.length ? <><h3>Pendiente de revisión (posible uso dinámico)</h3>
      <ul>{pending.map((entry) => <li key={entry.item}><code>{entry.item}</code></li>)}</ul></> : null}
    {hygiene.justifications.length ? <><h3>Justificaciones</h3><ul>{hygiene.justifications.map((entry, index) => <li key={index}>
      <code>{entry.key}</code>: {entry.reason} <span className="muted small">{entry.actorName} · caduca {when(entry.expiresAt)}</span>
    </li>)}</ul></> : null}
    <p className="muted small">JEV no borra nada automáticamente.</p>
  </>;
}

export function Review({ taskId, onExpired }: { taskId: string; onExpired: () => void }) {
  const [data, setData] = useState<ReviewData>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<Decision | "MERGE" | "STAGING" | "ROLLBACK" | "DISCARD" | Launch>();
  const [comment, setComment] = useState("");
  const [ticked, setTicked] = useState({ list: false, unknown: false });
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<ReviewData>(`/tasks/${encodeURIComponent(taskId)}/review`));
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onExpired();
      setData(undefined);
      setError(caught instanceof ApiError && caught.status === 404 ? "La tarea no existe o no tienes acceso."
        : caught instanceof ApiError && caught.status === 403 ? "Tu rol no tiene acceso a las revisiones."
          : "No se pudo cargar la revisión.");
    }
  }, [taskId, onExpired]);

  useEffect(() => { setData(undefined); setError(""); setNotice(""); heading.current?.focus(); void load(); }, [load]);
  // Follows the deployment until the task leaves STAGING or its job ends.
  const running = deploying(data);
  const following = working(data);
  useEffect(() => {
    if (!following) return;
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [following, load]);
  useEffect(() => {
    setTicked({ list: false, unknown: false });
    if (pending) dialog.current?.showModal(); else dialog.current?.close();
  }, [pending]);

  async function justify(key: string, reason: string) {
    setError(""); setNotice("");
    try {
      await api(`/tasks/${data!.task.id}/hygiene-justifications`, { method: "POST",
        body: JSON.stringify({ key, reason, expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() }) });
      setNotice("Justificación registrada.");
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onExpired();
      setError(`No se ha registrado la justificación: ${caught instanceof ApiError ? why(caught.code) : "no hay conexión con el servidor."}`);
    }
    await load();
  }

  async function launch(kind: Launch) {
    setBusy(true); setError(""); setNotice("");
    try {
      await api(`/projects/${data!.task.projectId}/tasks/${data!.task.id}/${LAUNCH[kind].path}`, { method: "POST" });
      setNotice(LAUNCH[kind].done);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onExpired();
      // The routes answer with a code, sometimes followed by an English detail in `message`.
      setError(`No se ha lanzado: ${caught instanceof ApiError ? why(caught.code) : "no hay conexión con el servidor."}`);
    }
    setPending(undefined);
    await load();
    setBusy(false);
    heading.current?.focus();
  }

  async function confirm(event: FormEvent) {
    event.preventDefault();
    if (!data || !pending) return;
    if (pending === "REWORK" || pending === "VERIFY" || pending === "NEXT") return launch(pending);
    if (pending !== "APPROVED" && pending !== "MERGE" && pending !== "STAGING" && pending !== "ROLLBACK" && !comment.trim()) return setError(why("COMMENT_REQUIRED"));
    setBusy(true); setError(""); setNotice("");
    const migrations = { migrationIds: data.migrations.ids, migrationsUndetermined: data.migrations.undetermined };
    // Repeating the unconfirmed command never merges again: the server only asks GitHub what happened.
    const unconfirmed = data.actions.merge.unconfirmedCommandId;
    const command = pending === "DISCARD"
      ? { action: "DISCARD_TASK", projectId: data.task.projectId, targetId: data.task.id, payload: { comment: comment.trim() } }
      : pending === "ROLLBACK"
      ? { action: "ROLLBACK_STAGING", projectId: data.task.projectId, targetId: data.task.id,
          payload: { revision: data.rollback!.toRevision } }
      : pending === "STAGING"
      ? { action: "SEND_TO_STAGING", projectId: data.task.projectId, targetId: data.task.id,
          payload: { commitSha: data.actions.sendToStaging.commitSha } }
      : pending === "MERGE"
      ? { action: "GITHUB_MERGE_PR", projectId: data.task.projectId, targetId: data.repository!.id,
          ...(unconfirmed ? { commandId: unconfirmed } : {}),
          payload: { taskId: data.task.id, number: data.pullRequest!.number, approvedSha: data.commitSha, ...migrations } }
      : { action: "REVIEW_TASK", projectId: data.task.projectId, targetId: data.task.id,
          payload: { decision: pending, deploymentId: data.staging?.id ?? null, commitSha: data.commitSha,
            ...(comment.trim() ? { comment: comment.trim() } : {}), ...(pending === "APPROVED" ? migrations : {}) } };
    try {
      await api("/control/commands", { method: "POST", body: JSON.stringify(command) });
      setNotice(pending === "DISCARD" ? "Tarea descartada." : pending === "ROLLBACK" ? "Rollback en cola." : pending === "STAGING" ? "Enviada a staging."
        : pending === "MERGE" ? "Pull request fusionada: la tarea queda terminada." : `Decisión registrada: ${DONE[pending]}.`);
      setComment("");
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onExpired();
      setError(pending === "ROLLBACK"
        ? `No se ha lanzado el rollback: ${caught instanceof ApiError ? why(caught.message) : "no hay conexión con el servidor."}`
        : pending === "STAGING"
        ? `No se ha enviado: ${caught instanceof ApiError ? whySend(caught.message) : "no hay conexión con el servidor."}`
        : caught instanceof ApiError && caught.status === 409
        ? `No se ha aplicado: ${why(caught.message)} Se muestra la situación actual.`
        : pending === "MERGE" ? "El servidor ha rechazado la fusión: falta evidencia o GitHub no la permite."
          : caught instanceof ApiError && caught.status === 403 ? why("ROLE_NOT_ALLOWED")
            : "No se pudo registrar la decisión. Inténtalo de nuevo.");
    }
    setPending(undefined);
    await load();
    setBusy(false);
    heading.current?.focus();
  }

  const reasons = (id: string, action: Action) => action.allowed ? null
    : <ul id={id} className="muted small">{action.reasons.map((code) => <li key={code}>{why(code)}</li>)}</ul>;
  const staging = data?.staging;
  const rollback = data?.rollback;
  const agentsNow = data?.coordination;
  const canContinue = Boolean(data?.task.status === "RUNNING" && agentsNow?.turn === "developer" && agentsNow.stepId &&
    agentsNow.steps.some((step) => step.state === "DONE"));

  return (
    <>
      <header>
        <p className="eyebrow"><a href="#approvals">Volver al panel</a></p>
        <h1 ref={heading} tabIndex={-1}>{data ? data.task.title : "Revisión"}</h1>
        {data ? <p className="muted small">
          {data.task.projectName} · Riesgo {data.task.risk} · <Badge state={data.task.status} />
        </p> : null}
        <button type="button" onClick={() => { setError(""); void load(); }} disabled={busy}>Actualizar</button>
      </header>
      {notice ? <p role="status">{notice}</p> : null}
      {error && !pending ? <p className="error" role="alert">{error}</p> : null}
      {!data && !error ? <p role="status">Cargando revisión…</p> : null}
      {data ? <>
        {data.selfDevelopment ? <Panel id="self" title="Trabajo sobre el propio JEV: riesgo máximo">
          <p>Para llegar a main hacen falta todas estas condiciones:</p>
          <ul>
            <li>Permiso en el servidor: {data.selfDevelopment.enabled ? "activado" : "falta, está apagado"}.</li>
            <li>Vuelta atrás probada en el staging de este repositorio: {data.selfDevelopment.rollbackProven ? "hecha" : "falta"}.</li>
            <li>Verificación independiente firmada: {data.report?.source === "SIGNED_REPORT" ? "registrada (la fusión comprueba la firma)" : "falta"}.</li>
            <li>Aprobación de una persona: {data.decisions.some((d) => d.decision === "APPROVED" && !d.stale) ? "hecha" : "falta"}.</li>
          </ul>
        </Panel> : null}

        <Panel id="work" title="Qué se pidió">
          {data.task.objective ? <p>{data.task.objective}</p> : null}
          <h3>Criterios de aceptación</h3>
          {data.task.criteria.length ? <List values={data.task.criteria} />
            : <p className="muted">La tarea no tiene criterios registrados.</p>}
        </Panel>

        {agentsNow ? <Panel id="agents" title="Agentes">
          <ul>{agentsNow.roles.map((entry) => <li key={entry.role}>
            {ROLE[entry.role]}: <strong>{ROLE_STATE[entry.state] ?? entry.state}</strong></li>)}</ul>
          <p>{agentsNow.turn ? <>Ahora toca: <strong>{ROLE[agentsNow.turn]}</strong>
            {agentsNow.stepId ? <> · paso <code>{agentsNow.stepId}</code></> : null}</> : "La tarea ha terminado."}</p>
          {agentsNow.blockers.length ? <><h3>Qué lo impide</h3><ul>{agentsNow.blockers.map((blocker) => <li key={blocker.code}>
            {why(blocker.code)}
            {blocker.stepIds ? <> Faltan: <code>{blocker.stepIds.join(", ")}</code></> : null}
            {blocker.taskId ? <> <a href={`#revision/${blocker.taskId}`}>{blocker.taskTitle}</a></> : null}
          </li>)}</ul></> : null}
          {agentsNow.steps.length > 1 ? <><h3>Pasos del plan</h3><ol>{agentsNow.steps.map((step) => <li key={step.stepId}>
            <code>{step.stepId}</code> {step.objective}: {STEP_STATE[step.state]}
            {step.waitingOn.length ? <> a <code>{step.waitingOn.join(", ")}</code></> : null}
          </li>)}</ol></> : null}
          {agentsNow.holds.length ? <><h3>Archivos reservados por esta tarea</h3>
            <ul>{agentsNow.holds.map((path) => <li key={path}><code>{path || "todo el repositorio"}</code></li>)}</ul></> : null}
          <h3>Relevos</h3>
          <ol className="small">{agentsNow.handovers.map((relay, index) => <li key={index}>
            <Badge state={relay.to} /> {when(relay.at)} · {relay.actorType === "AGENT" ? "agente" : relay.actorType === "USER"
              ? "persona" : "sistema"} · <code>{relay.cause}</code>
          </li>)}</ol>
          {canContinue ? <>
            <button type="button" className="primary" disabled={busy || !data.actions.nextStep?.allowed}
              aria-describedby={data.actions.nextStep?.allowed ? undefined : "why-next"}
              onClick={() => { setError(""); setNotice(""); setPending("NEXT"); }}>{LAUNCH.NEXT.title}</button>
            {data.actions.nextStep && !data.actions.nextStep.allowed ? reasons("why-next", data.actions.nextStep) : null}
          </> : null}
          {data.actions.discard?.allowed ? <button type="button" className="danger" disabled={busy}
            onClick={() => { setError(""); setNotice(""); setPending("DISCARD"); }}>Descartar tarea</button> : null}
        </Panel> : null}

        {["VERIFIED", "STAGING"].includes(data.task.status) || (data.stagingRun && ["BLOCKED", "FAILED"].includes(data.task.status))
          ? <Panel id="send" title="Envío a staging">
            <div role="status">
              {running ? <p>{data.stagingRun!.status === "QUEUED" ? "En cola para desplegar…" : "Desplegando en staging…"}</p> : null}
            </div>
            {data.stagingRun?.reason ? <p className="error">
              {data.task.status === "BLOCKED" ? "Motivo del bloqueo" : data.task.status === "FAILED" ? "Motivo del fallo"
                : "El último intento no terminó"}: <code>{data.stagingRun.reason}</code>
            </p> : null}
            {running ? null : <>
              <button type="button" className="primary" disabled={busy || !data.actions.sendToStaging.allowed}
                aria-describedby={data.actions.sendToStaging.allowed ? undefined : "why-send"}
                onClick={() => { setError(""); setNotice(""); setPending("STAGING"); }}>
                {data.task.status !== "VERIFIED" ? "Reintentar envío a staging" : "Enviar a staging"}
              </button>
              {data.actions.sendToStaging.allowed ? <p className="muted small">
                Integra el commit verificado en la rama de staging y lo despliega. No toca producción.
              </p> : <ul id="why-send" className="muted small">
                {data.actions.sendToStaging.reasons.map((code) => <li key={code}>{whySend(code)}</li>)}
              </ul>}
            </>}
          </Panel> : null}

        {data.visual ? <VisualReview visual={data.visual} projectId={data.task.projectId} taskId={data.task.id}
          stagingUrl={staging?.url ?? null} canDecide={data.canJustify} canWrite={data.canWrite === true}
          onChanged={load} onExpired={onExpired} /> : null}

        <Panel id="staging" title="Staging">
          {staging ? <>
            <p>{staging.url ? <a href={staging.url} target="_blank" rel="noreferrer">{staging.url}</a> : "Sin URL."}</p>
            <p className="small">{staging.environment} · <Badge state={staging.status} /> · {when(staging.createdAt)}</p>
            <dl>
              <dt>Revisión desplegada</dt><dd><code>{staging.revision}</code></dd>
              <dt>Commit de la tarea</dt><dd>{data.commitSha ? <code>{data.commitSha}</code> : "No consta"}</dd>
              <dt>Despliegue</dt><dd><code>{staging.id}</code></dd>
            </dl>
            {staging.newerRevision ? <p className="error">
              Este entorno se volvió a desplegar después con la revisión <code>{staging.newerRevision}</code>:
              la URL puede no mostrar exactamente lo de arriba.
            </p> : null}
            <h3>Comprobaciones del despliegue</h3>
            {staging.stages ? <ul>{staging.stages.map((s) => <li key={s.stage}>{s.stage}: {s.status}</li>)}</ul>
              : <p className="muted">No hay detalle de las comprobaciones.</p>}
          </> : <p className="muted">No hay ningún despliegue de staging para esta tarea.</p>}
        </Panel>

        {rollback && (rollback.fromRevision || rollback.run) ? <Panel id="rollback" title="Rollback de staging">
          <div role="status">
            {rollback.run ? <p>{busyRun(rollback.run) ? "Volviendo a la versión anterior…"
              : rollback.run.outcome === "READY" ? "El último rollback terminó: staging tiene la versión anterior."
                : "El último rollback no terminó bien."}
              {rollback.run.reason ? <> <code>{rollback.run.reason}</code></> : null}</p> : null}
          </div>
          {rollback.fromRevision && !busyRun(rollback.run) ? <>
            <dl>
              <dt>Versión que falló</dt><dd><code>{rollback.fromRevision}</code></dd>
              <dt>Versión a la que se vuelve</dt><dd>{rollback.toRevision ? <code>{rollback.toRevision}</code> : "No hay"}</dd>
            </dl>
            {rollback.migrationsApplied ? <p className="error">
              El despliegue que falló ejecutó migraciones de base de datos. No se deshacen.
            </p> : null}
            <button type="button" className="danger" disabled={busy || !rollback.allowed}
              aria-describedby={rollback.allowed ? undefined : "why-rollback"}
              onClick={() => { setError(""); setNotice(""); setPending("ROLLBACK"); }}>Volver a la versión anterior</button>
            {rollback.allowed ? <p className="muted small">{ROLLBACK_HINT}</p> : reasons("why-rollback", rollback)}
          </> : null}
        </Panel> : null}

        {(["REWORK", "VERIFY"] as Launch[]).map((kind) => {
          const action = data.agents[kind === "REWORK" ? "rework" : "verify"];
          const shown = busyRun(action.run) || (kind === "VERIFY" ? data.task.status === "VERIFYING" || data.agents.verify.sameHead
            : ["RUNNING", "CHANGES_REQUESTED", "FAILED", "BLOCKED"].includes(data.task.status));
          if (!shown) return null;
          const id = `agent-${LAUNCH[kind].path}`;
          return <Panel key={kind} id={id} title={kind === "REWORK" ? "Corrección del agente" : "Verificación"}>
            <div role="status">
              {action.run ? <p>Última ejecución: <strong>{RUN_STATUS[action.run.status] ?? action.run.status}</strong>
                {action.run.verdict ? ` · ${verdict(action.run.verdict)}` : ""}
                {action.run.error ? <> · <code>{action.run.error}</code></> : null}</p> : null}
            </div>
            {kind === "REWORK" && data.agents.rework.motive.length ? <>
              <h3>Motivo</h3>
              <ul>{data.agents.rework.motive.map((reason, index) => <li key={index}>
                <strong>{SOURCE[reason.source] ?? reason.source}</strong>
                <pre className="reason">{reason.text}</pre>
              </li>)}</ul>
            </> : null}
            {busyRun(action.run) ? null : <>
              <button type="button" className="primary" disabled={busy || !action.allowed}
                aria-describedby={action.allowed ? undefined : `why-${id}`}
                onClick={() => { setError(""); setNotice(""); setPending(kind); }}>{LAUNCH[kind].title}</button>
              {action.allowed ? <p className="muted small">{kind === "VERIFY" && data.agents.verify.sameHead
                ? "Todos los bloqueos de higiene están justificados: se vuelve a verificar el mismo commit. " : ""}{LAUNCH[kind].hint}</p> : reasons(`why-${id}`, action)}
            </>}
          </Panel>;
        })}

        <Panel id="report" title="Informe de verificación">
          {data.report ? <>
            <p>Resultado registrado: <strong>{verdict(data.report.verdict ?? "sin resultado")}</strong></p>
            <p className="small">
              Emisor: {data.report.issuer ?? "no consta"}
              {data.report.issuedAt ? ` · ${when(data.report.issuedAt)}` : ""}
              {data.report.commitSha ? <> · Commit <code>{data.report.commitSha}</code></> : null}
            </p>
            {data.report.commitSha && data.report.commitSha !== data.commitSha
              ? <p className="error">El informe es de otro commit, no del que estás revisando.</p> : null}
            {data.report.reasons.length ? <><h3>Motivos</h3><List values={data.report.reasons} /></> : null}
            {data.report.criteria.length ? <><h3>Criterios</h3><ul>{data.report.criteria.map((c) => (
              <li key={c.id}><strong>{verdict(c.verdict)}</strong>: {c.criterion}<br /><span className="muted small">{c.reason}</span></li>
            ))}</ul></> : null}
            {data.report.evidence.length ? <><h3>Evidencia</h3><ul>{data.report.evidence.map((e) => (
              <li key={e.id}><strong>{verdict(e.result)}</strong>: {e.reference}</li>
            ))}</ul></> : null}
            <p className="muted small">{data.report.source === "SIGNED_REPORT"
              ? "La firma cubre el resultado y el commit, y la comprueba el servidor al fusionar. Los criterios y la evidencia salen del registro del verificador."
              : "Informe del agente verificador, sin firma: sirve para revisar, pero no permite fusionar."}</p>
          </> : <p className="muted">No hay informe de verificación.</p>}
        </Panel>

        <Panel id="adaptive" title="Plan adaptativo">
          {data.adaptive ? <AdaptiveDetail item={data.adaptive} /> : <p className="muted">Sin datos.</p>}
        </Panel>

        <Panel id="hygiene" title="Higiene del repositorio">
          <Hygiene data={data} onJustify={(key, reason) => void justify(key, reason)} />
        </Panel>

        <Panel id="changes" title="Cambios">
          {data.pullRequest ? <p>
            <a href={`${data.pullRequest.url}/files`} target="_blank" rel="noreferrer">
              Ver los cambios en la pull request #{data.pullRequest.number}
            </a>
          </p> : <p className="muted">No hay pull request registrada.</p>}
          {data.changes ? <>
            {data.changes.files.length ? <ul>{data.changes.files.map((file) => (
              <li key={file.path}><code>{file.path}</code>{file.deleted ? " (borrado)" : ""}</li>
            ))}</ul> : null}
            {data.changes.complete ? null
              : <p className="muted small">Lista incompleta: parte de los cambios no registró los nombres de archivo.</p>}
          </> : <p className="muted">No hay lista de archivos registrada.</p>}
        </Panel>

        <Panel id="history" title="Decisiones anteriores">
          {data.decisions.length ? <ul className="rows">{data.decisions.map((d) => (
            <li key={d.id}>
              <strong>{DONE[d.decision]}</strong> por {d.actorName}
              <span className="muted small"> · {when(d.createdAt)}{d.stale ? " · ya no vigente" : ""}</span>
              {d.comment ? <p>{d.comment}</p> : null}
            </li>
          ))}</ul> : <p className="muted">Todavía no hay decisiones.</p>}
        </Panel>

        <Panel id="decide" title="Decisión">
          <div className="actions">
            {(Object.keys(DECISION) as Decision[]).map((decision) => (
              <button key={decision} type="button" disabled={busy || !data.actions[ACTION[decision]].allowed}
                className={decision === "REJECTED" ? "danger" : decision === "APPROVED" ? "primary" : undefined}
                aria-describedby={data.actions[ACTION[decision]].allowed ? undefined : `why-${decision}`}
                onClick={() => { setError(""); setNotice(""); setPending(decision); }}>{DECISION[decision]}</button>
            ))}
          </div>
          {(Object.keys(DECISION) as Decision[]).map((decision) => data.actions[ACTION[decision]].allowed ? null
            : <div key={decision}><h3 className="small">{DECISION[decision]} no está disponible</h3>
              {reasons(`why-${decision}`, data.actions[ACTION[decision]])}</div>)}
        </Panel>

        <Panel id="merge" title="Producción">
          {data.promotion ? <>
            <p><strong>Promovida a main.</strong> Fusionar no despliega en producción: ese paso va aparte.</p>
            <dl>
              <dt>Pull request</dt><dd><a href={data.promotion.production_pr} target="_blank" rel="noreferrer">{data.promotion.production_pr}</a></dd>
              <dt>Commit promocionado</dt><dd><code>{data.promotion.promoted_commit}</code></dd>
              <dt>Commit aprobado</dt><dd><code>{data.promotion.source_commit}</code></dd>
            </dl>
            <Migrations migrations={{ ids: data.promotion.promoted_migration_ids, undetermined: data.promotion.migrations_undetermined }} />
          </> : <>
            {data.actions.merge.unconfirmedCommandId ? <button type="button" className="primary" disabled={busy}
              onClick={() => { setError(""); setNotice(""); setPending("MERGE"); }}>Comprobar la fusión en GitHub</button>
              : <button type="button" className="primary" disabled={busy || !data.actions.merge.allowed}
                aria-describedby={data.actions.merge.allowed ? undefined : "why-merge"}
                onClick={() => { setError(""); setNotice(""); setPending("MERGE"); }}>Fusionar a producción</button>}
            {data.actions.merge.allowed ? <p className="muted small">
              Al fusionar, el servidor vuelve a comprobar la evidencia, el CI, las revisiones y la protección de la rama.
              No despliega en producción.
            </p> : reasons("why-merge", data.actions.merge)}
          </>}
        </Panel>

        <dialog ref={dialog} aria-labelledby="confirm-title" onClose={() => setPending(undefined)}>
          {pending ? <form onSubmit={confirm}>
            <h2 id="confirm-title">
              {pending === "REWORK" || pending === "VERIFY" || pending === "NEXT" ? `${LAUNCH[pending].title}: ${data.task.title}`
                : pending === "DISCARD" ? `Descartar tarea: ${data.task.title}`
                : pending === "ROLLBACK" ? `Volver a la versión anterior: ${data.task.title}`
                : pending === "MERGE" ? "Fusionar a producción" : pending === "STAGING" ? `Enviar a staging: ${data.task.title}`
                : `${DECISION[pending]}: ${data.task.title}`}
            </h2>
            {pending === "ROLLBACK" ? <>
              <p>{ROLLBACK_HINT}</p>
              <p className="small">De <code>{rollback?.fromRevision}</code> a <code>{rollback?.toRevision}</code></p>
            </> : pending === "REWORK" || pending === "VERIFY" || pending === "NEXT" ? <p>{LAUNCH[pending].hint}</p>
            : pending === "DISCARD" ? <><p>{DISCARD_HINT}</p><label>Motivo (obligatorio)
              <textarea rows={4} maxLength={2000} value={comment} required
                onChange={(event) => setComment(event.target.value)} /></label></> : <>
              <p className="small">Commit <code>{(pending === "STAGING" ? data.actions.sendToStaging.commitSha : data.commitSha) ?? "no consta"}</code></p>
              {staging?.url ? <p className="small">Staging: {staging.url}</p> : null}
            </>}
            {pending === "APPROVED" || pending === "CHANGES_REQUESTED" || pending === "REJECTED" ? <label>
              {pending === "APPROVED" ? "Comentario (opcional)" : "Comentario (obligatorio)"}
              <textarea rows={4} maxLength={2000} value={comment} required={pending !== "APPROVED"}
                onChange={(event) => setComment(event.target.value)} />
            </label> : null}
            {pending === "APPROVED" || pending === "MERGE" ? <>
              <Migrations migrations={data.migrations} />
              {data.migrations.ids.length ? <label className="check">
                <input type="checkbox" required checked={ticked.list}
                  onChange={(event) => setTicked({ ...ticked, list: event.target.checked })} />
                Confirmo exactamente esta lista de migraciones
              </label> : null}
              {data.migrations.undetermined ? <label className="check">
                <input type="checkbox" required checked={ticked.unknown}
                  onChange={(event) => setTicked({ ...ticked, unknown: event.target.checked })} />
                Acepto que no se puede determinar si hay más migraciones
              </label> : null}
            </> : null}
            {error ? <p className="error" role="alert">{error}</p> : null}
            <div className="actions">
              <button type="submit" className="primary" disabled={busy}>Confirmar</button>
              <button type="button" onClick={() => { setError(""); setPending(undefined); }} disabled={busy}>Cancelar</button>
            </div>
          </form> : null}
        </dialog>
      </> : null}
    </>
  );
}
