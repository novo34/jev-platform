import React, { FormEvent, useEffect, useState } from "react";
import { api, ApiError } from "./api.js";

// PLT-026/027. A person links and unlinks their own Telegram or WhatsApp account.
const NAMES = { TELEGRAM: "Telegram", WHATSAPP: "WhatsApp" } as const;
type Channel = keyof typeof NAMES;
interface Data {
  enabled: Channel[];
  projects: { id: string; name: string }[];
  links: { id: string; channel: Channel; endsWith: string; projectName: string | null; createdAt: string }[];
}

export function Channels({ onExpired }: { onExpired: () => void }) {
  const [data, setData] = useState<Data>();
  const [code, setCode] = useState<{ code: string; channel: Channel; expiresAt: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run(work: () => Promise<void>) {
    setBusy(true); setError("");
    try {
      await work();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onExpired();
      setError(caught instanceof ApiError && caught.status === 403 ? "Tu rol no puede usar los canales."
        : caught instanceof ApiError && caught.status === 429 ? "Demasiados códigos seguidos. Espera un minuto."
        : "No se pudo completar. Vuelve a intentarlo.");
    } finally {
      setBusy(false);
    }
  }
  const load = async () => setData(await api<Data>("/channels"));
  useEffect(() => { void run(load); }, []);

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const channel = String(values.get("channel")) as Channel;
    const projectId = String(values.get("project"));
    void run(async () => {
      const created = await api<{ code: string; expiresAt: string }>("/channels/link-codes", {
        method: "POST", body: JSON.stringify({ channel, ...(projectId ? { projectId } : {}) })
      });
      setCode({ ...created, channel });
    });
  }

  return (
    <section className="provider-card" aria-labelledby="channels-title">
      <h2 id="channels-title">Telegram y WhatsApp</h2>
      <p className="muted">
        Vincula tu cuenta para crear pedidos y consultar su estado desde el móvil. Cada pedido pide confirmación.
        Aprobar, fusionar, desplegar y borrar se hace solo en este panel.
      </p>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {data?.links.length ? <ul>
        {data.links.map((link) => <li key={link.id}>
          <p>{NAMES[link.channel]} ••••{link.endsWith} · {link.projectName
            ? `proyecto por defecto: ${link.projectName}` : "sin proyecto por defecto"} · vinculado el {
            new Date(link.createdAt).toLocaleDateString("es")}</p>
          <button className="danger" disabled={busy} aria-label={`Desvincular ${NAMES[link.channel]}`} onClick={() => {
            if (!window.confirm(`¿Desvincular ${NAMES[link.channel]}? Dejará de poder usar tu cuenta.`)) return;
            void run(async () => { await api(`/channels/links/${link.id}`, { method: "DELETE" }); await load(); });
          }}>Desvincular</button>
        </li>)}
      </ul> : data ? <p>No tienes ninguna cuenta vinculada.</p> : null}
      {data && !data.enabled.length ? <p>Ningún canal está activado en este entorno.</p> : null}
      {data?.enabled.length ? <form onSubmit={create}>
        <label>Canal
          <select name="channel">{data.enabled.map((channel) => <option key={channel} value={channel}>{NAMES[channel]}</option>)}</select>
        </label>
        <label>Proyecto por defecto
          <select name="project">
            <option value="">Ninguno: lo indicaré en cada mensaje</option>
            {data.projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
        <div className="actions">
          <button className="primary" type="submit" disabled={busy}>Generar código de vínculo</button>
          <button type="button" disabled={busy} onClick={() => void run(load)}>Actualizar lista</button>
        </div>
      </form> : null}
      {code ? <div role="status">
        <p>Envía este mensaje al bot de {NAMES[code.channel]} antes de las {
          new Date(code.expiresAt).toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit" })}. Sirve una sola vez:</p>
        <p><code>vincular {code.code}</code></p>
      </div> : null}
    </section>
  );
}
