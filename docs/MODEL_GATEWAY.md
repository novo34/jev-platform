# Model Gateway and provider credentials

PLT-009 introduces a provider-neutral Model Gateway and the minimum secure provider-secret layer required to use real providers.

## Providers

OpenAI Responses requests explicitly send `store: false` so task prompts,
code and generated output are not retained in the provider's default
server-side response store. Provider-side abuse monitoring and other
provider-level data processing are governed separately by the provider's
contract and settings.

The first production adapters are:

- OpenAI through `POST https://api.openai.com/v1/responses`;
- DeepSeek through `POST https://api.deepseek.com/chat/completions`.

The registry contract is provider-neutral, so Qwen and GLM can be added without changing agent contracts.

## Credential management

Provider API keys are never committed to the repository and are never returned to API clients after submission.

Authorized ADMIN users can use the backend contract that the future UI will consume:

- `GET /providers` — configuration metadata only;
- `PUT /providers/:provider/credential` — configure or rotate a key;
- `DELETE /providers/:provider/credential` — remove a key;
- `POST /providers/:provider/test` — verify the configured credential.

Secret material is encrypted server-side with AES-256-GCM. The master key is supplied externally as `JEV_SECRET_ENCRYPTION_KEY` (32 random bytes encoded as base64). The provider key is never stored in plaintext.

PLT-032 (migration `0041`):

- `provider_credentials` holds metadata only (provider, last four characters, who and when). `provider_credential_secrets` holds ciphertext, IV, authentication tag and `key_id`, a fingerprint of the encryption key (`NULL` = saved before 0041). A CHECK keeps material out of the metadata table.
- Saving over an existing credential rotates it: both rows change in one transaction with the audit event (`rotated: true`). Keys with spaces or non-ASCII characters are rejected.
- `POST .../test` only lists models (`GET {base}/models`), so it spends no tokens.
- The migration moves the stored material without re-encrypting it, so nothing has to be typed again. Code older than 0041 cannot read or write credentials afterwards. To roll back the code, first run, as the migrator:
  `ALTER TABLE provider_credentials DROP CONSTRAINT provider_credentials_no_material_check; UPDATE provider_credentials c SET ciphertext = s.ciphertext, iv = s.iv, auth_tag = s.auth_tag FROM provider_credential_secrets s WHERE (c.organization_id, c.provider) = (s.organization_id, s.provider);`

### Changing `JEV_SECRET_ENCRYPTION_KEY`

1. Keep the current key at hand and stop API and worker.
2. Run `reencrypt-credentials` with the new key in `JEV_SECRET_ENCRYPTION_KEY` and the old one in `JEV_SECRET_ENCRYPTION_KEY_PREVIOUS`, both set through the environment, never on the command line. In staging, with `JEV_STAGING_ENCRYPTION_KEY` already changed and `JEV_SECRET_ENCRYPTION_KEY_PREVIOUS` exported in the shell: `docker compose -f docker-compose.staging.yml run --rm --no-deps -e JEV_ENTRYPOINT=reencrypt -e JEV_SECRET_ENCRYPTION_KEY_PREVIOUS api`. Locally: `node apps/api/dist/reencrypt-credentials.js`.
3. It re-seals every organization's credentials in one transaction (all or nothing), audits each one and prints only the count. Start the services and discard the old key.

## Runner credentials (PLT-032)

Only the API holds `JEV_SECRET_ENCRYPTION_KEY`. The developer and verifier runners refuse to start with it (or `_PREVIOUS`) and ask the API for the provider key of one running job before every model call; they keep no copy.

- Off by default. `POST /internal/runs/:jobId/credential` exists only when the API has `JEV_RUNNER_SECRET` or `JEV_RUNNER_SECRET_FILE` (32 characters or more); otherwise 404. The runner needs the same secret and `JEV_RUNNER_API_URL`. Do not reuse the signer's secret.
- The secret goes as `Authorization: Bearer`, compared in constant time. The body is `{"workerId"}`; nothing else in it is read. Organization and provider come from the job's open run.
- Delivered only for a `DEVELOPER_RUN` or `VERIFIER_RUN` job that is `RUNNING`, locked by that worker with a heartbeat in the last 60 seconds, with its run `RUNNING` and the project `ACTIVE`. Each delivery is audited first (`PROVIDER_CREDENTIAL_DELIVERED`, without the key); the response has `Cache-Control: no-store`.
- Refusals: `401 UNAUTHORIZED`; `409 REFUSED` with `JOB_NOT_FOUND`, `JOB_NOT_RUNNING`, `WORKER_MISMATCH`, `LEASE_EXPIRED`, `RUN_NOT_OPEN`, `PROJECT_NOT_ACTIVE` or `CREDENTIAL_MISSING` (logged); `503 UNAVAILABLE`.
- With the API unreachable the runner retries after 2, 10 and 30 s, then records a `BLOCKED` call with `SECRET_STORE_UNAVAILABLE` before any budget reservation: nothing is spent. A developer run ends `FAILED` (`ALL_PROVIDERS_FAILED`, needs a new handoff); a verification ends `CANCELLED` and the same head can be queued again.
- Network: the response carries the key. Reach the API only over a private or encrypted network. `deploy/staging/nginx.conf` answers 404 for `/api/internal`; any other proxy in front of the API must do the same, and the API port must not be published.

### Runner boundary (PLT-033)

The runners use their own database role, `jev_runner`, and hold neither the encryption key nor the GitHub App key.

- Database role: `packages/db/security/provision-runner-role.sql` after the migrations (`0046`), as the schema owner
  (the first time the role is created by a database administrator). The password comes from the environment:
  `psql ... -c '\getenv p JEV_RUNNER_DB_PASSWORD' -c "ALTER ROLE jev_runner PASSWORD :'p'"`, or `\password jev_runner`.
  No sessions, password hashes, provider credentials, job or GitHub ledger inserts, approvals or deployments. Its only task
  transitions are `jev_runner_transition` (developer `RUNNING -> VERIFYING`; verifier `VERIFYING -> VERIFIED | RUNNING`,
  for the task of a `RUNNING` job). A runner refuses to start with a connection that has more than that, with
  `JEV_GITHUB_APP_PRIVATE_KEY_FILE` or with `JEV_STAGING_DEPLOYER=1` (the deployer stays in an ordinary worker on
  `jev_runtime`: it runs no repository code and needs other writes).
- GitHub: `POST /internal/runs/:jobId/clone-token` gives a read-only token of the job's repository (kept in memory,
  valid as long as GitHub says, one hour at most). `POST /internal/runs/:jobId/github` runs, in the API, only the
  developer's branch, commit (paths inside the handoff's `authorized_resources`) and pull request, and the reads of
  the job's own pull request and checks, as the person who asked for the run. Same job checks as the credential.

What a compromised runner can still do (SEC-008 and SEC-009 in [security/findings.json](security/findings.json)):

- All runners share the secret and the role, so it can act for **any runner job**, not only its own: claim queued
  developer and verifier jobs of any organization, read the worker id of a running one and obtain its provider key and
  clone token, commit inside the authorized paths of its branch, fail it or requeue it.
- It can write false spend (blocking a budget), audit events as an agent and notifications for projects with runner jobs.
- A verifier runner produces the evidence the signer reads: it can obtain `VERIFIED` and a signature for the task it is
  verifying. Human approval and merge stay out of its reach.
- A delivered key stays valid at the provider: after a suspected compromise rotate the provider keys and the runner
  secret, and set a new `jev_runner` password.

## Versioned secrets and workspaces

`node scripts/check-secrets.mjs` (CI) rejects tracked env files and credential shapes. Workspace containers receive only fixed variables (`HOME`, `npm_config_cache`, `CI`, `JEV_BASE_BRANCH`); the worker environment is not inherited.

## Calls, retry and fallback

Each gateway request declares an ordered list of provider/model targets. The gateway verifies pricing before a paid provider call, loads the organization-scoped credential, enforces timeout, retries retryable failures, falls back when allowed, applies a circuit breaker, and persists attempts, latency, fallback provenance, normalized usage and estimated CHF cost.

Pricing is configuration, not hard-coded provider truth. Runtime pricing is supplied through `JEV_MODEL_PRICING_JSON`, keyed by `provider:model` or `provider:*`, with `inputPerMillionChf` and `outputPerMillionChf`. Optional cache fields (PLT-052, all CHF per million tokens, same bounds): `cacheReadPerMillionChf`, `cacheWrite5mPerMillionChf`, `cacheWrite1hPerMillionChf`, `cacheWrite30mPerMillionChf`, `cacheWrite12hPerMillionChf`, `cacheWriteBilledAs: "input"` (explicit declaration that writes are billed at the input rate; never assumed; honoured only for DeepSeek and OpenAI models before 5.6, ignored for Anthropic, whose per-TTL write rates stay mandatory) and `maxPromptTokens` (pricing-tier ceiling, e.g. Haiku 5.5 at 100000).

Missing pricing blocks a paid call instead of silently recording an incorrect cost.

Provider requests are subject to bounded limits before any paid operation:
at most four distinct provider/model targets and eight provider attempts
across the complete fallback chain; up to five retries per target; 1–300,000
milliseconds per HTTP request including the response body; and optional
`maxOutputTokens` between 1 and 32,768. Invalid limits are rejected before
fetch. Retryable failures use bounded exponential backoff; a server
`Retry-After` header is honored, and backoffs over five seconds skip the
repeated paid call. The final attempt is recorded even when the shared
attempt budget expires. Every paid response requires valid usage and
nonnegative finite configured pricing, capped at CHF 1,000,000 per million tokens per usage category; estimates must fit the persisted NUMERIC(14,6) amount. The supplied order, task, project and
organization must match exactly for cost attribution.

<a id="prompt-caching"></a>

## Prompt caching: implementado, pendiente de la aceptación pagada (PLT-052, PR 6/6)

Estado: diseño aprobado el 2026-11-18 ([PLT-052-PROMPT-CACHING.md](architecture/PLT-052-PROMPT-CACHING.md)); implementación por PR, cada una autorizada aparte (R3). **El adaptador Anthropic (PR 4/6) ya marca caché con `cache_control` explícito solo con `JEV_PROMPT_CACHE=on` y un prompt segmentado; por defecto sigue `off` y no se ha hecho ninguna llamada real.** Hecho hasta la PR 5/6:

- Modelo de uso normalizado común (`NormalizedUsage`: entrada ordinaria, salida, lectura, escritura total y por TTL, `totalInputTokens`, `totalTokens`) y mapeo puro de Anthropic, OpenAI y DeepSeek (`usage.ts`). OpenAI y DeepSeek ya lo usan; el mapeo de Anthropic solo tiene pruebas, sin adaptador. Una respuesta con contadores de caché inconsistentes se rechaza como `PROVIDER_RESPONSE_INVALID`.
- Verificación real de la caché (2026-11-18): OpenAI `gpt-6.1-terra` (una ejecución, PASS 7/7) y Anthropic `claude-sonnet-5-5` (una ejecución, PASS, anthropic_error_format NOT_RUN), y DeepSeek `deepseek-flash` (una ejecución, PASS, sin comprobación de escritura), ver [PLT-052-CACHE-ACCEPTANCE.md](PLT-052-CACHE-ACCEPTANCE.md). La caché está verificada con tráfico real en los tres proveedores. Sigue sin verificar: el formato real de los errores de caché de Anthropic y la heurística `isCacheAttributableError`; el coste real en los paneles de OpenAI y DeepSeek (el de Anthropic sí coincidió: US$ 0,02 en el panel frente a CHF 0,0176, unos US$ 0,021, del harness); el caso null/ausente en `input_tokens_details` de OpenAI. PLT-052 no está marcada DONE.
- Precios de caché en `JEV_MODEL_PRICING_JSON` y validación previa: si falta una tarifa aplicable, la llamada queda `BLOCKED` con `PRICING_REQUIRED` antes de ejecutarse. **Cambio intencional:** OpenAI y DeepSeek exigen ya `cacheReadPerMillionChf` (cachean de forma automática y no se puede apagar); solo afecta al harness de desarrollo `accept:gateway`, único llamador. `NOT_ESTIMABLE` solo para respuestas inesperadas ya recibidas (por ejemplo, tokens de caché sin tarifa): se registra la llamada con `error_code=NOT_ESTIMABLE`, el motivo en `cache_reason` y una alerta, sin evento de coste y sin sustituir por la tarifa de entrada; `ModelGatewayResult.estimatedCostChf` es `null` en ese caso. Con `maxPromptTokens` configurado (tramo ≤ 100.000 tokens de Haiku 5.5) un prompt mayor queda `BLOCKED` con `PROMPT_TOO_LARGE_FOR_TIER` antes de llamar, con una estimación conservadora (2 bytes UTF-8 por token); si tras la respuesta `totalInputTokens` lo supera, el coste es `NOT_ESTIMABLE`.
- Migración `0029` (columnas de caché y `anthropic` en los `CHECK` de proveedor). Cada llamada registra tokens de lectura/escritura, `cache_status` (observable `HIT`, `PARTIAL` o `WRITE`, vacío si no hay tokens de caché; `DISABLED` y `ERROR` los decide el gateway), coste sin caché y ahorro. Los hashes de prefijo se rellenan desde la PR 4/6 en las llamadas con prompt segmentado (`NULL` con `prompt` de texto).

- Interruptor de caché (PR 3/6): `JEV_PROMPT_CACHE=on|off`, **por defecto `off`** (ausente = `off`; cualquier otro valor, incluidos vacío, `ON` o `true`, es un error `CACHE_CONFIG_INVALID`, nunca `on` en silencio). `JEV_PROMPT_CACHE_PROVIDERS` (lista separada por comas, validada contra los proveedores conocidos) limita dónde se permite con `on`; sin lista, todos; nunca activa un `off`. Se lee con `CachePolicy.fromEnv(env)` y se inyecta en `ModelGateway` (último parámetro; por defecto apagada). Con `off`, o con el proveedor fuera de la lista, el gateway no pide marcas de caché al adaptador y la llamada registra `cache_status=DISABLED` con `cache_reason`. **OpenAI y DeepSeek cachean de forma automática y eso no se puede apagar:** con `off` solo se deja de enviar `cache_control` y `prompt_cache_key`; sus lecturas siguen registrándose en las columnas de tokens y facturándose, y el motivo lo dice. Cada adaptador declara `cacheSupport` (`explicit`, `automatic` o `none`; opcional: sin declarar equivale a `none`).
- Fallo seguro (PR 3/6): si la caché estaba marcada (interruptor `on`, proveedor permitido y adaptador `explicit`) y el proveedor responde 400 o 422 con un mensaje que nombra la caché (`cache`, `breakpoint`, `ephemeral`, `ttl`), se reintenta **una sola vez** sin caché, sin consumir `maxRetries` pero sí el tope de 8 intentos. No se reintenta sin caché ante 401, 429, 5xx, tiempos de espera ni un 400 ajeno a la caché. Se registra el intento rechazado como una fila `FAILED` con `cache_status=ERROR`, sin coste (una petición rechazada no se factura), y la llamada con éxito con `cache_status=ERROR` y el motivo; solo esta genera `cost_events`, de modo que el coste nunca se duplica. Si el segundo intento falla también, el error se propaga (ambas filas `ERROR`). Los precios ausentes bloquean antes de llamar, con la caché en `on` u `off`.

- Adaptador Anthropic (PR 4/6): `anthropic` en `MODEL_PROVIDERS` (la credencial se configura por organización como las demás; el nombre del proveedor ya está admitido en los `CHECK` de `0020`/`0029`, y un test lo exige para todo `MODEL_PROVIDERS`). `POST {base}/v1/messages` con cabeceras `x-api-key` y `anthropic-version: 2026-10-21` (valor de la documentación consultada el 2026-11-18). `ModelGatewayRequest` admite `prompt` (texto, nunca se cachea) o `segments` (+ `tools`), exactamente uno; los segmentos pasan por `buildPrompt` con un `tenant_namespace` HMAC por organización y proyecto, cuyo secreto se inyecta como último parámetro de `ModelGateway` (`JEV_TENANT_NAMESPACE_SECRET`, que lee quien construye el gateway; sin él, un prompt segmentado se rechaza con `INVALID_REQUEST`). Diseño de la petición: `system` = texto de `tools` + bloques de proyecto + `task_context`; un único mensaje `user` con `history` + `input`. Breakpoints explícitos por bloque (máximo 3 de los 4 permitidos, nunca el `cache_control` automático de nivel superior): final del bloque de proyecto (TTL `JEV_PROMPT_CACHE_PROJECT_TTL`, por defecto `1h`), último bloque de tarea (`task_context`) y último bloque de `history` (TTL `JEV_PROMPT_CACHE_TASK_TTL`, por defecto `5m`); 1 h siempre antes que 5 min, y `5m` para proyecto con `1h` para tarea es un error de configuración. Las `tools` se envían como el texto canónico que se hashea, no como parámetro `tools` de la API (el gateway no tiene bucle de herramientas). Mínimos de caché por modelo (512 tokens en Sonnet 5.5, Haiku 5.5 y Opus 5.5; 1.024, 2.048 y 4.096 en otros) en `cacheSupport.minPrefixTokens`; un modelo desconocido no tiene mínimo. Con el interruptor `on` se exige antes de llamar la tarifa de lectura y la de escritura de cada TTL que se va a marcar (si falta, `BLOCKED` con `PRICING_REQUIRED`), aunque la tarifa declare `cacheWriteBilledAs: "input"`; si planificar la petición falla, el destino queda `BLOCKED` sin llamar y se prueba el siguiente; con `off`, solo entrada y salida. Estados nuevos: `UNSUPPORTED` (interruptor `on` pero adaptador sin soporte de marcas, o `prompt` de texto sin segmentos que marcar; los tokens de caché observados prevalecen), `MISS` y `BELOW_MINIMUM` (marcas enviadas y ambos contadores a 0; `BELOW_MINIMUM` si `totalInputTokens` es menor que el mínimo del modelo, `MISS` si no o si el mínimo no se conoce). Errores: 429, 529 y 5xx son reintentables y respetan `Retry-After`; 400/401/403/404/413 no; un 400 que nombra la caché sigue la política de reintento único sin caché de la PR 3/6. Sin `maxOutputTokens` se envía `max_tokens=4096` (obligatorio en la API). Los modelos Claude 5.x piensan por defecto y el razonamiento comparte `max_tokens`: un tope muy pequeño puede dejar la respuesta sin bloque de texto (`PROVIDER_RESPONSE_INVALID`).

- Métricas y alerta (PR 5/6, migración `0030`): tres vistas de solo lectura, `model_cache_metrics_by_call`, `_by_task` y `_by_project`, con `organization_id` como primera columna: tokens leídos, escritos y ordinarios, tasa de acierto (lectura / (lectura + escritura + entrada ordinaria), 0 sin entrada), coste real, coste sin caché, ahorro estimado en CHF (puede ser negativo) y recuento de `cache_status`. Las vistas agregadas devuelven `calls_without_cache_baseline` (llamadas `SUCCESS` sin coste sin caché o sin ahorro, p. ej. anteriores a `0029`): si es mayor que 0, `cost_without_cache_chf` y `cache_savings_chf` son `NULL` (desconocidos, nunca una suma parcial); `cost_chf` suma los costes conocidos y `calls_not_estimable` cuenta los que faltan. El nivel `project` rechaza `taskId` con 400 (la vista no tiene dimensión de tarea) en vez de ignorarlo; `task` y `call` aplican `projectId` y `taskId` a la vez. Se leen con `CacheMetricsReader` (`organizationId` obligatorio en cada consulta; no hay RLS) y con `GET /model-gateway/cache-metrics/{project|task|call}?projectId=&taskId=&limit=` (solo ADMIN, organización de la sesión). Tras desplegar `0030` hay que volver a ejecutar `provision-runtime-role.sql` para el `SELECT` de `jev_runtime` sobre las vistas. La migración añade la huella completa del prefijo (`prefix_tools_sha256`, `prefix_segment_refs`) y el gateway la compara con la última llamada con éxito de la misma tarea: si un hash cambia sin cambio declarado de `version`, `id`, `kind` ni `tools`, emite `PROMPT_UNSTABLE_CONTENT` por `onAlert` sin bloquear la llamada.

- Harness de aceptación de la caché (PR 6/6): `npm run accept:cache -w @jev/api`. Por defecto es un dry-run sin red, base de datos ni gasto (plan, estimación en USD y CHF, variables que faltan). La ejecución pagada exige `JEV_LIVE_CACHE_ACCEPTANCE=I_AUTHORIZE_CACHE_PAID_CALLS` y `JEV_LIVE_CACHE_MAX_CHF` (> 0 y como máximo 0,10), estima el peor caso antes de llamar, para al alcanzar el tope y no reintenta ninguna llamada de pago. Detalle, variables, comando exacto y entrega de claves: [PLT-052-CACHE-ACCEPTANCE.md](PLT-052-CACHE-ACCEPTANCE.md). La PR no hizo ninguna llamada real; la ejecución pagada está pendiente.

Principios del diseño (REQ-CACHE-001..007 en la [SPEC](product-specs/SPEC.md)):

- Prefijo estable al inicio de la petición: instrucciones del sistema, reglas, skills y especificación. Contenido variable (tarea, ContextPack específico, historial) al final. El prefijo debe ser determinista byte a byte.
- El adaptador Anthropic nació con caché (`cache_control`) y con el interruptor `off` por defecto.
- Se expone la tasa de acierto de caché para medir el ahorro real.
- Un fallo de caché no bloquea la llamada: se ejecuta sin caché y se registra el motivo. Ese intento sin caché es el último contra el destino (no hay más reintentos si falla) y cuenta en el tope compartido de 8 intentos.

## Project budgets (PLT-017)

Every provider attempt (first call, retry, cache failover and fallback) is guarded. **A project without a budget policy cannot call a provider** (`BUDGET_POLICY_REQUIRED`), as in Foundation.

**Policy.** One per project, append-only versions (`budget_policies`): `monthlyLimitChf`, `dailyLimitChf`, `taskLimitChf` (`null` = no limit for that period, at least one set), `warningThresholdPct` (1..100, default 80). The hard stop is always on. `tasks.max_cost`, when set, is read as CHF and the task limit is the lower of the two. CHF only; calendar day and month in `Europe/Zurich`, computed by PostgreSQL (`BUDGET_TIME_ZONE`, not configurable).

**API.** `PUT /projects/:projectId/budget` (organization ADMIN; the three limits are required keys; audited `BUDGET_POLICY_SET` with previous and new values). `GET /projects/:projectId/budget[?taskId=]` returns limit, spent, reserved and remaining per period. `GET /projects/:projectId/notifications` (newest 100) and `POST .../notifications/:notificationId/read`. Reads are open to anyone with project access except CLIENT.

**Sequence per attempt.**

1. Short transaction with `pg_advisory_xact_lock(hashtextextended('jev:budget:' || projectId, 0))`: latest policy; spent (`cost_events`) + pending reservations + upper bound of this attempt, per period. Above a limit (equal is allowed): no call, `BUDGET_EXCEEDED`. Otherwise insert `budget_reservations`. Notifications and audit commit with it, also when blocking.
2. Provider call, outside any transaction.
3. Success: in the same transaction as the call row, the `cost_events` row carries `budget_reservation_id` (the reservation stops counting) and the reservation's `created_at`, so the spend stays in the day and month in which it was reserved.

**Upper bound.** Output cap × output rate + input tokens × the highest of the input, cache write and cache read rates. Input tokens = UTF-8 bytes of everything sent + 256 for message framing. Without `maxOutputTokens` the gateway sets 4096 and sends it to the provider.

**What releases a reservation** (`budget_releases`): `NOT_SENT` (`INVALID_REQUEST` raised by the adapter before sending) and `PROVIDER_REJECTED` (HTTP 400, 401, 403, 404, 413, 422). Credential missing, open circuit, missing pricing and unregistered provider block before reserving. Everything else keeps counting in full, in its day, month and task: timeout, network error, 408, 409, 429, 5xx, invalid response, `NOT_ESTIMABLE`, a failed write of the result, or a crashed process. There is no API to release an orphan reservation.

**Stop.** `BUDGET_EXCEEDED` ends the whole execution (no other provider is tried) and is thrown as is, like `BUDGET_POLICY_REQUIRED`, `BUDGET_CURRENCY_UNSUPPORTED` and now `PRICING_REQUIRED` when it is the last failure. Each blocked call is a `BLOCKED` row of `model_provider_calls`.

**Notices.** `BUDGET_WARNING` (projected spend reaches the threshold), `BUDGET_HARD_STOP` and `BUDGET_COST_ABOVE_BOUND` (the real cost, which is recorded, exceeded the reservation). One notification and one audit event per project, kind, period, period start and task; warnings and stops also per policy version, so after a limit change they are raised again within the same period. A missing policy is configuration, not a stop: it only leaves the `BLOCKED` call row.

**Other currencies.** A `cost_events` row with a positive amount in another currency inside a limited period blocks (`BUDGET_CURRENCY_UNSUPPORTED`): it is never added or ignored. The gateway only writes CHF.

**Limits of the guarantee.** It covers calls made through the Model Gateway. The bound depends on the configured pricing being correct and on the provider honouring the output cap. The development harnesses (`accept:gateway`, `accept:cache`) also need a policy for their project.

## Pictures (PLT-028, PLT-029)

Both use the normal call path: ownership, CHF price, budget reservation, one `model_provider_calls` row and one cost
event.

- **Input** (`images` in the request): only OpenAI and Anthropic adapters, and only when the model's price entry has
  `imageInputTokens`. That field is the operator's statement that the model reads pictures and the MOST input tokens
  one picture can cost (1000 to 100000). Absent: `VISION_UNSUPPORTED` with nothing reserved. The reservation is text
  bytes plus `imageInputTokens` per picture. Take the figure from the provider's image token rules for the largest
  picture accepted here (up to 5 MB); when in doubt use 50000, which is above the published tile and patch formulas
  known when this was written, and check it against the first real `usage`.
- **Output** (`imageOutput`): OpenAI only, `/images/generations` and `/images/edits`, one image, `quality: medium`,
  no retries, no fallback. The reservation uses 10000 output tokens (`IMAGE_OUTPUT_TOKEN_BOUND`). Price the model at
  its dearest input rate (image input) and its image output rate; OpenAI entries also need
  `cacheReadPerMillionChf`. A cost above the reservation raises `COST_ABOVE_BUDGET_BOUND`.
- Activation: `JEV_IMAGE_MODEL=openai:<model>` on the API, its entry in `JEV_MODEL_PRICING_JSON`, the OpenAI
  credential and the project budget. There is no default model.
- **Not verified against the real API**: request and response shapes come from the official `openai-python` SDK and
  OpenAPI description; no call was made and the token bounds were not measured.

## Live verification

CI uses deterministic fake adapters and real PostgreSQL. Final PLT-009 acceptance still requires live DeepSeek and OpenAI/Codex calls after credentials are configured through the secure credential path. (Actualizado 2026-11-17: completada, ver evidencia en el estado de la aceptación más abajo.)

> **Estado de la aceptación (2026-11-17).** Aceptación con llamadas de pago reales confirmada por el operador el 2026-11-17 (estado DONE). Ejecución del 2026-10-13 con el harness de desarrollo `npm run accept:gateway -w @jev/api` sobre `main` local en `4da1e99` (`maxOutputTokens=16`, `maxRetries=0`, sin fallback, organización de desarrollo local): DeepSeek `deepseek-flash` (request `3d714fb4-3801-4dfe-be7c-305245c1a8e2`, 1 intento, tokens 34/16/50, coste estimado CHF 0.0000245) y OpenAI `gpt-4.1-nano` (request `f76632ed-cbc6-4bd0-876b-19c97ef95b46`, 1 intento, tokens 11/2/13, coste estimado CHF 0.0000019), ambos SUCCESS con llamada y coste persistidos en PostgreSQL. Los importes CHF son estimaciones con precios configurados, no facturas. Evidencia: [issue #12](https://github.com/novo34/jev-platform/issues/12) ([comentario del 2026-10-13](https://github.com/novo34/jev-platform/issues/12#issuecomment-6152023926); cerrado como completado por el operador el 2026-10-22); CI de integración del gateway: [run 38158880609](https://github.com/novo34/jev-platform/actions/runs/38158880609) (2026-10-11, merge de PR #9 en `6f4b822`, SUCCESS); CI posterior: [run 39810983854](https://github.com/novo34/jev-platform/actions/runs/39810983854) (2026-10-22, head de PR #22 `805c57b`, validate, staging-runtime-smoke, staging-compose y staging-image-build SUCCESS). Ejecución aportada por el operador, no re-ejecutada en esta revisión. Se conserva el historial: el 2026-10-12 solo constaban health checks de OpenAI y DeepSeek, sin llamada pagada con coste persistido, y el documento [PLT-009-LIVE-ACCEPTANCE.md](PLT-009-LIVE-ACCEPTANCE.md) declaraba `LIVE_PAID_CALL_ACCEPTANCE=PENDING`.
