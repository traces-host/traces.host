import { constants as bufferConstants } from "node:buffer";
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

const MIB = 1024 * 1024;

/**
 * The largest session the parsers will read, in bytes: Node's maximum string length. A file this
 * size always decodes to a string that fits (UTF-8 never takes fewer bytes than UTF-16 code units),
 * so every session that could be read before still can; larger ones used to crash the process.
 */
export const SESSION_BYTES_CEILING: number = bufferConstants.MAX_STRING_LENGTH;

/**
 * The session size limit: `TRACES_MAX_SESSION_MB` (a positive number of MiB), capped at
 * {@link SESSION_BYTES_CEILING}, which is also the default. Invalid values fall back to the default.
 */
export function maxSessionBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = env.TRACES_MAX_SESSION_MB?.trim();
  const mb = raw ? Number(raw) : Number.NaN;
  if (!Number.isFinite(mb) || mb <= 0) return SESSION_BYTES_CEILING;
  return Math.min(Math.floor(mb * MIB), SESSION_BYTES_CEILING);
}

function formatMb(bytes: number): string {
  return `${(bytes / MIB).toFixed(bytes < 10 * MIB ? 1 : 0)} MB`;
}

/** A session file is larger than {@link maxSessionBytes}. */
export class SessionTooLargeError extends Error {
  override name = "SessionTooLargeError";
  constructor(
    readonly path: string,
    readonly sizeBytes: number,
    readonly limitBytes: number,
  ) {
    super(
      `Session file ${path} is ${formatMb(sizeBytes)}, above the ${formatMb(limitBytes)} limit. ` +
        (limitBytes < SESSION_BYTES_CEILING
          ? `Raise TRACES_MAX_SESSION_MB (at most ${Math.floor(SESSION_BYTES_CEILING / MIB)}) to read it.`
          : "That is the most Node.js can hold in memory as one string, so it can't be read."),
    );
  }
}

/**
 * Reads a whole session file as UTF-8, refusing files above `max` bytes with
 * {@link SessionTooLargeError} instead of exhausting memory or Node's string limit.
 */
export async function readSessionText(path: string, max = maxSessionBytes()): Promise<string> {
  const st = await stat(path);
  if (st.size > max) throw new SessionTooLargeError(path, st.size, max);
  const buf = await readFile(path);
  // The file may have grown since stat (a session still being written).
  if (buf.length > max) throw new SessionTooLargeError(path, buf.length, max);
  return buf.toString("utf8");
}

/**
 * {@link readSessionText} for a file that belongs to a session (a subagent transcript, a persisted
 * tool output): `null` when it can't be read, {@link SessionTooLargeError} above `max` bytes.
 */
export async function readSessionTextSafe(
  path: string,
  max = maxSessionBytes(),
): Promise<string | null> {
  try {
    return await readSessionText(path, max);
  } catch (err) {
    if (err instanceof SessionTooLargeError) throw err;
    return null;
  }
}

/**
 * {@link readSessionText} for a small side file read while listing sessions (a project root, a
 * session's metadata): `null` when it can't be read or is above `max` bytes, so one oversized
 * file is skipped instead of failing the whole listing or exhausting memory.
 */
export async function readCappedTextOrNull(
  path: string,
  max = maxSessionBytes(),
): Promise<string | null> {
  try {
    return await readSessionText(path, max);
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
