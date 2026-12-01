/** Formatting helpers shared by server and client components (pure, locale-stable). */

const compact = (n: number, div: number, suffix: string) => {
  const v = n / div;
  const s = Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2);
  return `${s.includes(".") ? s.replace(/\.?0+$/, "") : s}${suffix}`;
};

/** 0 → "0", 950 → "950", 1_234 → "1.23k", 182_344 → "182k", 1_503_221 → "1.5M". null → "—". */
export function formatTokens(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const a = Math.abs(n);
  if (a < 1_000) return String(Math.round(n));
  if (a < 999_500) return compact(n, 1_000, "k");
  if (a < 999_500_000) return compact(n, 1_000_000, "M");
  return compact(n, 1_000_000_000, "B");
}

/** Full number with grouping: 1503221 → "1,503,221". */
export function formatInt(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const r = Math.round(n);
  const sign = r < 0 ? "-" : "";
  return (
    sign +
    Math.abs(r)
      .toString()
      .replace(/\B(?=(\d{3})+(?!\d))/g, ",")
  );
}

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

/** 61_000 → "1m 1s", 1_830_000 → "30m 30s", 7_200_000 → "2h 0m". */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function formatCost(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return "—";
  if (usd === 0) return "$0";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(usd < 10 ? 2 : 0)}`;
}

/**
 * USD for budgets and spend: 0 → "$0.00", 0.004 → "<$0.01", 1234.5 → "$1,234.50".
 * `precise` keeps 4 decimals under $1 (admin usage tables).
 */
export function formatUsd(
  usd: number | null | undefined,
  opts: { precise?: boolean } = {},
): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return "—";
  const sign = usd < 0 ? "-" : "";
  const a = Math.abs(usd);
  if (a > 0 && a < 0.01 && !opts.precise) return `${sign}<$0.01`;
  const [int, frac] = a.toFixed(opts.precise && a < 1 ? 4 : 2).split(".");
  return `${sign}$${formatInt(Number(int))}.${frac}`;
}

/** Micro-USD (integer millionths, as stored for inference) → formatUsd. */
export function formatMicros(
  micros: number | null | undefined,
  opts: { precise?: boolean } = {},
): string {
  return formatUsd(micros === null || micros === undefined ? micros : micros / 1_000_000, opts);
}

/**
 * An exact micro-USD amount (rates per 1M tokens, configured caps), never rounded: at least 2
 * decimals, up to 6.
 * 3_000_000 → "$3.00", 75_000 → "$0.075", 1_234_567 → "$1.234567", 1_500_000_000 → "$1,500.00".
 */
export function formatExactMicros(micros: number | null | undefined): string {
  if (micros === null || micros === undefined || !Number.isFinite(micros)) return "—";
  const m = Math.round(Math.abs(micros));
  const frac = String(m % 1_000_000)
    .padStart(6, "0")
    .replace(/0{1,4}$/, "");
  return `${micros < 0 ? "-" : ""}$${formatInt(Math.floor(m / 1_000_000))}.${frac}`;
}

/** An estimate: "≈ $1.23"; "≈ <$0.01"; "$0" stays exact. */
export function formatEstimatedCost(usd: number | null | undefined): string {
  const s = formatCost(usd);
  return s === "—" || s === "$0" ? s : `≈ ${s}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const toDate = (v: string | Date) => (typeof v === "string" ? new Date(v) : v);

/** ISO string → "Nov 20, 2026" (UTC, so server and client render identical text). */
export function formatDate(iso: string | Date | null | undefined): string {
  if (!iso) return "—";
  const d = toDate(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** Relative time against `now` ("3h ago", "in 5m"); falls back to a date after 30 days. */
export function formatRelative(
  iso: string | Date | null | undefined,
  now: Date = new Date(),
): string {
  if (!iso) return "—";
  const d = toDate(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const diff = now.getTime() - d.getTime();
  const abs = Math.abs(diff);
  const fmt = (v: number, u: string) => (diff >= 0 ? `${v}${u} ago` : `in ${v}${u}`);
  if (abs < 60_000) return diff >= 0 ? "just now" : "in <1m";
  if (abs < 3_600_000) return fmt(Math.floor(abs / 60_000), "m");
  if (abs < 86_400_000) return fmt(Math.floor(abs / 3_600_000), "h");
  if (abs < 30 * 86_400_000) return fmt(Math.floor(abs / 86_400_000), "d");
  return formatDate(d);
}

/** Quality in [0, 1] → "72%". */
export function formatQuality(q: number | null | undefined): string {
  if (q === null || q === undefined || !Number.isFinite(q)) return "—";
  return `${Math.round(q * 100)}%`;
}

export function pluralize(n: number, one: string, many = `${one}s`): string {
  return `${formatInt(n)} ${n === 1 ? one : many}`;
}

/** Reputation badge tier. */
export function repTier(rep: number): "new" | "member" | "trusted" | "veteran" {
  if (rep >= 500) return "veteran";
  if (rep >= 50) return "trusted";
  if (rep >= 1) return "member";
  return "new";
}
