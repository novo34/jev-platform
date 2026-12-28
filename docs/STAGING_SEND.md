# Enviar a staging

Una tarea `VERIFIED` con verificación firmada llega a `AWAITING_HUMAN` así. Producción no entra: `GITHUB_MERGE_PR` no cambia.

1. La pantalla `#revision/<tarea>` ofrece «Enviar a staging» (comando `SEND_TO_STAGING`, `{commitSha}`, `targetId` = tarea).
2. La API integra con `GITHUB_INTEGRATE_STAGING` por `ControlService` (firma del ciclo, SHA de la rama, ADMIN vigente).
3. En una sola transacción pasa la tarea a `STAGING`, encola `STAGING_DEPLOY` en la cola `staging` con el SHA integrado y audita.
4. El worker despliega: `READY` → `AWAITING_HUMAN`; `FAILED` → `FAILED`; `BLOCKED` → `BLOCKED` al agotar los 3 intentos.

## Permisos

`SEND_TO_STAGING` pide `project:write`. Integrar sigue exigiendo ADMIN con identidad de GitHub conectada, así que el
primer envío solo lo hace un ADMIN. Si el commit ya está integrado en este ciclo, basta `project:write`.

## Rechazos

`STAGING_DISABLED` (503), `ADMIN_REQUIRED` (403), `TASK_NOT_VERIFIED`, `NOT_SIGNED`, `SHA_MOVED`, `REVIEW_STALE`,
`STAGING_NOT_CONFIGURED`, `PROJECT_NOT_ACTIVE`, `STAGING_IN_PROGRESS` (409). Los rechazos de GitHub conservan sus códigos `GITHUB_*`.

## Recuperación

| Situación | Qué pasa / qué hacer |
|---|---|
| Corte entre integrar y encolar | La tarea sigue `VERIFIED`; enviar otra vez usa la integración registrada. |
| Corte dentro de la integración | Enviar otra vez: GitHub responde que el commit ya está contenido y se registra la punta de la rama. |
| Worker muerto durante el despliegue | La cola recupera el job (3 intentos). El despliegue a medias queda `RUNNING` como registro. |
| Worker muerto tras `READY`, antes de la transición | El reintento o la recuperación periódica del worker de staging mueven la tarea sin redesplegar. |
| Configuración del worker errónea (no hay despliegue) | La tarea sigue `STAGING` con el motivo; corregir y pulsar «Reintentar envío a staging» (mismo SHA). |
| Tarea `FAILED` o `BLOCKED` por el despliegue | «Reintentar envío a staging»: mismo SHA integrado, sin otra integración (migración `0042`). |

La base solo admite volver a `STAGING` si la última transición salió de `STAGING`. Una tarea que falló en desarrollo o
verificación sigue necesitando un ciclo nuevo, y hoy ninguna pantalla lo lanza.
La firma caduca a las 24 h: una tarea `VERIFIED` sin integrar cuya firma caducó tampoco se puede enviar.

## Volver a la versión anterior

Si el despliegue dejó el staging mal, un `project:admin` puede redesplegar la última revisión `READY` desde la
revisión de la tarea. Las migraciones no se revierten. Detalle en [BACKUP_RECOVERY.md](BACKUP_RECOVERY.md#rollback-del-staging-de-un-proyecto).

## Activación

API: `JEV_STAGING_DEPLOYER=1`, además de la GitHub App y `JEV_GITHUB_VERIFICATION_KEYS`.

Worker dedicado (mismo entrypoint `worker`; atiende solo la cola `staging`, así que puede ser el worker normal, que no
tiene otros trabajos, pero nunca un runner de desarrollo o verificación ni el firmante):

| Variable | Valor |
|---|---|
| `JEV_STAGING_DEPLOYER` | `1` |
| `JEV_STAGING_DOKPLOY_URL` | URL de Dokploy; `https` (`http` solo en loopback o con la variable siguiente) |
| `JEV_STAGING_DOKPLOY_CONTAINER_HOST` | opcional: nombre exacto del contenedor de Dokploy en esta misma máquina (`dokploy`) al que se permite `http` |
| `JEV_STAGING_DOKPLOY_API_KEY_FILE` o `JEV_STAGING_DOKPLOY_API_KEY` | clave de API |
| `JEV_STAGING_BASE_DOMAIN` | las URL son `https://<slug>.staging.<dominio>` |
| `JEV_STAGING_EDGE_TLS` | opcional: `1` si el HTTPS termina en un proxy delante de Traefik (túnel de Cloudflare). Las URL pasan a `https://<slug>-staging.<dominio>`, que cubre un certificado `*.<dominio>`, y el dominio se crea en Dokploy sin certificado. No cambiarlo con dominios ya creados |
| `JEV_STAGING_DOKPLOY_ENVIRONMENT_ID` | environment de Dokploy |
| `JEV_STAGING_REPOSITORIES_JSON` | `{"owner/repo": {...}}`; `{}` basta si no hace falta nada más |
| `JEV_STAGING_SECRET_<REF>` | valor de cada nombre de `secretRefs` |

Campos por repositorio (se rechaza cualquier otro, incluido `secretValues`): `dokployServerId`, `secretRefs`,
`migrationCommand`, `seedCommand`, `healthPath`, `e2eRoutes`, `appPort`, `appImage`, `privateSource`, `extraEnv`,
`productionMarkers`.

### Repositorio privado

Con `"privateSource": true` el worker necesita además `JEV_RUNNER_API_URL` y `JEV_RUNNER_SECRET` (o `_FILE`), los mismos
que un runner. En cada despliegue pide a la API un token de clonado: solo lectura, un repositorio, una hora como máximo, y
solo para el job que ese worker tiene en marcha. Queda en la auditoría (`CLONE_TOKEN_DELIVERED`).

- El token está en las variables del compose de Dokploy mientras dura el despliegue y se retira al terminar. Quien
  administre Dokploy puede leerlo en ese rato.
- Llega al build como secreto de BuildKit (`GIT_AUTH_TOKEN`), así que no aparece en la URL ni en el registro. La
  aplicación no lo recibe.
- Un redespliegue pulsado a mano en Dokploy no puede descargar el código: se hace desde JEV.

En la base, el repositorio necesita `staging_branch`, `staging_url` y `staging_database_enabled`. El worker necesita
salida de red hacia Dokploy y hacia la URL de staging. En el staging de JEV lo configura
`deploy/staging/circuit.compose.yml` ([guía](../deploy/staging/README.md#verified-circuit-optional)).
