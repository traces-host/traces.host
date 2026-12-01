/**
 * Semver ordering for the client-version gate (`MIN_AGENT_VERSION`). Lives here rather than being
 * imported from api-contract so the gateway and the agent need no zod-based package for one
 * comparison.
 */

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

interface Parsed {
  core: [number, number, number];
  pre: string[];
}

function parse(version: string): Parsed | null {
  const m = SEMVER_RE.exec(version.trim());
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split(".") : [],
  };
}

function comparePre(a: string[], b: string[]): number {
  // A release outranks any of its prereleases (1.0.0-beta < 1.0.0).
  if (a.length === 0 || b.length === 0) return a.length === b.length ? 0 : a.length === 0 ? 1 : -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Compares two semver strings with semver precedence (prereleases sort before their release).
 * Returns -1, 0 or 1; throws on input that is not `MAJOR.MINOR.PATCH[-pre][+build]`.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) throw new Error(`not a semver version: ${pa ? b : a}`);
  for (let i = 0; i < 3; i++) {
    const d = pa.core[i]! - pb.core[i]!;
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return comparePre(pa.pre, pb.pre);
}

/** True when `value` is a version `compareSemver` accepts. */
export function isSemver(value: string): boolean {
  return parse(value) !== null;
}

/**
 * The `MIN_AGENT_VERSION` gate, shared by web and the gateway so the two always agree. Only
 * MAJOR.MINOR.PATCH counts: prerelease tags and build metadata are ignored, so `1.2.0-beta.1`,
 * `1.2.0-local` and `1.2.0+abc` all meet a minimum of `1.2.0`. Development and prerelease builds of
 * a version are treated as that version rather than as older than it. A version that isn't semver
 * never meets the minimum; `minimum` must be semver (both services validate it at startup).
 */
export function meetsMinimumVersion(version: string, minimum: string): boolean {
  const v = parse(version);
  const min = parse(minimum);
  if (!min) throw new Error(`not a semver version: ${minimum}`);
  if (!v) return false;
  for (let i = 0; i < 3; i++) {
    const d = v.core[i]! - min.core[i]!;
    if (d !== 0) return d > 0;
  }
  return true;
}
