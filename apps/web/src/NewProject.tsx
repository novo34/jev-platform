import React, { FormEvent, useState } from "react";
import { api, ApiError } from "./api.js";

// PLT-035. An ADMIN registers a project, or completes one left in SETUP. The server decides.

const ERRORS: Record<string, string> = {
  FORBIDDEN: "Solo un administrador de la organización puede hacer esto.",
  PROJECT_NAME_IN_USE: "Ya hay un proyecto con ese nombre.",
  REPOSITORY_IN_USE: "Ese repositorio ya está en otro proyecto.",
  STAGING_URL_IN_USE: "Esa dirección de pruebas ya la usa otro repositorio.",
  INVALID_STAGING_URL: "La dirección de pruebas debe empezar por https:// y no llevar usuario ni contraseña.",
  INVALID_PROJECT: "Revisa el nombre y el repositorio.",
  PROJECT_NOT_IN_SETUP: "El proyecto ya no está en preparación. Pulsa Actualizar."
};

function useSend(onExpired: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function send(task: () => Promise<void>) {
    setBusy(true); setError("");
    try {
      await task();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onExpired();
      setError((caught instanceof ApiError && ERRORS[caught.code]) || "No se pudo completar. Revisa los datos e inténtalo de nuevo.");
    }
    setBusy(false);
  }
  return { busy, error, send };
}

const Staging = ({ required }: { required: boolean }) => <>
  <label>Dirección del entorno de pruebas{required ? "" : " (opcional)"}
    <input name="stagingUrl" type="url" required={required} maxLength={2000} placeholder="https://" />
  </label>
  <label className="check"><input type="checkbox" name="stagingDatabase" required={required} />
    El entorno de pruebas tiene su propia base de datos</label>
</>;

export function NewProject({ onExpired }: { onExpired: () => void }) {
  const { busy, error, send } = useSend(onExpired);
  const [created, setCreated] = useState<{ id: string; status: string; repositoryId: string }>();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const stagingUrl = String(values.get("stagingUrl")).trim();
    setCreated(undefined);
    void send(async () => {
      const { project } = await api<{ project: { id: string; status: string; repositoryId: string } }>("/projects", {
        method: "POST", body: JSON.stringify({
          name: String(values.get("name")).trim(), repository: String(values.get("repository")).trim(),
          ...(stagingUrl ? { stagingUrl } : {}), stagingDatabase: values.has("stagingDatabase")
        })
      });
      form.reset();
      setCreated(project);
    });
  }

  return (
    <article className="provider-card" aria-labelledby="new-project-title">
      <h2 id="new-project-title">Nuevo proyecto</h2>
      <p className="muted">Sin dirección de pruebas y base de datos propia, queda en preparación y no puede ejecutar trabajos.</p>
      <form className="budget-form" onSubmit={submit}>
        <label>Nombre del proyecto<input name="name" required maxLength={200} /></label>
        <label>Repositorio de GitHub (dueño/nombre)
          <input name="repository" required maxLength={200} pattern="[A-Za-z0-9_.\-]+/[A-Za-z0-9_.\-]+" />
        </label>
        <Staging required={false} />
        <button type="submit" className="primary" disabled={busy}>Crear proyecto</button>
      </form>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {created ? <p className="status-message" role="status">
        Proyecto creado{created.status === "SETUP" ? " en preparación" : ""}.{" "}
        <a href={`#ajustes/${created.id}/${created.repositoryId}`}>Conectar su repositorio con GitHub</a>{" · "}
        <a href={`#proyecto/${created.id}`}>Abrir el proyecto</a>
      </p> : null}
    </article>
  );
}

export function ActivateProject({ projectId, onDone, onExpired }: {
  projectId: string; onDone: () => void; onExpired: () => void;
}) {
  const { busy, error, send } = useSend(onExpired);
  return (
    <section className="panel" aria-labelledby="activate-title">
      <h2 id="activate-title">Proyecto en preparación</h2>
      <p>Para poder ejecutar trabajos necesita un entorno de pruebas con su propia base de datos.</p>
      <form className="budget-form" onSubmit={(event) => {
        event.preventDefault();
        const stagingUrl = String(new FormData(event.currentTarget).get("stagingUrl")).trim();
        void send(async () => {
          await api(`/projects/${projectId}/activate`,
            { method: "POST", body: JSON.stringify({ stagingUrl, stagingDatabase: true }) });
          onDone();
        });
      }}>
        <Staging required />
        <button type="submit" className="primary" disabled={busy}>Activar el proyecto</button>
      </form>
      {error ? <p className="error" role="alert">{error}</p> : null}
    </section>
  );
}
