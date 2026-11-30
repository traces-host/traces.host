import { z } from "zod";

/**
 * Replacement shapes: non-identifying descriptions of the *format* of a redacted value,
 * recorded by the redactor (which sees the original) so that synthetic replacements can be
 * generated later without ever seeing the original. A shape must never carry characters of
 * the original value: every field is an enum, a bounded number, a structural mask made only
 * of mask characters, or a prefix from the public allowlist below.
 */

/**
 * Public, rule-defined secret prefixes that may be recorded in a token shape (they identify
 * the provider, never the credential). Matching picks the longest prefix the value starts with.
 */
export const KNOWN_SECRET_PREFIXES = [
  "github_pat_",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "glpat-",
  "gldt-",
  "glptt-",
  "glrt-",
  "sk-ant-api03-",
  "sk-ant-admin01-",
  "sk-ant-",
  "sk-proj-",
  "sk-svcacct-",
  "sk-admin-",
  "sk-or-v1-",
  "sk-",
  "sk_live_",
  "sk_test_",
  "rk_live_",
  "rk_test_",
  "pk_live_",
  "pk_test_",
  "whsec_",
  "xoxb-",
  "xoxp-",
  "xoxa-",
  "xoxr-",
  "xoxe-",
  "xapp-",
  "AKIA",
  "ASIA",
  "AGPA",
  "AIDA",
  "AROA",
  "AIza",
  "ya29.",
  "npm_",
  "pypi-",
  "hf_",
  "SG.",
  "gsk_",
  "xai-",
  "r8_",
  "dop_v1_",
  "doo_v1_",
  "dckr_pat_",
  "glc_",
  "sntrys_",
  "sbp_",
  "sb_secret_",
  "sb_publishable_",
  "lin_api_",
  "ntn_",
  "shpat_",
  "shpss_",
  "tskey-",
  "pscale_tkn_",
  "pscale_pw_",
  "nfp_",
  "phc_",
  "phx_",
  "PMAK-",
  "figd_",
  "rnd_",
  "AGE-SECRET-KEY-1",
  // HTTP authorization schemes (the credential follows).
  "Bearer ",
  "Basic ",
  "Token ",
  "Bot ",
] as const;
export type KnownSecretPrefix = (typeof KNOWN_SECRET_PREFIXES)[number];

/** Internal DNS suffixes kept in synthetic hostnames (they never resolve publicly). */
export const INTERNAL_HOST_SUFFIXES = [
  "local",
  "internal",
  "corp",
  "lan",
  "intranet",
  "localdomain",
  "home.arpa",
  "private",
] as const;

export const TOKEN_CHARSETS = [
  "digits",
  "hex",
  "hexupper",
  "lower",
  "upper",
  "alnumlower",
  "alnumupper",
  "b62",
  "b32",
  "b64url",
  "b64",
  "ascii",
] as const;
export type TokenCharset = (typeof TOKEN_CHARSETS)[number];

export const PEM_TYPES = [
  "RSA PRIVATE KEY",
  "EC PRIVATE KEY",
  "DSA PRIVATE KEY",
  "OPENSSH PRIVATE KEY",
  "PRIVATE KEY",
  "ENCRYPTED PRIVATE KEY",
  "PGP PRIVATE KEY BLOCK",
] as const;

export const SSH_KEY_ALGOS = [
  "ssh-rsa",
  "ssh-ed25519",
  "ssh-dss",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
] as const;

const TextCase = z.enum(["title", "lower", "upper", "mixed"]);
/** Set on values that belong to the uploader's own identity (one coherent synthetic persona). */
const Persona = z.literal(1).optional();
const Sep = z.enum([" ", "-", "_", ".", "/", ""]);

export const ReplacementShape = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("email"),
    local: z.enum([
      "first.last",
      "first_last",
      "firstlast",
      "flast",
      "first",
      "handle",
      "handle_digits",
    ]),
    domain: z.enum(["public", "org", "edu", "gov"]),
    persona: Persona,
  }),
  z.object({
    kind: z.literal("phone"),
    /** Country calling code (digits only), e.g. "1", "44". */
    cc: z.string().regex(/^\d{1,3}$/),
    /** The original's layout with every digit replaced by `d`. */
    mask: z.string().regex(/^[d+()\-. ]{7,24}$/),
  }),
  z.object({ kind: z.literal("ip"), version: z.union([z.literal(4), z.literal(6)]) }),
  z.object({ kind: z.literal("mac"), sep: z.enum([":", "-", "."]), upper: z.boolean() }),
  z.object({
    kind: z.literal("card"),
    brand: z.enum(["visa", "mastercard", "amex", "discover", "jcb", "diners", "unionpay", "other"]),
    /** Digits per group, e.g. [4,4,4,4]; a single group means no separators. */
    groups: z.array(z.number().int().min(1).max(19)).min(1).max(6),
    sep: z.enum([" ", "-", ""]),
  }),
  z.object({ kind: z.literal("ssn"), sep: z.enum(["-", " ", ""]) }),
  z.object({
    kind: z.literal("iban"),
    country: z.string().regex(/^[A-Z]{2}$/),
    grouped: z.boolean(),
  }),
  z.object({
    kind: z.literal("geo"),
    form: z.enum(["pair", "dms", "field"]),
    decimals: z.number().int().min(0).max(10),
  }),
  z.object({
    kind: z.literal("address"),
    style: z.enum(["street", "city_state_zip", "po_box", "eu_street_de", "eu_street_fr"]),
    unit: z.boolean(),
    city: z.boolean(),
    state: z.boolean(),
    zip: z.boolean(),
  }),
  z.object({
    kind: z.literal("name"),
    entity: z.enum(["person", "org", "location"]),
    tokens: z.number().int().min(1).max(6),
    case: TextCase,
    persona: Persona,
  }),
  z.object({
    kind: z.literal("username"),
    style: z.enum(["word", "first.last", "first_last", "flast", "firstlast", "word_digits"]),
    case: TextCase,
    persona: Persona,
  }),
  z.object({
    kind: z.literal("slug"),
    role: z.enum(["owner", "repo"]),
    tokens: z.number().int().min(1).max(6),
    sep: Sep,
    case: TextCase,
    persona: Persona,
  }),
  z.object({
    kind: z.literal("host"),
    labels: z.number().int().min(1).max(8),
    suffix: z.enum([...INTERNAL_HOST_SUFFIXES, "public"]),
  }),
  z.object({
    kind: z.literal("token"),
    prefix: z.enum(KNOWN_SECRET_PREFIXES).optional(),
    /** Total length including the prefix. */
    length: z.number().int().min(1).max(1024),
    charset: z.enum(TOKEN_CHARSETS),
  }),
  z.object({ kind: z.literal("jwt") }),
  z.object({
    kind: z.literal("pem"),
    type: z.enum(PEM_TYPES),
    lines: z.number().int().min(1).max(80),
    /** The original joined its lines with a literal `\n` (it sat inside an escaped string). */
    escaped: z.boolean().optional(),
  }),
  z.object({ kind: z.literal("ssh_pub"), algo: z.enum(SSH_KEY_ALGOS), comment: z.boolean() }),
  z.object({
    kind: z.literal("pattern"),
    /** Layout: `d` digit, `A` upper letter, `a` lower letter, plus punctuation. */
    mask: z.string().regex(/^[dAa/.\-:,#()+ ]{1,64}$/),
  }),
  z.object({ kind: z.literal("url"), https: z.boolean() }),
  z.object({
    kind: z.literal("term"),
    tokens: z.number().int().min(1).max(8),
    case: TextCase,
    sep: Sep,
    chars: z.enum(["alpha", "alnum", "digits"]),
    length: z.number().int().min(1).max(128),
  }),
]);
export type ReplacementShape = z.infer<typeof ReplacementShape>;

/** Numbered placeholders that can carry a shape, e.g. `[REDACTED_EMAIL_1]`. */
export const NUMBERED_PLACEHOLDER_RE = /^\[REDACTED_[A-Z0-9_]+_\d+\]$/;
export const MAX_SHAPES = 10_000;

export const ReplacementShapes = z
  .record(z.string().regex(NUMBERED_PLACEHOLDER_RE), ReplacementShape)
  .refine((o) => Object.keys(o).length <= MAX_SHAPES, {
    message: `At most ${MAX_SHAPES} replacement shapes`,
  });
export type ReplacementShapes = z.infer<typeof ReplacementShapes>;

/**
 * Present only on materialized output (downloads/exports with synthetic replacements): maps
 * each placeholder to the synthetic value that replaced it, so consumers can locate (mask,
 * revert) synthetic spans.
 */
export const SurrogateInfo = z.object({
  version: z.string().max(40),
  map: z.record(z.string().max(120), z.string().max(4096)),
});
export type SurrogateInfo = z.infer<typeof SurrogateInfo>;

export const REPLACEMENT_MODES = ["surrogates", "placeholders"] as const;
export type ReplacementMode = (typeof REPLACEMENT_MODES)[number];
