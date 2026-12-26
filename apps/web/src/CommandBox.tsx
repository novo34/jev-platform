import React, { FormEvent, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api.js";

// PLT-024. The server says what will happen and on what; this only shows it and sends the answer back.
interface Proposal { id: string; fingerprint: string; summary: string; requiresConfirmation: boolean }
type Answer =
  | { status: "PROPOSAL"; proposal: Proposal }
  | { status: "CLARIFICATION"; message: string; options: { projectId: string; label: string }[] }
  | { status: "SCREEN"; message: string; link: string }
  | { status: "REJECTED" | "CANCELLED"; message?: string }
  | { status: "EXECUTED"; message: string; link?: string };

const ERRORS: Record<string, string> = {
  FORBIDDEN: "No tienes permiso para esa acción.",
  NOT_FOUND: "No se encontró el proyecto.",
  RATE_LIMITED: "Demasiadas órdenes seguidas. Espera un minuto.",
  SECRET_REJECTED: "El texto parece contener una credencial. No se ha guardado; las claves se gestionan en Ajustes.",
  INTENT_MODEL_NOT_CONFIGURED: "No hay un modelo configurado para esa orden; no se ha gastado nada. " +
    "Sí funcionan órdenes como «estado de Proyecto», «proyectos» o «pausa Proyecto».",
  BUDGET_POLICY_REQUIRED: "El proyecto no tiene presupuesto, así que no se puede usar el modelo.",
  REPOSITORY_NOT_FOUND: "El proyecto no tiene repositorio, así que no se puede usar el modelo en él.",
  BUDGET_EXCEEDED: "El presupuesto del proyecto no cubre la llamada al modelo.",
  PROPOSAL_EXPIRED: "La propuesta ha caducado. Vuelve a escribir la orden.",
  PROPOSAL_USED: "Esa propuesta ya se había usado. No se ha repetido nada.",
  PROPOSAL_NOT_FOUND: "La propuesta no existe en esta sesión. Vuelve a escribir la orden.",
  STATE_CHANGED: "Algo ha cambiado desde que se mostró la propuesta. No se ha hecho nada; vuelve a pedirlo."
};

export function CommandBox({ projects, onExpired, onDone }: {
  projects: { id: string; name: string }[]; onExpired: () => void; onDone: () => void;
}) {
  const [text, setText] = useState("");
  const [projectId, setProjectId] = useState("");
  const [result, setResult] = useState<Answer>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const outcome = useRef<HTMLDivElement>(null);
  useEffect(() => { if (result || error) outcome.current?.focus(); }, [result, error]);

  async function run(task: () => Promise<Answer>) {
    setBusy(true); setError(""); setResult(undefined);
    try {
      setResult(await task());
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onExpired();
      setError((caught instanceof ApiError && ERRORS[caught.code]) || "No se pudo completar la orden. Inténtalo de nuevo.");
    } finally {
      setBusy(false);
    }
  }

  const execute = async (proposal: Proposal, decision: "CONFIRM" | "CANCEL") => {
    const answer = await api<Answer>("/commands/execute", {
      method: "POST", body: JSON.stringify({ proposalId: proposal.id, fingerprint: proposal.fingerprint, decision })
    });
    if (decision === "CONFIRM" && proposal.requiresConfirmation) onDone();
    return answer;
  };

  const interpret = (chosen: string) => run(async () => {
    const answer = await api<Answer>("/commands/interpret", {
      method: "POST", body: JSON.stringify({ text: text.trim(), ...(chosen ? { projectId: chosen } : {}) })
    });
    // Reading changes nothing: no confirmation to ask for.
    return answer.status === "PROPOSAL" && !answer.proposal.requiresConfirmation
      ? execute(answer.proposal, "CONFIRM") : answer;
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    if (text.trim()) void interpret(projectId);
  }

  return (
    <section className="panel" aria-labelledby="command-title">
      <h2 id="command-title">Órdenes</h2>
      <form className="budget-form" onSubmit={submit}>
        <label>Orden en tus palabras
          <input value={text} maxLength={2000} required placeholder="estado de mi proyecto"
            onChange={(event) => setText(event.target.value)} />
        </label>
        <label>Proyecto (opcional)
          <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
            <option value="">El que diga la orden</option>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
        <button type="submit" className="primary" disabled={busy}>Enviar orden</button>
      </form>
      {busy ? <p role="status">Procesando la orden…</p> : null}
      <div ref={outcome} tabIndex={-1} aria-live="polite">
        {error ? <p className="error" role="alert">{error}</p> : null}
        {result?.status === "PROPOSAL" ? <div role="group" aria-label="Confirmar orden">
          <p><strong>Se va a hacer:</strong> {result.proposal.summary}</p>
          <div className="actions">
            <button type="button" className="primary" disabled={busy}
              onClick={() => void run(() => execute(result.proposal, "CONFIRM"))}>Confirmar</button>
            <button type="button" disabled={busy}
              onClick={() => void run(() => execute(result.proposal, "CANCEL"))}>Cancelar</button>
          </div>
        </div> : null}
        {result?.status === "CLARIFICATION" ? <>
          <p>{result.message}</p>
          <div className="actions">
            {result.options.map((option) => (
              <button type="button" key={option.projectId} disabled={busy}
                onClick={() => { setProjectId(option.projectId); void interpret(option.projectId); }}>{option.label}</button>
            ))}
          </div>
        </> : null}
        {result?.status === "SCREEN" || result?.status === "EXECUTED" ? <p>
          {result.message} {result.link ? <a href={result.link}>Abrir la pantalla</a> : null}
        </p> : null}
        {result?.status === "REJECTED" ? <p>{result.message}</p> : null}
        {result?.status === "CANCELLED" ? <p>Orden cancelada. No se ha hecho nada.</p> : null}
      </div>
    </section>
  );
}
