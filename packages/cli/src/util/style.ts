import type { Env } from "@traces-host/sdk";

/** Colors are used only on a TTY and never when NO_COLOR is set (https://no-color.org). */
export function colorEnabled(
  stream: { isTTY?: boolean } = process.stdout,
  env: Env = process.env,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0") return true;
  if (env.TERM === "dumb") return false;
  return Boolean(stream.isTTY);
}

const CODES = {
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  blue: [34, 39],
  magenta: [35, 39],
  cyan: [36, 39],
  gray: [90, 39],
} as const;

export type StyleName = keyof typeof CODES;
export type Styler = Record<StyleName, (s: string) => string>;

export function makeStyler(enabled: boolean): Styler {
  const out = {} as Styler;
  for (const [name, [open, close]] of Object.entries(CODES) as [
    StyleName,
    readonly [number, number],
  ][]) {
    out[name] = enabled ? (s) => `\u001b[${open}m${s}\u001b[${close}m` : (s) => s;
  }
  return out;
}

/** Styler for stderr (status/progress output). */
export const err = makeStyler(colorEnabled(process.stderr));
/** Styler for stdout. */
export const out = makeStyler(colorEnabled(process.stdout));
