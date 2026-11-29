/** Seeded PRNG + helpers for building synthetic (fake) secrets at runtime. */

export const LOWER = "abcdefghijklmnopqrstuvwxyz";
export const UPPER = LOWER.toUpperCase();
export const DIGITS = "0123456789";
export const ALNUM = LOWER + UPPER + DIGITS;
export const HEX = "0123456789abcdef";
export const B64 = `${ALNUM}+/`;
export const B64URL = `${ALNUM}-_`;

export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    // mulberry32
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }
  pick<T>(arr: readonly T[]): T {
    return arr[Math.floor(this.next() * arr.length)]!;
  }
  str(alphabet: string, n: number): string {
    let s = "";
    for (let i = 0; i < n; i++) s += alphabet[Math.floor(this.next() * alphabet.length)];
    return s;
  }
  /** Random string guaranteed to contain upper, lower and digit characters. */
  mixed(n: number, alphabet = ALNUM): string {
    for (;;) {
      const s = this.str(alphabet, n);
      if (/[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s)) return s;
    }
  }
  hex(n: number): string {
    for (;;) {
      const s = this.str(HEX, n);
      if (/\d/.test(s) && /[a-f]/.test(s)) return s;
    }
  }
}

export function luhnComplete(prefix: string, length: number, rng: Rng): string {
  let body = prefix;
  while (body.length < length - 1) body += rng.str(DIGITS, 1);
  for (let d = 0; d <= 9; d++) {
    const cand = body + d;
    let sum = 0;
    let dbl = false;
    for (let i = cand.length - 1; i >= 0; i--) {
      let x = cand.charCodeAt(i) - 48;
      if (dbl) {
        x *= 2;
        if (x > 9) x -= 9;
      }
      sum += x;
      dbl = !dbl;
    }
    if (sum % 10 === 0) return cand;
  }
  throw new Error("unreachable");
}

export function ibanFor(country: string, bban: string): string {
  const rearranged = `${bban}${country}00`;
  let rem = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const v = code >= 65 ? String(code - 55) : ch;
    for (const d of v) rem = (rem * 10 + (d.charCodeAt(0) - 48)) % 97;
  }
  const check = String(98 - rem).padStart(2, "0");
  return `${country}${check}${bban}`;
}

/** Masked preview for test failure output (never the full value). */
export function mask(v: string): string {
  return `${v.slice(0, 4)}…(${v.length})`;
}
