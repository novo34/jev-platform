# Canales de Telegram y WhatsApp (PLT-026/027)

Apagados por defecto. Sin sus variables, `/webhooks/...` responde 404 y JEV no llama a Telegram ni a Meta.
Código: `apps/api/src/channels.ts` (núcleo), `telegram.ts` y `whatsapp.ts` (adaptadores).

## Qué puede hacer una persona

Vincular: en el panel, Ajustes > Telegram y WhatsApp, generar el código y enviar `vincular CÓDIGO` al bot
(caduca en 10 minutos, sirve una vez). Una cuenta del canal por usuario y un usuario por cuenta: el vínculo nuevo
revoca el anterior. CLIENT, usuarios desactivados y remitentes sin vínculo solo reciben una respuesta genérica.

```
pedido: qué hay que hacer (puede seguir en varias líneas)
proyecto: nombre exacto          (solo si no es el proyecto por defecto del vínculo)
tipo: general | sustituir | generar | editar | rediseño
zona: parte de la pantalla       (rediseño)
enlace: referencia https://...
```

- Fotos y archivos: con `pedido:` en el pie, o después, mientras la propuesta siga pendiente. Rol en el pie
  `rol: actual | editar | referencia | resultado | requisitos`; si falta, se pregunta y se responde `rol: ...`
  (se aplica a los adjuntos sin rol). Nunca se supone.
- `CONFIRMAR código` crea el pedido (se cobra el modelo al proyecto); `CANCELAR código` lo descarta. Una
  propuesta caduca en 5 minutos, sirve una vez y solo hay una pendiente por vínculo.
- `estado` (últimos 5 pedidos del proyecto) y `estado ID` (tareas, URL de staging y enlaces al panel).
- Aprobar, fusionar, desplegar, producción y borrar: solo en el panel.

## Activación (lo hace el dueño)

Los secretos se ponen en el gestor de variables del despliegue (o en un archivo, `NOMBRE_FILE`), nunca en el
repositorio ni en un chat. Todos necesitan 32 caracteres o más; los que eliges tú, genéralos con
`openssl rand -hex 32`. En el Compose de staging llevan el prefijo `JEV_STAGING_` (por ejemplo
`JEV_STAGING_TELEGRAM_BOT_TOKEN`); un canal configurado a medias impide arrancar la API.

Antes: aplicar la migración `0054` y los permisos de runtime antes que el código, y fijar
`JEV_PANEL_ORIGIN=https://tu-dominio` (se usa en los enlaces de las respuestas).

### Telegram

1. En Telegram, habla con `@BotFather`, `/newbot` y guarda el token; con `/setjoingroups` desactiva los grupos.
2. Configura `JEV_TELEGRAM_BOT_TOKEN` y `JEV_TELEGRAM_WEBHOOK_SECRET` (solo `A-Z a-z 0-9 _ -`) y despliega.
3. Registra el webhook una vez, desde un equipo de confianza. La URL lleva el token: `-K` evita que quede en la
   línea de órdenes.

   ```sh
   printf 'url = "https://api.telegram.org/bot%s/setWebhook"\n' "$BOT_TOKEN" | curl -sS -K - \
     --data-urlencode "url=https://tu-dominio/api/webhooks/telegram" \
     --data-urlencode "secret_token=$WEBHOOK_SECRET" --data-urlencode 'allowed_updates=["message"]'
   ```

4. Vincula tu cuenta desde el panel y prueba con `estado`. Para apagar: `deleteWebhook` y vaciar las variables.

### WhatsApp (Cloud API)

1. En developers.facebook.com crea una app de tipo Business, añade WhatsApp y un número de empresa (tiene coste y
   condiciones de Meta; revísalos).
2. Configura `JEV_WHATSAPP_APP_SECRET` (App settings > Basic), `JEV_WHATSAPP_ACCESS_TOKEN` (token permanente de
   un usuario del sistema con `whatsapp_business_messaging`), `JEV_WHATSAPP_PHONE_NUMBER_ID` (el ID, no el número)
   y `JEV_WHATSAPP_VERIFY_TOKEN` (lo eliges tú). Opcional `JEV_WHATSAPP_API_VERSION` (por defecto `v27.0`). Despliega.
3. En WhatsApp > Configuration pon como Callback URL `https://tu-dominio/api/webhooks/whatsapp`, el mismo verify
   token, y suscribe el campo `messages`.
4. Vincula tu número desde el panel. JEV solo responde a mensajes recibidos (dentro de la ventana de 24 h).

## Comportamiento y límites

- Autenticidad: cabecera `X-Telegram-Bot-Api-Secret-Token`; `X-Hub-Signature-256` sobre los bytes recibidos.
- Cada mensaje se guarda antes de responder 200 (`channel_messages`, clave `update_id` / id de WhatsApp), así que
  una repetición no hace nada y una caída no lo pierde. El contenido se borra al procesarlo. Una respuesta que no
  se puede enviar no se reintenta: `estado` dice qué pasó.
- Límites: 600 peticiones por minuto y canal, 30 mensajes por minuto y remitente (el exceso se descarta),
  256 KB (Telegram) y 3 MB (WhatsApp) por webhook; adjuntos como en Multimodal Intake.
- Los mensajes se procesan de uno en uno por proceso de la API.
- Adjuntos solo desde `api.telegram.org` y `lookaside.fbsbx.com`, sin seguir redirecciones.
- WhatsApp identifica por número (`from`). Un mensaje que llegue solo con identificador de usuario (cuentas con
  nombre de usuario, sin número) se ignora.
- Lo que una persona escribe en el canal queda también en los servidores de Telegram o Meta.
