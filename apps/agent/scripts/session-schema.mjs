#!/usr/bin/env node
// The traces CLI reads Traces Code sessions straight from the agent's SQLite database (the traces-code adapter in
// packages/parsers), so it depends on upstream's session tables and on the message shapes stored in them. This pins
// both in fixtures/traces-code/schema.sql: the tables' CREATE statements as upstream makes them on a fresh database,
// and a hash of the message schema. The adapter's tests build their database from that file; check.mjs fails when the
// prepared tree no longer matches it.
//
//   node scripts/session-schema.mjs           compare the prepared tree with the pinned schema
//   node scripts/session-schema.mjs --write   pin the prepared tree's schema (after reviewing the adapter)
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fail, parseArgs, repoRoot, upstreamDir } from "./lib.mjs";

/** Tables the traces-code adapter reads (TRACES_CODE_SESSION_TABLES in packages/parsers). */
export const sessionTables = ["session_v2", "session_message", "session_part"];
export const schemaFixture = path.join(repoRoot, "fixtures/traces-code/schema.sql");
const schemaSource = "packages/core/src/database/schema.gen.ts";
const messageSource = "packages/schema/src/session-message.ts";

/** The pinned file's contents for an upstream tree. */
export function sessionSchema(root = upstreamDir) {
  const source = fs.readFileSync(path.join(root, schemaSource), "utf8");
  const statements = [];
  for (const match of source.matchAll(/tx\.run\(\s*`((?:\\`|[^`])*)`/g)) {
    const sql = match[1].replaceAll("\\`", "`").trim();
    const table =
      sql.match(/^CREATE TABLE `([^`]+)`/)?.[1] ??
      sql.match(/^CREATE (?:UNIQUE )?INDEX `[^`]+` ON `([^`]+)`/)?.[1];
    if (table && sessionTables.includes(table)) statements.push({ table, sql: dedent(sql) });
  }
  for (const table of sessionTables)
    if (
      !statements.some(
        (statement) => statement.table === table && statement.sql.startsWith("CREATE TABLE"),
      )
    )
      fail(
        `${schemaSource} upstream no longer creates \`${table}\`; the traces-code adapter can't read sessions`,
      );
  const message = createHash("sha256")
    .update(fs.readFileSync(path.join(root, messageSource)))
    .digest("hex");
  return [
    "-- Traces Code's session tables, as upstream OpenCode V2 creates them on a fresh database",
    `-- (${schemaSource}), and a hash of the message shapes stored in them. Pinned by`,
    "-- apps/agent/scripts/session-schema.mjs; the traces-code adapter's tests build their database from it.",
    `-- ${messageSource} sha256: ${message}`,
    "",
    ...statements.map((statement) =>
      statement.sql.endsWith(";") ? statement.sql : `${statement.sql};`,
    ),
    "",
  ].join("\n");
}

function dedent(sql) {
  const lines = sql.split("\n");
  const indent = Math.min(
    ...lines
      .slice(1)
      .filter((line) => line.trim())
      .map((line) => line.match(/^ */)[0].length),
  );
  return lines.map((line, index) => (index === 0 ? line : line.slice(indent)).trimEnd()).join("\n");
}

/** Null when the prepared tree matches the pinned schema, otherwise what to do about it. */
export function sessionSchemaProblem(root = upstreamDir) {
  const actual = sessionSchema(root);
  const pinned = fs.existsSync(schemaFixture) ? fs.readFileSync(schemaFixture, "utf8") : null;
  if (pinned === actual) return null;
  return (
    `upstream's session tables or message shapes changed (${path.relative(repoRoot, schemaFixture)} is out of date).\n` +
    "The traces CLI reads Traces Code sessions from these tables (packages/parsers/src/adapters/traces-code.ts and\n" +
    "traces-code-convert.ts). Review what changed with `node apps/agent/scripts/session-schema.mjs --write` and\n" +
    "`git diff fixtures/traces-code/schema.sql` plus upstream's history of the two files it names, update the adapter\n" +
    "and its tests, and run `pnpm --filter @traces-host/parsers test`."
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = parseArgs(process.argv.slice(2), { write: "boolean" });
  if (!fs.existsSync(path.join(upstreamDir, schemaSource)))
    fail("no prepared tree; run `node scripts/prepare.mjs` first");
  if (args.write) {
    fs.writeFileSync(schemaFixture, sessionSchema());
    console.log(`wrote ${path.relative(repoRoot, schemaFixture)}`);
  } else {
    const problem = sessionSchemaProblem();
    if (problem) fail(problem);
    console.log("session schema matches the pinned one");
  }
}
