#!/bin/sh
# One off-site backup run (docs/RUNBOOK.md). Railway runs it on the `backup` service's cron
# schedule and records a non-zero exit as a failed run.
#
#   1. pg_dump -Fc of DATABASE_URL → offsite:<OFFSITE_BUCKET>/db/<timestamp>.dump
#   2. rclone sync of the app bucket → offsite:<OFFSITE_BUCKET>/blobs, moving anything the sync
#      would overwrite or delete into blobs-deleted/<timestamp>/ instead (blob keys are
#      write-once, so runs are incremental). Refused when the app bucket is empty, or when the
#      sync would move more than BACKUP_MAX_DELETE_PERCENT of the off-site copy (see below).
#   3. if ERRORS_DATABASE_URL is set: pg_dump -Fc of the error tracker's database →
#      offsite:<OFFSITE_BUCKET>/errors-db/<timestamp>.dump
#
# Any failure POSTs a short message to BACKUP_ALERT_WEBHOOK_URL (if set); a successful run GETs
# BACKUP_HEARTBEAT_URL (if set), for a dead man's switch that alerts when runs stop arriving.
#
# Nothing here deletes old dumps or blobs-deleted/: retention is set on the off-site bucket
# (lifecycle rules, versioning or object lock), by the owner. The off-site key needs list, read,
# write and delete (--backup-dir moves objects); versioning makes those deletes recoverable.
set -eu
# busybox ash (postgres:18-alpine) supports pipefail; keep `set -eu` alone on a shell that doesn't.
# The script avoids pipes whose failure matters either way.
# shellcheck disable=SC3040
if (set -o pipefail) 2>/dev/null; then set -o pipefail; fi

STAMP="$(date -u +%Y-%m-%dT%H%M%SZ)"
STEP="starting"
WORK="$(mktemp -d)"
log() { printf '%s backup: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# The alert text is built only from fixed strings, counts and the step name: never a URL, a
# variable value, a bucket name or an object key.
alert() {
  [ -n "${BACKUP_ALERT_WEBHOOK_URL:-}" ] || return 0
  env_name="$(printf '%s' "${RAILWAY_ENVIRONMENT_NAME:-unknown}" | tr -cd 'A-Za-z0-9._-')"
  text="traces.host backup FAILED in ${env_name:-unknown} ($1). See the backup service's cron run logs (docs/RUNBOOK.md)."
  # Discord's webhooks read `content`, Slack's read `text`; send both so either works.
  printf '{"content":"%s","text":"%s"}' "$text" "$text" >"$WORK/alert.json"
  if ! curl --fail --silent --show-error --max-time 20 --retry 2 \
    --header 'Content-Type: application/json' --data-binary "@$WORK/alert.json" \
    --output /dev/null "$BACKUP_ALERT_WEBHOOK_URL"; then
    log "WARNING: the failure alert could not be delivered"
  fi
}

on_exit() {
  status=$1
  trap - EXIT
  set +e
  if [ "$status" -ne 0 ]; then
    log "FAILED (exit ${status}) while ${STEP}"
    alert "exit ${status} while ${STEP}"
  fi
  rm -rf "$WORK"
  exit "$status"
}
trap 'on_exit $?' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

STEP="checking the configuration"
for tool in pg_dump pg_restore rclone curl sort comm wc tr; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    log "ERROR: ${tool} is not installed in this image"
    exit 1
  fi
done
# Not `${VAR:?}`: some shells exit on it without running the EXIT trap with a failing status.
for name in DATABASE_URL BUCKET ACCESS_KEY_ID SECRET_ACCESS_KEY ENDPOINT \
  OFFSITE_BUCKET OFFSITE_ACCESS_KEY_ID OFFSITE_SECRET_ACCESS_KEY OFFSITE_ENDPOINT; do
  eval "value=\${${name}:-}"
  if [ -z "$value" ]; then
    log "ERROR: ${name} is required"
    exit 1
  fi
done
unset value

# The most of the off-site blobs/ copy one run may move into blobs-deleted/, as a whole percent.
# Default 5: normal runs move almost nothing (blob keys are write-once; only deleted traces and
# rebuilt caches leave), while a lost-and-recreated app bucket would move nearly everything.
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

# rclone remotes from the environment; nothing is written to disk.
export RCLONE_CONFIG_RAILWAY_TYPE=s3
export RCLONE_CONFIG_RAILWAY_PROVIDER=Other
export RCLONE_CONFIG_RAILWAY_ACCESS_KEY_ID="$ACCESS_KEY_ID"
export RCLONE_CONFIG_RAILWAY_SECRET_ACCESS_KEY="$SECRET_ACCESS_KEY"
export RCLONE_CONFIG_RAILWAY_ENDPOINT="$ENDPOINT"
export RCLONE_CONFIG_RAILWAY_REGION="${REGION:-auto}"
export RCLONE_CONFIG_RAILWAY_FORCE_PATH_STYLE="${S3_FORCE_PATH_STYLE:-false}"

export RCLONE_CONFIG_OFFSITE_TYPE=s3
export RCLONE_CONFIG_OFFSITE_PROVIDER="${OFFSITE_PROVIDER:-Other}"
export RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID="$OFFSITE_ACCESS_KEY_ID"
export RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY="$OFFSITE_SECRET_ACCESS_KEY"
export RCLONE_CONFIG_OFFSITE_ENDPOINT="$OFFSITE_ENDPOINT"
export RCLONE_CONFIG_OFFSITE_REGION="${OFFSITE_REGION:-auto}"
export RCLONE_CONFIG_OFFSITE_FORCE_PATH_STYLE="${OFFSITE_FORCE_PATH_STYLE:-false}"
# The bucket must already exist; the key needn't be able to create buckets.
export RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET=true

DEST="offsite:${OFFSITE_BUCKET}"

# Dumps $1 to $2 (a key under the off-site bucket), checking the dump reads back first.
dump_db() {
  file="$WORK/dump"
  pg_dump --format=custom --no-password --file="$file" "$1"
  # A truncated or corrupt dump fails here, before anything is uploaded.
  pg_restore --list "$file" >/dev/null
  log "dump ok ($(wc -c <"$file") bytes); uploading $2"
  rclone copyto "$file" "${DEST}/$2"
  rm -f "$file"
}

STEP="backing up the database"
log "dumping the database"
dump_db "$DATABASE_URL" "db/${STAMP}.dump"

# Count what the sync would move out of blobs/ before running it. Each side is listed to a file
# (no pipes), as `path<TAB>size` so an overwrite (same key, new size) counts as well as a delete.
STEP="listing the app bucket and the off-site blobs"
TAB="$(printf '\t')"
rclone lsf --files-only --recursive --fast-list --format ps --separator "$TAB" \
  "railway:${BUCKET}" >"$WORK/src.raw"
dst_status=0
rclone lsf --files-only --recursive --fast-list --format ps --separator "$TAB" \
  "${DEST}/blobs" >"$WORK/dst.raw" || dst_status=$?
# rclone exits 3 ("directory not found") for a prefix with no objects: the first run.
if [ "$dst_status" -eq 3 ]; then
  : >"$WORK/dst.raw"
elif [ "$dst_status" -ne 0 ]; then
  exit "$dst_status"
fi
LC_ALL=C sort -u "$WORK/src.raw" >"$WORK/src.txt"
LC_ALL=C sort -u "$WORK/dst.raw" >"$WORK/dst.txt"
LC_ALL=C comm -13 "$WORK/src.txt" "$WORK/dst.txt" >"$WORK/moved.txt"
SRC_COUNT="$(wc -l <"$WORK/src.txt" | tr -d ' ')"
DST_COUNT="$(wc -l <"$WORK/dst.txt" | tr -d ' ')"
MOVE_COUNT="$(wc -l <"$WORK/moved.txt" | tr -d ' ')"
log "app bucket: ${SRC_COUNT} objects; off-site blobs/: ${DST_COUNT}; the sync would move ${MOVE_COUNT} to blobs-deleted/"

# An empty source bucket is what the 2026-11-29 incident looked like after the purge.
STEP="checking the blob sync is safe"
if [ "$SRC_COUNT" -eq 0 ]; then
  log "ERROR: the app bucket lists no objects; refusing to sync blobs (docs/RUNBOOK.md)"
  exit 1
fi

# A recreated bucket that has started filling again isn't empty, but syncing it would still move
# every older off-site blob into blobs-deleted/, the prefix retention expires. Refuse instead.
MAX_DELETE=$((DST_COUNT * MAX_DELETE_PERCENT / 100))
if [ "$FORCE_SYNC" = "1" ]; then
  log "WARNING: BACKUP_FORCE_SYNC=1: skipping the delete guard (${MOVE_COUNT} of ${DST_COUNT} would move)"
  MAX_DELETE_ARGS=""
else
  if [ "$((MOVE_COUNT * 100))" -gt "$((DST_COUNT * MAX_DELETE_PERCENT))" ]; then
    log "ERROR: the sync would move ${MOVE_COUNT} of ${DST_COUNT} off-site blobs (more than ${MAX_DELETE_PERCENT}%) into blobs-deleted/; refusing. Check the app bucket wasn't lost or replaced (docs/RUNBOOK.md); set BACKUP_FORCE_SYNC=1 for one run only if this is intended"
    STEP="checking the blob sync is safe (would move ${MOVE_COUNT} of ${DST_COUNT} off-site blobs)"
    exit 1
  fi
  # Backstop for objects deleted between the listing and the sync: rclone stops at this many
  # moves into blobs-deleted/ and the run fails.
  MAX_DELETE_ARGS="--max-delete ${MAX_DELETE}"
fi
rm -f "$WORK/src.raw" "$WORK/dst.raw" "$WORK/src.txt" "$WORK/dst.txt" "$WORK/moved.txt"

STEP="syncing blobs"
log "syncing blobs"
# Revision blobs are write-once (d932238) and converted caches can be rebuilt, so size is
# enough to tell copied objects apart. MAX_DELETE_ARGS is unquoted on purpose: empty or two words.
# shellcheck disable=SC2086
rclone sync "railway:${BUCKET}" "${DEST}/blobs" \
  --backup-dir "${DEST}/blobs-deleted/${STAMP}" $MAX_DELETE_ARGS \
  --size-only --fast-list --transfers 8 --stats-one-line --stats 60s --stats-log-level NOTICE

if [ -n "${ERRORS_DATABASE_URL:-}" ]; then
  STEP="backing up the error tracker's database"
  log "dumping the error tracker's database"
  dump_db "$ERRORS_DATABASE_URL" "errors-db/${STAMP}.dump"
fi

STEP="reporting success"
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
