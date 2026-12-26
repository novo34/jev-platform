import React, { FormEvent, useState } from "react";
import { api, ApiError } from "./api.js";

// PLT-028/029. Original, reference and result next to the staging URL, for the manual comparison. The server
// decides what is allowed; these buttons only ask.
export interface VisualData {
  workType: string; targetArea: string | null; canGenerate: boolean;
  attachments: Array<{ id: string; kind: string; role: string; source: string; filename: string | null; mimeType: string | null }>;
  assets: Array<{ id: string; sourceAttachmentId: string | null; provider: string; model: string; instructions: string;
    costChf: number | null; mimeType: string; width: number; height: number; createdAt: string;
    decision: "ACCEPTED" | "REJECTED" | null; appliedPath: string | null;
    /** Applied but not sent to verification yet: the step it was applied to. */
    finishHandoffId: string | null }>;
  handoffs: Array<{ id: string; stepId: string; authorizedResources: string[] | null }>;
}

const ROLES: Record<string, string> = {
  CURRENT_BASE: "Estado actual", EDIT_TARGET: "Original a editar o sustituir", STYLE_REFERENCE: "Referencia de estilo",
  DESIRED_RESULT: "Resultado deseado", REQUIREMENT_DOCUMENT: "Documento de requisitos"
};
const ERRORS: Record<string, string> = {
  FORBIDDEN: "Tu rol no puede hacer esto en el proyecto.",
  IMAGE_MODEL_NOT_CONFIGURED: "La generación de imágenes está apagada en este servidor. No se ha gastado nada.",
  IMAGE_GATEWAY_NOT_CONFIGURED: "La generación de imágenes no está bien configurada. No se ha gastado nada.",
  PRICING_REQUIRED: "Falta el precio verificado del modelo de imagen. No se ha gastado nada.",
  BUDGET_POLICY_REQUIRED: "El proyecto no tiene presupuesto. No se ha gastado nada.",
  BUDGET_EXCEEDED: "El presupuesto del proyecto no cubre la generación. No se ha gastado nada.",
  PROVIDER_CREDENTIAL_MISSING: "Falta la clave del proveedor de imágenes.",
  ALL_PROVIDERS_FAILED: "El proveedor no devolvió la imagen. Puede haberse cobrado: mira los costes antes de repetir.",
  IMAGE_REJECTED: "El proveedor devolvió algo que no es una imagen válida. Se ha registrado el coste y no se ha guardado.",
  SOURCE_REQUIRED: "Elige la imagen original.",
  SOURCE_NOT_USABLE: "La imagen original debe ser PNG, JPEG o WebP de 4096 píxeles como máximo.",
  SECRET_REJECTED: "El texto parece contener una credencial.",
  GENERATIONS_BUSY: "Se están generando varias imágenes a la vez. Espera un momento; no se ha gastado nada.",
  GENERATION_IN_PROGRESS: "Ya se está generando una imagen para esta tarea.",
  ASSET_LIMIT_REACHED: "Esta tarea ya tiene el máximo de imágenes generadas.",
  TASK_CLOSED: "La tarea está cerrada.",
  ALREADY_DECIDED: "Otra persona ya revisó esta imagen.",
  ASSET_NOT_ACCEPTED: "Primero hay que aceptar la imagen.",
  PATH_NOT_AUTHORIZED: "La ruta está fuera de lo que autoriza el plan.",
  ASSET_PATH_TYPE_MISMATCH: "La extensión de la ruta no coincide con el formato de la imagen.",
  TASK_NOT_RUNNING: "La tarea tiene que estar En ejecución para aplicar la imagen.",
  RUN_EXISTS: "Hay un agente trabajando en la tarea. Espera a que termine.",
  STEPS_PENDING: "Quedan pasos del plan: todavía no se puede enviar a verificación.",
  STALE_BLUEPRINT: "El plan cambió: prepara de nuevo el paso.",
  RESOURCE_LOCKED: "Otra tarea activa tiene bloqueados esos archivos.",
  GITHUB_NOT_CONFIGURED: "La conexión con GitHub no está configurada.",
  GITHUB_FORBIDDEN: "GitHub o el servidor lo han rechazado: comprueba tu identidad de GitHub.",
  GITHUB_CONFLICT: "La rama cambió o hay una operación en curso.",
  GITHUB_UNAVAILABLE: "GitHub no responde. Vuelve a intentarlo: no se duplica nada."
};

export function VisualReview({ visual, projectId, taskId, stagingUrl, canDecide, canWrite, onChanged, onExpired }: {
  visual: VisualData; projectId: string; taskId: string; stagingUrl: string | null; canDecide: boolean; canWrite: boolean;
  onChanged: () => Promise<unknown> | void; onExpired: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; failed: boolean }>();
  const originals = visual.attachments.filter((item) => item.mimeType?.startsWith("image/") && item.role !== "STYLE_REFERENCE");

  async function send(path: string, body: object, done: string) {
    setBusy(true); setMessage(undefined);
    try {
      await api(`/projects/${projectId}${path}`, { method: "POST", body: JSON.stringify(body) });
      setMessage({ text: done, failed: false });
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onExpired();
      const code = caught instanceof ApiError ? caught.code : "";
      setMessage({ failed: true, text: ERRORS[code] ?? (code ? `No se ha podido: ${code}.` : "No hay conexión con el servidor.") });
    }
    await onChanged();
    setBusy(false);
  }

  function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    if (!window.confirm("Generar la imagen llama al proveedor y consume presupuesto del proyecto. ¿Continuar?")) return;
    const source = String(values.get("source") ?? "");
    void send(`/tasks/${taskId}/visual-assets`, { ...(source ? { sourceAttachmentId: source } : {}),
      instructions: String(values.get("instructions")), size: values.get("size"), format: values.get("format") },
    "Imagen generada: falta revisarla.");
  }

  function apply(event: FormEvent<HTMLFormElement>, assetId: string) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void send(`/visual-assets/${assetId}/apply`, { handoffId: values.get("handoff"),
      path: String(values.get("path")).trim(), complete: values.get("complete") === "on" }, "Imagen aplicada a la rama de la tarea.");
  }

  const figure = (key: string, title: string, url: string, alt: string) => (
    <figure key={key}>
      <figcaption><strong>{title}</strong></figcaption>
      <a href={url} download><img src={url} alt={alt} /></a>
    </figure>
  );

  return (
    <section className="panel" aria-labelledby="visual-title">
      <h2 id="visual-title">Revisión visual</h2>
      <p>Este pedido exige revisarlo a mano en staging antes de aprobar.</p>
      {visual.targetArea ? <p>Sección o componente a cambiar: <strong>{visual.targetArea}</strong></p> : null}
      <p>{stagingUrl ? <a href={stagingUrl} target="_blank" rel="noreferrer">Abrir staging para comparar: {stagingUrl}</a>
        : "Todavía no hay URL de staging."}</p>

      <div className="compare">
        {visual.attachments.map((item) => item.mimeType?.startsWith("image/")
          ? figure(item.id, ROLES[item.role] ?? item.role,
            `/api/projects/${projectId}/attachments/${item.id}/content`, `${ROLES[item.role] ?? item.role}: ${item.filename}`)
          : <p key={item.id} className="small">{ROLES[item.role] ?? item.role}: {item.filename ?? item.source}</p>)}
        {visual.assets.map((asset, index) => figure(asset.id,
          `Resultado ${visual.assets.length - index}`, `/api/projects/${projectId}/visual-assets/${asset.id}/content`,
          `Imagen generada ${visual.assets.length - index}`))}
      </div>

      <ul className="rows">{visual.assets.map((asset, index) => {
        const name = `Resultado ${visual.assets.length - index}`;
        return (
          <li key={asset.id} className="attachment">
            <p><strong>{name}</strong> · {asset.decision === "ACCEPTED" ? "Aceptada"
              : asset.decision === "REJECTED" ? "Rechazada" : "Sin revisar"}
              {asset.appliedPath ? <> · aplicada en <code>{asset.appliedPath}</code></> : null}</p>
            <p className="muted small">{asset.provider}:{asset.model} · {asset.width}×{asset.height} ·{" "}
              {asset.costChf === null ? "coste no calculable" : `CHF ${asset.costChf.toFixed(4)}`}
              {asset.instructions ? ` · ${asset.instructions}` : ""}</p>
            {!asset.decision && canDecide ? <p className="visual-actions">
              <button type="button" className="primary" disabled={busy}
                onClick={() => void send(`/visual-assets/${asset.id}/decision`, { decision: "ACCEPTED" }, "Imagen aceptada.")}>
                Aceptar<span className="sr-only"> {name}</span></button>
              <button type="button" className="danger" disabled={busy}
                onClick={() => void send(`/visual-assets/${asset.id}/decision`, { decision: "REJECTED" }, "Imagen rechazada.")}>
                Rechazar<span className="sr-only"> {name}</span></button>
            </p> : null}
            {asset.finishHandoffId && canWrite ? <p className="visual-actions">
              <button type="button" className="primary" disabled={busy}
                onClick={() => void send(`/visual-assets/${asset.id}/apply`, { handoffId: asset.finishHandoffId,
                  path: asset.appliedPath, complete: true }, "Tarea enviada a verificación.")}>
                La tarea queda completa: enviar a verificación<span className="sr-only"> {name}</span></button>
            </p> : null}
            {asset.decision === "ACCEPTED" && !asset.appliedPath && canWrite ? (visual.handoffs.length ?
              <form className="budget-form" onSubmit={(event) => apply(event, asset.id)}>
                <label>Paso del plan
                  <select name="handoff">{visual.handoffs.map((handoff) => <option key={handoff.id} value={handoff.id}>
                    {handoff.stepId}: {(handoff.authorizedResources ?? []).join(", ")}</option>)}</select>
                </label>
                <label>Ruta del archivo en el repositorio<input name="path" required maxLength={400} /></label>
                <label className="check"><input type="checkbox" name="complete" /> La tarea queda completa: enviar a verificación</label>
                <button type="submit" disabled={busy}>Aplicar a la rama<span className="sr-only"> {name}</span></button>
              </form>
              : <p className="muted small">Para aplicarla falta preparar el paso del plan de la tarea.</p>) : null}
          </li>
        );
      })}</ul>

      {visual.canGenerate && canWrite ? <form className="budget-form" onSubmit={generate}>
        <h3>Generar o editar una imagen</h3>
        <label>Imagen original{visual.workType === "IMAGE_GENERATION" ? " (opcional)" : ""}
          <select name="source" required={visual.workType !== "IMAGE_GENERATION"}>
            {visual.workType === "IMAGE_GENERATION" ? <option value="">Ninguna: generar desde cero</option> : null}
            {originals.map((item) => <option key={item.id} value={item.id}>{item.filename}</option>)}
          </select>
        </label>
        <label>Indicaciones (opcional)<textarea name="instructions" rows={3} maxLength={4000} /></label>
        <label>Tamaño<select name="size">
          <option value="1024x1024">1024 × 1024</option><option value="1536x1024">1536 × 1024</option>
          <option value="1024x1536">1024 × 1536</option>
        </select></label>
        <label>Formato<select name="format">
          <option value="png">PNG</option><option value="jpeg">JPEG</option><option value="webp">WebP</option>
        </select></label>
        <button type="submit" className="primary" disabled={busy}>Generar imagen</button>
      </form> : null}
      <div role="status">{busy ? <p>Trabajando…</p> : null}</div>
      {message ? <p className={message.failed ? "error" : "status-message"} role={message.failed ? "alert" : "status"}>
        {message.text}</p> : null}
    </section>
  );
}
