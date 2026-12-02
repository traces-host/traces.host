import type { ReplacementShape } from "@traces-host/format";
import type { Detection } from "./detect/common.js";
import { shapeFor } from "./shape.js";
import { hmacSha256, randomBytes, toHex } from "./util/sha256.js";

const EXISTING_RE = /\[REDACTED_([A-Z0-9_]+?)_(\d+)\]/g;

/**
 * Allocates typed placeholders consistently within one trace: the same (label, value)
 * always maps to the same `[REDACTED_<LABEL>_<n>]`. Fake commit SHAs are an HMAC of the
 * real SHA under a per-trace random salt that is never stored or returned.
 */
export class PlaceholderAllocator {
  private readonly counters = new Map<string, number>();
  private readonly ids = new Map<string, number>();
  private readonly salt: Uint8Array;
  private readonly fakeShas = new Map<string, string>();
  /** Full-length SHAs seen in the trace, so short SHAs map to prefixes of their fakes. */
  private readonly longShas: string[] = [];
  /** Format-only shape of the value behind each newly allocated placeholder (first occurrence). */
  readonly shapes = new Map<string, ReplacementShape>();
  /**
   * Every placeholder this allocator has handed out, plus any the owner adds (whole-string
   * replacements, a prior pass's placeholders). Only these are skipped by later scans.
   */
  readonly trusted = new Set<string>();

  constructor(salt: Uint8Array = randomBytes(32)) {
    this.salt = salt;
  }

  /** Continues numbering after placeholders already present (re-redaction never collides). */
  seed(text: string): void {
    if (!text.includes("[REDACTED_")) return;
    for (const m of text.matchAll(EXISTING_RE)) {
      const label = m[1]!;
      const n = Number(m[2]);
      if (n > (this.counters.get(label) ?? 0)) this.counters.set(label, n);
    }
  }

  registerLongSha(sha: string): void {
    this.longShas.push(sha.toLowerCase());
  }

  /**
   * @param shape computes the value's replacement shape; called only when a new placeholder is
   *   allocated (the first occurrence defines the shape).
   */
  placeholder(label: string, key: string, shape?: () => ReplacementShape | null): string {
    const safe = label.replace(/[^A-Z0-9_]/g, "_") || "VALUE";
    const id = `${safe}\u0000${key}`;
    let n = this.ids.get(id);
    let fresh = false;
    if (n === undefined) {
      n = (this.counters.get(safe) ?? 0) + 1;
      this.counters.set(safe, n);
      this.ids.set(id, n);
      fresh = true;
    }
    const ph = `[REDACTED_${safe}_${n}]`;
    this.trusted.add(ph);
    if (fresh && shape) {
      const s = shape();
      if (s) this.shapes.set(ph, s);
    }
    return ph;
  }

  /** Deterministic (per trace) fake hex of the same length and case as `sha`. */
  fakeSha(sha: string): string {
    const lower = sha.toLowerCase();
    let fake = this.fakeShas.get(lower);
    if (fake === undefined) {
      const long = lower.length < 40 ? this.longShas.find((l) => l.startsWith(lower)) : undefined;
      if (long) {
        fake = this.fakeSha(long).toLowerCase().slice(0, lower.length);
      } else {
        let hex = "";
        let counter = 0;
        while (hex.length < lower.length)
          hex += toHex(hmacSha256(this.salt, `${lower}:${counter++}`));
        fake = hex.slice(0, lower.length);
        // Keep the shape of a SHA: at least one digit and one letter.
        if (!/[a-f]/.test(fake)) fake = `a${fake.slice(1)}`;
        if (!/[0-9]/.test(fake)) fake = `1${fake.slice(1)}`;
      }
      this.fakeShas.set(lower, fake);
    }
    return sha === sha.toUpperCase() && /[A-F]/.test(sha) ? fake.toUpperCase() : fake;
  }

  /** Text to substitute for a detection. */
  replacementFor(d: Detection, original: string): string {
    if (d.rewrite !== undefined) return d.rewrite;
    if (d.fakeSha) return this.fakeSha(original);
    return this.placeholder(d.label, d.key ?? original, () => shapeFor(d, original));
  }
}

/** Applies resolved (non-overlapping, sorted) detections to `text`. */
export function applyDetections(
  text: string,
  dets: Detection[],
  alloc: PlaceholderAllocator,
): { text: string; applied: Detection[] } {
  if (dets.length === 0) return { text, applied: [] };
  let out = "";
  let pos = 0;
  const applied: Detection[] = [];
  for (const d of dets) {
    const original = text.slice(d.start, d.end);
    const rep = alloc.replacementFor(d, original);
    out += text.slice(pos, d.start) + rep;
    pos = d.end;
    if (rep !== original) applied.push(d);
  }
  out += text.slice(pos);
  return { text: out, applied };
}
