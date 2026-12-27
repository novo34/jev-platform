# PLT-039: estado del MVP

2026-12-27. **El MVP no se declara completo.** El circuito funciona con servicios reales hasta `main`; falta producción.

## Definición (SPEC, sección 46)

| Requisito | Estado | Evidencia |
|---|---|---|
| REQ-MVP-001 a 003: circuito, workspace, proveedor, PR y verificación reales | Demostrado | [PLT-035-PILOT.md](PLT-035-PILOT.md) |
| REQ-MVP-004 y 005: staging permanente y revisión humana vigente | Demostrado | Igual; el operador aprobó el commit exacto |
| REQ-MVP-006: promoción selectiva a producción | **Parcial** | Una sola PR llegó a `main`; la demo no tiene producción y no se desplegó en ninguna |
| REQ-MVP-007: `DONE` solo tras `PROMOTED_TO_MAIN` | Demostrado | Igual |
| REQ-MVP-008: costes y auditoría visibles | Demostrado | Igual |

## Puertas P0

- Backlog: PLT-039 es la única tarea P0 sin cerrar.
- CI de `main`: se exige en verde antes de cada despliegue.
- Seguridad: ningún hallazgo crítico ni alto abierto en [findings.json](security/findings.json).
- Producción: **abierta**. [PRODUCTION-ONLINE-PREFLIGHT.md](PRODUCTION-ONLINE-PREFLIGHT.md) no se ha ejecutado (issue 11).

## Limitaciones conocidas

- Los agentes están apagados en `jev.iare.io`. Ese servidor no tiene memoria para ellos: necesitan una máquina propia,
  el rol `jev_runner` y la clave del firmante fuera de la API y de los agentes.
- SEC-004, SEC-008 y SEC-009 (medios) siguen abiertos y solo afectan con agentes encendidos. Aceptarlos o no
  corresponde al operador. SEC-005 a SEC-007 (bajos) también siguen abiertos.
- La conexión con GitHub desde el panel no se ha recorrido con la App real; en el piloto se sembró por SQL.
- No se han probado con servicios reales: Telegram, WhatsApp, imágenes, un segundo proveedor, un proyecto con varios
  repositorios, un cambio con migraciones ni la vuelta atrás de staging.
- Un contrato antiguo con evidencias en forma de frase no puede verificarse: hay que repetir el pedido.
- El auto-desarrollo (PLT-038) está en el código y apagado.

## Decisiones del operador

1. En qué máquina corren los agentes y si acepta SEC-004, SEC-008 y SEC-009.
2. Qué entorno cuenta como producción y cuándo se abre.
3. Pilotos de Espacore (PLT-036) y Nuvurent (PLT-037): repositorio, datos de prueba y una tarea real para cada uno.
