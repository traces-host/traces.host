import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { IngestBatchSchema } from "../../packages/core-server/src/errors/wire.ts";

/**
 * Runs ops/backup/run.sh and ops/backup/service.sh with stub Postgres tools, rclone, curl, df and
 * crond on PATH, so dumps, the restore check, rotation, the disk and delete guards, alerts and
 * the off-site copy are checked without a database, bucket or network. The stubs record every
 * call in calls.log; sort, comm, awk and the rest are the system's own.
 *
 * Every test runs under `sh` and, when installed, `dash` (BACKUP_TEST_SHELL adds another, such
 * as busybox's ash). Each run spawns a shell, so the suite takes a few seconds.
 */
const RUN = fileURLToPath(new URL("../../ops/backup/run.sh", import.meta.url));
const SERVICE = fileURLToPath(new URL("../../ops/backup/service.sh", import.meta.url));

const SHELLS = [
  ...new Set(
    ["sh", "dash", process.env.BACKUP_TEST_SHELL].filter(
      (s): s is string => !!s && spawnSync("sh", ["-c", `command -v ${s}`]).status === 0,
    ),
  ),
];

const STUBS: Record<string, string> = {
  pg_dump: `#!/bin/sh
echo "pg_dump $*" >>"$STUB_DIR/calls.log"
[ "\${STUB_DUMP_STATUS:-0}" = 0 ] || exit "$STUB_DUMP_STATUS"
for a in "$@"; do case "$a" in --file=*) printf 'dump' >"\${a#--file=}" ;; esac; done`,
  pg_restore: `#!/bin/sh
echo "pg_restore $*" >>"$STUB_DIR/calls.log"
case " $* " in
  *" --list "*) exit "\${STUB_LIST_STATUS:-0}" ;;
  *" --dbname="*) exit "\${STUB_RESTORE_STATUS:-0}" ;;
esac`,
  psql: `#!/bin/sh
echo "psql $*" >>"$STUB_DIR/calls.log"
for a in "$@"; do sql="$a"; done
case "$sql" in
  "select exists (select 1 from "*)
    table="\${sql#select exists (select 1 from }"; table="\${table%)}"
    case " $* " in
      *" --host="*)
        case " \${STUB_RESTORED_MISSING:-} " in *" $table "*) exit 1 ;; esac
        case " \${STUB_RESTORED_EMPTY:-} " in *" $table "*) echo f; exit 0 ;; esac
        echo t ;;
      *) echo "\${STUB_SOURCE_ROWS:-t}" ;;
    esac ;;
esac`,
  initdb: `#!/bin/sh
echo "initdb $*" >>"$STUB_DIR/calls.log"
for a in "$@"; do case "$a" in --pgdata=*) mkdir -p "\${a#--pgdata=}" ;; esac; done`,
  pg_ctl: `#!/bin/sh
echo "pg_ctl $*" >>"$STUB_DIR/calls.log"
for a in "$@"; do case "$a" in --pgdata=*) data="\${a#--pgdata=}" ;; esac; done
for a in "$@"; do last="$a"; done
case "$last" in
  start) touch "$data/postmaster.pid"; echo started >>"$STUB_DIR/cluster.log" ;;
  stop) rm -f "$data/postmaster.pid"; echo stopped >>"$STUB_DIR/cluster.log" ;;
esac`,
  rclone: `#!/bin/sh
echo "rclone $*" >>"$STUB_DIR/calls.log"
case "$1" in
  lsf)
    for a in "$@"; do last="$a"; done
    case "$last" in
      railway:*) cat "$STUB_DIR/src.txt"; exit "\${STUB_SRC_STATUS:-0}" ;;
      offsite:*/blobs) cat "$STUB_DIR/offsite.txt" ;;
      */blobs) cat "$STUB_DIR/dst.txt"; exit "\${STUB_DST_STATUS:-0}" ;;
    esac ;;
  sync) exit "\${STUB_SYNC_STATUS:-0}" ;;
esac`,
  curl: `#!/bin/sh
echo "curl $*" >>"$STUB_DIR/calls.log"
for a in "$@"; do url="$a"; done
prev=""
for a in "$@"; do
  case "$prev:$a" in
    --data-binary:@*) printf '%s\\t%s\\n' "$url" "$(cat "\${a#@}")" >>"$STUB_DIR/posts.log" ;;
    --header:@*) cat "\${a#@}" >>"$STUB_DIR/headers.log" ;;
  esac
  prev="$a"
done`,
  df: `#!/bin/sh
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "/dev/vol \${STUB_DF_TOTAL:-5000000} \${STUB_DF_USED:-1000000} 4000000 20% /backups"`,
  crond: `#!/bin/sh
echo "crond $*" >>"$STUB_DIR/calls.log"`,
};

const ENV = {
  DATABASE_URL: "postgres://user:db-secret@db/traces",
  ERRORS_DATABASE_URL: "postgres://errors:errors-secret@errors-db/errors",
  BUCKET: "traces-blobs-abc",
  ACCESS_KEY_ID: "key-id",
  SECRET_ACCESS_KEY: "bucket-secret",
  ENDPOINT: "https://storage.example",
  RAILWAY_ENVIRONMENT_NAME: "production",
};

const OFFSITE = {
  OFFSITE_BUCKET: "offsite-bucket",
  OFFSITE_ACCESS_KEY_ID: "offsite-id",
  OFFSITE_SECRET_ACCESS_KEY: "offsite-secret",
  OFFSITE_ENDPOINT: "https://offsite.example",
};

const HOOKS = {
  BACKUP_ALERT_WEBHOOK_URL: "https://hooks.example/alert-token",
  BACKUP_HEARTBEAT_URL: "https://heartbeat.example/ping-token",
};

const TRACKER = {
  ERRORS_INGEST_URL: "http://errors.railway.internal:8080/api/ingest",
  ERRORS_INGEST_KEY: "ingest-key-0123456789abcdef0123456789abcdef",
  RAILWAY_GIT_COMMIT_SHA: "0123456789abcdef0123456789abcdef01234567",
};

/** UTC `YYYY-MM-DD`, `days` before today. */
function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

function isSunday(date: string): boolean {
  return new Date(`${date}T00:00:00Z`).getUTCDay() === 0;
}

/** Object listings as `rclone lsf --format ps` prints them: path, tab, size. */
function objects(prefix: string, n: number, size = 10) {
  return Array.from({ length: n }, (_, i) => `${prefix}${i}\t${size}\n`).join("");
}

interface Post {
  url: string;
  body: unknown;
}

/** spawnSync's result shape, without blocking the event loop (tests run concurrently). */
function exec(
  command: string,
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const SANDBOXES: string[] = [];
afterAll(() => {
  for (const dir of SANDBOXES) rmSync(dir, { recursive: true, force: true });
});

/** A temporary directory with the stubs and a fresh volume (one per test: they run concurrently). */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "backup-run-"));
  SANDBOXES.push(dir);
  const backups = join(dir, "backups");
  mkdirSync(backups);
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(dir, name), `${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  const read = (name: string) => {
    try {
      return readFileSync(join(dir, name), "utf8");
    } catch {
      return "";
    }
  };
  const files = (sub: string): string[] => {
    const path = join(backups, sub);
    return existsSync(path) ? readdirSync(path).sort() : [];
  };
  const PATH = `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`;

  async function run(
    shell: string,
    src: string,
    dst: string,
    env: Record<string, string> = {},
    offsite = "",
  ) {
    writeFileSync(join(dir, "src.txt"), src);
    writeFileSync(join(dir, "dst.txt"), dst);
    writeFileSync(join(dir, "offsite.txt"), offsite);
    for (const log of ["calls.log", "posts.log", "headers.log", "cluster.log"]) {
      rmSync(join(dir, log), { force: true });
    }
    const result = await exec(shell, [RUN], {
      PATH,
      STUB_DIR: dir,
      BACKUP_DIR: backups,
      ...ENV,
      ...env,
    });
    const calls = read("calls.log").split("\n").filter(Boolean);
    const posts: Post[] = read("posts.log")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [url = "", body = ""] = line.split("\t");
        return { url, body: JSON.parse(body) };
      });
    const webhook = posts.filter((p) => p.url === HOOKS.BACKUP_ALERT_WEBHOOK_URL);
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      calls,
      syncs: calls.filter((c) => c.startsWith("rclone sync ")),
      sync: calls.find((c) => c.startsWith("rclone sync railway:")),
      alerts: webhook.map((p) => (p.body as { content: string }).content).join("\n"),
      webhook,
      tracker: posts.filter((p) => p.url === TRACKER.ERRORS_INGEST_URL),
      cluster: read("cluster.log").split("\n").filter(Boolean),
    };
  }

  function start(shell: string, env: Record<string, string>) {
    rmSync(join(dir, "calls.log"), { force: true });
    return exec(shell, [SERVICE], {
      PATH,
      STUB_DIR: dir,
      BACKUP_DIR: backups,
      BACKUP_ENV_FILE: join(dir, "run", "env"),
      BACKUP_CRONTAB_DIR: join(dir, "crontabs"),
      ...env,
    });
  }

  return { dir, backups, read, files, run, start };
}

describe.each(SHELLS)(
  "ops/backup/run.sh under %s",
  { concurrent: true, timeout: 60_000 },
  (shell) => {
    /** A fresh sandbox per test, so tests can run concurrently. */
    function setup() {
      const box = sandbox();
      const run = (src: string, dst: string, env: Record<string, string> = {}, offsite = "") =>
        box.run(shell, src, dst, env, offsite);
      return { ...box, run };
    }

    it("dumps both databases to the volume, restore-checks them, mirrors blobs and pings the heartbeat", async () => {
      const { run, files, backups } = setup();
      const r = await run(objects("blob", 100) + objects("new", 3), objects("blob", 100), HOOKS);
      expect(r.status, r.output).toBe(0);
      const today = daysAgo(0);
      expect(files("db")).toEqual([`${today}.dump`]);
      expect(files("errors-db")).toEqual([`${today}.dump`]);
      // Written under a temporary name, read back, then renamed.
      expect(r.calls).toContain(`pg_restore --list ${backups}/db/.${today}.dump.partial`);
      // One throwaway cluster per database, stopped each time.
      expect(r.cluster).toEqual(["started", "stopped", "started", "stopped"]);
      expect(r.calls.filter((c) => c.startsWith("pg_restore --no-owner"))).toHaveLength(2);
      expect(r.output).toContain(
        "restore check ok (users=t traces=t drizzle.__drizzle_migrations=t )",
      );
      expect(r.output).toContain("restore check ok (issues=t events=t");
      expect(r.sync).toBe(
        `rclone sync railway:traces-blobs-abc ${backups}/blobs --backup-dir ${backups}/blobs-deleted/${r.sync?.split("blobs-deleted/")[1]?.split(" ")[0]} --max-delete 5 --size-only --fast-list --transfers 8 --stats-one-line --stats 60s --stats-log-level NOTICE`,
      );
      expect(r.syncs).toHaveLength(1);
      expect(r.calls.some((c) => c.includes("offsite:"))).toBe(false);
      expect(r.calls.at(-1)).toBe(
        "curl --fail --silent --show-error --max-time 20 --retry 2 --output /dev/null https://heartbeat.example/ping-token",
      );
      expect(r.webhook).toEqual([]);
      expect(readFileSync(join(backups, ".last-success"), "utf8")).toMatch(/^\d{4}-\d\d-\d\dT/);
      expect(r.output).toContain("the sync would move 0 to blobs-deleted/ and add 30 bytes");
    });

    it("skips the tracker's database when ERRORS_DATABASE_URL is unset", async () => {
      const { run, files } = setup();
      const r = await run(objects("blob", 4), objects("blob", 4), { ERRORS_DATABASE_URL: "" });
      expect(r.status, r.output).toBe(0);
      expect(files("errors-db")).toEqual([]);
      expect(r.calls.filter((c) => c.startsWith("pg_dump "))).toHaveLength(1);
    });

    it("treats a missing mirror as the first run", async () => {
      const { run } = setup();
      const r = await run(objects("blob", 4), "", { STUB_DST_STATUS: "3" });
      expect(r.status, r.output).toBe(0);
      expect(r.sync).toContain("--max-delete 0");
    });

    it("keeps going after a failed step, then fails the run and alerts with every failure", async () => {
      const { run, files, backups } = setup();
      const r = await run(objects("blob", 4), "", {
        ...HOOKS,
        STUB_DST_STATUS: "1",
        STUB_DUMP_STATUS: "2",
      });
      expect(r.status).toBe(1);
      expect(r.sync).toBeUndefined();
      expect(files("db")).toEqual([]);
      expect(r.alerts).toBe(
        "traces.host backup FAILED in production: backing up the database: pg_dump failed; " +
          "backing up the error tracker's database: pg_dump failed; " +
          "mirroring the app bucket: listing the volume's blob mirror failed. " +
          "See the backup service's logs (docs/RUNBOOK.md).",
      );
      expect(r.calls.some((c) => c.includes("heartbeat"))).toBe(false);
      expect(existsSync(join(backups, ".last-success"))).toBe(false);
    });

    it("refuses to sync a recreated bucket that would move the mirror aside, and alerts", async () => {
      const { run, files } = setup();
      const r = await run(objects("new", 5), objects("blob", 100), { ...HOOKS, ...TRACKER });
      expect(r.status).toBe(1);
      expect(r.sync).toBeUndefined();
      expect(r.output).toContain(
        "the sync would move 100 of 100 blobs in the volume's blob mirror (more than 5%)",
      );
      const alert = r.webhook[0]?.body as { content: string; text: string };
      expect(alert.content).toBe(alert.text);
      expect(alert.content).toContain("traces.host backup FAILED in production");
      expect(alert.content).toContain("would move 100 of 100 blobs");
      // The dumps still ran.
      expect(files("db")).toHaveLength(1);
      // Nothing from the environment but the environment's name, in any message or argument.
      const sent = JSON.stringify([
        r.webhook,
        r.tracker,
        r.calls.filter((c) => c.startsWith("curl")),
      ]);
      for (const value of [
        ...Object.values(ENV),
        ...Object.values(HOOKS),
        TRACKER.ERRORS_INGEST_KEY,
      ]) {
        if (value !== "production" && !value.startsWith("https://hooks.example")) {
          expect(sent).not.toContain(value);
        }
      }
    });

    it("counts overwritten objects as moved, not only deleted ones", async () => {
      const { run } = setup();
      const r = await run(objects("blob", 100, 99), objects("blob", 100, 10));
      expect(r.status).toBe(1);
      expect(r.output).toContain("would move 100 of 100");
    });

    it("honours BACKUP_MAX_DELETE_PERCENT at the boundary", async () => {
      const { run } = setup();
      // 10 of 100 moved: refused at 5%, allowed at 10% with a backstop of 10.
      const src = objects("blob", 90);
      const dst = objects("blob", 100);
      expect((await run(src, dst)).status).toBe(1);
      const r = await run(src, dst, { BACKUP_MAX_DELETE_PERCENT: "10" });
      expect(r.status, r.output).toBe(0);
      expect(r.sync).toContain("--max-delete 10");
    });

    it("syncs anyway, without --max-delete, when BACKUP_FORCE_SYNC=1", async () => {
      const { run } = setup();
      const r = await run(objects("new", 5), objects("blob", 100), { BACKUP_FORCE_SYNC: "1" });
      expect(r.status, r.output).toBe(0);
      expect(r.sync).toBeDefined();
      expect(r.sync).not.toContain("--max-delete");
      expect(r.output).toContain("BACKUP_FORCE_SYNC=1: skipping the delete guard");
    });

    it("refuses an empty app bucket even when forced", async () => {
      const { run } = setup();
      const r = await run("", objects("blob", 10), { ...HOOKS, BACKUP_FORCE_SYNC: "1" });
      expect(r.status).toBe(1);
      expect(r.sync).toBeUndefined();
      expect(r.alerts).toContain(
        "mirroring the app bucket: the source of the volume's blob mirror lists no objects",
      );
    });

    it("rejects bad numbers before doing anything", async () => {
      const { run } = setup();
      const bad: Record<string, string>[] = [
        { BACKUP_MAX_DELETE_PERCENT: "abc" },
        { BACKUP_MAX_DELETE_PERCENT: "5.5" },
        { BACKUP_MAX_DELETE_PERCENT: "101" },
        { BACKUP_MAX_DELETE_PERCENT: "-1" },
        { BACKUP_KEEP_DAILY: "0" },
        { BACKUP_KEEP_WEEKLY: "four" },
        { BACKUP_DELETED_RETENTION_DAYS: "30d" },
      ];
      for (const env of bad) {
        const r = await run(objects("blob", 4), objects("blob", 4), env);
        expect(r.status, JSON.stringify(env)).toBe(1);
        expect(r.calls).toEqual([]);
      }
    });

    it("alerts when a required variable is missing or the volume isn't there", async () => {
      const { run, dir } = setup();
      const missing = await run(objects("blob", 4), "", { ...HOOKS, BUCKET: "" });
      expect(missing.status).toBe(1);
      expect(missing.alerts).toContain("exit 1 while checking the configuration");

      const noVolume = await run(objects("blob", 4), "", {
        ...HOOKS,
        BACKUP_DIR: join(dir, "nope"),
      });
      expect(noVolume.status).toBe(1);
      expect(noVolume.output).toContain("the backup directory is missing or not writable");
      expect(noVolume.alerts).toContain("while checking the configuration");
    });

    describe("restore check", () => {
      it("fails the run and alerts when the dump doesn't restore, but keeps the dump", async () => {
        const { run, files } = setup();
        const r = await run(objects("blob", 4), objects("blob", 4), {
          ...HOOKS,
          STUB_RESTORE_STATUS: "1",
        });
        expect(r.status).toBe(1);
        expect(r.alerts).toContain("backing up the database: the dump did not restore");
        expect(r.alerts).toContain(
          "backing up the error tracker's database: the dump did not restore",
        );
        expect(files("db")).toEqual([`${daysAgo(0)}.dump`]);
        // The cluster is stopped even though the step failed.
        expect(r.cluster).toEqual(["started", "stopped", "started", "stopped"]);
        expect(r.calls.some((c) => c.includes("heartbeat"))).toBe(false);
      });

      it("fails when a key table restores empty although the database had rows", async () => {
        const { run } = setup();
        const r = await run(objects("blob", 4), objects("blob", 4), {
          ...HOOKS,
          STUB_RESTORED_EMPTY: "traces",
        });
        expect(r.status).toBe(1);
        expect(r.alerts).toContain(
          "backing up the database: key table traces restored empty, but the database had rows",
        );
      });

      it("accepts empty tables where the database is empty too (a new environment)", async () => {
        const { run } = setup();
        const r = await run(objects("blob", 4), objects("blob", 4), {
          STUB_SOURCE_ROWS: "f",
          STUB_RESTORED_EMPTY: "users traces issues events",
        });
        expect(r.status, r.output).toBe(0);
      });

      it("fails when a key table is missing from the restored dump", async () => {
        const { run } = setup();
        const r = await run(objects("blob", 4), objects("blob", 4), {
          ...HOOKS,
          STUB_RESTORED_MISSING: "drizzle.__drizzle_migrations",
        });
        expect(r.status).toBe(1);
        expect(r.alerts).toContain(
          "key table drizzle.__drizzle_migrations is missing from the restored dump",
        );
      });

      it("doesn't rename a dump that doesn't read back", async () => {
        const { run, files } = setup();
        const r = await run(objects("blob", 4), objects("blob", 4), { STUB_LIST_STATUS: "1" });
        expect(r.status).toBe(1);
        expect(files("db")).toEqual([]);
        expect(r.output).toContain("the dump does not read back");
      });
    });

    describe("rotation", () => {
      function seed(backups: string) {
        for (const sub of ["db", "errors-db"]) {
          mkdirSync(join(backups, sub), { recursive: true });
          for (let age = 1; age <= 40; age++) {
            writeFileSync(join(backups, sub, `${daysAgo(age)}.dump`), "old");
          }
          writeFileSync(join(backups, sub, "notes.txt"), "kept");
          writeFileSync(join(backups, sub, `.${daysAgo(3)}.dump.partial`), "leftover");
        }
        for (const age of [0, 29, 30, 45]) {
          mkdirSync(join(backups, "blobs-deleted", `${daysAgo(age)}T090000Z`), { recursive: true });
        }
      }

      /** What retention keeps: younger than 7 days, or a Sunday younger than 4 weeks. */
      function kept() {
        const out = [`${daysAgo(0)}.dump`];
        for (let age = 1; age <= 40; age++) {
          const date = daysAgo(age);
          if (age < 7 || (isSunday(date) && age < 28)) out.push(`${date}.dump`);
        }
        return [...out, "notes.txt"].sort();
      }

      it("keeps 7 daily and 4 weekly (Sunday) dumps and 30 days of deleted blobs", async () => {
        const { run, files, backups } = setup();
        seed(backups);
        const r = await run(objects("blob", 4), objects("blob", 4));
        expect(r.status, r.output).toBe(0);
        expect(files("db")).toEqual(kept());
        expect(files("errors-db")).toEqual(kept());
        expect(files("db").filter((f) => f.endsWith(".dump")).length).toBeGreaterThanOrEqual(10);
        const stamps = files("blobs-deleted").map((f) => f.slice(0, 10));
        expect(stamps).toEqual([daysAgo(29), daysAgo(0)]);
      });

      it("honours the retention variables", async () => {
        const { run, files, backups } = setup();
        seed(backups);
        const r = await run(objects("blob", 4), objects("blob", 4), {
          BACKUP_KEEP_DAILY: "2",
          BACKUP_KEEP_WEEKLY: "0",
          BACKUP_DELETED_RETENTION_DAYS: "1",
        });
        expect(r.status, r.output).toBe(0);
        expect(files("db")).toEqual(
          [`${daysAgo(1)}.dump`, `${daysAgo(0)}.dump`, "notes.txt"].sort(),
        );
        expect(files("blobs-deleted").map((f) => f.slice(0, 10))).toEqual([daysAgo(0)]);
      });

      it("prunes nothing for a step that failed", async () => {
        const { run, files, backups } = setup();
        seed(backups);
        const r = await run(objects("new", 5), objects("blob", 100), {
          STUB_RESTORE_STATUS: "1",
        });
        expect(r.status).toBe(1);
        // Today's dump is added, nothing is pruned: the restore check failed.
        expect(files("db")).toHaveLength(42);
        // The mirror was refused, so blobs-deleted/ keeps even its oldest folder.
        expect(files("blobs-deleted")).toHaveLength(4);
      });
    });

    describe("disk guard", () => {
      it("skips the blob mirror (after the dumps) when it would pass 90%, and alerts", async () => {
        const { run, files } = setup();
        // 85% used, and the mirror would add 600 MB to a 5 GB volume: 96%.
        const r = await run(
          objects("blob", 4) + objects("big", 3, 200_000_000),
          objects("blob", 4),
          {
            ...HOOKS,
            ...TRACKER,
            STUB_DF_USED: "4250000",
          },
        );
        expect(r.status).toBe(1);
        expect(r.sync).toBeUndefined();
        expect(files("db")).toHaveLength(1);
        expect(r.alerts).toContain(
          "mirroring the app bucket: the blob mirror would fill the backup volume to 96% (limit 90%); skipped it",
        );
        expect(r.tracker).toHaveLength(1);
      });

      it("warns from 80%, and still mirrors", async () => {
        const { run } = setup();
        const r = await run(objects("blob", 4), objects("blob", 4), {
          ...HOOKS,
          ...TRACKER,
          STUB_DF_USED: "4100000",
        });
        expect(r.status, r.output).toBe(0);
        expect(r.sync).toBeDefined();
        expect(r.alerts).toBe(
          "traces.host backup WARNING in production: the backup volume will be 82% full after this run (warning at 80%, the blob mirror stops at 90%). See the backup service's logs (docs/RUNBOOK.md).",
        );
        const event = IngestBatchSchema.parse(r.tracker[0]?.body).events[0];
        expect(event?.level).toBe("warning");
        expect(event?.exception?.type).toBe("BackupWarning");
      });
    });

    describe("error tracker", () => {
      it("sends one well-formed event per failed run, with the key in a header file", async () => {
        const { run, read } = setup();
        const r = await run(objects("blob", 4), "", { ...TRACKER, STUB_DST_STATUS: "1" });
        expect(r.status).toBe(1);
        expect(r.tracker).toHaveLength(1);
        const batch = IngestBatchSchema.parse(r.tracker[0]?.body);
        expect(batch.events).toHaveLength(1);
        expect(batch.events[0]).toMatchObject({
          level: "error",
          environment: "production",
          release: TRACKER.RAILWAY_GIT_COMMIT_SHA,
          message:
            "backup failed: mirroring the app bucket: listing the volume's blob mirror failed",
          exception: {
            type: "BackupFailed",
            message: "mirroring the app bucket: listing the volume's blob mirror failed",
            frames: [],
          },
          context: { job: "backup" },
        });
        expect(read("headers.log")).toBe(`Authorization: Bearer ${TRACKER.ERRORS_INGEST_KEY}\n`);
        expect(r.calls.join("\n")).not.toContain(TRACKER.ERRORS_INGEST_KEY);
      });

      it("stays quiet on success, and without a key", async () => {
        const { run } = setup();
        expect((await run(objects("blob", 4), objects("blob", 4), TRACKER)).tracker).toEqual([]);
        const r = await run(objects("blob", 4), "", {
          ...TRACKER,
          ERRORS_INGEST_KEY: "",
          STUB_DST_STATUS: "1",
        });
        expect(r.status).toBe(1);
        expect(r.tracker).toEqual([]);
      });
    });

    describe("off-site copy", () => {
      it("copies the dumps and syncs the mirror off-site when OFFSITE_BUCKET is set", async () => {
        const { run, backups } = setup();
        const r = await run(objects("blob", 4), objects("blob", 4), OFFSITE, objects("blob", 4));
        expect(r.status, r.output).toBe(0);
        expect(r.calls).toContain(
          `rclone copy ${backups}/db offsite:offsite-bucket/db --exclude .* --stats-one-line --stats-log-level NOTICE`,
        );
        expect(r.calls).toContain(
          `rclone copy ${backups}/errors-db offsite:offsite-bucket/errors-db --exclude .* --stats-one-line --stats-log-level NOTICE`,
        );
        const offsite = r.syncs.find((c) => c.startsWith(`rclone sync ${backups}/blobs `));
        expect(offsite).toContain(
          "offsite:offsite-bucket/blobs --backup-dir offsite:offsite-bucket/blobs-deleted/",
        );
        expect(offsite).toContain("--max-delete 0");
      });

      it("guards the off-site sync like the mirror", async () => {
        const { run } = setup();
        const r = await run(
          objects("blob", 4),
          objects("blob", 4),
          { ...OFFSITE, ...HOOKS },
          objects("old", 50),
        );
        expect(r.status).toBe(1);
        expect(r.syncs).toHaveLength(1);
        expect(r.alerts).toContain(
          "copying to the off-site bucket: the sync would move 50 of 50 blobs in the off-site blob copy",
        );
      });

      it("needs the rest of the off-site settings once OFFSITE_BUCKET is set", async () => {
        const { run } = setup();
        const r = await run(objects("blob", 4), objects("blob", 4), {
          OFFSITE_BUCKET: "offsite-bucket",
        });
        expect(r.status).toBe(1);
        expect(r.output).toContain("OFFSITE_ACCESS_KEY_ID is required");
        expect(r.calls).toEqual([]);
      });
    });
  },
);

describe.each(SHELLS)(
  "ops/backup/service.sh under %s",
  { concurrent: true, timeout: 30_000 },
  (shell) => {
    it("writes the crontab and a root-only environment file, then runs crond", async () => {
      const { start: startIn, read, backups, dir } = sandbox();

      const start = (env: Record<string, string>) => startIn(shell, env);
      const tricky = `it's "quoted" $HOME \`x\` \\ end`;
      const r = await start({ BACKUP_CRON_SCHEDULE: "0 9 * * *", DATABASE_URL: tricky });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(readFileSync(join(dir, "crontabs", "root"), "utf8")).toBe(
        "0 9 * * * /usr/local/bin/traces-backup-now >/proc/1/fd/1 2>&1\n",
      );
      expect(read("calls.log")).toBe(`crond -f -d 8 -c ${join(dir, "crontabs")}\n`);
      expect(statSync(join(dir, "run", "env")).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "run")).mode & 0o777).toBe(0o700);
      for (const sub of ["db", "errors-db", "blobs", "blobs-deleted"]) {
        expect(existsSync(join(backups, sub))).toBe(true);
      }
      // Sourcing the file gives back the environment exactly.
      const back = spawnSync(
        shell,
        ["-c", `. "${join(dir, "run", "env")}" && printf '%s' "$DATABASE_URL"`],
        { encoding: "utf8", env: { PATH: process.env.PATH } },
      );
      expect(back.stdout).toBe(tricky);
      expect(r.stdout + r.stderr).toContain("last successful run: never");
    });

    it("refuses to start without a five-field schedule", async () => {
      const { start: startIn, read } = sandbox();

      const start = (env: Record<string, string>) => startIn(shell, env);
      for (const schedule of ["", "daily", "0 9 * *", "0 9 * * * *", "0 9 * * *; rm -rf /"]) {
        const r = await start({ BACKUP_CRON_SCHEDULE: schedule });
        expect(r.status, schedule).toBe(1);
        expect(r.stdout + r.stderr).toContain("must be a five-field cron expression");
        expect(read("calls.log")).toBe("");
      }
    });
  },
);
