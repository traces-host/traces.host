import { customAlphabet } from "nanoid";

/** URL-safe alphanumeric alphabet (no `-`/`_`, so ids are easy to select and paste). */
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const gen12 = customAlphabet(ALPHABET, 12);
const gen16 = customAlphabet(ALPHABET, 16);

export const ID_PREFIXES = {
  user: "u_",
  trace: "t_",
  collection: "c_",
  export: "x_",
  upload: "up_",
  report: "r_",
  device: "d_",
  inferenceProvider: "ip_",
  inferenceKey: "ik_",
  creditLot: "cl_",
  creditFlag: "cf_",
} as const;
export type IdKind = keyof typeof ID_PREFIXES;

/** Public, prefixed ids: `t_` + 12 chars (62^12 ≈ 3e21). Uploads use 16 chars (they key bucket objects). */
export function newId(kind: IdKind): string {
  return ID_PREFIXES[kind] + (kind === "upload" ? gen16() : gen12());
}

const ID_RE = /^[a-z]{1,2}_[0-9A-Za-z]{12,16}$/;
/** Cheap shape check before hitting the database with user-supplied ids. */
export function looksLikeId(kind: IdKind, value: string): boolean {
  return value.startsWith(ID_PREFIXES[kind]) && ID_RE.test(value);
}
