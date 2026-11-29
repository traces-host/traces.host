import type { ToolCallPart } from "@traces-host/format";

/**
 * Sensitive-file suppression: decides from a tool call whether its result shows the
 * contents of a credential file or a secret-printing command. Such results are replaced
 * wholesale with `[REDACTED_FILE_CONTENT: <kind>]` instead of relying on pattern rules.
 */

export interface SensitiveAccess {
  /** Basename (`.env`) or command kind (`env`, `keychain`, ...). */
  kind: string;
  /** "file" when a sensitive path was read; "command" for secret-printing commands. */
  via: "file" | "command";
}

const ENV_EXAMPLE_RE =
  /^\.env\.(?:example|sample|template|dist|defaults|schema|tpl|example\.[\w.-]+)$|^(?:example|sample|template)\.env$/i;

const SENSITIVE_BASENAME_RES: RegExp[] = [
  /^\.env(?:\.[\w.-]+)?$/i,
  /^[\w.-]+\.env$/i,
  /^\.envrc$/i,
  /^\.dev\.vars$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|ppk|gpg|kdbx|keychain|keychain-db|ovpn|p8|der|crt\.key)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519|ecdsa_sk|ed25519_sk)(?:[_-][\w-]+)?$/i,
  /^\.(?:npmrc|pypirc|netrc|git-credentials|pgpass|my\.cnf|boto|s3cfg|dockercfg|vault-token|terraformrc|htpasswd|secrets?|credentials|authinfo(?:\.gpg)?)$/i,
  /^_netrc$/i,
  /^terraform\.rc$/i,
  /^(?:\.?(?:bash|zsh|sh|ksh|python|node_repl|psql|mysql|sqlite|irb|pry|rediscli|lesshst|wget-hsts)_history|\.zhistory|\.zsh_sessions|\.history|fish_history|ConsoleHost_history\.txt)$/i,
  /^(?:credentials(?:\.json|\.toml|\.db|\.yml|\.yaml|\.xml)?|\.credentials\.json)$/i,
  /^(?:[\w.-]*[-_.])?service[-_]?account(?:[-_.][\w.-]*)?\.json$/i,
  /^client_secrets?(?:[-_.][\w.-]*)?\.json$/i,
  /^(?:application_default_credentials\.json|access_tokens\.db|legacy_credentials|adc\.json)$/i,
  /^(?:token|tokens|auth|oauth|oauth2|credentials|secrets?)\.(?:json|ya?ml|toml|txt)$/i,
  /^secrets?\.(?:env|ini|properties|xml|plist)$/i,
  /^(?:master\.key|production\.key|development\.key|secret_key_base)$/i,
  /^terraform\.tfstate(?:\.backup)?$/i,
  /\.tfvars(?:\.json)?$/i,
  /^(?:kubeconfig|[\w.-]+\.kubeconfig)$/i,
  /^(?:known_hosts|authorized_keys|authorized_keys2)$/i,
  /^(?:shadow|gshadow|master\.passwd|sudoers)$/i,
  /^(?:cookies(?:\.sqlite|\.binarycookies)?|login data|login data for account|web data|logins\.json|key[34]\.db|signons\.sqlite|formhistory\.sqlite|cert9\.db)$/i,
  /^wp-config\.php$/i,
  /^\.?keystore\.properties$/i,
  /^local\.properties$/i,
  /^google-services\.json$|^GoogleService-Info\.plist$/i,
];

const SENSITIVE_PATH_RES: RegExp[] = [
  /(?:^|[\\/])\.ssh[\\/](?!.*\.pub$)[^\\/]+$/i,
  /(?:^|[\\/])\.aws[\\/](?:credentials|config|sso[\\/]cache[\\/].+|cli[\\/]cache[\\/].+)$/i,
  /(?:^|[\\/])\.docker[\\/]config\.json$/i,
  /(?:^|[\\/])\.kube[\\/]config$/i,
  /(?:^|[\\/])\.config[\\/]gh[\\/]hosts\.ya?ml$/i,
  /(?:^|[\\/])\.config[\\/]hub$/i,
  /(?:^|[\\/])\.config[\\/]gcloud[\\/].+\.(?:json|db)$/i,
  /(?:^|[\\/])\.azure[\\/](?:accessTokens\.json|msal_token_cache\.(?:json|bin)|azureProfile\.json)$/i,
  /(?:^|[\\/])\.cargo[\\/]credentials(?:\.toml)?$/i,
  /(?:^|[\\/])\.gem[\\/]credentials$/i,
  /(?:^|[\\/])\.composer[\\/]auth\.json$|(?:^|[\\/])composer[\\/]auth\.json$/i,
  /(?:^|[\\/])\.(?:codex|claude|gemini|opencode|pi)[\\/](?:auth|\.credentials|credentials|oauth_creds|google_accounts)\.json$/i,
  /(?:^|[\\/])\.config[\\/](?:op|1password|bitwarden|doppler|railway|vercel|netlify|heroku|stripe|supabase|fly)[\\/].+$/i,
  /(?:^|[\\/])\.(?:vercel|netlify|railway|fly|supabase)[\\/](?:auth|config|token)[\w.-]*$/i,
  /(?:^|[\\/])(?:etc)[\\/](?:passwd|shadow|gshadow|sudoers|master\.passwd)$/i,
  /[\\/]Library[\\/]Keychains[\\/]/i,
  /[\\/](?:Google[\\/]Chrome|Chromium|BraveSoftware|Microsoft[\\/]Edge|Vivaldi|Opera[^\\/]*|Arc[\\/]User Data|Firefox[\\/]Profiles|Mozilla[\\/]Firefox|Safari)[\\/].*(?:Cookies|Login Data|Web Data|History|\.sqlite|logins\.json|key\d\.db|Bookmarks|Preferences)$/i,
  /(?:^|[\\/])\.password-store[\\/]/i,
  /(?:^|[\\/])\.gnupg[\\/](?:private-keys|secring|trustdb|pubring)/i,
  /(?:^|[\\/])proc[\\/](?:self|\d+)[\\/]environ$/i,
];

/** Returns the display kind (basename) if `p` is a sensitive file, else null. */
export function sensitivePathKind(p: string): string | null {
  const path = p
    .trim()
    .replace(/^["'`]|["'`]$/g, "")
    .replace(/^file:\/\//, "");
  if (!path || path.length > 1024) return null;
  const base = path.split(/[\\/]/).pop() ?? path;
  if (!base) return null;
  if (ENV_EXAMPLE_RE.test(base)) return null;
  if (/\.pub$/i.test(base)) return null;
  for (const re of SENSITIVE_BASENAME_RES) if (re.test(base)) return base;
  for (const re of SENSITIVE_PATH_RES) if (re.test(path)) return base;
  return null;
}

/** Glob/search patterns that target sensitive files (`.env*`, `**\/*.pem`). */
function sensitiveGlob(g: string): string | null {
  const t = g.trim();
  if (/(?:^|[\\/*])\.env(?:\*|\.\*|$|\.(?!example|sample|template)[\w.*-]+)/i.test(t))
    return ".env";
  if (/\*\.(?:pem|key|p12|pfx|ppk|tfvars|tfstate)\b/i.test(t)) return t.split(/[\\/]/).pop() ?? t;
  if (
    /(?:^|[\\/*])(?:id_rsa|id_ed25519|\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials\.json)\b/i.test(
      t,
    )
  )
    return t.split(/[\\/]/).pop() ?? t;
  return null;
}

// ---------------------------------------------------------------------------
// Shell commands
// ---------------------------------------------------------------------------

interface CommandRule {
  re: RegExp;
  kind: string;
}

/** Commands that print secrets regardless of files. Matched per pipeline segment. */
const SECRET_COMMANDS: CommandRule[] = [
  {
    re: /^(?:env|printenv|set|export|export\s+-p|declare\s+-[a-z]*x[a-z]*|declare\s+-p|typeset\s+-x|compgen\s+-[ev]|Get-ChildItem\s+env:|gci\s+env:|dir\s+env:|ls\s+env:)\s*$/i,
    kind: "env",
  },
  { re: /^printenv\b/i, kind: "env" },
  { re: /^env\s+(?:-0\s*)?$/i, kind: "env" },
  { re: /\$env:[A-Za-z_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH)/i, kind: "env" },
  {
    re: /^(?:echo|printf)\b.*\$\{?[A-Za-z_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD_|AUTH|CREDENTIALS?|DSN|DATABASE_URL|CONNECTION_STRING)\b/i,
    kind: "env",
  },
  { re: /\bcat\s+\/proc\/(?:self|\d+)\/environ\b/i, kind: "env" },
  { re: /\bdocker\s+(?:exec|run)\b.*\s(?:env|printenv)\s*$/i, kind: "env" },
  { re: /^history\b/i, kind: "shell-history" },
  { re: /\bfc\s+-l\b/i, kind: "shell-history" },
  {
    re: /\bsecurity\s+(?:find-(?:generic|internet|certificate)-password|dump-keychain|export|find-key)\b/i,
    kind: "keychain",
  },
  { re: /\bsecret-tool\s+lookup\b|\bkeyring\s+get\b|\bcmdkey\s+\/list\b/i, kind: "keychain" },
  {
    re: /\baws\s+(?:configure\s+(?:get|export-credentials|list)|sts\s+(?:get-session-token|assume-role\S*|get-federation-token)|ecr\s+get-login-password|sso\s+get-role-credentials|secretsmanager\s+get-secret-value|ssm\s+get-parameters?\b.*--with-decryption|iam\s+create-access-key)\b/i,
    kind: "aws-credentials",
  },
  { re: /\bgh\s+auth\s+(?:token|status\b.*(?:-t\b|--show-token))/i, kind: "gh-token" },
  {
    re: /\bgcloud\s+(?:auth\s+(?:print-access-token|print-identity-token|application-default\s+print-access-token)|config\s+config-helper|secrets\s+versions\s+access)\b/i,
    kind: "gcloud-token",
  },
  {
    re: /\baz\s+(?:account\s+get-access-token|keyvault\s+secret\s+show|storage\s+account\s+keys\s+list)\b/i,
    kind: "azure-token",
  },
  {
    re: /\bkubectl\s+(?:config\s+view\b.*--raw|get\s+secrets?\b.*-o\s*=?\s*(?:json|yaml|jsonpath|go-template)|describe\s+secrets?\b)/i,
    kind: "kube-secret",
  },
  { re: /\bheroku\s+(?:auth:token|config(?::get)?)\b/i, kind: "heroku-config" },
  { re: /\bvercel\s+env\s+pull\b/i, kind: "vercel-env" },
  { re: /\bnetlify\s+env:(?:list|get)\b/i, kind: "netlify-env" },
  { re: /\brailway\s+(?:variables|vars)\b(?!.*--set)/i, kind: "railway-variables" },
  {
    re: /\bdoppler\s+(?:secrets(?:\s+(?:get|download))?|run\b.*printenv)\b/i,
    kind: "doppler-secrets",
  },
  { re: /\bop\s+(?:read|item\s+get|inject|signin\b.*--raw)\b/i, kind: "1password" },
  {
    re: /\b(?:bw\s+get|lpass\s+show|pass\s+show|gopass\s+show|keepassxc-cli\s+show)\b/i,
    kind: "password-manager",
  },
  { re: /\bvault\s+(?:kv\s+get|read|token\s+(?:lookup|create)|login)\b/i, kind: "vault" },
  { re: /\bsupabase\s+(?:status|projects\s+api-keys)\b/i, kind: "supabase-keys" },
  {
    re: /\bfirebase\s+(?:login:ci|functions:config:get|apps:sdkconfig)\b/i,
    kind: "firebase-config",
  },
  { re: /\bnpm\s+(?:token\s+(?:list|create)|config\s+(?:get|list|ls)\b)/i, kind: "npm-config" },
  {
    re: /\bgit\s+credential(?:-[\w-]+)?\s+(?:fill|get)\b|\bgit\s+config\b.*\bcredential\b/i,
    kind: "git-credentials",
  },
  { re: /\bwrangler\s+secret\s+(?:list|get)\b/i, kind: "wrangler-secrets" },
  { re: /\bstripe\s+config\s+--list\b/i, kind: "stripe-config" },
  {
    re: /\bssh-keygen\b.*\s-y\b|\bopenssl\s+(?:rsa|pkey|ec|pkcs12)\b(?!.*-pubout)/i,
    kind: "private-key",
  },
];

/** Programs whose output does not include the contents of their file arguments. */
const NON_READERS = new Set([
  "ls",
  "ll",
  "la",
  "rm",
  "mv",
  "touch",
  "chmod",
  "chown",
  "chgrp",
  "mkdir",
  "rmdir",
  "stat",
  "file",
  "test",
  "[",
  "wc",
  "du",
  "realpath",
  "readlink",
  "dirname",
  "basename",
  "which",
  "whereis",
  "ln",
  "mkfifo",
  "shred",
  "unlink",
  "code",
  "open",
  "xdg-open",
  "trash",
]);
const GIT_READING_SUBCOMMANDS =
  /^git\s+(?:-C\s+\S+\s+)?(?:diff|show|log\s+.*-p|log\s+.*--patch|blame|cat-file|grep|stash\s+show)\b/i;

/** Splits a shell command into pipeline/list segments (quotes respected, roughly). */
export function splitShellSegments(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (q) {
      cur += c;
      if (c === q) q = null;
      else if (c === "\\" && q === '"') cur += cmd[++i] ?? "";
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      cur += c;
      continue;
    }
    if (c === "\\") {
      cur += c + (cmd[++i] ?? "");
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === "|&") {
      out.push(cur);
      cur = "";
      i++;
      continue;
    }
    if (c === "|" || c === ";" || c === "\n" || c === "&" || c === "(" || c === ")" || c === "`") {
      out.push(cur);
      cur = "";
      continue;
    }
    if (two === "$(") {
      out.push(cur);
      cur = "";
      i++;
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function shellWords(seg: string): string[] {
  const words: string[] = [];
  for (const m of seg.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g))
    words.push(m[1] ?? m[2] ?? m[3] ?? "");
  return words;
}

const PREFIX_WORDS = new Set([
  "sudo",
  "command",
  "exec",
  "time",
  "nohup",
  "nice",
  "builtin",
  "noglob",
  "doas",
  "env",
  "xargs",
  "watch",
]);

/** Classifies one shell command string. */
export function classifyShellCommand(cmd: string): SensitiveAccess | null {
  if (!cmd || cmd.length > 20_000) return null;
  for (const seg of splitShellSegments(cmd)) {
    // Interpreter wrappers: bash -lc "cat .env"
    const wrapped =
      /^(?:\S*\/)?(?:ba|z|da|k|fi)?sh\s+(?:-[a-z]+\s+)*-[a-z]*c\s+(["'])([\s\S]*)\1\s*$/.exec(seg);
    if (wrapped) {
      const inner = classifyShellCommand(wrapped[2]!);
      if (inner) return inner;
      continue;
    }
    for (const r of SECRET_COMMANDS) if (r.re.test(seg)) return { kind: r.kind, via: "command" };
    const words = shellWords(seg);
    let i = 0;
    while (
      i < words.length &&
      (PREFIX_WORDS.has(words[i]!) ||
        /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) ||
        (words[i - 1] === "sudo" && words[i]!.startsWith("-")))
    )
      i++;
    const prog = (words[i] ?? "").split("/").pop() ?? "";
    if (!prog) continue;
    if (prog === "git") {
      const sub = words.slice(i).join(" ");
      // `git show HEAD:.env` style object paths.
      if (/^git\s+(?:-C\s+\S+\s+)?(?:show|cat-file)\b/.test(sub)) {
        for (const w of words.slice(i + 1)) {
          const m = /^[^-][^:\s]*:(.+)$/.exec(w);
          const kind = m ? sensitivePathKind(m[1]!) : null;
          if (kind) return { kind, via: "file" };
        }
      }
      if (!GIT_READING_SUBCOMMANDS.test(sub)) continue;
    }
    if (NON_READERS.has(prog)) continue;
    let redirectOut = false;
    for (let j = i + 1; j < words.length; j++) {
      const w = words[j]!;
      if (/^\d?>>?$|^&>$/.test(w)) {
        redirectOut = true;
        continue;
      }
      if (redirectOut) {
        redirectOut = false;
        continue; // writing to a file shows nothing
      }
      if (/^\d?>>?\S/.test(w)) continue;
      const candidate = w.replace(/^<+/, "").replace(/^--?[\w-]+=/, "");
      if (candidate.startsWith("-") && !candidate.includes("/")) continue;
      const kind =
        sensitivePathKind(candidate) ?? (/[*?]/.test(candidate) ? sensitiveGlob(candidate) : null);
      if (kind) return { kind, via: "file" };
    }
    // Input redirection without spaces: `mysql < .env`
    const inRedirect = /<\s*(\S+)/.exec(seg);
    if (inRedirect) {
      const kind = sensitivePathKind(inRedirect[1]!);
      if (kind) return { kind, via: "file" };
    }
  }
  return null;
}

const PATH_KEYS = new Set([
  "path",
  "file_path",
  "filepath",
  "filePath",
  "file",
  "filename",
  "fileName",
  "target_file",
  "notebook_path",
  "absolute_path",
  "uri",
  "source",
  "src",
]);
const LIST_PATH_KEYS = new Set(["paths", "files", "file_paths", "filePaths"]);
const GLOB_KEYS = new Set([
  "glob",
  "pattern",
  "include",
  "includes",
  "file_pattern",
  "filePattern",
]);
const COMMAND_KEYS = new Set(["command", "cmd", "script", "commands", "shell_command"]);
const PATCH_FILE_RE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

/** Classifies a tool call: does its result expose a sensitive file or secret command? */
export function classifyToolCall(call: ToolCallPart): SensitiveAccess | null {
  const args = call.arguments ?? {};
  for (const [k, v] of Object.entries(args)) {
    if (PATH_KEYS.has(k) && typeof v === "string") {
      const kind = sensitivePathKind(v);
      if (kind) return { kind, via: "file" };
    }
    if (LIST_PATH_KEYS.has(k) && Array.isArray(v)) {
      for (const x of v) {
        if (typeof x !== "string") continue;
        const kind = sensitivePathKind(x);
        if (kind) return { kind, via: "file" };
      }
    }
    if (
      GLOB_KEYS.has(k) &&
      typeof v === "string" &&
      (call.kind === "search" || call.kind === "read")
    ) {
      const kind = sensitiveGlob(v) ?? (call.kind === "read" ? sensitivePathKind(v) : null);
      if (kind) return { kind, via: "file" };
    }
  }
  const commands: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (COMMAND_KEYS.has(k)) {
      if (typeof v === "string") commands.push(v);
      else if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
        const arr = v as string[];
        // ["bash","-lc","cat .env"] -> the script; otherwise argv joined.
        const shIdx = arr.findIndex((x) => /^-[a-z]*c$/.test(x));
        commands.push(
          shIdx >= 0 && arr[shIdx + 1]
            ? arr[shIdx + 1]!
            : arr.map((x) => (/\s/.test(x) ? `'${x}'` : x)).join(" "),
        );
      }
    }
  }
  if (call.kind === "shell" && typeof args.input === "string") commands.push(args.input);
  for (const c of commands) {
    const r = classifyShellCommand(c);
    if (r) return r;
  }
  // apply_patch style edits touching sensitive files.
  const patch =
    typeof args.input === "string"
      ? args.input
      : typeof args.patch === "string"
        ? args.patch
        : null;
  if (patch) {
    for (const m of patch.matchAll(PATCH_FILE_RE)) {
      const kind = sensitivePathKind(m[1]!.trim());
      if (kind) return { kind, via: "file" };
    }
  }
  return null;
}

const CONTENT_ARG_RE =
  /(?:^|\.)(?:content|contents|new_string|old_string|new_str|old_str|file_text|text|patch|input|insert_text|replacement|code|data|body)(?:\[\d+\])?$/;

/** For write/edit calls to sensitive files: arg paths whose value is file content. */
export function isSensitiveContentArg(
  call: ToolCallPart,
  argPath: string | undefined,
  access: SensitiveAccess,
): boolean {
  if (access.via !== "file" || !argPath) return false;
  if (call.kind === "shell") return false;
  return CONTENT_ARG_RE.test(argPath) || /^edits\[\d+\]\./.test(argPath);
}

/** Sanitizes a kind for display inside the placeholder. */
export function placeholderKind(kind: string): string {
  const k = kind
    .replace(/[\]\n\r[]/g, "")
    .trim()
    .slice(0, 60);
  return k || "file";
}
