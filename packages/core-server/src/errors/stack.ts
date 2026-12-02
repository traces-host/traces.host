/**
 * Stack trace parsing for error reports (docs/plans/BETA_READINESS_PLAN.md I3). Handles V8
 * (Node, Chrome, Edge) and the `fn@file:line:col` form Firefox and Safari use, so the web
 * app can turn forwarded browser stacks into the same frames as server ones.
 */

export interface StackFrame {
  function?: string;
  file?: string;
  line?: number;
  column?: number;
  /** Our own code, as opposed to `node_modules`, Node internals or the runtime. */
  inApp: boolean;
}

/** Frames kept per exception. The top ones matter; deep stacks are mostly framework. */
export const MAX_FRAMES = 50;

const V8_FRAME = /^\s*at (?:(.+?) \()?(.+?)(?::(\d+))?(?::(\d+))?\)?$/;
const GECKO_FRAME = /^\s*(.*?)@(.+?)(?::(\d+))?(?::(\d+))?$/;

function toInt(s: string | undefined): number | undefined {
  if (s === undefined) return undefined;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : undefined;
}

/** Strips `file://`, query strings and fragments (a browser URL can carry tokens). */
export function cleanFile(file: string): string {
  let f = file.trim();
  if (f.startsWith("file://")) f = f.slice("file://".length);
  const q = f.search(/[?#]/);
  if (q !== -1) f = f.slice(0, q);
  return f.slice(0, 500);
}

/** Whether a frame's file is our code: not a dependency, a Node internal or native code. */
export function isInAppFile(file: string | undefined): boolean {
  if (!file) return false;
  if (file.includes("/node_modules/") || file.includes("\\node_modules\\")) return false;
  if (file.startsWith("node:") || file.startsWith("internal/")) return false;
  if (file === "native" || file === "<anonymous>" || file.startsWith("<")) return false;
  // Browser extensions inject scripts into our pages; their errors aren't ours.
  if (/^(?:chrome|moz|safari(?:-web)?)-extension:|^webkit-masked-url:/.test(file)) return false;
  // Next.js's own runtime chunks.
  if (/\/\.next\/server\/(?:chunks\/)?(?:webpack-runtime|ssr\/\[turbopack\])/.test(file)) {
    return false;
  }
  return true;
}

function frame(fn: string | undefined, file: string, line?: number, column?: number): StackFrame {
  const cleaned = cleanFile(file);
  // A location without a line number ("native", "index 0") is never a source file.
  const out: StackFrame = { inApp: line !== undefined && isInAppFile(cleaned) };
  const name = fn?.trim();
  if (name) out.function = name.slice(0, 200);
  if (cleaned) out.file = cleaned;
  if (line !== undefined) out.line = line;
  if (column !== undefined) out.column = column;
  return out;
}

/** Parses a stack string into frames, innermost first. Lines it doesn't recognise are skipped. */
export function parseStack(stack: string | undefined): StackFrame[] {
  if (!stack) return [];
  const frames: StackFrame[] = [];
  for (const raw of stack.split("\n")) {
    if (frames.length >= MAX_FRAMES) break;
    const line = raw.trimEnd();
    if (/^\s*at /.test(line)) {
      const m = V8_FRAME.exec(line);
      if (!m) continue;
      const [, fn, location = "", ln, col] = m;
      // "at async fn (file)" and "at new Foo (file)" keep their prefix in the name.
      frames.push(frame(fn, location, toInt(ln), toInt(col)));
    } else if (line.includes("@") && /:\d+(?::\d+)?$/.test(line)) {
      const m = GECKO_FRAME.exec(line);
      if (!m) continue;
      const [, fn, location = "", ln, col] = m;
      frames.push(frame(fn, location, toInt(ln), toInt(col)));
    }
  }
  return frames;
}
