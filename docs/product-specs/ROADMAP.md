# JEV Development Platform — ROADMAP

**Versión:** 3.0  
**Estado:** Canonical Development Roadmap  
**Rama canónica:** `main`  
**Fecha:** 2026-10-05  
**Fuente Foundation:** `novo34/base-skills_klever@main` — `FND-071` Development Control Gate DONE

---

## 1. Reglas del roadmap

Este roadmap implementa los contratos Foundation en `jev-platform`.

Ninguna fase se considera terminada por existir un contrato Foundation. Cada fase Platform requiere runtime/integración real y exit criteria verificable.

La trazabilidad objetivo es:

```
PRD capability
→ SPEC REQ
→ ROADMAP phase
→ PLT backlog task
→ future Task/Test/Evidence
```

PLT-001 está aceptado. PLT-002 solo puede iniciarse mediante el Development Control Gate / NEXT_TASK y autorización explícita del operador.

## Prioridad de ejecución ajustada (2026-11-17)

El operador decidió el 17 de noviembre de 2026, en la fase de investigación previa al desarrollo, adelantar dos bloques porque el coste de tokens es clave para la viabilidad económica del proyecto: (1) la caché de prompts en el Model Gateway y (2) la Fase 10 (Execution Blueprint / Replanning / Context Runtime, con Context Packs acotados). Las mejoras detectadas en la auditoría previa están en [MEJORAS-PRE-DESARROLLO-2026-11](../architecture/MEJORAS-PRE-DESARROLLO-2026-11.md).

Orden de ejecución propuesto:

1. La tarea en curso según PROGRESO.md/NEXT_TASK no se interrumpe (PLT-012 ya está cerrada, Foundation #29; hoy NEXT_TASK es PLT-052).
2. PLT-052: caché de prompts en el gateway y adaptador Anthropic con caché (Fase 17, REQ-CACHE-001..007).
3. PLT-040 y PLT-041: Fase 10, Context Runtime con Context Packs acotados (REQ-CTX-009 y REQ-CTX-010).
4. Guard de presupuesto mínimo (PLT-017): al menos el hard stop previo a llamadas pagadas.
5. Fases 12 y 20, ejecución de agentes con gasto.

Reglas de este ajuste:

- La numeración de las fases no cambia; solo cambia el orden en que se ejecutan. Después del paso 5 se retoma el orden numérico.
- Ninguna ejecución automatizada de agentes con gasto (Fases 12 y 20) debe empezar antes de los pasos 2 a 4.
- **Reflejado en Foundation** (novo34/base-skills_klever#28): PLT-052 (caché de prompts), PLT-040, PLT-041 (Fase 10), PLT-017, después PLT-042 (Fase 12) y PLT-014 (Fase 20). NEXT_TASK manda. La tarea en curso PLT-012 ya está cerrada (Foundation #29).

---

# Fase 1 — Document Freeze

**Backlog:** PLT-001  
**Dependencia:** FND-070 DONE

## Objetivo
Congelar PRD/SPEC/ROADMAP alineados con Foundation final.

## Incluye
- Foundation/Platform boundary;
- lifecycle final;
- permanent staging;
- human approval;
- selective promotion;
- multi-repo;
- multimodal/channels;
- contract drift;
- IntentBrief / AcceptanceContract;
- Execution Blueprint / PlanRevision;
- Adaptive Workflow / Context Compiler;
- capability composition / harness contracts;
- artifact conversation / living documentation;
- Requirement Graph / decision provenance;
- skill health / evidence-based learning / counterfactual evaluation;
- supervised self-improvement;
- repository hygiene / duplication / cleanup debt.

## Exit criteria
- PRD/SPEC/ROADMAP misma versión;
- IDs SPEC únicos;
- no contradicciones críticas;
- PLT backlog compatible;
- revisión manual aceptada.

---

# Fase 2 — Platform Skeleton

**Backlog:** PLT-002  
**Depende de:** PLT-001, FND-071

## Objetivo
Crear estructura de Web, API, workers y packages compartidos.

## Exit criteria
- local development inicia;
- servicios separados;
- health checks;
- CI base verde.

---

# Fase 3 — PostgreSQL Canonical Persistence

**Backlog:** PLT-003  
**Depende de:** PLT-002

## Objetivo
Crear estado empresarial persistente.

## Exit criteria
Persisten y migran entidades canónicas, incluyendo Organization, User, Client, Project, Repository, Environment, Order, Requirement, Task, TaskRun, Approval, Promotion, AuditEvent, CostEvent y Notification.

---

# Fase 4 — Authentication + RBAC

**Backlog:** PLT-004  
**Depende de:** PLT-003

## Exit criteria
- login real;
- roles server-side;
- project/client scope;
- pruebas de autorización.

---

# Fase 5 — Control Plane + Audit Base

**Backlog principal:** PLT-005 + base temprana de PLT-030  
**Depende de:** PLT-003, PLT-004

## Objetivo
Centralizar commands, authz y audit desde el principio.

## Exit criteria
- API → Control Layer;
- ninguna mutation bypassa authorization;
- errores estables;
- mutations emiten audit append-only.

---

# Fase 6 — Queue / Workers

**Backlog:** PLT-006  
**Depende de:** PLT-003

## Exit criteria
- long jobs fuera del request thread;
- retry/idempotency;
- persistent worker state;
- correlation IDs.

---

# Fase 7 — Project Registry / Multi-Repo / Environments

**Backlog:** PLT-007  
**Depende de:** PLT-003, FND-024/FND-025

## Exit criteria
- proyectos persistentes;
- múltiples repos;
- roles frontend/backend/infra/other;
- environments por project/repository.

---

# Fase 8 — Work Orders / Tasks Persistence

**Backlog:** PLT-008  
**Depende de:** PLT-003

## Exit criteria
- Work Orders/Tasks persistentes;
- lifecycle completo;
- acceptance criteria/REQ IDs;
- history;
- illegal transition rejection.

---

# Fase 9 — Adaptive Intent + Acceptance Runtime

**Backlog:** PLT-040  
**Depende de:** PLT-005, PLT-008, FND-034/FND-035

## Objetivo
Convertir órdenes humanas en IntentBrief y AcceptanceContract persistentes antes de implementación.

## Exit criteria
- ambiguity/change radius/documentation depth persistidos;
- criterios observables con verification method;
- material ambiguity bloquea ejecución;
- no se generan specs pesadas para cambios L0 sin necesidad.

---

# Fase 10 — Execution Blueprint / Replanning / Context Runtime

**Backlog:** PLT-041  
**Depende de:** PLT-006, PLT-008, PLT-040, FND-044..047

> **Prioridad adelantada (2026-11-17).** Por decisión del operador esta fase se ejecuta tras la caché de prompts (PLT-052; PLT-012 ya está cerrada), y antes de cualquier ejecución automatizada de agentes con gasto (Fases 12 y 20). Ver [Prioridad de ejecución ajustada](#prioridad-de-ejecución-ajustada-2026-11-17). Reflejado en Foundation (novo34/base-skills_klever#28): PLT-052 (caché de prompts), PLT-040, PLT-041 (Fase 10), PLT-017, después PLT-042 (Fase 12) y PLT-014 (Fase 20). NEXT_TASK manda.
>
> **Dependencias revisadas.** Las dependencias declaradas (PLT-006, PLT-008, PLT-040, FND-044..047) pertenecen a fases anteriores; ninguna exige una fase posterior. Sin embargo, algunas fuentes de contexto viven en fases posteriores (Requirement Graph y Decision Ledger, Fase 13; Reuse Engine, Fase 14; Workspace Engine, Fase 19; presupuesto, Fase 25). Se resuelve con alcance mínimo: el ContextPack de esta fase se construye solo con fuentes ya disponibles (Project Registry, Work Orders, IntentBrief/AcceptanceContract, especificaciones y reglas del repositorio, lectura de GitHub de solo lectura). Las fuentes de fases posteriores quedan como tipos de elemento declarados pero no obligatorios; cuando existan se incorporan sin cambiar el contrato del ContextPack. El tamaño del ContextPack se mide por separado en cada handoff (REQ-CTX-010), con el tokenizador o contador del modelo elegido, o con una estimación declarada si el proveedor no ofrece contador, y se registra como dato propio frente a su presupuesto (REQ-CTX-009). El uso del proveedor que registra el Model Gateway (PLT-009) se conserva como dato de la llamada completa.

## Exit criteria
- ExecutionBlueprint versionado;
- DAG/cycles/resource conflicts validados;
- handoff ligado a exact blueprint revision + ContextPack;
- PlanRevision append-only;
- stale plan bloqueado;
- bounded retrieval y missing REQUIRED context bloquean ejecución.

---

# Fase 11 — Adaptive Workflow Compiler

**Backlog:** PLT-041  
**Depende de:** Fase 10

## Exit criteria
- workflow compilado desde intent/risk/change radius/capabilities/evidence/budget;
- LIGHT/STANDARD/DEEP/CRITICAL;
- risk solo eleva profundidad/gates;
- UI añade browser evidence;
- behavior change añade regression evidence;
- architecture change añade architecture evidence.

---

# Fase 12 — Capability Composition + Harness Runtime

**Backlog:** PLT-042  
**Depende de:** PLT-009, PLT-041

## Exit criteria
- role authority != technical capability;
- permission ceiling enforceado;
- Claude Code/Codex/Cursor adapters declaran capabilities reales;
- missing capability produce typed BLOCKED/UNSUPPORTED;
- harness nunca gobierna authz/risk/audit/approval.

---

# Fase 13 — Requirement Graph + Decision Ledger

**Backlog:** PLT-044  
**Depende de:** PLT-003, PLT-008, PLT-030

## Exit criteria
- Goal → PRD → SPEC → ADR → Roadmap → Task → Code → Test → Evidence → Release persistido;
- impact traversal;
- missing trace detectable;
- decisions append-only/scoped;
- supersession cycle rechazado.

---

# Fase 14 — Repository Hygiene + Reuse Engine

**Backlog:** PLT-048  
**Depende de:** PLT-011, PLT-014, PLT-015

## Exit criteria
- reuse-first antes de nuevas superficies;
- dead code/orphans/temporaries/duplicates clasificados;
- replaced code eliminado o justificado;
- dynamic/reflection code no auto-borrado;
- cleanup debt baseline/delta;
- hygiene evidence consumible por Verifier.

---

# Fase 15 — Artifact Review + Living Documentation Base

**Backlog:** PLT-043 (backend contracts/base; UI completa después del Dashboard)  
**Depende de:** PLT-040 + Requirement Graph base

## Exit criteria
- artifact revisions persistentes;
- comentarios ligados a revision/selector;
- explicit APPROVE / REQUEST_CHANGES / REJECT;
- DocumentationImpact calculado;
- drift crítico bloquea release.

---

# Fase 16 — Secrets Management

**Backlog:** PLT-032  
**Depende de:** PLT-002

## Exit criteria
- provider/GitHub/hosting secrets fuera del repo;
- UI/API autorizada para configurar, rotar, eliminar y probar secrets sin reexponer su valor;
- metadata separada del material secreto cifrado y cambios auditados;
- scoped injection;
- production secrets excluidos de development workspaces.

---

# Fase 17 — Real Model Gateway

**Backlog:** PLT-009 + PLT-017 para budget integration  
**Depende de:** skeleton + Foundation provider profiles

## Objetivo
Adapters reales DeepSeek, OpenAI/Codex, Qwen y GLM. PLT-009 establece además la capa mínima cifrada de credenciales y el contrato backend que consumirá la UI; PLT-032 la amplía sin reemplazarla.

## Exit criteria
- DeepSeek y OpenAI/Codex end-to-end;
- Qwen/GLM habilitables sin cambiar agent contracts;
- timeout/retry/typed errors/fallback/circuit breaker;
- usage/cost;
- budget guard antes de paid calls;
- caché de prompts (prioridad adelantada, REQ-CACHE-001..007): prefijo estable (sistema, reglas, skills y especificación) y contenido variable al final; adaptador Anthropic con `cache_control` desde su primera versión; registro de tokens de entrada, salida, escritura y lectura de caché por llamada, tarea y proyecto; métrica de tasa de acierto; un fallo de caché no bloquea la llamada pero se registra; la falta de una tarifa aplicable (incluidas las de caché) sí bloquea la llamada pagada, y «no estimable» solo se usa para respuestas inesperadas ya recibidas, con motivo y alerta.

---

# Fase 18 — GitHub App

**Backlog:** PLT-010  
**Depende de:** PLT-002, secrets

## Exit criteria
- install flow;
- installation tokens temporales;
- branch/commit/PR/check/merge reales;
- direct main/master impossible;
- audit.

---

# Fase 19 — Workspace Engine

**Backlog:** PLT-011  
**Depende de:** PLT-006, PLT-010, secrets

## Exit criteria
- container por writable Task;
- repo/branch asignados;
- install/test;
- CPU/RAM/network/timeout;
- scoped secrets;
- cleanup.

---

# Fase 20 — Architect + Developer Runtime

**Backlog:** PLT-014 + Architect Platform runtime requerido por SPEC  
**Depende de:** Model Gateway, GitHub App, Workspace Engine

## Exit criteria
- plan estructurado;
- context/skills;
- Developer modifica proyecto real de prueba;
- tests;
- commit + PR;
- cost/audit/traceability.

---

# Fase 21 — Real Verification Engine

**Backlog:** PLT-015  
**Depende de:** workspace + staging prerequisites

## Exit criteria
- Verifier independiente read-only;
- collectors reales CI/unit/integration/API/DB/browser/E2E;
- evidence bundle;
- incomplete implementation rejected aunque build pase.

---

# Fase 22 — Permanent Staging

**Backlog:** PLT-012  
**Depende de:** Project Registry, GitHub App, staging Foundation contracts

## Exit criteria
- staging permanente por proyecto;
- staging branch;
- URL online;
- backend staging;
- staging DB separada;
- migrations/seeds;
- health checks;
- online E2E;
- readiness evidence.

---

# Fase 23 — Human Review / Approval

**Backlog:** PLT-021  
**Depende de:** PLT-012, Dashboard base

## Exit criteria
- exact staging URL/evidence/revision visible;
- APPROVED / CHANGES_REQUESTED / REJECTED;
- stale approval invalidation;
- no production bypass.

---

# Fase 24 — Selective Promotion / Production

**Backlog:** PLT-013  
**Depende de:** staging + approval + FND-028

## Exit criteria
- Promotion ligada a Task/source PR/approved commit/migrations/approval;
- production PR task-specific;
- no whole-staging promotion;
- PROMOTED_TO_MAIN requerido para DONE;
- rollback path.

---

# Fase 25 — Budget / Costs

**Backlog:** PLT-017 + PLT-023  
**Depende de:** PostgreSQL + Model Gateway

## Exit criteria
- budgets persistentes;
- hard stop real;
- warnings/audit;
- costes por project/order/task/provider/model/period.

---

# Fase 26 — Notifications / Attention Center

**Backlog:** PLT-018  
**Depende de:** PostgreSQL + audit/control events

## Exit criteria
- notifications automáticas;
- approvals/failures/budgets/stale evidence;
- links al contexto correcto.

---

# Fase 27 — Multiagent / Conflicts

**Backlog:** PLT-016  
**Depende de:** Developer + Verifier

## Exit criteria
- Architect/Developer/Verifier/Integrator reales;
- DAG;
- locks;
- handoffs;
- parallel work;
- conflict resolution.

---

# Fase 28 — Dashboard

**Backlog:** PLT-019  
**Depende de:** Control Plane, Project Registry, Tasks, Notifications

## Exit criteria
Dashboard muestra Projects, Orders, running/blocked Tasks, approvals, staging, costs y Attention Center desde read models/API canónicos.

---

# Fase 29 — Project Control Center

**Backlog:** PLT-020  
**Depende de:** Dashboard

## Exit criteria
Overview, Orders, Requirements, Tasks, GitHub, Agents, Staging, Quality, Costs, Activity y Settings por proyecto.

---

# Fase 30 — Quality Center

**Backlog:** PLT-022  
**Depende de:** Verification + Dashboard

## Exit criteria
- Requirement→code→test→verification visible;
- missing/unverified/failed filterable;
- staging/promotion state visible.

---

# Fase 31 — Reports

**Backlog:** PLT-023  
**Depende de:** canonical data + Dashboard

## Exit criteria
Project report reproducible desde datos canónicos con calidad, progreso, costes y promotion status.

---

# Fase 32 — Command Center

**Backlog:** PLT-024  
**Depende de:** Control Plane + Foundation command contracts

## Exit criteria
natural language → structured intent → validation → authorization → Control Layer execution; ambiguous/sensitive confirmation; audit completo.

---

# Fase 33 — Multimodal Intake

**Backlog:** PLT-025  
**Depende de:** Control Plane + Foundation multimodal contracts

## Exit criteria
Text/image/screenshot/file/link; attachment roles; visual work types; Work Orders estructurados.

---

# Fase 34 — Image Workflows

**Backlog:** PLT-028, PLT-029  
**Depende de:** Multimodal Intake

## Exit criteria
- generation/edit provider real;
- original/target/reference preservados;
- target component definido;
- assets linked;
- staging review obligatorio.

---

# Fase 35 — Telegram / WhatsApp

**Backlog:** PLT-026, PLT-027  
**Depende de:** Multimodal Intake

## Exit criteria
- adapters reales;
- input/output solamente;
- no bypass de auth/control/audit;
- staging review links soportados.

---

# Fase 36 — Observability + Security Hardening

**Backlog:** PLT-031, PLT-033  
**Depende de:** skeleton/workers/auth/GitHub/workspace/secrets

## Exit criteria
- structured logs;
- correlation IDs;
- latency/error/job/cost metrics;
- authz/tenant/secrets/command injection tests;
- critical findings block release.

---

# Fase 37 — Backups / Rollback

**Backlog:** PLT-034  
**Depende de:** PostgreSQL, staging, promotion

## Exit criteria
- backup/restore probado;
- failed deployment rollback;
- audited rollback.

---

# Fase 38 — Skill Health + Evidence-Based Learning

**Backlog:** PLT-045  
**Depende de:** PLT-023, PLT-030, PLT-044

## Exit criteria
- skill activation/success/false/missed metrics persistentes;
- cost/latency/corrections/overlap/freshness medibles;
- KEEP/IMPROVE/MERGE/RETIRE/DEFER como recomendaciones con evidencia;
- LearningCandidate scope/confidence/evidence/contradictions/source-events;
- project learning no se convierte silenciosamente en global;
- ImprovementCandidate no tiene autoridad de autoaplicación.

---

# Fase 39 — Replay Corpus + Counterfactual Evaluation

**Backlog:** PLT-046  
**Depende de:** PLT-015, PLT-045

## Exit criteria
- replay corpus versionado;
- baseline y candidate ejecutados sobre mismos scenarios;
- quality/safety/cost/latency/corrections/completion comparables;
- critical safety/quality regression produce FAIL;
- reports reproducibles y auditables;
- corpus no puede reescribirse silenciosamente durante evaluación.

---

# Fase 40 — Adaptive Engineering Control Center

**Backlog:** PLT-049 + finalización UI de PLT-043  
**Depende de:** PLT-022, PLT-043, PLT-044, PLT-045, PLT-048

## Exit criteria
- Project Control Center muestra intent depth, blueprint revision y context state;
- AdaptiveWorkflow/gates/evidence visibles;
- Requirement Graph navegable;
- artifact conversations/revisions visibles;
- repository health/cleanup debt visible;
- skill health e improvement proposals visibles;
- Attention Center agrega missing context, stale plan, hygiene regression y eval/canary failures.

---

# Fase 41 — Supervised Self-Improvement Canary Runtime

**Backlog:** PLT-047  
**Depende de:** PLT-046, security hardening, backup/rollback

## Exit criteria
- self-improvement siempre R4;
- proposal → review → benchmark → human approval → isolated canary → monitoring;
- protected controls no modificables unilateralmente;
- rollback proof previo al canary;
- canary FAIL fuerza rollback;
- promotion permanece human-gated y auditable.

---

# Fase 42 — Controlled Pilot Repo

**Backlog:** PLT-035  
**Depende de:** core end-to-end stack

## Exit criteria

```
Order
→ Task
→ real workspace
→ real provider
→ implementation
→ tests
→ PR
→ independent verification
→ permanent staging
→ readiness evidence
→ human review
→ selective production promotion
→ PROMOTED_TO_MAIN
→ DONE
→ costs/audit/traceability
```

---

# Fase 43 — Espacore

**Backlog:** PLT-036  
**Depende de:** controlled pilot

## Exit criteria
- Espacore staging/test data;
- una Task real low/medium-risk end-to-end;
- production human-gated.

---

# Fase 44 — Nuvurent

**Backlog:** PLT-037  
**Depende de:** Espacore

## Exit criteria
- staging DB/test users;
- workflow real con persistencia;
- end-to-end evidence.

---

# Fase 45 — JEV Self-Development Safety Mode

**Backlog:** PLT-038  
**Depende de:** Nuvurent + security + backup/rollback

## Exit criteria
- highest-risk policy;
- independent Verifier;
- mandatory human approval;
- proven rollback;
- JEV no puede debilitar sus propios gates unilateralmente.

---

# Fase 46 — MVP Release Readiness

**Backlog:** PLT-039  
**Depende de:** P0 gates del master backlog

## Exit criteria
- end-to-end MVP demostrado;
- P0 release gates verdes;
- contract drift checks verdes;
- limitaciones conocidas documentadas.

---

## Definition of Done global

Una capability Platform solo se considerará terminada cuando:

- SPEC REQs asociados identificados;
- implementación real;
- tests;
- CI;
- evidence;
- security review cuando aplique;
- audit;
- docs actualizados;
- source grounding y reuse decision cuando se cree nueva superficie;
- cleanup evidence para código reemplazado/temporales;
- hygiene gate sin deuda nueva injustificada;
- requirement trace actualizado;
- exact blueprint revision usada;
- staging/human review/promotion cuando el cambio afecte producción.

---

## Estado después de PLT-001

Después de aceptar manualmente esta actualización documental:

- Foundation v8 Adaptive: release-ready mediante FND-070;
- Platform docs: candidate freeze v3.0;
- PLT-001: pendiente únicamente de revisión/aceptación manual;
- PLT-002: siguiente tarea después de cerrar PLT-001;
- PLT-040..049: incorporadas al master backlog para que las capacidades adaptativas no se pierdan durante la construcción de Platform.

---

## Ampliación propuesta — memoria y continuidad de agentes (2026-12-28)

**Estado: planificación documental; pendiente de registrar tareas de seguimiento en Foundation mediante PlanRevision.** Estos identificadores son entregas de diseño, no tareas PLT ni trabajo autorizado para saltar NEXT_TASK. El resolver comprobado en Foundation `fcca4f34d51fc2dd1b78d58b2b6716236b04ad09` sigue señalando PLT-036. No se reabren ni se cambian estados DONE históricos por añadir criterios nuevos.

La [PR #26](https://github.com/novo34/jev-platform/pull/26) conserva su alcance de reparación y experiencia del agente; sigue pendiente y con conflictos respecto a main. Estas entregas la complementan y no dependen de darla por aceptada. Alcance transversal: todos los proyectos/repositorios autorizados, UI, API, lógica de negocio, datos, integraciones, infraestructura y documentación.

| Entrega / prioridad propuesta | Resultado y trazabilidad | Dependencias técnicas | Prueba de salida |
| --- | --- | --- | --- |
| RSC-MEM-01 / P1 | Copia de memoria compartida, sincronización y continuidad. PRD §39; SPEC REQ-MSY-001 a 004. | Authz/secretos PLT-004/032; contexto PLT-040; revisiones/decisiones PLT-043/044; harness PLT-042. | Dos agentes concurrentes y uno que retoma: sin pérdida; offline/reintentos idempotentes; conflictos conservados; readback; ausencia local no borra remoto; aislamiento de proyectos y endpoint. |
| RSC-MEM-02 / P1 | Recuperación de fragmentos con encabezados y citas exactas. PRD §40; SPEC REQ-MRT-001 a 004. | Context Compiler PLT-040; provenance PLT-044; evaluación PLT-046. Puede diseñarse antes de MEM-01, pero la validación integrada exige revisiones estables. | Evidencia al final de documentos largos; invalidación por revisión/permisos; sin duplicados ni fuga entre proyectos; comparación de recall, citas, tokens, coste y latencia con baseline. |
| RSC-MEM-03 / P1 | Utilidad por memoria y prevención de errores reintroducidos. PRD §41; SPEC REQ-MUT-001 a 004. | Auditoría PLT-030; learning PLT-045; revisión PLT-043; evaluación PLT-046; identidad/revisión de MEM-01. | Eventos repetidos no inflan; corrección humana vinculada a fuentes nuevas; fuente rechazada no regresa automáticamente; retractación auditable; reglas globales conservan gates. |
| RSC-MEM-04 / P2 | Consolidación programable, acotada, detenible y reversible. PRD §42; SPEC REQ-MMT-001 a 004. | MEM-01/02/03; budgets PLT-017; locks PLT-016; propuestas/revisión PLT-043/045; rollback PLT-034; PLT-047 cuando afecte self-improvement; atención PLT-018/049. | Lease único con fencing; límites impuestos por servidor; parada efectiva sin reinicio automático; caída/reanudación sin duplicados; rollback conserva cambios posteriores; propuestas protegidas no se autoaplican. |

**Secuencia:** definir contratos/esquemas y criterios medibles en Foundation; implementar MEM-01 y MEM-02; añadir MEM-03; habilitar MEM-04 primero en modo propuesta dentro de un proyecto de prueba. El orden ejecutable y sus IDs PLT se decidirán en el backlog canónico, conservando las tareas actuales. Las dependencias ya DONE no significan que estas ampliaciones existan.

**Criterio de entrega conjunto:** migraciones y permisos si aplican; contratos API/errores tipados y adaptadores; pruebas de integración con persistencia real y concurrencia; evaluación versionada contra baseline; evidencia del SHA revisado; CI y revisión independiente; documentación de activación, límites, costes y rollback. Los límites numéricos serán configurables y se fijarán en el AcceptanceContract; no se copian automáticamente los umbrales de RSC.

La automatización de memoria rutinaria usará autorización delegada por política y avisará solo ante excepciones accionables. Las promociones a producción, auto-mejora y controles protegidos conservan sus aprobaciones actuales. Telegram transportará los enlaces/diffs cuando esté habilitado y validado; esta ampliación no lo declara operativo.

### Evidencia de origen y diferencia respecto a JEV

Referencias comprobadas el 2026-12-28, fijadas a commit:

- [Harness: almacén de wiki sincronizado](https://github.com/ericrisco/rsc-harness/blob/2a1b254929d998ca7168b47c260bec3db804c0ec/targets/brain-store.mjs): cola offline, revisión base, fusión de tres vías, readback y borrado explícito. Se adapta como copia de memoria, manteniendo la autoridad canónica de JEV.
- [Brain #97: fragmentación](https://github.com/ericrisco/rsc-brain/commit/c1765604c815d1c8f59343b63ce7f6213121583e), [código de fragmentos](https://github.com/ericrisco/rsc-brain/blob/5ca8199d8c6c64aad97290bd8c6f9070c92d210c/src/domain/pieces.ts): completa el retrieval presupuestado existente con cobertura documental y selectores.
- [Brain #107: utilidad y fuentes deshechas](https://github.com/ericrisco/rsc-brain/commit/93e85ac937c522bfe536517ca3ebec10222c9399), [registro de evidencia](https://github.com/ericrisco/rsc-brain/blob/5ca8199d8c6c64aad97290bd8c6f9070c92d210c/src/domain/evidence.ts), [fuentes revertidas](https://github.com/ericrisco/rsc-brain/blob/5ca8199d8c6c64aad97290bd8c6f9070c92d210c/src/domain/undone-sources.ts): amplía la salud por skill de JEV a evidencia por memoria y evita ciclos de corrección repetida.
- [Brain #108: Sleep](https://github.com/ericrisco/rsc-brain/commit/d6c1222a677d2a318f45ec9b6bc9f4d5e4980ca0), [ejecución acotada](https://github.com/ericrisco/rsc-brain/blob/5ca8199d8c6c64aad97290bd8c6f9070c92d210c/src/domain/sleep.ts): añade mantenimiento agrupado y reversible, subordinado al Control Layer, budgets, revisiones y política de JEV.

No se atribuyen porcentajes de mejora ni estado IMPLEMENTED/VERIFIED hasta completar las pruebas correspondientes.
