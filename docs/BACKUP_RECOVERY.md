# Copia, restauración y rollback (PLT-034)

## Base de datos de JEV

El guion [deploy/staging/db-backup.sh](../deploy/staging/db-backup.sh) usa `pg_dump` en formato custom. Necesita
`sh`, `sha256sum` y las herramientas de PostgreSQL de la misma versión que el servidor: con otra, no copia.

```text
db-backup.sh backup <directorio> [--keep N]
db-backup.sh restore <fichero.dump>
```

La conexión sale de las variables de libpq (`PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`) o de `JEV_DB_URL` sin
contraseña. La contraseña solo va en `PGPASSWORD` o `PGPASSFILE`.

### Staging, dentro del contenedor postgres

```bash
C="docker compose -f docker-compose.staging.yml"   # con el mismo proyecto Compose que usa Dokploy
$C exec -T -e PGUSER=postgres -e PGDATABASE=jev_staging postgres sh -s -- backup /tmp/jev-backups < deploy/staging/db-backup.sh
$C cp postgres:/tmp/jev-backups ./jev-backups       # /tmp del contenedor se pierde al recrearlo
```

Saca la copia de esa máquina y guárdala cifrada: contiene todos los datos de JEV.

### Qué comprueba

- `backup`: escribe en un temporal, lo verifica con `pg_restore --list` y lo renombra; deja al lado el SHA-256.
  Si algo falla no queda ningún fichero.
- `restore`: exige el `.sha256` y que coincida, una base **sin ningún objeto** y que el rol `jev_runtime` exista.
  Restaura en una sola transacción y después comprueba el número de migraciones, los disparadores (incluidos los de
  inmutabilidad) y que `jev_runtime` sigue sin poder tocar la auditoría, las tareas, las aprobaciones ni los despliegues.

### Restaurar

Nunca sobre la base en uso. Para API y worker, restaura en una base nueva y cambia a ella:

1. En un servidor nuevo, `deploy/staging/init-db.sh` crea `jev_owner` y `jev_runtime` con sus contraseñas. Las
   contraseñas de los roles no están en la copia.
2. Crea la base: `createdb -U postgres -O jev_owner jev_restore`.
3. Copia `.dump` y `.sha256` al contenedor y restaura como superusuario:
   `PGUSER=postgres PGDATABASE=jev_restore sh db-backup.sh restore <fichero.dump>`.
4. Con API y worker parados, renombra las bases (`ALTER DATABASE … RENAME TO …`) y conserva la anterior hasta
   haber comprobado la restaurada. Vuelve a ejecutar el `migrator` y arranca.

**Clave de cifrado.** `JEV_SECRET_ENCRYPTION_KEY` (en staging, `JEV_STAGING_ENCRYPTION_KEY`) no está en la copia. Sin
la misma clave las credenciales de proveedores restauradas no se pueden descifrar y hay que volver a introducirlas.
Guárdala aparte de las copias, en un gestor de secretos.

### Retención

El guion no borra nada salvo con `--keep N`, que conserva las N más recientes y solo borra ficheros con su patrón
exacto `jev-AAAAMMDDTHHMMSSZ.dump` (y su `.sha256`). Propuesta: una copia diaria y otra antes de cada despliegue con
migraciones; 7 diarias y 4 semanales en directorios separados. La programación no está automatizada.

Las bases de datos de los staging de los proyectos (volumen de cada Compose) no entran en este guion.

## Rollback del staging de un proyecto

Si el despliegue de una tarea deja el staging en mal estado (fallido, bloqueado o interrumpido), la revisión de esa
tarea ofrece **«Volver a la versión anterior»** a quien tenga `project:admin` (comando `ROLLBACK_STAGING`,
`{revision}`, `targetId` = tarea).

- Vuelve a desplegar el SHA de la última revisión `READY` del entorno, con el mismo orquestador, adaptador y cola
  (`STAGING_ROLLBACK` en `staging`). No mueve ramas ni toca `main` ni producción.
- El despliegue se registra **sin tarea**: no cambia el estado de ninguna ni las pruebas de aprobación.
- Los datos se conservan. **Las migraciones de base de datos no se revierten.** Si consta que el despliegue fallido
  las ejecutó, se avisa; si no consta, puede haberlas ejecutado igualmente. La versión anterior vuelve a ejecutar sus
  comandos `migrate` y `seed`: si no toleran el esquema nuevo, el rollback falla y queda registrado.
- La rama de staging sigue conteniendo el commit fallido: el siguiente envío lo vuelve a incluir salvo que se corrija.
- Auditoría: `ROLLBACK_STAGING` (quién y de qué revisión a cuál, en la transacción que lo encola) y
  `ROLLBACK_STAGING_RESULT` (en la transacción que fija el estado del despliegue; si no llegó a desplegar, al agotar
  los intentos).
- Rechazos: `STAGING_DISABLED` (503), `REVIEW_STALE`, `NOTHING_TO_ROLL_BACK`, `NO_PREVIOUS_READY`,
  `STAGING_IN_PROGRESS`, `PROJECT_NOT_ACTIVE`, `STAGING_NOT_CONFIGURED` (409).

Límite: si el worker muere en el último intento, el despliegue puede quedar `RUNNING` y sin evento de resultado; la
solicitud sí consta y el rollback se puede volver a pedir.

El rollback del **propio JEV** no está aquí: es volver a desplegar en Dokploy un commit anterior de `main`; sus
migraciones tampoco se revierten, y deshacerlas exige restaurar una copia.
