import { entropy, tokenRatio } from "../util/entropy.js";
import { type Detection, isPlaceholderValue, PRIORITY } from "./common.js";

/**
 * High-entropy token detector: catches credentials no rule knows about. Tokens of
 * base64/hex/alphanumeric characters (>= 20 chars, >= 16 near a secret-ish keyword) are
 * scored by Shannon entropy against a length-aware threshold, with an allowlist for the
 * random-looking strings that fill codebases (UUIDs, lockfile integrity hashes, asset
 * hashes, data URIs, source maps).
 */

const TOKEN_RE = /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{16,}={0,3}(?![A-Za-z0-9+/_=-])/g;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_ANY_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const HEX_RE = /^[0-9a-fA-F]+$/;
const KEYWORD_RE =
  /(?:key|secret|token|passw(?:or)?d|passwd|pwd|pass|auth|credential|cred|bearer|private|signature|sig|salt|cookie|session|apikey|access|otp|seed|mnemonic)[\w.-]*["'`]?\s*(?:[:=]|=>|->|\s)\s*["'`]?$/i;
const ALLOW_PREFIX_RE =
  /(?:base64,|h1:|sha1[:-]|sha256[:-]|sha384[:-]|sha512[:-]|md5[:-]|blake2b[:-]|blake3[:-]|integrity["']?\s*[:=]\s*["']?|checksum["']?\s*[:=]\s*["']?|digest["']?\s*[:=]\s*["']?|@sha256:|sourceMappingURL=data:[^,]*,)$/i;
const ASSET_SUFFIX_RE =
  /^\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|wasm|json|html?|txt|mp4|webm|mp3|pdf|zip|gz|tgz)\b/i;

/**
 * Bare hex keys (docs/plans/BETA_READINESS_PLAN.md R9): 32 or 48+ hex characters (40 is a git
 * SHA) right after `=`, `:`, `Bearer` or an opening quote, unless the same line just before
 * names a hash or an id.
 */
const HEX_VALUE_POSITION_RE = /(?:[=:]\s*["'`]?|\bBearer\s+|["'`])$/i;
const HEX_NOT_KEY_RE =
  /sha|md5|hash|digest|checksum|commit|etag|integrity|object|uuid|guid|(?<![A-Za-z])id(?![A-Za-z])/i;
/** `requestId`, `traceID` (case-sensitive, so `valid` and `paid` don't count). */
const HEX_CAMEL_ID_RE = /[a-z](?:Id|ID)(?![a-z])/;

function bareHexKey(token: string, lineBefore: string): boolean {
  const len = token.length;
  if (len !== 32 && len < 48) return false;
  if (!/[0-9]/.test(token) || !/[a-fA-F]/.test(token)) return false;
  if (!HEX_VALUE_POSITION_RE.test(lineBefore)) return false;
  return !HEX_NOT_KEY_RE.test(lineBefore) && !HEX_CAMEL_ID_RE.test(lineBefore);
}

/** Length-aware entropy threshold for tokens without a nearby keyword. */
function threshold(len: number): number {
  return Math.min(4.5, Math.log2(len) * 0.92);
}

function charClasses(s: string): number {
  let n = 0;
  if (/[a-z]/.test(s)) n++;
  if (/[A-Z]/.test(s)) n++;
  if (/[0-9]/.test(s)) n++;
  return n;
}

/** Path-ish or identifier-ish tokens made of word-like segments (snake/kebab/paths). */
function segmentsLookLikeWords(token: string): boolean {
  const segs = token.split(/[/_\-.+]+/).filter(Boolean);
  if (segs.length <= 1) return false;
  return segs.every((s) =>
    /\d/.test(s) ? tokenRatio(s) >= 2.5 : s.length < 10 || tokenRatio(s) >= 2.5,
  );
}

/** The entropy rule a token trips on its own (with or without a nearby keyword), or null. */
function scoredRule(token: string, near: boolean, hex: boolean): string | null {
  const len = token.length;
  const h = entropy(token);
  if (!/[0-9]/.test(token) || !/[A-Za-z]/.test(token)) {
    if (!near || hex) return null;
  }
  if (near) {
    if (h < 3.0 || tokenRatio(token) >= 2.5 || segmentsLookLikeWords(token)) return null;
    return "entropy-keyword";
  }
  if (len < 20 || hex) return null;
  if (charClasses(token) < 3 && !/[+/]/.test(token)) return null;
  if (h < threshold(len)) return null;
  if (tokenRatio(token) >= 2.2 || segmentsLookLikeWords(token)) return null;
  // Many slashes: a path, not a key.
  if ((token.match(/\//g)?.length ?? 0) >= 3 && !/=$/.test(token)) return null;
  return "entropy";
}

export function detectEntropy(text: string, out: Detection[]): void {
  if (text.length < 16) return;
  TOKEN_RE.lastIndex = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    let token = m[0];
    let start = m.index;
    if (/^(?:sha(?:1|224|256|384|512)|md5|blake2b|blake3)-/i.test(token)) continue;
    if (ALLOW_PREFIX_RE.test(text.slice(Math.max(0, start - 48), start))) continue;
    // Trim leading/trailing separators that are not part of a credential.
    const lead = /^[-_/+]+/.exec(token)?.[0].length ?? 0;
    if (lead) {
      token = token.slice(lead);
      start += lead;
    }
    token = token.replace(/[-_/+]+$/, "");
    const len = token.length;
    if (len < 16) continue;
    if (UUID_RE.test(token)) continue;
    if (token.replace(UUID_ANY_RE, "").replace(/[-_]/g, "").length < 8) continue;
    const before = text.slice(Math.max(0, start - 48), start);
    if (ALLOW_PREFIX_RE.test(before)) continue;
    if (ASSET_SUFFIX_RE.test(text.slice(start + len, start + len + 8))) continue;
    if (isPlaceholderValue(token)) continue;
    const lineStart = before.lastIndexOf("\n");
    const lineBefore = lineStart >= 0 ? before.slice(lineStart + 1) : before;
    const near = KEYWORD_RE.test(lineBefore);
    const hex = HEX_RE.test(token);
    const rule = scoredRule(token, near, hex);
    if (!rule) continue;
    out.push({
      category: "high_entropy",
      rule,
      label: "HIGH_ENTROPY",
      start,
      end: start + len,
      confidence: "medium",
      priority: PRIORITY.entropy,
      key: token,
    });
  }
  detectBareHex(text, out);
}

const HEX_TOKEN_RE = /(?<![0-9A-Za-z_+/-])[0-9a-fA-F]{32,}(?![0-9A-Za-z_+/-])/g;

/**
 * `entropy-hex`, as its own pass: the token scan above never starts a token right after `=`
 * (it reads `=` as base64 padding), so `?key=<hex>` would never reach it.
 */
function detectBareHex(text: string, out: Detection[]): void {
  if (!/[0-9a-fA-F]{32}/.test(text)) return;
  for (const m of text.matchAll(HEX_TOKEN_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    if (out.some((d) => d.start < end && d.end > start)) continue;
    const before = text.slice(Math.max(0, start - 48), start);
    if (ALLOW_PREFIX_RE.test(before)) continue;
    if (ASSET_SUFFIX_RE.test(text.slice(end, end + 8))) continue;
    const lineStart = before.lastIndexOf("\n");
    if (!bareHexKey(m[0], lineStart >= 0 ? before.slice(lineStart + 1) : before)) continue;
    out.push({
      category: "high_entropy",
      rule: "entropy-hex",
      label: "HIGH_ENTROPY",
      start,
      end,
      confidence: "medium",
      priority: PRIORITY.entropy,
      key: m[0],
    });
  }
}
