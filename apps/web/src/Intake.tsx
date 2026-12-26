import React, { FormEvent, useState } from "react";
import { api, ApiError } from "./api.js";

// PLT-025. A new order with text, files and links, and what an order carries. The server decides what is
// accepted; the checks here only save a round trip.
const TYPES = {
  GENERAL: "General", IMAGE_REPLACEMENT: "Sustituir una imagen", IMAGE_GENERATION: "Generar una imagen",
  IMAGE_EDIT: "Editar una imagen", UI_REFERENCE_REDESIGN: "Rediseñar a partir de una captura"
} as Record<string, string>;
const ROLES = {
  CURRENT_BASE: "Estado actual", EDIT_TARGET: "Original a editar o sustituir", STYLE_REFERENCE: "Referencia de estilo",
  DESIRED_RESULT: "Resultado deseado", REQUIREMENT_DOCUMENT: "Documento de requisitos"
} as Record<string, string>;
const KINDS = { IMAGE: "Imagen", SCREENSHOT: "Captura de pantalla", FILE: "Archivo", LINK: "Enlace" } as Record<string, string>;
const MB = 1024 * 1024;
const MAX = { attachments: 6, file: 5 * MB, message: 12 * MB };
const PREVIEW = ["image/png", "image/jpeg", "image/gif", "image/webp"];

const ERRORS: Record<string, string> = {
  FORBIDDEN: "Tu rol no puede crear órdenes en este proyecto.",
  INTENT_MODEL_NOT_CONFIGURED: "No hay modelo configurado para interpretar órdenes. No se ha gastado nada.",
  INTENT_GATEWAY_NOT_CONFIGURED: "La interpretación de órdenes no está configurada en este entorno.",
  PRICING_REQUIRED: "Falta el precio verificado del modelo. No se ha gastado nada.",
  BUDGET_POLICY_REQUIRED: "El proyecto no tiene presupuesto. Un administrador debe definirlo.",
  BUDGET_EXCEEDED: "El presupuesto del proyecto no cubre la siguiente llamada al modelo.",
  BUDGET_CURRENCY_UNSUPPORTED: "Hay costes en una moneda distinta de CHF y no se puede comprobar el presupuesto.",
  REPOSITORY_NOT_FOUND: "El proyecto no tiene repositorio: regístralo antes de crear órdenes.",
  SECRET_REJECTED: "El texto o un archivo parece contener una credencial. No se ha guardado nada.",
  ATTACHMENT_QUOTA_EXCEEDED: "No queda espacio para más adjuntos en este proyecto u organización.",
  RATE_LIMITED: "Demasiados envíos seguidos. Espera un minuto.",
  INTAKE_TOO_LARGE: "Los adjuntos son demasiado grandes: 5 MB por archivo, 12 MB y 6 adjuntos por orden.",
  visual_target_area_required: "Indica qué sección o componente hay que cambiar.",
  visual_references_required: "Este tipo de orden necesita al menos un adjunto.",
  style_reference_required: "Adjunta una referencia de estilo.",
  edit_target_required: "Marca qué adjunto es el original a editar.",
  attachment_type_forbidden: "Solo se admiten PNG, JPEG, GIF, WebP, PDF y texto; una imagen o captura debe ser una imagen.",
  attachment_source_scheme_forbidden: "Los enlaces deben empezar por https://.",
  attachment_source_private_host_forbidden: "No se admiten enlaces a direcciones locales o privadas."
};

interface Entry { key: number; role: string; kind: string; file?: File }
let nextKey = 0;

const base64 = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

export function NewOrder({ projectId, repositories, onCreated, onExpired }: {
  projectId: string; repositories: { id: string; fullName: string }[]; onCreated: () => void; onExpired: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [type, setType] = useState("GENERAL");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [message, setMessage] = useState<{ text: string; failed: boolean }>();
  const change = (key: number, patch: Partial<Entry>) =>
    setEntries((old) => old.map((entry) => entry.key === key ? { ...entry, ...patch } : entry));

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const text = String(values.get("objective")).trim();
    if (!text) return;
    const files = entries.filter((entry) => entry.file);
    if (entries.length > MAX.attachments || files.some((entry) => entry.file!.size > MAX.file)
      || files.reduce((sum, entry) => sum + entry.file!.size, 0) > MAX.message) {
      return setMessage({ failed: true, text: ERRORS.INTAKE_TOO_LARGE! });
    }
    if (!window.confirm("Crear la orden llama al modelo y consume presupuesto del proyecto. ¿Continuar?")) return;
    setBusy(true); setMessage(undefined);
    try {
      const attachments = await Promise.all(entries.map(async ({ key, kind, role, file }) => file
        ? { kind, role, filename: file.name, contentBase64: await base64(file) }
        : { kind, role, url: String(values.get(`url-${key}`)).trim() }));
      const optional = (name: string) => String(values.get(name) ?? "").trim() || undefined;
      await api(`/projects/${projectId}/intake`, { method: "POST", body: JSON.stringify({
        text, ...(type === "GENERAL" ? {} : { intakeType: type }), targetArea: optional("targetArea"),
        targetRepositoryId: optional("repository"), ...(attachments.length ? { attachments } : {})
      }) });
      form.reset();
      setEntries([]); setType("GENERAL");
      setMessage({ text: "Orden creada.", failed: false });
      onCreated();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onExpired();
      const known = caught instanceof ApiError
        ? [...caught.failures, caught.code].map((code) => ERRORS[code]).find(Boolean) : undefined;
      setMessage({ failed: true,
        text: known ?? "No se pudo confirmar la creación. Revisa la lista de órdenes antes de repetirla." });
      onCreated();
    } finally {
      setBusy(false);
    }
  }

  return (
    <details>
      <summary>Crear orden</summary>
      <form className="budget-form" onSubmit={create}>
        <label>Objetivo<textarea name="objective" required maxLength={20000} rows={3} /></label>
        <label>Tipo de pedido
          <select value={type} onChange={(event) => setType(event.target.value)}>
            {Object.entries(TYPES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label>Sección o componente a cambiar{type === "UI_REFERENCE_REDESIGN" ? "" : " (opcional)"}
          <input name="targetArea" maxLength={200} required={type === "UI_REFERENCE_REDESIGN"} />
        </label>
        {repositories.length ? <label>Repositorio (opcional)
          <select name="repository" defaultValue="">
            <option value="">Sin indicar</option>
            {repositories.map((repository) => <option key={repository.id} value={repository.id}>{repository.fullName}</option>)}
          </select>
        </label> : null}
        <label>Añadir archivos (PNG, JPEG, GIF, WebP, PDF o texto; 5 MB cada uno)
          <input type="file" multiple accept=".png,.jpg,.jpeg,.gif,.webp,.pdf,.txt,.md,.csv,.json,.log,.yaml,.yml"
            onChange={(event) => {
              const added = Array.from(event.target.files ?? [], (file) =>
                ({ key: nextKey++, role: "", kind: file.type.startsWith("image/") ? "IMAGE" : "FILE", file }));
              event.target.value = "";
              setEntries((old) => [...old, ...added]);
            }} />
        </label>
        <button type="button" onClick={() => setEntries((old) => [...old, { key: nextKey++, role: "", kind: "LINK" }])}>
          Añadir enlace</button>
        {entries.map((entry, index) => {
          const name = entry.file?.name ?? `enlace ${index + 1}`;
          return (
            <fieldset key={entry.key} className="attachment">
              <legend>{entry.file ? name : "Enlace"}</legend>
              {entry.file ? null : <label>Dirección https
                <input name={`url-${entry.key}`} type="url" required maxLength={2048} placeholder="https://" />
              </label>}
              {entry.file?.type.startsWith("image/") ? <label>Tipo de imagen
                <select value={entry.kind} onChange={(event) => change(entry.key, { kind: event.target.value })}>
                  <option value="IMAGE">{KINDS.IMAGE}</option><option value="SCREENSHOT">{KINDS.SCREENSHOT}</option>
                </select>
              </label> : null}
              <label>Para qué sirve
                <select required value={entry.role} onChange={(event) => change(entry.key, { role: event.target.value })}>
                  <option value="">Elige…</option>
                  {Object.entries(ROLES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              <button type="button" onClick={() => setEntries((old) => old.filter((other) => other.key !== entry.key))}>
                Quitar<span className="sr-only"> {name}</span></button>
            </fieldset>
          );
        })}
        <button type="submit" className="primary" disabled={busy}>Crear orden</button>
        {message ? <p className={message.failed ? "error" : "status-message"} role={message.failed ? "alert" : "status"}>
          {message.text}</p> : null}
      </form>
    </details>
  );
}

interface Carried {
  intakeType: string; targetArea: string | null;
  attachments: Array<{ id: string; kind: string; role: string; source: string; filename: string | null;
    mimeType: string | null; sizeBytes: number }>;
}

/** Loaded only when opened. */
export function Attachments({ projectId, orderId, count, onExpired }: {
  projectId: string; orderId: string; count: number; onExpired: () => void;
}) {
  const [data, setData] = useState<Carried>();
  const [failed, setFailed] = useState(false);

  async function load() {
    if (data) return;
    setFailed(false);
    try {
      setData(await api<Carried>(`/projects/${projectId}/orders/${orderId}/attachments`));
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onExpired();
      setFailed(true);
    }
  }

  return (
    <details onToggle={(event) => { if (event.currentTarget.open) void load(); }}>
      <summary>Adjuntos ({count})</summary>
      {failed ? <p className="error" role="alert">No se pudieron cargar los adjuntos.</p> : null}
      {data ? <>
        <p className="muted small">{TYPES[data.intakeType] ?? data.intakeType}
          {data.targetArea ? ` · a cambiar: ${data.targetArea}` : ""}</p>
        <ul className="rows">{data.attachments.map((item) => {
          const content = `/api/projects/${projectId}/attachments/${item.id}/content`;
          return (
            <li key={item.id} className="attachment">
              <p><strong>{ROLES[item.role] ?? item.role}</strong> · {KINDS[item.kind] ?? item.kind}</p>
              {item.kind === "LINK"
                ? <p className="small"><a href={item.source} target="_blank" rel="noreferrer noopener">{item.source}</a></p>
                : <>
                  {PREVIEW.includes(item.mimeType!) ? <img src={content} alt={`Vista previa de ${item.filename}`} /> : null}
                  <p className="small"><a href={content} download={item.filename!}>Descargar {item.filename}</a>{" "}
                    <span className="muted">({Math.max(1, Math.round(item.sizeBytes / 1024))} KB)</span></p>
                </>}
            </li>
          );
        })}</ul>
      </> : null}
    </details>
  );
}
