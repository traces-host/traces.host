import { cp, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Message, parseTrace, type Trace } from "@traces-host/format";
import { expect } from "vitest";
import type { DiscoverOptions, SessionRef } from "../src/index.js";
import { discoverSessions } from "../src/index.js";

export const FIXTURES = fileURLToPath(new URL("../../../fixtures/", import.meta.url));

export async function tempDir(prefix = "parsers-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function substitute(dir: string, vars: Record<string, string>): Promise<void> {
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) await substitute(p, vars);
    else if (/\.(jsonl|json)$/.test(ent.name)) {
      let txt = await readFile(p, "utf8");
      let changed = false;
      for (const [k, v] of Object.entries(vars)) {
        if (txt.includes(`{{${k}}}`)) {
          txt = txt.replaceAll(`{{${k}}}`, v);
          changed = true;
        }
      }
      if (changed) await writeFile(p, txt);
    }
  }
}

/** Copies `fixtures/<sub>` into a fresh temp dir (`<tmp>/<dest>`), replacing `{{ROOT}}`. */
export async function stageFixture(sub: string, dest = ""): Promise<{ tmp: string; root: string }> {
  const tmp = await tempDir();
  const root = join(tmp, dest);
  await cp(join(FIXTURES, sub), root, { recursive: true });
  await substitute(root, { ROOT: root });
  return { tmp, root };
}

export function expectValid(trace: Trace): void {
  const r = parseTrace(trace);
  if (!r.ok) throw new Error(`invalid trace:\n${r.issues.join("\n")}`);
  expect(r.ok).toBe(true);
}

export async function discover(opts: DiscoverOptions): Promise<SessionRef[]> {
  return discoverSessions(opts);
}

/** All free text in a list of messages (for "must not contain" assertions). */
export function allText(messages: Message[]): string {
  return JSON.stringify(messages);
}

export function texts(m: Message | undefined): string[] {
  if (!m) return [];
  return m.content.flatMap((p) =>
    p.type === "text" || p.type === "reasoning" || p.type === "compaction" ? [p.text] : [],
  );
}

export const goldenPath = (agent: string, name = "expected.trace.json") =>
  join(FIXTURES, agent, name);

/**
 * Compares a trace with `fixtures/<agent>/expected.trace.json` structurally (so the repo's
 * formatter may reflow the file). Writes the file when missing or when UPDATE_GOLDEN=1.
 */
export async function expectGolden(trace: Trace, agent: string): Promise<void> {
  const path = goldenPath(agent);
  const actual = JSON.parse(JSON.stringify(trace)) as unknown;
  let existing: string | null = null;
  try {
    existing = await readFile(path, "utf8");
  } catch {
    existing = null;
  }
  if (existing === null || process.env.UPDATE_GOLDEN === "1") {
    await writeFile(path, `${JSON.stringify(actual, null, 2)}\n`);
    return;
  }
  expect(actual).toEqual(JSON.parse(existing));
}
