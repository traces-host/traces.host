#!/usr/bin/env node
/**
 * Restore drill for the off-site backup (docs/RUNBOOK.md; docs/plans/BETA_READINESS_PLAN.md §I1).
 * Run by the owner on a laptop, never in CI or on Railway:
 *
 *   1. downloads a dump from the off-site bucket (the newest, or `--dump <key>`), or takes a
 *      local file (`--dump-file <path>`);
 *   2. restores it into an empty scratch Postgres (`VERIFY_DATABASE_URL`, a local database you
 *      created for this; it refuses one that already has tables);
 *   3. runs the app's migrator against it, which must apply nothing;
 *   4. prints row counts and fails if `users` or `traces` is empty (`--allow-empty` for staging);
 *   5. checks that 100 sampled revision blobs exist off-site under `blobs/`.
 *
 * Needs `pg_restore` and `psql` (Postgres 18 client), `rclone`, and the OFFSITE_* variables the
 * backup service uses (read-only access is enough).
 *
 *   VERIFY_DATABASE_URL=postgres://localhost/traces_restore_drill \
 *   OFFSITE_BUCKET=… OFFSITE_ENDPOINT=… OFFSITE_ACCESS_KEY_ID=… OFFSITE_SECRET_ACCESS_KEY=… \
 *     node ops/backup/verify.mjs [--dump db/<stamp>.dump | --dump-file <path>] [--allow-empty]
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SAMPLE_BLOBS = 100;

function fail(message) {
  console.error(`verify: FAILED: ${message}`);
  process.exit(1);
}

function need(name) {
  const value = process.env[name];
  if (!value) fail(`${name} is required`);
  return value;
}

function optional(name, fallback) {
  return process.env[name] || fallback;
}

function parseArgs(argv) {
  const out = { dump: undefined, dumpFile: undefined, allowEmpty: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dump") out.dump = argv[++i];
    else if (arg === "--dump-file") out.dumpFile = argv[++i];
    else if (arg === "--allow-empty") out.allowEmpty = true;
    else fail(`unknown argument: ${arg}`);
  }
  return out;
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    ...opts,
  });
}

const args = parseArgs(process.argv.slice(2));
const dbUrl = need("VERIFY_DATABASE_URL");
const psql = (sql) =>
  run("psql", ["--no-psqlrc", "-At", "-v", "ON_ERROR_STOP=1", dbUrl, "-c", sql]).trim();

const offsiteEnv = {
  ...process.env,
  RCLONE_CONFIG_OFFSITE_TYPE: "s3",
  RCLONE_CONFIG_OFFSITE_PROVIDER: optional("OFFSITE_PROVIDER", "Other"),
  RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID: need("OFFSITE_ACCESS_KEY_ID"),
  RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY: need("OFFSITE_SECRET_ACCESS_KEY"),
  RCLONE_CONFIG_OFFSITE_ENDPOINT: need("OFFSITE_ENDPOINT"),
  RCLONE_CONFIG_OFFSITE_REGION: optional("OFFSITE_REGION", "auto"),
  RCLONE_CONFIG_OFFSITE_FORCE_PATH_STYLE: optional("OFFSITE_FORCE_PATH_STYLE", "false"),
};
const dest = `offsite:${need("OFFSITE_BUCKET")}`;
const rclone = (...a) => run("rclone", a, { env: offsiteEnv });

// The scratch database must be empty: a restore over real data would be a disaster, and a
// leftover schema would hide a broken dump.
const tables = Number(
  psql(
    "select count(*) from pg_tables where schemaname not in ('pg_catalog','information_schema')",
  ),
);
if (tables > 0) fail(`VERIFY_DATABASE_URL already has ${tables} tables; use a new, empty database`);

const dir = mkdtempSync(join(tmpdir(), "traces-verify-"));
try {
  let dumpPath = args.dumpFile;
  if (!dumpPath) {
    const key =
      args.dump ??
      `db/${
        rclone("lsf", "--files-only", `${dest}/db`)
          .split("\n")
          .filter((l) => l.endsWith(".dump"))
          .sort()
          .at(-1) ?? fail("no dumps under db/")
      }`;
    dumpPath = join(dir, "restore.dump");
    console.log(`verify: downloading ${key}`);
    rclone("copyto", `${dest}/${key}`, dumpPath);
  }

  console.log("verify: restoring");
  run(
    "pg_restore",
    ["--no-owner", "--no-privileges", "--exit-on-error", "--dbname", dbUrl, dumpPath],
    {
      stdio: ["ignore", "inherit", "inherit"],
    },
  );

  const applied = () => Number(psql("select count(*) from drizzle.__drizzle_migrations"));
  const before = applied();
  console.log(`verify: ${before} migrations recorded; running the migrator (must be a no-op)`);
  run("node", [join(ROOT, "packages/core-server/scripts/migrate.ts")], {
    env: { ...process.env, DATABASE_URL: dbUrl },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const after = applied();
  if (after !== before)
    fail(`the migrator applied ${after - before} migration(s): the dump is behind the code`);

  const counts = psql(
    "select relname || '=' || n_live_tup from pg_stat_user_tables order by relname",
  );
  // pg_stat estimates can lag right after a restore; count the two that matter exactly.
  const users = Number(psql("select count(*) from users"));
  const traces = Number(psql("select count(*) from traces"));
  console.log(
    `verify: users=${users} traces=${traces}\nverify: estimates: ${counts.split("\n").join(", ")}`,
  );
  if (!args.allowEmpty && (users === 0 || traces === 0)) {
    fail("users or traces is empty (pass --allow-empty for an empty environment)");
  }

  const keys = psql(
    `select blob_key from trace_revisions where blob_deleted_at is null order by random() limit ${SAMPLE_BLOBS}`,
  )
    .split("\n")
    .filter(Boolean);
  const missing = [];
  for (const key of keys) {
    try {
      const listed = JSON.parse(rclone("lsjson", "--files-only", `${dest}/blobs/${key}`));
      if (!Array.isArray(listed) || listed.length === 0) missing.push(key);
    } catch {
      missing.push(key);
    }
  }
  console.log(
    `verify: ${keys.length - missing.length}/${keys.length} sampled blobs present off-site`,
  );
  if (missing.length > 0) fail(`missing off-site blobs:\n  ${missing.join("\n  ")}`);

  console.log("verify: OK");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
