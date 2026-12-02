import type { RedactionCategory } from "@traces-host/format";

/**
 * traces.host's own secret rules, layered on top of the betterleaks pack. They focus on
 * credentials that show up in coding-agent sessions (LLM keys, platform tokens, shell
 * commands, HTTP headers, URLs, .env files, key material).
 */
export interface CustomRule {
  id: string;
  /** Placeholder label (without the [REDACTED_ prefix). May be refined by labelFor. */
  label: string;
  category: RedactionCategory;
  /** Pattern without the g flag. Capture groups: the first non-empty one is the secret unless `group` is set. */
  pattern: RegExp;
  /** Lowercase keywords for prefiltering (any must occur). Empty = always run. */
  keywords: string[];
  confidence: "high" | "medium" | "low";
  /** Capture group(s) holding the secret; with a list, the first non-empty one. */
  group?: number | number[];
  minEntropy?: number;
  /** Skip values that look like references/placeholders (default true). */
  skipPlaceholders?: boolean;
  /** Extra validation; return false to discard. */
  validate?: (secret: string, match: RegExpExecArray, text: string) => boolean;
  /** Refines the label from the match (e.g. env key name). */
  labelFor?: (match: RegExpExecArray) => string;
  specificity?: number;
}

const ENV_SECRET_KEY =
  "[A-Z][A-Z0-9_]*?(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PWD|API_?KEY|APIKEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH|CREDENTIALS?|DSN|SALT|SIGNING_?KEY|ENCRYPTION_?KEY|MASTER_?KEY|WEBHOOK(?:_URL)?|SESSION_?KEY|_KEY)[A-Z0-9_]*";
const ENV_KEY_EXCLUDE =
  /(?:_FILE|_PATH|_DIR|_LENGTH|_LEN|_TTL|_EXPIRY|_EXPIRES(?:_IN)?|_EXPIRATION|_NAME|_ENABLED|_HEADER|_ALGORITHM|_ALG|_TYPE|_PREFIX|_REGION|_VERSION|_URL_BASE|_MODE|_SIZE|_COUNT|_TIMEOUT|_LIMIT|_ENDPOINT|_HOST|_PORT|_ISSUER|_AUDIENCE|_SCOPES?|_FORMAT|_FIELD|_PARAM|_ENV|_ID)$/;

function envLabel(key: string): string {
  if (/PASS|PWD/.test(key)) return "SECRET_PASSWORD";
  if (/TOKEN/.test(key)) return "SECRET_TOKEN";
  if (/PRIVATE/.test(key)) return "SECRET_PRIVATE_KEY";
  if (/DSN|WEBHOOK/.test(key)) return "SECRET_URL";
  return "SECRET_KEY";
}

const QUERY_SECRET_PARAMS =
  "X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|X-Goog-Credential|AWSAccessKeyId|Key-Pair-Id|Signature|sig|Policy|token|access_token|id_token|refresh_token|auth_token|api_key|apikey|api-key|key|client_secret|code|password|passwd|secret|auth|jwt|session|sessionid|session_id|sid|private_token|sv_token";
const SHORT_QUERY_PARAMS = new Set([
  "key",
  "code",
  "auth",
  "session",
  "sid",
  "token",
  "policy",
  "secret",
]);

const SIMPLE_TOKENS: [string, string, string, string[]][] = [
  // id, label, pattern source, keywords
  [
    "anthropic-key",
    "SECRET_ANTHROPIC_KEY",
    "\\bsk-ant-[a-z]{2,8}\\d{0,3}-[A-Za-z0-9_-]{20,}",
    ["sk-ant-"],
  ],
  [
    "openai-project-key",
    "SECRET_OPENAI_KEY",
    "\\bsk-(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{20,}",
    ["sk-proj-", "sk-svcacct-", "sk-admin-", "sk-none-"],
  ],
  [
    "openai-legacy-key",
    "SECRET_OPENAI_KEY",
    "\\bsk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}\\b",
    ["t3blbkfj"],
  ],
  ["openrouter-key", "SECRET_OPENROUTER_KEY", "\\bsk-or-v1-[a-f0-9]{64}\\b", ["sk-or-"]],
  ["groq-key", "SECRET_GROQ_KEY", "\\bgsk_[A-Za-z0-9]{40,60}\\b", ["gsk_"]],
  ["xai-key", "SECRET_XAI_KEY", "\\bxai-[A-Za-z0-9]{60,100}\\b", ["xai-"]],
  [
    "google-api-key",
    "SECRET_GOOGLE_API_KEY",
    "\\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])",
    ["aiza"],
  ],
  [
    "google-oauth-secret",
    "SECRET_GOOGLE_OAUTH_SECRET",
    "\\bGOCSPX-[A-Za-z0-9_-]{28}\\b",
    ["gocspx-"],
  ],
  [
    "google-oauth-access-token",
    "SECRET_GOOGLE_ACCESS_TOKEN",
    "\\bya29\\.[A-Za-z0-9_-]{50,}",
    ["ya29."],
  ],
  [
    "google-refresh-token",
    "SECRET_GOOGLE_REFRESH_TOKEN",
    "(?<![A-Za-z0-9])1//0[A-Za-z0-9_-]{40,}",
    ["1//0"],
  ],
  [
    "stripe-clerk-secret-key",
    "SECRET_KEY",
    "\\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}\\b",
    ["sk_live_", "sk_test_", "rk_live_", "rk_test_"],
  ],
  [
    "vercel-token",
    "SECRET_VERCEL_TOKEN",
    "\\bvc[pikar]_[A-Za-z0-9]{24,}\\b",
    ["vcp_", "vci_", "vck_", "vca_", "vcr_"],
  ],
  ["supabase-access-token", "SECRET_SUPABASE_TOKEN", "\\bsbp_(?:v0_)?[a-f0-9]{40}\\b", ["sbp_"]],
  ["supabase-secret-key", "SECRET_SUPABASE_KEY", "\\bsb_secret_[A-Za-z0-9_-]{20,}", ["sb_secret_"]],
  [
    "firebase-fcm-key",
    "SECRET_FIREBASE_KEY",
    "\\bAAAA[A-Za-z0-9_-]{7}:APA91b[A-Za-z0-9_-]{100,}",
    ["apa91b"],
  ],
  [
    "github-token",
    "SECRET_GITHUB_TOKEN",
    "\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}\\b",
    ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"],
  ],
  [
    "github-fine-grained-pat",
    "SECRET_GITHUB_TOKEN",
    "\\bgithub_pat_[A-Za-z0-9_]{60,255}\\b",
    ["github_pat_"],
  ],
  [
    "gitlab-token",
    "SECRET_GITLAB_TOKEN",
    "\\bgl(?:pat|dt|ptt|rt|cbt|oas|soat|ffct|agent|imt|ft)-[A-Za-z0-9_-]{20,}",
    [
      "glpat-",
      "gldt-",
      "glptt-",
      "glrt-",
      "glcbt-",
      "gloas-",
      "glsoat-",
      "glffct-",
      "glagent-",
      "glimt-",
      "glft-",
    ],
  ],
  [
    "aws-access-key-id",
    "SECRET_AWS_ACCESS_KEY",
    "\\b(?:AKIA|ASIA|ABIA|ACCA|A3T[A-Z0-9])[A-Z0-9]{16}\\b",
    ["akia", "asia", "abia", "acca", "a3t"],
  ],
  ["huggingface-token", "SECRET_HUGGINGFACE_TOKEN", "\\bhf_[A-Za-z0-9]{34,}\\b", ["hf_"]],
  ["replicate-token", "SECRET_REPLICATE_TOKEN", "\\br8_[A-Za-z0-9]{37}\\b", ["r8_"]],
  [
    "linear-key",
    "SECRET_LINEAR_KEY",
    "\\blin_(?:api|oauth)_[A-Za-z0-9]{40}\\b",
    ["lin_api_", "lin_oauth_"],
  ],
  [
    "notion-token",
    "SECRET_NOTION_TOKEN",
    "\\b(?:secret_[A-Za-z0-9]{43}|ntn_[A-Za-z0-9]{40,})\\b",
    ["secret_", "ntn_"],
  ],
  [
    "digitalocean-token",
    "SECRET_DIGITALOCEAN_TOKEN",
    "\\bdo[por]_v1_[a-f0-9]{64}\\b",
    ["dop_v1_", "doo_v1_", "dor_v1_"],
  ],
  [
    "doppler-token",
    "SECRET_DOPPLER_TOKEN",
    "\\bdp\\.(?:st|pt|ct|sa|scim|audit)\\.[A-Za-z0-9_.-]{40,}",
    ["dp."],
  ],
  [
    "shopify-token",
    "SECRET_SHOPIFY_TOKEN",
    "\\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}\\b",
    ["shpat_", "shpca_", "shppa_", "shpss_"],
  ],
  [
    "slack-token",
    "SECRET_SLACK_TOKEN",
    "\\bxox[abposre]-[0-9A-Za-z-]{10,}",
    ["xoxa-", "xoxb-", "xoxp-", "xoxo-", "xoxs-", "xoxr-", "xoxe-"],
  ],
  [
    "slack-webhook",
    "SECRET_WEBHOOK_URL",
    "https://hooks\\.slack\\.com/(?:services|workflows|triggers)/[A-Za-z0-9/_-]{20,}",
    ["hooks.slack.com"],
  ],
  [
    "discord-webhook",
    "SECRET_WEBHOOK_URL",
    "https://(?:ptb\\.|canary\\.)?discord(?:app)?\\.com/api/webhooks/\\d+/[A-Za-z0-9_-]{50,}",
    ["discord"],
  ],
  [
    "sendgrid-key",
    "SECRET_SENDGRID_KEY",
    "\\bSG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}\\b",
    ["sg."],
  ],
  ["mailgun-key", "SECRET_MAILGUN_KEY", "\\bkey-[0-9a-f]{32}\\b", ["key-"]],
  ["twilio-api-key", "SECRET_TWILIO_KEY", "\\bSK[0-9a-f]{32}\\b", ["sk"]],
  ["telegram-bot-token", "SECRET_TELEGRAM_TOKEN", "\\b\\d{8,10}:AA[A-Za-z0-9_-]{33}\\b", [":aa"]],
  ["age-secret-key", "SECRET_AGE_KEY", "\\bAGE-SECRET-KEY-1[0-9A-Z]{58}\\b", ["age-secret-key-"]],
  ["npm-token", "SECRET_NPM_TOKEN", "\\bnpm_[A-Za-z0-9]{36}\\b", ["npm_"]],
  ["pypi-token", "SECRET_PYPI_TOKEN", "\\bpypi-[A-Za-z0-9_-]{50,}", ["pypi-"]],
  [
    "jwt",
    "SECRET_JWT",
    "\\beyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]*",
    ["eyj"],
  ],
  [
    "pem-private-key",
    "SECRET_PRIVATE_KEY",
    "-----BEGIN[ A-Z0-9]*PRIVATE KEY(?: BLOCK)?-----[\\s\\S]*?(?:-----END[ A-Z0-9]*PRIVATE KEY(?: BLOCK)?-----|$)",
    ["private key"],
  ],
  [
    "putty-private-key",
    "SECRET_PRIVATE_KEY",
    "PuTTY-User-Key-File-\\d+:[\\s\\S]*?(?:Private-MAC: ?[0-9a-fA-F]+|$)",
    ["putty-user-key-file"],
  ],
  [
    "der-private-key",
    "SECRET_PRIVATE_KEY",
    "\\bMII[A-Za-z0-9+/]{1,3}IBA[A-Za-z0-9+/]{60,}={0,2}|\\bMHcCAQEE[A-Za-z0-9+/]{40,}={0,2}",
    ["mii", "mhccaqee"],
  ],
];

const simple: CustomRule[] = SIMPLE_TOKENS.map(([id, label, src, keywords]) => ({
  id,
  label,
  category: "secret",
  pattern: new RegExp(src),
  keywords,
  confidence: "high",
  specificity: 10,
}));

// Keyword-sensitive refinements for tokens that are otherwise generic-looking.
for (const r of simple) {
  if (r.id === "twilio-api-key" || r.id === "mailgun-key") r.minEntropy = 3;
  if (r.id === "notion-token") r.minEntropy = 3.5;
}

export const CUSTOM_RULES: CustomRule[] = [
  ...simple,
  {
    id: "generic-sk-key",
    label: "SECRET_API_KEY",
    category: "secret",
    pattern: /\bsk-[A-Za-z0-9]{32,}\b/,
    keywords: ["sk-"],
    confidence: "high",
    minEntropy: 3.5,
  },
  {
    id: "publishable-key",
    label: "SECRET_PUBLISHABLE_KEY",
    category: "secret",
    pattern: /\b(?:pk_(?:live|test)_[A-Za-z0-9]{20,}|sb_publishable_[A-Za-z0-9_-]{20,})\b/,
    keywords: ["pk_live_", "pk_test_", "sb_publishable_"],
    confidence: "medium",
  },
  {
    id: "railway-token",
    label: "SECRET_RAILWAY_TOKEN",
    category: "secret",
    pattern:
      /RAILWAY_(?:API_|PROJECT_)?TOKEN["']?[ \t]*[=:][ \t]*["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
    keywords: ["railway"],
    confidence: "high",
  },
  {
    id: "vercel-token-assignment",
    label: "SECRET_VERCEL_TOKEN",
    category: "secret",
    pattern: /VERCEL_(?:API_|ACCESS_)?TOKEN["']?[ \t]*[=:][ \t]*["']?([A-Za-z0-9]{24,})/i,
    keywords: ["vercel_"],
    confidence: "high",
  },
  {
    id: "aws-secret-key-assignment",
    label: "SECRET_AWS_SECRET_KEY",
    category: "secret",
    pattern:
      /(?:aws_?secret_?access_?key|secret_?access_?key|aws_?session_?token)["']?[ \t]*[=:][ \t]*["']?([A-Za-z0-9/+=]{16,})/i,
    keywords: [
      "secret_access_key",
      "secretaccesskey",
      "aws_session_token",
      "awssessiontoken",
      "secret-access-key",
    ],
    confidence: "high",
  },
  {
    id: "azure-connection-key",
    label: "SECRET_AZURE_KEY",
    category: "secret",
    pattern: /(?:AccountKey|SharedAccessKey|SharedAccessSignature)=([A-Za-z0-9+/=%]{20,})/i,
    keywords: ["accountkey", "sharedaccesskey", "sharedaccesssignature"],
    confidence: "high",
  },
  {
    id: "db-connection-password",
    label: "SECRET_DB_PASSWORD",
    category: "url_secret",
    pattern:
      /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver|clickhouse|cockroachdb|couchdb|neo4j(?:\+s)?|bolt|nats|memcached?|jdbc:[a-z]+|oracle|snowflake|libsql|cassandra)(?:\+[a-z0-9]+)?:\/\/[^\s:/@'"`<>]*:([^\s/@'"`<>]+)@/i,
    keywords: ["://"],
    confidence: "high",
  },
  {
    id: "url-userinfo-password",
    label: "SECRET_URL_PASSWORD",
    category: "url_secret",
    pattern: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@'"`<>]{1,128}:([^\s/@'"`<>]{1,256})@[A-Za-z0-9[]/,
    keywords: ["://"],
    confidence: "high",
  },
  {
    id: "url-token-userinfo",
    label: "SECRET_URL_TOKEN",
    category: "url_secret",
    pattern: /\bhttps?:\/\/([A-Za-z0-9_-]{20,})@[A-Za-z0-9]/,
    keywords: ["://"],
    confidence: "high",
    minEntropy: 3.3,
  },
  {
    id: "authorization-header",
    label: "SECRET_AUTH_HEADER",
    category: "secret",
    pattern:
      /(?:^|[\s"'{,([\\-])(?:Proxy-)?Authorization\\?["']?[ \t]*[:=][ \t]*\\?["']?((?:(?:Bearer|Basic|Token|Digest|Bot|ApiKey|Api-Key|SSWS|Negotiate|NTLM|OAuth|JWT|Key|AWS4-HMAC-SHA256|GoogleLogin)\s+)?[^\s"'\\]{6,}(?:[ ,]+[A-Za-z]+=[^\s"'\\,]+)*)/i,
    keywords: ["authorization"],
    confidence: "high",
    validate: (secret) =>
      !/^(?:Bearer|Basic|Token)\s+(?:\$|<|\{\{|\[REDACTED_[A-Z0-9_]+_\d+\]$)/i.test(secret) &&
      !/^(?:Bearer|Basic|Token)$/i.test(secret),
  },
  {
    id: "api-key-header",
    label: "SECRET_API_KEY",
    category: "secret",
    pattern:
      /(?:^|[\s"'{,([\\-])(?:x-api-key|api-key|apikey|x-auth-token|x-access-token|x-goog-api-key|x-functions-key|ocp-apim-subscription-key|x-amz-security-token|private-token|x-vault-token|x-shopify-access-token|x-figma-token|x-gitlab-token|x-csrf-token|x-xsrf-token|x-session-token|x-api-token|anthropic-api-key|openai-api-key)\\?["']?[ \t]*:[ \t]*\\?["']?([^\s"'\\,;]{8,})/i,
    keywords: ["api-key", "apikey", "-token", "functions-key", "subscription-key"],
    confidence: "high",
  },
  {
    id: "cookie-header",
    label: "SECRET_COOKIE",
    category: "secret",
    pattern: /(?:^|[\s"'{,([\\-])(?:Set-)?Cookie\\?["']?[ \t]*:[ \t]*\\?["']?([^\r\n"'\\]{8,})/i,
    keywords: ["cookie"],
    confidence: "high",
    validate: (secret) => /=/.test(secret) && !/^\s*(?:\$|<|\{\{)/.test(secret),
  },
  {
    id: "curl-cookie-arg",
    label: "SECRET_COOKIE",
    category: "secret",
    pattern: /\s(?:-b|--cookie)\s+(?:"([^"\r\n]{6,})"|'([^'\r\n]{6,})'|([^\s"']{6,}))/,
    keywords: ["-b ", "--cookie"],
    confidence: "high",
    validate: (secret, m, text) =>
      /=/.test(secret) && /\bcurl\b/.test(text.slice(Math.max(0, m.index - 400), m.index + 1)),
  },
  {
    id: "url-secret-param",
    label: "SECRET_URL_PARAM",
    category: "url_secret",
    pattern: new RegExp(`[?&](${QUERY_SECRET_PARAMS})=([^&\\s#"'<>\\\\)\\]]{6,})`, "i"),
    keywords: [
      "x-amz-",
      "x-goog-",
      "sig=",
      "signature=",
      "token=",
      "key=",
      "secret=",
      "code=",
      "password=",
      "passwd=",
      "auth=",
      "jwt=",
      "session",
      "sid=",
      "awsaccesskeyid",
      "policy=",
      "key-pair-id",
    ],
    confidence: "high",
    group: 2,
    labelFor: (m) =>
      /signature|^sig$|credential|policy|key-pair/i.test(m[1]!)
        ? "SECRET_URL_SIGNATURE"
        : "SECRET_URL_PARAM",
    validate: (secret, m) => {
      const name = m[1]!.toLowerCase();
      if (SHORT_QUERY_PARAMS.has(name))
        return secret.length >= 12 && /\d/.test(secret) && /[A-Za-z]/.test(secret);
      return true;
    },
  },
  {
    id: "env-secret-assignment",
    label: "SECRET_KEY",
    category: "secret",
    pattern: new RegExp(
      `(?:^|[\\s;'"(\`])(?:export\\s+|set\\s+|setx\\s+|\\$env:)?(${ENV_SECRET_KEY})[ \\t]*[=:][ \\t]*(?:"([^"\\r\\n]{3,})"|'([^'\\r\\n]{3,})'|([^\\s"'#;,\`)]{3,}))`,
    ),
    keywords: [
      "secret",
      "token",
      "password",
      "passwd",
      "passphrase",
      "pwd",
      "key",
      "auth",
      "credential",
      "dsn",
      "salt",
      "webhook",
    ],
    confidence: "high",
    group: [2, 3, 4],
    validate: (secret, m) => {
      const key = m[1]!;
      if (ENV_KEY_EXCLUDE.test(key)) return false;
      if (/^\d{1,7}$/.test(secret)) return false;
      if (/^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)(?::\d+)?\/?$/.test(secret)) return false;
      return true;
    },
    labelFor: (m) => envLabel(m[1]!),
  },
  {
    id: "json-credential-field",
    label: "SECRET_PASSWORD",
    category: "secret",
    pattern:
      /\\?"(password|passwd|pwd|client_secret|clientSecret|private_key|privateKey|refresh_token|refreshToken|access_token|accessToken|secret_key|secretKey|api_key|apiKey|auth_token|authToken|secret)\\?"\s*:\s*\\?"((?:[^"\\]|\\.){4,})\\?"/,
    keywords: ["pass", "pwd", "secret", "private", "token", "api"],
    confidence: "high",
    group: 2,
    labelFor: (m) =>
      /pass|pwd/i.test(m[1]!)
        ? "SECRET_PASSWORD"
        : /token/i.test(m[1]!)
          ? "SECRET_TOKEN"
          : "SECRET_KEY",
    validate: (secret) => !/^\s*$/.test(secret),
  },
  {
    id: "cli-secret-arg",
    label: "SECRET_CLI_ARG",
    category: "secret",
    pattern:
      /(?:^|\s)--(?:password|passwd|pass|token|api-key|apikey|api-token|auth-token|access-token|secret|client-secret|secret-key|private-key-password|db-password|admin-password)(?:=|\s+)(?:"([^"\r\n]{3,})"|'([^'\r\n]{3,})'|([^\s"'|;&]{3,}))/i,
    keywords: [
      "--pass",
      "--token",
      "--api",
      "--auth",
      "--access",
      "--secret",
      "--client-secret",
      "--private",
      "--db-pass",
      "--admin-pass",
    ],
    confidence: "high",
    validate: (secret) => !secret.startsWith("-"),
  },
  {
    id: "mysql-password-arg",
    label: "SECRET_PASSWORD",
    category: "secret",
    pattern: /\bmysql(?:dump|admin|sh)?\b[^\n|;&]*?\s-p([^\s'"-][^\s'"]{2,})/,
    keywords: ["mysql"],
    confidence: "high",
  },
  {
    id: "sshpass-password",
    label: "SECRET_PASSWORD",
    category: "secret",
    pattern: /\bsshpass\s+-p\s*(?:"([^"]+)"|'([^']+)'|(\S+))/,
    keywords: ["sshpass"],
    confidence: "high",
  },
  {
    id: "npmrc-auth",
    label: "SECRET_NPM_TOKEN",
    category: "secret",
    pattern: /(?:_authToken|_auth|_password|npmAuthToken)[ \t]*[=:][ \t]*["']?([^\s"']{8,})/,
    keywords: ["_authtoken", "_auth", "_password", "npmauthtoken"],
    confidence: "high",
  },
  {
    id: "bearer-token",
    label: "SECRET_BEARER_TOKEN",
    category: "secret",
    pattern: /\bBearer\s+([A-Za-z0-9._~+/-]{20,}=*)/,
    keywords: ["bearer"],
    confidence: "high",
    minEntropy: 3,
  },
  {
    id: "ethereum-private-key",
    label: "SECRET_PRIVATE_KEY",
    category: "secret",
    pattern:
      /(?:private[_ -]?key|privkey|secret|mnemonic|wallet)[^\n]{0,24}?\b(0x[a-fA-F0-9]{64})\b/i,
    keywords: ["private", "privkey", "secret", "wallet"],
    confidence: "high",
  },
  {
    id: "ssh-public-key",
    label: "SSH_PUBLIC_KEY",
    category: "identity",
    pattern:
      /\b(?:ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com) (AAAA[A-Za-z0-9+/]{40,}={0,3}(?: [^\s"'@]+@[^\s"']+)?)/,
    keywords: ["ssh-", "ecdsa-sha2-"],
    confidence: "medium",
  },
];
