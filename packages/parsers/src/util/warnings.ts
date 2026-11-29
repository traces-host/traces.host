/**
 * Collects parser warnings, deduplicated by text. Each warning starts with a stable
 * kebab-case code (e.g. `unknown-record: ...`) so callers can aggregate them.
 */
export class Warnings {
  private readonly counts = new Map<string, number>();

  add(code: string, detail?: string): void {
    const key = detail ? `${code}: ${detail}` : code;
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }

  list(): string[] {
    return [...this.counts].map(([k, n]) => (n > 1 ? `${k} (x${n})` : k));
  }
}
