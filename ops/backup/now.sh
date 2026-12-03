#!/bin/sh
# Starts one backup run (ops/backup/run.sh) now, the way crond does: with the service's
# environment, as the postgres user, and never two at once. Installed as traces-backup-now; run
# it as root (`railway ssh --service backup`, then `traces-backup-now`).
set -eu

ENV_FILE="${BACKUP_ENV_FILE:-/run/traces-backup/env}"
LOCK_FILE="${BACKUP_LOCK_FILE:-/run/traces-backup/lock}"

if [ "$(id -u)" -ne 0 ]; then
  echo "traces-backup-now: run as root" >&2
  exit 1
fi
if [ ! -r "$ENV_FILE" ]; then
  echo "traces-backup-now: ${ENV_FILE} is missing; is the backup service's entry point running?" >&2
  exit 1
fi
# shellcheck disable=SC1090
. "$ENV_FILE"
# The job user can't read root's home; rclone and psql look there for config files.
export HOME=/tmp

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "traces-backup-now: a backup run is already in progress; not starting another" >&2
  exit 1
fi
# The lock stays held through fd 9 until the run exits.
exec su-exec postgres /usr/local/bin/traces-backup
