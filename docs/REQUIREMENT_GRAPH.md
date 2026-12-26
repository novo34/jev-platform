# Grafo de requisitos y registro de decisiones (PLT-044)

API de lectura y escritura sobre los contratos `requirement-graph` y `decision-record` de Foundation.
La pantalla del Quality Center es PLT-022.

## Qué se guarda y qué se deriva

La migración 0045 guarda solo nodos de documentos (`BUSINESS_GOAL`, `PRD_CAPABILITY`, `ADR`, `ROADMAP_PHASE`),
sus aristas y las decisiones. En cada lectura se deriva el resto:

| Nodo | Origen |
|---|---|
| `SPEC_REQUIREMENT` | `requirements` |
| `TASK` | `task_requirements` (sin tareas rechazadas o canceladas) |
| `CODE` | `github_operations` que publican commits |
| `TEST`, `EVIDENCE` | última verificación de la tarea (`task_runs`); `TEST` = evidencias `TEST` y `E2E` |
| `RELEASE` | último despliegue de la tarea en un entorno `production` (staging no es una release) |

En una arista `from relation to`, `from` depende de `to`. Las aristas guardadas admitidas son:
PRD `REFINES` objetivo, requisito `REFINES` PRD, ADR `DECIDES` requisito, fase `PLANS` requisito o ADR, y
`DEPENDS_ON` entre nodos del mismo tipo. No hay borrado de nodos ni de aristas.

## Rutas (bajo `/projects/:projectId`)

Lectura con `project:read`, salvo CLIENT (403, como en los demás paneles internos); escritura con `project:write`.

- `GET /requirement-graph`: nodos y aristas. Con más de 5000 filas en una consulta responde 422, nunca recorta.
- `GET /requirement-graph/nodes/:nodeId/impact?depth=`: lo que depende del nodo, con distancia (máx. 20).
- `POST /requirement-graph/nodes` `{type,key,label}` y `POST /requirement-graph/edges` `{from,to,relation}`.
- `GET /requirement-trace?limit=&after=`: eslabones de cada requisito (`PRESENT`, `VERIFIED`, `UNVERIFIED`,
  `FAILED`, `MISSING`), paginado por clave.
- `GET /decisions?current=&scope=&limit=&before=`: por defecto las vigentes (`APPROVED` o `LOCKED` sin sustituta).
- `POST /decisions`: solo añade. `supersedes` admite una decisión del mismo proyecto y ámbito, una sola vez.
  Una vigente solo la sustituye otra vigente. Bloquear (`LOCKED`) o reabrir una bloqueada exige `project:admin`.

## Límites de la traza

- Se toma lo peor de todas las tareas del requisito. Un commit posterior al verificado deja prueba y evidencia
  en `UNVERIFIED`; los commits hechos fuera de JEV no se ven.
- `TEST` dice que las pruebas de la tarea pasaron (una obligatoria sin ejecutar queda `MISSING`), no que cubran el requisito. No existe relación canónica entre
  prueba y criterio, así que `criterionCoverage` es siempre `MISSING`.
- El impacto de una fase o un ADR incluye lo que planifica o decide. El de un requisito incluye su fase, no los
  demás requisitos de esa fase.
