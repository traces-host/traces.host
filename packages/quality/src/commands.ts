/**
 * Shell command understanding: extraction from tool arguments, splitting into simple commands,
 * and classification (test/typecheck/lint/build checks, read-only probes, in-place edits).
 * Heuristic by design: anything it does not recognize is reported as "unknown", never guessed.
 */

export type CheckCategory = "test" | "typecheck" | "lint" | "build";

export interface CheckInfo {
  category: CheckCategory;
  /** Short normalized label for messages, e.g. "pnpm test" or "pytest". */
  runner: string;
}

export interface ShellEdit {
  paths: string[];
  deletes: string[];
}

export interface ParsedCommand {
  raw: string;
  /** Simple commands in execution order, wrappers stripped (`cd x &&`, env vars, npx, …). */
  parts: string[][];
  check: CheckInfo | null;
  /** The check's exit status is hidden (`|| true`, `; echo`, piped into another command). */
  masked: boolean;
  /** Runs in the background (`&`), so the result says nothing about the outcome. */
  background: boolean;
  watch: boolean;
  /** Every simple command is read-only exploration (ls, cat, grep, git status, …). */
  probe: boolean;
  /** Deliberate polling (sleep loops, CI watchers): repeats are expected. */
  polling: boolean;
  edit: ShellEdit | null;
  /** Key used to match a failure with a later success of the same kind of command. */
  family: string;
}

type Op = "start" | "&&" | "||" | ";" | "\n" | "&";

interface Segment {
  text: string;
  op: Op;
  background: boolean;
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "pwsh", "powershell"]);

/** The command string of a shell tool call, across agent argument shapes. */
export function extractCommand(args: Record<string, unknown>): string | null {
  for (const key of ["command", "cmd", "script", "input", "commandLine"]) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return v;
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string")) {
      const arr = v as string[];
      const shell = (arr[0] ?? "").split("/").pop() ?? "";
      if (SHELLS.has(shell)) {
        const flagAt = arr.findIndex((x, i) => i > 0 && /^-[a-z]*c[a-z]*$/i.test(x));
        if (flagAt > 0 && arr[flagAt + 1] !== undefined) return arr[flagAt + 1]!;
      }
      return arr.join(" ");
    }
  }
  return null;
}

/** Splits a command line into `&&`/`||`/`;`/newline/`&` separated segments (quotes respected). */
export function splitSegments(raw: string): Segment[] {
  const out: Segment[] = [];
  let buf = "";
  let quote: string | null = null;
  let op: Op = "start";
  let heredoc: string | null = null;
  const push = (background = false) => {
    const text = buf.trim();
    buf = "";
    if (text) out.push({ text, op, background });
    return text.length > 0;
  };
  const lines = raw.split("\n");
  for (const line of lines) {
    if (heredoc !== null) {
      if (line.trim() === heredoc) heredoc = null;
      continue;
    }
    const startsHeredoc = quote === null ? /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/.exec(line) : null;
    let comment = false;
    for (let i = 0; i < line.length && !comment; i++) {
      const c = line[i]!;
      if (quote) {
        buf += c;
        if (c === "\\" && quote !== "'") {
          buf += line[i + 1] ?? "";
          i++;
        } else if (c === quote) quote = null;
        continue;
      }
      if (c === "'" || c === '"' || c === "`") {
        quote = c;
        buf += c;
        continue;
      }
      if (c === "\\") {
        buf += c + (line[i + 1] ?? "");
        i++;
        continue;
      }
      if (c === "#" && (buf === "" || /\s$/.test(buf))) {
        comment = true;
        continue;
      }
      const two = line.slice(i, i + 2);
      if (two === "&&" || two === "||") {
        push();
        op = two;
        i++;
        continue;
      }
      if (c === ";") {
        push();
        op = ";";
        continue;
      }
      if (c === "&" && line[i + 1] !== ">" && line[i - 1] !== ">" && line[i - 1] !== "<") {
        push(true);
        op = "&";
        continue;
      }
      buf += c;
    }
    if (startsHeredoc) heredoc = startsHeredoc[2]!;
    if (quote) {
      buf += "\n";
      continue;
    }
    const trimmed = buf.trimEnd();
    if (trimmed.endsWith("\\")) {
      buf = `${trimmed.slice(0, -1)} `;
      continue;
    }
    if (trimmed.endsWith("|")) continue;
    if (push()) op = "\n";
  }
  push();
  return out;
}

/** Splits a segment on single `|` (pipelines), quotes respected. */
function splitPipes(text: string): string[] {
  const out: string[] = [];
  let buf = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      buf += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") quote = c;
    if (c === "|" && text[i + 1] !== "|" && text[i - 1] !== "|") {
      out.push(buf.trim());
      buf = "";
      if (text[i + 1] === "&") i++;
      continue;
    }
    buf += c;
  }
  out.push(buf.trim());
  return out.filter(Boolean);
}

/** Minimal shell-like tokenizer: whitespace separated, quotes removed. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  let buf = "";
  let quote: string | null = null;
  let has = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else buf += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (has || buf) out.push(buf);
      buf = "";
      has = false;
      continue;
    }
    buf += c;
  }
  if (has || buf) out.push(buf);
  return out;
}

const WRAPPERS = new Set([
  "sudo",
  "time",
  "nice",
  "nohup",
  "command",
  "exec",
  "builtin",
  "stdbuf",
  "caffeinate",
  "npx",
  "bunx",
  "pnpx",
  "uvx",
]);
const RUN_WRAPPERS: Record<string, string[]> = {
  pnpm: ["exec", "dlx"],
  yarn: ["exec", "dlx"],
  npm: ["exec", "x"],
  uv: ["run", "tool"],
  poetry: ["run"],
  pipenv: ["run"],
  pdm: ["run"],
  hatch: ["run"],
  rye: ["run"],
  bundle: ["exec"],
  conda: ["run"],
  mise: ["exec", "x"],
};

function basename(p: string): string {
  return p.split("/").pop() ?? p;
}

/** Strips environment assignments and wrappers so the real program is tokens[0]. */
export function stripPrefixes(input: string[]): string[] {
  let t = input.slice();
  for (let guard = 0; guard < 12 && t.length > 0; guard++) {
    const head = t[0]!;
    if (head === "(" || head === "{" || head === "!") {
      t = t.slice(1);
      continue;
    }
    if (head.startsWith("(")) {
      t = [head.slice(1), ...t.slice(1)].filter(Boolean);
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
      t = t.slice(1);
      continue;
    }
    if (head === "env") {
      let i = 1;
      while (i < t.length && (t[i]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[i]!))) i++;
      t = t.slice(i);
      continue;
    }
    if (head === "timeout" || head === "gtimeout") {
      let i = 1;
      while (i < t.length && t[i]!.startsWith("-")) i++;
      t = t.slice(i + 1);
      continue;
    }
    if (head === "xvfb-run" || head === "dotenv") {
      let i = 1;
      while (i < t.length && t[i]!.startsWith("-")) i++;
      if (t[i] === "--") i++;
      t = t.slice(i);
      continue;
    }
    const base = basename(head);
    if (WRAPPERS.has(base)) {
      let i = 1;
      while (i < t.length && t[i]!.startsWith("-")) i++;
      t = t.slice(i);
      continue;
    }
    const sub = RUN_WRAPPERS[base];
    if (sub && t[1] !== undefined && sub.includes(t[1])) {
      let i = 2;
      while (i < t.length && t[i]!.startsWith("-")) {
        // conda run -n env / uv run --with x take a value.
        if (["-n", "--name", "--with", "--python", "-p"].includes(t[i]!)) i++;
        i++;
      }
      if (t[i] === "--") i++;
      t = t.slice(i);
      continue;
    }
    break;
  }
  if (t.length === 0) return t;
  let prog = basename(t[0]!);
  if (/^python\d*(?:\.\d+)?$/.test(prog)) prog = "python";
  if (prog === "gradlew") prog = "gradle";
  if (prog === "mvnw") prog = "mvn";
  if (prog === "bazelisk") prog = "bazel";
  return [prog, ...t.slice(1)];
}

const NOT_A_RUN = new Set([
  "--help",
  "-h",
  "--version",
  "-V",
  "--init",
  "--list",
  "--listTests",
  "--collect-only",
  "--co",
  "--showConfig",
  "--print-config",
]);

const PM = new Set(["npm", "pnpm", "yarn", "bun"]);
const PM_FLAGS_WITH_VALUE = new Set([
  "--filter",
  "-F",
  "-C",
  "--dir",
  "--prefix",
  "--cwd",
  "--workspace",
  "-w",
  "--reporter",
]);

export function scriptCategory(name: string): CheckCategory | null {
  const n = name.toLowerCase();
  if (
    /^(?:typecheck|type-check|types|tsc|check-types|typecheck[:_-].+|check[:_-]types|types?[:_-]check)$/.test(
      n,
    )
  )
    return "typecheck";
  if (
    /^(?:lint|eslint|biome|stylelint|oxlint|lint[:_-].+|check[:_-]lint|format[:_-]check|fmt[:_-]check|prettier[:_-]check)$/.test(
      n,
    )
  )
    return "lint";
  if (
    /^(?:t|tests?|spec|specs|unit|integration|e2e|vitest|jest|mocha|ava|pytest|check|verify|ci|validate|precommit|pre-commit)$/.test(
      n,
    ) ||
    /^(?:tests?|spec|e2e|unit|integration)[:_-]/.test(n) ||
    /[:_-](?:tests?|spec)$/.test(n)
  )
    return "test";
  if (/^(?:build|compile|bundle|build[:_-].+)$/.test(n)) return "build";
  return null;
}

/** The first positional (non-flag) token after index `from`, skipping values of known flags. */
function positional(t: string[], from: number, flagsWithValue = PM_FLAGS_WITH_VALUE): number {
  let i = from;
  while (i < t.length) {
    const x = t[i]!;
    if (x === "--") return i + 1 < t.length ? i + 1 : -1;
    if (x.startsWith("-")) {
      if (flagsWithValue.has(x)) i++;
      i++;
      continue;
    }
    return i;
  }
  return -1;
}

const DIRECT: Record<string, CheckCategory> = {
  vitest: "test",
  jest: "test",
  mocha: "test",
  ava: "test",
  tap: "test",
  karma: "test",
  jasmine: "test",
  pytest: "test",
  "py.test": "test",
  tox: "test",
  nox: "test",
  nosetests: "test",
  nose2: "test",
  rspec: "test",
  phpunit: "test",
  pest: "test",
  ctest: "test",
  "elm-test": "test",
  busted: "test",
  bats: "test",
  prove: "test",
  tsc: "typecheck",
  "vue-tsc": "typecheck",
  mypy: "typecheck",
  pyright: "typecheck",
  basedpyright: "typecheck",
  flow: "typecheck",
  "svelte-check": "typecheck",
  eslint: "lint",
  flake8: "lint",
  pylint: "lint",
  "golangci-lint": "lint",
  rubocop: "lint",
  shellcheck: "lint",
  stylelint: "lint",
  ktlint: "lint",
  swiftlint: "lint",
  hadolint: "lint",
  "clang-tidy": "lint",
  oxlint: "lint",
  webpack: "build",
  tsup: "build",
  tsdown: "build",
  rollup: "build",
  javac: "build",
  ninja: "build",
};

const SUB: Record<string, Record<string, CheckCategory>> = {
  go: { test: "test", vet: "lint", build: "build" },
  cargo: { test: "test", nextest: "test", check: "typecheck", clippy: "lint", build: "build" },
  deno: { test: "test", check: "typecheck", lint: "lint" },
  dotnet: { test: "test", build: "build" },
  swift: { test: "test", build: "build" },
  mix: { test: "test", compile: "build", credo: "lint", dialyzer: "typecheck" },
  flutter: { test: "test", analyze: "lint", build: "build" },
  dart: { test: "test", analyze: "lint" },
  stack: { test: "test", build: "build" },
  cabal: { test: "test", build: "build" },
  sbt: { test: "test", compile: "build" },
  lein: { test: "test" },
  bazel: { test: "test", build: "build" },
  rails: { test: "test", spec: "test" },
  rake: { test: "test", spec: "test" },
  biome: { check: "lint", lint: "lint", ci: "lint" },
  ruff: { check: "lint" },
  playwright: { test: "test" },
  cypress: { run: "test" },
  vite: { build: "build" },
  next: { build: "build", lint: "lint" },
  nuxt: { build: "build" },
  astro: { build: "build", check: "typecheck" },
  zig: { test: "test", build: "build" },
  meson: { test: "test", compile: "build" },
  composer: { test: "test" },
  parcel: { build: "build" },
};

const PY_MODULES: Record<string, CheckCategory> = {
  pytest: "test",
  unittest: "test",
  nose2: "test",
  tox: "test",
  mypy: "typecheck",
  pyright: "typecheck",
  ruff: "lint",
  flake8: "lint",
  pylint: "lint",
  py_compile: "build",
  compileall: "build",
};

function check(category: CheckCategory, runner: string): CheckInfo {
  return { category, runner };
}

/** Classifies one simple command (wrappers already stripped). */
export function classifyCheck(t: string[]): CheckInfo | null {
  const prog = t[0];
  if (!prog) return null;
  if (t.some((x) => NOT_A_RUN.has(x))) return null;
  const sub = t[1];

  if (PM.has(prog)) {
    const i = positional(t, 1);
    if (i < 0) return null;
    let name = t[i]!;
    let j = i;
    if (name === "run" || name === "run-script") {
      j = positional(t, i + 1);
      if (j < 0) return null;
      name = t[j]!;
    } else if (name === "workspace" && prog === "yarn") {
      j = positional(t, i + 2);
      if (j < 0) return null;
      name = t[j]!;
    }
    if (prog === "bun" && name === "test") return check("test", "bun test");
    // `pnpm vitest run` style: the script is itself a known runner.
    const direct = DIRECT[name];
    if (direct) return check(direct, `${prog} ${name}`);
    const cat = scriptCategory(name);
    return cat ? check(cat, `${prog} ${name}`) : null;
  }

  if (prog === "turbo" || prog === "lerna" || prog === "moon") {
    const i = positional(t, 1);
    if (i < 0) return null;
    const name = t[i] === "run" ? t[positional(t, i + 1)] : t[i];
    const cat = name ? scriptCategory(name.replace(/^.*:/, "")) : null;
    return cat && name ? check(cat, `${prog} ${name}`) : null;
  }
  if (prog === "nx") {
    const ti = t.findIndex((x) => x === "-t" || x === "--target" || x === "--targets");
    const eq = t.find((x) => x.startsWith("--target=") || x.startsWith("--targets="));
    let name = ti >= 0 ? t[ti + 1] : eq ? eq.split("=")[1] : undefined;
    if (!name && sub === "run") name = t[2]?.split(":")[1];
    if (!name && sub) name = sub;
    const cat = name ? scriptCategory(name.split(",")[0]!) : null;
    return cat ? check(cat, `nx ${name}`) : null;
  }

  const direct = DIRECT[prog];
  if (direct) {
    if (prog === "tsc" && t.includes("--build") === false && t.includes("-b") === false) {
      return check("typecheck", "tsc");
    }
    return check(direct, prog);
  }

  if (prog === "python") {
    const mi = t.indexOf("-m");
    const mod = mi >= 0 ? t[mi + 1] : undefined;
    const cat = mod ? PY_MODULES[mod] : undefined;
    if (cat && mod) return check(cat, `python -m ${mod}`);
    const script = t[1] ?? "";
    if (/(?:^|\/)(?:manage\.py)$/.test(script) && t[2] === "test")
      return check("test", "manage.py test");
    if (/(?:^|\/)(?:run_?tests?|test_?runner)\.py$/.test(script))
      return check("test", basename(script));
    return null;
  }

  if (prog === "node" && t.includes("--test")) return check("test", "node --test");
  if (prog === "php" && t[1] === "artisan" && t[2] === "test") return check("test", "artisan test");

  if (prog === "make" || prog === "just" || prog === "task" || prog === "mage") {
    const targets = t.slice(1).filter((x) => !x.startsWith("-") && !x.includes("="));
    if (targets.length === 0) return prog === "make" ? check("build", "make") : null;
    for (const target of targets) {
      const cat = scriptCategory(target);
      if (cat) return check(cat, `${prog} ${target}`);
      if (target === "all") return check("build", `${prog} all`);
    }
    return null;
  }

  if (prog === "mvn") {
    if (t.some((x) => /^(?:test|verify|integration-test)$/.test(x))) return check("test", "mvn");
    if (t.some((x) => /^(?:package|install|compile)$/.test(x))) return check("build", "mvn");
    return null;
  }
  if (prog === "gradle") {
    const tasks = t.slice(1).map((x) => x.replace(/^.*:/, ""));
    if (tasks.some((x) => /^(?:test|check|connectedCheck|connected\w*Test|\w+Test)$/.test(x)))
      return check("test", "gradle");
    if (tasks.some((x) => /^(?:lint|ktlintCheck|detekt|spotlessCheck)$/.test(x)))
      return check("lint", "gradle");
    if (tasks.some((x) => /^(?:build|assemble\w*|compile\w*)$/.test(x)))
      return check("build", "gradle");
    return null;
  }
  if (prog === "xcodebuild") {
    if (t.includes("test") || t.includes("test-without-building"))
      return check("test", "xcodebuild test");
    if (t.includes("build")) return check("build", "xcodebuild build");
    return null;
  }
  if (prog === "cmake" && t.includes("--build")) return check("build", "cmake --build");
  if (prog === "prettier" && (t.includes("--check") || t.includes("-c")))
    return check("lint", "prettier --check");
  if (prog === "black" && t.includes("--check")) return check("lint", "black --check");
  if (prog === "isort" && (t.includes("--check") || t.includes("--check-only")))
    return check("lint", "isort --check");
  if (prog === "ruff" && (sub === undefined || sub.startsWith("-") || sub === "."))
    return check("lint", "ruff");
  if (prog === "ruff" && sub === "format" && t.includes("--check"))
    return check("lint", "ruff format --check");

  const subs = SUB[prog];
  if (subs && sub) {
    const cat = subs[sub];
    if (cat) {
      // `zig build test`
      if (prog === "zig" && sub === "build" && t[2] === "test")
        return check("test", "zig build test");
      return check(cat, `${prog} ${sub}`);
    }
  }
  return null;
}

const PROBES = new Set([
  "ls",
  "ll",
  "la",
  "cat",
  "bat",
  "head",
  "tail",
  "less",
  "more",
  "which",
  "where",
  "whereis",
  "type",
  "test",
  "[",
  "[[",
  "find",
  "fd",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "stat",
  "file",
  "wc",
  "pwd",
  "echo",
  "printf",
  "tree",
  "du",
  "df",
  "printenv",
  "whoami",
  "id",
  "uname",
  "hostname",
  "date",
  "sleep",
  "true",
  "false",
  "realpath",
  "readlink",
  "dirname",
  "basename",
  "sort",
  "uniq",
  "cut",
  "tr",
  "jq",
  "yq",
  "diff",
  "cmp",
  "sed",
  "awk",
  "xargs",
  "nl",
  "column",
  "cd",
  "pushd",
  "popd",
  "export",
  "set",
  "source",
  ".",
  "ps",
  "lsof",
  "top",
  "env",
]);
const GIT_PROBES = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "rev-parse",
  "remote",
  "config",
  "ls-files",
  "blame",
  "grep",
  "describe",
  "tag",
  "shortlog",
  "reflog",
  "whatchanged",
  "cat-file",
  "ls-tree",
  "fetch",
]);

function isProbe(t: string[], text: string): boolean {
  const prog = t[0];
  if (!prog) return true;
  if (hasFileRedirect(text)) return false;
  if (t.includes("--version") || t.includes("-V") || (t.length === 2 && t[1] === "-v")) return true;
  if (prog === "sed" && t.some((x) => /^-[a-zA-Z]*i/.test(x) || x === "--in-place")) return false;
  if (prog === "git") return GIT_PROBES.has(t[1] ?? "") || (t[1] === "stash" && t[2] === "list");
  if (prog === "gh") return ["view", "list", "status", "checks", "diff"].includes(t[2] ?? "");
  return PROBES.has(prog);
}

const REDIRECT_RE = /(?:^|[^<>&\d])>{1,2}\s*([^\s;&|<>()]+)/g;
const SCRATCH_PATH_RE =
  /^(?:\/dev\/|&|\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\$TMPDIR|\$\{TMPDIR)/;

function redirectTargets(text: string): string[] {
  const out: string[] = [];
  const stripped = text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '""');
  for (const m of stripped.matchAll(REDIRECT_RE)) {
    const target = m[1]!;
    if (!SCRATCH_PATH_RE.test(target)) out.push(target);
  }
  return out;
}

function hasFileRedirect(text: string): boolean {
  return redirectTargets(text).length > 0;
}

function lastPositional(t: string[]): string | null {
  for (let i = t.length - 1; i > 0; i--) if (!t[i]!.startsWith("-")) return t[i]!;
  return null;
}

/** In-place edits done through the shell (sed -i, redirects, tee, rm, patch …). */
function shellEdit(t: string[], text: string): ShellEdit | null {
  const prog = t[0];
  if (!prog) return null;
  const paths: string[] = [];
  const deletes: string[] = [];
  if (prog === "sed" && t.some((x) => /^-[a-zA-Z]*i/.test(x) || x === "--in-place")) {
    const p = lastPositional(t);
    if (p) paths.push(p);
  } else if (prog === "perl" && t.some((x) => /^-[a-zA-Z]*i/.test(x))) {
    const p = lastPositional(t);
    if (p) paths.push(p);
  } else if (prog === "tee") {
    for (const x of t.slice(1)) if (!x.startsWith("-") && !SCRATCH_PATH_RE.test(x)) paths.push(x);
  } else if (prog === "rm" || prog === "unlink" || (prog === "git" && t[1] === "rm")) {
    for (const x of t.slice(prog === "git" ? 2 : 1)) if (!x.startsWith("-")) deletes.push(x);
  } else if (prog === "mv" || prog === "cp") {
    const p = lastPositional(t);
    if (p && !SCRATCH_PATH_RE.test(p)) paths.push(p);
  } else if (
    (prog === "git" &&
      (t[1] === "apply" || t[1] === "restore" || t[1] === "checkout") &&
      t.length > 2) ||
    prog === "patch" ||
    prog === "apply_patch" ||
    prog === "applypatch"
  ) {
    paths.push("");
  }
  paths.push(...redirectTargets(text));
  if (paths.length === 0 && deletes.length === 0) return null;
  return { paths: [...new Set(paths)], deletes: [...new Set(deletes)] };
}

const POLLING_RE =
  /\b(?:sleep|watch|until|while)\b|\bgh\s+(?:run\s+watch|pr\s+checks)|\bkubectl\s+rollout\s+status|\bwait-for|\bwait_for/;

export function parseCommand(raw: string): ParsedCommand {
  const segments = splitSegments(raw);
  const parts: string[][] = [];
  const meta: { op: Op; pipeIndex: number; pipeLen: number; background: boolean; text: string }[] =
    [];
  for (const seg of segments) {
    const pipes = splitPipes(seg.text);
    pipes.forEach((p, i) => {
      const toks = stripPrefixes(tokenize(p));
      if (toks.length === 0) return;
      parts.push(toks);
      meta.push({
        op: i === 0 ? seg.op : "start",
        pipeIndex: i,
        pipeLen: pipes.length,
        background: seg.background,
        text: p,
      });
    });
  }
  const pipefail = /set\s+-[a-z]*o\s+pipefail|set\s+-o\s+pipefail|PIPESTATUS/.test(raw);

  let checkInfo: CheckInfo | null = null;
  let checkAt = -1;
  parts.forEach((t, i) => {
    const c = classifyCheck(t);
    if (c) {
      checkInfo = c;
      checkAt = i;
    }
  });

  let masked = false;
  let background = false;
  let watch = false;
  if (checkInfo !== null && checkAt >= 0) {
    const m = meta[checkAt]!;
    const t = parts[checkAt]!;
    background = m.background;
    watch =
      t.includes("--watch") ||
      t.includes("--watchAll") ||
      (t[0] === "vitest" && (t[1] === "watch" || t[1] === "dev")) ||
      (t[0] === "tsc" && (t.includes("-w") || t.includes("--watch")));
    if (m.pipeIndex < m.pipeLen - 1 && !pipefail) masked = true;
    // Exit status comes from the last command run: anything after the check joined by
    // `;`, `||` or a newline (or `&& echo`-style trailers that always succeed) hides it.
    for (let j = checkAt + 1; j < parts.length; j++) {
      const mj = meta[j]!;
      if (mj.pipeIndex > 0) continue;
      if (mj.op === ";" || mj.op === "||" || mj.op === "\n") {
        masked = true;
        break;
      }
    }
  }
  if (meta.some((m) => m.background) && checkInfo === null) background = true;

  const probe = parts.length > 0 && parts.every((t, i) => isProbe(t, meta[i]!.text));

  let edit: ShellEdit | null = null;
  parts.forEach((t, i) => {
    const e = shellEdit(t, meta[i]!.text);
    if (!e) return;
    edit = edit ?? { paths: [], deletes: [] };
    edit.paths.push(...e.paths);
    edit.deletes.push(...e.deletes);
  });

  const first = parts.find((t) => t[0] !== "cd") ?? parts[0] ?? [];
  const resolved = checkInfo as CheckInfo | null;
  const family = resolved ? `check:${resolved.category}` : `cmd:${first.slice(0, 2).join(" ")}`;

  return {
    raw,
    parts,
    check: resolved,
    masked,
    background,
    watch,
    probe,
    polling: POLLING_RE.test(raw),
    edit,
    family,
  };
}
