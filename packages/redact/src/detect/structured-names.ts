import { type Detection, PRIORITY } from "./common.js";
import { CLI_TOOL_NAMES, ENGLISH_WORDS } from "./dictionary.js";
import type { CompiledHints } from "./hints.js";
import { knownNameWord } from "./person-names.js";
import { COMMON_WORDS, TECH_TERMS } from "./words.js";

/**
 * Names of people in structured tool output: JSON (and JSON-like) values under a name-like key,
 * and the name-like columns of `psql`, `mysql`, Markdown, CSV and TSV tables
 * (docs/plans/PRODUCTION_READINESS_PLAN.md §R16). NER only reads prose, so a database row or an
 * API result such as `{"name": "Bartholomew Ferreira"}` would otherwise publish unchanged.
 *
 * The key (or column header) says "this is a name"; the value must still look like one: two to
 * four capitalised words (particles and initials allowed), or one capitalised word under a key
 * that only ever holds part of a person's name (`first_name`, `last_name`, `author`, …). Under
 * a key that only ever holds a person (`full_name`, `cardholder_name`) the words may be in any
 * case (`BARTHOLOMEW FERREIRA`); under other keys an all-caps or lowercase value needs two
 * words that are each a known name or no common word. Job names, enum values, package names
 * and product names fail that test or hit the word lists below. Findings are medium
 * confidence: they are redacted but never block an upload.
 *
 * Keys are read in JSON and JS object literals, YAML (`author: Bartholomew Ferreira`), TOML and
 * `.env`-style lines (`authors = ["…"]`), Python keyword arguments (`name="…"`) and SQL
 * `INSERT … (cols) VALUES (…)` whose column list names a person column (§R16).
 */

/** Keys whose value is a person (or a handle) when it looks like a person's name. */
const PERSON_KEYS = new Set(
  `name full_name first_name last_name display_name author owner assignee reporter customer
   contact committer user username user_name login given_name family_name surname middle_name
   nickname nick_name real_name legal_name preferred_name maiden_name sender recipient requester
   reviewer approver creator manager employee member patient person attendee applicant
   cardholder card_holder account_holder holder signer submitter uploader commenter participant
   contributor maintainer firstname lastname fullname displayname givenname familyname
   middlename forename`
    .split(/\s+/)
    .filter(Boolean),
);

/** Keys (and `<prefix>_name` prefixes) that may hold a single word of a person's name. */
const SINGLE_WORD_KEYS = new Set(
  `first_name last_name given_name family_name surname middle_name maiden_name nickname nick_name
   full_name display_name real_name legal_name preferred_name author author_name customer_name
   contact_name owner_name assignee_name reporter_name committer_name user_name sender_name
   recipient_name requester_name reviewer_name creator_name manager_name employee_name
   member_name patient_name person_name cardholder_name holder_name signer_name firstname
   lastname fullname displayname givenname familyname middlename forename`
    .split(/\s+/)
    .filter(Boolean),
);

/**
 * Keys that only ever hold a person's name (or part of one), never a product, job or label: the
 * value may be in any case, and a multi-word value is redacted everywhere in the trace.
 */
const PERSON_ONLY_KEYS = new Set(
  `first_name last_name full_name given_name family_name surname middle_name maiden_name
   legal_name real_name preferred_name birth_name firstname lastname fullname givenname
   familyname middlename forename cardholder cardholder_name card_holder card_holder_name
   account_holder account_holder_name holder_name patient_name employee_name customer_name
   contact_name person_name author_name signer_name`
    .split(/\s+/)
    .filter(Boolean),
);

const FIRST_NAME_KEYS = new Set("first_name firstname given_name givenname forename".split(" "));
const LAST_NAME_KEYS = new Set("last_name lastname surname family_name familyname".split(" "));

/**
 * `<prefix>_name` keys that name things, not people. Any other `<prefix>_name` key counts as a
 * name-like key for multi-word values (`customer_name`, `billing_name`, `emergency_contact_name`).
 */
const THING_NAME_PREFIXES = new Set(
  `file table column branch repo repository project app application package pkg service host
   bucket key db database schema function func class method field model tool server env
   environment event job step workflow task queue topic index image container cluster region
   zone domain node pod namespace resource stack company org organization organisation team
   group product plan feature flag tag label type kind status state category variable var param
   parameter arg argument property prop attr attribute element component module library lib
   command cmd script test suite spec metric series dataset path dir directory folder device
   network interface volume disk secret token cert certificate role policy permission scope
   channel room space workspace board list sheet tab page section font color colour icon theme
   locale language lang country city street place location venue long short site store brand
   vendor provider bank currency unit layer migration route view template asset bundle build
   release version deployment instance machine vm worker runner pipeline action hook`
    .split(/\s+/)
    .filter(Boolean),
);

/**
 * Words that make a capitalised phrase something other than a person's name: CI job and step
 * names ("Build And Test", "Set Up Node"), roles and placeholders ("Admin User"), UI and
 * product nouns ("Pro Plan"), organisation suffixes ("OpenJS Foundation"). None is a common
 * given name or surname.
 */
const NON_NAME_WORDS = new Set(
  `a an the and or of for to in on at by with from via into onto over per vs not no all any my
   your our their its this that new old full first last name names
   build builds building test tests testing tested lint linting format formatting check checks
   checking typecheck deploy deploys deployment deployments release releases publish publishing
   install installs installation setup set up run runs running runner start stop restart init
   configure config configuration upload uploads download downloads create update delete remove
   add edit fix bump merge rebase sync pull push request requests review reviews job jobs step
   steps workflow workflows pipeline pipelines action actions task tasks stage stages matrix
   cache caches checkout artifact artifacts service services server servers client clients api
   apis app apps application applications project projects repo repository repositories package
   packages library libraries module modules component components plugin plugins extension
   extensions feature features issue issues bug bugs default admin administrator guest user users
   system unknown anonymous bot bots account accounts member members group groups team teams role
   roles owner owners organization organisation main production prod staging development dev
   local preview nightly beta alpha example examples sample samples demo dummy placeholder docs
   doc documentation readme license changelog pages home settings dashboard profile login logout
   signin signup sign error errors warning warnings info debug log logs data database table
   tables file files folder folders directory image images code studio browser mode theme dark
   light button menu form list item items order orders product products invoice invoices payment
   payments report reports event events message messages notification notifications email emails
   support help sales marketing billing security privacy terms daily weekly monthly yearly ci cd
   unit integration smoke tests e2e coverage scan scanning analysis audit dependency dependencies
   label labels stale greetings labeler welcome bump bumps auto automerge merge triage nightly
   router server engine framework toolkit kit sdk cli tool tools utils util helpers helper
   core common shared internal public private global open source plan plans tier tiers pro
   starter basic premium enterprise free trial subscription workspace workspaces untitled
   inc llc ltd corp corporation co company gmbh ag plc foundation association institute
   university labs holdings
   hello world getting started quick quickstart guide guides tutorial overview introduction
   intro reference faq text texts icon icons font fonts mono sans serif roboto material
   regular italic bold semibold medium stack overflow hacker news breaking change changes
   needs repro wontfix duplicate invalid question good first san santa los las city county
   street avenue road lorem ipsum`
    .split(/\s+/)
    .filter(Boolean),
);

/** Standard placeholder names in docs, tests and form defaults. */
const PLACEHOLDER_NAMES = new Set(
  `john_doe jane_doe john_smith jane_smith joe_bloggs max_mustermann erika_mustermann foo_bar
   lorem_ipsum first_last firstname_lastname your_name full_name test_user`
    .split(/\s+/)
    .filter(Boolean)
    .map((s) => s.replace(/_/g, " ")),
);

/** Given names and surnames that are also technology names (`Julia`, `Ruby`, `Swift`). */
const NAME_TECH_TERMS = new Set(["ruby", "julia", "swift", "jordan", "grant", "mason"]);

function isKnownName(lower: string): boolean {
  return knownNameWord(lower) || NAME_TECH_TERMS.has(lower);
}

/** A common English, technical or tool word (or its plural). */
function plainWord(lower: string): boolean {
  const stem = lower.endsWith("s") ? lower.slice(0, -1) : "";
  return (
    ENGLISH_WORDS.has(lower) ||
    COMMON_WORDS.has(lower) ||
    TECH_TERMS.has(lower) ||
    CLI_TOOL_NAMES.has(lower) ||
    (stem !== "" && (ENGLISH_WORDS.has(stem) || TECH_TERMS.has(stem)))
  );
}

const PARTICLES = new Set(
  "van von de der den del della di da du la le bin ibn al el dos das ter ten y st.".split(" "),
);

const NAME_WORD_RE = /^\p{Lu}[\p{L}\p{M}'’-]*$/u;
const INITIAL_RE = /^\p{Lu}\.$/u;

/** `customerName`, `Full Name`, `full-name` → `customer_name`, `full_name`, `full_name`. */
export function normalizeKey(key: string): string {
  return key
    .replace(/([\p{Ll}0-9])(\p{Lu})/gu, "$1_$2")
    .toLowerCase()
    .replace(/[\s.-]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** How a key's value may name a person: any looks-like-a-name value, single words too, or not. */
export function nameKeyKind(rawKey: string): "multi" | "single" | null {
  let key = normalizeKey(rawKey);
  if (!key) return null;
  if (SINGLE_WORD_KEYS.has(key)) return "single";
  if (PERSON_KEYS.has(key)) return "multi";
  // Plural keys holding lists of people: `authors`, `assignees`, `reviewers`.
  if (key.endsWith("s") && PERSON_KEYS.has(key.slice(0, -1))) return "multi";
  if (key.endsWith("_name")) {
    key = key.slice(0, -"_name".length);
    const last = key.split("_").pop() ?? key;
    if (THING_NAME_PREFIXES.has(key) || THING_NAME_PREFIXES.has(last)) return null;
    return "multi";
  }
  return null;
}

/** True when the word is a capitalised name word (not all caps unless it is short and mixed). */
function isNameWord(w: string): boolean {
  if (!NAME_WORD_RE.test(w)) return false;
  const letters = w.replace(/[^\p{L}]/gu, "");
  if (letters.length < 2) return false;
  // All caps ("API", "CI") reads as an acronym, not a name.
  if (!/\p{Ll}/u.test(letters)) return false;
  // GitHub, PayPal: an inner capital is fine (McDonald, DeShawn) but not more than two.
  return (letters.match(/\p{Lu}/gu)?.length ?? 0) <= 3;
}

function excludedWord(lower: string): boolean {
  if (NON_NAME_WORDS.has(lower)) return true;
  return TECH_TERMS.has(lower) && !isKnownName(lower);
}

/** True for a key whose value is only ever a person's name or part of one (`full_name`). */
export function personOnlyKey(rawKey: string): boolean {
  return PERSON_ONLY_KEYS.has(normalizeKey(rawKey));
}

/** `first` for a given-name key, `last` for a surname key, else null. */
export function nameRole(rawKey: string): "first" | "last" | null {
  const k = normalizeKey(rawKey);
  return FIRST_NAME_KEYS.has(k) ? "first" : LAST_NAME_KEYS.has(k) ? "last" : null;
}

/** A word in all caps or all lowercase (`FERREIRA`, `o'brien`). */
const CASED_WORD_RE = /^(?:\p{Ll}[\p{Ll}\p{M}'’-]*|\p{Lu}[\p{Lu}\p{M}'’-]*)$/u;

function titleCase(w: string): string {
  return w
    .toLowerCase()
    .replace(/(^|[-'’])(\p{L})/gu, (_, p: string, c: string) => p + c.toUpperCase());
}

/** "Ferreira, Bartholomew" → "Bartholomew Ferreira"; null for any other value with a comma. */
function commaSwap(value: string): string | null {
  const comma = /^([^,]+), ([^,]+)$/.exec(value);
  if (comma) return `${comma[2]} ${comma[1]}`;
  return value.includes(",") ? null : value;
}

/** Placeholder key of a name: lowercase, single spaces, "Last, First" read as "First Last". */
function nameKey(value: string): string {
  const v = value.trim().replace(/\s+/g, " ");
  return (commaSwap(v) ?? v).toLowerCase();
}

/**
 * Checks a whole value (already trimmed) against the person heuristic. With `anyCase` (a key
 * that only ever holds a person) all-caps and lowercase words count like capitalised ones;
 * otherwise such a value needs two words that are each a known name or no common word.
 */
function looksLikePerson(value: string, kind: "multi" | "single", anyCase: boolean): boolean {
  if (value.length < 2 || value.length > 80) return false;
  if (/[\d@/\\_{}()[\]<>=|#$%^*+~`"!?;:]/.test(value)) return false;
  const v = commaSwap(value);
  if (v === null) return false;
  const words = v.split(/\s+/);
  let named = 0;
  let full = 0;
  let oddCase = 0;
  for (const [i, w] of words.entries()) {
    const lower = w.toLowerCase();
    if (INITIAL_RE.test(w)) {
      named++;
      continue;
    }
    if (i > 0 && i < words.length - 1 && PARTICLES.has(lower)) continue;
    if (!isNameWord(w)) {
      // BARTHOLOMEW FERREIRA, bartholomew ferreira. A common word in that case is a value
      // (`string`, `none`, `TEST USER`), not a name.
      if (!CASED_WORD_RE.test(w) || !isNameWord(titleCase(w))) return false;
      if (!isKnownName(lower) && plainWord(lower)) return false;
      oddCase++;
    }
    if (excludedWord(lower) || lower.split(/[-'’]/).some((p) => NON_NAME_WORDS.has(p)))
      return false;
    named++;
    full++;
  }
  if (full === 0) return false;
  if (oddCase > 0 && !anyCase && named < 2) return false;
  if (named === 1) return kind === "single" && words.length === 1 && v.length <= 30;
  if (named > 4) return false;
  return !PLACEHOLDER_NAMES.has(words.join(" ").toLowerCase());
}

/**
 * Span of the person's name in `value` (relative), or null. A trailing ` <email>` or ` (url)`
 * (package.json `author` style) is left to the other detectors. `anyCase`: see
 * `looksLikePerson`.
 */
export function personSpan(
  value: string,
  kind: "multi" | "single",
  anyCase = false,
): { start: number; end: number } | null {
  const lead = value.length - value.trimStart().length;
  let body = value.trim();
  const tail = /\s+(?:<[^<>]*>|\([^()]*\))(?:\s+(?:<[^<>]*>|\([^()]*\)))*$/.exec(body);
  if (tail) body = body.slice(0, tail.index);
  if (!looksLikePerson(body, kind, anyCase)) return null;
  return { start: lead, end: lead + body.length };
}

/**
 * Spellings of a name found under `key` to redact everywhere else in the trace too
 * (docs/plans/PRODUCTION_READINESS_PLAN.md §R16), or none. A name is common words often enough
 * (`{"name": "Hello World"}`, a font, a label) that it only spreads when its key only ever holds
 * a person, or when each of its words is a known given name or surname or no common English
 * word. Then it spreads as written and as "Last, First". A single word spreads only when it came
 * from a surname key, has four letters or more and isn't a common word (`Ferreira`, not
 * `Baker`). Matching is case-insensitive and across any whitespace (`TraceTerms.addName`).
 */
export function nameTraceTerms(value: string, key: string): string[] {
  const v = commaSwap(value.trim().replace(/\s+/g, " "));
  if (!v) return [];
  const words = v.split(" ");
  const core = words.filter((w) => !INITIAL_RE.test(w) && !PARTICLES.has(w.toLowerCase()));
  if (core.length === 0) return [];
  if (words.length === 1) {
    const lower = v.toLowerCase();
    if (nameRole(key) !== "last" || v.length < 4 || plainWord(lower) || excludedWord(lower))
      return [];
    return [v];
  }
  if (
    !personOnlyKey(key) &&
    !core.every((w) => {
      const lower = w.toLowerCase();
      return isKnownName(lower) || !lower.split(/[-'’]/).some((p) => plainWord(p));
    })
  )
    return [];
  const last = words.at(-1)!;
  return [v, `${last}, ${words.slice(0, -1).join(" ")}`];
}

/**
 * Spellings of a first and a last name read from the same object or row, to redact everywhere
 * in the trace: "First Last", "Last, First" and "Last First".
 */
export function pairTraceTerms(first: string, last: string): string[] {
  const f = first.trim().replace(/\s+/g, " ");
  const l = last.trim().replace(/\s+/g, " ");
  if (f.length < 2 || l.length < 2) return [];
  return [`${f} ${l}`, `${l}, ${f}`, `${l} ${f}`];
}

/** Receives what the structured-name rules found, for redacting it elsewhere in the trace. */
export interface NameSink {
  /** A name redacted where it was found: `value` decoded, `key` its key or column header. */
  name(d: Detection, value: string, key: string): void;
  /** A first and a last name read from the same object, row or record. */
  pair(first: string, last: string): void;
}

function personDetection(
  text: string,
  start: number,
  end: number,
  rule: string,
  hints: CompiledHints,
): Detection | null {
  const value = text.slice(start, end);
  if (hints.isAllowed(value)) return null;
  const hint = hints.termFor(value);
  return {
    category: hint?.category ?? "person",
    rule,
    label: hint?.label ?? "PERSON",
    start,
    end,
    confidence: "medium",
    priority: PRIORITY.person,
    key: hint?.key ?? nameKey(value),
    ...(hint?.persona ? { persona: true } : {}),
  };
}

/**
 * Pushes a detection for `raw` (a string literal's contents at `offset`) when it is a name
 * under `key`, and returns the name (decoded), or null.
 */
function checkValue(
  text: string,
  offset: number,
  raw: string,
  key: string,
  kind: "multi" | "single",
  rule: string,
  hints: CompiledHints,
  out: Detection[],
  sink: NameSink | undefined,
): string | null {
  const anyCase = personOnlyKey(key);
  if (raw.includes("\\")) {
    // Escaped literal (`Jos\u00e9 Alvarez`): check the decoded text, redact the whole literal.
    const decoded = raw
      .replace(/\\{1,2}u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\{1,2}(['"/])/g, "$1");
    const span = personSpan(decoded, kind, anyCase);
    if (span?.start !== 0 || span.end !== decoded.length) return null;
    const d = personDetection(text, offset, offset + raw.length, rule, hints);
    if (!d) return null;
    if (!d.persona) d.key = nameKey(decoded);
    out.push(d);
    sink?.name(d, decoded, key);
    return decoded;
  }
  const span = personSpan(raw, kind, anyCase);
  if (!span) return null;
  const d = personDetection(text, offset + span.start, offset + span.end, rule, hints);
  if (!d) return null;
  out.push(d);
  const value = raw.slice(span.start, span.end);
  sink?.name(d, value, key);
  return value;
}

/**
 * Pairs a first-name value with a last-name value found near it, unless `sep` (a brace for
 * JSON, a blank line for YAML) lies between them, and hands the pair to the sink.
 */
class Pairer {
  private first: { value: string; pos: number } | null = null;
  private last: { value: string; pos: number } | null = null;

  constructor(
    private readonly text: string,
    private readonly sep: RegExp,
    private readonly sink: NameSink | undefined,
  ) {}

  see(key: string, value: string | null, pos: number): void {
    if (!this.sink || value === null) return;
    const role = nameRole(key);
    if (!role) return;
    const other = role === "first" ? this.last : this.first;
    if (
      other &&
      Math.abs(pos - other.pos) < 2000 &&
      !this.sep.test(this.text.slice(Math.min(pos, other.pos), Math.max(pos, other.pos)))
    ) {
      if (role === "first") this.sink.pair(value, other.value);
      else this.sink.pair(other.value, value);
      this.first = null;
      this.last = null;
      return;
    }
    this.first = role === "first" ? { value, pos } : null;
    this.last = role === "last" ? { value, pos } : null;
  }
}

// ---------------------------------------------------------------------------
// JSON and JSON-like values, YAML, TOML, keyword arguments
// ---------------------------------------------------------------------------

/**
 * A key followed by `:`: quoted (`"name"`, `'name'`, JSON-escaped `\"name\"`) or a bare
 * identifier (`name:` in JS object literals and YAML flow maps). The value is read separately.
 */
const KEY_RE =
  /(?:(\\?)(["'])([A-Za-z_][\w -]{0,40})\1\2|(?<![\w$."'\\-])([A-Za-z_]\w{0,40}))[ \t]*:[ \t]*/g;
/**
 * A key followed by `=` at the start of a line (TOML, `.env`, INI), after `(`, `{` or `,`
 * (Python keyword arguments, TOML inline tables), or after `export`.
 */
const EQ_KEY_RE =
  /(?:^|\n|\\n|[({,])[ \t]*(?:export[ \t]+)?(?:(\\?)(["'])([A-Za-z_][\w -]{0,40})\1\2|([A-Za-z_][\w.-]{0,40}))[ \t]*=(?![=>~])[ \t]*/g;
/** A YAML `key: value` line whose value is plain (unquoted) text, up to a comment. */
const YAML_RE =
  /(?<=^|\n|\\n)[ \t]*(?:- +)?([A-Za-z_][\w -]{0,40}?)[ \t]*:[ \t]+(?![\s"'[{|>&*!#%@`])([^\n\r\\#]{2,120}?)[ \t]*(?:#[^\n\\]*)?(?=\r?\n|\\[nr]|$)/dg;
const KEY_HINT_RE =
  /name|author|owner|assignee|reporter|customer|contact|committer|user|login|surname|sender|recipient|requester|reviewer|approver|creator|manager|employee|member|patient|person|attendee|applicant|holder|signer|submitter|uploader|commenter|participant|contributor|maintainer/i;

/** Reads a string literal at `pos` (`"…"` or `'…'`, after `esc`); null when there is none. */
function readLiteral(
  text: string,
  pos: number,
  esc: string,
): { start: number; end: number; next: number } | null {
  if (esc && text[pos] !== "\\") return null;
  const q = text[pos + esc.length];
  if (q !== '"' && q !== "'") return null;
  const start = pos + esc.length + 1;
  const limit = Math.min(text.length, start + 300);
  for (let i = start; i < limit; i++) {
    const c = text[i];
    if (c === "\n" || c === "\r") return null;
    if (esc) {
      if (c === "\\" && text[i + 1] === q) return { start, end: i, next: i + 2 };
      continue;
    }
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === q) return { start, end: i, next: i + 1 };
  }
  return null;
}

function skipSpace(text: string, i: number): number {
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n")) i++;
  return i;
}

/**
 * Reads the value after a name-like key at `pos`: a string literal or an array of them. Returns
 * the position after it, or -1 when there is no literal.
 */
function readKeyValue(
  text: string,
  pos: number,
  esc: string,
  key: string,
  kind: "multi" | "single",
  hints: CompiledHints,
  out: Detection[],
  sink: NameSink | undefined,
  pairer: Pairer,
): number {
  if (text[pos] === "[") {
    // An array of strings: `"authors": ["Ada Byron", "Grace Hopper"]`.
    pos = skipSpace(text, pos + 1);
    for (let n = 0; n < 100; n++) {
      const lit = readLiteral(text, pos, esc);
      if (!lit) break;
      const raw = text.slice(lit.start, lit.end);
      checkValue(text, lit.start, raw, key, kind, "structured-name-json", hints, out, sink);
      pos = skipSpace(text, lit.next);
      if (text[pos] !== ",") break;
      pos = skipSpace(text, pos + 1);
    }
    return -1;
  }
  const lit = readLiteral(text, pos, esc);
  if (!lit) return -1;
  const raw = text.slice(lit.start, lit.end);
  const v = checkValue(text, lit.start, raw, key, kind, "structured-name-json", hints, out, sink);
  pairer.see(key, v, lit.start);
  return lit.next;
}

/**
 * JSON-like `"key": "value"` and `"key": ["value", …]` pairs with a name-like key, the same
 * after `=` (TOML, `.env`, keyword arguments), and plain YAML values.
 */
export function detectJsonNames(
  text: string,
  hints: CompiledHints,
  out: Detection[],
  sink?: NameSink,
): void {
  if (!KEY_HINT_RE.test(text)) return;
  for (const [re, sep] of [
    [KEY_RE, /[{}]/],
    [EQ_KEY_RE, /[()[\]]|\n\s*\n/],
  ] as const) {
    if (!text.includes(re === KEY_RE ? ":" : "=")) continue;
    const pairer = new Pairer(text, sep, sink);
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const key = m[3] ?? m[4]!;
      if (!KEY_HINT_RE.test(key)) continue;
      const kind = nameKeyKind(key);
      if (!kind) continue;
      const next = readKeyValue(
        text,
        m.index + m[0].length,
        m[1] ?? "",
        key,
        kind,
        hints,
        out,
        sink,
        pairer,
      );
      if (next >= 0) re.lastIndex = next;
    }
  }
  if (text.includes(": ")) detectYamlNames(text, hints, out, sink);
}

/** Plain YAML values (`author: Bartholomew Ferreira`, `- name: …`) under a name-like key. */
function detectYamlNames(
  text: string,
  hints: CompiledHints,
  out: Detection[],
  sink: NameSink | undefined,
): void {
  const pairer = new Pairer(text, /\n[ \t]*\n|\n[ \t]*- |\\n[ \t]*\\n|\\n[ \t]*- /, sink);
  YAML_RE.lastIndex = 0;
  for (const m of text.matchAll(YAML_RE)) {
    const key = m[1]!;
    if (!KEY_HINT_RE.test(key)) continue;
    const kind = nameKeyKind(key);
    if (!kind) continue;
    const start = m.indices![2]![0];
    const v = checkValue(text, start, m[2]!, key, kind, "structured-name-yaml", hints, out, sink);
    pairer.see(key, v, start);
  }
}

// ---------------------------------------------------------------------------
// SQL INSERT … VALUES
// ---------------------------------------------------------------------------

const SQL_INSERT_RE =
  /\bINSERT\s+(?:IGNORE\s+)?INTO\s+[\w."`[\]]{1,128}\s*\(([^()]{1,2000})\)\s*VALUES\s*/gi;
const MAX_SQL_ROWS = 5000;

interface SqlCell {
  start: number;
  end: number;
  quoted: boolean;
}

/** One `( … )` row of literals at `pos`, or null when it isn't one. */
function readSqlTuple(text: string, pos: number): { cells: SqlCell[]; next: number } | null {
  if (text[pos] !== "(") return null;
  const limit = Math.min(text.length, pos + 10_000);
  const cells: SqlCell[] = [];
  let i = pos + 1;
  for (;;) {
    while (i < limit && /\s/.test(text[i]!)) i++;
    const q = text[i];
    if (q === "'" || q === '"') {
      const start = i + 1;
      let j = start;
      for (; j < limit; j++) {
        if (text[j] === "\\") {
          j++;
          continue;
        }
        if (text[j] === q) {
          if (text[j + 1] !== q) break;
          j++;
        }
      }
      if (j >= limit) return null;
      cells.push({ start, end: j, quoted: true });
      i = j + 1;
    } else {
      const start = i;
      let depth = 0;
      for (; i < limit; i++) {
        const c = text[i];
        if (c === "'" || c === '"') {
          // A literal inside an expression: `lower('PRO')`.
          const close = text.indexOf(c, i + 1);
          if (close < 0 || close >= limit) return null;
          i = close;
          continue;
        }
        if (c === "(") depth++;
        else if (c === ")") {
          if (depth === 0) break;
          depth--;
        } else if (c === "," && depth === 0) break;
      }
      if (i >= limit) return null;
      cells.push({ start, end: i, quoted: false });
    }
    while (i < limit && /\s/.test(text[i]!)) i++;
    if (text[i] === ",") i++;
    else if (text[i] === ")") return { cells, next: i + 1 };
    else return null;
  }
}

/** Person columns of `INSERT INTO t (cols) VALUES (…), (…)`: only quoted values are read. */
export function detectSqlNames(
  text: string,
  hints: CompiledHints,
  out: Detection[],
  sink?: NameSink,
): void {
  if (!/insert/i.test(text) || !/values/i.test(text)) return;
  SQL_INSERT_RE.lastIndex = 0;
  for (let m = SQL_INSERT_RE.exec(text); m !== null; m = SQL_INSERT_RE.exec(text)) {
    const cols = m[1]!.split(",").map((c) => c.trim().replace(/^[`"[]|[`"\]]$/g, ""));
    const named = new Map<number, { key: string; kind: "multi" | "single" }>();
    cols.forEach((key, i) => {
      if (!/^[A-Za-z_]\w{0,40}$/.test(key)) return;
      const kind = nameKeyKind(key);
      if (kind) named.set(i, { key, kind });
    });
    if (named.size === 0) continue;
    let pos = m.index + m[0].length;
    for (let n = 0; n < MAX_SQL_ROWS; n++) {
      const row = readSqlTuple(text, pos);
      if (!row) break;
      if (row.cells.length === cols.length) {
        let first: string | null = null;
        let last: string | null = null;
        for (const [i, { key, kind }] of named) {
          const c = row.cells[i]!;
          if (!c.quoted) continue;
          const raw = text.slice(c.start, c.end);
          const v = checkValue(
            text,
            c.start,
            raw,
            key,
            kind,
            "structured-name-sql",
            hints,
            out,
            sink,
          );
          const role = nameRole(key);
          if (v && role === "first") first = v;
          if (v && role === "last") last = v;
        }
        if (sink && first && last) sink.pair(first, last);
      }
      pos = row.next;
      while (pos < text.length && /\s/.test(text[pos]!)) pos++;
      if (text[pos] !== ",") break;
      pos++;
      while (pos < text.length && /\s/.test(text[pos]!)) pos++;
    }
    SQL_INSERT_RE.lastIndex = Math.max(SQL_INSERT_RE.lastIndex, pos);
  }
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

interface Cell {
  start: number;
  end: number;
}

interface NameColumn {
  key: string;
  kind: "multi" | "single";
}

/** psql `----+----`, Markdown `|---|:--:|`, MySQL `+----+----+`. */
const SEPARATOR_RE = /^\s*[|+]?\s*:?-{3,}:?\s*(?:[|+]\s*:?-{3,}:?\s*)*[|+]?\s*$/;
const RECORD_RE = /^-\[ RECORD \d+ \]/;
const MAX_TABLE_ROWS = 5000;

function lineSpans(text: string): Cell[] {
  const out: Cell[] = [];
  let pos = 0;
  while (pos <= text.length) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = text.length;
    out.push({ start: pos, end: nl > pos && text[nl - 1] === "\r" ? nl - 1 : nl });
    if (nl >= text.length) break;
    pos = nl + 1;
  }
  return out;
}

/** Cells of a pipe-separated line (absolute, untrimmed), without the outer border segments. */
function pipeCells(text: string, line: Cell): Cell[] {
  const cells: Cell[] = [];
  let s = line.start;
  for (let i = line.start; i <= line.end; i++) {
    if (i === line.end || text[i] === "|") {
      cells.push({ start: s, end: i });
      s = i + 1;
    }
  }
  const raw = text.slice(line.start, line.end);
  if (/^\s*\|/.test(raw)) cells.shift();
  if (/\|\s*$/.test(raw)) cells.pop();
  return cells;
}

function trimCell(text: string, c: Cell): Cell {
  let { start, end } = c;
  while (start < end && /\s/.test(text[start]!)) start++;
  while (end > start && /\s/.test(text[end - 1]!)) end--;
  // psql marks a wrapped value with a trailing "+".
  if (end > start && text[end - 1] === "+" && /\s/.test(text[end - 2] ?? "")) {
    end--;
    while (end > start && /\s/.test(text[end - 1]!)) end--;
  }
  return { start, end };
}

/** Cells of a CSV/TSV line (quotes respected; a quoted cell's span excludes the quotes). */
function delimitedCells(text: string, line: Cell, delim: string): Cell[] | null {
  const cells: Cell[] = [];
  let i = line.start;
  while (i <= line.end) {
    if (text[i] === '"') {
      const start = i + 1;
      let j = start;
      for (; j < line.end; j++) {
        if (text[j] === '"') {
          if (text[j + 1] === '"') j++;
          else break;
        }
      }
      if (j >= line.end) return null;
      cells.push({ start, end: j });
      i = j + 1;
      if (i < line.end && text[i] !== delim) return null;
      i++;
      continue;
    }
    let j = text.indexOf(delim, i);
    if (j < 0 || j > line.end) j = line.end;
    cells.push({ start: i, end: j });
    i = j + 1;
  }
  return cells;
}

function nameColumns(text: string, cells: Cell[]): Map<number, NameColumn> {
  const cols = new Map<number, NameColumn>();
  cells.forEach((c, i) => {
    const t = trimCell(text, c);
    const header = text.slice(t.start, t.end);
    if (!/^[A-Za-z_][\w .()-]{0,40}$/.test(header)) return;
    const kind = nameKeyKind(header);
    if (kind) cols.set(i, { key: header, kind });
  });
  return cols;
}

function checkCell(
  text: string,
  cell: Cell | undefined,
  col: NameColumn,
  hints: CompiledHints,
  out: Detection[],
  sink: NameSink | undefined,
): string | null {
  if (!cell) return null;
  const t = trimCell(text, cell);
  if (t.end <= t.start) return null;
  const raw = text.slice(t.start, t.end);
  return checkValue(
    text,
    t.start,
    raw,
    col.key,
    col.kind,
    "structured-name-table",
    hints,
    out,
    sink,
  );
}

/** Checks a row's name cells and pairs its first-name and last-name cells. */
function checkRow(
  text: string,
  cells: Cell[],
  cols: Map<number, NameColumn>,
  hints: CompiledHints,
  out: Detection[],
  sink: NameSink | undefined,
): void {
  let first: string | null = null;
  let last: string | null = null;
  for (const [i, col] of cols) {
    const v = checkCell(text, cells[i], col, hints, out, sink);
    const role = nameRole(col.key);
    if (v && role === "first") first = v;
    if (v && role === "last") last = v;
  }
  if (sink && first && last) sink.pair(first, last);
}

/** Name-like columns of pipe tables (psql, MySQL, Markdown) and psql's expanded records. */
function detectPipeTables(
  text: string,
  lines: Cell[],
  hints: CompiledHints,
  out: Detection[],
  sink: NameSink | undefined,
) {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const raw = text.slice(line.start, line.end);
    if (RECORD_RE.test(raw)) {
      // psql \x: "-[ RECORD 1 ]--" then "column | value" lines.
      const pairer = new Pairer(text, /-\[ RECORD/, sink);
      for (let j = i + 1; j < lines.length && j - i <= MAX_TABLE_ROWS; j++) {
        const row = lines[j]!;
        const rowText = text.slice(row.start, row.end);
        if (RECORD_RE.test(rowText) || !rowText.includes("|")) {
          i = j - 1;
          break;
        }
        const bar = text.indexOf("|", row.start);
        const key = text.slice(row.start, bar).trim();
        const kind = /^[A-Za-z_][\w .-]{0,40}$/.test(key) ? nameKeyKind(key) : null;
        if (!kind) continue;
        const v = checkCell(
          text,
          { start: bar + 1, end: row.end },
          { key, kind },
          hints,
          out,
          sink,
        );
        pairer.see(key, v, bar + 1);
      }
      continue;
    }
    if (!raw.includes("|") || !KEY_HINT_RE.test(raw)) continue;
    const next = lines[i + 1];
    if (!next || !SEPARATOR_RE.test(text.slice(next.start, next.end))) continue;
    const cols = nameColumns(text, pipeCells(text, line));
    if (cols.size === 0) continue;
    let j = i + 2;
    for (; j < lines.length && j - i <= MAX_TABLE_ROWS; j++) {
      const row = lines[j]!;
      const rowText = text.slice(row.start, row.end);
      if (SEPARATOR_RE.test(rowText)) continue;
      if (!rowText.includes("|") || rowText.trim() === "") break;
      checkRow(text, pipeCells(text, row), cols, hints, out, sink);
    }
    i = j - 1;
  }
}

/** Name-like columns of CSV and TSV output (a header row, then rows with as many fields). */
function detectDelimitedTables(
  text: string,
  lines: Cell[],
  hints: CompiledHints,
  out: Detection[],
  sink: NameSink | undefined,
) {
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]!;
    const raw = text.slice(line.start, line.end);
    if (!KEY_HINT_RE.test(raw) || raw.includes("|")) continue;
    const delim = raw.includes("\t") ? "\t" : raw.includes(",") ? "," : null;
    if (!delim) continue;
    const header = delimitedCells(text, line, delim);
    if (!header || header.length < 2) continue;
    const cols = nameColumns(text, header);
    if (cols.size === 0) continue;
    // Every header cell must be a column name, not data.
    if (
      !header.every((c) => {
        const t = trimCell(text, c);
        return /^[A-Za-z_][\w .()-]{0,40}$/.test(text.slice(t.start, t.end));
      })
    )
      continue;
    let j = i + 1;
    for (; j < lines.length && j - i <= MAX_TABLE_ROWS; j++) {
      const cells = delimitedCells(text, lines[j]!, delim);
      if (!cells || cells.length !== header.length) break;
      checkRow(text, cells, cols, hints, out, sink);
    }
    i = j - 1;
  }
}

export function detectTableNames(
  text: string,
  hints: CompiledHints,
  out: Detection[],
  sink?: NameSink,
): void {
  if (!text.includes("\n") || !KEY_HINT_RE.test(text)) return;
  const hasPipe = text.includes("|");
  const hasDelim = text.includes(",") || text.includes("\t");
  if (!hasPipe && !hasDelim) return;
  const lines = lineSpans(text);
  if (hasPipe) detectPipeTables(text, lines, hints, out, sink);
  if (hasDelim) detectDelimitedTables(text, lines, hints, out, sink);
}

/** Every structured-name rule over one tool result or tool argument value. */
export function detectStructuredNames(
  text: string,
  hints: CompiledHints,
  out: Detection[],
  sink?: NameSink,
): void {
  detectJsonNames(text, hints, out, sink);
  detectTableNames(text, hints, out, sink);
  detectSqlNames(text, hints, out, sink);
}

/**
 * A tool argument whose own key is name-like (`{"assignee": "Bartholomew Ferreira"}`, after the
 * walker's key mapping): the value itself is checked. `argPath` is the dotted path
 * (`issue.author.name`, `reviewers[1]`).
 */
export function detectNameArgument(
  value: string,
  argPath: string,
  hints: CompiledHints,
  out: Detection[],
  sink?: NameSink,
): void {
  const last = argPath.split(".").pop() ?? "";
  const key = last.replace(/(?:\[\d+\])+$/, "");
  if (!key) return;
  const kind = nameKeyKind(key);
  if (!kind) return;
  checkValue(value, 0, value, key, kind, "structured-name-arg", hints, out, sink);
}
