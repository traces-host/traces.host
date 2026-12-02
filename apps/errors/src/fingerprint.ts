/**
 * Grouping (docs/plans/BETA_READINESS_PLAN.md I3): fingerprint = sha256 of the service, the
 * exception type and the top in-app frames (function and file, no line numbers), falling back
 * to the message with numbers, hex and ids replaced.
 */
import { createHash } from "node:crypto";
import {
  type IngestEvent,
  type IngestStackFrame,
  isInAppFile,
} from "@traces-host/core-server/errors";

/** In-app frames that decide the group. Deeper ones vary with the caller, not the bug. */
export const FINGERPRINT_FRAMES = 5;

/**
 * A stable file name: no scheme or host, the repo-relative part when there is one, and no
 * build hashes (Next.js chunk names change every build).
 */
export function normalizeFile(file: string): string {
  let f = file.replace(/^[a-z]+:\/\/[^/]+/i, "").replace(/\\/g, "/");
  const anchor = f.search(/\/(?:apps|packages|src|\.next|_next)\//);
  if (anchor !== -1) f = f.slice(anchor + 1);
  return f
    .replace(/[.-][0-9a-f]{8,}(?=[./])/gi, "")
    .replace(/\/[0-9]{3,}(?=\.js$)/, "/<chunk>")
    .slice(0, 300);
}

/** Message with run-specific parts replaced, so `id tr_abc123 not found` groups as one. */
export function normalizeMessage(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\b[a-z]{1,8}_[A-Za-z0-9_-]{6,}\b/g, "<id>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

export function inAppFrames(frames: IngestStackFrame[]): IngestStackFrame[] {
  return frames.filter((f) => f.inApp && f.line !== undefined && isInAppFile(f.file));
}

function frameKey(f: IngestStackFrame): string {
  return `${f.function ?? "?"}@${f.file ? normalizeFile(f.file) : "?"}`;
}

export function fingerprint(service: string, event: IngestEvent): string {
  const ex = event.exception;
  const parts = [service];
  const top = ex ? inAppFrames(ex.frames).slice(0, FINGERPRINT_FRAMES) : [];
  if (ex && top.length > 0) {
    parts.push(ex.type, ...top.map(frameKey));
  } else {
    parts.push(ex?.type ?? "message", normalizeMessage(ex?.message || event.message));
  }
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

/** `type: message`, one line. */
export function issueTitle(event: IngestEvent): string {
  const ex = event.exception;
  const message = (ex?.message || event.message).split("\n")[0] ?? "";
  const title = ex && ex.type !== "NonError" ? `${ex.type}: ${message}` : message;
  return title.slice(0, 200) || "(no message)";
}

/** Top in-app frame as `function (file)`. */
export function culprit(event: IngestEvent): string | null {
  const f = event.exception ? inAppFrames(event.exception.frames)[0] : undefined;
  if (!f) return event.context?.job ?? event.context?.path ?? null;
  const file = f.file ? normalizeFile(f.file) : "?";
  return (f.function ? `${f.function} (${file})` : file).slice(0, 300);
}
