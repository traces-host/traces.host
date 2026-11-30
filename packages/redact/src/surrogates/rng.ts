import { hmacSha256, sha256 } from "../util/sha256.js";

const enc = new TextEncoder();

/** Derives the per-trace key all surrogate randomness comes from. */
export function surrogateKey(seed: string): Uint8Array {
  return sha256(enc.encode(`traces.host/surrogates/v1\u0000${seed}`));
}

/**
 * Deterministic random stream: HMAC-SHA256(key, `${label}:${block}`) blocks, consumed four
 * bytes at a time. The same (key, label) always yields the same sequence.
 */
export class Rng {
  private buf: Uint8Array = new Uint8Array(0);
  private pos = 0;
  private block = 0;

  constructor(
    private readonly key: Uint8Array,
    private readonly label: string,
  ) {}

  private u32(): number {
    if (this.pos + 4 > this.buf.length) {
      this.buf = hmacSha256(this.key, `${this.label}:${this.block++}`);
      this.pos = 0;
    }
    const b = this.buf;
    const p = this.pos;
    this.pos += 4;
    return ((b[p]! << 24) | (b[p + 1]! << 16) | (b[p + 2]! << 8) | b[p + 3]!) >>> 0;
  }

  /** Uniform integer in [0, n). */
  int(n: number): number {
    if (n <= 1) return 0;
    // Rejection sampling avoids modulo bias.
    const limit = Math.floor(0x100000000 / n) * n;
    let x = this.u32();
    while (x >= limit) x = this.u32();
    return x % n;
  }

  range(lo: number, hi: number): number {
    return lo + this.int(hi - lo + 1);
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)]!;
  }

  chars(alphabet: string, n: number): string {
    let s = "";
    for (let i = 0; i < n; i++) s += alphabet[this.int(alphabet.length)];
    return s;
  }

  digits(n: number): string {
    return this.chars("0123456789", n);
  }
}
