#!/bin/sh
# Entry point of the long-running `backup` service (docs/RUNBOOK.md): prepares the volume and
# runs busybox crond in the foreground, which starts traces-backup-now (ops/backup/now.sh) on
# BACKUP_CRON_SCHEDULE. Runs as root: Railway mounts volumes root-owned, and crond needs root to
# run jobs. The backups themselves run as the postgres user (initdb refuses root).
#
# crond starts jobs with an almost empty environment, so the container's environment (the
# service's Railway variables) is saved to a root-only file that the job reads back.
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
ENV_FILE="${BACKUP_ENV_FILE:-/run/traces-backup/env}"
CRONTAB_DIR="${BACKUP_CRONTAB_DIR:-/etc/crontabs}"
RUN_AS="${BACKUP_RUN_AS:-postgres}"

log() { printf '%s backup-service: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# Five fields of digits, `*`, `,`, `-` and `/`, in UTC. Anything else would make crond skip the
# line silently, so refuse to start instead: a crash-looping deploy is visible.
SCHEDULE="${BACKUP_CRON_SCHEDULE:-}"
case "$SCHEDULE" in
  *[!0-9\*,/\ -]*)
    log "ERROR: BACKUP_CRON_SCHEDULE must be a five-field cron expression (UTC)"
    exit 1
    ;;
esac
# shellcheck disable=SC2086 # split the schedule into its fields
set -f
set -- $SCHEDULE
set +f
if [ "$#" -ne 5 ]; then
  log "ERROR: BACKUP_CRON_SCHEDULE must be a five-field cron expression (UTC)"
  exit 1
fi

if ! grep -qs " ${BACKUP_DIR} " /proc/mounts; then
  log "WARNING: ${BACKUP_DIR} is not a mount point; is the backup volume attached? Backups written here are lost on redeploy"
fi
mkdir -p "$BACKUP_DIR/db" "$BACKUP_DIR/errors-db" "$BACKUP_DIR/blobs" "$BACKUP_DIR/blobs-deleted"
if [ "$(id -u)" -eq 0 ]; then
  # Only what isn't already the job user's: a new volume, or files from a run started as root.
  find "$BACKUP_DIR" ! -user "$RUN_AS" -exec chown "$RUN_AS:$RUN_AS" {} \;
fi

# `export -p` quotes every value so the file can be sourced back as it was.
mkdir -p "$(dirname "$ENV_FILE")"
chmod 0700 "$(dirname "$ENV_FILE")"
(
  umask 077
  export -p >"$ENV_FILE.tmp"
)
mv -f "$ENV_FILE.tmp" "$ENV_FILE"

mkdir -p "$CRONTAB_DIR"
printf '%s /usr/local/bin/traces-backup-now >/proc/1/fd/1 2>&1\n' "$SCHEDULE" >"$CRONTAB_DIR/root"

last="never"
if [ -s "$BACKUP_DIR/.last-success" ]; then last="$(cat "$BACKUP_DIR/.last-success")"; fi
log "schedule ${SCHEDULE} (UTC); last successful run: ${last}"
log "to run one now: railway ssh --service backup, then traces-backup-now (docs/RUNBOOK.md)"

# -f: foreground (PID 1, so the restart policy sees it exit); -d 8: log to stderr.
exec crond -f -d 8 -c "$CRONTAB_DIR"
