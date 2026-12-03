# Off-site backup job for traces.host (docs/plans/BETA_READINESS_PLAN.md §I1, docs/RUNBOOK.md).
# Railway builds it from the repo root (`dockerfilePath` in .railway/railway.ts) and runs it on a
# cron schedule. The Postgres major matches the database image (postgres-ssl:18), because
# pg_dump must be at least the server's version.
FROM postgres:18-alpine

RUN apk add --no-cache rclone ca-certificates curl

COPY ops/backup/run.sh /usr/local/bin/traces-backup
RUN chmod 0755 /usr/local/bin/traces-backup

# The image's entrypoint starts a Postgres server; this job only needs the client tools.
ENTRYPOINT []
USER postgres
WORKDIR /tmp
CMD ["/usr/local/bin/traces-backup"]
