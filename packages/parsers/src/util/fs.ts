import type { Dirent, Stats } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Warnings } from "./warnings.js";

export async function statSafe(path: string): Promise<Stats | null> {
  try {
    return await stat(path);
  } catch {
    return null;
  }
}

export async function isDir(path: string): Promise<boolean> {
  return (await statSafe(path))?.isDirectory() ?? false;
}

export async function readDirSafe(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

export async function readTextSafe(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/** Reads at most `bytes` from the start of a file (cheap header reads during discovery). */
export async function readHead(path: string, bytes: number): Promise<Buffer> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** Recursively lists files under `root` whose basename matches `accept`. */
export async function walkFiles(
  root: string,
  accept: (name: string) => boolean,
  maxDepth = 6,
): Promise<string[]> {
  const out: string[] = [];
  async function visit(dir: string, depth: number) {
    for (const ent of await readDirSafe(dir)) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < maxDepth) await visit(p, depth + 1);
      } else if (ent.isFile() && accept(ent.name)) {
        out.push(p);
      }
    }
  }
  await visit(root, 0);
  return out;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

export function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Parses JSONL text into records. Malformed lines are skipped with a warning; a malformed
 * final line without a trailing newline is treated as a partially written record.
 */
export function parseJsonl(
  text: string,
  warnings: Warnings,
  label: string,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const lines = text.split("\n");
  const endsWithNewline = text.endsWith("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    try {
      const v: unknown = JSON.parse(line);
      if (isRecord(v)) out.push(v);
      else warnings.add("malformed-line", `${label}: non-object JSON line skipped`);
    } catch {
      if (i === lines.length - 1 && !endsWithNewline)
        warnings.add("partial-line", `${label}: incomplete trailing line skipped`);
      else warnings.add("malformed-line", `${label}: invalid JSON line skipped`);
    }
  }
  return out;
}

/** Returns the first complete line of a buffer, or null when no newline was found. */
export function firstLine(buf: Buffer | Uint8Array, allowUnterminated = false): string | null {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const idx = b.indexOf(10);
  if (idx === -1) return allowUnterminated && b.length > 0 ? b.toString("utf8") : null;
  return b.subarray(0, idx).toString("utf8");
}

export function parseJsonSafe(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Parses an ISO timestamp (or epoch ms number) into epoch ms. */
export function toMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v))
    return v > 1e14 ? Math.round(v / 1000) : v < 1e11 ? v * 1000 : v;
  if (typeof v === "string" && v) {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}
