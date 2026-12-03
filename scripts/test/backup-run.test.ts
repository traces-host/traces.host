import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * Runs ops/backup/run.sh under `sh` with stub pg_dump, pg_restore, rclone and curl on PATH, so
 * the delete guard, alerts and heartbeat are checked without a database, bucket or network.
 * The stubs record every call in calls.log; sort, comm, wc and tr are the system's own.
 * Each run spawns a shell, so the suite takes a few seconds.
 */
const SCRIPT = fileURLToPath(new URL("../../ops/backup/run.sh", import.meta.url));
/** `sh` by default; BACKUP_TEST_SHELL=dash (or busybox's ash) checks another POSIX shell. */
const SHELL = process.env.BACKUP_TEST_SHELL ?? "sh";

const STUBS: Record<string, string> = {
  pg_dump: `#!/bin/sh
for a in "$@"; do case "$a" in --file=*) printf 'dump' >"\${a#--file=}" ;; esac; done
echo "pg_dump $*" >>"$STUB_DIR/calls.log"`,
  pg_restore: `#!/bin/sh
echo "pg_restore $*" >>"$STUB_DIR/calls.log"`,
  rclone: `#!/bin/sh
echo "rclone $*" >>"$STUB_DIR/calls.log"
case "$1" in
  lsf)
    for a in "$@"; do last="$a"; done
    case "$last" in
      railway:*) cat "$STUB_DIR/src.txt" ;;
      */blobs) cat "$STUB_DIR/dst.txt"; exit "\${STUB_DST_STATUS:-0}" ;;
    esac ;;
esac`,
  curl: `#!/bin/sh
echo "curl $*" >>"$STUB_DIR/calls.log"
for a in "$@"; do case "$a" in @*) cat "\${a#@}" >>"$STUB_DIR/alerts.log" ;; esac; done`,
};

const ENV = {
  DATABASE_URL: "postgres://user:db-secret@db/traces",
  BUCKET: "traces-blobs-abc",
  ACCESS_KEY_ID: "key-id",
  SECRET_ACCESS_KEY: "bucket-secret",
  ENDPOINT: "https://storage.example",
  OFFSITE_BUCKET: "offsite-bucket",
  OFFSITE_ACCESS_KEY_ID: "offsite-id",
  OFFSITE_SECRET_ACCESS_KEY: "offsite-secret",
  OFFSITE_ENDPOINT: "https://offsite.example",
  RAILWAY_ENVIRONMENT_NAME: "production",
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "backup-run-"));
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(dir, name), `${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Object listings as `rclone lsf --format ps` prints them: path, tab, size. */
function objects(prefix: string, n: number, size = 10) {
  return Array.from({ length: n }, (_, i) => `${prefix}${i}\t${size}\n`).join("");
}

function run(src: string, dst: string, env: Record<string, string> = {}) {
  writeFileSync(join(dir, "src.txt"), src);
  writeFileSync(join(dir, "dst.txt"), dst);
  rmSync(join(dir, "calls.log"), { force: true });
  rmSync(join(dir, "alerts.log"), { force: true });
  const result = spawnSync(SHELL, [SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      STUB_DIR: dir,
      ...ENV,
      ...env,
    },
  });
  const read = (name: string) => {
    try {
      return readFileSync(join(dir, name), "utf8");
    } catch {
      return "";
    }
  };
  const calls = read("calls.log").split("\n").filter(Boolean);
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    calls,
    sync: calls.find((c) => c.startsWith("rclone sync ")),
    alerts: read("alerts.log"),
  };
}

const HOOKS = {
  BACKUP_ALERT_WEBHOOK_URL: "https://hooks.example/alert-token",
  BACKUP_HEARTBEAT_URL: "https://heartbeat.example/ping-token",
};

describe("ops/backup/run.sh", { timeout: 30_000 }, () => {
  it("dumps, syncs with a --max-delete backstop and pings the heartbeat", () => {
    const r = run(objects("blob", 100) + objects("new", 3), objects("blob", 100), HOOKS);
    expect(r.status, r.output).toBe(0);
    expect(r.calls.some((c) => / offsite:offsite-bucket\/db\/\S+\.dump$/.test(c))).toBe(true);
    expect(r.sync).toContain("--backup-dir offsite:offsite-bucket/blobs-deleted/");
    expect(r.sync).toContain("--max-delete 5");
    expect(r.calls.at(-1)).toBe(
      "curl --fail --silent --show-error --max-time 20 --retry 2 --output /dev/null https://heartbeat.example/ping-token",
    );
    expect(r.alerts).toBe("");
    expect(r.output).toContain("the sync would move 0 to blobs-deleted/");
  });

  it("treats a missing off-site blobs/ prefix as the first run", () => {
    const r = run(objects("blob", 4), "", { STUB_DST_STATUS: "3" });
    expect(r.status, r.output).toBe(0);
    expect(r.sync).toContain("--max-delete 0");
  });

  it("fails when listing the off-site copy fails for another reason", () => {
    const r = run(objects("blob", 4), "", { ...HOOKS, STUB_DST_STATUS: "1" });
    expect(r.status).toBe(1);
    expect(r.sync).toBeUndefined();
    expect(r.alerts).toContain("while listing the app bucket and the off-site blobs");
  });

  it("refuses to sync a recreated bucket that would move the off-site copy aside, and alerts", () => {
    const r = run(objects("new", 5), objects("blob", 100), HOOKS);
    expect(r.status).toBe(1);
    expect(r.sync).toBeUndefined();
    expect(r.output).toContain("the sync would move 100 of 100 off-site blobs (more than 5%)");
    const alert = JSON.parse(r.alerts) as { content: string; text: string };
    expect(alert.content).toBe(alert.text);
    expect(alert.content).toContain("traces.host backup FAILED in production");
    expect(alert.content).toContain("would move 100 of 100 off-site blobs");
    // Nothing from the environment but the environment's name.
    for (const value of [...Object.values(ENV), ...Object.values(HOOKS)]) {
      if (value !== "production") expect(r.alerts).not.toContain(value);
    }
    expect(r.calls.some((c) => c.includes("heartbeat"))).toBe(false);
  });

  it("counts overwritten objects as moved, not only deleted ones", () => {
    const r = run(objects("blob", 100, 99), objects("blob", 100, 10), HOOKS);
    expect(r.status).toBe(1);
    expect(r.output).toContain("would move 100 of 100");
  });

  it("honours BACKUP_MAX_DELETE_PERCENT at the boundary", () => {
    // 10 of 100 moved: refused at 5%, allowed at 10% with a backstop of 10.
    const src = objects("blob", 90);
    const dst = objects("blob", 100);
    expect(run(src, dst).status).toBe(1);
    const r = run(src, dst, { BACKUP_MAX_DELETE_PERCENT: "10" });
    expect(r.status, r.output).toBe(0);
    expect(r.sync).toContain("--max-delete 10");
  });

  it("syncs anyway, without --max-delete, when BACKUP_FORCE_SYNC=1", () => {
    const r = run(objects("new", 5), objects("blob", 100), { BACKUP_FORCE_SYNC: "1" });
    expect(r.status, r.output).toBe(0);
    expect(r.sync).toBeDefined();
    expect(r.sync).not.toContain("--max-delete");
    expect(r.output).toContain("BACKUP_FORCE_SYNC=1: skipping the delete guard");
  });

  it("refuses an empty app bucket even when forced", () => {
    const r = run("", objects("blob", 10), { ...HOOKS, BACKUP_FORCE_SYNC: "1" });
    expect(r.status).toBe(1);
    expect(r.sync).toBeUndefined();
    expect(r.output).toContain("the app bucket lists no objects");
    expect(r.alerts).toContain("while checking the blob sync is safe");
  });

  it("rejects a BACKUP_MAX_DELETE_PERCENT that isn't a whole percent", () => {
    for (const value of ["abc", "5.5", "101", "-1"]) {
      const r = run(objects("blob", 4), objects("blob", 4), { BACKUP_MAX_DELETE_PERCENT: value });
      expect(r.status, value).toBe(1);
      expect(r.calls).toEqual([]);
    }
  });

  it("alerts when a required variable is missing", () => {
    const r = run(objects("blob", 4), "", { ...HOOKS, OFFSITE_BUCKET: "" });
    expect(r.status).not.toBe(0);
    expect(r.alerts).toContain("while checking the configuration");
  });

  it("backs up the error tracker's database when ERRORS_DATABASE_URL is set", () => {
    const without = run(objects("blob", 4), objects("blob", 4));
    expect(without.calls.some((c) => c.includes("errors-db/"))).toBe(false);
    const r = run(objects("blob", 4), objects("blob", 4), {
      ERRORS_DATABASE_URL: "postgres://errors@errors-db/errors",
    });
    expect(r.status, r.output).toBe(0);
    expect(r.calls.filter((c) => c.startsWith("pg_dump "))).toHaveLength(2);
    expect(r.calls.some((c) => / offsite:offsite-bucket\/errors-db\/\S+\.dump$/.test(c))).toBe(
      true,
    );
  });
});
