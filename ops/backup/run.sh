#!/bin/sh
# One off-site backup run (docs/RUNBOOK.md). Railway runs it on the `backup` service's cron
# schedule and records a non-zero exit as a failed run.
#
#   1. pg_dump -Fc of DATABASE_URL → offsite:<OFFSITE_BUCKET>/db/<timestamp>.dump
#   2. rclone sync of the app bucket → offsite:<OFFSITE_BUCKET>/blobs, moving anything the sync
#      would overwrite or delete into blobs-deleted/<timestamp>/ instead (blob keys are
#      write-once, so runs are incremental and nothing is lost).
#
# Nothing here deletes old dumps or blobs-deleted/: retention is set on the off-site bucket
# (lifecycle rules, versioning or object lock), by the owner. The off-site key needs list, read,
# write and delete (--backup-dir moves objects); versioning makes those deletes recoverable.
set -eu

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${BUCKET:?BUCKET is required}"
: "${ACCESS_KEY_ID:?ACCESS_KEY_ID is required}"
: "${SECRET_ACCESS_KEY:?SECRET_ACCESS_KEY is required}"
: "${ENDPOINT:?ENDPOINT is required}"
: "${OFFSITE_BUCKET:?OFFSITE_BUCKET is required}"
: "${OFFSITE_ACCESS_KEY_ID:?OFFSITE_ACCESS_KEY_ID is required}"
: "${OFFSITE_SECRET_ACCESS_KEY:?OFFSITE_SECRET_ACCESS_KEY is required}"
: "${OFFSITE_ENDPOINT:?OFFSITE_ENDPOINT is required}"

STAMP="$(date -u +%Y-%m-%dT%H%M%SZ)"
log() { printf '%s backup: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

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
DUMP="$(mktemp -d)/traces.dump"
trap 'rm -rf "$(dirname "$DUMP")"' EXIT

log "dumping the database"
pg_dump --format=custom --no-password --file="$DUMP" "$DATABASE_URL"
# A truncated or corrupt dump fails here, before anything is uploaded.
pg_restore --list "$DUMP" >/dev/null
log "dump ok ($(wc -c <"$DUMP") bytes); uploading db/${STAMP}.dump"
rclone copyto "$DUMP" "${DEST}/db/${STAMP}.dump"

# An empty or missing source bucket is what the 2026-11-29 incident looked like after the purge.
# Syncing it would move every off-site blob into blobs-deleted/; stop and alert instead.
if [ -z "$(rclone lsf --files-only --recursive "railway:${BUCKET}" 2>/dev/null | head -n 1)" ]; then
  log "ERROR: the app bucket ${BUCKET} lists no objects; refusing to sync blobs (docs/RUNBOOK.md)"
  exit 1
fi

log "syncing blobs"
# Revision blobs are write-once (d932238) and converted caches can be rebuilt, so size is
# enough to tell copied objects apart.
rclone sync "railway:${BUCKET}" "${DEST}/blobs" \
  --backup-dir "${DEST}/blobs-deleted/${STAMP}" \
  --size-only --fast-list --transfers 8 --stats-one-line --stats 60s --stats-log-level NOTICE

log "done"
