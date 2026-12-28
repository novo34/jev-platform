# PROGRESO — JEV Platform

## Identificación

- Platform: `novo34/jev-platform`. Foundation: `novo34/base-skills_klever`.
- Rama de trabajo: `docs/rsc-memory-development-20261228`, desde `main` (`ebe7894`).
- Última actualización: 2026-12-28. Entorno: Codex Work; lecturas y publicación mediante conector GitHub, validación documental local.
- Documentación aplicable: [PRD](docs/product-specs/PRD.md), [SPEC](docs/product-specs/SPEC.md),
  [ROADMAP](docs/product-specs/ROADMAP.md) y el [Development Control Gate de Foundation][gate].

## Estado canónico del proyecto

El siguiente bloque proyecta la observación del [backlog de Foundation][backlog].
`platform_sha` identifica la base integrada verificada. El SHA de una PR se comprueba
en GitHub y se contrasta con sus checks y revisiones, ya que cambia con cada commit.

```json
{
  "foundation_sha": "fcca4f34d51fc2dd1b78d58b2b6716236b04ad09",
  "platform_sha": "ebe7894eb2c53056c5faed403cf1aa4acc36cc67",
  "last_completed": {
    "task": "PLT-035",
    "status": "DONE",
    "pr": "https://github.com/novo34/jev-platform/pull/106",
    "ci": "https://github.com/novo34/jev-platform/actions/runs/52128576072",
    "review": "https://github.com/novo34/jev-platform/pull/106#issuecomment-8123581922"
  },
  "next_task": {
    "task": "PLT-036",
    "status": "TODO"
  },
  "requires_operator_authorization": true,
  "next_action": "PLT-036, piloto de Espacore: necesita al operador (repositorio, staging, datos de prueba y una tarea real). Estado del MVP y decisiones pendientes en docs/MVP-READINESS.md."
}
```

La fase es implementación controlada de Platform. PLT-009 y PLT-010 figuran como
`DONE`. PLT-050 y PLT-051 están DONE en Foundation (PLT-051 en el PR #26, `828af46`). PLT-051 está fusionado en Platform ([PR #30](https://github.com/novo34/jev-platform/pull/30)) y aceptado en JEV Staging el 17 de noviembre de 2026. PLT-011 está DONE en Foundation (PR #27, `f145a85`). PLT-012 está DONE en Foundation ([PR #29](https://github.com/novo34/base-skills_klever/pull/29), `5509b2c`) y fusionada en Platform ([PR #38](https://github.com/novo34/jev-platform/pull/38), `baa23e9`). NEXT_TASK pasa a PLT-052 (caché de prompts del Model Gateway), con diseño aprobado por el operador el 2026-11-18. La PR 1/6 de PLT-052 (constructor determinista del prompt, `packages/model-gateway/src/prompt-builder.ts`, sin conectar al gateway) está fusionada ([PR #41](https://github.com/novo34/jev-platform/pull/41), `25b2add`). La PR 2/6 (usage normalizado, precios de caché y migración 0029) está fusionada ([PR #42](https://github.com/novo34/jev-platform/pull/42), `5e8caef`); la PR 3/6 (interruptor y fallo seguro, [PR #43](https://github.com/novo34/jev-platform/pull/43), `7c867df`) y la PR 4/6 (adaptador Anthropic, [PR #44](https://github.com/novo34/jev-platform/pull/44), `a7acf1c`) están fusionadas; la PR 5/6 (vistas de métricas y alerta de prefijo inestable) está hecha en esta rama, pendiente de PR y fusión; la PR 6/6 (harness) requiere su fusión previa y las claves por formulario seguro para la ejecución pagada. Fase actual: PLT-012 cerrada; PLT-052 en implementación PR a PR. Staging aceptó la integración
GitHub App el 23 de octubre de 2026 en `0882b4c661a2bd6a92bcf895cb1417981fcd565e`.
La remediación de [PR #24][audit-pr] se verificó en staging mediante un merge
autorizado con informe independiente firmado. El alcance de esta aceptación
fue el entorno de pruebas y el repositorio de aceptación.

## Objetivo actual

Conservar un punto de reanudación verificable en Platform y distinguir el cierre histórico
de PLT-010 de la aceptación operativa de su remediación de seguridad.

## Última sesión de desarrollo

Ampliación documental de memoria y continuidad, 2026-12-28.

- Autorización: el operador solicita incorporar las mejoras al roadmap, PRD y SPEC para desarrollo. Alcance documental; no activa agentes, proveedores, canales ni despliegues.
- Base verificada por GitHub: Platform `ebe7894eb2c53056c5faed403cf1aa4acc36cc67`; Foundation `fcca4f34d51fc2dd1b78d58b2b6716236b04ad09`. El gate y NEXT_TASK se ejecutaron sobre una copia de los archivos de ese SHA obtenida por el conector: válidos, siguiente PLT-036. Se conserva su estado y el cierre histórico de PLT-035.
- PRD §39–42, SPEC §49–52 y la ampliación del ROADMAP documentan sincronización de memoria, recuperación por fragmentos, utilidad/correcciones y mantenimiento reversible. Incluyen 16 requisitos nuevos, dependencias, pruebas de aceptación y cuatro entregas propuestas RSC-MEM-01 a 04.
- La PR #26 permanece abierta, draft y con conflictos, head `8492cd2a7686df986d21ff301a4ac393682091a9`. Se reservan sus números de sección para evitar colisiones. Esta ampliación parte de main y no declara integrado su contenido.
- Fuentes comprobadas: Harness `2a1b254929d998ca7168b47c260bec3db804c0ec` y Brain `5ca8199d8c6c64aad97290bd8c6f9070c92d210c`; código y commits de origen enlazados en ROADMAP. Son referencias de diseño, no evidencia de implementación JEV.
- Validación: gate/NEXT_TASK válidos; revisión de estructura del checkpoint, trazabilidad de los 16 IDs, dependencias contra el backlog, enlaces locales añadidos y whitespace. Los resultados finales y la revisión del SHA publicado se consultan en la PR; CI y Greptile pendientes al publicar. No se ha ejecutado el runtime ni se afirma una mejora porcentual.
- Limitación del entorno: git fetch falla por cadena TLS local. Se preservó el checkout antiguo sin reset/rebase; se leyeron los archivos actuales por el conector. La comprobación completa de ascendencia/check-progress se delega al CI del checkout real de la PR, sin simular su resultado.
- Higiene: cuatro archivos Markdown previstos; sin código, migraciones, secretos ni dependencias nuevas.
- Siguiente acción documental: revisar CI/Greptile del SHA publicado e incorporar hallazgos. Antes de implementar, registrar las tareas de seguimiento y sus IDs/dependencias mediante PlanRevision en Foundation; esta planificación no cambia NEXT_TASK ni habilita saltos.

### Sesión anterior

PLT-035, prueba completa con servicios reales, 2026-12-27.

- Pedido, desarrollo, pull request, verificación firmada, staging, aprobación del operador y fusión en
  `novo34/jev-staging-demo`, por 0,21 CHF. Evidencia, fallos corregidos y límites en
  [docs/PLT-035-PILOT.md](docs/PLT-035-PILOT.md).
- PLT-035 cerrada en Foundation. Estado del MVP en [docs/MVP-READINESS.md](docs/MVP-READINESS.md); PLT-036 necesita al operador.

### Sesión anterior

PLT-035, criterios en la pantalla de revisión (rama `feat/plt-035-criterios`), 2026-12-27. Hallado en la prueba real.

- La revisión decía «no tiene criterios registrados» en las tareas creadas desde un pedido, y con informe firmado no
  mostraba el detalle. Ahora enseña los criterios del contrato y el juicio del verificador sobre ese mismo commit.

PLT-035, citas del verificador y claves de requisito (rama `feat/plt-035-citas`), 2026-12-27. Hallado en la prueba real.

- El verificador ofrecía citar cualquier evidencia aprobada, pero el servidor no admite `DIFF`, `BUILD` ni `HYGIENE`: un
  criterio de alcance («solo cambian estos archivos») quedaba `UNVERIFIABLE`. Se corrige la instrucción; la regla no cambia.
- Repetir la clave de un requisito daba un error 500 después de pagar al modelo. Ahora se rechaza antes de gastar.

PLT-035, evidencias que el verificador sabe comprobar (rama `feat/plt-035-evidencia`), 2026-12-27.

- Fallo hallado en la prueba real: el modelo redactaba `required_evidence` como frases («Diff que confirme…») y el
  verificador, que solo entiende nombres, rechazaba un cambio correcto con `EVIDENCE_ABSENT:OTHER`, sin salida posible.
- Hecho: el contrato generado solo admite los nombres de `CONTRACT_EVIDENCE`; una frase cuesta un reintento al generarlo.
  El verificador no se relaja: un nombre desconocido sigue bloqueando.
- Límite: los contratos ya guardados con frases no se corrigen; hay que crear el pedido de nuevo.

PLT-035, staging detrás de un túnel (rama `feat/plt-035-tunel`), 2026-12-27.

- Motivo: el servidor doméstico publica por un túnel de Cloudflare; `<slug>.staging.<dominio>` no lo cubre su certificado
  y un dominio `https` en Traefik redirige en bucle.
- Hecho: `JEV_STAGING_EDGE_TLS=1` usa `https://<slug>-staging.<dominio>` y crea el dominio sin certificado. Apagado por
  defecto: sin la variable nada cambia. Detalle en [docs/STAGING_SEND.md](docs/STAGING_SEND.md#activación).
- No comprobado: Dokploy y túnel reales (se comprobarán en la prueba completa de PLT-035).

PLT-035, reintento del primer intento y alta de proyecto desde el panel (rama `feat/plt-035-ensayo`), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin migraciones ni dependencias externas
  (`@jev/api` usa ya `@jev/projects`). Sin commit.
- Hecho: una primera ejecución fallida sin commit se puede reintentar desde el pedido; un ADMIN da de alta un
  proyecto y lo pasa de `SETUP` a `ACTIVE` (pausar y reanudar ya no se saltan ese paso). Permiso nuevo de `jev_runtime` en los dos guiones: `UPDATE
  (staging_url, staging_database_enabled)` sobre `repositories`. Detalle en
  [docs/DEVELOPER_RUNNER.md](docs/DEVELOPER_RUNNER.md#starting-work-from-the-panel) y
  [docs/PROJECT_REGISTRY.md](docs/PROJECT_REGISTRY.md#registration-from-the-panel).
- Antes de desplegar: aplicar los permisos (el `migrator` lo hace) antes que el código.
- Límites: sin alta de usuarios ni miembros; un commit publicado sin PR no tiene reintento ni retrabajo.
- Validaciones (PostgreSQL 18 desechable): build, typecheck, api 255, worker 259 (2 omitidas), control 190,
  execution-plan 160 (4 omitidas), work-orders 157 (1 omitida), db 46, projects 9, navegador 27 (API simulada),
  topología PASS, `check-secrets` y `check-security-findings` (9, ninguno bloquea).
- No comprobado: GitHub, modelo, Dokploy y Docker reales, lector de pantalla, PostgreSQL 16, CI, Greptile ni
  revisión independiente.
- Siguiente acción: revisar, commit y PR con CI y revisión sobre su SHA.

### Sesión anterior

PLT-035, arrancar un trabajo desde el panel (rama `feat/plt-035-ensayo`), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin migraciones ni dependencias. Sin commit.
- Hecho: en el proyecto, «Pedidos por empezar» y «Nuevo pedido»; pantalla del pedido con lo entendido, criterios,
  aclaraciones y «Empezar el trabajo». Una ruta nueva e idempotente encadena tarea, plan de un paso, contexto,
  handoff y ejecución, y audita quién confirmó qué versión. El ensayo del piloto usa ese camino. Contrato y
  límites en [docs/DEVELOPER_RUNNER.md](docs/DEVELOPER_RUNNER.md#starting-work-from-the-panel).
- Límites: una primera ejecución que falla sin publicar commit no se reintenta desde el panel (descartar la tarea y
  empezar de nuevo); sin guion de alta de proyecto, repositorio ni miembros.
- Validaciones (PostgreSQL 18 desechable): build, typecheck, api 251, worker 259 (2 omitidas), control 190,
  execution-plan 160 (4 omitidas), work-orders 157 (1 omitida), db 46, navegador 26 (API simulada), topología PASS,
  `check-secrets` y `check-security-findings` (9, ninguno bloquea).
- No comprobado: GitHub, modelo, Dokploy y Docker reales, lector de pantalla, PostgreSQL 16, CI, Greptile ni
  revisión independiente. PLT-035 sigue sin cumplirse.
- Siguiente acción: revisar, commit y PR con CI y revisión sobre su SHA.

### Sesión anterior

PLT-035, ensayo automático de extremo a extremo (rama `feat/plt-035-ensayo`, sobre PLT-046/047), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin migraciones ni dependencias.
- **PLT-035 NO está cumplida con este ensayo**: falta el recorrido real en el repositorio de prueba, que exige
  autorización del operador.
- Hecho: una prueba (`apps/worker/src/pilot.test.ts`) lleva un pedido hasta `main` por las rutas de la API y los
  ejecutores reales; solo está simulado el borde externo. Cobertura y simulaciones en
  [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#plt-035-end-to-end-rehearsal).
- Huecos corregidos: ninguna ruta sacaba una tarea de `PLANNED`, así que la primera ejecución respondía
  `TASK_NOT_RUNNING` (ahora pedirla la pasa a `RUNNING` como quien la pide); la aprobación humana, el descarte y
  otras órdenes sobre una tarea no salían en `/audit?taskId=` (ahora llevan `taskId`; lo ya escrito no se reescribe).
- Huecos sin resolver: el panel no tiene pantallas para crear el pedido con requisitos, la tarea, el blueprint, el
  handoff ni lanzar la primera ejecución (solo API); no existe una acción de aprobación del intent brief o del work
  order; no hay rutas para organizaciones, usuarios, miembros ni alta de proyectos; la aprobación y la promoción no
  son nodos de `requirement-trace` (se leen en `/tasks/:taskId/review` y `/audit`).
- Evidencia local (PostgreSQL 18 desechable): build y typecheck; el ensayo pasa en unos 9 s; worker 257 (2 omitidas),
  api 243, execution-plan 160 (4 omitidas), control 190; `check-secrets`, `check-security-findings` (9, ninguno bloquea)
  y `check-progress`.
- No comprobado: GitHub, Dokploy, modelo y Docker reales, proceso API y worker arrancados, PostgreSQL 16, CI,
  Greptile ni revisión independiente.
- Siguiente acción: PR con CI y revisión sobre su SHA; después, el recorrido real con autorización del operador.

### Sesión anterior

PLT-038, modo seguro para que JEV trabaje sobre sí mismo (rama `feat/plt-038-auto`, sobre PLT-049), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Migración `0056`, sin tablas, permisos ni
  dependencias. Sin commit ni PR.
- Hecho: repositorios propios en una función SQL, R4 forzado por disparador (y en las tareas ya existentes), apagado
  sin `JEV_SELF_DEVELOPMENT=1` en API, runners y firmador, fusión a `main` rechazada sin una vuelta atrás de staging
  probada, caminos de las puertas solo con autorización por nombre y aviso en la revisión. Contrato y límites en
  [docs/GITHUB_APP.md](docs/GITHUB_APP.md#work-on-jevs-own-repositories-plt-038).
- Riesgo de ejecución: en un repositorio propio R4 es la política del repositorio; con el modo encendido, lo pedido
  (`tasks.requested_risk`), las señales de todos los briefs del pedido y las revisiones del plan siguen teniendo que
  ser R0/R1 para desarrollador y verificador.
- Validaciones (PostgreSQL 18 desechable): build, typecheck, control 193, execution-plan 168 (4 omitidas), work-orders
  157 (1 omitida), db 46, staging 122, api 249, worker 263 (2 omitidas), navegador 25, `verify-db-topology` PASS con
  los dos guiones de permisos (56 migraciones), `check-secrets` y `check-security-findings`. La prueba de candados de
  staging cuenta los de todo el servidor y falló con otras suites a la vez; sola, pasa.
- No comprobado: repositorios, GitHub, Dokploy y modelos reales, proceso worker o firmador arrancado con la variable,
  pantalla en navegador con un repositorio propio, PostgreSQL 16, Docker, despliegue, CI, Greptile ni revisión
  independiente.
- Siguiente acción: revisar, commit y PR con CI y revisión sobre su SHA; aplicar `0056` antes que el código.
  Encender el modo exige autorización del operador.

### Sesión anterior

PLT-049, observabilidad adaptativa y centro de control (rama `feat/plt-049-centro`, sobre PLT-046/047), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin migración, tablas ni dependencias. Sin
  commit ni PR.
- Hecho: estado adaptativo por tarea (proyecto y revisión), higiene y aprendizaje en el proyecto, trazabilidad sin
  requisitos como «sin datos», bloqueos adaptativos en el Centro de atención con las reglas que ya rechazan, y
  avisos de canario en español con enlace. Detalle en
  [docs/CONTROL_PLANE.md](docs/CONTROL_PLANE.md#adaptive-engineering-control-center-plt-049). El criterio 2 ya lo
  cumplían las pantallas de PLT-045/046/047; se añade la prueba de que AUDITOR y DEVELOPER inspeccionan sin promover.
- Validaciones (PostgreSQL 18 desechable): build, typecheck, api 248 (32 archivos), execution-plan 160 (4 omitidas),
  navegador 25, `check-secrets` y `check-security-findings`.
- No comprobado: db, work-orders, `verify-db-topology` (no cambian permisos ni migraciones), worker y resto de
  paquetes, lector de pantalla, volumen grande, PostgreSQL 16, Docker, despliegue, CI, Greptile ni revisión
  independiente. Ninguna llamada a modelos.
- Riesgos: el canario usa el aviso de `0055` y deja de verse al marcarlo leído, por cada persona; el Centro de
  atención evalúa en cada carga todas las tareas abiertas visibles (una consulta, sin paginar en la base).
- Siguiente acción: revisar, commit y PR con CI y revisión sobre su SHA.

### Sesión anterior

PLT-046 y PLT-047, evaluación por repetición y canario supervisado (rama `feat/plt-046-evaluacion`, sobre PLT-026/027), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin dependencias; migración `0055`. Ninguna llamada a un modelo real.
- Hecho: corpus versionado con huella, repetición base/candidata por el Model Gateway en el worker (apagado por
  defecto y con aprobación del tope de gasto), informe derivado e inmutable en la base, flujo R4 impuesto por
  disparadores con reversión forzada del canario fallido, y su panel. `benchmark_status` de PLT-045 usa ya los
  informes. Contrato y límites en
  [docs/CONTROL_PLANE.md](docs/CONTROL_PLANE.md#replay-evaluation-and-supervised-canary-plt-046-plt-047).
- Límites: el canario es una repetición en sombra, no sirve trabajo real; la promoción solo se registra y el cambio
  lo aplica una persona por PR o migración; la prueba de reversión es una declaración; `RUNTIME` y `TOOLING` no
  se pueden evaluar; el corpus se crea solo por API; el ruido de latencia puede dar `PASS`.
- Validaciones (PostgreSQL 18 desechable): build, typecheck, db 46, work-orders 157 (1 omitida), api 220
  (30 archivos), worker 242 (2 omitidas), navegador 22, `check-secrets`, `check-security-findings` (9, ninguno
  bloquea) y `verify-db-topology` PASS (53 migraciones).
- No comprobado: modelo y clave reales, proceso worker arrancado con la activación, PostgreSQL 16, Docker,
  despliegue, lector de pantalla, resto de paquetes, CI, Greptile ni revisión independiente.
- Siguiente acción: PR con CI y revisión sobre su SHA; aplicar `0055` y repetir el provisionado
  antes que el código. Activar el evaluador exige autorización del operador por el gasto.

### Sesión anterior

PLT-026 y PLT-027, canales de Telegram y WhatsApp (rama `feat/plt-026-canales`, sobre PLT-028), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin dependencias nuevas; migración `0054`.
- Hecho: núcleo común y dos adaptadores, apagados sin configuración; autenticidad del proveedor, vínculo por código
  de un solo uso guardado como hash, bandeja idempotente, pedidos por `submitIntake` tras confirmación, estado y URL
  de staging, vincular y revocar en Ajustes, nginx y Compose de staging con variables vacías. Activación y uso en
  [docs/CHANNELS.md](docs/CHANNELS.md).
- Evidencia local (PostgreSQL 18 desechable): build y typecheck; db 46, api 232 (30 archivos), work-orders 157 (1
  omitida), staging 122, navegador 22; tras el último ajuste, 55 de canales, seguridad, intake y órdenes;
  `verify-db-topology` PASS con ambos guiones de permisos (52 migraciones), `check-secrets`,
  `check-security-findings` (9, ninguno bloquea), `docker compose config` de staging y `git diff --check`.
- No comprobado: Telegram y Meta reales (ni si `lookaside.fbsbx.com` redirige, que se rechazaría), nginx en marcha,
  PostgreSQL 16, modelo real, despliegue, lector de pantalla. Sin CI, Greptile ni revisión independiente.
- Riesgos: los mensajes se procesan de uno en uno por proceso; una respuesta no enviada no se reintenta; los límites
  de peticiones son por proceso; los mensajes de WhatsApp sin número de remitente se ignoran.
- Reanudación: PR con CI y revisión sobre su SHA; aplicar 0054 y los permisos antes que el código; activar cada canal
  es decisión del dueño (coste y cuentas).

### Sesión anterior

PLT-028 y PLT-029, trabajo visual (rama `feat/plt-028-visual`, sobre PLT-045), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin dependencias nuevas; migración `0052`.
- Hecho: generación y edición de imágenes en el Model Gateway (APAGADA sin `JEV_IMAGE_MODEL`), activos inmutables con
  revisión humana, aplicación a la rama por el commit controlado; capturas con rol al desarrollador solo con modelo
  declarado con visión; aprobación y fusión de pedidos visuales solo con staging del último commit; panel de
  comparación.
  Contrato en [docs/CONTROL_PLANE.md](docs/CONTROL_PLANE.md#visual-work-plt-028-plt-029).
- Corrección tras revisión (dos P1): el verificador admite un binario solo si sus bytes (SHA-256 y tamaño) y su ruta
  son los de una aplicación controlada de un activo aceptado de esa tarea, según el ledger de GitHub; el modelo recibe
  solo metadatos. El handoff usado al aplicar queda en el ledger: su paso cuenta como hecho y sus recursos como
  autorizados, sin ejecución de desarrollo. Sus archivos se reservan al reservar el commit, como en una ejecución.
  Probado con git real local y modelo falso.
- Validaciones locales (PostgreSQL 18 desechable) tras la corrección: build, typecheck, workspace 117 (18 omitidas),
  db 46, control 190, work-orders 157 (1 omitida), execution-plan 160 (4 omitidas), worker 245 (2 omitidas), api 221,
  navegador 23, `check-secrets`, `check-security-findings` y `verify-db-topology` PASS (53 migraciones).
  `COMMIT_DIFF_SCRIPT` se ejecutó además una vez en la imagen de git fijada (sin red). model-gateway (246) es anterior
  al rebase.
- No comprobado: API real de imágenes y visión (formato tomado del SDK oficial; cotas de tokens sin medir), GitHub
  real con un blob binario, la ejecución completa del verificador con Docker sobre un diff con
  imagen, nginx, staging, PostgreSQL 16, lector de
  pantalla, CI, Greptile ni revisión independiente. El criterio «revisado en staging» queda por demostrar.
- Límites: aplicar exige la tarea En ejecución. Borrar o renombrar una imagen se rechaza.
- Siguiente acción: revisión independiente y PR con CI sobre su SHA; aplicar `0052` y los dos provisionados antes que
  el código. La prueba con proveedor real necesita autorización de gasto, precios CHF y presupuesto.

### Sesión anterior

PLT-045, Skill health and evidence-based learning runtime (rama `feat/plt-045-aprendizaje`, sobre PLT-043), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin dependencias ni modelos; migración `0053`. Nada de PLT-046 ni PLT-047.
- Hecho: salud por habilidad o rol derivada de `task_runs` y `cost_events` más observaciones con evidencia,
  LearningCandidate versionado y ImprovementCandidate, todos de solo añadir y con eventos de origen validados por la base,
  y pantalla `#aprendizaje`. Contrato en
  [docs/CONTROL_PLANE.md](docs/CONTROL_PLANE.md#skill-health-and-evidence-based-learning-plt-045).
- Límites: solo developer y verifier tienen ejecuciones que derivar; `null` se muestra «sin datos» y se aparta del esquema
  de Foundation, que exige número; no hay aprobación ni evaluación; la pantalla es de lectura; un candidato de alcance
  organización solo se lista en su proyecto.
- Validaciones (PostgreSQL 18 desechable, sin paralelismo de ficheros): db 46, work-orders 157 (1 omitida), api 213
  (29 archivos), navegador 21, build, typecheck, `check-secrets`, `check-security-findings` y
  `verify-db-topology` PASS (51 migraciones).
- No comprobado: PostgreSQL 16, Docker, despliegue, datos reales, lector de pantalla, resto de paquetes, CI, Greptile ni
  revisión independiente.
- Siguiente acción: PR con CI y revisión sobre su SHA; aplicar `0053` y repetir el provisionado antes que el código.

### Sesión anterior

PLT-043, revisión de artefactos y documentación viva (rama `feat/plt-043-documentos`, sobre PLT-025), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin dependencias nuevas; migración `0051`.
- Hecho: documentos PRD/SPEC/ROADMAP/ADR versionados; planes y evidencia leídos de sus tablas; comentarios atados a
  revisión, SHA-256 y fragmento; decisiones APPROVE/REQUEST_CHANGES/REJECT; impacto documental que bloquea aprobación
  y fusión solo si es crítico y está sin resolver (API y triggers); vista «Documentos» del proyecto. Contrato en
  [docs/CONTROL_PLANE.md](docs/CONTROL_PLANE.md#artifact-review-and-living-documentation-plt-043).
- Evidencia local (PostgreSQL 18 desechable, sin paralelismo de ficheros): api 203 (28 archivos), control 190 y 25 de
  node, db 46, work-orders 157 (1 omitida), navegador 20, build, typecheck, `verify-db-topology`, `check-secrets`,
  `check-security-findings` (9, ninguno bloquea) y `git diff --check`.
- No comprobado: PostgreSQL 16, GitHub y modelo reales, datos reales, despliegue, lector de pantalla. Sin CI, Greptile
  ni revisión independiente.
- Reanudación: PR con CI y revisión sobre su SHA; aplicar 0051 y ambos guiones de permisos antes que el código.

### Sesión anterior

PLT-025, Multimodal Intake (rama `feat/plt-025-entrada`, sobre PLT-048), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin dependencias nuevas; migración `0050`.
- Hecho: `POST /projects/:projectId/intake`, adjuntos inmutables con rol en PostgreSQL, lectura y descarga, y en el
  panel el formulario de orden con archivos y enlaces. Contrato en
  [docs/CONTROL_PLANE.md](docs/CONTROL_PLANE.md#multimodal-intake-plt-025).
- Límites: el pedido exige texto; los enlaces no se descargan ni resuelven; sin antivirus ni filtro de credenciales en
  imágenes y PDF; límite de peticiones por proceso; sin modelo configurado no se crea el pedido.
- Evidencia local (PostgreSQL 18 desechable, sin paralelismo de ficheros): api 206 (28 archivos), work-orders 157
  (1 omitida), db 46 más `backup-restore` repetida con `--hookTimeout=60000` (con 10 s su preparación caducó),
  navegador 20, build, typecheck, `check-secrets`, `check-security-findings`, `verify-db-topology` PASS y
  `git diff --check`.
- No comprobado: nginx real (la ubicación nueva no se ha cargado), modelo real, PostgreSQL 16, Docker, despliegue,
  lector de pantalla, CI, Greptile ni revisión independiente.
- Reanudación: revisión independiente y PR con CI sobre su SHA; aplicar 0050 y repetir el provisionado antes que el
  código.

### Sesión anterior

PLT-048, higiene del repositorio y reutilización (rama `feat/plt-048-higiene`, sobre PLT-024), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin permisos ni dependencias nuevas; migración `0048`.
- Hecho: análisis determinista base/head en la verificación, decisión de reutilización declarada por el desarrollador,
  línea base y variación de deuda en la ejecución inmutable, justificación auditada (`project:admin`) y panel en la
  revisión. Contrato en [docs/VERIFIER_RUNNER.md](docs/VERIFIER_RUNNER.md#repository-hygiene-plt-048).
- Límites: sin probar con Docker real (`TREE_SCRIPT` probado con git y sh locales) ni con proveedor real; el panel web
  tiene build, typecheck y la prueba de navegador general. Referencias textuales. El worker y
  la API deben desplegarse juntos, con el desarrollador (el formato del plan de edición admite dos claves nuevas).
- Ajuste posterior: una cabeza rechazada solo por higiene se puede volver a verificar cuando todos sus bloqueos están
  justificados y vigentes (`task_runs.retry_of`, índice y disparador de la migración `0048`). Clasificada además la ruta
  `GET /projects/:projectId/overview`. Aplicar la `0048` antes que el código.
- Evidencia local (PostgreSQL 18 desechable): db 46, execution-plan 320 (8 omitidas), worker 416 (4), api 185, build,
  typecheck, `check-secrets`, `check-security-findings`, `check-progress` y `git diff --check`; `verify-db-topology` PASS con 49
  migraciones, unida a PLT-016 y PLT-024.
- Reanudación: PR con CI y revisión sobre su SHA; prueba con Docker.

### Sesión anterior

PLT-024, Command Center (rama `feat/plt-024-ordenes`, sobre PLT-016), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin dependencias nuevas; migración `0049`
  (`0048` queda reservada a PLT-048).
- Hecho: `POST /commands/interpret` y `/commands/execute`, propuesta de un solo uso en `command_proposals` y cuadro
  «Órdenes» en el panel. Contrato en [docs/CONTROL_PLANE.md](docs/CONTROL_PLANE.md#command-center-plt-024).
- Corregido de paso: `GET /projects/:projectId/overview` faltaba en `security.test.ts` y la suite de API fallaba en la base.
- Límites: reglas solo en español; aprobar, fusionar, desplegar, volver atrás y verificar solo enlazan a su pantalla;
  el estado se compara justo antes de escribir, no en la misma transacción; el límite de peticiones es por proceso.
- Evidencia local (PostgreSQL 18 desechable): api 198 (27 archivos) y db 46, sin paralelismo de ficheros; navegador 18,
  build, typecheck, `check-secrets`, `check-security-findings` y `git diff --check`.
- No comprobado: modelo real, PostgreSQL 16, `verify-db-topology` completo, despliegue y lector de pantalla. Sin CI,
  Greptile ni revisión independiente.
- Reanudación: PR con CI y revisión sobre su SHA; aplicar 0049 y repetir el provisionado antes que el código.

### Sesión anterior

PLT-016, ejecución multiagente (rama `feat/plt-016-multiagente`, sobre PLT-033 `3d3c5c3`), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Migración 0047; sin dependencias ni permisos nuevos.
- Hecho: dependencias comprobadas al encolar y en el worker, bloqueo de recursos en la base, turno y relevos en la
  revisión, «Ejecutar siguiente paso», `DISCARD_TASK` y encadenado opcional en la API (`JEV_AGENT_CHAINING`, apagado; el runner solo lo pide).
  Contrato, punto de liberación y límites en [docs/AGENT_COORDINATION.md](docs/AGENT_COORDINATION.md).
- Cambia: la tarea no pasa a `VERIFYING` hasta completar todos los pasos; dos tareas ya no pueden editar a la vez
  archivos solapados de un repositorio.
- Evidencia local (PostgreSQL 18 desechable, sin paralelismo de ficheros): worker 209 (2 omitidas), api 185,
  control 188 y 25 de node, execution-plan 160 (4 omitidas), db 46, navegador 18, build, typecheck,
  `check-secrets`, `check-security-findings`, `check-progress` y `git diff --check`.
- Una prueba de copias falla si dos caen en el mismo segundo.
- No comprobado: PostgreSQL 16, Docker, modelo, GitHub y Dokploy reales, datos reales, despliegue. Sin CI, Greptile
  ni revisión independiente.
- Reanudación: revisión independiente, PR con CI y Greptile sobre su SHA; aplicar 0046 y 0047 antes que el código.

### Sesión anterior

PLT-033, endurecimiento y revisión de amenazas (rama `feat/plt-033-seguridad`, sobre PLT-020), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin dependencias nuevas; migración `0046`.
- Hecho: `apps/api/src/security.test.ts`, registro [docs/security/findings.json](docs/security/findings.json), modelo de
  amenazas en [docs/SECURITY.md](docs/SECURITY.md), control de hallazgos y `npm audit` en `validate`. Corregidos SEC-001
  (errores 5xx), SEC-002 (rol `jev_runner`) y SEC-003 (la clave de la GitHub App se queda en la API).
- Abiertos con severidad `medium`: SEC-008 (un runner comprometido alcanza cualquier job de runner) y SEC-009 (un
  verificador comprometido puede obtener la firma de su tarea). No se ha aceptado ningún riesgo en nombre del operador.
- Antes de activar agentes: aplicar `0046`, crear `jev_runner` y su contraseña, repetir ambos provisionados y quitar la
  clave de la App de los runners.
- Evidencia local (PostgreSQL 18 desechable, sin paralelismo de ficheros): api 178, worker 186 (2 omitidas), db 46,
  execution-plan 160 (4 omitidas), control 188, queue 6, build, typecheck, `check-secrets` y `git diff --check`.
- No comprobado: CI, PostgreSQL 16, Docker real, despliegue, `init-db.sh` en contenedor, Greptile, revisión
  independiente ni RSC Brain.
- Reanudación: revisión independiente y PR con CI.

### Sesión anterior

PLT-020, Project Control Center (rama `feat/plt-020-proyecto`, sobre PLT-022 `21c95fe`), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin migraciones, dependencias ni permisos nuevos.
  Sin commit, push ni PR.
- Hecho: pantalla `#proyecto/<id>`, lectura agregada `GET /projects/:projectId/overview` y enlaces a Calidad, Costes y
  revisión con el proyecto elegido. Contrato en
  [docs/PROJECT_REGISTRY.md](docs/PROJECT_REGISTRY.md#project-control-center-plt-020).
- Límites: independencia probada con dos proyectos sintéticos llamados Espacore y Nuvurent; los reales no se han
  registrado ni conectado. La creación de órdenes desde la pantalla no se ha probado con un proveedor real. Los recuentos
  y la página de cada lista son consultas distintas y pueden diferir si hay cambios simultáneos.
- Evidencia local (PostgreSQL 18 desechable): api 172 (25 archivos, sin paralelismo de ficheros), navegador 17, build, typecheck,
  `check-secrets`, `check-progress` y `git diff --check`.
- Reanudación: PR con CI y revisión sobre su SHA; aplicar 0049 y repetir el provisionado antes que el código.

### Sesión anterior

PLT-022, Quality Center (rama `feat/plt-022-calidad`, sobre PLT-044 `4e543ba`), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin migraciones, dependencias ni permisos nuevos.
- Hecho: pantalla «Calidad» (matriz, filtros con recuento, detalle por tarea, paginación) y parámetro `state` en
  `requirement-trace`. Sin tabla ni escritura nueva. Contrato en
  [docs/REQUIREMENT_GRAPH.md](docs/REQUIREMENT_GRAPH.md#quality-center-plt-022).
- Límites: cobertura por criterio siempre sin demostrar; sin ficheros, defectos ni tipo de prueba unitaria o de
  integración; filtrar evalúa todo el proyecto en cada petición (máximo 5000 filas por consulta).
- Evidencia local (PostgreSQL 18 desechable): api 167 (sin paralelismo de ficheros), navegador 15, build,
  typecheck, `check-secrets`, `check-progress` y `git diff --check`.
- No comprobado: PostgreSQL 16, datos reales, despliegue, lector de pantalla, rendimiento cerca del límite.
  Sin CI, Greptile ni revisión independiente.
- Reanudación: integrar PLT-044, revisión independiente y PR con CI y Greptile sobre su SHA.

### Sesión anterior

PLT-034, copia, recuperación y rollback (rama `feat/plt-034-recuperacion`, sobre
`main`), 2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin migración, permisos ni dependencias
  nuevas.
- Hecho: `deploy/staging/db-backup.sh` (copia verificada con SHA-256 y restauración solo sobre base vacía, con
  comprobación de migraciones, disparadores y permisos); comando `ROLLBACK_STAGING` y job `STAGING_ROLLBACK`, que
  redespliega la última revisión `READY` sin tarea asociada y audita solicitud y resultado; botón en la revisión.
  Contrato y límites en [docs/BACKUP_RECOVERY.md](docs/BACKUP_RECOVERY.md).
- Límites: las migraciones de base no se revierten; la rama de staging conserva el commit fallido; la programación
  de copias no está automatizada.
- Evidencia local (PostgreSQL 18 desechable, sin paralelismo de ficheros): db 46, api 165, control 188,
  staging 121 (1 omitida), worker 183 (2 de Docker omitidas), navegador 15 (Chrome, API simulada), build, typecheck,
  `check-secrets` y `git diff --check`.
- No comprobado: PostgreSQL 16, el guion dentro del contenedor de staging, Dokploy real, despliegue, CI, Greptile ni
  revisión independiente.
- Reanudación: revisión independiente, PR con CI sobre su SHA y ensayo de copia y restauración en staging.

### Sesión anterior

PLT-044, grafo de requisitos y registro de decisiones (rama `feat/plt-044-requisitos`, sobre la
PR #85), 2026-12-26.

### Sesión anterior

PLT-044, grafo de requisitos y registro de decisiones (rama `feat/plt-044-requisitos`, sobre `5e78216`),
2026-12-26.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin dependencias ni permisos nuevos.
- Hecho: migración 0045 (nodos de documentos, aristas y decisiones append-only), permisos de `jev_runtime`
  (solo INSERT), verificador de topología actualizado y API de grafo, impacto, trazas ausentes y decisiones.
  Requisitos, tareas, commits, verificaciones y despliegues se derivan al leer. Contrato en
  [docs/REQUIREMENT_GRAPH.md](docs/REQUIREMENT_GRAPH.md).
- Límites: sin borrado de nodos ni aristas; sustitución de una decisión por registro; sin relación prueba-criterio.
  Al desplegar, migración y permisos antes que el código.
- Evidencia local (PostgreSQL 18 desechable, sin paralelismo de ficheros): db 42, api 165, `work-orders`
  157 (1 omitida), smoke restringido PASS (44 migraciones), build, typecheck, `check-secrets` y `git diff --check`.
- No comprobado: PostgreSQL 16, datos reales, despliegue, volumen grande, resto de suites. Sin CI, Greptile ni
  revisión independiente.
- Reanudación: revisión independiente y PR con CI y Greptile sobre su SHA.

### Sesión anterior

PLT-013, promoción a main y migraciones explícitas (rama `feat/plt-013-promocion`, sobre `c4bc3a0`),
2026-12-26.

- Alcance: por encargo de la sesión coordinadora. Una tarea fusionada se quedaba en `APPROVED` sin registro de la
  promoción. No cambia `next_task`. Sin permisos ni dependencias nuevas; no se añade despliegue de producción.
- Hecho: el merge confirmado registra la promoción en `github_operations` y pasa a `DONE` en la misma transacción;
  migración `0044` (la base rechaza `DONE` sin promoción del SHA aprobado); confirmación de migraciones al aprobar y
  al fusionar; un merge de resultado desconocido se reconcilia repitiendo el mismo comando; pantalla de revisión.
  Reglas y reversión en [docs/GITHUB_APP.md](docs/GITHUB_APP.md#promotion-to-main-plt-013).
- Cambios de comportamiento: solo se fusiona si la rama principal es `main`; las aprobaciones anteriores sin lista de
  migraciones no se pueden fusionar (pedir cambios y aprobar de nuevo); no se admite rehacer con un merge sin resolver.
- Evidencia local (PostgreSQL 18, una suite cada vez): db 42, control 188 y 25, api 159, worker 180 (2 omitidas),
  execution-plan 160 (4 omitidas), work-orders 157 (1 omitida), navegador 13; build y typecheck.
- No comprobado: GitHub real, staging, roles con los guiones de `deploy/staging` ni CI.
- Reanudación: revisión independiente, PR con CI y Greptile sobre su SHA; aplicar `0044` antes que el código.

### Sesión anterior

PLT-023, Cost Center e informes (rama `feat/plt-023-costes`, sobre `0391c90`), 2026-12-25.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin migración, tablas, permisos ni
  dependencias nuevas.
- Hecho: `GET /costs` (por proyecto, orden, tarea, proveedor, modelo, día o mes), `GET /costs.csv` y
  `GET /projects/:projectId/report`, sobre `cost_events` y datos canónicos, con la visibilidad del panel y fechas
  UTC; pantalla «Costes». Contrato en [docs/COSTS.md](docs/COSTS.md).
- Límites: reservas abiertas y llamadas sin precio no son costes; el presupuesto sigue en hora de Zúrich; el CSV se
  rechaza por encima de 20000 filas.
- Evidencia local (PostgreSQL desechable, sin paralelismo de ficheros): api 152, navegador 12 (Chrome, API
  simulada), build, typecheck, `check-secrets` y `git diff --check`.
- No comprobado: datos reales, despliegue, rendimiento con volumen grande, apertura del CSV en una hoja de cálculo,
  revisión visual manual ni las suites de paquetes no tocados. Sin CI, Greptile ni revisión independiente.
- Reanudación: revisión independiente y PR con CI y Greptile sobre su SHA.

### Sesión anterior

PLT-014, el agente retoma una tarea devuelta (rama `feat/plt-014-rehacer`, sobre `0391c90`),
2026-12-25.

- Alcance: por encargo de la sesión coordinadora. Tras cambios solicitados, un rechazo del verificador o un fallo,
  ningún camino del producto dejaba corregir la pull request. No cambia `next_task`. Sin permisos ni dependencias
  nuevas. Migración `0043`: una verificación que falló sin veredicto tras pagar se puede repetir sobre el mismo commit.
- Hecho: `POST /projects/:projectId/tasks/:taskId/rework` y botones «Volver a trabajar» y «Verificar» en la revisión,
  con motivo, progreso y explicación; enlace «Revisar» también en tareas en marcha, en verificación o con cambios.
  El runner corrige sobre la misma rama y PR, con el motivo como datos delimitados, y no paga ni escribe si la rama
  se movió. Contrato y límites en [docs/DEVELOPER_RUNNER.md](docs/DEVELOPER_RUNNER.md#rework-same-branch-same-pull-request).
- Límites: pedir la corrección de un fallo de staging pierde el reintento del mismo envío; un commit sin publicación confirmada se lee como rama movida.
- Evidencia local (PostgreSQL en 55432, sin paralelismo de ficheros): worker 180 (2 de Docker omitidas), api 146,
  execution-plan 160 (4 omitidas), db 42, navegador 12, build, typecheck, `check-secrets`, `git diff --check` y
  `check-progress`. GitHub, proveedor y Docker simulados; rol restringido real.
- No comprobado: proveedor, GitHub y Docker reales, despliegue ni las suites de los paquetes sin cambios. Sin CI,
  Greptile ni revisión independiente.
- Reanudación: PR con CI y revisión independiente sobre su SHA.

### Sesión anterior

PLT-013, configuración para encender el circuito en staging (rama `feat/plt-013-activacion`, sobre `0391c90`), 2026-12-25.

- Alcance: por encargo de la sesión coordinadora. No cambia `next_task`. Sin migración, permisos ni dependencias nuevas.
- Hecho: `deploy/staging/circuit.compose.yml`, opcional: firmante aislado, worker con envío a staging y puertos solo en
  la dirección privada para runners en otra máquina. Guía en [deploy/staging/README.md](deploy/staging/README.md#verified-circuit-optional).
  El cliente de Dokploy admite `http` solo con el contenedor que el operador nombre (`JEV_STAGING_DOKPLOY_CONTAINER_HOST`). CI valida que los tres puertos queden en esa dirección.
- Límites: los runners no caben en el servidor de staging (controlan Docker y piden unos 4 GB libres); un Docker-in-Docker
  rootless no aplica límites de memoria, CPU ni procesos.
- Evidencia local: `docker compose config` de los tres ficheros, pruebas del paquete `staging`, typecheck,
  `check-secrets` y `check-progress`.
- No comprobado: arrancar el circuito en el servidor, Dokploy por su nombre de servicio ni un runner por Tailscale.
- Reanudación: PR con CI y revisión independiente. Encenderlo necesita al operador: clave del firmante, clave de API de
  Dokploy y máquina para los runners.

### Sesión anterior

PLT-032, credenciales acotadas para los runners (rama `feat/plt-032-secretos-acotados`, sobre `47f9b12`), 2026-12-25.

- Alcance: por encargo de la sesión coordinadora; cierra el criterio pendiente «workers receive only scoped secrets».
  No cambia `next_task`. Sin migración, roles, permisos ni dependencias nuevas; `docker-compose.staging.yml` intacto.
- Hecho: `POST /internal/runs/:jobId/credential` en la API (solo con `JEV_RUNNER_SECRET`, 404 sin él) entrega la clave
  de un proveedor para un job en ejecución y audita cada entrega. Los runners la piden en cada llamada al modelo y se
  niegan a arrancar con `JEV_SECRET_ENCRYPTION_KEY` o `_PREVIOUS`; nginx de staging responde 404 a `/api/internal`.
  Contrato y activación en [docs/MODEL_GATEWAY.md](docs/MODEL_GATEWAY.md#runner-credentials-plt-032).
- Límites: con el rol `jev_runtime` compartido, un runner comprometido con el secreto puede falsificar un job y pedir
  la clave de cualquier organización, una a una y con auditoría; sigue leyendo el material cifrado, inútil sin la clave
  maestra. La clave privada de la GitHub App sigue en el runner y alcanza todas las instalaciones de la App.
- Evidencia local (PostgreSQL, sin paralelismo de ficheros): worker 174 (2 de Docker omitidas), api 146,
  model-gateway 239, build, typecheck, `check-secrets`, `git diff --check` y `check-progress`; `nginx -t` y 404 de
  `/api/internal` comprobados con la imagen `nginx-unprivileged:1.27-alpine`. Proveedor, GitHub y Docker del runner
  simulados; API real por HTTP en local.
- No comprobado: proveedor, GitHub ni Docker reales, despliegue, red entre hosts ni las suites no afectadas. Sin CI,
  Greptile ni revisión independiente.
- Reanudación: revisión independiente, fusionar antes la pila previa, PR con CI y Greptile sobre su SHA. Activar un
  runner requiere autorización del operador; decidir antes si necesita un rol de base de datos propio.

### Sesión anterior

PLT-013, envío a staging de una tarea verificada (rama `feat/plt-013-staging`, sobre `cf6f101`, pila de PR aún sin
fusionar), 2026-12-25.

- Alcance: por encargo de la sesión coordinadora. Una tarea `VERIFIED` firmada no avanzaba: `STAGING_DEPLOY` no estaba
  registrado ni se encolaba. No cambia `next_task`. Sin permisos ni dependencias nuevas; producción intacta.
- Migración `0042` (aditiva, sin datos): `FAILED`/`BLOCKED` vuelven a `STAGING` solo si la tarea se detuvo en `STAGING`.
  La pantalla permite reintentar el mismo SHA integrado.
- Hecho: comando `SEND_TO_STAGING` (integra por `GITHUB_INTEGRATE_STAGING`, pasa a `STAGING` y encola de forma
  idempotente), worker de staging apagado por defecto (`JEV_STAGING_DEPLOYER=1`, cola `staging`), transiciones a
  `AWAITING_HUMAN`/`FAILED`/`BLOCKED` con recuperación, botón y estado en la revisión y lista «Listas para staging» en
  el panel. Corregido: un ajuste de staging ausente anulaba el valor por defecto del adaptador (puerto del dominio).
  Flujo, activación y límites en [docs/STAGING_SEND.md](docs/STAGING_SEND.md).
- Límites: integrar sigue exigiendo ADMIN aunque el comando pida `project:write`; una tarea que falla fuera de staging
  no se puede relanzar desde el producto; `docker-compose.staging.yml` no da al worker salida de red.
- Evidencia local (PostgreSQL 18, sin paralelismo de ficheros): worker 165 (2 de Docker omitidas), api 146,
  control 181, staging 121 (1 omitida), execution-plan 160 (4 omitidas), db 42, queue 6, navegador 11, build,
  typecheck, `check-secrets`, `git diff --check` y `check-progress`. GitHub y Dokploy simulados, firmante real con clave desechable.
- No comprobado: GitHub y Dokploy reales, proveedor, Docker, despliegue ni las suites no afectadas. Sin CI, Greptile ni
  revisión independiente.
- Reanudación: revisión independiente, fusionar antes la pila previa, PR con CI y Greptile sobre su SHA y, con
  autorización del operador, dar red al worker y configurar las variables según `docs/STAGING_SEND.md`.

### Sesión anterior

PLT-013, productor de la firma de verificación técnica (rama `feat/plt-013-circuito`, sobre `409779b` de la PR #78,
aún sin fusionar), 2026-12-25.

- Alcance: por encargo de la sesión coordinadora. `GITHUB_INTEGRATE_STAGING` y `GITHUB_MERGE_PR` exigían una firma
  que nada producía. No cambia `next_task`. Sin migración, permisos ni dependencias nuevas; la validación existente
  no se modifica (solo se exporta desde `@jev/control`).
- Hecho: proceso firmante aparte (`apps/worker/src/signer-server.ts`, `JEV_ENTRYPOINT=signer`), apagado por
  defecto; el verificador guarda el resultado propuesto, pide la firma y cierra run y transición con
  `evidence.technicalVerification`; API y workers se niegan a arrancar con la clave privada;
  `scripts/generate-verification-keys.mjs`. Orden, controles y límites en [docs/GITHUB_APP.md](docs/GITHUB_APP.md).
- Límite de confianza: el firmante no ve GitHub ni el workspace; un worker verificador comprometido puede escribir
  metadata y filas falsas y obtener una firma. Usa el rol `jev_runtime` en sesión de solo lectura, sin rol propio.
  Un fallo de firma tras pagar el modelo consume ese SHA.
- Evidencia local (PostgreSQL 16, sin paralelismo de ficheros): worker 156 (2 de Docker omitidas), control 181, api 146,
  build, typecheck, `check-secrets`, `git diff --check` y `check-progress`. Con el validador real y GitHub simulado:
  integración a staging aceptada, y denegada con otra raíz de confianza, otro SHA o firma caducada; el validador rechaza
  además carga falsificada, otro ciclo y otro repositorio. El firmante compilado arrancó con una clave desechable.
- No comprobado: proveedor y GitHub reales, Docker, despliegue, la utilidad de claves en Linux ni el circuito con la
  red privada real. Sin CI, Greptile ni revisión independiente.
- Reanudación: revisión independiente, fusionar primero la PR #78, PR con CI y Greptile sobre su SHA y, con
  autorización del operador, generar las claves y activar el firmante según `docs/GITHUB_APP.md`.

### Sesión anterior

PLT-015, evidencia de base de datos, API, E2E y navegador (rama `feat/plt-015-evidencias`, sobre `45fe847` de la PR #77,
aún sin fusionar), 2026-12-25.

- Alcance: por encargo de la sesión coordinadora; criterio 2 de PLT-015 en Foundation. No cambia `next_task`. Sin
  migración, permisos ni dependencias npm nuevas.
- Corregido: el encolado gastaba la única verificación del SHA con el CI sin crear; ahora responde `CI_ABSENT` sin fila
  ni job, igual que con solo checks saltados o un listado incompleto. El worker sigue rechazándolo.
- Productor: vista previa del head en el host del runner, configurada solo por el operador
  (`JEV_VERIFIER_PREVIEW_JSON`, `JEV_VERIFIER_BROWSER_IMAGE`), con red interna aislada del host, PostgreSQL desechable y
  sondas propias. Exige Docker 28. Diseño y límites en [docs/VERIFIER_RUNNER.md](docs/VERIFIER_RUNNER.md).
- Pruebas locales: workspace 109 (16 de Docker aparte; con Docker real 29.1.2 `docker.integration` 10/10 y
  `preview.integration` 6/6 con Chromium, 5 y 1 omitida sin él), worker 138/138 (con la prueba de Docker real), api 146/146,
  execution-plan 160 (4 omitidas), build, typecheck, `check-secrets`, `git diff --check` y `check-progress`. La integración
  comprobó sin salida a Internet ni al host, portada rota = FAIL con pruebas en verde, y sin restos al terminar.
- No comprobado: CI (incluido el job `workspace-docker`, que ahora también ejecuta la vista previa sin navegador),
  Greptile, revisión independiente, Docker en Linux (probado en Docker Desktop), proveedores y GitHub reales, la vista
  previa dentro de una verificación completa con Docker real (el job está probado con daemon simulado) y repositorios
  reales distintos de la app de ejemplo.
- Riesgos: la aplicación de la PR puede devolver justo los textos esperados; las imágenes de la vista previa fijan el
  digest, pero hay que renovarlo a mano.
- Higiene: sin contenedores, redes ni volúmenes `jev.workspace` al terminar; la imagen de Playwright queda descargada.
- Reanudación: revisión independiente, PR con CI y Greptile sobre su SHA (tras fusionar o junto con la PR #77).

PLT-014 y PLT-015, prueba real con proveedor y GitHub (código de `8d01e92`, sin cambios), 2026-12-25.

- Autorizada por el operador en el chat: `novo34/jev-staging-demo`, tope de 5 CHF, sin fusionar nada. Ejecución local con
  PostgreSQL temporal, workspace en Docker real, rol `jev_runtime`, `anthropic/claude-sonnet-5-6` y `max_retries=0`.
- Desarrollador: de un handoff R1 a la [PR 1](https://github.com/novo34/jev-staging-demo/pull/1) al primer intento, con
  `npm test` en verde en el workspace; 1 llamada, 0,028316 CHF.
- Verificador sobre la PR 1: `PASSED`, 4 de 4 criterios; 0,011946 CHF.
- Verificador sobre la [PR 2](https://github.com/novo34/jev-staging-demo/pull/2), incompleta a propósito (total fijo, con CI y
  pruebas en verde): `REJECTED` por AC1, AC2 y CC1; 0,010364 CHF. Total: 0,050626 CHF, sin reservas pendientes.
- Sembrado por SQL: organización, usuario, identidad e instalación de GitHub, tareas y sus transiciones. En la PR 2 también
  el `task_runs` del handoff, porque la preparó una persona; su rama, commit y PR salen de la operación controlada.
- Validaciones: ensayo previo completo con proveedor y GitHub simulados; CI de ambas PR en verde.
- No comprobado: reintentos con el modelo real, tareas mayores, otros proveedores, caché de prompts (apagada), los runners
  en un servidor y la evidencia de API, base de datos, navegador y E2E, que sigue sin productor (criterio 2 de PLT-015).
- Hallazgo: `packages/execution-plan/src/verification-runs.ts` encola con el CI aún sin crear (`ABSENT`) y gasta la única
  verificación de ese SHA; pendiente de corregir.
- Higiene: base, contenedores y claves temporales borrados. Las dos PR y sus ramas quedan abiertas como evidencia.
- Reanudación: cerrar PLT-014 en Foundation; PLT-015 sigue abierta por su criterio 2.

PLT-031, observabilidad y métricas operativas (rama `feat/plt-031-observabilidad`, sobre `8d01e92`), 2026-12-25.

- Alcance: por encargo de la sesión coordinadora; no cambia `next_task`. Se leyeron en Foundation (solo lectura, `548cd12`)
  la entrada de PLT-031 (tres criterios) y la skill `40-observability-logging`. Sin migración, permisos ni dependencias nuevas.
- Ya estaba: pino en API y salud del worker sin cabeceras sensibles ni query en la línea de petición, `correlation_id`
  en jobs y runs, auditoría de control con el id de petición y métricas de caché.
- Identificadores: `requestId` es un UUID (se acepta `X-Request-Id` solo si es un UUID; se devuelve en la respuesta) y es
  el `correlationId` de la petición, de su job y run de desarrollo o verificación, de las llamadas de control a GitHub y
  de su auditoría. Las claves de idempotencia no cambian.
- Logs: la API añade `projectId` y `taskId` válidos; el worker registra inicio, fin, fallo y recuperación de jobs y los
  agentes sus intentos y resultado, con `jobId`. Los errores salen sin texto libre (tipo, código y pila) y el 404 sin query.
  En estos registros `requestId` es el de la petición HTTP; en las alertas del Model Gateway sigue siendo el de la llamada
  al modelo (handoff o run).
- Métricas: `GET /metrics?windowHours=1..720` (24 por defecto), solo ADMIN y por organización. Latencia (p50 y p95 de las
  últimas 500 peticiones; media y máximo por ruta plantilla) y errores en memoria del proceso desde su arranque; cola,
  jobs, runs, coste y llamadas a modelos calculados en SQL, hasta 100 filas por lista. JSON, sin formato Prometheus.
- Pruebas locales (PostgreSQL en 55432, un archivo cada vez): api 146/146, worker 130 (2 omitidas), execution-plan 160
  (4 omitidas), workspace 83 (10 de Docker omitidas), build, typecheck, `check-secrets` y `git diff --check`.
- No comprobado: CI, Greptile, revisión independiente, staging, el smoke del rol restringido, proveedores y GitHub reales,
  Docker real y las suites de los paquetes sin cambios.
- Limitaciones: las peticiones sin sesión válida (401, login, 404) solo están en los logs; las métricas de la API se
  pierden al reiniciar y son de una sola instancia; los jobs sin proyecto no se cuentan; `jobs` y `task_runs` no tienen
  índice para estas consultas; los fallos de arranque previos al servidor salen sin formato JSON; la creación de órdenes
  no guarda el id de petición en su auditoría.
- Higiene: sin archivos temporales en el repositorio.
- Reanudación: revisión independiente, PR con CI y Greptile sobre su SHA.

PLT-032, gestión de secretos (rama `feat/plt-032-secretos`, sobre `2862ed4`), 2026-12-25.

- Alcance: por encargo de la sesión coordinadora; no cambia `next_task`. Backlog PLT-032 leído en Foundation (solo lectura).
- Ya estaba: cifrado AES-256-GCM con clave externa, alta/baja/prueba solo para ADMIN desde Ajustes, respuesta con los
  cuatro últimos caracteres, auditoría en la misma transacción, `.env` ignorado y worker sin la clave maestra en staging.
- Migración `0041`: el material cifrado pasa a `provider_credential_secrets` (con `key_id`, huella de la clave) y
  `provider_credentials` queda solo con metadatos y un CHECK que impide volver a escribir material. Se mueve sin
  recifrar: no hay que volver a escribir credenciales. Permisos en los dos scripts y en `verify-db-topology.mjs`.
- Rotación: `rotated` en la auditoría y `reencrypt-credentials` para cambiar `JEV_SECRET_ENCRYPTION_KEY`
  ([procedimiento](docs/MODEL_GATEWAY.md)). Se rechazan claves con caracteres que no caben en una cabecera (el error
  del cliente HTTP las citaba), se tachan en los mensajes de error del proveedor, borrar lo inexistente no se audita
  y una clave de cifrado errónea responde `SECRET_STORE_UNAVAILABLE`.
- Repositorio y workspaces: `scripts/check-secrets.mjs` en el CI (no había comprobación), `*.pem` y `*.key` ignorados,
  y pruebas de que los contenedores no heredan el entorno del worker (simulada y con Docker real).
- Web: Ajustes en español, fecha del último cambio, mensajes anunciados y fallo de la prueba legible.
- Pruebas locales: db 42/42, model-gateway 239/239, work-orders 157 (1 omitida), workspace 83 (10 de Docker aparte,
  10/10), api 140/140, worker 127 (2 omitidas), navegador 10/10 (respuestas simuladas, incluye 375 px), smoke del rol
  restringido correcto en un PostgreSQL 16 desechable con 41 migraciones, `check-secrets`, typecheck y build.
- No comprobado: CI, Greptile, revisión independiente, staging, proveedores reales (incluido que Qwen y GLM respondan
  al listado de modelos), `reencrypt` dentro del contenedor, lector de pantalla; suites de auth, projects,
  execution-plan, control, queue y staging (sin cambios).
- Limitaciones: activar un runner exige dar al worker la clave maestra, que descifra todas las organizaciones (el
  criterio «solo secretos acotados» del backlog no queda cubierto ahí); la comprobación de secretos no revisa el
  historial de Git ni los `*.test.ts`.
- Higiene: sin dependencias nuevas; las columnas antiguas quedan vacías y pueden retirarse en una migración posterior.
- Reanudación: revisión independiente, PR con CI y Greptile sobre su SHA. Al desplegar, la migración deja inservible el
  código anterior para credenciales: aplicar y arrancar el nuevo seguidos; para volver atrás, el SQL del procedimiento.

PLT-021, revisión de staging y aprobación humana (rama `feat/plt-021-aprobaciones`, sobre `6a39be8`), 2026-12-25.

- Alcance: por encargo de la sesión coordinadora; no cambia `next_task`. Se leyeron en Foundation (solo lectura)
  PLT-021, FND-026 a FND-029, PLT-012, `approvals`, `staging` y `policies/risk-levels.yaml`.
- Lectura: `GET /tasks/:taskId/review` (`apps/api/src/review.ts`): criterios, URL y revisión desplegada, commit de
  la tarea, comprobaciones del despliegue e informe de verificación si existen, PR, archivos registrados por el
  escritor controlado, decisiones y acciones permitidas con su motivo. `CLIENT` 403; tarea ajena 404.
- Decisión: acción `REVIEW_TASK` en `POST /control/commands` (`packages/control/src/review.ts`), sobre
  `jev_create_approval` y `jev_transition_task`; no había antes ninguna ruta que decidiera. Exige el despliegue y
  el commit mostrados (`REVIEW_STALE` si cambiaron) y comentario al pedir cambios o rechazar (regla de esta
  tarea). Aprobar exige despliegue `READY` de la tarea con URL, integración registrada de esa revisión y PR.
  ADMIN o PROJECT_MANAGER del proyecto. Sin migración ni permisos nuevos.
- Fusión: el botón usa el `GITHUB_MERGE_PR` existente, sin cambiar sus comprobaciones; `mergeBlockers` anticipa
  las locales. Hoy queda desactivado porque ningún componente de JEV produce la evidencia firmada.
- Web: `#revision/<tarea>` (`Review.tsx`), enlazada desde aprobaciones y staging del panel; confirmación en
  `dialog`, estados de carga, error, conflicto y sesión caducada.
- Pruebas locales (PostgreSQL en 55432, un archivo cada vez): api 124/124 (`review.test.ts` 8/8 con el rol
  restringido), control 181/181 y 25 de node:test, db 41/41, worker 85 (1 omitida); navegador 8/8 (respuestas
  simuladas); build y typecheck correctos. Además, API real con datos ficticios y la CSP de staging en Chrome a
  1280 y 375 px: conflicto, diálogo y aprobación, sin desplazamiento horizontal; el único error de consola es el
  409 provocado.
- No comprobado: CI, Greptile, staging, fusión contra GitHub real, lector de pantalla y otros navegadores. No se
  ejecutaron las suites de los paquetes sin cambios.
- Limitaciones: ningún código lleva hoy una tarea a `AWAITING_HUMAN` (el job de staging no está registrado), así
  que el flujo solo se ha probado con datos preparados; el panel no lista las tareas ya aprobadas (se llega por la
  fila de staging o por la dirección de la revisión); un despliegue posterior en el mismo entorno se avisa, no
  bloquea. El informe del agente verificador (`task_runs`)
  se muestra si no hay uno firmado, y no permite fusionar.

PLT-030, persistencia e inmutabilidad de la auditoría (rama `feat/plt-030-auditoria`, sobre `6a39be8`), 2026-12-25.

- Alcance: por encargo de la sesión coordinadora; no cambia `next_task`. Se leyeron el backlog (PLT-030, FND-017),
  `audit/`, `audit-event.schema.json` y `authz/` en Foundation `0cca18a` (solo lectura). Fuera: interfaz web.
- Migración 0040 (la 0039 es de otra PR): triggers que rechazan `UPDATE`, `DELETE` y `TRUNCATE` de
  `audit_events` también al propietario, y tres índices. Las claves foráneas no tienen `ON DELETE`: borrar un
  proyecto o tarea auditados falla. Los dos scripts de provisión revocan todo y conceden solo `INSERT` (más el
  `SELECT` común); `verify-db-topology.mjs` comprueba triggers y privilegios, con caso negativo en el smoke.
- API `GET /audit`: filtros `projectId`, `taskId`, `action`, `actor`, `from`, `to`, cursor `before` y límite 100.
  ADMIN ve su organización; `PROJECT_MANAGER` y `AUDITOR` sus proyectos (permiso `audit:read` existente);
  `DEVELOPER` y `CLIENT` 403; filtro fuera del alcance 404. `evidence` sale filtrada por lista de claves.
- Eventos nuevos, en la transacción de la acción: `AUTH_LOGIN` (éxito y rechazo de cuenta existente),
  `AUTH_LOGOUT` y `AUTH_PASSWORD_RESET`.
- Límites: propietario o superusuario pueden desactivar los triggers y no hay cadena de hash (FND-017 no la
  pide). El runtime puede insertar eventos con actor o fecha arbitrarios. Sin evento: 403 fuera del plano de
  control (FND-017 pide auditar denegaciones; queda pendiente), intentos con cuenta desconocida, alta de tareas,
  solicitud de recuperación y despliegues del `STAGING_DEPLOY` aún sin registrar. La razón textual que ya
  escribe `ControlService` sigue en la base; la API solo devuelve códigos.
- Pruebas (PostgreSQL local 55432): db 41, auth 5, projects 9, model-gateway 236, work-orders 157 (1 omitida),
  execution-plan 160 (4 omitidas), control 181, queue 6, workspace 82 (9 omitidas), staging 121 (1 omitida),
  worker 85 (1 omitida) y api 122 de 123; la restante (`seed-dev.test.ts`) superó los 5 s de tiempo límite y sus
  3 pruebas pasan con 30 s. `typecheck` y `build` correctos. Smoke restringido correcto con una copia temporal
  que solo cambia el nombre de base exigido (`plt030_smoke` en vez de `jev_test`). Sin comprobar: CI, datos y
  volumen reales de staging.
- Higiene: copia temporal del smoke y base `plt030_smoke` eliminadas; quedan las bases `plt030_api`,
  `plt030_db` y `plt030_worker`. Las pruebas que limpian auditoría desactivan los triggers como propietario.
- Reanudación: abrir la PR y comprobar CI y revisión de su SHA. Despliegue: aplicar la 0040 (los índices
  bloquean escrituras de `audit_events` mientras se crean), reejecutar el script de permisos y desplegar código.

PLT-015, ejecución real del agente verificador (rama `feat/plt-015-verificador`, sobre `e4fd1cf`), 2026-12-25.
Inicio por encargo del coordinador de la sesión; Foundation consultada en solo lectura (`0cca18a`).

- Cambio: job `VERIFIER_RUN` (cola `verifier`, `apps/worker/src/verifier-job.ts`, `verification-checks.ts`,
  `verifier-runner.ts`), `POST`/`GET /projects/:projectId/tasks/:taskId/verification`,
  `VerificationRunService`, `ExecutionPlanService.loadVerifiableTask`, `Workspace.commitDiff` y
  `baseBranch`, y migración `0039_verification_runs.sql` (`task_runs.head_sha`, unicidad por tarea y SHA,
  verificación terminada inmutable) con el inventario de triggers de `verify-db-topology.mjs` (40).
  Sin permisos nuevos. `docker-compose.staging.yml` no cambia. Detalle en `docs/VERIFIER_RUNNER.md`.
- Decisiones: rechazo determinista sin llamar al modelo; el modelo solo endurece; una ejecución sin
  veredicto y sin llamada de modelo queda `CANCELLED` y permite reencolar el mismo SHA; una compilación
  nunca prueba un criterio; `VERIFIED` no lleva informe firmado, así que integración y merge siguen
  bloqueados.
- Validaciones (local, Windows, proveedor y GitHub simulados, `JEV_DOCKER_TESTS=1`): worker 128/128
  (incluye verificación con Docker real y repositorio local), db 41/41, execution-plan 160 y 4 omitidas,
  control 181/181 y 25/25, queue 6/6, workspace 91/91, api 104/104, typecheck, build,
  `smoke:restricted-runtime` en PostgreSQL 16 desechable (38 migraciones), `git diff --check` y
  `check-progress.py --base`. El smoke detectó dos veces el inventario de la compuerta de base de datos
  (trigger nuevo y CHECK nuevo) y quedó corregido. CI y Greptile: NOT_RUN.
- Limitaciones: API, navegador, E2E y base de datos no tienen productor de evidencia y bloquean si se
  exigen; solo R0/R1; sin prueba con proveedor ni GitHub real; criterio de Foundation PLT-015 sin marcar.
- Higiene: sin dependencias nuevas; arranque de los dos runners compartido en `loadModelRunner`; bases
  `plt015_*` y contenedor de PostgreSQL del smoke son desechables.

PLT-019, Dashboard MVP (rama `feat/plt-019-dashboard`, sobre `b7a5d81`), 2026-12-25.

- Alcance: por encargo de la sesión coordinadora; no cambia `next_task`. Se leyeron el backlog, `management`,
  `notifications`, `reports` y el esquema del resumen en Foundation `0cca18a` (solo lectura). Fuera: PLT-020,
  aprobar desde la interfaz (PLT-021) y Cost Center (PLT-023).
- API: `GET /dashboard` (`apps/api/src/dashboard.ts`) cuenta, agrupa y decide estados en el servidor, con la
  visibilidad de las notificaciones (ADMIN la organización, el resto sus proyectos, `CLIENT` 403), número fijo
  de consultas, listas de 20 (100 proyectos) y totales en SQL. El estado de presupuesto por proyecto sale de
  `BudgetStore.overview` y `monthTotals` (mismas reglas de día y mes que la guarda). `GET /notifications`
  admite `sort=severity` (críticos primero, una sola página). Sin migración ni permisos nuevos; `/api/` de
  nginx ya cubre la ruta.
- Web: el panel es la pantalla tras iniciar sesión (`Dashboard.tsx`, `api.ts`); Ajustes queda en `#ajustes`.
  Muestra resumen, centro de atención (marcar leído y enlace a la fila), aprobaciones, tareas bloqueadas y en
  marcha, pedidos, staging y proyectos con costes. Un ADMIN puede definir o cambiar el límite con el `PUT`
  existente. `lang="es"`.
- Pruebas locales (PostgreSQL en 55432): `dashboard.test.ts` 4/4 con el rol restringido (totales, límites,
  aislamiento, coincidencia con la ruta de presupuesto, orden por severidad); api 116/116 y model-gateway
  236/236; navegador 7/7 (respuestas simuladas); build, typecheck y `git diff --check` correctos. Además, API
  real con datos ficticios y la CSP de staging en Chrome a 1280 y 375 px: sin desplazamiento horizontal ni
  errores de consola, y el límite se guardó con el `PUT` real.
- No comprobado: CI, Greptile, staging, lector de pantalla y otros navegadores. No se ejecutaron las suites de
  los paquetes sin cambios ni la del worker.
- Limitaciones: el texto de cada aviso llega en inglés desde la base (la interfaz traduce el tipo); el límite
  por tarea se muestra pero no cuenta para el estado del proyecto; el enlace de un aviso cuyo elemento no está
  en las listas lleva a la fila del proyecto.
- Higiene: sin dependencias nuevas; `api` y `ApiError` pasan de `main.tsx` a `api.ts` sin duplicado.

PLT-018, bus de notificaciones (rama `feat/plt-018-notificaciones`, sobre `8308023`), 2026-12-25.

- Alcance: por encargo de la sesión coordinadora, en paralelo a PLT-014, que sigue siendo `next_task`. Se
  leyeron FND-016, `foundation/notifications`, su esquema y el router de eventos en `0cca18a` (solo lectura).
- Cambio: migración `0038_notification_events.sql` (la 0037 queda para otra PR): un trigger `AFTER`, sin
  `SECURITY DEFINER` y con `search_path` fijo, crea el aviso en la misma transacción que el registro que lo
  origina; columna `notifications.deployment_id` sin clave foránea y tabla `notification_reads` (lectura por
  usuario). Si el aviso no puede escribirse, la operación falla entera en lugar de confirmarse sin él.
  Deduplicación por `dedup_key`; títulos y cuerpos constantes, sin títulos de tarea, causas, errores ni texto
  de proveedor. Sin relleno de eventos anteriores.
- Eventos cubiertos: tarea `BLOCKED` (`TASK_BLOCKED`), salida fallida de `VERIFYING` hacia `RUNNING` o `FAILED`
  (`VERIFICATION_FAILED`), `AWAITING_HUMAN` (`APPROVAL_REQUIRED`), despliegue de staging `READY`
  (`STAGING_READY`) o `FAILED`, tarea `FAILED`, operación de GitHub `FAILED` o `UNKNOWN` y job con fallo final
  (`CRITICAL_FAILURE`), y handoff rechazado por composición (`TASK_BLOCKED`). Los de presupuesto no cambian.
- API (`apps/api/src/notifications.ts`): `GET /notifications` (`projectId`, `unread`, `limit`, `before`) y
  `POST /notifications/:id/read`; las rutas por proyecto se conservan con la misma lógica. Cada aviso lleva
  `severity` y `target` (`TASK`, `PROJECT` o `STAGING_REVIEW`, este con el id del despliegue). La lectura pasa
  a ser por usuario y solo exige `project:read`; lo que no se puede ver responde 404 (antes 403 en las rutas
  por proyecto); `CLIENT` sigue excluido con 403.
- Al combinar la PR #70: un run del agente que termina `FAILED` crea `CRITICAL_FAILURE`; su job no genera un
  segundo aviso.
- Sin productor hoy: fallo de publicación de un handoff o de un harness (no se ejecutan), y avisos de PLT-040,
  PLT-014 o del interruptor de proveedor que no dejen un registro propio. Con registro pero sin aviso: pedidos
  `BLOCKED` (lo cubren sus tareas), context packs `BLOCKED`, composiciones sin contrato de harness (solo
  auditoría) y jobs sin proyecto, pedido ni tarea.
- Permisos en los dos scripts de provisión (INSERT en `notification_reads`; hay que reprovisionar tras migrar),
  inventario de triggers de `verify-db-topology.mjs` de 39 a 45 y teardown de `work-orders.test.ts`, que ahora
  borra los avisos antes de las tareas.
- Validaciones (local, Windows, PostgreSQL desechable): `vitest run src` en db 41/41, auth 5/5, projects 9/9,
  model-gateway 236/236, work-orders 157 y 1 omitida, execution-plan 160 y 4 omitidas, control 181/181 (y
  `node --test` 25/25), queue 6/6, workspace 78 y 9 omitidas, staging 121 y 1 omitida, api 110/110 y worker
  55/55; `npm run typecheck`, `npm run build`, `smoke:restricted-runtime` (PostgreSQL 16 en contenedor propio,
  37 migraciones) y `git diff --check` correctos.
- No comprobado: CI, revisión independiente y Greptile, pruebas Docker de workspace, `test:github-browser`,
  staging ni datos existentes.
- Higiene: sin dependencias, secretos, envío externo ni llamadas a proveedores; el contenedor de la prueba
  restringida se eliminó; quedan las bases desechables `plt018_*`.

PLT-014 pieza 3, correcciones de revisión y CI de la [PR #70](https://github.com/novo34/jev-platform/pull/70) sobre `65c32f3`: (1) la salida de instalación y pruebas podía conservar claves `sk-`, `AKIA`, claves privadas y contraseñas en URL en `task_runs.metadata` y en el reintento: `SECRET_PATTERN` de execution-plan es ahora la única lista, la aplica `sanitizeOutput` antes de cualquier recorte y docker-cli descarta la línea partida por su límite. (2) CI en rojo, reproducido (1 de 6): los archivos de prueba del worker corrían en paralelo sobre la misma base y `recoverStaleJobs` de runtime.test daba por perdidos los jobs que developer-job.test reclama a mano; ahora corren en serie. (3) Defecto de producto hallado al revisarlo: el límite de job (60 min) era menor que tres intentos de 60 min; el runner fija 195 min.

PLT-014 pieza 3, ejecutor del agente desarrollador (rama `feat/plt-014-3-ejecutor`, sobre `9ab9a6b`, que
reúne las piezas 1 y 2), 2026-12-24.

- Cambio: job `DEVELOPER_RUN` (`apps/worker/src/developer-job.ts`), activación
  `developer-runner.ts`, `POST`/`GET /projects/:projectId/handoffs/:handoffId/run`,
  `ExecutionPlanService.loadRunnableHandoff`, `Workspace.readFiles` y migración `0037_developer_runs.sql`
  (columnas en `task_runs`, unicidad por handoff y por tarea abierta), permisos en los dos scripts de
  provisión y comprobación en `verify-db-topology.mjs`. Detalle en `docs/DEVELOPER_RUNNER.md`.
- Decisiones: cola propia `developer`, para que un worker sin ejecutor no tome ni falle estos jobs; la API solo
  encola con `JEV_DEVELOPER_RUNNER=1`; un solo intento de cola y reclamación `QUEUED` a `RUNNING`, sin repetir
  nunca un run; la publicación usa la sesión de quien lo encoló; `max_retries` NULL equivale a 1 (la creación
  de tareas no lo fija) con máximo 2; `max_actions` con máximo 30.
- Validaciones (local, Windows, proveedor y GitHub simulados): db 41/41, execution-plan 164/164, control
  181/181 y 25/25, queue 6/6, workspace 81/81 con `JEV_DOCKER_TESTS=1`, api 103/103, worker con
  `JEV_DOCKER_TESTS=1` (incluye un run completo con Docker real y repositorio local), typecheck, build,
  `smoke:restricted-runtime` sobre PostgreSQL 16 desechable (37 migraciones), `git diff --check` y
  `check-progress.py --base` correctos.
- Integración con las PR #68 y #69 (revisión del coordinador): la salida de un comando con un carácter nulo hacía
  fallar el guardado del run; se sustituye antes de escribir, con prueba que falla sin el arreglo. Repetido tras
  combinar: worker 74/74 y workspace 89/89 con Docker real, typecheck y build correctos.
- Segunda revisión de Codex en la PR #70: el título y los campos del paso llegaban al proveedor sin filtrar. Ahora un
  encargo con texto con forma de credencial se rechaza (`CREDENTIAL_IN_HANDOFF`) al encolar y en cada revalidación. Se compila antes de probar.
- No comprobado: proveedor real, GitHub real, CI, Linux como anfitrión, `npm run test` global, revisión
  independiente ni staging. `docker-compose.staging.yml` no cambia y el ejecutor queda desactivado.
- Criterios de PLT-014: implementados y probados con simulados; ninguno cumplido todavía, falta la prueba real
  con una tarea de bajo riesgo, su PR y su coste.
- Límites: el código del modelo se ejecuta en las pruebas y puede influir en su resultado, por lo que la PR
  exige verificación independiente y CI; un segundo run de una tarea que ya tiene PR falla al abrirla.
- Higiene: sin dependencias externas nuevas (solo dependencias internas del worker en el lockfile), secretos ni
  llamadas externas; sin contenedores ni volúmenes `jev.workspace`; el PostgreSQL del smoke se detuvo.
- Siguiente acción: revisión independiente, PR, CI y revisión de su SHA; después, con autorización del
  operador por el gasto, la prueba real en un host dedicado con Docker.

PLT-014 pieza 1, plan de edición validado y su aplicación en el workspace (rama
`feat/plt-014-1-plan-edicion`, sobre `2d68992`), 2026-12-24.

- Cambio: `packages/execution-plan/src/edit-plan.ts` (`parseEditPlan`: JSON exacto `{version:1,edits}` con
  `create`, `replace` y `delete`; rutas, recursos autorizados, límites de 20 archivos, 100 000 bytes por
  archivo y 400 000 en total, credenciales reconocibles, manifiestos e instaladores rechazados, solo R0/R1) y
  `Workspace.applyEdits` en `packages/workspace` (solo tras `install()`; reinicia el contenedor, escribe con
  `node` en un auxiliar sin red y sin privilegios con los datos por stdin, no sigue enlaces simbólicos, y
  compara el diff contra el commit clonado con el plan; cualquier fallo destruye el workspace). El ejecutor
  decodifica ahora la salida de Docker sin partir caracteres multibyte. `@jev/workspace` depende de
  `@jev/execution-plan`; el job `workspace-docker` compila esos paquetes antes de la prueba.
- Validaciones (local, Windows, Docker 29.1.2): `vitest run src` en execution-plan 164/164 y worker 55/55
  (PostgreSQL 16 desechable), workspace 79/79 con `JEV_DOCKER_TESTS=1` (incluye enlace simbólico hostil,
  nombre con `$(id)` y comillas, y borrado); `npm run typecheck`, `npm run build`, `git diff --check` y
  `check-progress.py --base` correctos.
- No comprobado: CI, Linux como anfitrión, `npm run test` global, revisión independiente, ningún proveedor,
  GitHub real ni staging. `server.ts` no cambia y `WORKSPACE_RUN` sigue sin registrar.
- Límites: los archivos que invocan los scripts de instalación o de CI (además de los manifiestos) se pueden
  editar; aquí se ejecutan sin red, pero no en una CI posterior. El diff se sanea y su límite es
  1 000 000 bytes. La publicación debe tomar el contenido del plan, no del volumen. Los repositorios con
  submódulos se rechazan, igual que un directorio sin seguimiento que las reglas base no ignoran aunque sí
  ignoren todo su contenido. `git status|diff|log` siguen leyendo el `.git` del workspace: son informativos y
  ninguna decisión depende de ellos.
- Higiene: sin dependencias externas nuevas, secretos ni llamadas a proveedores; no quedan contenedores ni
  volúmenes `jev.workspace` y el PostgreSQL de pruebas se borró.
- Hallazgo de Codex en la [PR #69](https://github.com/novo34/jev-platform/pull/69#discussion_r5048444519)
  (sobre `9ab9a6b`, válido): la verificación confiaba en `/workspace/.git`, que los scripts de instalación
  pueden reescribir (filtro `clean` en la configuración e `info/attributes`, `info/exclude`, `.gitignore`
  añadido u objetos alterados), y un cambio fuera del plan pasaba inadvertido. Corregido: los objetos del clon
  se copian a un volumen `jev-base-<id>` que el contenedor de la tarea nunca monta (más simple que
  verificarlos con `git fsck`); el diff usa un git dir nuevo, sin configuración global ni de sistema, con los
  atributos y los `.gitignore` del commit base.
- Validaciones de la corrección, sobre `af6aca8` más estos cambios (Docker 29.1.2): workspace 87/87 con
  `JEV_DOCKER_TESTS=1`, worker 55/55, `npm run typecheck`, `npm run build`, `git diff --check` y
  `check-progress.py --base 88e4ec7` correctos. Los cinco ataques de la prueba con Docker real dan
  `diff_mismatch`; con la versión anterior del código los cinco se aplicaban sin error. No comprobado: CI ni
  revisión del nuevo SHA.
- Siguiente acción: publicar la corrección en la PR #69 y comprobar su CI y la revisión de su SHA.

PLT-014, pieza 2, publicación atómica de varios archivos (rama `feat/plt-014-2-commit-atomico`, sobre
`2d68992`), 2026-12-24.

- Cambio: acción `GITHUB_COMMIT_FILES` (Git Data API, ref sin force, head esperado obligatorio) y migración
  `0036_github_commit_files_action.sql`. La política de merge admite sus commits y cuenta a su autor como
  escritor. Detalle en `docs/GITHUB_APP.md`.
- Decisiones: solo la actualización de la ref puede quedar `UNKNOWN`; el reintento del mismo comando solo
  adopta su propio commit (padre, tree y marca) y no vuelve a publicar. `UNKNOWN` a `SUCCESS` se permite
  únicamente para esta acción. Se rechazan `.github/workflows` y `.github/actions`.
- Validaciones (local, GitHub simulado): control 181/181 y 25/25, api 102/102, db 41/41; typecheck, build,
  `smoke:restricted-runtime` (36 migraciones) y `git diff --check` correctos.
- No comprobado: GitHub real, CI, Linux, `npm run test` global, revisión independiente ni staging. Ningún
  ejecutor usa todavía la acción.
- Higiene: sin dependencias nuevas, secretos ni llamadas externas; contenedor del smoke detenido.
- Bloqueos: ninguno para publicar. Un `UNKNOWN` cuya rama ya avanzó exige reconciliación manual.
- Siguiente acción: revisión de la PR, CI de su SHA y fusión; la `0036` se aplica antes que el código nuevo.

Sesión de PLT-042, composición de capacidades y contratos de harness (rama `feat/plt-042-1-capacidades`, sobre
`b01a043`), 2026-12-24.

- Cambio: migración `0035_capability_composition.sql` (`agent_roles` y `harness_contracts` sembrados desde
  Foundation `7bdaed7`, solo lectura para el runtime; `capability_compositions`, solo inserción; las tres
  inmutables), permisos en los dos scripts de provisión y `verify-db-topology.mjs`. La preparación del handoff
  exige ahora `harness`, calcula el techo (rol sin acciones prohibidas, intersecado con los permisos de quien
  lo pide) y, si falta una capacidad del paso, no crea el handoff: `CAPABILITY_UNSUPPORTED` o
  `CAPABILITY_BLOCKED` (409), con composición y auditoría. Nueva lectura
  `GET /projects/:projectId/handoffs/:handoffId/composition`. No se ejecuta ningún harness ni proveedor.
- Decisiones: tabla propia porque el esquema del handoff de Foundation no admite campos nuevos y las negativas
  no tienen handoff. Foundation no declara qué permisos exige cada capacidad: la correspondencia vive en
  `packages/execution-plan/src/capabilities.ts` (`text` y `tool_use` declaran lista vacía; lo no listado se
  deniega). Son obligatorias las capacidades del paso y las del blueprint que ningún paso reclama. Un adaptador
  solo puede estrechar el contrato registrado de su versión.
- Compatibilidad: la petición de handoff requiere `harness`; `agentRole` debe ser un rol registrado; un
  blueprint con capacidades de texto libre (p. ej. `backend`) ya no produce handoffs hasta revisarlo. Los
  handoffs anteriores no tienen composición. No hay otros llamantes en el repositorio que las pruebas.
- Validaciones (local, PostgreSQL desechable): db 41/41, execution-plan 99/99 y api 102/102 en serie;
  `npm run typecheck`, `npm run build`, `smoke:restricted-runtime` (PostgreSQL 16 en Docker, 35 migraciones) y
  `git diff --check` correctos. Una ejecución de db agotó una vez el plazo del hook de limpieza de
  `migrations-concurrency` (10 s); las repeticiones pasaron.
- No comprobado: CI, Linux, `npm run test` global, revisión independiente, ningún harness real ni staging.
- Higiene: sin dependencias nuevas, secretos ni llamadas a proveedores; el contenedor del smoke se borró
  (`--rm`). Las bases `plt042_*` del clúster de pruebas se conservan.
- Bloqueos: ninguno para publicar.
- Siguiente acción: revisión independiente, PR, CI y revisión de su SHA.

Sesión anterior, corrección de una prueba intermitente (rama `fix/control-flaky`, [PR #64](https://github.com/novo34/jev-platform/pull/64), sobre `4e3b8fb`):
`github-operations.test.ts` firmaba el informe de verificación con el reloj de Node justo después de que
PostgreSQL fechara el ciclo. En Windows local Node llega a ir 1 ms por detrás, `issuedAt` quedaba antes del
ciclo y el producto lo rechazaba (`GITHUB_FORBIDDEN`), como exige su contrato. La prueba firma ahora cuando su
reloj ya alcanzó el inicio del ciclo. El código del producto y sus controles no cambian. El smoke restringido usa ahora puertos desde 24341: los anteriores (34341)
estaban en el rango efímero de Linux y una conexión saliente podía ocuparlos (`EADDRINUSE` en la CI de la #63).

- Validaciones: 20 ejecuciones seguidas del archivo (104/104), 3 de `@jev/control` (133 en vitest en cada una),
  `npm run typecheck`, `git diff --check` y `check-progress.py --base` con `origin/main`, todos correctos.
- No comprobado: CI, Linux, `npm run test` global y un verificador real con su reloj atrasado respecto a la base.
- Siguiente acción: fusionar la PR #64 cuando la CI y la revisión de su SHA estén en verde.

Sesión de PLT-052 del 2026-11-18. El diseño de la caché de prompts se aprobó y
fusionó en la [PR #40](https://github.com/novo34/jev-platform/pull/40) (`7705b78`).
La corrección del criterio 7 está en la [PR #30 de Foundation](https://github.com/novo34/base-skills_klever/pull/30)
(abierta). La PR 1/6 (constructor determinista del prompt) se fusionó en la
[PR #41](https://github.com/novo34/jev-platform/pull/41) (`25b2add`). La PR 2/6 (usage, precios y migración `0029`) se fusionó en la
[PR #42](https://github.com/novo34/jev-platform/pull/42) (`5e8caef`) y la PR 3/6 (interruptor y
fallo seguro) en la [PR #43](https://github.com/novo34/jev-platform/pull/43) (`7c867df`). La PR 4/6 (adaptador de Anthropic) se fusionó en la [PR #44](https://github.com/novo34/jev-platform/pull/44) (`a7acf1c`). Esta sesión
implementa la PR 6/6 en la rama `claude/wonderful-franklin-jo4edb` (reiniciada desde
`origin/main`, con la PR 5/6 fusionada en la [PR #45](https://github.com/novo34/jev-platform/pull/45), `7133ea4`): harness de aceptación de la caché `npm run accept:cache -w @jev/api`
(`apps/api/src/acceptance-cache.ts` y `cache-acceptance.ts`), dry-run por defecto, guardas de gasto y no reintento, con pruebas sin red ni claves y la guía
[PLT-052-CACHE-ACCEPTANCE.md](docs/PLT-052-CACHE-ACCEPTANCE.md). La PR 6/6 no hizo llamadas reales; las pruebas pagadas posteriores se registran en Pruebas y evidencias (OpenAI y Anthropic, PASS). PLT-052 sigue sin marcarse DONE por decisión del operador.

Sesión de PLT-040 del 2026-11-19 (autorizada por el operador, PR 1 de varias pequeñas). PLT-052 se aceptó como terminada el 2026-11-18; su marca DONE en Foundation está fusionada en la [PR #31 de Foundation](https://github.com/novo34/base-skills_klever/pull/31) (commit `73f6618`, 2026-11-19). Esta sesión implementó la PR 1 (almacenamiento de IntentBrief y AcceptanceContract, [PR #48](https://github.com/novo34/jev-platform/pull/48), `e8c1532`, fusionada): migración `0031`, copia versionada de los esquemas de Foundation, validación con ajv y `IntentAcceptanceService` en `packages/work-orders`. No incluía el bloqueo por ambigüedad (PR 2, [#49](https://github.com/novo34/jev-platform/pull/49), `18ed379`), la integración con órdenes (PR 3, [#50](https://github.com/novo34/jev-platform/pull/50), `a7f4c30`) ni rutas HTTP; después se fusionaron la PR 4 de generación automática ([#51](https://github.com/novo34/jev-platform/pull/51), `8b4d532`) y la PR 5 de aclaración automática y desbloqueo ([#52](https://github.com/novo34/jev-platform/pull/52), `38ad42f`).

Sesión de PLT-041 PR 4, última (2026-12-24, rama `feat/plt-041-4-fuentes-repo`, sobre `f2e4b1e`):
fuente `repository_rules` de solo lectura (`AGENTS.md` y `docs/product-specs/SPEC.md` por secciones,
fijadas al SHA de la rama por defecto registrada), conectada en la API solo con la GitHub App
configurada, y `GET /projects/:projectId/handoffs/:handoffId/usage`. Un `AGENTS.md` existente es
REQUIRED: si no cabe o no es utilizable, el ContextPack queda BLOCKED; ausente (404) o repositorio
sin conectar no bloquean. Un fallo de lectura de un repositorio conectado también bloquea.

- Validaciones en local con PostgreSQL real y GitHub y proveedor simulados: `npm run typecheck` y
  `npm run build` con salida 0; `execution-plan` 88/88 (con el checkout de Foundation), `api` 98/98 y
  `control` 133/133. En una ejecución de `api` en paralelo, `seed-dev.test.ts` agotó su límite de 5 s;
  pasó al repetir.
- No comprobado: GitHub real (tampoco la respuesta real de Contents/Trees ante symlinks), proveedor
  real, imágenes Docker, smoke de runtime restringido, CI y revisión de la PR.
- Límites: el criterio 6 queda probado a través del Model Gateway, pero sin ejecutor que use
  `requestId = handoff_id`; la detección de credenciales solo reconoce formas conocidas; presupuesto,
  Requirement Graph, Decision Ledger, Reuse Engine y Workspace Engine siguen sin fuente. PLT-041 sigue TODO.
- Siguiente acción: publicar la PR 4, comprobar CI y revisión de su SHA; la aceptación de PLT-041
  corresponde al operador.
- Cierre: la [PR #65](https://github.com/novo34/jev-platform/pull/65) se fusionó en `5b378de` y PLT-041
  está DONE en Foundation ([PR #33](https://github.com/novo34/base-skills_klever/pull/33), `0211695`).

Sesión de PLT-041 PR 3 (2026-12-24, rama `feat/plt-041-3-servicio`): `ExecutionPlanService` en
`packages/execution-plan` y rutas en `apps/api/src/execution-plan.ts` (blueprint, revisiones, workflow,
ContextPack y handoff; ninguna ejecuta agentes ni llama a un proveedor). El handoff exige que el
ContextPack sea la última versión de la tarea (`STALE_CONTEXT`, 409), que su IntentBrief y AcceptanceContract sigan vigentes y que el brief no esté bloqueado. Operador: PLT-041 autorizada.

- Validaciones en local con PostgreSQL real, sobre `origin/main` `4e3b8fb`: `npm run typecheck` y `npm run build` con salida 0; `execution-plan` 88/88 y
  `api` 85/85; `check-progress.py --base` y `git diff --check` sin errores. Antes de combinar `main`
  pasaron también `db` 37 y `work-orders` 158.
- No comprobado: imágenes Docker, smoke de runtime restringido, prueba de navegador, `npm run dev`,
  CI y revisión de la PR. La traducción de 40001 a `STALE_BLUEPRINT` se prueba con un error inyectado.
- Límites: sin lectura de reglas, especificaciones ni GitHub (solo la interfaz `ContextSource`), sin
  presupuesto (PLT-017), locks ni estado de pasos (scheduler), sin aprobaciones ligadas a la revisión y
  sin ejecutor que use `requestId = handoff_id`. Sin fuente de política de gates en el producto.
  PLT-041 sigue TODO.
- Higiene: sin dependencias externas nuevas, sin llamadas a proveedores ni secretos; las filas de
  prueba de `execution-plan` se truncan al terminar.
- Cierre: fusionada como [PR #63](https://github.com/novo34/jev-platform/pull/63) en `f2e4b1e`. PLT-040
  quedó DONE en Foundation ([PR #32](https://github.com/novo34/base-skills_klever/pull/32), `ea7b11b`),
  así que ese bloqueo ya no existe.

Sesión de PLT-041 PR 2: fusionada como [PR #61](https://github.com/novo34/jev-platform/pull/61) en
`4e3b8fb` (la PR 1, persistencia, como [PR #62](https://github.com/novo34/jev-platform/pull/62) en
`df0d32e`). Paquete `@jev/execution-plan` con la copia de 6 esquemas de Foundation (commit `73f6618`)
y reglas puras. Decisiones de proyecto ajustables: presupuestos `GENERAL` 12000 y `SYSTEM_INTAKE`
4000, estimación `utf8-bytes-div-2.v1` y declaración `drop:<texto>` en `details`. Un paso conservado
solo cambia `dependencies` o grupo paralelo con REORDER. El ejemplo `context-pack.json` de Foundation
cumple el esquema, pero no REQ-CTX-003 (un elemento sin provenance).

Sesión de PLT-017 (guard de presupuesto, 2026-12-24; rama `feat/plt-017-1-presupuestos`, sobre
`origin/main` `5b378de`). Migración `0034_project_budgets.sql`, `packages/model-gateway/src/budget.ts`,
guardia en el gateway antes de cada intento y rutas `budget` y `notifications` del API. Diseño y
decisiones en [MODEL_GATEWAY.md](docs/MODEL_GATEWAY.md#project-budgets-plt-017). Tras la revisión, los
avisos y paradas se deduplican también por versión de la política, y la prueba de uso del handoff de
PLT-041 fija un presupuesto.

- Cambio de comportamiento: sin política de presupuesto no se llama a ningún proveedor. El `migrator`
  aplica `0034` y los permisos en cada despliegue; solo hay que fijar un presupuesto por proyecto
  ([staging](deploy/staging/README.md)).
- Validaciones: en local, en serie, con PostgreSQL real y proveedores simulados: `npm run typecheck` y
  `npm run build` con salida 0; db 37, auth 5, projects 9, model-gateway 236, work-orders 158,
  execution-plan 88, control 133 y 25, queue 6, workspace 56 (2 omitidas), staging 121 (1 omitida),
  api 102 y worker 55, todas correctas; `smoke:restricted-runtime` en PostgreSQL 16 en Docker (PASS,
  34 migraciones); `git diff --check` y `check-progress.py --base 5b378de --foundation` (checkout de
  `0211695`) sin errores.
- Revisión de la PR #66 (Codex, `6ddd6f2`): dos grafías del mismo UUID de proyecto tomaban bloqueos
  distintos y podían superar el límite a la vez. Corregido en `eadaf3f`, sin segunda revisión de Codex. El bloqueo y la clave de aviso usan ahora el UUID
  canónico; la prueba nueva falla con el bloqueo anterior.
- Control: `validate_development_control.py` y `next_task.py --check` sobre Foundation `0211695` dan
  PLT-017 como NEXT_TASK. En la implementación el gate se ejecutó al terminar, no antes de empezar.
- No comprobado: CI, revisión de la PR, imágenes Docker, `npm ci` limpio, `npm run dev`, navegador (no
  hay panel web), staging, proveedor real y los harnesses `accept:gateway` y `accept:cache` contra una
  base real (ahora necesitan política).
- Límites: no hay forma por API de liberar una reserva huérfana; las notificaciones son las 100 más
  recientes, sin paginación ni estado por usuario; un límite por tarea se acumula en la tarea de
  admisión a la que se carga la generación; sin `maxOutputTokens` se envían 4096 a todos los
  proveedores.
- Higiene: sin dependencias nuevas, secretos ni llamadas a proveedores; el contenedor PostgreSQL del
  smoke se borró. Las pruebas que fijan presupuestos ya no borran sus filas (registros de solo añadir).
- Bloqueos: ninguno para publicar; desplegar exige decidir los límites CHF.
- Siguiente acción: publicar la PR, comprobar el CI y la revisión de su SHA y fusionarla si procede.

## Funcionalidades completadas

| Criterio canónico de PLT-010 | Estado y evidencia |
| --- | --- |
| Instalación GitHub App | DONE. Setup/OAuth real en staging y vinculación de repositorio e identidad verificada. [Runbook](docs/GITHUB_APP.md#real-functional-acceptance-evidence--2026-10-23-utc). |
| Tokens temporales | DONE. Emisión real HTTP 201 y operaciones con permisos limitados a un repositorio. Las pruebas nativas verifican expiración, alcance y permisos. [Transporte](packages/control/tests/github-app.node-test.mjs). |
| Ramas, commits, PR, checks y merge con guardas | DONE. La App fusionó la [PR de prueba][fixture] tras la aprobación humana del SHA exacto. Se registraron rechazos antes de la aprobación y para otro SHA. [Control](packages/control/src/github-operations.ts). |
| Escrituras directas a main/master | DONE. El ensayo real rechazó `branch: main`. Transporte y regresión PostgreSQL cubren `main`, `master` y ramas protegidas. [Regresión](packages/control/src/github-operations.test.ts). |

Los cambios principales de PLT-010 están en
[instalación e identidades](packages/control/src/github-installation.ts),
[transporte GitHub](packages/control/src/github-app.ts),
[API](apps/api/src/), [migraciones 0021–0024](packages/db/migrations/) y
[pruebas de navegador](scripts/github-installation.browser-test.mjs).

## Pruebas y evidencias

- PLT-041, PR 1 (persistencia), fusionada como [PR #62](https://github.com/novo34/jev-platform/pull/62) en `df0d32e`. Migración `0033_execution_blueprint_storage.sql` (seis tablas append-only, un blueprint por tarea, `plan_revision` obligatoria al COMMIT, handoff sobre revisión obsoleta o con ContextPack `BLOCKED` rechazado) y permisos solo SELECT/INSERT en los dos scripts de provisión. En local (2026-12-24): typecheck y build con salida 0; pruebas db 36, api 78, work-orders 150 (1 omitida) y queue 6, todas en verde; smoke de runtime restringido (incluye `verify-db-topology`, 33 migraciones) PASS sobre un PostgreSQL 16 desechable. Sin verificar: despliegue en staging.
- PLT-040, PR 1/N (almacenamiento de IntentBrief y AcceptanceContract). Base `origin/main` `a22ca43`. Ejecutado en local con PostgreSQL local de pruebas (`DATABASE_URL` a la base `jev_test`): `npm run check` con código de salida 0 (typecheck, vitest en todos los workspaces, build y 6 pruebas de navegador; `@jev/work-orders` 70 pruebas en 3 archivos (37 nuevas: 27 de validación y bloqueo, 10 de servicio con PostgreSQL) y `@jev/db` 25 pruebas en 6 archivos (3 nuevas)); `CI=true JEV_DB_SMOKE=1 npm run smoke:restricted-runtime` PASS (10 writers, 31 migraciones verificadas, inventario de CHECK y de triggers ampliado en `scripts/verify-db-topology.mjs`); `python3 -B scripts/test-check-progress.py` y `python3 -B scripts/check-progress.py --base a22ca432e03b661bb45fd705bd7db49f270aa3b8` (resultado en el commit de la PR). Pruebas nuevas: `packages/work-orders/src/intent-validation.test.ts` (ejemplos de Foundation válidos; campo extra, enumerados fuera de rango, `ambiguity_score` fuera de 0-1 o como cadena, `acceptance_criteria` vacío, criterio sin verificación, `risk_signals` repetidos; `isImplementationBlocked` con 0,49, 0,5, `clarification_required`, umbral configurable y umbral inválido; hash fijado de las copias de los esquemas y comparación con el checkout de Foundation si existe), `packages/work-orders/src/intent-service.test.ts` (persistencia y lectura, versionado por pedido, guardados concurrentes, aislamiento entre organizaciones, pedido de otra organización, contrato sin intención y con intención de otra organización, inmutabilidad incluso para el propietario) y `packages/db/src/intent-acceptance-migration.test.ts` (migración sobre datos existentes con backfill LEGACY sin reescribir los pedidos, CHECK, clave foránea compuesta, rol restringido con INSERT y SELECT sin DELETE, UPDATE ni TRUNCATE usando las sentencias reales de los dos scripts de grants). Además se actualizaron `persistence.test.ts` (lista con `0031`) y la prueba de `0030` (ya no exige ser la última migración).
- PLT-040, PR 1/N, decisiones del operador del 2026-11-19 (todas las recomendadas): (1) el enlace IntentBrief a AcceptanceContract usa un UUID propio que Platform asigna al guardar el IntentBrief (`intent_briefs.id`); es el `intent_id` del contrato y los esquemas de Foundation no cambian; (2) los pedidos existentes sin IntentBrief se marcan LEGACY y siguen funcionando, solo los nuevos exigirán IntentBrief (la exigencia llega en la PR 3); (3) regla fija de bloqueo: `ambiguity_score` mayor o igual que 0,5 o `clarification_required` verdadero bloquea, con umbral configurable; en esta PR solo existe la función pura `isImplementationBlocked(intent, threshold)`, sin cablear; (4) sin superficie HTTP por ahora.
- PLT-040, PR 1/N, decisiones donde el diseño era ambiguo (opción conservadora): migración `0031` (siguiente número libre tras `0030`), aditiva y sin `GRANT`; tablas inmutables y versionadas (trigger `BEFORE UPDATE OR DELETE` que lanza 23514 incluso al propietario; cada cambio es una fila nueva con id nuevo y `version` creciente por pedido o por intención), por eso no llevan `updated_at`; el documento completo va en JSONB y las columnas planas (`ambiguity_score`, `change_radius`, `documentation_depth`, `clarification_required`; en el contrato `specification_depth`) se comprueban contra el documento con un CHECK; `intent_briefs.order_id` admite NULL (intención capturada antes o sin pedido); `acceptance_contracts.order_id` también admite NULL y se copia de la intención al guardar; `orders` no tiene organización, así que la coincidencia pedido y organización la verifica el servicio mediante el proyecto, mientras que contrato e intención se atan a la misma organización con una clave foránea compuesta `(intent_id, organization_id)`; marca LEGACY como columna `orders.intent_legacy BOOLEAN NOT NULL`, añadida con DEFAULT TRUE (los pedidos existentes quedan marcados sin reescribirlos ni disparar sus triggers) y cambiada después a DEFAULT FALSE (los nuevos no llevan marca); el rol de runtime solo recibe INSERT (SELECT viene de `GRANT SELECT ON ALL TABLES`), sin UPDATE ni DELETE, y no puede cambiar `intent_legacy` (solo tiene `UPDATE (status)` en `orders`); el contrato exige que `intent_id` sea el UUID de una intención guardada de la misma organización, y un identificador de Foundation como `INT-1` da `INTENT_NOT_FOUND`; los `get` lanzan `INTENT_NOT_FOUND` y, además, hay lecturas de la última versión por pedido y por intención. Validación: ajv 8 (`ajv/dist/2020`), ya presente en el árbol por Fastify y declarada ahora como dependencia explícita de `@jev/work-orders` (el lockfile solo añade esa línea); servicio en `packages/work-orders` por tener ya el `Pool` y el acceso a pedidos y proyectos. Copia de los esquemas en `packages/work-orders/src/intent-schemas.ts` con cabecera de origen (`novo34/base-skills_klever`, `schemas/*.schema.json`, commit `6e1ab76`).
- PLT-040, PR 1/N, limitaciones conocidas: el aislamiento entre organizaciones lo aplica el servicio (consultas con `organization_id`); el rol de runtime conserva el SELECT de tabla completo de `GRANT SELECT ON ALL TABLES` y no hay RLS, como en el resto de tablas; el detector de divergencia de esquemas solo compara con Foundation si hay un checkout (`JEV_FOUNDATION_DIR` o directorio hermano) y, sin él, queda el hash fijado; los pedidos nuevos aún no exigen IntentBrief ni `createOrder` lo crea (PR 3); `isImplementationBlocked` no está cableada (PR 2); las filas de prueba no se borran porque las tablas son inmutables (ids aleatorios en la base `jev_test`); dos archivos de prueba de `@jev/work-orders` ejecutan `migrate` y, con una migración pendiente en una base nueva, podrían competir, igual que ocurre en otros paquetes, porque `npm run test` ejecuta antes `@jev/db`.
- PLT-040, PR 1/N, revisión de Greptile sobre `12ee147753479f99e5f3b90d8154b7ad5002b4ec`: puntuación 4/5, tres hallazgos P2: «Los CHECK admiten campos ausentes», «Los UUID en mayúsculas fallan» y «Se pueden falsear pedidos antiguos» (de seguridad). Comentario resumen: https://github.com/novo34/jev-platform/pull/48#issuecomment-7004801178. Estado: corregidos en este commit, cada uno verificado con pruebas que fallaban antes. (1) Los CHECK de columnas planas frente al documento daban NULL con claves ausentes y PostgreSQL acepta NULL; ahora `0031` (no fusionada ni desplegada, editada sin añadir `0032`; una base local que ya la aplicó falla por checksum y debe recrearse) comprueba con `jsonb_typeof` que cada clave exista con su tipo y envuelve la expresión en `COALESCE(..., false)`; pruebas con claves ausentes, null y tipos incorrectos para intención y contrato, por INSERT con el propietario y con el rol restringido. (2) `IntentAcceptanceService` normaliza a minúsculas organización, pedido, intención y contrato antes de guardar y de buscar (guardar y leer), y convierte 23514 en `IntentAcceptanceError` `INVALID_DOCUMENT` y 23503 del contrato en `INTENT_NOT_FOUND`; el CHECK exige el `intent_id` del documento en minúsculas. (3) `jev_runtime` ya no recibe INSERT de tabla en `orders`: ambos scripts de grants (`packages/db/security/provision-runtime-role.sql` y `deploy/staging/provision-runtime-grants.sql`) lo sustituyen por un bloque `jev_orders_insert` que revoca y concede INSERT por columnas leídas del catálogo, excluyendo `intent_legacy` (idempotente en cada despliegue y válido para columnas futuras); un pedido nuevo no puede nacer LEGACY ni el rol puede cambiar la columna por UPDATE, y el backfill de `0031` (existentes TRUE) no cambia. Pruebas en `packages/db/src/intent-acceptance-migration.test.ts` y `packages/work-orders/src/intent-service.test.ts`. CI sobre el head vigente: se consulta en la PR #48 (no se afirma aquí que haya pasado). El hilo de seguridad queda abierto hasta que el operador decida.
- PLT-040, PR 2/N (la ambigüedad material bloquea la implementación al crear tareas). Regla fija `isImplementationBlocked` (ambiguity_score >= umbral o clarification_required). `WorkOrderService` recibe un tercer parámetro opcional `{ intentService, ambiguityThreshold }`; el umbral por defecto es 0,5, configurable por parámetro o por `JEV_AMBIGUITY_BLOCK_THRESHOLD`, y se valida en 0..1 (RangeError). En `createTask`, si el pedido no es legacy y su última versión de IntentBrief está bloqueada, la tarea se crea en PLANNED y pasa a BLOCKED en la misma transacción con `jev_transition_task` (actor SYSTEM, evidencia con intent_id, intent_version, ambiguity_score, clarification_required y umbral). El resultado lleva `implementationBlock` (code `AMBIGUOUS_INTENT`). Sin servicio inyectado, pedido legacy o pedido sin IntentBrief: sin cambio. Siempre se usa la última versión, por lo que un IntentBrief posterior aclarado no bloquea tareas nuevas. Sin rutas HTTP ni migraciones. Pruebas en `packages/work-orders/src/ambiguity-block.test.ts`.
- PLT-040, PR 2/N, límites conocidos: (1) la lectura del IntentBrief se hace antes de BEGIN; una versión guardada entre esa lectura y la creación no se ve. (2) Desbloquear (BLOCKED a READY, ya legal) debería exigir un IntentBrief posterior con clarification resuelta; no está implementado. (3) Pendiente: SPEC.md:1380 exige riesgo mínimo R2 para high_ambiguity_intent y el riesgo por defecto de createTask sigue siendo R0; no se cambió. (4) La exigencia de IntentBrief en pedidos nuevos queda para la PR 3.
- PLT-040, PR 2/N, revisiones de Greptile ([PR #49](https://github.com/novo34/jev-platform/pull/49), resumen: https://github.com/novo34/jev-platform/pull/49#issuecomment-7005441827): sobre `4cb52862a7d8f393885eb0f83b3081f284830b65`, puntuación 4/5 con un hallazgo P2, «Las pruebas dependen del entorno» (el servicio compartido de `ambiguity-block.test.ts` leía `JEV_AMBIGUITY_BLOCK_THRESHOLD`). Corregido en `cf471b18c820bfc17011fbdab9737920b689d402` con `ambiguityThreshold: 0.5` explícito; las 80 pruebas de `@jev/work-orders` pasan con `JEV_AMBIGUITY_BLOCK_THRESHOLD=0.7` y sin la variable; hilo respondido y resuelto. Sobre `cf471b18c820bfc17011fbdab9737920b689d402`: 5/5 sin hallazgos nuevos. La CI `validate` de `cf471b1` falló por una carrera real de este PR (la tarea y su paso a BLOCKED comparten `created_at` en la misma transacción y el desempate por `id` aleatorio dejaba el orden del historial arbitrario; 6 de 12 ejecuciones fallaban en local) y se corrigió en `abb716d6bed4ce466aa97398867ee5dbc49b9d1f` con `ORDER BY created_at, (from_status IS NOT NULL), id` (0 de 12). Sobre `abb716d6bed4ce466aa97398867ee5dbc49b9d1f`: 4/5 con un hallazgo P2, «Falta registrar la revisión anterior» (esta misma entrada), corregido en el commit que la añade. Hallazgos pendientes: ninguno de código; los límites conocidos de la entrada anterior siguen abiertos por decisión del operador.
- PLT-040, PR 3/N (integración con el flujo de pedidos). `WorkOrderService.createOrder` acepta `intent` (documento IntentBrief). Con `intentService` configurado es OBLIGATORIO: sin él `WorkOrderError` `INTENT_REQUIRED`; si no valida con ajv, `INVALID_INTENT` (con `details`); ambos antes de escribir nada. Sin `intentService` el comportamiento es el de antes (el campo `intent` se ignora). Atomicidad en la misma transacción: `IntentAcceptanceService.saveIntentBrief` recibe un tercer parámetro opcional `executor` (cliente con transacción abierta; retrocompatible) y `createOrder` inserta pedido, requisitos e IntentBrief entre BEGIN y COMMIT, de modo que un fallo del brief o de un requisito deshace todo (sin pedido huérfano ni brief huérfano; probado). Dentro de una transacción no se reintenta la versión (23505 abortaría la transacción); en un pedido recién creado no hay versión previa, así que no hay conflicto posible. La organización sale del proyecto del pedido (`projects.organization_id`, en minúsculas); proyecto inexistente da `INVALID_ORDER`. El pedido devuelto incluye `intent: { id, version, brief }`. Los pedidos nuevos nacen con `intent_legacy=FALSE` (DEFAULT); los antiguos siguen LEGACY y `createTask` no cambia. Un IntentBrief ambiguo no impide crear el pedido; sus tareas se bloquean por la PR 2 (prueba de punta a punta: ambiguo a BLOCKED, claro a PLANNED). Pruebas en `packages/work-orders/src/order-intent.test.ts`; 12 ejecuciones seguidas de `npm run test -w @jev/work-orders -- --no-file-parallelism` sobre una base nueva: 12 de 12 con 89 pruebas.
- PLT-040, PR 3/N, límites: quién genera el IntentBrief a partir del texto del pedido queda fuera (el llamante lo aporta ya estructurado); desbloquear tareas BLOCKED sigue sin implementar; el riesgo mínimo R2 de SPEC.md:1380 para ambigüedad alta sigue pendiente (el riesgo por defecto de `createTask` sigue siendo R0); sin HTTP; pedidos nuevos creados fuera de `createOrder` (SQL directo) no se validan en servicio; con `intentService` no configurado no se exige nada.
- PLT-040, PR 3/N, revisión de Greptile sobre `bba83a33bd33b6b2aac1bfff9afa39631503ba66` (4/5, hallazgo P2 «Faltan fallos SQL reales», https://github.com/novo34/jev-platform/pull/50#issuecomment-7007563434): real; las pruebas simulaban el fallo. Corregido en el commit que añade esta línea con fallos reales de PostgreSQL dentro de la transacción de `createOrder` (clave de requisito duplicada entre pedidos, 23505; CHECK 23514 y FK 23503 del brief mediante el `executor`) y comprobación de que el pool no pierde conexiones.
- PLT-040, PR 1/N, higiene: sin llamadas a proveedores ni red, sin secretos, sin `__pycache__` (validadores con `-B`), sin HTTP, migración aditiva (reversible a mano con `DROP TABLE`, `DROP FUNCTION` y `DROP COLUMN`), scripts de grants de `provision-runtime-role.sql` y `deploy/staging/provision-runtime-grants.sql` con bloques `DO` protegidos por `to_regclass` (staging los re-ejecuta en cada despliegue). CI de GitHub y revisión de Greptile del head vigente: se consultan en la PR, porque el SHA propio no puede escribirse en su mismo commit; SHA revisado, enlace y hallazgos pendientes se anotarán aquí cuando existan.
- PLT-040, PR 4/N (generación automática del IntentBrief). `IntentBriefGenerator` en `packages/work-orders/src/intent-generator.ts`: recibe el Model Gateway INYECTADO (interfaz estructural `execute`; `@jev/model-gateway` pasa a ser dependencia de `@jev/work-orders`, con el lockfile actualizado) y nunca llama a proveedores por sí mismo. Construye el prompt con `buildPrompt` vía segmentos deterministas (`buildIntentSegments`: system con el esquema, rules con la regla anti-silencio, project_context con nombre y requisitos, input volátil al final; versión de prompt `1`), de modo que el prefijo estable es idéntico entre pedidos y reintentos. Parseo estricto (`JSON.parse`, sin cercos de código) y validación con `validateIntentBriefDocument`; si falla, UN solo reintento con la salida previa y el error de validación; si vuelve a fallar, `IntentGenerationError` `INTENT_GENERATION_FAILED` (con `details`), sin inventar ni corregir campos. Modelo por parámetro `targets` o `JEV_INTENT_MODEL=proveedor:modelo[,proveedor:modelo]`; sin ninguno, `INTENT_MODEL_NOT_CONFIGURED`. Cada llamada va con `maxRetries: 0` (el único gasto extra posible es el reintento de validación) y los errores del gateway (`PRICING_REQUIRED`, credenciales, circuito) se propagan sin reintento. Regla anti-silencio en el prompt: ante duda se declara ambigüedad (open_questions, ambiguity_score alto, clarification_required), no se infiere; eso dispara el bloqueo de la PR 2. `WorkOrderService.createOrderWithGeneratedIntent(input, gatewayTaskId)` (opción `intentGenerator`) genera el brief y llama a `createOrder`; si la generación falla no se crea nada. Sin HTTP ni migraciones. Pruebas en `packages/work-orders/src/intent-generator.test.ts` con gateway FALSO (sin red): válido, JSON inválido y luego válido, inválido dos veces sin pedido, cercos rechazados, ambigüedad alta con tarea BLOCKED, `PRICING_REQUIRED` sin pedido, prompt y hash de prefijo deterministas, `JEV_INTENT_MODEL`.
- PLT-040, PR 4/N, decisión conservadora y límite: el Model Gateway exige un `taskId` existente del proyecto (comprobación de pertenencia y coste por tarea), pero antes de crear el pedido no hay tarea. Por eso el llamante aporta `gatewayTaskId` (p. ej. una tarea de admisión del proyecto); no se creó ninguna tabla ni tarea implícita. Crear esa tarea de admisión y el cableado en API/worker quedan para una PR posterior. El JSON se pide solo en el prompt (sin modo JSON nativo por proveedor). Verificación: 12 de 12 ejecuciones de `npm run test -w @jev/work-orders -- --no-file-parallelism` sobre una base nueva cada vez (102 pruebas); `npm run check` salió con 1 en la primera base vacía por la carrera conocida de migraciones entre archivos (`github_installation_requests already exists` en `model-gateway-cache-metrics-migration.test.ts`) y con 0 repetido en otra base nueva; smoke `restricted-runtime` y `check-progress.py` según el informe de la sesión.
- PLT-040, PR 4/N, prueba real futura (NO ejecutada; requiere autorización explícita del operador y gasto de pago): con el harness de aceptación del gateway (`npm run accept:gateway -w @jev/api`, mismas reglas de las pruebas de caché: tope en CHF, `maxRetries=0`, sin fallback, organización de desarrollo) crear una tarea de admisión en un proyecto de desarrollo, fijar `JEV_INTENT_MODEL` a un modelo barato con tarifa configurada, construir `new IntentBriefGenerator({ gateway })` con el `ModelGateway` real y generar el brief de 2 o 3 pedidos de ejemplo (uno claro y uno deliberadamente ambiguo), comprobando que el documento valida, que el ambiguo sube `ambiguity_score` y marca `clarification_required`, y el coste registrado. Ninguna llamada real se hizo en esta sesión.
- PLT-040, PR 4, revisión de Greptile sobre `7c1b536` (3/5, https://github.com/novo34/jev-platform/pull/51#issuecomment-7008242944): dos hallazgos P1 reales, corregidos en el commit que añade esta línea. (P1) «El documento generado se pierde»: `createOrderWithGeneratedIntent` exige ahora también `intentService`, antes de llamar al modelo. (P1) «El modelo recibe datos incompletos»: la entrada del generador incluye la descripción de los requisitos, `constraints` y `acceptanceCriteria` (segmento `input`, el prefijo estable no cambia).
- PLT-040, PR 5/N (aclaración automática y desbloqueo explícito; sin commit/push, sin red). `IntentBriefGenerator.clarify` (`packages/work-orders/src/intent-generator.ts`) reutiliza la infraestructura de PR 4 (gateway inyectado, `buildPrompt` determinista con prefijo estable: system, rules, `intent-clarify-rules`, proyecto; el brief actual, las `open_questions` y el contexto van en el segmento `input` volátil; parseo estricto, ajv, un único reintento, `maxRetries: 0`; `agentRole` `intent-brief-clarifier`). Regla anti-invención en el prompt: solo se resuelve una pregunta con información PRESENTE en el texto del pedido, requisitos, constraints, criterios o nombre del proyecto; si no, se mantiene la pregunta y la ambigüedad. `createOrderWithGeneratedIntent`: genera, y mientras la última versión sea bloqueante y queden rondas, aclara (máximo `intentClarifyRounds`, por defecto 1, o `JEV_INTENT_CLARIFY_ROUNDS`, entero 0..3 validado con `RangeError`; 0 desactiva y no hace llamadas extra). Si tras las rondas sigue bloqueando, se guarda igualmente la última versión y las tareas nacen BLOCKED (PR 2).
- PLT-040, PR 5/N, decisiones conservadoras: (1) el pedido guarda TODAS las versiones (append-only, versión creciente) en la MISMA transacción que `createOrder` (método privado `insertOrder` con `priorIntents`), porque conserva la trazabilidad de qué se aclaró y es igual de atómico; `order.intent` apunta a la versión final. (2) Un fallo en una ronda (JSON inválido tras el reintento, error del gateway) propaga el error tipado antes de escribir nada: no queda pedido huérfano. (3) No se verifica por código que la información estuviera realmente en el contexto (no es decidible); la regla anti-invención depende del prompt y de la revisión humana, y el resultado de una aclaración que baje la ambigüedad sin base queda como riesgo conocido. (4) Los tests de PR 4 fijan `intentClarifyRounds: 0` para seguir probando solo la generación.
- PLT-040, PR 5/N, desbloqueo: `WorkOrderService.reevaluateBlockedTasks(orderId)` (requiere `intentService`). Si la última versión del IntentBrief ya no bloquea, mueve BLOCKED a READY con `transitionTask` (actor SYSTEM, evidencia `code: AMBIGUOUS_INTENT_RESOLVED`, `intent_id`, `intent_version`, `previous_intent_id`, `previous_intent_version`, motivo) SOLO las tareas BLOCKED cuyo último historial hacia BLOCKED tiene `evidence.code = AMBIGUOUS_INTENT`; las bloqueadas por otras causas no se tocan. Idempotente (una tarea ya READY ya no es BLOCKED; un `ILLEGAL_TRANSITION` concurrente se ignora). Si la última versión sigue bloqueando o no hay brief, no toca nada. Guardar una versión nueva por cualquier vía NO desbloquea sola. Sin migraciones ni HTTP.
- PLT-040, PR 5/N, límites pendientes: el cableado automático (API/worker llamando a `reevaluateBlockedTasks` al guardar una versión y a `createOrderWithGeneratedIntent`) y la tarea de admisión que aporta `gatewayTaskId` llegan en una PR posterior; no se ha hecho ninguna llamada real a proveedores; el riesgo mínimo R2 de SPEC.md:1380 sigue pendiente. Verificación local: pruebas nuevas en `packages/work-orders/src/intent-clarify.test.ts` (gateway falso: aclaración que resuelve, mantiene ambigüedad, rondas 0, tope N, JSON inválido con reintento y sin pedido huérfano, prompt con contexto y prefijo estable, validación de configuración, reevaluate selectivo/idempotente, E2E aclarado a PLANNED); work-orders 115/115; 12 de 12 ejecuciones de los tests de todos los workspaces en base ya migrada (en la primera ejecución sobre base vacía falló `db` por la carrera de migraciones entre archivos, ya conocida: `column purpose ... already exists`); `npm run check` exit 0 en base nueva; smoke restringido PASS (31 migraciones); `python3 -B scripts/check-progress.py` PASS.
- PLT-040, PR 6/6 (cierre; sin commit/push, sin red, todo con gateway simulado). (A) `IntentBriefGenerator.generateContract` (`packages/work-orders/src/intent-generator.ts`) genera el AcceptanceContract con el mismo patrón (gateway inyectado, prefijo estable system/rules/project, parseo estricto, ajv con el esquema de Foundation, un único reintento, `maxRetries: 0`, regla anti-invención; `agentRole` `acceptance-contract-generator`). El modelo no conoce el UUID del brief: se le pide el marcador `PENDING_INTENT_ID`, se fuerza y `createOrderWithGeneratedIntent` lo sustituye por el id del brief final DENTRO de la transacción de `createOrder` (`IntentAcceptanceService.saveAcceptanceContract(org, input, executor?)`, retrocompatible: toma antes el mismo bloqueo por pedido y no reintenta versiones dentro de una transacción). El contenido se genera antes de abrir la transacción; pedido + todas las versiones del brief + contrato se guardan juntos y un fallo en cualquier punto no deja nada (prueba con un servicio que falla al guardar el contrato). Decisión conservadora: si el brief FINAL sigue siendo bloqueante (ambigüedad alta) NO se genera contrato (evita inventar criterios y un gasto inútil); se generará cuando se aclare. `WorkOrderRecord.acceptanceContract` lo devuelve. Los fakes de las pruebas previas llevan un guion aparte para las llamadas de contrato.
- PLT-040, PR 6/6, (B) API (`apps/api/src/work-orders.ts`, registrado en `app.ts`, dependencia `@jev/work-orders`): `POST /projects/:projectId/work-orders` (`createOrderWithGeneratedIntent`), `POST /projects/:projectId/orders/:orderId/tasks` (`createTask`) y `POST /projects/:projectId/orders/:orderId/reevaluate-blocked-tasks` (`reevaluateBlockedTasks`). Autenticación por sesión como el resto; autorización igual que `CREATE_ORDER` del plano de control: `authorizeProject(..., "project:write")` (ADMIN, o PROJECT_MANAGER/DEVELOPER miembro del proyecto; AUDITOR, CLIENT, sin membresía y otra organización: 403; sin sesión: 401). Autor y organización salen de la sesión; los campos desconocidos del cuerpo los descarta el esquema. Fallo seguro: sin `JEV_INTENT_MODEL` -> 503 `INTENT_MODEL_NOT_CONFIGURED`; sin tarifas CHF del modelo (`JEV_MODEL_PRICING_JSON`), `JEV_SECRET_ENCRYPTION_KEY` o `JEV_TENANT_NAMESPACE_SECRET` -> 503 antes de crear nada y sin llamar a ningún proveedor; el gateway real solo se construye si todo está configurado. Salida inválida del modelo -> 502; errores del gateway: solo el código. Tareas y reevaluación no usan el gateway ni gastan (funcionan sin modelo). Se rechaza `workType` `SYSTEM_INTAKE` y crear tareas en el pedido de admisión; el pedido debe ser del proyecto autorizado (404 si no).
- PLT-040, PR 6/6, tarea de admisión: el gateway exige una tarea existente del proyecto Y que el `orderId` de la petición coincida con el de la tarea (`t.order_id IS NOT DISTINCT FROM`), y `jev_create_task` exige un pedido. Solución sin migración ni cambios de permisos: `WorkOrderService.ensureIntakeTask(projectId)` crea de forma perezosa e idempotente UN pedido `work_type = 'SYSTEM_INTAKE'` por proyecto (objetivo marcado `[SYSTEM]`, IntentBrief de sistema con ambigüedad 0 y sin aclaración, por lo que nunca bloquea) y UNA tarea PLANNED R0 `[SYSTEM] Intake task ...` que solo ancla el coste; no ejecuta nada ni gasta por sí misma. `createOrderWithGeneratedIntent` acepta ahora `gatewayOrderId` opcional y lo envía al gateway. Concurrencia: `pg_try_advisory_lock` de sesión por sondeo (no retiene conexión mientras espera; prueba con 3 llamadas concurrentes). Requiere un repositorio en el proyecto (si no, 404 `REPOSITORY_NOT_FOUND`). Límite: el pedido de admisión aparece en los listados de pedidos del proyecto (marcado por `work_type`); ocultarlo en la web queda fuera.
- PLT-040, PR 6/6, worker: no aplica en este PR. El worker no registra handlers de dominio (STAGING_DEPLOY y WORKSPACE_RUN siguen sin registrar en `server.ts`) y generar el brief es una petición síncrona de la API con gasto, no un job; la reevaluación es explícita por la ruta de la API (guardar una versión del brief sigue sin llamarla automáticamente: decisión de PR 5 mantenida).
- PLT-040, PR 6/6, (C) riesgo mínimo R2 por ambigüedad alta (SPEC `high_ambiguity_intent`): cuando `createTask` bloquea por `AMBIGUOUS_INTENT` el riesgo es `max(pedido, R2)` con orden R0<R1<R2<R3<R4 (R0/R1/omitido -> R2; R3 y R4 se respetan); sin bloqueo no cambia. `jev_create_task` ya recibe el riesgo en la creación (0013), así que NO hay migración (no existe 0033). Pruebas de los cinco niveles en `ambiguity-block.test.ts`.
- PLT-040, PR 6/6, límites y estado: el generador REAL con proveedor sigue sin probarse (todas las pruebas usan gateway simulado; probarlo con el harness `accept:gateway` o con la ruta requiere autorización explícita del operador por el gasto de pago). El contrato solo se genera al crear el pedido (no hay ruta para generarlo después de aclarar un brief bloqueante). `CREATE_ORDER` del plano de control sigue creando pedidos sin IntentBrief (comportamiento previo, fuera de alcance). Con esto PLT-040 queda lista para que el operador la declare terminada; no se marca DONE sin su decisión.
- PLT-040, PR 6/6, verificación con el rol restringido `jev_runtime` (2026-11-19): `packages/work-orders/src/runtime-role.test.ts` y `apps/api/src/work-orders-runtime-role.test.ts` provisionan copias desechables del rol con los scripts REALES (`packages/db/security/provision-runtime-role.sql` y `deploy/staging/provision-runtime-grants.sql`; su ACL efectiva resulta idéntica) y ejecutan con un Pool conectado como ese rol (no superusuario) y gateway simulado: `ensureIntakeTask` (idempotente, concurrente con 6 llamadores, advisory lock de sesión, sin repositorio), pedido con IntentBrief y AcceptanceContract en una transacción (y reversión conjunta), `createTask` normal y bloqueada con riesgo mínimo R2, `reevaluateBlockedTasks` (no desbloquea / desbloquea / respeta bloqueos de otra causa), lectura de `orders.work_type`, SELECT/INSERT en `intent_briefs`/`acceptance_contracts`, y las rutas de la API con login incluido. Resultado: todo pasa sin cambios; NO hizo falta ningún grant ni migración (no existe 0033) ni cambiar `verify-db-topology.mjs`. Sin capacidades indebidas (probado): no inserta `intent_legacy` (ni TRUE ni FALSE) ni lo actualiza, no hace UPDATE/INSERT/DELETE en `tasks`, no borra ni trunca historiales, no hace UPDATE/DELETE/TRUNCATE en `intent_briefs`/`acceptance_contracts`; UPDATE en `orders` solo `status`.
- PLT-040, PR 6/6, tres correcciones: (1) `ensureIntakeTask` se colgaba al pedir otra conexión al pool mientras tenía el advisory lock; ahora todo ese trabajo va sobre la conexión del lock y, si el unlock falla, la conexión se destruye. (2) En proyectos con varios repositorios fallaba con `AMBIGUOUS_REPOSITORY_TARGET`; decisión: la tarea de admisión (solo ancla de coste) usa el primero (primario y luego `full_name`); las tareas de usuario no cambian. (3) La API creaba un Model Gateway por petición y el circuit breaker no acumulaba; ahora hay una instancia por app (un error de configuración no se cachea). Pruebas locales con PostgreSQL 18, sin red: `typecheck` PASS, `@jev/work-orders` 150 PASS y 1 omitida, `@jev/db` 28 PASS, `@jev/api` 77 PASS. `@jev/api` era intermitente porque sus ficheros comparten base y hacen `TRUNCATE task_state_history`; `apps/api/vitest.config.ts` los ejecuta ahora en serie (`fileParallelism: false`), verificado con tres ejecuciones simultáneas, cada una en base nueva, las tres 77 PASS. Las pruebas nuevas fallan sin el arreglo.
- CI, carrera de migraciones (sustituye a la tarea sugerida «Corregir carrera de migraciones en pruebas»): causa raíz, varios archivos de prueba de un mismo workspace llamaban a `migrate` a la vez sobre la misma base y sus transacciones DDL chocaban (`tuple concurrently updated`, `relation ... does not exist`, `already exists`, `pg_type_typname_nsp_index`), lo que hacía fallar `validate` de forma intermitente (PR #49 una vez, PR #52 en `ef2dd25` y `b5bc4ed`). Corrección en `packages/db/src/migrations.ts`: `migrate` toma `pg_advisory_lock(hashtextextended('jev:schema-migrations', 0))` en un cliente dedicado del pool, relee `schema_migrations` dentro del bloqueo, conserva checksum y orden, y siempre ejecuta `pg_advisory_unlock` y libera el cliente en `finally` (si el desbloqueo falla, destruye la conexión). Pruebas nuevas en `packages/db/src/migrations-concurrency.test.ts` (8 `migrate` concurrentes sobre una base vacía: cada versión una vez y esquema correcto; el bloqueo se libera tras una migración inválida). Evidencia: sin el bloqueo la prueba de concurrencia falla 12 de 12 ejecuciones; con él pasa 12 de 12. Tests de `@jev/db`, `@jev/api` y work-orders sobre base nueva y vacía en cada una de 12 ejecuciones: `db` y `api` 12/12. `packages/work-orders/vitest.config.ts` se conserva: sin él work-orders falla 10 de 12 en paralelo por `intent-clarify.test.ts` (`does not unblock a task released and re-blocked...`), por el `TRUNCATE task_state_history` de `afterAll` en otros archivos y no por la carrera de migraciones; con él, 12/12. `npm run check` exit 0 en 3 bases vacías; `CI=true JEV_DB_SMOKE=1 npm run smoke:restricted-runtime` PASS (32 migraciones); `python3 -B scripts/check-progress.py` PASS.
- PLT-040, aclaración y contrato de un pedido existente (rama `feat/plt-040-contrato-tras-aclarar`, base `bd4a2d6`; solo gateway falso): `POST /projects/:projectId/orders/:orderId/clarifications` (`clarifyOrderIntent`, `project:write`, respuestas de 1 a 10000 caracteres) genera UNA nueva versión del IntentBrief, la guarda aunque siga ambigua y audita al autor (`INTENT_CLARIFIED` en `audit_events`, sin guardar el texto). Auditoría (REQ-AUD-001/003), en la misma transacción: `ACCEPTANCE_CONTRACT_CREATED` solo al insertar un contrato nuevo (una generación compartida se atribuye a quien la inició) y `ORDER_CREATED` al crear un pedido con autor y `intentService` (no la orden de admisión; `createTask` y la re-evaluación no escriben evento desde estos servicios); 409 sin gastar si ya está claro (`INTENT_ALREADY_CLEAR`); no genera contrato ni desbloquea tareas. Contrato: `WorkOrderService.generateAcceptanceContractForOrder` y `POST /projects/:projectId/orders/:orderId/acceptance-contract` (`project:write`) generan el contrato del ÚLTIMO IntentBrief de un pedido existente; devuelven el guardado sin gastar, responden 409 sin llamar si el brief sigue ambiguo (`INTENT_NEEDS_CLARIFICATION`) o si cambia durante la generación (`INTENT_CHANGED`, no se guarda; esa llamada ya se ha pagado). Límites: la protección contra llamadas simultáneas (contrato compartido, segunda aclaración rechazada) es solo por proceso (comentarios `shortcut:`); entre procesos se guarda un solo resultado pero puede pagarse dos veces. No hay límite de gasto para aclaraciones repetidas (PLT-017). Verificación local: `@jev/work-orders` 157 pasadas y 1 omitida, `@jev/api` 84 pasadas, `npm run typecheck` correcto; sin CI ni proveedor real.
- PLT-040, PR 5, revisión de Greptile sobre `ef2dd25cc3dce47216a223416500ab25893b181e` (3/5, https://github.com/novo34/jev-platform/pull/52#issuecomment-7009088634): 4 hallazgos, dos P1 («Se pierde el bloqueo nuevo», «Desbloquea con una versión antigua») y dos P2 («El prompt recorta texto válido», «Las pruebas dependen del entorno»), todos reales y corregidos en el commit que añade esta línea. `reevaluateBlockedTasks` decide ahora por tarea en su propia transacción: toma `pg_advisory_xact_lock` por pedido (el mismo que `saveIntentBrief`, orden de bloqueos: primero el advisory, luego los bloqueos de fila de `jev_transition_task`), relee la ÚLTIMA versión y, tras la transición, comprueba que el último bloqueo sigue siendo el visto y si no revierte (el rol de ejecución no tiene UPDATE sobre `tasks`, así que no se usa `SELECT ... FOR UPDATE`; el bloqueo de proyecto de `jev_transition_task` serializa a los escritores). `buildClarifySegments` conserva el texto completo y añade el aviso de reintento una vez; las pruebas fijan `rounds = 1` y aíslan `JEV_INTENT_CLARIFY_ROUNDS`. El fallo de CI de `validate` en `ef2dd25` fue la carrera conocida de migraciones de `@jev/api` `persistence.test.ts` (reintento único).
- PLT-040, PR 5, corrección sobre `63eb163` (advertencia de Greptile «falta asegurar que el desbloqueo conserve siempre la causa de bloqueo más reciente»; atendida así): ventana real en `unblockTaskIfStillAmbiguous`. El «último bloqueo» se ordenaba por `task_state_history.created_at`, que por defecto era `NOW()` (inicio de la transacción) y no el orden de commit: una transacción Y que empezó antes pero tomó el bloqueo de proyecto después de que X bloqueara por `AMBIGUOUS_INTENT` y U liberara a READY podía reblocar por otra causa con `created_at` anterior, y el desbloqueo seguía viendo la ambigüedad como último bloqueo. Decisión: migración nueva `0032_task_history_commit_order.sql` (`ALTER TABLE task_state_history ALTER COLUMN created_at SET DEFAULT clock_timestamp()`); todos los escritores (el trigger `record_task_state_history`, desde `jev_create_task` y `jev_transition_task`) mantienen el bloqueo de proyecto hasta el commit, así que el orden por `created_at` coincide con el de commit. El trigger no fija `created_at`, y el trigger de inmutabilidad solo cubre UPDATE/DELETE. Defensa adicional: `unblockTaskIfStillAmbiguous` cuenta las filas de historial de la tarea antes de la transición y hace ROLLBACK si después no son exactamente +1. El migrador de staging la aplicará en el siguiente despliegue con copia previa. Reversible a mano: `ALTER TABLE task_state_history ALTER COLUMN created_at SET DEFAULT NOW()`. Pruebas: `packages/db/src/task-history-commit-order-migration.test.ts`, `persistence.test.ts` (lista de migraciones) y la prueba de concurrencia real con conexiones separadas en `packages/work-orders/src/intent-clarify.test.ts`, que FALLA con el default `NOW()` y PASA con `clock_timestamp()`. Local: work-orders 120/120 y db 26/26 12 de 12 veces en base nueva; `npm run check` exit 0; smoke restringido PASS (32 migraciones); `python3 -B scripts/check-progress.py` PASS.
- PLT-052, PR 6/6 (harness de aceptación de la caché). PR 5/6 fusionada en `7133ea4` ([PR #45](https://github.com/novo34/jev-platform/pull/45)). Ejecutado en local con PostgreSQL local de pruebas (`DATABASE_URL` a la base `jev_test`): `npm run check` con código de salida 0 (typecheck, vitest en todos los workspaces, build y 6 pruebas de navegador; `@jev/api` 59 pruebas en 11 archivos (28 nuevas de esta PR), `@jev/model-gateway` 218 y `@jev/db` 22); `CI=true JEV_DB_SMOKE=1 npm run smoke:restricted-runtime` PASS (30 migraciones verificadas); `python3 -B scripts/test-check-progress.py` y `python3 -B scripts/check-progress.py --base 7133ea431a11bbb3598dbafa3c49cc9b4a9edea8` (resultado en el commit de la PR). Pruebas nuevas: `apps/api/src/cache-acceptance.test.ts` (25: tope malformado, `0.11` y mayores rechazados, estimación mayor que el tope, tarifa ausente, proveedor sin credencial, dry-run con `fetch` envenenado, adaptadores simulados con escritura y luego lectura `PASS`, lectura cruzada entre tenants `FAIL`, parada dura por tope, no reintento y guardián de `fetch`, informe sin claves ni prompt) y `apps/api/src/cache-acceptance.gateway.test.ts` (3: `ModelGateway` y adaptadores reales con PostgreSQL y red simulada; 9 peticiones, TTL híbrido 1 h y 5 min, `cache_status` persistido, rechazo de caché de Anthropic sin segundo envío). Dry-run ejecutado sin red.
- PLT-052, PR 6/6, autorización del operador: el operador autorizó la prueba pagada con alcance de una sola ejecución, tres proveedores (Anthropic, OpenAI y DeepSeek), tope total CHF 0,10 y sin reintentos de pago, con las claves entregadas por formulario seguro, y solo después de fusionar esta PR. Esta PR no ejecuta ninguna llamada real; las ejecuciones autorizadas se hicieron después, una por proveedor (OpenAI, Anthropic y DeepSeek, las tres el 2026-11-18), y sus resultados constan en las entradas «resultado de la prueba real» más abajo (autorizaciones consumidas). Comando, variables y reglas en [PLT-052-CACHE-ACCEPTANCE.md](docs/PLT-052-CACHE-ACCEPTANCE.md).
- PLT-052, PR 6/6, decisiones donde el diseño era ambiguo (opción conservadora; detalle en [el diseño](docs/architecture/PLT-052-PROMPT-CACHING.md)): harness hermano en vez de ampliar `accept:gateway`; tres llamadas por proveedor (A, A y otro tenant); el segundo tenant es otro proyecto y tarea de la misma organización (las credenciales son por organización); un proveedor sin tarifas o sin credencial se salta con aviso; el reintento sin caché de la política queda anulado por un guardián de `fetch` (una petición de red por llamada) y un rechazo de caché detiene el escenario de ese proveedor; DeepSeek sin lectura es `INCONCLUSIVE`; peor caso sobre 2 bytes por token.
- PLT-052, PR 6/6, limitaciones conocidas: la PR 6/6 no hizo llamadas reales (las pruebas pagadas posteriores contrastaron el `usage` de OpenAI y de Anthropic; siguen sin contrastarse el formato real de los errores de Anthropic y el caso null/ausente de `input_tokens_details` de OpenAI); con `maxOutputTokens` 16 un modelo con razonamiento puede agotar la salida y devolver una respuesta sin texto ya pagada (configurable con `JEV_ACCEPT_CACHE_MAX_OUTPUT_TOKENS`); la estimación de peor caso es conservadora y no una factura; OpenAI no recibe marcas explícitas de caché (el adaptador es automático), así que su escritura es informativa; el tope de la cuenta de cada proveedor debe fijarse aparte (PLT-017 no existe).
- PLT-052, PR 6/6, higiene: sin llamadas de pago ni red a proveedores, sin claves (solo cadenas sintéticas en las pruebas), sin migraciones, sin `__pycache__` (validadores con `-B`). CI de GitHub y revisión de Greptile del head vigente: se registran en la PR (SHA y enlace) cuando existan.
- PLT-052, PR 6/6, revisión de Greptile sobre `c69e2fb7ab88f41eff79ca9b617707cd869a821b`: puntuación 4/5, dos hallazgos P2: «B puede repetir el tenant» y «El informe oculta consultas fallidas». Comentario resumen: https://github.com/novo34/jev-platform/pull/46#issuecomment-6985777996. Estado: corregidos en este commit, con pruebas escritas antes y fallando. (1) `deriveTenantNamespace` solo usa organización y proyecto, así que A y B con el mismo par compartían prefijo y `tenant_isolation` daba un falso FAIL tras pagar. La configuración se rechaza ahora antes de pagar y en dry-run (`CONFIG_INVALID`) si B coincide con A en organización y proyecto (ids sin distinguir mayúsculas; sin `JEV_ACCEPT_OTHER_ORGANIZATION_ID` se toma la de A) o si las tareas son iguales; otra organización con el mismo proyecto sí se acepta (el HMAC difiere). (2) Si `lookupCacheStatus` fallaba, el informe rellenaba `cache_status` con los tokens como si viniera de PostgreSQL. Cada llamada registra `cacheStatusSource` (`database`, `derived` sin consulta configurada, `unavailable` si la consulta falla o no hay fila (una fila con estado NULL, como DeepSeek, sigue siendo `database`); entonces `cacheStatus` es `null`), visible en el JSON y en el texto; `write_first_call`, `read_second_call` y `tenant_isolation` pasan a `INCONCLUSIVE` en vez de PASS cuando su llamada es `unavailable` (un FAIL por tokens se mantiene), el resultado global es `INCOMPLETE` y no se repite ninguna llamada de red. `max_tokens` por defecto (16) no cambia: pendiente de decisión del operador. CI sobre el head vigente: se consulta en la PR #46 (no se afirma aquí que haya pasado).
- PLT-052, estado de las PR y de la verificación (2026-11-18). Las 6 PR están escritas. Fusionadas 1/6 a 5/6: [#41](https://github.com/novo34/jev-platform/pull/41) `25b2add`, [#42](https://github.com/novo34/jev-platform/pull/42) `5e8caef`, [#43](https://github.com/novo34/jev-platform/pull/43) `7c867df`, [#44](https://github.com/novo34/jev-platform/pull/44) `a7acf1c` y [#45](https://github.com/novo34/jev-platform/pull/45) `7133ea4`. La 6/6 está en la [PR #46](https://github.com/novo34/jev-platform/pull/46): revisión de Greptile sobre `f21b7671be90add0468b873a3d906333cd1b3262` 5/5 sin hallazgos nuevos (https://github.com/novo34/jev-platform/pull/46#issuecomment-6985777996) y CI en verde sobre ese commit; fusionada después (d115789). La caché de OpenAI está verificada también con tráfico real (ver la entrada del resultado de la prueba real); Anthropic también se verificó con tráfico real (2026-11-18, ver su entrada de resultado); DeepSeek también se verificó con tráfico real (2026-11-18, ver su entrada de resultado). La evidencia de PLT-009 (issue #12, 13/10/2026: DeepSeek `deepseek-flash` 50 tokens, CHF 0,0000245, y OpenAI `gpt-4.1-nano` 13 tokens, CHF 0,0000019, ejecución local aportada por el operador) cubre llamadas normales, no la caché.
- PLT-052, intento de prueba pagada del 2026-11-18 (autorizada por el operador: tope CHF 0,10, sin reintentos de pago). Una ejecución con OpenAI (`gpt-6.1-terra`) falló en A-1 con HTTP 401: el `fetch` de Node no usaba el proxy porque faltaba `NODE_USE_ENV_PROXY=1` en este entorno cloud. Gasto real esperado 0 (el harness contó CHF 0,007442 como peor caso; no comprobado en el panel del proveedor). Se conserva como contexto: la prueba se repitió después con NODE_USE_ENV_PROXY=1 y pasó (entrada siguiente). Comprobación gratuita posterior, `GET /v1/models` con proxy y `NODE_USE_ENV_PROXY=1`: 200 y lista `gpt-6.1-terra`. La segunda ejecución NO se realizó (la denegó el clasificador de permisos del modo Auto). Sin datos de A-1, A-2 ni B-1. La clave de OpenAI quedó guardada como secreto de red del entorno «JEV Sistemas»; Anthropic no admite secreto de red (solo variable de entorno). La ejecución posterior con OpenAI sí se realizó y pasó (entrada siguiente); la autorización de esa ejecución está consumida. La ejecución con Anthropic la hizo después el operador en local (entrada del resultado de Anthropic). Guía en [PLT-052-CACHE-ACCEPTANCE.md](docs/PLT-052-CACHE-ACCEPTANCE.md).
- PLT-052, resultado de la prueba real de caché con OpenAI (2026-11-18): PASS. Una única ejecución, solo OpenAI `gpt-6.1-terra`, lanzada desde el hilo principal del coordinador tras la autorización directa del operador (el subagente quedó bloqueado por el clasificador de permisos del modo Auto), con `NODE_USE_ENV_PROXY=1` (necesario solo en el entorno cloud con proxy), tope CHF 0,10, sin reintentos de pago, `max_tokens` 128, harness `accept:cache` en `f05bc50` (código de `f21b767`). Las 7 comprobaciones dan PASS: write_first_call, read_second_call, tenant_isolation, usage_mapping, openai_usage_details_shape, read_saves_cost y no_paid_retry. Una llamada de red por llamada lógica, 0 reintentos bloqueados. Datos saneados: A-1 (cliente A): ordinarios 3, lectura 0, escritura 30m 1341, salida 5; `cache_status` WRITE (origen database); coste CHF 0,001432; ahorro CHF -0,000282; requestId `c646edec-e7d0-44ae-a31e-1346a8c4b3ba`. A-2 (A, mismo prefijo): ordinarios 3, lectura 1341, escritura 0, salida 5; PARTIAL (database); coste CHF 0,000080; ahorro CHF +0,001070; requestId `fe33f195-3992-4131-9206-4743b304a86f`. B-1 (otro cliente): ordinarios 3, lectura 0, escritura 30m 1346, salida 5; WRITE (database); coste CHF 0,001437; ahorro CHF -0,000283; requestId `c0e1a76f-16bf-4588-9682-3981cd720e75`. Aislamiento entre clientes confirmado (B no leyó la caché de A). Coste acumulado según el harness con las tarifas configuradas (NO es factura y no se comprobó en el panel de OpenAI): CHF 0,002949 frente al tope de 0,10; peor caso previo CHF 0,022326 (USD 0,026572 a 0,8402). Forma real del `usage` de OpenAI (solo tipos): `input_tokens`, `input_tokens_details` {`cached_tokens`, `cache_write_tokens`, `cache_write_tokens_details` {`ttl_30m_tokens`, `ttl_12h_tokens`}}, `output_tokens`, `output_tokens_details` {`reasoning_tokens`}, `total_tokens`; todos números (no se observó null ni ausente). Es decir, `cache_write_tokens_details` va ANIDADO dentro de `input_tokens_details`, una de las dos ubicaciones que acepta `mapOpenAIUsage`. El único aviso en stderr fue el experimental UNDICI-EHPA de Node (inocuo). El informe completo (JSON y texto) quedó solo en el scratchpad de la sesión, sin claves ni prompt, y no se versiona. En el momento de esta ejecución Anthropic y DeepSeek seguían sin verificar; ambos se verificaron después (entradas siguientes). Sigue sin verificar: el caso null frente a ausente en `input_tokens_details` de OpenAI; el coste real en el panel de OpenAI. PLT-052 NO se marca DONE (decisión del operador). Revisión de Greptile y CI de `f05bc50`: aún no conocidos; consultar la [PR #46](https://github.com/novo34/jev-platform/pull/46).
- PLT-052, resultado de la prueba real con Anthropic (2026-11-18, 20:50 hora local del operador): PASS. Una única ejecución, solo Anthropic `claude-sonnet-5-5`, hecha por el operador en su ordenador (Windows, base PostgreSQL local desechable, con el script `run-cache-test-anthropic.ps1` de esta sesión), tope CHF 0,10, sin reintentos de pago, `max_tokens` 128, TTL híbrido (1 h proyecto, 5 min tarea). Comprobaciones PASS: write_first_call, read_second_call, tenant_isolation, usage_mapping, ttl_attribution, read_saves_cost y no_paid_retry; NOT_RUN: anthropic_error_format (no hubo ningún error HTTP). Datos saneados: A-1 (cliente A): ordinarios 51, lectura 0, escritura 5m 328, escritura 1h 2327, salida 5; WRITE (origen database); coste CHF 0,008637; ahorro CHF -0,004048; requestId `0783d1a8-354e-4fa9-9f57-4b7e75a6377f`. A-2 (A, mismo prefijo): ordinarios 51, lectura 2655, escritura 0, salida 5; PARTIAL (database); coste CHF 0,000351; ahorro CHF +0,004238; requestId `a5c3b0b0-650a-4b45-bf50-9f005335e95e`. B-1 (otro cliente): ordinarios 51, lectura 0, escritura 5m 328, escritura 1h 2329, salida 5; WRITE (database); coste CHF 0,008644; ahorro CHF -0,004051; requestId `d4c32e95-4ea3-4823-9828-74ec1ac3cfc8`. Aislamiento entre clientes confirmado. Coste acumulado según el harness con las tarifas configuradas de Sonnet 5.5 verificadas el 2026-11-18 (NO es factura y no se comprobó en la consola de Anthropic): CHF 0,017632 frente al tope de 0,10; peor caso previo CHF 0,036367 (USD 0,043284 a 0,8402). Una llamada de red por llamada lógica, 0 reintentos bloqueados. Forma real del `usage` de Anthropic (solo tipos): `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `cache_creation` {`ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens`}, `output_tokens`, `output_tokens_details` {`thinking_tokens`}, `service_tier`, `inference_geo`, `speed`; todos números salvo los tres últimos, que son strings. Confirmado con la API real: `cache_control` explícito aceptado, TTL híbrido 1h/5m atribuido correctamente por TTL, aislamiento por tenant, mapeo de `usage` y ahorro positivo en la lectura. SIGUE SIN VERIFICAR: el formato real de los errores de caché de Anthropic y la heurística `isCacheAttributableError` (anthropic_error_format NOT_RUN: no hubo error HTTP); el caso null/ausente en `input_tokens_details` de OpenAI. El coste real en el panel de Anthropic sí coincidió: US$ 0,02 frente a CHF 0,0176 (unos US$ 0,021) del harness; el de OpenAI no se ha comprobado. PLT-052 NO se marca DONE ni cambia `last_completed` (decisión del operador). La autorización de esta ejecución está consumida. Informe completo no versionado.
- PLT-052, resultado de la prueba real de caché con DeepSeek (2026-11-18): PASS. Una única ejecución, solo DeepSeek `deepseek-flash`, lanzada desde el hilo principal del coordinador tras la autorización directa del operador, con la clave inyectada por el proxy del entorno y `NODE_USE_ENV_PROXY=1` (necesario solo en el entorno cloud), tope CHF 0,10, sin reintentos de pago, `max_tokens` 128. Global PASS; comprobaciones PASS: read_second_call, tenant_isolation, usage_mapping, read_saves_cost y no_paid_retry (DeepSeek no tiene comprobación de escritura). Datos saneados: A-1 (cliente A): ordinarios 1467, lectura 0, salida 55; `cache_status` vacío (DeepSeek no informa escritura, como está diseñado); coste CHF 0,000425; requestId `0e477d35-74c9-4b2b-9a8e-ec0e0befade3`. A-2 (A, mismo prefijo): ordinarios 187, LECTURA 1280, salida 30; PARTIAL; coste CHF 0,000084; ahorro CHF +0,000316; requestId `9866b91d-1ca5-41eb-8e97-20f1bd1d0ee2`. B-1 (otro cliente): ordinarios 1472, lectura 0, salida 56; sin estado; coste CHF 0,000427; requestId `4f34cb30-5fb9-4c41-84ba-39fb229da09d`. Sin lectura en B: aislamiento entre clientes consistente con `tenant_namespace` (una sola muestra; DeepSeek no documenta el aislamiento, riesgo aceptado por el operador). Coste acumulado según el harness con las tarifas de `deepseek-flash` a PUNTA verificadas el 2026-11-18 en https://api-docs.deepseek.com/quick_start/pricing (entrada miss 0,30 USD/M, hit 0,006, salida 1,20; el valle es la mitad; convertidas a 0,8402 CHF/USD; NO es factura): CHF 0,000937 frente al tope de 0,10; peor caso previo CHF 0,002873. Una llamada de red por llamada lógica, 0 reintentos bloqueados. Forma real del `usage` de DeepSeek (solo tipos, todos números): `prompt_tokens`, `completion_tokens`, `total_tokens`, `prompt_tokens_details` {`cached_tokens`}, `completion_tokens_details` {`reasoning_tokens`}, `prompt_cache_hit_tokens`, `prompt_cache_miss_tokens`. La lectura 1280 es múltiplo de 64. Estado: la caché de prompts está verificada con tráfico real en los TRES proveedores (OpenAI 2026-11-18 desde el entorno cloud, Anthropic 2026-11-18 ejecutada por el operador en su ordenador y DeepSeek 2026-11-18). SIGUE SIN VERIFICAR: el formato real de los errores de caché de Anthropic y `isCacheAttributableError` (anthropic_error_format NOT_RUN); el coste real en los paneles de OpenAI y DeepSeek; el caso null/ausente en `input_tokens_details` de OpenAI. PLT-052 NO se marca DONE ni cambia `last_completed` (decisión del operador). La autorización de esta ejecución está consumida. Informe completo no versionado.
- PLT-052, alcance de la aplicación desplegada: api, worker y web NO tienen forma de lanzar una llamada de modelo ni usan la caché; solo existen los harness de desarrollo `accept:gateway` y `accept:cache`, y el botón «probar» de /providers solo hace `GET /models`. La caché estará en uso real con los agentes (PLT-014).
- Despliegue de staging (2026-11-18): compose «JEV Staging» (JEV Platform / staging, id `I_hD49o9Au-JRXQNN5RYF`, https://jev.nuvurent.com) redesplegado a mano (17:01-17:05Z, un despliegue `OjC_OS2_0UMI4xcLYSoWo`, estado done) con main `7133ea4`, tras una copia lógica previa `pre-plt010-2026-11-18T17-00-56-101Z.sql.gz` (33.500 bytes) en el bucket R2 ya configurado (no restaurada ni descargada: integridad sin verificar). `/`, `/health` y `/ready` respondían 200 antes y después. Migraciones confirmadas por el operador: en el log del contenedor `jev-staging-es4gdq-migrator-1` vio la línea «2026-11-18T17:04:58.941Z Staging schema, runtime role, and initial admin provisioned» (dentro del despliegue 17:01-17:05Z), de modo que las migraciones `0029` y `0030` quedaron aplicadas (inferencia del código del migrator: el recuento 30 no se imprime). La API de Dokploy no permite consultar la BD. El proyecto de Dokploy «JEV Proyectos» (compose `jev-stg-demo`, demo de PLT-012) no se tocó y el repositorio no documenta por qué existe; no borrar sin decidirlo.
- Pendientes: el formato real de los errores de caché de Anthropic y `isCacheAttributableError` (anthropic_error_format NOT_RUN); el coste real en los paneles de OpenAI y DeepSeek (DeepSeek ya verificado con tráfico real, 2026-11-18); las migraciones de staging YA están confirmadas (ver la entrada del despliegue); `STAGING_DEPLOY` y `WORKSPACE_RUN` sin registrar en el worker; dependencias rotas de PLT-035 y PLT-038 en Foundation; preguntas abiertas de PLT-052 (frecuencia real, PLT-017, secreto del `tenant_namespace`, tarifa punta de DeepSeek). Siguiente tarea según el orden: PLT-040 (requiere autorización del operador).
- PLT-052, PR 5/6 (vistas de métricas de caché y alerta de prefijo inestable). PR 4/6 fusionada en `a7acf1c` ([PR #44](https://github.com/novo34/jev-platform/pull/44)). Ejecutado en local con PostgreSQL local de pruebas (`DATABASE_URL` a la base `jev_test`): `npm run check` con código de salida 0 (typecheck, vitest en todos los workspaces, build y 6 pruebas de navegador; `@jev/model-gateway` 216 pruebas en 9 archivos, `@jev/db` 22 pruebas en 5 archivos y 56 pruebas con 2 omitidas en `apps/api`); `CI=true JEV_DB_SMOKE=1 npm run smoke:restricted-runtime` PASS (10 writers, 30 migraciones verificadas, inventario de CHECK ampliado en `scripts/verify-db-topology.mjs`); `python3 -B scripts/test-check-progress.py` 4 pruebas OK; `python3 -B scripts/check-progress.py --base a7acf1cd4029544836e7f549151107fb19880894` (resultado en el commit de la PR). Pruebas nuevas: `packages/db/src/model-gateway-cache-metrics-migration.test.ts` (CHECK de la huella, vistas con `organization_id` en primera columna y no escribibles, rol restringido con la línea real de provisioning: SELECT solo en las tres vistas y ninguna escritura ni lectura directa de la tabla, migración aplicada en un esquema aislado sobre datos de `0029`); `packages/model-gateway/src/cache-metrics.test.ts` (dos organizaciones, ahorro positivo y negativo, tasa de acierto con 0 lecturas, estados mezclados, llamadas no estimables, filtros acotados, y 5 pruebas de la alerta de prefijo inestable); `apps/api/src/cache-metrics.test.ts` (401, 403 para no ADMIN, organización de la sesión, filtros inválidos).
- PLT-052, PR 5/6, decisiones donde el diseño era ambiguo (opción conservadora): migración `0030` (siguiente número libre), aditiva, sin `GRANT`; añade `prefix_tools_sha256` y `prefix_segment_refs` (nulos permitidos) a `model_provider_calls` para persistir la huella completa que `detectPrefixInstability` necesita, en lugar de un mapa en memoria que se perdería al reiniciar y no serviría con varias instancias; vistas `model_cache_metrics_by_call`, `_by_task` y `_by_project` con `security_barrier`, que agregan sobre la vista por llamada; las vistas no tienen RLS, el aislamiento es el `WHERE organization_id` obligatorio de `CacheMetricsReader` (la organización sale de la sesión, nunca de la petición); tasa de acierto = lectura / (lectura + escritura + entrada ordinaria), ponderada por tokens en los agregados y 0 sin entrada (como `cacheHitRate`); coste y ahorro agregados ignoran las llamadas no estimables y `calls_not_estimable` las cuenta, para que una suma parcial no pase por completa; las llamadas `FAILED`/`BLOCKED` cuentan en `calls_total` y en los estados con tokens 0; el `SELECT` de `jev_runtime` sobre las vistas se concede en `provision-runtime-role.sql` con un bloque protegido por `to_regclass` (las pruebas que provisionan sobre esquemas antiguos siguen funcionando) y hay que volver a ejecutar ese script tras desplegar `0030`; el endpoint es solo ADMIN, como `/providers`, porque expone gasto, y no se añade interfaz web; la alerta compara con la última llamada `SUCCESS` de la misma tarea y organización (leída de la vista), emite el `PROMPT_UNSTABLE_CONTENT` ya existente, y cualquier fallo de la consulta se ignora (nunca bloquea); no hay vistas por proveedor/modelo.
- PLT-052, PR 5/6, limitaciones conocidas: el rol de runtime conserva el `SELECT` de tabla completo de `GRANT SELECT ON ALL TABLES` (anterior a esta PR), así que el `SELECT` mínimo sobre las vistas es defensa en profundidad y no restringe la lectura de `model_provider_calls`; las vistas se calculan en cada consulta (sin materializar) sobre `idx_model_provider_calls_task`/`_project`, suficiente a escala actual; la alerta solo detecta cambios respecto a la última llamada con huella (las anteriores a `0030` o con `prompt` de texto no la tienen); llamadas concurrentes de la misma tarea pueden compararse con una huella anterior a otra en vuelo; las métricas no se probaron con respuestas reales de ningún proveedor (sin llamadas); sin interfaz web; el harness `accept:gateway` no se toca (PR 6/6).
- PLT-052, PR 5/6, higiene: sin llamadas de pago ni red a proveedores, sin secretos reales (credenciales de prueba sintéticas), migración aditiva y reversible a mano (`DROP VIEW` y `DROP COLUMN`), sin `__pycache__` (validadores con `-B`). CI de GitHub y revisión de Greptile del head vigente: consultar la PR (SHA y enlace) cuando existan.
- PLT-052, PR 5/6, revisión de Greptile sobre `4f576a3d53c735716f9167ec5f154fc35132a847`: puntuación 4/5, dos hallazgos (1 P1 y 1 P2): «Los ahorros desconocidos parecen completos» (P1) y «El filtro de tarea desaparece» (P2). Comentario resumen: https://github.com/novo34/jev-platform/pull/45#issuecomment-6985034370. Estado: corregidos en este commit, cada uno con pruebas escritas antes y fallando. (1) P1, `0030`: una llamada anterior a `0029` con coste pero sin coste sin caché ni ahorro se sumaba como 0 y `calls_not_estimable` no aumentaba. Las vistas por tarea y proyecto añaden `calls_without_cache_baseline` (llamadas `SUCCESS` sin coste sin caché o sin ahorro) y, si es mayor que 0, `cost_without_cache_chf` y `cache_savings_chf` son `NULL` (decisión conservadora: desconocido, no suma parcial); `cost_chf` sigue sumando los costes conocidos con `calls_not_estimable`; la tasa de acierto no cambia. `0030` no está fusionada ni desplegada (solo existe en esta rama; no hay otra rama que la contenga), por eso se edita sin añadir `0031`; un entorno local que ya la aplicó falla por checksum y debe recrearse. `CacheMetricsReader` y el endpoint exponen el contador y los dos campos como `string | null`. (2) P2: `byProject` ignoraba `taskId`; ahora el lector lo rechaza con `INVALID_REQUEST` y el endpoint responde 400 con mensaje claro (`/project?taskId=`); `byTask` y `byCall` ya aplicaban `projectId` y `taskId` a la vez (comprobado con pruebas de cada combinación). CI sobre el head vigente: se consulta en la PR #45 (no se afirma aquí que haya pasado).
- PLT-052, PR 3/6 (interruptor y fallo seguro). PR 2/6 fusionada en `5e8caef` ([PR #42](https://github.com/novo34/jev-platform/pull/42)). Ejecutado en local con PostgreSQL local de pruebas (`DATABASE_URL` a la base `jev_test`): `npm run check` con código de salida 0 (typecheck, vitest en los workspaces, build y 6 pruebas de navegador); `@jev/model-gateway` con 140 pruebas (37 nuevas: 21 en `cache-policy.test.ts` y el bloque nuevo de `model-gateway.test.ts`, más 2 existentes adaptadas para activar la política); `CI=true JEV_DB_SMOKE=1 npm run smoke:restricted-runtime` PASS (29 migraciones verificadas); `python3 -B scripts/test-check-progress.py` 4 pruebas OK; `python3 -B scripts/check-progress.py --base 5e8caef6c530b169590943b097f6fc086c909cd6` válido. Pruebas nuevas: `packages/model-gateway/src/cache-policy.test.ts` (interruptor ausente, `on`, `off` y valores inválidos; lista por proveedor; clasificación de errores atribuibles a la caché) y el bloque «cache switch and safe failure» de `model-gateway.test.ts` (DISABLED con `off` y fuera de lista; reintento único sin caché con ERROR y registro de ambos intentos y un solo `cost_events`; el segundo fallo se propaga; sin reintento ante 401, 429, 5xx, tiempo de espera ni un 400 ajeno a la caché; tope de intentos; precios ausentes bloquean con la caché `on` u `off`), todo con adaptadores simulados y sin red. Revisión de Greptile y CI: aún no hay revisión; se consultan en la PR para el head vigente (SHA revisado y enlace se anotan aquí cuando existan), porque el SHA propio no puede escribirse en su mismo commit.
- PLT-052, PR 3/6, revisión de Greptile sobre `2baaf62`: puntuación 4/5, tres hallazgos (1 P1 y 2 P2). Comentario resumen: https://github.com/novo34/jev-platform/pull/43#issuecomment-6978089403 (los enlaces a los hilos individuales no estaban disponibles; se remite al comentario). Estado: corregidos en este commit, cada uno con una prueba escrita antes y fallando. (1) P1, `gateway.ts`: con `maxRetries=1` un 400 de caché seguido de un 503 provocaba una tercera llamada; ahora, tras el intento sin caché, no hay más reintentos y el error se propaga (prueba con 503 y con tiempo de espera, nº exacto de llamadas); el circuit breaker se evalúa antes del primer intento y cuenta un fallo por destino, y el intento sin caché descuenta del tope de 8; la semántica documentada no cambia, se precisa en `docs/MODEL_GATEWAY.md` y `docs/architecture/PLT-052-PROMPT-CACHING.md`. (2) P2: un fallo del proveedor con la caché apagada o el proveedor fuera de lista se registra con `cache_status=DISABLED` y su motivo (`ERROR` conserva prioridad); con la caché activa y sin error de caché queda `NULL`, el diseño no fija otro valor. (3) P2, `model-gateway.test.ts`: la prueba del tope se reescribe para agotar los 8 intentos con 4 destinos, reintentos y dos rechazos de caché, y comprueba que no hay una novena llamada; con la mutación manual de devolver el intento al presupuesto la prueba falla (10 llamadas) y se revirtió. Verificación local: `npm run check`, smoke, `test-check-progress.py` y `check-progress.py --base 5e8caef6c530b169590943b097f6fc086c909cd6` (resultados en el commit). CI sobre el head vigente: se consulta en la PR #43.
- PLT-052, PR 3/6, limitaciones conocidas: ningún adaptador envía todavía marcas de caché (el adaptador Anthropic es la PR 4/6), así que el reintento sin caché solo se ejercita con adaptadores simulados `explicit`; la clasificación de «error atribuible a la caché» es heurística sobre el mensaje de un 400/422 (palabras `cache`, `breakpoint`, `ephemeral`, `ttl`) y puede necesitar ajuste con respuestas reales de Anthropic; con `off` el estado es siempre `DISABLED` aunque OpenAI/DeepSeek informen lecturas automáticas (siguen en las columnas de tokens y en el coste); la validación previa aún no exige tarifas de escritura por TTL; `MISS`, `BELOW_MINIMUM` y `UNSUPPORTED` siguen sin escribirse; sin migración nueva; los hashes de prefijo siguen en `NULL`.
- PLT-052, PR 3/6, higiene: sin llamadas de pago ni red a proveedores, sin secretos, sin migraciones ni cambios de `GRANT`, sin `__pycache__` (validadores con `-B`). El harness `accept:gateway` lee `JEV_PROMPT_CACHE` con la misma validación estricta (por defecto `off`).
- PLT-052, PR 4/6 (adaptador de Anthropic con caché explícita). PR 3/6 fusionada en `7c867df` ([PR #43](https://github.com/novo34/jev-platform/pull/43)). Ejecutado en local con PostgreSQL local de pruebas (`DATABASE_URL` a la base `jev_test`): `npm run check` con código de salida 0 (typecheck, vitest en todos los workspaces, build y 6 pruebas de navegador; `@jev/model-gateway` con 200 pruebas en 8 archivos); `CI=true JEV_DB_SMOKE=1 npm run smoke:restricted-runtime` PASS (29 migraciones verificadas); `python3 -B scripts/test-check-progress.py` y `python3 -B scripts/check-progress.py --base 7c867df0b68c835c8a3693c616cc90357debb99a` (resultado en el commit de la PR). Pruebas nuevas, todas con `fetch` simulado y sin red: `packages/model-gateway/src/anthropic-adapter.test.ts` (cabeceras `x-api-key` y `anthropic-version`; 3 breakpoints con TTL 1h antes que 5m; sin `cache_control` automático de nivel superior; sin breakpoints con la caché `off` o sin especificar; prompt de texto sin marcas; orden canónico determinista de `tools` y reglas; mínimos por modelo; mapeo de lectura y escritura 5m/1h; errores 400/401/403/404/413/429/500/504/529 y `Retry-After`; tiempo de espera; TTL configurables y validados) y el bloque «Anthropic adapter through the gateway» de `model-gateway.test.ts` (escritura y acierto con coste por TTL, hashes y `cache_status`; `BELOW_MINIMUM` y `MISS`; `off` sin `cache_control` ni tarifas de caché; `UNSUPPORTED`; `PRICING_REQUIRED` antes de llamar por cada tarifa que falte; `PROMPT_TOO_LARGE_FOR_TIER` en Haiku 5.5; 400 de caché con reintento único sin caché y 400 ajeno sin reintento; 429, 529, 500 y 503 reintentados; credencial ausente; forma de la petición; aislamiento por secreto de tenant; guardia que exige que todo `MODEL_PROVIDERS` esté en los `CHECK` de la BD). Fuentes de la documentación pública consultadas con `curl` el 2026-11-18 (solo texto, sin llamadas a ninguna API): `platform.claude.com/docs/en/build-with-claude/prompt-caching`, `.../api/errors`, `.../about-claude/models/overview` y `.../build-with-claude/thinking`. Revisión de Greptile y CI: aún no hay revisión; se consultan en la PR para el head vigente (SHA revisado y enlace se anotan aquí cuando existan), porque el SHA propio no puede escribirse en su mismo commit.
- PLT-052, PR 4/6, decisiones donde el diseño era ambiguo (opción conservadora; detalle en [el diseño](docs/architecture/PLT-052-PROMPT-CACHING.md)): `tools` como texto canónico dentro de `system`, no como parámetro `tools` de la API; `history` e `input` en un único mensaje `user`; `prompt` de texto con la caché `on` se envía sin marcas y queda `UNSUPPORTED`; el secreto del `tenant_namespace` se inyecta en `ModelGateway` (`JEV_TENANT_NAMESPACE_SECRET`, lo lee quien construye el gateway); `JEV_PROMPT_CACHE_PROJECT_TTL` y `JEV_PROMPT_CACHE_TASK_TTL` estrictos (`5m` o `1h`); `isCacheAttributableError` sin cambios, porque la documentación de errores no cita mensajes de caché concretos y la expresión actual cubre la ruta de campo que incluyen los de validación; hashes de prefijo en las filas `SUCCESS` con prompt segmentado, y la alerta de prefijo inestable entre llamadas queda para la PR 5/6.
- PLT-052, PR 4/6, revisión de Greptile sobre `9853fc0238c783d7d2869ea173cfa0cb477ba440`: puntuación 2/5, tres hallazgos P1 («Demasiadas marcas por tarea», «La planificación impide el respaldo», «Se aceptan tarifas incompletas»). Comentario resumen: https://github.com/novo34/jev-platform/pull/44#issuecomment-6978649943. Estado: corregidos en este commit, cada uno con una prueba escrita antes y fallando. (1) `adapters.ts`: solo se marca el último bloque de tarea (como proyecto e historial), máximo 3 marcas con varios `project`, `task_context` o `history` (prueba en `anthropic-adapter.test.ts` y en el gateway). (2) `gateway.ts`: un fallo de `plannedCacheTtls` registra el destino como `BLOCKED` (código del error, `INVALID_REQUEST`) sin llamar y continúa con el siguiente destino; sin más destinos se propaga `ALL_PROVIDERS_FAILED` (prueba Anthropic y OpenAI con un prompt solo `system`). (3) `pricing.ts`: `cacheWriteBilledAs: "input"` solo vale para DeepSeek y OpenAI anterior a 5.6 (versión no legible = excluido), en `missingRates` y en `estimate`; con Anthropic las tarifas de escritura por TTL son obligatorias y la petición queda `BLOCKED` con `PRICING_REQUIRED` antes de llamar (pruebas en `pricing.test.ts` y el gateway; el test existente de OpenAI usa ahora `gpt-5.5`). Documentación actualizada en `docs/MODEL_GATEWAY.md` y `docs/architecture/PLT-052-PROMPT-CACHING.md`. CI sobre el head vigente: se consulta en la PR #44.
- PLT-052, PR 4/6, limitaciones conocidas: ninguna llamada real a Anthropic (prohibida; la aceptación pagada es la PR 6/6 con autorización aparte y tope de CHF 0,10), así que el formato de la petición y de `usage` se contrastó con la documentación y no con la API; sin `thinking` ni `effort` en la petición, de modo que con un `maxOutputTokens` muy pequeño los modelos Claude 5.x pueden gastarlo en razonar y dejar la respuesta sin texto (`PROVIDER_RESPONSE_INVALID`); `anthropic-version` fijado en `2026-10-21` (valor de la documentación); el harness `accept:gateway` no se amplía (PR 6/6); `JEV_PROMPT_CACHE` sigue `off` por defecto; las vistas de métricas son la PR 5/6.
- PLT-052, PR 4/6, higiene: sin llamadas de pago ni red a proveedores, sin secretos reales (las credenciales de prueba son cadenas sintéticas), sin migraciones nuevas ni cambios de `GRANT` (la `0029` ya admitía `anthropic`), sin `__pycache__` (validadores con `-B`). La interfaz web lista ya a Anthropic como proveedor configurable.
- PLT-052, PR 2/6 (usage, precios y migración 0029). Ejecutado en local con PostgreSQL local de pruebas (`DATABASE_URL` a la base `jev_test`): `npm run check` con código de salida 0 (typecheck, 568 pruebas de vitest pasadas y 2 omitidas en los workspaces, build y 6 pruebas de navegador); en `@jev/model-gateway` 103 pruebas (nuevas: `usage.test.ts`, bloque de precios de caché en `pricing.test.ts`, mapeo por HTTP en `adapters.test.ts` y contabilidad de caché en `model-gateway.test.ts`); en `@jev/db` 17 pruebas, con `model-gateway-cache-migration.test.ts` (CHECK de proveedor con `anthropic`, CHECK de caché y grants con la línea real de `provision-runtime-role.sql`) y `persistence.test.ts` con `0029`; `CI=true JEV_DB_SMOKE=1 npm run smoke:restricted-runtime` PASS (10 writers, 29 migraciones, inventario de CHECK ampliado en `scripts/verify-db-topology.mjs`); `python3 -B scripts/test-check-progress.py` y `python3 -B scripts/check-progress.py --base 25b2add869eb6fab72bcda9faf96ca176c34147f` (resultado en el commit de la PR). El estado del CI de GitHub y la revisión de Greptile se consultan en la PR para el head vigente, porque el SHA propio no puede escribirse en el mismo commit.
- PLT-052, PR 2/6, revisión de Greptile: `record()` convertía un objeto de detalles presente pero malformado (array, cadena, número, booleano) en ausente, y el coste se daba por válido sin poder leer el reparto de caché. Corregido con `optionalRecord` en `packages/model-gateway/src/usage.ts`: ausente o `null` equivale a no informado (OpenAI y Anthropic serializan objetos anidados no informados como `null`), y un valor presente que no es un objeto se rechaza con `PROVIDER_RESPONSE_INVALID`. Aplica a `input_tokens_details` y `cache_write_tokens_details` (en las dos ubicaciones, también cuando la otra es válida) de OpenAI y a `cache_creation` de Anthropic; DeepSeek no tiene objetos de detalle y sus contadores ya se validaban. Pruebas nuevas en `usage.test.ts` (4, escritas antes de la corrección y fallando); `npm run check` con código de salida 0 con PostgreSQL local de pruebas (`DATABASE_URL` a la base `jev_test`). `adapters.ts` no usa `record()`.
- PLT-052, PR 2/6, revisiones de Greptile y CI por SHA (PR #42). Comentario resumen, que Greptile actualiza en el sitio: https://github.com/novo34/jev-platform/pull/42#issuecomment-6976180217. Sobre `8a20308f66caeab1b040a22ebc3d93539cf958d1`: 4/5 con un hallazgo P2 («Detalles inválidos se aceptan», `packages/model-gateway/src/usage.ts`, hilo https://github.com/novo34/jev-platform/pull/42#discussion_r4612587274), real, corregido en `e96c8b6` (entrada anterior) y con el hilo resuelto. Sobre `e96c8b68e6648d2ebb2d3dbf3553fd846ec5e67a`: 4/5 con un hallazgo P2 (la entrada del fix omitía este enlace y el SHA revisado), que se atiende en este commit; mismo comentario resumen. Comprobado: CI de GitHub sobre `8a20308` pasado (check_suite completado sin fallos). Pendiente: revisión de Greptile del commit que añade esta entrada y CI sobre el head vigente, que se consultan en la PR #42 porque el SHA propio no puede escribirse en su mismo commit; no hay otros hallazgos pendientes conocidos.
- PLT-052, PR 2/6, limitaciones conocidas: ningún adaptador marca caché y `anthropic` no está en `MODEL_PROVIDERS` (solo en los CHECK de la migración); `cache_status` solo toma `HIT`, `PARTIAL` o `WRITE` (el resto depende de las PR 3 y 4); `prefix_project_sha256` y `prefix_task_sha256` quedan en `NULL` hasta integrar el constructor en el gateway; el aislamiento por organización de las vistas es de la PR 5; el formato de la respuesta de OpenAI con TTL de escritura (`cache_write_tokens_details`) se aceptó en dos ubicaciones por no poder verificarse sin red a proveedores; la estimación previa de tamaño del prompt (2 bytes por token) es heurística. Cambio intencional: OpenAI y DeepSeek exigen `cacheReadPerMillionChf` (solo afecta al harness de desarrollo; docs de PLT-009 actualizadas).
- PLT-052, PR 2/6, higiene: sin llamadas de pago ni red a proveedores, sin secretos, sin cambios de `GRANT` (el `INSERT` de tabla de `jev_runtime` cubre las columnas nuevas), migración aditiva y reversible a mano, sin `__pycache__` (validadores con `-B`).
- PLT-052, PR 1/6: fusionada en `25b2add` ([PR #41](https://github.com/novo34/jev-platform/pull/41)). Se conserva su evidencia a continuación.
- PLT-052, PR 1/6 ([PR #41](https://github.com/novo34/jev-platform/pull/41)). Ejecutado en local sobre la rama, con PostgreSQL local de pruebas (`DATABASE_URL` a la base `jev_test`): `npm run check` con código de salida 0; `packages/model-gateway/src/prompt-builder.test.ts` con 20 pruebas pasadas (`npx vitest run`); `python3 -B scripts/test-check-progress.py` con 4 pruebas OK; `python3 scripts/check-progress.py --base 7705b7810973a78182309225a551ae2e9b749d70` válido. CI de GitHub: el job `validate` falló en `b86bb51` solo por PROGRESO.md (no cumplía AGENTS.md); este registro lo completa. El estado vigente del CI se consulta en la PR #41 para el head actual, porque el SHA propio no puede escribirse en el mismo commit.
- PLT-052, PR 1/6, revisión de Greptile de la PR #41. Se revisaron `b86bb51` y `f2f4856`, ambos con 4/5. Hilos cerrados con corrección: huecos de arrays y kinds heredados en el constructor (`174e118`) y `segmentRefs` ambiguos con `@` (`2733f2c`). El hallazgo sobre PROGRESO.md (`f2f4856`) se atiende en este commit. Enlace al resultado y SHA revisado: consultar la PR #41.
- PLT-052, PR 1/6, limitaciones conocidas: no está conectado a ModelGateway ni a los adaptadores; `detectPrefixInstability` es una función pura y el llamador guarda la huella; la detección de fecha y UUID es heurística; el formato de las cabeceras se define en esta PR porque el diseño no lo fija; el tenant debe ser un HMAC hexadecimal de 64 caracteres.
- PLT-052, PR 1/6, higiene: sin migraciones, sin llamadas de pago, sin secretos, sin lectura del entorno y sin `__pycache__` (los validadores se ejecutaron con `-B`).

- PLT-051, aceptación en JEV Staging (2026-11-17). El operador comprobó el despliegue de `f2f54c0` (main, que incluye `2d29785`) con Dokploy en Done. El correo de recuperación llegó desde `no-reply@notificaciones.nuvurent.com` (dominio verificado en Resend, sin seguimiento de enlaces, variables `JEV_STAGING_RESET_*` en Dokploy). El enlace permitió cambiar la contraseña y entrar con la nueva. Al reenviar el formulario con el mismo enlace, la web mostró «El enlace ya no es válido. Solicita otro desde el formulario de acceso.». Una sesión iniciada antes del cambio en otra pestaña pidió volver a entrar al recargar. Para la caducidad, con un enlace nuevo sin abrir, un UPDATE de `public.password_reset_tokens` en el contenedor postgres de staging adelantó `expires_at` solo de los tokens vigentes del usuario `00000000-0000-4000-8000-000000000002` (`UPDATE 1`), y al usar el enlace la web mostró el mismo mensaje de enlace no válido. No se copiaron enlaces ni credenciales a logs ni a la conversación. Observación de UX no bloqueante: la web no valida el enlace al abrirlo, muestra siempre el formulario y el rechazo llega al enviar (`apps/web/src/main.tsx:441-471`, `apps/api/src/password-recovery.ts:130-134`); no existe endpoint de comprobación sin consumo.
- PLT-051, [PR #30](https://github.com/novo34/jev-platform/pull/30). El [CI de `df7810d`](https://github.com/novo34/jev-platform/actions/runs/43897717852) falló en `validate`: la prueba de migraciones no listaba `0027`. Al reproducirlo con PostgreSQL 16 local aparecieron tres fallos más del gate de producción: el rol de CI no recibía EXECUTE sobre `jev_issue_password_reset` y `jev_consume_password_reset`, el inventario de CHECK no incluía `password_reset_tokens_token_hash_check` y el smoke esperaba ocho writers controlados. La corrección concede ambos writers en `packages/db/security/provision-runtime-role.sql`, fija el predicado exacto de la CHECK, actualiza el recuento a diez y aplica `0027` en la prueba ACL. En local pasaron `npm run check`, `smoke:restricted-runtime` (10 writers, 27 migraciones) y el smoke de desarrollo. La PR se fusionó con squash en `2d29785` desde el head `162df9c`, con [CI del head](https://github.com/novo34/jev-platform/actions/runs/43948435717) y [CI de main](https://github.com/novo34/jev-platform/actions/runs/43949674151) aprobados. La última revisión de CodeRabbit, sobre `162df9c`, no dejó hallazgos. La revisión automática de Codex no se completó por falta de cupo.
- PLT-051, CodeRabbit sobre `df7810d`. Se contrastaron cinco hallazgos con el código. Dos Major (permisos del rol de CI y recuento de writers) se corrigieron en `e5ccafc`; CodeRabbit marcó como resuelto el de la migración `0027`. Un Major confirmado: `limiter()` usaba un contador global, de modo que un cliente anónimo podía agotar la recuperación de todas las cuentas. Por decisión del operador, se sustituye por cubos por cuenta (organización y correo normalizado, 3 por minuto) y por token (5 por minuto). Los enlaces desconocidos o caducados se rechazan antes de scrypt, con un techo global secundario de 120 hashes por minuto que solo alcanza quien tiene un enlace vigente. No se limita por IP para no depender de la confianza en `X-Forwarded-For`. Los dos hallazgos Trivial se incorporaron como pruebas: límite de un minuto determinista y carrera entre `login` y restablecimiento. Las pruebas nuevas fallaron contra el limitador anterior y contra un `login` sin bloqueo, y pasaron con la corrección. En local pasaron `npm run check` y `smoke:restricted-runtime`.
- PLT-051, CodeRabbit sobre `23e7087`. Un hallazgo Minor confirmado: la prueba de inundación podía fallar con una base de datos lenta, porque las entregas pendientes llenaban el límite de concurrencia y la solicitud de la cuenta objetivo se descartaba. La prueba espera ahora a que el pool quede inactivo, y el límite de entregas pendientes pasa de 8 a 32 como protección secundaria. No se reprodujo el fallo de temporización en local; la prueba pasó tres veces seguidas, igual que `npm run check` y `smoke:restricted-runtime`. Los hilos de revisión anteriores quedaron respondidos y resueltos.
- PLT-051, CodeRabbit sobre `3a0def5`. Hallazgo confirmado: con las entregas pendientes en el tope, una solicitud legítima se descartaba igualmente pero consumía uno de los tres intentos por cuenta, así que tres reintentos durante la saturación bloqueaban la cuenta el resto del minuto. Ahora se comprueba primero el hueco y el intento solo se consume si la emisión arranca. `PasswordRecoveryOptions.maxPendingDeliveries` permite fijar el tope en pruebas. La prueba nueva retiene la única entrega con un bloqueo asesor, verifica tres solicitudes descartadas y comprueba que la cuarta, ya sin saturación, envía el correo. Falló por aserción con el orden anterior y pasó con la corrección. En local pasaron tres ejecuciones seguidas, `npm run check` y `smoke:restricted-runtime`.

- [PLT-050, PR #28](https://github.com/novo34/jev-platform/pull/28). CodeRabbit y los cuatro jobs del [CI final](https://github.com/novo34/jev-platform/actions/runs/43877821397) pasaron en `936e5bd7df907539705f8dbf6f9d638db27f5f49`; se resolvieron seis observaciones. El [CI de main](https://github.com/novo34/jev-platform/actions/runs/43879815373) pasó en `faceb121968a8557ba66c2a6d37ede25ead851c7`.
- Dokploy mostró Done para ese commit. El operador confirmó el 16 de noviembre de 2026 que la sesión siguió abierta al recargar y al volver del OAuth real de GitHub, y que logout seguido de recarga dejó visible el login. PostgreSQL de CI cubrió expiración, revocación, clientes Bearer y CSRF.

- PLT-050. El [CI de la primera revisión de PR #28](https://github.com/novo34/jev-platform/actions/runs/43872739376) pasó en `a25fb2428d44a1f59ac51797dc16d196fb3d203e`. Incluyó autenticación, caducidad, revocación y CSRF en PostgreSQL y recarga, retorno simulado de GitHub y cierre de sesión en Chromium. Los resultados de la revisión final y de staging constan arriba.

- Remediación de PLT-010 (2026-11-16). Tarea `9f62af00-2562-47b1-9237-6447e11447e7`,
  ciclo `4cb5efe7-4d07-49b4-a91d-700ca4c0738d`. Se verificó localmente la firma
  Ed25519 de `qa-v1` y PostgreSQL confirmó `VERIFIED` con el informe registrado.
- [PR de aceptación #4](https://github.com/novo34/SaSS_Workee/pull/4), head
  `a07e8fe5bf95f817035747ae32f59e0cd1e72082`. La revisión independiente dio PASS
  con dos hallazgos bajos o informativos. El artefacto nuevo contiene caracteres
  de reemplazo y su contenido se revisó manualmente. El [CI previo](https://github.com/novo34/SaSS_Workee/actions/runs/43855365316)
  pasó y el validador del workflow comprobó el artefacto histórico.
- JEV fusionó la PR tras aprobación exacta. GitHub confirmó al bot de staging y
  el commit `4b3085eca309fd66185a2c01d1284bce0c63e098` en main, con
  [CI posterior aprobado](https://github.com/novo34/SaSS_Workee/actions/runs/43865745283).
- El [CI de Platform](https://github.com/novo34/jev-platform/actions/runs/42411411797)
  cubre firmas inválidas y caducadas. En staging real se comprobó el flujo con
  informe válido. Las filas individuales de migración y el ledger de merge no
  se consultaron directamente.

- La revisión de CodeRabbit de PR #25 motivó regresiones automatizadas de
  estructura, credenciales, rutas Unicode y ascendencia de la base de la PR.
  [CodeRabbit revisó][continuity-rabbit] el SHA
  `59e07be15842b134ea748c816c22b202127a39a0` y señaló dos observaciones
  documentales, sobre el registro de evidencia y el alcance de CI. Ambas se
  atienden en esta actualización. La nueva revisión está pendiente al publicar
  el cambio. Consultar la PR para verificar el resultado del head vigente.

- Auditoría continua de Platform: desde el 17 de noviembre de 2026 la revisión
  automática de PR la hace Greptile, configurado en
  [.greptile/config.json](.greptile/config.json) con revisión al abrir y en cada
  push, sin aprobación automática ni reescritura de la descripción, y comentarios
  en español. La revisión de borradores se activa en el panel de Greptile.
  CodeRabbit dejó de usarse; sus revisiones anteriores siguen enlazadas como
  evidencia histórica. Comprobar el resultado de cada revisión en su PR y SHA.

- El [CI del head de PR #23][ci] y el [CI posterior a la integración][main-ci]
  terminaron con los cuatro jobs aprobados. Incluyen typecheck, build, regresión,
  PostgreSQL 16, rol restringido, navegador y verificación de staging desechable.
- La [revisión técnica independiente registrada][review] no reportó P0/P1/P2 en
  el candidato final. El resumen automatizado de Codex del último head seguía
  en `Running` al consultarlo el 7 de noviembre. El bot sí publicó un
  [recibo sin hallazgos importantes en un SHA anterior][bot-review].
- El [ensayo real][fixture] validó instalación, operaciones e idempotencia contra
  GitHub. PostgreSQL con GitHub simulado cubre los casos adversariales de OAuth,
  CSRF, aislamiento, revocación concurrente y aprobaciones obsoletas. El CI de
  ese repositorio de prueba se limitó a sintaxis PHP y al artefacto de aceptación.
- Continuidad: el validador pasó en modo local y con el checkout canónico de
  Foundation. Se probaron rechazos por sección/evidencia/acción inválida,
  credencial simulada, SHA incorrecto, salto de tarea, omisión de autorización
  y cambio material sin checkpoint.

## Pull requests y commits

- [Platform PR #23][pr] fusionada el 23 de octubre de 2026 con head
  `0f0c960a48f9dd5e0943ec6b95ef1e62c23853f0` y squash
  `f86aa98107527edb27dc837882f0a9fed82ed654`.
- [Foundation PR #23][foundation-pr] reconcilió el cierre en
  `209cf728d4aea9a71af52d948a33a4db309112ac`.
- [Platform PR #24][audit-pr], remediación fusionada con head
  `bf2cbad16c204856f1b1afe2cb3c1b1308994c58` y squash
  `a3449c46f23444c85a96e6e03bab2e5effc16a30`. Pasaron los cuatro jobs
  de [CI][audit-ci] y las revisiones de [Codex][audit-codex] y
  [CodeRabbit][audit-rabbit] finalizaron sin hallazgos pendientes.
  La validación de staging de octubre corresponde al alcance anterior.
- [Platform PR #25][continuity-pr], continuidad. Sus checks y revisión son la evidencia
  del SHA publicado para este cambio de mantenimiento.

## Problemas detectados

La [auditoría posterior al cierre][audit-report] reprodujo en la base integrada
un P1 de autenticidad de la verificación técnica para merge y un P2 de permisos
de escritura sobre identidad verificada y ledger de operaciones. Detectó también
el estado obsoleto del runbook. El resumen del bot de Codex para el head final de
PR #23 no contiene un recibo final. La revisión técnica independiente tiene
registro separado.

PLT-012 R4: la primera ejecución real (2026-11-17) terminó `FAILED`: el compose `jev-stg-demo` sirvió la revisión `7baa286`, pero `/health` daba 503 con `database: "error"`. Sus causas se corrigieron y la repetición terminó `READY` (ver «Problemas resueltos»).

## Problemas resueltos

PLT-012 cerrada. El motor llegó en las PRs #35, #36 y #38. La ejecución R4 repetida con el motor corregido terminó `READY` contra Dokploy v0.31.2: proyecto «JEV Proyectos / staging», compose `jev-stg-demo` (aplicación `jev-staging-demo`) en la revisión `7baa286`, publicada en https://demo.staging.nuvurent.com, con las seis etapas completas y `/health` en 200. El repositorio de prueba es público: `novo34/jev-staging-demo`. Evidencia: [PR #38](https://github.com/novo34/jev-platform/pull/38), [CI](https://github.com/novo34/jev-platform/actions/runs/44156914917) y [revisión](https://github.com/novo34/jev-platform/pull/38#issuecomment-6958190841). Limitaciones declaradas: el registro de despliegues está en la BD de control local, no en la de staging; el job `STAGING_DEPLOY` no está registrado en el worker (`server.ts`) y queda para una tarea posterior, por decisión del operador (opción 1). Recursos que permanecen en Dokploy: el compose `jev-stg-demo` y su volumen.

PLT-012 R4, hallazgos de la primera ejecución (`FAILED`), ya corregidos: (1) Dokploy guarda `appName` con un sufijo aleatorio (`jev-stg-demo-dotuoz`); el adaptador reconoce el compose por `name` y `appName` esperado más sufijo (commit `02610cb`, esta PR). (2) El rol runtime no se creaba: el init de `configs.content` usaba `:"DBNAME"` sin definir y solo corre con el volumen vacío. Corrección (commit `fix(PLT-012): aprovisionar el rol runtime en cada despliegue`): servicio one-shot idempotente `db-roles` antes de `migrate`, `seed` y `app`, healthcheck de `db` por TCP, sin init ni `configs.content`; `verifyDatabase` lo exige. Pruebas en `packages/staging/src/compose-template.test.ts` (incluido el SQL contra PostgreSQL real). Ver [diseño](docs/architecture/PLT-012-PERMANENT-STAGING.md#hallazgo-r4-rol-runtime-sin-crear-health-503).

PLT-010 filtró campos sensibles de las respuestas de GitHub, solicitó
`statuses: read` para observar estados y serializó la autorización para
proteger las mutaciones concurrentes. El README remite a este checkpoint.
[PR #24][audit-pr] añadió una atestación Ed25519 ligada al ciclo de
verificación y a la PR/SHA, endurece ACL y registros con las migraciones
0025/0026 y corrige el runbook.

## Trabajo pendiente

PLT-051 implementa solicitud y formulario, tokens de un solo uso, revocación transaccional y envío configurable con Resend. Está fusionado en `main` en `2d29785`. El operador configuró el dominio `notificaciones.nuvurent.com` en Resend, sin seguimiento de enlaces, y las variables `JEV_STAGING_RESET_*` en Dokploy. La aceptación en staging está comprobada (17 de noviembre de 2026). El cierre en Foundation está completado. Como mejora opcional de UX, validar el enlace de recuperación al abrirlo.

PLT-011 está cerrada. Quedan como tareas posteriores la activación de `WORKSPACE_RUN` en un servidor dedicado y, como mejora, fijar por digest las imágenes base de `deploy/staging/Dockerfile.*`.

PLT-012 está cerrada. Foundation fijó en su [PR #28](https://github.com/novo34/base-skills_klever/pull/28) el nuevo orden: PLT-052 → PLT-040 → PLT-041 → PLT-017 → PLT-042/PLT-014. Quedan como tareas posteriores registrar `STAGING_DEPLOY` en el worker (cableando `StagingJobDeps.integratedRevision` con `loadIntegratedRevision`), decidir el almacenamiento cifrado de la API key de Dokploy y, después, el caso de Espacore. PLT-052: la PR 1/6 (constructor determinista del prompt) está fusionada en `25b2add` ([PR #41](https://github.com/novo34/jev-platform/pull/41)). La PR 2/6 (usage, precios y migración 0029) está hecha en esta rama, pendiente de PR y fusión. La PR 3/6 (interruptor y fallo seguro) requiere autorización del operador (R3).

Foundation integró la prioridad en su [PR #24](https://github.com/novo34/base-skills_klever/pull/24). PLT-050 precede a PLT-051 y PLT-011. El candidato usa una cookie de sesión HttpOnly, validación de sesión existente y protección CSRF para escrituras. La aceptación en staging está comprobada. El [cierre de Foundation #25](https://github.com/novo34/base-skills_klever/pull/25) incluye caducidad forzada de una sesión de prueba en staging y retorno al formulario.

## Bloqueos y dependencias

El [CI de Foundation](https://github.com/novo34/base-skills_klever/actions/runs/43896184283) confirmó PLT-051 como NEXT_TASK. La recuperación por
correo requiere un proveedor de envío configurado para la prueba en staging.
El validador comprueba el formato de `last_completed.pr`, `last_completed.ci` y
`last_completed.review`. Los demás enlaces, incluidos los destinos Markdown
locales, se comprueban por separado. La reconciliación con Foundation y la vigencia
de la evidencia de GitHub se comprueban al preparar el handoff y al reanudarlo.

## Decisiones y autorizaciones

El modo `single_operator` se autorizó para el ensayo del 23 de octubre con
verificación técnica independiente, aprobación humana exacta y protección
de rama. Su alcance está en el [runbook](docs/GITHUB_APP.md#merge-policy).
El backlog sigue siendo la autoridad. El cambio de continuidad reutiliza
NEXT_TASK, CI y los registros de decisiones y evidencias existentes. Se tramita
como mantenimiento de repositorio porque PR #23 ya se fusionó y su integración
quedó cerrada en Foundation. PR #24 conserva el cambio del runbook
junto con las correcciones que documenta. La base de #25 incluye la integración
autorizada de #24.

El 18 de noviembre de 2026 el operador autorizó la PR 6/6 de PLT-052 (harness de aceptación de la caché) y la ejecución de la prueba pagada con este alcance: una sola ejecución, tres proveedores (Anthropic Sonnet 5.5, OpenAI `gpt-6.1-terra` y DeepSeek), tope total CHF 0,10 y sin reintentos de pago. La ejecución real se hace aparte, después de fusionar la PR 6/6, con las claves entregadas por formulario seguro; nunca por chat ni en el repositorio.

El 17 de noviembre de 2026 el operador decidió dejar CodeRabbit y usar Greptile como revisor automático. Greptile se limitó en GitHub a los repositorios de JEV y se desactivó el uso de datos para entrenamiento. El operador autorizó fusionar la PR #30.

El 17 de noviembre de 2026 el operador autorizó iniciar PLT-011 y fusionar la PR #33.

El 17 de noviembre de 2026 el operador autorizó fusionar la PR #34 y la PR #27 de Foundation, e iniciar PLT-012.

El 17 de noviembre de 2026 el operador decidió, en la fase de investigación previa al desarrollo, adelantar en el roadmap la caché de prompts del Model Gateway y la Fase 10 (Context Runtime con Context Packs acotados) por el coste de tokens, y documentar las mejoras detectadas ([ROADMAP](docs/product-specs/ROADMAP.md#prioridad-de-ejecución-ajustada-2026-11-17), [mejoras](docs/architecture/MEJORAS-PRE-DESARROLLO-2026-11.md)). Orden: PLT-052 (caché de prompts y adaptador Anthropic) → PLT-040 y PLT-041 (Fase 10) → PLT-017 (guard de presupuesto mínimo) → PLT-042 (Fase 12) y PLT-014 (Fase 20). Reflejado en Foundation (novo34/base-skills_klever#28, merge b50843d); la tarea en curso PLT-012 ya está cerrada (Foundation #29). NEXT_TASK manda. PLT-009: Aceptación con llamadas de pago reales confirmada por el operador el 2026-11-17 (estado DONE). Ejecución del 2026-10-13 con el harness de desarrollo `npm run accept:gateway -w @jev/api` sobre `main` local en `4da1e99` (`maxOutputTokens=16`, `maxRetries=0`, sin fallback, organización de desarrollo local): DeepSeek `deepseek-flash` (request `3d714fb4-3801-4dfe-be7c-305245c1a8e2`, 1 intento, tokens 34/16/50, coste estimado CHF 0.0000245) y OpenAI `gpt-4.1-nano` (request `f76632ed-cbc6-4bd0-876b-19c97ef95b46`, 1 intento, tokens 11/2/13, coste estimado CHF 0.0000019), ambos SUCCESS con llamada y coste persistidos en PostgreSQL. Los importes CHF son estimaciones con precios configurados, no facturas. Evidencia: [issue #12](https://github.com/novo34/jev-platform/issues/12) ([comentario del 2026-10-13](https://github.com/novo34/jev-platform/issues/12#issuecomment-6152023926); cerrado como completado por el operador el 2026-10-22); CI de integración del gateway: [run 38158880609](https://github.com/novo34/jev-platform/actions/runs/38158880609) (2026-10-11, merge de PR #9 en `6f4b822`, SUCCESS); CI posterior: [run 39810983854](https://github.com/novo34/jev-platform/actions/runs/39810983854) (2026-10-22, head de PR #22 `805c57b`, validate, staging-runtime-smoke, staging-compose y staging-image-build SUCCESS). Ejecución aportada por el operador, no re-ejecutada en esta revisión.

El 17 de noviembre de 2026 el operador decidió para PLT-011 (ver [diseño](docs/architecture/PLT-011-WORKSPACE-ENGINE.md)): (1) el ejecutor se prueba con Docker real en el CI de GitHub y no se activa en JEV Staging; su activación en un servidor o VM dedicado es posterior; (2) el ejecutor clona fuera del contenedor, que tiene red solo durante `npm ci` y después `--network none`; (3) límites por defecto de 1 CPU, 2 GB de RAM, 256 procesos, 15 min por comando y 60 min por tarea; (4) sin retención: el workspace se destruye siempre al terminar.

El 17 de noviembre de 2026 el operador decidió para PLT-012 (ver [diseño](docs/architecture/PLT-012-PERMANENT-STAGING.md)): (1) alcance por fases: primero el motor probado en CI con un Dokploy simulado y después, como paso aparte aprobado (R4), el staging real del primer caso (proyecto de prueba mínimo `novo34/jev-staging-demo`, decisión posterior del operador; Espacore queda para después), con cuya evidencia se cierra PLT-012; (2) proveedor: API de Dokploy detrás del contrato neutral de FND-026, con la API exacta verificada contra la instancia antes del paso real; (3) un contenedor PostgreSQL propio por proyecto con volumen propio y roles owner/runtime separados, sin credenciales ni datos de producción; (4) nueva operación GitHub controlada que integra la rama de la tarea en `staging_branch` con las guardas de PLT-010. Los valores por defecto (dominio, API key cifrada, migraciones con copia previa, seeds sintéticos, E2E mínimo) quedan pendientes de confirmar antes del paso real.

El 17 de noviembre de 2026 el operador autorizó cerrar PLT-012 en Platform y decidió que el job `STAGING_DEPLOY` quede sin registrar en el worker hasta una tarea posterior (opción 1). El 18 de noviembre de 2026 el operador aprobó el diseño de PLT-052 ([documento](docs/architecture/PLT-052-PROMPT-CACHING.md)); la implementación se autoriza PR a PR (R3). La PR 1/6 está fusionada en la PR #41 (`25b2add`) y la PR 2/6 (usage, precios y migración 0029) está fusionada en la PR #42 (`5e8caef`); la PR 3/6 (interruptor y fallo seguro) la autorizó el operador el 2026-11-18; la PR 4/6 está pendiente de autorización (R3). Siguen abiertas la frecuencia real de llamadas, el impacto en PLT-017, el secreto del `tenant_namespace` y la tarifa punta de DeepSeek. El criterio 7 se corrigió en Foundation (rama `claude/wonderful-franklin-jo4edb`, commit `2849c5f`); su [PR #30](https://github.com/novo34/base-skills_klever/pull/30) está abierta, pendiente de CI y fusión.

El 19 de noviembre de 2026 el operador autorizó iniciar PLT-040 (Adaptive intent and acceptance runtime, P0) con una primera PR solo de almacenamiento (migración, tipos, validación contra los esquemas de Foundation y servicio de persistencia y lectura), sin bloqueo por ambigüedad (PR 2), sin integración con el flujo de órdenes (PR 3) y sin rutas HTTP, con las cuatro decisiones recomendadas registradas en Pruebas y evidencias. El operador aceptó PLT-052 como terminada el 18 de noviembre de 2026; su marca DONE en el backlog de Foundation quedó fusionada en la PR novo34/base-skills_klever#31 (commit `73f6618`, 2026-11-19), tras lo cual el control de desarrollo de Foundation da PLT-040 como siguiente tarea y PLT-040 puede avanzar.

El 19 de noviembre de 2026 el operador decidió: «a partir de ahora, si todo está correcto (CI en verde, sin hilos abiertos de Greptile ni hallazgos de seguridad pendientes, sin conflictos), el agente fusiona los PR directamente; pasos R4, gastos de pago y hallazgos de seguridad siguen requiriendo decisión del operador». Además pidió que JEV sea lo más autónomo posible y que no se le pregunte: ante una duda de diseño el agente decide con la opción conservadora y la documenta aquí (PLT-040 PR 4: generación automática del IntentBrief, sin llamadas reales).

## Higiene del repositorio

El alcance de continuidad abarca el validador, su única llamada desde el CI,
instrucciones y documentación. No añade dependencias al producto. La búsqueda
de equivalentes incluyó Platform y las skills canónicas 29, 57, 58, 91 y 92.
El validador reutiliza NEXT_TASK y aplica un escaneo limitado a patrones comunes
de credenciales. Se conserva la revisión histórica de higiene de PLT-010 en el
[runbook](docs/GITHUB_APP.md#technical-checks-and-hygiene). Las referencias
dinámicas requieren inspección de sus consumidores antes de proponer borrados.
`.claude/agents/` define dos agentes de Claude Code: `lector-proyecto` (solo lectura) y `escritor-codigo`; no forman parte del producto.

2026-12-24, corrección de dependencias vulnerables: vite 7.3.7 a 7.3.8, zod
4.1.12 a 4.6.7, fast-uri 4.2.2/3.1.8 a 4.2.4/3.1.9 y semver 6.3.1/7.8.5 a
6.3.2/7.8.6. `npm audit` (raíz y `scripts/`) queda en 0. En local con
PostgreSQL 18: `npm ci`, typecheck, build, build web y navegador GitHub (6/6)
correctos. Vitest: db 28, auth 5, projects 9, model-gateway 218, work-orders 119
(1 omitida), control 133 (más 25 de node:test), queue 6, workspace 56
(2 omitidas, Docker), staging 122, api 64, worker 55. En paralelo fallaron por
tiempo de espera un hook de `migrations-concurrency` (db) y una prueba de SQL de
roles (staging); repetidas en aislado, ambas suites pasan. NOT_RUN: CI, pruebas
con Docker real y smoke del runtime restringido.

2026-12-24, staging: el operador decidió conservar como único JEV Staging el de su servidor doméstico,
https://jev.iare.io (Dokploy, detrás de un túnel de Cloudflare), y retirar el de Hostinger,
https://jev.nuvurent.com, que todavía está encendido. Desplegado en jev.iare.io ese día tras #57
(`bd4a2d6`): desde fuera `/api/health` y `/api/ready` responden 200, `/api/auth/me` 401 y las rutas de
órdenes de PLT-040 responden (400 por validación con cuerpo vacío). El migrador terminó con código 0, lo
que implica aplicadas las 32 migraciones (inferido; la base no se consultó). El SHA se infiere del
despliegue tras la fusión y del comportamiento; no se leyó en el servidor. El operador confirmó que
`JEV_STAGING_RESET_ORIGIN` y `JEV_STAGING_GITHUB_CALLBACK_URL` apuntan a jev.iare.io. Pendiente:
desplegar y comprobar la redirección de HTTP a HTTPS antes de introducir claves o contraseñas
(implementada en `deploy/staging/nginx.conf` según `Cf-Visitor`, rama `fix/staging-https`, sin desplegar;
`http://jev.iare.io` daba 200 sin redirigir), confirmar las URL en la propia GitHub App, login real, correo de
recuperación real, pasar `JEV_INTENT_MODEL` a la API en `docker-compose.staging.yml` (hoy no se pasa y la
generación automática queda inactiva), y comparar datos, hacer copia y parar solo el JEV Staging de
Hostinger. Su VPS aloja también https://demo.staging.nuvurent.com (responde 200 ese día) y el Dokploy que
consulta `.github/workflows/dokploy-readonly-check.yml`: no se para el servidor.

2026-12-24, resuelto: `/api/*` en staging devolvía 502 con la API sana porque `web` está en `app` y en la
red compartida `dokploy-network`, donde otra aplicación del servidor (tempcheck) publica también el alias
`api`, y nginx resolvió ese contenedor ajeno. Esa dirección rechazaba la conexión en el puerto 3001 en
todos los intentos observados: no hay evidencia de credenciales enviadas a otra aplicación. El servicio
`api` añade en `app` el alias `jev-staging-api`, que usa nginx, y el smoke de CI comprueba `/api/ready` a
través del proxy.

2026-12-24, configuración de staging: el Compose pasa a la API
`JEV_INTENT_MODEL`, `JEV_MODEL_PRICING_JSON` y `JEV_TENANT_NAMESPACE_SECRET`,
vacías por defecto (generación desactivada, sin gasto); un callback de GitHub
que no es URL ahora da `GITHUB_INVALID_CONFIGURATION` en vez de `TypeError`, y el
valor ficticio del CI usa `jev.iare.io`. Sin despliegue ni llamadas a proveedores.

## Siguiente paso exacto

PLT-031: revisión independiente, abrir su PR, comprobar el CI y la revisión de su SHA y fusionarla si procede. No cambia `next_task`.

PLT-032 está fusionada en `main` (`8d01e92`, PR #76); al desplegarla, seguir lo indicado en su registro de sesión.

PLT-015 (`a08b5ce`) y PLT-030 (`1066448`) están fusionadas. Fijar límites CHF antes de activar cualquiera de los dos runners, cuya prueba real requiere autorización del operador por el gasto. La prueba real de los generadores con proveedor también. Lo siguiente sobre PLT-052 se conserva a continuación.

PLT-042 está DONE en Foundation (`0cca18a`). En PLT-014 las tres piezas están fusionadas (`e4fd1cf`): falta la prueba real con una tarea de bajo riesgo, que requiere autorización del operador por el gasto y un presupuesto CHF. La prueba real de los generadores con proveedor requiere la misma autorización. Lo siguiente sobre PLT-052 se conserva a continuación.

PLT-052 (caché de prompts del Model Gateway con un adaptador Anthropic con caché desde el primer día), diseño aprobado el 2026-11-18; PR 1/6 fusionada en `25b2add` ([PR #41](https://github.com/novo34/jev-platform/pull/41)); PR 2/6 fusionada en `5e8caef` ([PR #42](https://github.com/novo34/jev-platform/pull/42)); PR 3/6 fusionada en `7c867df` ([PR #43](https://github.com/novo34/jev-platform/pull/43)); PR 4/6 en `a7acf1c` ([PR #44](https://github.com/novo34/jev-platform/pull/44)); PR 5/6 en `7133ea4` ([PR #45](https://github.com/novo34/jev-platform/pull/45)); PR 6/6 fusionada en `d115789` ([PR #46](https://github.com/novo34/jev-platform/pull/46)); las 6 PR están fusionadas:

1. HECHO: PR 1/6 fusionada (PR #41, `25b2add`).
2. HECHO: PR 2/6 a PR 5/6 fusionadas (PR #42 a #45, la 5/6 en `7133ea4`). HECHO: PR 6/6 (harness de aceptación de la caché) fusionada en `d115789` (PR #46). HECHO: pruebas pagadas reales con OpenAI, Anthropic y DeepSeek (PASS, 2026-11-18). Queda, solo si el operador lo decide, la comprobación de errores de caché de Anthropic. Las claves se guardan en la base local con `ProviderCredentialStore` y se ejecuta el comando de [PLT-052-CACHE-ACCEPTANCE.md](docs/PLT-052-CACHE-ACCEPTANCE.md). Antes de configurar precios reales hay que anotar el tipo de cambio y la fecha usados. PLT-052 NO se marca DONE (decisión del operador). Las preguntas abiertas (frecuencia real de llamadas, impacto en PLT-017 y tarifa punta de DeepSeek) no se deciden sin el operador.
3. La PR de Foundation con la corrección del criterio 7 ([PR #30](https://github.com/novo34/base-skills_klever/pull/30)) está abierta, pendiente de CI y fusión.
4. Después de PLT-052, el orden decidido por el operador el 2026-11-17 es PLT-040 y PLT-041 (Fase 10, Context Runtime), PLT-017 (guard de presupuesto mínimo) y solo entonces PLT-042 (Fase 12) y PLT-014 (Fase 20). Está reflejado en Foundation (novo34/base-skills_klever#28). Antes de iniciar cada una, confirmar NEXT_TASK y la autorización del operador.

Historial de PLT-012 (cerrada; diseño en [docs/architecture/PLT-012-PERMANENT-STAGING.md](docs/architecture/PLT-012-PERMANENT-STAGING.md)):

1. HECHO: diseño y decisiones del operador del 2026-11-17.
2. HECHO: operación GitHub `GITHUB_INTEGRATE_STAGING` (migración 0028, solo amplía la lista del trigger del ledger).
3. HECHO: adaptador Dokploy + plantilla de Compose en `packages/staging` (`@jev/staging`), probado con un Dokploy simulado; la API se verificó en solo lectura contra Dokploy v0.31.2 (queda `VERIFY-R4` solo lo no verificado) (ver [diseño](docs/architecture/PLT-012-PERMANENT-STAGING.md#implementación-del-adaptador)).
4. HECHO (commit `feat(PLT-012): orquestador de staging, deployments controlados y job STAGING_DEPLOY`): orquestador en `packages/staging` (evidencia saneada por etapa, `READY` solo con las seis etapas), `PgDeploymentRegistry` sobre `jev_create_environment`/`jev_create_deployment`/`jev_set_deployment_status` (wrapper `createEnvironment` en `@jev/db`, sin migraciones ni permisos nuevos) y job `STAGING_DEPLOY` en `apps/worker/src/staging-job.ts`, no registrado en `server.ts`. La API key de Dokploy se inyecta y no va en la BD; su almacenamiento cifrado se decide en la activación (ver [diseño](docs/architecture/PLT-012-PERMANENT-STAGING.md#implementación-del-orquestador)).
4b. HECHO (commit `fix(PLT-012): desplegar staging desde el SHA exacto registrado`): el Compose construye desde `https://github.com/<repo>.git#<sha40>` (no la rama), `appImage` exige digest, `JEV_STAGING_REVISION` en el Compose, el health/E2E comprueba la revisión (distinta: `FAILED`; no informada: «no verificable», VERIFY-R4) y el job exige que `revision` coincida con el `sha` de `GITHUB_INTEGRATE_STAGING` en el ledger (solo SELECT). Ver [diseño](docs/architecture/PLT-012-PERMANENT-STAGING.md#integridad-de-la-revisión-desplegada). Al activar el job, `StagingJobDeps.integratedRevision` debe cablearse con `loadIntegratedRevision(pool, ids)`.
4c. HECHO (commit `fix(PLT-012): atender la revisión de Greptile (revisión integrada, propiedad, E2E degradado y reserva)`): 4 hallazgos de Greptile sobre `2150435` (https://github.com/novo34/jev-platform/pull/35#issuecomment-6951991817), todos reales. (P1) un 204 de la Merges API registraba `headSha` aunque no fuera la punta de `staging_branch`: ahora registra la punta actual (`headSha` aparte). (P1) el Compose se reutilizaba solo por `appName`: ahora lleva `JEV_STAGING_OWNER=<proyecto>:<repositorio>` y se rechaza con `staging_resource_owned_by_other_project` antes de escribir (también si otro compose del entorno sirve el host); `ProjectRegistryService.register` rechaza un `staging_url` repetido (`STAGING_URL_IN_USE`, sin migración). (P1) `runOnlineE2E` descartaba `degraded`: ahora lo conserva con evidencia por ruta y da `BLOCKED`. (P2) dos ejecuciones sobre el mismo staging podían pisarse: `PgDeploymentRegistry` toma un `pg_try_advisory_lock` de sesión hasta `finish` y la segunda termina `BLOCKED` `staging_busy` sin tocar Dokploy. Sin migraciones ni permisos nuevos. Ver [diseño](docs/architecture/PLT-012-PERMANENT-STAGING.md#revisión-de-greptile-de-la-pr-35-sobre-2150435). Segunda ronda de Greptile sobre `03a4473` (2 hallazgos, ambos reales), corregida en `fix(PLT-012): reutilizar la conexión reservada y ordenar los bloqueos de registro`: (P1) `PgDeploymentRegistry.begin` pedía otra conexión al pool además de la del bloqueo (con `max: 1` se colgaba): ahora la conexión reservada sirve a `ensureStagingEnvironment`, `createDeployment` y `setDeploymentStatuses` (los escritores de `@jev/db` aceptan `Queryable`, `Pool` o `PoolClient`, mismo SQL) y se libera en `finish`; prueba con pool `max: 1`. (P2) `register` bloqueaba los hosts en el orden recibido y A/B con B/A daba `40P01`: ahora se deduplican y ordenan antes de bloquear; prueba con registros concurrentes. Sin migraciones ni permisos nuevos. Pendiente: revisión de Greptile del nuevo commit.
5. HECHO: pruebas de CI (Dokploy simulado, PostgreSQL efímero, GitHub simulado) y PR #38 fusionada con Greptile revisado.
6. HECHO: paso real R4 con `novo34/jev-staging-demo` en `READY` (revisión `7baa286`, https://demo.staging.nuvurent.com, seis etapas, `/health` 200). La primera ejecución `FAILED` se corrigió (sufijo de `appName` y rol runtime con `db-roles`). Espacore queda para después.

Historial de PLT-011 (cerrada):

1. HECHO (`e3ebb6b`): robustez del worker (una tarea en vuelo, timeout y recuperación de jobs `RUNNING` sin latido).
2. HECHO (`2595b3b`): ejecutor `packages/workspace` (contenedor aislado, allowlist, límites y limpieza).
3. HECHO (commit `feat(PLT-011): token de clonado, git aislado y job de workspace`): `GitHubOperations.cloneToken` (solo lectura, un repositorio), `git status/diff/log` en un auxiliar `alpine/git` sin red con el volumen `:ro`, y el handler `WORKSPACE_RUN` (`apps/worker/src/workspace-job.ts`, estado en `jobs.result`, no registrado en `server.ts`).
4. HECHO: paso 5 añadido (commit `ci(PLT-011): prueba del ejecutor con Docker real`): job `workspace-docker` en `.github/workflows/ci.yml` que ejecuta `packages/workspace/src/docker.integration.test.ts` con `JEV_DOCKER_TESTS=1` (aislamiento, límites, allowlist, git sin red, `main` rechazado y limpieza), imprime los digests de `node:22-alpine` y `alpine/git` y falla si quedan recursos `jev.workspace`. Pendiente: su ejecución en el CI de GitHub (no hay Docker en el entorno de desarrollo) y fijar las imágenes por digest con lo impreso.
5. HECHO (commit `fix(PLT-011): atender la revisión de Greptile (parada, reinicio, plazo y limpieza)`): 4 hallazgos de Greptile sobre `fd2ce68`, todos reales. (P1) `stop()` esperaba una sola vez y `server.ts` cerraba el pool bajo `runOnce`: ahora hay una segunda espera acotada tras abortar y los temporizadores no generan rechazos sin capturar. (P1) un reinicio con el mismo `WORKER_ID` renovaba el latido y los jobs `RUNNING` previos nunca se recuperaban: `start()` llama a `QueueService.releaseWorkerJobs` (`worker_restarted`). (P1) `taskTimeoutMs` solo se aplicaba en `exec()`: el ejecutor arma su propio temporizador desde `create()`, limita cada llamada a Docker al tiempo restante y destruye el workspace inactivo (`task_deadline_exceeded`, antes `task_timeout`). (P2) `withWorkspace` ignoraba el fallo de `destroy()`: ahora lanza `cleanup_failed` y el logger por defecto avisa. Sin migraciones ni permisos nuevos.
   Revisión de Greptile de la PR #34: https://github.com/novo34/jev-platform/pull/34#issuecomment-6945577631. Primera revisión sobre `fd2ce68` con 4 hallazgos, corregidos en `abe44e7`; la revisión de `abe44e7` dejó 2 hallazgos: (P1) `destroy(true)` reutilizaba un barrido pendiente lanzado por el plazo antes de que existiera el contenedor, y ahora espera a ese barrido y ejecuta otro completo (prueba en `packages/workspace/src/workspace.test.ts`); (P2) esta viñeta no enlazaba la revisión (corregido aquí). Corregidos en el commit `fix(PLT-011): repetir el barrido tras una creación abortada y enlazar la revisión`. No quedan hallazgos pendientes conocidos.
   Evidencia de Docker real (PLT-011): `workspace-docker` en verde con Docker real en https://github.com/novo34/jev-platform/actions/runs/44081305078 sobre `a75ab13`; Greptile 5/5 sin hallazgos en `a75ab13`; las imágenes `node:22-alpine` y `alpine/git:v2.47.2` quedan fijadas por digest en `packages/workspace/src/policy.ts` (commit `chore(PLT-011): fijar las imágenes del ejecutor por digest`), y el job las lee de ahí.

## Instrucciones para continuar en otra sesión

1. Leer este archivo y `AGENTS.md`. En ambos repositorios, inspeccionar
   `git status --short --branch`, worktrees y cambios locales. Actualizar los
   refs de GitHub con `git fetch` sin descartar cambios. Consultar el estado
   de la PR, su head, checks, comentarios, revisiones y evidencia de aceptación.
2. En Foundation, usar un checkout limpio de `origin/main` y ejecutar
   `python3 -B scripts/validate_development_control.py` y
   `python3 -B scripts/next_task.py --check`. Resolver divergencias con el backlog,
   las decisiones registradas y la evidencia exacta de GitHub antes de actuar.
3. En Platform, ejecutar
   `python3 scripts/check-progress.py --foundation ../foundation`, ajustando la
   ruta. El modo con Foundation requiere PyYAML, igual que el resolver canónico.
   El validador siempre comprueba que `platform_sha` sea antecesor de `HEAD`.
   En CI de PR, `--base` también exige que el SHA esté en el historial de la
   rama base. Al reanudar desde una rama de trabajo, verificar la integración
   con `git merge-base --is-ancestor <platform_sha> origin/main` tras
   actualizar los refs. Consultar GitHub para contrastar la evidencia con el
   SHA real de la PR.
4. En cada hito material y al finalizar la sesión, actualizar el checkpoint
   con pruebas ejecutadas, alcance de higiene, problemas, autorizaciones y
   siguiente acción. Conservar decisiones históricas en su fuente y enlazar la
   evidencia. Para CI o revisión aún en curso, registrar el estado pendiente y
   usar la PR para consultar el resultado del head. CI exige actualizar el
   checkpoint en la misma PR cuando cambian las rutas de `MILESTONE_PATHS` en
   `scripts/check-progress.py`. Una edición aislada de `docs/GITHUB_APP.md`
   queda fuera de ese control automático. CI valida el archivo sin escribirlo.

[gate]: https://github.com/novo34/base-skills_klever/blob/main/docs/JEV_MASTER_BACKLOG.md
[backlog]: https://github.com/novo34/base-skills_klever/blob/fcca4f34d51fc2dd1b78d58b2b6716236b04ad09/backlog/jev-master-tasks.yaml
[pr]: https://github.com/novo34/jev-platform/pull/23
[ci]: https://github.com/novo34/jev-platform/actions/runs/40024024437
[main-ci]: https://github.com/novo34/jev-platform/actions/runs/40024566808
[review]: https://github.com/novo34/jev-platform/pull/23#issuecomment-6374750357
[bot-review]: https://github.com/novo34/jev-platform/pull/23#issuecomment-6351008161
[foundation-pr]: https://github.com/novo34/base-skills_klever/pull/23
[fixture]: https://github.com/novo34/SaSS_Workee/pull/3
[audit-pr]: https://github.com/novo34/jev-platform/pull/24
[audit-ci]: https://github.com/novo34/jev-platform/actions/runs/42373205872
[audit-codex]: https://github.com/novo34/jev-platform/pull/24#issuecomment-6706268377
[audit-rabbit]: https://github.com/novo34/jev-platform/pull/24#issuecomment-6706558516
[audit-report]: https://github.com/novo34/jev-platform/blob/a3449c46f23444c85a96e6e03bab2e5effc16a30/docs/PLT010_AUDIT_REMEDIATION.md
[continuity-pr]: https://github.com/novo34/jev-platform/pull/25
[continuity-rabbit]: https://github.com/novo34/jev-platform/pull/25#pullrequestreview-5814774408
