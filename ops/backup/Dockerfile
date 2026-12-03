# Backup service for traces.host (docs/plans/BETA_READINESS_PLAN.md §I1, docs/RUNBOOK.md).
# Railway builds it from the repo root (`dockerfilePath` in .railway/railway.ts) and runs it as a
# long-running service with the backup volume at /backups; busybox crond starts each run. The
# Postgres major matches the database image (postgres-ssl:18): pg_dump must be at least the
# server's version, and the server binaries run the restore check.
FROM postgres:18-alpine

RUN apk add --no-cache rclone ca-certificates curl su-exec \
  && for tool in crond flock su-exec pg_dump pg_restore psql initdb pg_ctl rclone curl df awk; do \
       command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }; \
     done

COPY ops/backup/run.sh /usr/local/bin/traces-backup
COPY ops/backup/now.sh /usr/local/bin/traces-backup-now
COPY ops/backup/service.sh /usr/local/bin/traces-backup-service
RUN chmod 0755 /usr/local/bin/traces-backup /usr/local/bin/traces-backup-now \
  /usr/local/bin/traces-backup-service

# The image's entrypoint starts a Postgres server; this service only runs crond. It stays root
# (see service.sh); each backup run drops to the postgres user.
ENTRYPOINT []
WORKDIR /tmp
CMD ["/usr/local/bin/traces-backup-service"]
