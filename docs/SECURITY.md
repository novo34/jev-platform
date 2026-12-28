# PLT-033 — Modelo de amenazas y bloqueo por hallazgos

## Qué se protege

Datos de cada organización y proyecto, sesiones y contraseñas, claves de proveedor, clave de la GitHub
App, clave de firma del verificador y las ramas de los repositorios.

## De quién

| Actor | Frontera | Control |
|---|---|---|
| Anónimo | API publicada tras nginx | sesión en toda ruta no pública; `/api/internal` no se publica |
| Otra organización o miembro sin acceso | cada ruta y acción | `authorizeProject` y filtros por organización de la sesión |
| CLIENT y AUDITOR | escritura | solo lectura |
| Repositorio o modelo hostil | contenedor de trabajo | sin credenciales, sin red salvo al instalar dependencias, comandos fijos |
| Runner comprometido | base de datos y GitHub | rol `jev_runner`, sin clave de la App; alcanza cualquier job de runner (SEC-008, SEC-009). [Detalle](MODEL_GATEWAY.md#runner-boundary-plt-033) |

Adjuntos (PLT-025): contenido hostil por defecto. Tipo por firma de bytes, nombre saneado, descarga como
adjunto con `nosniff` y CSP `sandbox`, y nada de ellos llega al modelo. El filtro de credenciales solo ve texto
plano, nombres y enlaces: no revisa imágenes ni PDF, y no hay antivirus.
[Detalle](CONTROL_PLANE.md#multimodal-intake-plt-025).

Canales (PLT-026/027): los webhooks no tienen sesión; la autenticidad la da el proveedor y la identidad, un código
de un solo uso generado en el panel (guardado como hash). Texto y adjuntos son datos no confiables; el único efecto
es crear un pedido tras confirmación. El token de Telegram va en la URL del proveedor: los errores de esas llamadas
solo llevan un código. [Detalle](CHANNELS.md).

## Cobertura automática

`apps/api/src/security.test.ts`, bajo el rol restringido, recorre las rutas que la API registra y
`CONTROL_ACTIONS`. Una ruta o acción sin clasificar en sus tablas hace fallar la suite: al añadirla,
declarar qué recibe cada llamante.

Revisión de artefactos (PLT-043): el contenido es un dato hostil. La API lo devuelve tal cual y el panel solo lo
pinta como texto (sin Markdown ni HTML). Se limita el tamaño, se rechaza lo que parece una credencial al escribir y las
tablas son de solo añadir para `jev_runtime`; `jev_runner` no recibe nada.

Evaluación y canario (PLT-046/047): escenarios, instrucciones y respuestas son datos hostiles. La repetición no
tiene herramientas ni repositorio; su único efecto es el texto guardado, que la base juzga con comprobaciones del
corpus. El panel los pinta como texto. Las respuestas no se exponen por la API y no se filtran en busca de
credenciales. [Detalle](CONTROL_PLANE.md#replay-evaluation-and-supervised-canary-plt-046-plt-047).

## Hallazgos y bloqueo

El registro es [security/findings.json](security/findings.json). `scripts/check-security-findings.mjs`,
al final del trabajo `validate`, falla si hay un hallazgo `critical` o `high` en `open`, si el formato
no es válido o si falta el archivo. El mismo trabajo falla con `npm audit --omit=dev --audit-level=high`;
si el registro de npm no responde, ese paso también falla.

Aceptar un riesgo es decisión del operador, escrita en su hallazgo:

```json
"status": "accepted",
"acceptance": { "by": "<operador>", "date": "AAAA-MM-DD", "reason": "<motivo y condición>" }
```

SEC-002 y SEC-003 están corregidos en el código; no se ha desplegado ni activado ningún agente. Antes de activarlos
hay que crear el rol `jev_runner` y quitar la clave de la App de los runners.
