# Ejecución multiagente (PLT-016)

No hay un orquestador nuevo: cada rol usa su camino existente y el estado se deriva de sus registros.

| Rol | Qué hace hoy | Cuándo le toca |
| --- | --- | --- |
| Arquitecto | ExecutionBlueprint | La tarea no tiene plan |
| Desarrollador | `DEVELOPER_RUN` | Hay un paso ejecutable |
| Verificador | verificación | La tarea está en `VERIFYING` |
| Integrador | `SEND_TO_STAGING`, fusión a `main` | `VERIFIED`, `STAGING`, `APPROVED` |

La revisión (`GET /tasks/:id/review`, campo `coordination`) muestra turno, paso, bloqueos, archivos reservados y
relevos (historial append-only de estados).

## Dependencias

Un paso solo se encola, y el worker solo gasta, si sus dependencias tienen un run `SUCCEEDED` de la **misma revisión**
del plan (`loadRunnableHandoff`). La tarea no pasa a `VERIFYING` hasta que todos los pasos han terminado.
Revisar el plan invalida los pasos ya hechos. El siguiente paso se lanza con
`POST /projects/:p/tasks/:t/next-step` («Ejecutar siguiente paso»); el primero lo elige siempre una persona.

`JEV_AGENT_CHAINING=1` **en la API** encadena los pasos sin pulsar nada (apagado por defecto: cada paso llama al
modelo). El runner no puede crear handoffs ni jobs: al cerrar un run con éxito llama a
`POST /internal/runs/:jobId/next-step` sin elegir nada. La API exige el job `RUNNING` de ese worker, su run
`SUCCEEDED`, la tarea en `RUNNING` y la sesión y el permiso vigentes de quien lo pidió, y encola solo el paso que
ella calcula. Repetir la llamada devuelve el mismo run. No encadena la verificación ni ninguna aprobación.

## Bloqueo de recursos (migración 0047)

Dos tareas de una organización no pueden tener a la vez recursos solapados del mismo repositorio. Lo impone la base
(disparadores al encolar un run y al reservar un commit, bajo un candado por repositorio). La comparación ignora
mayúsculas, barras, `.` y puntos o espacios finales; `*`, `?` y `..` amplían al directorio que los contiene.

Una tarea retiene sus recursos mientras no esté `DONE` ni `REJECTED` **y** tenga un run abierto o un commit que
exista o pueda existir en su rama. Sin caducidad. Un run que muere o falla sin publicar los libera al cerrarse.
`DISCARD_TASK` (`project:admin`, con motivo) rechaza una tarea sin run abierto en `RUNNING`, `VERIFYING`,
`CHANGES_REQUESTED`, `BLOCKED` o `FAILED`; la rama y la pull request quedan en GitHub. Es la salida cuando dos tareas de
varios pasos esperan cada una lo que retiene la otra.

## Despliegue y límites

Aplicar 0047 (después de 0046) antes que el código: la revisión usa sus funciones. No necesita permisos nuevos. Las tareas
existentes con commits publicados retienen recursos desde la migración; si dos ya se solapan, ninguna puede
volver a ejecutarse hasta descartar o terminar una. No cubre commits hechos fuera de un run del desarrollador.
«Volver a trabajar» corrige el último paso ejecutado con sus recursos.
