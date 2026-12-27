# PLT-035: prueba completa con servicios reales

2026-12-27. Repositorio controlado: `novo34/jev-staging-demo`. Autorizada por el operador en el chat, con un gasto
máximo de 5 CHF.

## Recorrido

Pedido: «Muestra en la portada cuántos saludos hay… y añade una prueba». Tarea `588d8a1b-91b4-4671-9f47-2ffbb2ffb770`.

| Paso | Evidencia |
|---|---|
| Pedido | Intención y contrato generados con cuatro criterios; una persona confirmó el inicio |
| Rama, cambio y pruebas | Agente desarrollador en un contenedor aislado; commit `17767d07ae4b12ed9c7af6172430f77e77e0c16f`, `npm test` con salida 0 |
| Pull request | [PR 5](https://github.com/novo34/jev-staging-demo/pull/5), abierta por la GitHub App, CI `validate` en verde |
| Verificación | Otro agente juzgó cumplidos los cuatro criterios; informe firmado por un proceso aparte (`independent-qa`) |
| Staging | `https://demo-staging.iare.io`, revisión `98abb6a242d2d595c564a0233ba59a41d251803a`; despliegue, base de datos, migraciones, datos de prueba, salud y prueba en línea superados; leída desde fuera: «Total de saludos: 3» |
| Aprobación humana | El operador aprobó en el chat ese cambio exacto; el asistente pulsó «Aprobar» en su nombre y así consta en la decisión |
| Promoción selectiva | Solo la PR 5: `main` en `297381fd307695db944f9bc5ceebb64f774e0ff5`, fusionada por la App con `main` protegida |

**Costes:** 0,214292 CHF en 13 llamadas, tres intentos incluidos; la tarea terminada, 0,047450 CHF. Visibles por tarea.
**Auditoría:** 27 eventos de la tarea, desde el plan hasta la fusión.
**Trazabilidad:** el requisito `REQ-TOTAL-3` enlaza con tarea, código, prueba y evidencia verificadas.

## Fallos encontrados

1. El staging de proyectos no servía detrás de un túnel que termina el HTTPS (PR 103).
2. El contrato pedía evidencias en forma de frase, que el verificador no puede producir (PR 104). Primer intento rechazado.
3. El verificador ofrecía citas que el servidor no admite (PR 105). Segundo intento rechazado.
4. Repetir la clave de un requisito daba un error 500 después de pagar (PR 105).
5. La revisión no enseñaba los criterios ni el juicio del verificador (PR 106).

Los dos intentos rechazados se descartaron con `DISCARD_TASK`; sus PR (3 y 4) no se fusionaron.

## Qué no demuestra

- JEV y sus agentes corrieron en el PC del operador, no en el servidor: `jev.iare.io` sigue con los agentes apagados.
- La organización, el usuario y la conexión con GitHub (instalación, identidad e identificador del repositorio) se
  sembraron por SQL: la vuelta de la autorización de GitHub necesita la dirección pública de la App.
- El desplegador habló con Dokploy por HTTP a su dirección de Tailscale.
- Un cambio pequeño, de riesgo R1, sin migraciones; no hubo despliegue a producción ni vuelta atrás.
- No se probaron Telegram, WhatsApp, imágenes ni un segundo proveedor de modelos.
