import React, { FormEvent, useCallback, useEffect, useState } from "react";
import { api, apiText, ApiError } from "./api.js";
import { Badge, when } from "./Dashboard.js";

// PLT-023. Renders GET /costs and the project report. Amounts arrive summed by the
// server as decimal strings and are never turned into numbers here.
interface Total { currency: string; amount: string; events: number }
interface Item extends Total { key: string | null; label: string }
interface BudgetData {
  currency: string; timeZone: string;
  periods: Array<{ period: "DAY" | "MONTH"; periodStart: string; limitChf: number | null;
    spentChf: number; reservedChf: number }>;
}
interface CostData {
  from: string; to: string; projectId: string | null; total: number; totals: Total[]; items: Item[];
  budget: BudgetData | null; projects: Array<{ id: string; name: string }>;
}
interface Report {
  generatedAt: string; project: { name: string; status: string };
  orders: Array<{ status: string; count: number }>; tasks: Array<{ status: string; count: number }>;
  verifications: { signedTasks: number; runs: Array<{ status: string; verdict: string | null; count: number }> };
  deployments: Array<{ environment: string; kind: string; status: string; revision: string }>;
}

const GROUPS = { project: "Proyecto", order: "Orden", task: "Tarea", provider: "Proveedor", model: "Modelo",
  day: "Día", month: "Mes" };
// At least two decimals, without the trailing zeros of numeric(14,6).
const money = (amount: string, currency: string) => `${currency} ${amount.replace(/(\.\d\d\d*?)0+$/, "$1")}`;
const today = () => new Date().toISOString().slice(0, 10);

function Counts({ title, rows }: { title: string; rows: Array<{ status: string; count: number }> }) {
  return (
    <>
      <h3>{title}</h3>
      {rows.length === 0 ? <p className="muted">No hay registros.</p> : <ul className="counts">
        {rows.map((row) => <li key={row.status}><Badge state={row.status} /> {row.count}</li>)}
      </ul>}
    </>
  );
}

export function Costs({ projectId = "", onExpired }: { projectId?: string; onExpired: () => void }) {
  const [filters, setFilters] = useState(() => ({
    projectId, groupBy: "project", from: `${today().slice(0, 7)}-01`, to: today()
  }));
  const [loaded, setLoaded] = useState<{ data: CostData; report: Report | null; groupBy: string }>();
  const [projects, setProjects] = useState<CostData["projects"]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [downloading, setDownloading] = useState(false);

  const fail = useCallback((caught: unknown, fallback: string) => {
    if (caught instanceof ApiError && caught.status === 401) return onExpired();
    const known: Record<string, string> = {
      FORBIDDEN: "Tu rol no tiene acceso a los costes.",
      NOT_FOUND: "No se encontró el proyecto.",
      INVALID_RANGE: "Rango de fechas no válido: «Desde» no puede ser posterior a «Hasta» y como máximo son 366 días.",
      TOO_MANY_ROWS: "Demasiados registros para un solo archivo. Acorta el rango de fechas."
    };
    setError((caught instanceof ApiError && known[caught.message]) || fallback);
  }, [onExpired]);

  const range = `from=${filters.from}&to=${filters.to}`;
  const query = `${range}${filters.projectId ? `&projectId=${filters.projectId}` : ""}`;

  useEffect(() => {
    // A late answer of earlier filters is dropped.
    let current = true;
    setLoading(true); setError(""); setLoaded(undefined);
    Promise.all([
      api<CostData>(`/costs?groupBy=${filters.groupBy}&${query}`),
      filters.projectId ? api<Report>(`/projects/${filters.projectId}/report?${range}`) : null
    ]).then(([data, report]) => {
      if (!current) return;
      setLoaded({ data, report, groupBy: filters.groupBy });
      setProjects(data.projects);
      setLoading(false);
    }, (caught: unknown) => {
      if (!current) return;
      setLoading(false);
      fail(caught, "No se pudieron cargar los costes.");
    });
    return () => { current = false; };
  }, [filters, query, range, fail]);

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const value = (name: string) => String(values.get(name) ?? "");
    setFilters({ projectId: value("projectId"), groupBy: value("groupBy"), from: value("from"), to: value("to") });
  }

  async function download() {
    setDownloading(true); setError("");
    try {
      const url = URL.createObjectURL(new Blob([await apiText(`/costs.csv?${query}`)], { type: "text/csv" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `costes-${filters.from}-${filters.to}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url));
    } catch (caught) {
      fail(caught, "No se pudo descargar el archivo.");
    } finally {
      setDownloading(false);
    }
  }

  const data = loaded?.data, report = loaded?.report;

  return (
    <>
      <header>
        <p className="eyebrow">Costes</p>
        <h1>Costes e informes</h1>
        <p className="muted small">Importes registrados por llamada al modelo. Las fechas son días UTC, ambos incluidos.</p>
      </header>

      <form className="filters" onSubmit={apply}>
        <label>Proyecto
          <select key={projects.length} name="projectId" defaultValue={filters.projectId}>
            <option value="">Todos</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>Agrupar por
          <select name="groupBy" defaultValue={filters.groupBy}>
            {Object.entries(GROUPS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label>Desde<input type="date" name="from" required defaultValue={filters.from} /></label>
        <label>Hasta<input type="date" name="to" required defaultValue={filters.to} /></label>
        <button type="submit" className="primary">Aplicar</button>
      </form>

      {loading ? <p role="status">Cargando costes…</p> : null}
      {error ? <p className="error" role="alert">{error}</p> : null}

      {data ? <>
        <section className="panel" aria-labelledby="costs-title">
          <h2 id="costs-title">Costes del {data.from} al {data.to}</h2>
          {data.items.length === 0 ? <p className="muted">No hay costes en este rango.</p> : <>
            <table className="costs">
              <thead><tr><th scope="col">{GROUPS[loaded!.groupBy as keyof typeof GROUPS]}</th>
                <th scope="col">Importe</th><th scope="col">Registros</th></tr></thead>
              <tbody>
                {data.items.map((item) => <tr key={`${item.key}-${item.currency}`}>
                  <th scope="row">{item.label}</th><td>{money(item.amount, item.currency)}</td><td>{item.events}</td>
                </tr>)}
              </tbody>
              <tfoot>
                {data.totals.map((total) => <tr key={total.currency}>
                  <th scope="row">Total {total.currency}</th>
                  <td>{money(total.amount, total.currency)}</td><td>{total.events}</td>
                </tr>)}
              </tfoot>
            </table>
            {data.total > data.items.length
              ? <p className="muted small">Se muestran {data.items.length} de {data.total} filas; los totales incluyen todas.</p>
              : null}
            <button type="button" disabled={downloading} onClick={() => void download()}>Descargar CSV</button>
          </>}
          {data.budget ? <>
            <h3>Presupuesto</h3>
            <p className="muted small">Periodos en hora de {data.budget.timeZone} que contienen el {data.to}.</p>
            <ul className="counts">
              {data.budget.periods.map((p) => <li key={p.period}>
                {p.period === "DAY" ? "Día" : "Mes"} desde {p.periodStart}: {data.budget!.currency} {p.spentChf} gastado,{" "}
                {p.reservedChf} reservado, {p.limitChf == null ? "sin límite" : `límite ${p.limitChf}`}
              </li>)}
            </ul>
          </> : null}
        </section>

        {report ? <section className="panel" aria-labelledby="report-title">
          <h2 id="report-title">Informe de {report.project.name}</h2>
          <p className="muted small">Generado: {when(report.generatedAt)}. Órdenes, tareas y despliegues muestran el
            estado actual; costes y verificaciones, el rango elegido.</p>
          <p><Badge state={report.project.status} /></p>
          <Counts title="Órdenes por estado" rows={report.orders} />
          <Counts title="Tareas por estado" rows={report.tasks} />
          <h3>Verificaciones</h3>
          <p>Tareas con verificación firmada: {report.verifications.signedTasks}</p>
          {report.verifications.runs.length === 0 ? <p className="muted">No hay ejecuciones del verificador.</p>
            : <ul className="counts">
              {report.verifications.runs.map((run) => <li key={`${run.status}-${run.verdict}`}>
                <Badge state={run.status} /> {run.verdict ?? "sin veredicto"}: {run.count}
              </li>)}
            </ul>}
          <h3>Último despliegue por entorno</h3>
          {report.deployments.length === 0 ? <p className="muted">No hay despliegues.</p> : <ul className="counts">
            {report.deployments.map((d) => <li key={`${d.kind}-${d.environment}-${d.revision}`}>
              {d.environment} ({d.kind}): <Badge state={d.status} /> revisión {d.revision.slice(0, 7)}
            </li>)}
          </ul>}
        </section> : null}
      </> : null}
    </>
  );
}
