#!/bin/sh
# Backup and restore of JEV's PostgreSQL database (PLT-034). Guide: docs/BACKUP_RECOVERY.md.
#
#   db-backup.sh backup <directory> [--keep N]
#   db-backup.sh restore <file.dump>
#
# Connection: the usual libpq variables (PGHOST, PGPORT, PGUSER, PGDATABASE), or JEV_DB_URL without a
# password. The password only through PGPASSWORD or PGPASSFILE: it never reaches arguments or output.
set -eu
umask 077

die() { echo "db-backup: $*" >&2; exit 1; }
usage() { die "usage: db-backup.sh backup <directory> [--keep N] | restore <file.dump>"; }

url=${JEV_DB_URL:-}
case "$url" in
  "") ;;
  *password=* | *://*:*@*) die "JEV_DB_URL must not carry a password: use PGPASSWORD or PGPASSFILE" ;;
  *://*) ;;
  *) die "JEV_DB_URL must be a postgresql:// URL" ;;
esac
db() { if [ -n "$url" ]; then "$@" --dbname="$url"; else "$@" --dbname="${PGDATABASE:?set JEV_DB_URL or PGDATABASE}"; fi; }
sql() { db psql -X -q -A -t -v ON_ERROR_STOP=1 -c "$1"; }

backup() {
  dir=$1
  keep=$2
  # A newer client writes a dump that a server of this version cannot restore.
  server=$(sql "SELECT current_setting('server_version_num')::int / 10000") || die "cannot connect to the database; no backup was written"
  client=$(pg_dump --version | sed 's/[^0-9]*\([0-9]*\).*/\1/')
  [ "$client" = "$server" ] || die "pg_dump is version $client and the server $server: use the same version; no backup was written"
  mkdir -p "$dir"
  final="$dir/jev-$(date -u +%Y%m%dT%H%M%SZ).dump"
  [ ! -e "$final" ] || die "$final already exists"
  tmp="$final.tmp.$$"
  trap 'rm -f "${tmp:?}" "${tmp:?}.sha256"' EXIT
  db pg_dump --format=custom --file="$tmp" || die "pg_dump failed; no backup was written"
  pg_restore --list "$tmp" >/dev/null || die "the dump cannot be read back; no backup was written"
  hash=$(sha256sum < "$tmp" | cut -d ' ' -f 1)
  printf '%s  %s\n' "$hash" "${final##*/}" > "$tmp.sha256"
  mv "$tmp.sha256" "$final.sha256"
  mv "$tmp" "$final"
  echo "backup written: $final (sha256 $hash)"
  [ -n "$keep" ] || return 0
  # Only files with this script's exact name pattern, newest first.
  d='[0-9]'
  ls -1 "$dir" | grep -E "^jev-$d{8}T$d{6}Z\.dump$" | sort -r | tail -n "+$((keep + 1))" | while read -r old; do
    rm -f "${dir:?}/${old:?}" "${dir:?}/${old:?}.sha256"
    echo "removed old backup: $old"
  done
}

restore() {
  file=$1
  runtime=${JEV_RUNTIME_ROLE:-jev_runtime}
  case "$runtime" in *[!a-z0-9_]* | "") die "invalid JEV_RUNTIME_ROLE" ;; esac
  [ -f "$file" ] || die "$file does not exist"
  [ -f "$file.sha256" ] || die "$file.sha256 is missing: the backup cannot be checked"
  [ "$(sha256sum < "$file" | cut -d ' ' -f 1)" = "$(cut -d ' ' -f 1 "$file.sha256")" ] ||
    die "checksum mismatch: $file is corrupt or was altered; nothing was restored"
  toc=$(pg_restore --list "$file") || die "the dump cannot be read; nothing was restored"
  found=$(sql "SELECT (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema')
    + (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema')") || die "cannot connect to the target database"
  [ "$found" = 0 ] || die "the target database is not empty ($found objects): restore only into a new database"
  [ "$(sql "SELECT count(*) FROM pg_roles WHERE rolname='$runtime'")" = 1 ] ||
    die "role $runtime does not exist in this server: create the roles first; nothing was restored"

  # All or nothing: a failure leaves the target empty.
  db pg_restore --exit-on-error --single-transaction "$file" || die "pg_restore failed; the target was left empty"

  expected=$(pg_restore --data-only --table=schema_migrations --file=- "$file" |
    awk '/^COPY /{copy=1;next} /^\\\./{copy=0} copy{n++} END{print n+0}')
  migrations=$(sql "SELECT count(*) FROM schema_migrations")
  [ "$migrations" = "$expected" ] && [ "$migrations" -gt 0 ] ||
    die "check failed: $migrations migrations restored, $expected in the backup"
  triggers=$(printf '%s\n' "$toc" | grep -c ' TRIGGER ') || true
  restored=$(sql "SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled <> 'D'")
  [ "$restored" = "$triggers" ] || die "check failed: $restored enabled triggers, $triggers in the backup"
  [ "$(sql "SELECT count(*) FROM pg_trigger WHERE tgenabled <> 'D' AND tgname IN
      ('trg_immutable_audit_events','trg_immutable_audit_events_truncate','trg_immutable_task_history')")" = 3 ] ||
    die "check failed: the immutability triggers are missing"
  # INSERT on audit_events proves the grants came back; the rest, that they are still the restricted ones.
  [ "$(sql "SELECT has_table_privilege('$runtime','audit_events','INSERT')
      AND NOT has_table_privilege('$runtime','audit_events','UPDATE, DELETE, TRUNCATE')
      AND NOT has_table_privilege('$runtime','tasks','INSERT, UPDATE, DELETE, TRUNCATE')
      AND NOT has_table_privilege('$runtime','approvals','INSERT, UPDATE, DELETE, TRUNCATE')
      AND NOT has_table_privilege('$runtime','deployments','INSERT, UPDATE, DELETE, TRUNCATE')
      AND NOT has_schema_privilege('$runtime','public','CREATE')
      AND NOT EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname='$runtime' AND (r.rolsuper OR r.rolcreaterole
        OR r.rolcreatedb OR r.rolbypassrls))
      AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace='public'::regnamespace
        AND pg_has_role('$runtime', c.relowner, 'MEMBER'))")" = t ] ||
    die "check failed: the privileges of $runtime are not the restricted ones"
  echo "restored and verified: $migrations migrations, $restored triggers, $runtime restricted"
  echo "reminder: provider credentials need the same JEV_SECRET_ENCRYPTION_KEY, which is not in the backup"
}

[ $# -ge 2 ] || usage
case "$1" in
  backup)
    keep=""
    if [ $# -eq 4 ] && [ "$3" = --keep ]; then
      case "$4" in *[!0-9]* | "" | 0) die "--keep needs a number of backups, 1 or more" ;; esac
      keep=$4
    elif [ $# -ne 2 ]; then
      usage
    fi
    backup "$2" "$keep"
    ;;
  restore) [ $# -eq 2 ] || usage; restore "$2" ;;
  *) usage ;;
esac
