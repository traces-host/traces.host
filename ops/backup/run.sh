#!/bin/sh
# One backup run (docs/RUNBOOK.md). The `backup` service's crond starts it daily through
# traces-backup-now (ops/backup/now.sh), as the postgres user; the owner can run that by hand
# over `railway ssh --service backup`. Everything lands on the service's volume, BACKUP_DIR
# (default /backups):
#
#   1. pg_dump -Fc of DATABASE_URL → db/<UTC date>.dump, then a restore check: the dump is
#      restored into a throwaway Postgres cluster and its key tables must exist and, where the
#      database had rows when the dump started, have rows.
#   2. the same for ERRORS_DATABASE_URL (the error tracker's database) → errors-db/<UTC date>.dump.
#   3. rclone sync of the app bucket → blobs/, moving anything the sync would overwrite or delete
#      into blobs-deleted/<UTC timestamp>/ instead (blob keys are write-once, so runs are
#      incremental). Refused when the app bucket is empty, when the sync would move more than
#      BACKUP_MAX_DELETE_PERCENT of the mirror (the delete guard), or when the new blobs would
#      fill the volume past 90%.
#   4. only when OFFSITE_BUCKET is set: a copy of db/ and errors-db/, and a guarded sync of
#      blobs/, to that S3-compatible bucket outside Railway.
#
# Retention (owner values; the Privacy page states them, scripts/check-railway.ts compares):
# daily dumps are kept BACKUP_KEEP_DAILY days, Sunday dumps BACKUP_KEEP_WEEKLY weeks, and
# blobs-deleted/ folders BACKUP_DELETED_RETENTION_DAYS days. Pruning runs only after the step it
# belongs to succeeded, so a failing run never leaves fewer good copies behind. Nothing prunes
# the off-site bucket: its own lifecycle rules do.
#
# A failed step doesn't stop the others; the run then exits non-zero, POSTs a short message to
# BACKUP_ALERT_WEBHOOK_URL and sends an event to the error tracker (ERRORS_INGEST_URL and
# ERRORS_INGEST_KEY), whichever are set. A successful run writes .last-success and GETs
# BACKUP_HEARTBEAT_URL (if set), for a dead man's switch that alerts when runs stop arriving.
set -eu
# busybox ash (postgres:18-alpine) supports pipefail; keep `set -eu` alone on a shell that doesn't.
# The script avoids pipes whose failure matters either way.
# shellcheck disable=SC3040
if (set -o pipefail) 2>/dev/null; then set -o pipefail; fi

STAMP="$(date -u +%Y-%m-%dT%H%M%SZ)"
TODAY="$(date -u +%Y-%m-%d)"
STEP="starting"
FAILED=""
WORK="$(mktemp -d)"
BACKUP_DIR="${BACKUP_DIR:-/backups}"
# Disk guard: the blob mirror is skipped (and the run fails) when it would push the volume past
# DISK_MAX_PERCENT; above DISK_WARN_PERCENT a warning is sent. Database dumps run first, always.
DISK_WARN_PERCENT=80
DISK_MAX_PERCENT=90
# Key tables of each database: each must exist in the restored dump, and have rows there if it
# had rows in the database when the dump started.
DB_KEY_TABLES="users traces drizzle.__drizzle_migrations"
ERRORS_DB_KEY_TABLES="issues events drizzle.__drizzle_migrations"

log() { printf '%s backup: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# JSON string contents: the texts sent are fixed strings, counts and step names, but escape
# anyway so a stray quote can't break the payload.
json_escape() {
  printf '%s' "$1" | tr -d '\000-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

# notify <error|warning> <text>. The text is built only from fixed strings, counts and step names:
# never a URL, a variable value, a bucket name or an object key. Delivery failures are logged,
# never fatal.
notify() {
  level=$1
  text="$(json_escape "$2")"
  env_name="$(printf '%s' "${RAILWAY_ENVIRONMENT_NAME:-unknown}" | tr -cd 'A-Za-z0-9._-')"
  env_name="${env_name:-unknown}"
  if [ "$level" = "error" ]; then headline="FAILED"; else headline="WARNING"; fi
  if [ -n "${BACKUP_ALERT_WEBHOOK_URL:-}" ]; then
    message="traces.host backup ${headline} in ${env_name}: ${text}. See the backup service's logs (docs/RUNBOOK.md)."
    # Discord's webhooks read `content`, Slack's read `text`; send both so either works.
    printf '{"content":"%s","text":"%s"}' "$message" "$message" >"$WORK/alert.json"
    if ! curl --fail --silent --show-error --max-time 20 --retry 2 \
      --header 'Content-Type: application/json' --data-binary "@$WORK/alert.json" \
      --output /dev/null "$BACKUP_ALERT_WEBHOOK_URL"; then
      log "WARNING: the alert webhook could not be reached"
    fi
  fi
  if [ -n "${ERRORS_INGEST_URL:-}" ] && [ -n "${ERRORS_INGEST_KEY:-}" ]; then
    # The ingest format is packages/core-server/src/errors/wire.ts; the tracker takes the
    # service (`backup`) from the key. The key goes in a header file, not on the command line.
    if [ "$level" = "error" ]; then type="BackupFailed"; else type="BackupWarning"; fi
    release="$(printf '%s' "${RAILWAY_GIT_COMMIT_SHA:-}" | tr -cd '0-9a-f' | cut -c1-40)"
    release_field=""
    if [ -n "$release" ]; then release_field=",\"release\":\"${release}\""; fi
    printf '{"events":[{"timestamp":"%s","level":"%s","environment":"%s"%s,"message":"backup %s: %s","exception":{"type":"%s","message":"%s","frames":[]},"context":{"job":"backup"}}]}' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$level" "$env_name" "$release_field" \
      "$(printf '%s' "$headline" | tr 'A-Z' 'a-z')" "$text" "$type" "$text" >"$WORK/event.json"
    (umask 077 && printf 'Authorization: Bearer %s\n' "$ERRORS_INGEST_KEY" >"$WORK/ingest.header")
    if ! curl --fail --silent --show-error --max-time 20 --retry 2 \
      --header 'Content-Type: application/json' --header "@$WORK/ingest.header" \
      --data-binary "@$WORK/event.json" --output /dev/null "$ERRORS_INGEST_URL"; then
      log "WARNING: the error tracker could not be reached"
    fi
    rm -f "$WORK/ingest.header"
  fi
}

# Stops the restore-check cluster if one is running. Safe to call twice.
stop_cluster() {
  if [ -f "$WORK/pg/postmaster.pid" ]; then
    pg_ctl --pgdata="$WORK/pg" --mode=immediate --silent stop >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK/pg" "$WORK/pgsock"
}

on_exit() {
  status=$1
  trap - EXIT
  set +e
  stop_cluster
  if [ "$status" -ne 0 ]; then
    if [ -n "$FAILED" ]; then
      log "FAILED: ${FAILED}"
      notify error "$FAILED"
    else
      log "FAILED (exit ${status}) while ${STEP}"
      notify error "exit ${status} while ${STEP}"
    fi
  fi
  rm -rf "$WORK"
  exit "$status"
}
trap 'on_exit $?' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# Ends the current step with a reason that goes into the alert. Call only inside run_step.
fail() {
  log "ERROR: $1"
  printf '%s' "$1" >"$WORK/reason"
  exit 1
}

# run_step <label> <function>: runs one step in a subshell with `set -e`, so a failure ends that
# step only. The failure (with fail's reason, if any) is collected into FAILED for the alert.
run_step() {
  STEP="$1"
  shift
  rm -f "$WORK/reason"
  set +e
  (
    set -e
    trap 'stop_cluster' EXIT
    "$@"
  )
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    reason="exit ${rc}"
    if [ -s "$WORK/reason" ]; then reason="$(cat "$WORK/reason")"; fi
    log "step failed: ${STEP} (${reason})"
    FAILED="${FAILED:+${FAILED}; }${STEP}: ${reason}"
  fi
}

# Whole, non-negative number check for a variable's value.
whole() {
  case "$2" in
    '' | *[!0-9]*)
      log "ERROR: $1 must be a whole number"
      exit 1
      ;;
  esac
}

# Days since 1970-01-01 for a YYYY-MM-DD date (Howard Hinnant's days_from_civil), in shell
# arithmetic so it works the same with busybox, GNU and BSD `date`.
days_of() {
  _y=${1%%-*}
  _m=${1#*-}
  _d=${_m#*-}
  _m=${_m%%-*}
  _m=${_m#0}
  _d=${_d#0}
  if [ "$_m" -le 2 ]; then _y=$((_y - 1)); fi
  _era=$((_y / 400))
  _yoe=$((_y - _era * 400))
  if [ "$_m" -gt 2 ]; then _mp=$((_m - 3)); else _mp=$((_m + 9)); fi
  _doy=$(((153 * _mp + 2) / 5 + _d - 1))
  _doe=$((_yoe * 365 + _yoe / 4 - _yoe / 100 + _doy))
  echo $((_era * 146097 + _doe - 719468))
}

is_date() {
  case "$1" in
    [0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]) return 0 ;;
    *) return 1 ;;
  esac
}

STEP="checking the configuration"
for tool in pg_dump pg_restore psql initdb pg_ctl rclone curl sort comm wc tr cut sed awk df; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    log "ERROR: ${tool} is not installed in this image"
    exit 1
  fi
done
# Not `${VAR:?}`: some shells exit on it without running the EXIT trap with a failing status.
require() {
  for name in "$@"; do
    eval "value=\${${name}:-}"
    if [ -z "$value" ]; then
      log "ERROR: ${name} is required"
      exit 1
    fi
  done
  unset value
}
require DATABASE_URL BUCKET ACCESS_KEY_ID SECRET_ACCESS_KEY ENDPOINT
OFFSITE=""
if [ -n "${OFFSITE_BUCKET:-}" ]; then
  require OFFSITE_ACCESS_KEY_ID OFFSITE_SECRET_ACCESS_KEY OFFSITE_ENDPOINT
  OFFSITE="offsite:${OFFSITE_BUCKET}"
fi
if [ ! -d "$BACKUP_DIR" ] || [ ! -w "$BACKUP_DIR" ]; then
  log "ERROR: the backup directory is missing or not writable (is the volume mounted?)"
  exit 1
fi

# The most of a mirror one run may move into blobs-deleted/, as a whole percent. Default 5:
# normal runs move almost nothing (blob keys are write-once; only deleted traces and rebuilt
# caches leave), while a lost-and-recreated app bucket would move nearly everything.
MAX_DELETE_PERCENT="${BACKUP_MAX_DELETE_PERCENT:-5}"
case "$MAX_DELETE_PERCENT" in
  '' | *[!0-9]*)
    log "ERROR: BACKUP_MAX_DELETE_PERCENT must be a whole number from 0 to 100"
    exit 1
    ;;
esac
if [ "$MAX_DELETE_PERCENT" -gt 100 ]; then
  log "ERROR: BACKUP_MAX_DELETE_PERCENT must be a whole number from 0 to 100"
  exit 1
fi
FORCE_SYNC="${BACKUP_FORCE_SYNC:-0}"
KEEP_DAILY="${BACKUP_KEEP_DAILY:-7}"
KEEP_WEEKLY="${BACKUP_KEEP_WEEKLY:-4}"
DELETED_RETENTION_DAYS="${BACKUP_DELETED_RETENTION_DAYS:-30}"
whole BACKUP_KEEP_DAILY "$KEEP_DAILY"
whole BACKUP_KEEP_WEEKLY "$KEEP_WEEKLY"
whole BACKUP_DELETED_RETENTION_DAYS "$DELETED_RETENTION_DAYS"
if [ "$KEEP_DAILY" -lt 1 ]; then
  log "ERROR: BACKUP_KEEP_DAILY must be at least 1"
  exit 1
fi
TODAY_DAYS="$(days_of "$TODAY")"

# rclone remotes from the environment; nothing is written to disk.
export RCLONE_CONFIG_RAILWAY_TYPE=s3
export RCLONE_CONFIG_RAILWAY_PROVIDER=Other
export RCLONE_CONFIG_RAILWAY_ACCESS_KEY_ID="$ACCESS_KEY_ID"
export RCLONE_CONFIG_RAILWAY_SECRET_ACCESS_KEY="$SECRET_ACCESS_KEY"
export RCLONE_CONFIG_RAILWAY_ENDPOINT="$ENDPOINT"
export RCLONE_CONFIG_RAILWAY_REGION="${REGION:-auto}"
export RCLONE_CONFIG_RAILWAY_FORCE_PATH_STYLE="${S3_FORCE_PATH_STYLE:-false}"
if [ -n "$OFFSITE" ]; then
  export RCLONE_CONFIG_OFFSITE_TYPE=s3
  export RCLONE_CONFIG_OFFSITE_PROVIDER="${OFFSITE_PROVIDER:-Other}"
  export RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID="$OFFSITE_ACCESS_KEY_ID"
  export RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY="$OFFSITE_SECRET_ACCESS_KEY"
  export RCLONE_CONFIG_OFFSITE_ENDPOINT="$OFFSITE_ENDPOINT"
  export RCLONE_CONFIG_OFFSITE_REGION="${OFFSITE_REGION:-auto}"
  export RCLONE_CONFIG_OFFSITE_FORCE_PATH_STYLE="${OFFSITE_FORCE_PATH_STYLE:-false}"
  # The bucket must already exist; the key needn't be able to create buckets.
  export RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET=true
fi

# Volume usage in KiB: DISK_TOTAL and DISK_USED.
disk_usage() {
  df -Pk "$BACKUP_DIR" >"$WORK/df.txt"
  DISK_TOTAL="$(awk 'NR == 2 { print $2 }' "$WORK/df.txt")"
  DISK_USED="$(awk 'NR == 2 { print $3 }' "$WORK/df.txt")"
  case "${DISK_TOTAL}${DISK_USED}" in
    '' | *[!0-9]*) fail "df printed something unexpected for the backup volume" ;;
  esac
  if [ "$DISK_TOTAL" -eq 0 ]; then fail "df reports a backup volume of size 0"; fi
}

# ---------------------------------------------------------------------------------------------
# Database dumps

# Writes `<table>=t|f` lines for $2… (does each table have rows?) of database $1 to file $3.
probe_rows() {
  url=$1
  out=$2
  shift 2
  : >"$out"
  for table in "$@"; do
    psql --no-psqlrc --no-password -At -v ON_ERROR_STOP=1 --dbname="$url" \
      -c "select exists (select 1 from ${table})" >"$WORK/probe.txt" ||
      fail "key table ${table} is missing or unreadable in the database"
    printf '%s=%s\n' "$table" "$(cat "$WORK/probe.txt")" >>"$out"
  done
}

# restore_check <dump> <expectations file>: restores the dump into a new throwaway cluster and
# checks each key table exists, with rows where the database had rows.
restore_check() {
  dump=$1
  expect=$2
  stop_cluster
  mkdir -p "$WORK/pgsock"
  initdb --pgdata="$WORK/pg" --username=postgres --auth=trust --encoding=UTF8 --locale=C \
    --no-sync --no-instructions >"$WORK/initdb.log" 2>&1 ||
    fail "the restore check could not create its scratch database"
  # Small and unsafe on purpose: the cluster lives for one restore and is then deleted.
  pg_ctl --pgdata="$WORK/pg" --log="$WORK/pg.log" --wait --silent \
    -o "-c listen_addresses='' -c unix_socket_directories='$WORK/pgsock' -c max_connections=5 -c shared_buffers=16MB -c work_mem=4MB -c maintenance_work_mem=64MB -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c autovacuum=off" \
    start >/dev/null || fail "the restore check could not start its scratch database"
  check_psql() {
    psql --no-psqlrc -At -v ON_ERROR_STOP=1 --host="$WORK/pgsock" --username=postgres "$@"
  }
  check_psql --dbname=postgres -c "create database restore_check" >/dev/null ||
    fail "the restore check could not create its scratch database"
  pg_restore --no-owner --no-privileges --exit-on-error --host="$WORK/pgsock" \
    --username=postgres --dbname=restore_check "$dump" ||
    fail "the dump did not restore"
  while IFS='=' read -r table had_rows; do
    [ -n "$table" ] || continue
    check_psql --dbname=restore_check -c "select exists (select 1 from ${table})" \
      >"$WORK/restored.txt" 2>/dev/null ||
      fail "key table ${table} is missing from the restored dump"
    has_rows="$(cat "$WORK/restored.txt")"
    if [ "$had_rows" = "t" ] && [ "$has_rows" != "t" ]; then
      fail "key table ${table} restored empty, but the database had rows"
    fi
  done <"$expect"
  stop_cluster
  log "restore check ok ($(tr '\n' ' ' <"$expect"))"
}

# Deletes dumps in $1 that are past retention: a dump is kept while it is younger than
# KEEP_DAILY days, or younger than KEEP_WEEKLY weeks if it was taken on a Sunday (UTC).
prune_dumps() {
  dir=$1
  for file in "$dir"/*.dump; do
    [ -e "$file" ] || continue
    date_part="$(basename "$file" .dump)"
    if ! is_date "$date_part"; then continue; fi
    day="$(days_of "$date_part")"
    age=$((TODAY_DAYS - day))
    if [ "$age" -lt "$KEEP_DAILY" ]; then continue; fi
    # 1970-01-01 was a Thursday, so (day + 4) % 7 is 0 on Sundays.
    if [ $(((day + 4) % 7)) -eq 0 ] && [ "$age" -lt $((KEEP_WEEKLY * 7)) ]; then continue; fi
    rm -f "$file"
    log "pruned $(basename "$dir")/$(basename "$file")"
  done
}

# dump_db <url> <folder> <key tables…>: dumps to <folder>/<UTC date>.dump on the volume through
# a temporary name, checks it reads back, renames it into place, runs the restore check, and
# then prunes that folder.
dump_db() {
  url=$1
  folder=$2
  shift 2
  dir="$BACKUP_DIR/$folder"
  mkdir -p "$dir"
  # Leftovers of a run that died mid-dump.
  rm -f "$dir"/.*.partial
  probe_rows "$url" "$WORK/expect.txt" "$@"
  partial="$dir/.${TODAY}.dump.partial"
  if ! pg_dump --format=custom --no-password --file="$partial" "$url"; then
    rm -f "$partial"
    fail "pg_dump failed"
  fi
  # A truncated or corrupt dump fails here, before it replaces anything.
  if ! pg_restore --list "$partial" >/dev/null; then
    rm -f "$partial"
    fail "the dump does not read back"
  fi
  mv -f "$partial" "$dir/${TODAY}.dump"
  log "dumped ${folder}/${TODAY}.dump ($(wc -c <"$dir/${TODAY}.dump" | tr -d ' ') bytes)"
  restore_check "$dir/${TODAY}.dump" "$WORK/expect.txt"
  prune_dumps "$dir"
}

backup_db() {
  # shellcheck disable=SC2086 # the table list is one word per table
  dump_db "$DATABASE_URL" db $DB_KEY_TABLES
}

backup_errors_db() {
  # shellcheck disable=SC2086
  dump_db "$ERRORS_DATABASE_URL" errors-db $ERRORS_DB_KEY_TABLES
}

# ---------------------------------------------------------------------------------------------
# Blob mirror

TAB="$(printf '\t')"

# plan_sync <source> <destination> <destination name>: lists both sides (as `path<TAB>size`, so
# an overwrite counts as well as a delete), refuses an empty source, and applies the delete
# guard. Sets MOVE_COUNT, DST_COUNT, NEW_BYTES (what the sync would add) and MAX_DELETE_ARGS.
plan_sync() {
  src=$1
  dst=$2
  what=$3
  rclone lsf --files-only --recursive --fast-list --format ps --separator "$TAB" \
    "$src" >"$WORK/src.raw" || fail "listing the source of ${what} failed"
  dst_status=0
  rclone lsf --files-only --recursive --fast-list --format ps --separator "$TAB" \
    "$dst" >"$WORK/dst.raw" || dst_status=$?
  # rclone exits 3 ("directory not found") for a prefix with no objects: the first run.
  if [ "$dst_status" -eq 3 ]; then
    : >"$WORK/dst.raw"
  elif [ "$dst_status" -ne 0 ]; then
    fail "listing ${what} failed"
  fi
  LC_ALL=C sort -u "$WORK/src.raw" >"$WORK/src.txt"
  LC_ALL=C sort -u "$WORK/dst.raw" >"$WORK/dst.txt"
  LC_ALL=C comm -13 "$WORK/src.txt" "$WORK/dst.txt" >"$WORK/moved.txt"
  LC_ALL=C comm -23 "$WORK/src.txt" "$WORK/dst.txt" >"$WORK/added.txt"
  SRC_COUNT="$(wc -l <"$WORK/src.txt" | tr -d ' ')"
  DST_COUNT="$(wc -l <"$WORK/dst.txt" | tr -d ' ')"
  MOVE_COUNT="$(wc -l <"$WORK/moved.txt" | tr -d ' ')"
  NEW_BYTES="$(awk -F "$TAB" '{ s += $NF } END { printf "%.0f", s }' "$WORK/added.txt")"
  log "source: ${SRC_COUNT} objects; ${what}: ${DST_COUNT}; the sync would move ${MOVE_COUNT} to blobs-deleted/ and add ${NEW_BYTES} bytes"

  # An empty source bucket is what the 2026-11-29 incident looked like after the purge.
  if [ "$SRC_COUNT" -eq 0 ]; then
    fail "the source of ${what} lists no objects; refusing to sync"
  fi
  # A recreated bucket that has started filling again isn't empty, but syncing it would still
  # move every older blob into blobs-deleted/, which retention expires. Refuse instead.
  if [ "$FORCE_SYNC" = "1" ]; then
    log "WARNING: BACKUP_FORCE_SYNC=1: skipping the delete guard (${MOVE_COUNT} of ${DST_COUNT} would move)"
    MAX_DELETE_ARGS=""
  else
    if [ "$((MOVE_COUNT * 100))" -gt "$((DST_COUNT * MAX_DELETE_PERCENT))" ]; then
      log "Check the app bucket wasn't lost or replaced (docs/RUNBOOK.md); set BACKUP_FORCE_SYNC=1 for one run only if this is intended"
      fail "the sync would move ${MOVE_COUNT} of ${DST_COUNT} blobs in ${what} (more than ${MAX_DELETE_PERCENT}%) into blobs-deleted/; refused"
    fi
    # Backstop for objects deleted between the listing and the sync: rclone stops at this many
    # moves into blobs-deleted/ and the step fails.
    MAX_DELETE_ARGS="--max-delete $((DST_COUNT * MAX_DELETE_PERCENT / 100))"
  fi
  rm -f "$WORK/src.raw" "$WORK/dst.raw" "$WORK/src.txt" "$WORK/dst.txt" "$WORK/moved.txt" \
    "$WORK/added.txt"
}

# run_sync <source> <destination> <backup dir>, after plan_sync. Revision blobs are write-once
# (d932238) and converted caches can be rebuilt, so size is enough to tell copies apart.
run_sync() {
  # MAX_DELETE_ARGS is unquoted on purpose: empty or two words.
  # shellcheck disable=SC2086
  rclone sync "$1" "$2" --backup-dir "$3" $MAX_DELETE_ARGS \
    --size-only --fast-list --transfers 8 --stats-one-line --stats 60s --stats-log-level NOTICE ||
    fail "rclone sync failed"
}

# Deletes blobs-deleted/<stamp> folders older than DELETED_RETENTION_DAYS.
prune_deleted() {
  for folder in "$BACKUP_DIR"/blobs-deleted/*; do
    [ -d "$folder" ] || continue
    date_part="$(basename "$folder" | cut -c1-10)"
    if ! is_date "$date_part"; then continue; fi
    age=$((TODAY_DAYS - $(days_of "$date_part")))
    if [ "$age" -ge "$DELETED_RETENTION_DAYS" ]; then
      rm -rf "$folder"
      log "pruned blobs-deleted/$(basename "$folder")"
    fi
  done
}

mirror_blobs() {
  mkdir -p "$BACKUP_DIR/blobs" "$BACKUP_DIR/blobs-deleted"
  plan_sync "railway:${BUCKET}" "$BACKUP_DIR/blobs" "the volume's blob mirror"
  disk_usage
  need=$(((NEW_BYTES + 1023) / 1024))
  after=$(((DISK_USED + need) * 100 / DISK_TOTAL))
  log "backup volume: $((DISK_USED * 100 / DISK_TOTAL))% used; about ${after}% after the blob mirror"
  if [ "$after" -gt "$DISK_MAX_PERCENT" ]; then
    fail "the blob mirror would fill the backup volume to ${after}% (limit ${DISK_MAX_PERCENT}%); skipped it. Free space or move to a bigger volume (docs/RUNBOOK.md)"
  fi
  if [ "$after" -ge "$DISK_WARN_PERCENT" ]; then
    notify warning "the backup volume will be ${after}% full after this run (warning at ${DISK_WARN_PERCENT}%, the blob mirror stops at ${DISK_MAX_PERCENT}%)"
  fi
  run_sync "railway:${BUCKET}" "$BACKUP_DIR/blobs" "$BACKUP_DIR/blobs-deleted/${STAMP}"
  prune_deleted
}

# ---------------------------------------------------------------------------------------------
# Optional off-site copy

copy_offsite() {
  for folder in db errors-db; do
    if [ -d "$BACKUP_DIR/$folder" ]; then
      rclone copy "$BACKUP_DIR/$folder" "${OFFSITE}/${folder}" --exclude '.*' \
        --stats-one-line --stats-log-level NOTICE || fail "copying ${folder}/ off-site failed"
    fi
  done
  plan_sync "$BACKUP_DIR/blobs" "${OFFSITE}/blobs" "the off-site blob copy"
  run_sync "$BACKUP_DIR/blobs" "${OFFSITE}/blobs" "${OFFSITE}/blobs-deleted/${STAMP}"
}

# ---------------------------------------------------------------------------------------------

STEP="checking the backup volume"
disk_usage
log "starting; backup volume $((DISK_USED * 100 / DISK_TOTAL))% used"

run_step "backing up the database" backup_db
if [ -n "${ERRORS_DATABASE_URL:-}" ]; then
  run_step "backing up the error tracker's database" backup_errors_db
fi
run_step "mirroring the app bucket" mirror_blobs
if [ -n "$OFFSITE" ]; then
  run_step "copying to the off-site bucket" copy_offsite
fi

if [ -n "$FAILED" ]; then
  STEP="finishing"
  exit 1
fi

STEP="reporting success"
date -u +%Y-%m-%dT%H:%M:%SZ >"$BACKUP_DIR/.last-success"
log "done"
if [ -n "${BACKUP_HEARTBEAT_URL:-}" ]; then
  # The backup itself succeeded: a failed heartbeat is logged, not a failed run. The heartbeat
  # service alerts on its own when pings stop arriving.
  if curl --fail --silent --show-error --max-time 20 --retry 2 --output /dev/null \
    "$BACKUP_HEARTBEAT_URL"; then
    log "heartbeat sent"
  else
    log "WARNING: the heartbeat could not be delivered"
  fi
fi
