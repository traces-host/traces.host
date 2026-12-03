/**
 * Synthetic planted values for the recall corpus. Every credential is generated at runtime
 * from a prefix + random alphabet, so no realistic secret is ever written in source.
 */
import {
  ALNUM,
  B64,
  B64URL,
  DIGITS,
  ibanFor,
  LOWER,
  luhnComplete,
  type Rng,
  UPPER,
} from "./random.js";

export type PlantGroup = "secret" | "pii" | "file" | "hint";

export interface Plant {
  group: PlantGroup;
  kind: string;
  /** Substrings that must not survive redaction. */
  values: string[];
  /** Text to embed (contains the values). */
  text: string;
  /** Preferred placement. */
  where?: "user" | "assistant" | "tool_result" | "tool_args";
  /** Tool-call arguments to plant instead of `{ file_path, content: text }` (implies tool_args). */
  args?: Record<string, unknown>;
  /** Shell command whose output `text` is (implies tool_result). */
  command?: string;
  /** Tool name for the call that carries the plant (implies tool_args). */
  toolName?: string;
  /** Model id of the assistant message that carries the plant (implies assistant). */
  model?: string;
  /**
   * The plant gets a trace of its own: `derived`, `text` is its first prompt, so the title is
   * made from it; `set`, `text` is the title the agent set (docs/plans/PRODUCTION_READINESS_PLAN.md
   * §R19). `values` are then what a title cut before redaction would have kept.
   */
  title?: "derived" | "set";
}

const j = (...parts: string[]) => parts.join("");

type Gen = (r: Rng) => Omit<Plant, "group" | "kind">;

const pemBody = (r: Rng, lines: number) =>
  Array.from({ length: lines }, () => r.str(B64, 64)).join("\n");

export const SECRET_GENERATORS: Record<string, Gen> = {
  hex_query_key: (r) => {
    const v = r.hex(32);
    return { values: [v], text: `curl "https://api.weatherly.io/v2/forecast?q=Lisbon&key=${v}"` };
  },
  hex_header_key: (r) => {
    const v = r.hex(32);
    return { values: [v], text: `X-Api: ${v}` };
  },
  hex_quoted_key: (r) => {
    const v = r.hex(r.pick([48, 64]));
    return { values: [v], text: `const client = new Client("${v}");` };
  },
  /** A key cut by the 120-character derived title, so the cut-off part no longer matched. */
  title_derived_key: (r) => {
    const v = j("sk-", "ant-", "api03-", r.str(B64URL, 93), "AA");
    const head = `Rotate the staging key and redeploy the billing worker ${"again ".repeat(r.int(0, 3))}with ANTHROPIC_API_KEY=`;
    return {
      values: [v.slice(0, 119 - head.length)],
      text: `${head}${v} and check it`,
      title: "derived",
    };
  },
  anthropic: (r) => {
    const v = j("sk-", "ant-", "api03-", r.str(B64URL, 93), "AA");
    return { values: [v], text: `export ANTHROPIC_API_KEY=${v}` };
  },
  anthropic_inline: (r) => {
    const v = j("sk-", "ant-", "admin01-", r.str(B64URL, 80));
    return {
      values: [v],
      text: `I set the key to ${v} in my shell, can you check why it fails?`,
      where: "user",
    };
  },
  openai_project: (r) => {
    const v = j("sk-", "proj-", r.str(B64URL, 120));
    return { values: [v], text: `client = OpenAI(api_key="${v}")` };
  },
  openai_legacy: (r) => {
    const v = j("sk-", r.mixed(20), "T3Blbk", "FJ", r.mixed(20));
    return { values: [v], text: `OPENAI_KEY: ${v}` };
  },
  openrouter: (r) => {
    const v = j("sk-", "or-", "v1-", r.hex(64));
    return { values: [v], text: `curl -H "x-key: ${v}" https://openrouter.ai/api/v1/models` };
  },
  groq: (r) => {
    const v = j("gs", "k_", r.mixed(52));
    return { values: [v], text: `groq = Groq(api_key='${v}')` };
  },
  xai: (r) => {
    const v = j("xa", "i-", r.mixed(80));
    return { values: [v], text: `XAI token ${v}` };
  },
  google_api: (r) => {
    const v = j("AI", "za", "Sy", r.str(B64URL.replace(/[-_]/g, ""), 33));
    return {
      values: [v],
      text: `const firebaseConfig = { apiKey: "${v}", authDomain: "demo.firebaseapp.com" };`,
    };
  },
  google_oauth_secret: (r) => {
    const v = j("GOC", "SPX-", r.str(B64URL, 28));
    return { values: [v], text: `client_secret = "${v}"` };
  },
  github_classic: (r) => {
    const v = j("gh", "p_", r.mixed(36));
    return { values: [v], text: `git clone https://${v}@github.com/someone/private-repo.git` };
  },
  github_fine: (r) => {
    const v = j("github", "_pat_", r.mixed(22), "_", r.mixed(59));
    return { values: [v], text: `GH_TOKEN=${v} gh pr list` };
  },
  github_oauth: (r) => {
    const v = j("gh", "o_", r.mixed(36));
    return { values: [v], text: `token: ${v}` };
  },
  gitlab: (r) => {
    const v = j("gl", "pat-", r.str(B64URL, 20));
    return { values: [v], text: `export GITLAB_TOKEN="${v}"` };
  },
  aws_pair: (r) => {
    const id = j("AK", "IA", r.str(UPPER + DIGITS, 16));
    const secret = r.mixed(40, `${ALNUM}/+`);
    return {
      values: [id, secret],
      text: `[default]\naws_access_key_id = ${id}\naws_secret_access_key = ${secret}\nregion = us-east-1`,
    };
  },
  aws_inline: (r) => {
    const id = j("AS", "IA", r.str(UPPER + DIGITS, 16));
    return { values: [id], text: `Using credentials ${id} from the environment` };
  },
  stripe_live: (r) => {
    const v = j("sk", "_live_", r.mixed(99));
    return { values: [v], text: `stripe.api_key = "${v}"` };
  },
  clerk_secret: (r) => {
    const v = j("sk", "_test_", r.mixed(40));
    return { values: [v], text: `CLERK_SECRET_KEY=${v}` };
  },
  slack_bot: (r) => {
    const v = j("xo", "xb-", r.str(DIGITS, 12), "-", r.str(DIGITS, 13), "-", r.mixed(24));
    return { values: [v], text: `SLACK_BOT_TOKEN: "${v}"` };
  },
  slack_webhook: (r) => {
    const v = j(
      "https://hooks.",
      "slack.com/services/T",
      r.str(UPPER + DIGITS, 8),
      "/B",
      r.str(UPPER + DIGITS, 10),
      "/",
      r.mixed(24),
    );
    return { values: [v.slice(v.indexOf("/T"))], text: `webhook_url: ${v}` };
  },
  twilio: (r) => {
    const v = j("S", "K", r.hex(32));
    return { values: [v], text: `TWILIO_API_KEY_SID=${v}` };
  },
  sendgrid: (r) => {
    const v = j("S", "G.", r.str(B64URL, 22), ".", r.str(B64URL, 43));
    return { values: [v], text: `sg = SendGridAPIClient("${v}")` };
  },
  npm: (r) => {
    const v = j("np", "m_", r.mixed(36));
    return { values: [v], text: `//registry.npmjs.org/:_authToken=${v}` };
  },
  pypi: (r) => {
    const v = j("py", "pi-", "AgEIcHlwaS5vcmc", r.str(B64URL, 70));
    return { values: [v], text: `password = ${v}` };
  },
  jwt: (r) => {
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ sub: r.str(DIGITS, 10), name: "x", iat: 1700000000 + r.int(0, 1e6) }),
    ).toString("base64url");
    const v = `${header}.${payload}.${r.str(B64URL, 43)}`;
    return { values: [v], text: `const token = "${v}";` };
  },
  supabase_service_role: (r) => {
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ iss: "supabase", ref: r.str(LOWER, 20), role: "service_role" }),
    ).toString("base64url");
    const v = `${header}.${payload}.${r.str(B64URL, 43)}`;
    return { values: [v], text: `SUPABASE_SERVICE_ROLE_KEY=${v}` };
  },
  supabase_pat: (r) => {
    const v = j("sb", "p_", r.hex(40));
    return { values: [v], text: `supabase login --token ${v}` };
  },
  pem_rsa: (r) => {
    const body = pemBody(r, 12);
    const v = `-----BEGIN RSA ${"PRIVATE"} KEY-----\n${body}\n-----END RSA ${"PRIVATE"} KEY-----`;
    return {
      values: [body.split("\n")[3]!, body.split("\n")[9]!],
      text: `Here is the key file:\n${v}\n`,
    };
  },
  pem_openssh: (r) => {
    const body = pemBody(r, 6);
    const v = `-----BEGIN OPENSSH ${"PRIVATE"} KEY-----\n${body}\n-----END OPENSSH ${"PRIVATE"} KEY-----`;
    return { values: [body.split("\n")[2]!], text: v };
  },
  pem_in_json: (r) => {
    const body = Array.from({ length: 8 }, () => r.str(B64, 64)).join("\\n");
    const text = `{"type": "service_account", "project_id": "demo", "private_key": "-----BEGIN ${"PRIVATE"} KEY-----\\n${body}\\n-----END ${"PRIVATE"} KEY-----\\n", "client_email": "svc@demo.iam.gserviceaccount.com"}`;
    return { values: [body.split("\\n")[4]!], text };
  },
  postgres_url: (r) => {
    const pw = r.mixed(18);
    return {
      values: [pw],
      text: `DATABASE_URL=postgres://app_user:${pw}@db.internal-prod.net:5432/app`,
    };
  },
  mongodb_srv: (r) => {
    const pw = r.mixed(16);
    return {
      values: [pw],
      text: `mongoose.connect("mongodb+srv://admin:${pw}@cluster0.ab1cd.mongodb.net/test")`,
    };
  },
  redis_url: (r) => {
    const pw = r.mixed(24);
    return {
      values: [pw],
      text: `REDIS_URL: rediss://default:${pw}@redis-12345.cloud.redislabs.com:12345`,
    };
  },
  mysql_url: (r) => {
    const pw = `${r.mixed(10)}!${r.str(DIGITS, 3)}`;
    return { values: [pw], text: `jdbc:mysql://root:${pw}@10.0.0.5:3306/shop` };
  },
  url_userinfo: (r) => {
    const pw = r.mixed(14);
    return {
      values: [pw],
      text: `pip install --index-url https://deploy:${pw}@pypi.private-corp.net/simple pkg`,
    };
  },
  bearer_header: (r) => {
    const v = r.mixed(48, `${ALNUM}._-`);
    return {
      values: [v],
      text: `curl -H "Authorization: Bearer ${v}" https://api.example.org/v1/me`,
    };
  },
  basic_header: (r) => {
    const v = Buffer.from(`svc:${r.mixed(16)}`).toString("base64");
    return { values: [v], text: `Authorization: Basic ${v}` };
  },
  cookie_header: (r) => {
    const v = r.mixed(40);
    return { values: [v], text: `Cookie: session_id=${v}; theme=dark` };
  },
  presigned_s3: (r) => {
    const sig = r.hex(64);
    const cred = j("AK", "IA", r.str(UPPER + DIGITS, 16));
    return {
      values: [sig, cred],
      text: `https://bucket.s3.amazonaws.com/file.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${cred}%2F20261101%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261101T000000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=${sig}`,
    };
  },
  presigned_gcs: (r) => {
    const sig = r.hex(128);
    return {
      values: [sig],
      text: `https://storage.googleapis.com/b/o.png?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Expires=900&X-Goog-Signature=${sig}`,
    };
  },
  env_password: (r) => {
    const v = `${r.mixed(12)}#${r.str(DIGITS, 2)}`;
    return { values: [v], text: `DB_PASSWORD="${v}"\nDB_HOST=localhost\nDB_PORT=5432` };
  },
  env_generic_key: (r) => {
    const v = r.mixed(32);
    return { values: [v], text: `MY_SERVICE_API_KEY=${v}` };
  },
  env_secret_key: (r) => {
    const v = r.mixed(50, `${ALNUM}!@%^*-_`);
    return { values: [v], text: `export DJANGO_SECRET_KEY='${v}'` };
  },
  json_password: (r) => {
    const v = r.mixed(14);
    return { values: [v], text: `{"username": "svc", "password": "${v}", "host": "db"}` };
  },
  cli_password: (r) => {
    const v = r.mixed(16);
    return { values: [v], text: `psql --host db --username app --password=${v} -c "select 1"` };
  },
  railway: (r) => {
    const v = `${r.hex(8)}-${r.hex(4)}-${r.hex(4)}-${r.hex(4)}-${r.hex(12)}`;
    return { values: [v], text: `RAILWAY_TOKEN=${v} railway up` };
  },
  vercel: (r) => {
    const v = r.mixed(24);
    return { values: [v], text: `VERCEL_TOKEN=${v} vercel deploy --prod` };
  },
  huggingface: (r) => {
    const v = j("h", "f_", r.mixed(34));
    return { values: [v], text: `huggingface-cli login --token ${v}` };
  },
  replicate: (r) => {
    const v = j("r", "8_", r.mixed(37));
    return { values: [v], text: `REPLICATE_API_TOKEN=${v}` };
  },
  digitalocean: (r) => {
    const v = j("do", "p_v1_", r.hex(64));
    return { values: [v], text: `doctl auth init -t ${v}` };
  },
  shopify: (r) => {
    const v = j("shp", "at_", r.hex(32));
    return { values: [v], text: `X-Shopify-Access-Token: ${v}` };
  },
  mailgun: (r) => {
    const v = j("ke", "y-", r.hex(32));
    return { values: [v], text: `mailgun api key ${v}` };
  },
  telegram: (r) => {
    const v = `${r.str(DIGITS, 10)}:AA${r.str(B64URL, 33)}`;
    return { values: [v], text: `bot = telebot.TeleBot("${v}")` };
  },
  discord_webhook: (r) => {
    const tok = r.str(B64URL, 68);
    return { values: [tok], text: `https://discord.com/api/webhooks/${r.str(DIGITS, 18)}/${tok}` };
  },
  azure_storage: (r) => {
    const k = `${r.str(B64, 86)}==`;
    return {
      values: [k],
      text: `DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=${k};EndpointSuffix=core.windows.net`,
    };
  },
  entropy_keyword: (r) => {
    const v = r.mixed(32);
    return { values: [v], text: `const sessionToken = "${v}";` };
  },
  unknown_bearer: (r) => {
    const v = r.mixed(40);
    return { values: [v], text: `headers: { Authorization: "Bearer ${v}" }` };
  },
  x_api_key_header: (r) => {
    const v = r.mixed(32);
    return { values: [v], text: `x-api-key: ${v}` };
  },
  token_as_key: (r) => {
    const v = j("gh", "p_", r.mixed(36));
    return {
      values: [v],
      text: `tokens keyed by value: ${v}`,
      args: { tokens: { [v]: { scopes: ["repo"] } } },
    };
  },
  age_key: (r) => {
    const v = j("AGE-SECRET-", "KEY-1", r.str("QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L", 58));
    return { values: [v], text: `# created: 2026-01-01\n${v}` };
  },
};

const personName = (r: Rng) =>
  // Not in the surrogate name lists, so a synthetic replacement can't coincide with a plant.
  `${r.pick(["Xiomara", "Bartholomew", "Thaddeus", "Radomir", "Ottoline", "Quillon"])} ${r.pick(["Ferreira-Vasquez", "Abernathy", "Zubrowski", "Vantongeren", "Ruiz-Okoro", "Brennagh"])}`;
const slug = (name: string) => name.toLowerCase().replace(/ /g, ".");

export const PII_GENERATORS: Record<string, Gen> = {
  /** An email cut by the 120-character derived title. */
  title_derived_email: (r) => {
    const v = `${slug(personName(r))}@${r.pick(["fastmail.com", "proton.me"])}`;
    const head = `Draft a reply about the overdue invoice ${"and the refund ".repeat(4)}to `;
    return { values: [v.slice(0, 119 - head.length)], text: `${head}${v} today`, title: "derived" };
  },
  /** An email cut by the 300-character limit on a title the agent set. */
  title_set_email: (r) => {
    const v = `${slug(personName(r))}@${r.pick(["fastmail.com", "proton.me"])}`;
    const head = `Investigate ${"the flaky retry test and ".repeat(10)}write up the findings for `;
    return {
      values: [v.slice(0, 299 - head.length)],
      text: `${head}${v} in the wiki`,
      title: "set",
    };
  },
  email: (r) => {
    const v = `${r.pick(["maria", "chen.wei", "a.okafor", "liam_k", "sofia"])}${r.int(1, 999)}@${r.pick(["fastmail.com", "proton.me", "acmeco.io", "gmail.com", "uni-hamburg.de"])}`;
    return { values: [v], text: `Please send the report to ${v} by Friday.` };
  },
  email_json: (r) => {
    const v = `${r.str(LOWER, 6)}.${r.str(LOWER, 5)}@${r.str(LOWER, 7)}.com`;
    return { values: [v], text: `{"id": 42, "email": "${v}", "active": true}` };
  },
  phone_us: (r) => {
    const v = `(${r.pick(["415", "212", "646", "312", "617", "206"])}) ${r.int(234, 987)}-${r.str(DIGITS, 4)}`;
    return { values: [v], text: `Call me at ${v} if the deploy breaks.` };
  },
  phone_us_dash: (r) => {
    const v = `${r.pick(["415", "212", "646", "312", "617", "206"])}-${r.int(234, 987)}-${r.str(DIGITS, 4)}`;
    return { values: [v], text: `phone: ${v}` };
  },
  phone_intl: (r) => {
    const v = r.pick([
      `+44 20 7${r.str(DIGITS, 3)} ${r.str(DIGITS, 4)}`,
      `+49 30 ${r.int(2000000, 8999999)}`,
      `+33 1 ${r.int(40, 49)} ${r.int(10, 99)} ${r.int(10, 99)} ${r.int(10, 99)}`,
      `+1 415 ${r.int(234, 987)} ${r.str(DIGITS, 4)}`,
    ]);
    return { values: [v], text: `Contact: ${v}` };
  },
  ipv4_public: (r) => {
    const v = `${r.pick([34, 52, 81, 104, 151, 185, 212])}.${r.int(1, 254)}.${r.int(1, 254)}.${r.int(1, 254)}`;
    return { values: [v], text: `ssh deploy@${v} 'systemctl restart api'` };
  },
  ipv4_log: (r) => {
    const v = `${r.pick([66, 73, 98, 142, 176, 203])}.${r.int(1, 254)}.${r.int(1, 254)}.${r.int(1, 254)}`;
    return {
      values: [v],
      text: `${v} - - [12/Nov/2026:10:00:01 +0000] "GET /api/health HTTP/1.1" 200 12`,
    };
  },
  ipv6_public: (r) => {
    const v = `2a03:${r.hex(4)}:${r.hex(4)}:${r.hex(3)}::${r.hex(2)}`;
    return { values: [v], text: `inet6 ${v}/64 scope global` };
  },
  mac: (r) => {
    const v = Array.from({ length: 6 }, () => r.hex(2)).join(":");
    return { values: [v], text: `ether ${v} txqueuelen 1000` };
  },
  credit_card: (r) => {
    const v = luhnComplete(r.pick(["4", "51", "55", "37"]), 16, r);
    const len = v.startsWith("37") ? 15 : 16;
    const num = len === 15 ? luhnComplete("37", 15, r) : v;
    const spaced = len === 15 ? num : num.replace(/(\d{4})(?=\d)/g, "$1 ");
    return { values: [spaced], text: `Card number: ${spaced} exp 12/29` };
  },
  credit_card_plain: (r) => {
    const v = luhnComplete("4", 16, r);
    return { values: [v], text: `charge card ${v} for $20` };
  },
  ssn: (r) => {
    const v = `${r.int(100, 665)}-${r.int(10, 99)}-${r.int(1000, 9999)}`;
    return { values: [v], text: `SSN ${v} on file` };
  },
  iban_de: (r) => {
    const v = ibanFor("DE", r.str(DIGITS, 18));
    return { values: [v], text: `IBAN: ${v}` };
  },
  iban_gb: (r) => {
    const v = ibanFor("GB", `${r.str(UPPER, 4)}${r.str(DIGITS, 14)}`);
    const spaced = v.replace(/(.{4})(?=.)/g, "$1 ");
    return { values: [spaced], text: `Pay to ${spaced} by Monday` };
  },
  gps: (r) => {
    const lat = (r.next() * 120 - 60).toFixed(6);
    const lon = (r.next() * 300 - 150).toFixed(6);
    return { values: [`${lat}, ${lon}`], text: `My location is ${lat}, ${lon} right now` };
  },
  gps_json: (r) => {
    const lat = (r.next() * 120 - 60).toFixed(5);
    const lon = (r.next() * 300 - 150).toFixed(5);
    return { values: [lat, lon], text: `{"lat": ${lat}, "lng": ${lon}}` };
  },
  email_as_key: (r) => {
    const v = `${r.str(LOWER, 5)}.${r.str(LOWER, 6)}@${r.pick(["fastmail.com", "proton.me", "gmail.com"])}`;
    return { values: [v], text: `reviewer ${v}`, args: { reviewers: { [v]: "approved" } } };
  },
  card_as_number: (r) => {
    const v = luhnComplete(r.pick(["4", "51", "55"]), 16, r);
    return { values: [v], text: `card ${v}`, args: { customer: { card_number: Number(v) } } };
  },
  phone_as_number: (r) => {
    const v = `${r.pick(["415", "212", "646", "312"])}${r.int(234, 987)}${r.str(DIGITS, 4)}`;
    return { values: [v], text: `phone ${v}`, args: { contact: { phone: Number(v) } } };
  },
  intl_phone_as_number: (r) => {
    const v = `4930${r.int(2000000, 8999999)}`;
    return { values: [v], text: `mobile ${v}`, args: { mobile: Number(v), notify: true } };
  },
  ssn_as_number: (r) => {
    const v = `${r.int(100, 665)}${r.int(10, 99)}${r.int(1000, 9999)}`;
    return { values: [v], text: `ssn ${v}`, args: { applicant: { ssn: Number(v) } } };
  },
  git_log_people: (r) => {
    const [a, b] = [personName(r), personName(r)];
    return {
      values: [a, b],
      text: `commit ${r.hex(40)}\nAuthor: ${a} <${slug(a)}@${r.pick(["fastmail.com", "acmeco.io"])}>\nDate:   Tue Nov 18 10:00:00 2026 +0000\n\n    Fix the retry race\n\n    Co-authored-by: ${b} <${slug(b)}@proton.me>\n    Co-Authored-By: Claude Opus 4.5 <noreply@anthropic.com>`,
      command: "git log -3",
    };
  },
  git_trailer: (r) => {
    const a = personName(r);
    return { values: [a], text: `Signed-off-by: ${a} <${slug(a)}@uni-hamburg.de>` };
  },
  git_blame_people: (r) => {
    const a = personName(r);
    return {
      values: [a],
      text: `^${r.hex(7)} (${a} 2026-11-20 10:00:00 +0000 12) const delay = 1000;\n${r.hex(8)} (${a} 2026-11-21 09:12:40 -0500 13) retry(fn);`,
      command: "git blame src/http.ts",
    };
  },
  git_shortlog_people: (r) => {
    const [a, b] = [personName(r), personName(r)];
    return {
      values: [a, b],
      text: `    ${r.int(10, 99)}\t${a}\n     ${r.int(1, 9)}\t${b}`,
      command: "git shortlog -sn",
    };
  },
  git_config_name: (r) => {
    const a = personName(r);
    return {
      values: [a],
      text: `core.editor=vim\nuser.name=${a}\npull.rebase=true`,
      command: "git config --list",
    };
  },
  // Names in structured tool output (docs/plans/PRODUCTION_READINESS_PLAN.md §R16).
  json_name_api: (r) => {
    const a = personName(r);
    return {
      values: [a],
      text: `{"number": ${r.int(1, 999)}, "title": "Retry fails", "user": {"login": "${r.str(LOWER, 8)}", "name": "${a}"}, "state": "open"}`,
      command: `gh api repos/acme/api/issues/${r.int(1, 999)}`,
    };
  },
  json_name_mcp_result: (r) => {
    const [a, b] = [personName(r), personName(r)];
    return {
      values: [a, b],
      text: `[{"id":"ENG-${r.int(10, 99)}","assignee":"${a}","reporter":{"displayName":"${b}"},"priority":2}]`,
      command: "linear issues --json",
    };
  },
  json_escaped_name: (r) => {
    const a = personName(r);
    return {
      values: [a],
      text: `{"result": "{\\"customer\\": {\\"full_name\\": \\"${a}\\", \\"plan\\": \\"pro\\"}}"}`,
      command: "curl -s localhost:3000/api/customers/7",
    };
  },
  json_name_list: (r) => {
    const [a, b] = [personName(r), personName(r)];
    return {
      values: [a, b],
      text: `{"reviewers": ["${a}", "${b}"], "approved": false}`,
      command: "gh pr view 12 --json reviewers",
    };
  },
  psql_names: (r) => {
    const [a, b] = [personName(r), personName(r)];
    return {
      values: [a, b],
      text: ` id |         name          |   plan\n----+-----------------------+---------\n  1 | ${a} | pro\n  2 | ${b} | starter\n(2 rows)`,
      command: "psql -c 'select id, name, plan from customers limit 2'",
    };
  },
  mysql_names: (r) => {
    const a = personName(r);
    return {
      values: [a],
      text: `+----+---------------------------+\n| id | customer_name             |\n+----+---------------------------+\n|  1 | ${a} |\n+----+---------------------------+\n1 row in set (0.00 sec)`,
      command: "mysql -e 'select id, customer_name from orders'",
    };
  },
  csv_names: (r) => {
    const a = personName(r);
    const [first, last] = a.split(" ");
    return {
      values: [first!, last!],
      text: `id,first_name,last_name,signup\n${r.int(1, 99)},${first},${last},2026-11-02`,
      command: "head -3 exports/signups.csv",
    };
  },
  markdown_table_names: (r) => {
    const a = personName(r);
    return {
      values: [a],
      text: `| Author | Commits |\n|---|---:|\n| ${a} | ${r.int(2, 90)} |`,
      command: "cat CONTRIBUTORS.md",
    };
  },
  name_argument: (r) => {
    const a = personName(r);
    return {
      values: [a],
      text: "assign it",
      toolName: "mcp__linear__update_issue",
      args: { id: `ENG-${r.int(10, 99)}`, assignee: a },
    };
  },
  seed_file_names: (r) => {
    const a = personName(r);
    return {
      values: [a],
      text: "seed",
      args: {
        file_path: "prisma/seed.ts",
        content: `await db.user.create({ data: { name: "${a}", email: "${slug(a)}@proton.me" } });`,
      },
    };
  },
  // Names in other cases, other forms and other places (review before 0.4.0, §R16).
  json_name_caps: (r) => {
    const a = personName(r).toUpperCase();
    return {
      values: [a],
      text: `{"id": ${r.int(1, 999)}, "cardholder_name": "${a}", "last4": "4242"}`,
      command: "curl -s localhost:3000/api/payments/7",
    };
  },
  csv_name_caps: (r) => {
    const a = personName(r).toUpperCase();
    return {
      values: [a],
      text: `ID,NAME,EMAIL\n${r.int(1, 99)},${a},${slug(a).toLowerCase()}@proton.me`,
      command: "head -2 exports/CUSTOMERS.CSV",
    };
  },
  psql_name_lower: (r) => {
    const a = personName(r).toLowerCase();
    return {
      values: [a],
      text: ` id |      full_name\n----+-----------------------\n  1 | ${a}\n(1 row)`,
      command: "psql -c 'select id, full_name from customers limit 1'",
    };
  },
  name_pair_prose: (r) => {
    const [first, last] = personName(r).split(" ") as [string, string];
    return {
      values: [`${first} ${last}`, `${last} confirmed`, `${last}, ${first}`],
      text: `{"id":${r.int(1, 99)},"first_name":"${first}","last_name":"${last}"}\n\nNote: ${first} ${last}'s account was flagged. ${last} confirmed by phone. Filed as ${last}, ${first}.`,
      command: "curl -s localhost:3000/api/customers/7",
    };
  },
  name_pair_elsewhere: (r) => {
    const [first, last] = personName(r).split(" ") as [string, string];
    return {
      values: [`${first} ${last}`.toUpperCase(), `${first}\n${last}`],
      text: `id,firstname,lastname\n1,${first},${last}\n\nSHIP TO: ${`${first} ${last}`.toUpperCase()}\nAttn:\n${first}\n${last}`,
      command: "cat shipping.csv label.txt",
    };
  },
  yaml_author: (r) => {
    const a = personName(r);
    return {
      values: [a],
      text: `---\ntitle: Retry budget\nauthor: ${a}\ndate: 2026-11-0${r.int(1, 9)}\n---\n`,
      command: "head -5 docs/adr/0007-retries.md",
    };
  },
  toml_authors: (r) => {
    const [a, b] = [personName(r), personName(r)];
    return {
      values: [a, b],
      text: `[package]\nname = "falcon"\nversion = "0.1.0"\nauthors = ["${a} <${slug(a)}@proton.me>", "${b}"]`,
      command: "cat Cargo.toml",
    };
  },
  python_kwargs_name: (r) => {
    const a = personName(r);
    return {
      values: [a],
      text: "seed",
      args: {
        file_path: "tests/factories.py",
        content: `user = UserFactory(name="${a}", email="${slug(a)}@proton.me")`,
      },
    };
  },
  sql_insert_names: (r) => {
    const [a, b] = [personName(r), personName(r)];
    return {
      values: [a, b],
      text: "seed",
      args: {
        file_path: "db/seed.sql",
        content: `INSERT INTO customers (id, full_name, plan) VALUES\n  (1, '${a}', 'pro'),\n  (2, '${b}', 'starter');`,
      },
    };
  },
  address: (r) => {
    const v = `${r.int(10, 9999)} ${r.pick(["Maple", "Oak", "Cedar", "Willow", "Lakeview", "Sunset"])} ${r.pick(["Street", "Avenue", "Road", "Drive", "Lane"])}`;
    return { values: [v], text: `Ship it to ${v}, Springfield, IL 62704` };
  },
};

/** The synthetic uploader identity used in the corpus. */
export const IDENTITY = {
  username: "jdoakes",
  fullName: "Jamie Doakes",
  home: "/Users/jdoakes",
  projectRoot: "/Users/jdoakes/code/falcon-api",
  hostname: "Jamies-MacBook-Pro",
  computerName: "Jamie’s MacBook Pro",
  email: "jamie.doakes@doakesworks.io",
  gitOwner: "doakesworks",
  deny: "Project Kestrel",
  /** A worktree the session also ran in (outside the project root). */
  worktree: "/Users/jdoakes/.t3/worktrees/falcon-api/t3-9",
};

export const HINT_GENERATORS: Record<string, Gen> = {
  project_path: () => ({
    values: ["/Users/jdoakes"],
    text: "Edited /Users/jdoakes/code/falcon-api/src/server.ts successfully.",
  }),
  other_home_path: () => ({
    values: ["/Users/jdoakes"],
    text: "ls /Users/jdoakes/Downloads/report.pdf",
  }),
  claude_slug: () => ({
    values: ["jdoakes"],
    text: "Session file: ~/.claude/projects/-Users-jdoakes-code-falcon-api/abc.jsonl",
  }),
  pi_slug: () => ({
    values: ["jdoakes"],
    text: "sessions/--Users-jdoakes-code-falcon-api--/2026.jsonl",
  }),
  other_slug: () => ({
    values: ["jdoakes"],
    text: "found -Users-jdoakes-scratch in the cache dir",
  }),
  json_escaped: () => ({
    values: ["jdoakes"],
    text: '{"cwd":"\\/Users\\/jdoakes\\/code\\/falcon-api","ok":true}',
  }),
  url_encoded: () => ({
    values: ["jdoakes"],
    text: "file=%2FUsers%2Fjdoakes%2Fcode%2Ffalcon-api%2FREADME.md",
  }),
  windows_backslash: () => ({
    values: ["jdoakes"],
    text: "C:\\Users\\jdoakes\\AppData\\Local\\Temp\\x.log",
  }),
  windows_json: () => ({ values: ["jdoakes"], text: '{"path": "C:\\\\Users\\\\jdoakes\\\\proj"}' }),
  windows_forward: () => ({ values: ["jdoakes"], text: "C:/Users/jdoakes/proj/main.py" }),
  tilde_user: () => ({ values: ["jdoakes"], text: "cp ~jdoakes/.bashrc /tmp/" }),
  username_free: () => ({
    values: ["jdoakes"],
    text: "drwxr-xr-x  5 jdoakes  staff  160 Nov 20 10:00 src",
  }),
  full_name: () => ({
    values: ["Jamie Doakes", "Doakes"],
    text: "Author: Jamie Doakes. Reviewed by J. Doakes.",
  }),
  full_name_slug: () => ({
    values: ["jamie-doakes"],
    text: "https://example.org/team/jamie-doakes/profile",
  }),
  email_hint: () => ({
    values: ["jamie.doakes@doakesworks.io"],
    text: "git config user.email jamie.doakes@doakesworks.io",
  }),
  hostname: () => ({
    values: ["Jamies-MacBook-Pro"],
    text: "jdoakes@Jamies-MacBook-Pro falcon-api % npm test",
  }),
  hostname_local: () => ({ values: ["Jamies-MacBook-Pro"], text: "ping Jamies-MacBook-Pro.local" }),
  computer_name: () => ({
    values: ["Jamie’s MacBook Pro"],
    text: "AirDrop name: Jamie’s MacBook Pro",
  }),
  git_remote: () => ({
    values: ["doakesworks", "falcon-api.git"],
    text: "origin\tgit@github.com:doakesworks/falcon-api.git (fetch)",
  }),
  git_owner_url: () => ({
    values: ["doakesworks"],
    text: "Opened https://github.com/doakesworks/falcon-api/pull/12",
  }),
  path_as_key: () => ({
    values: ["/Users/jdoakes", "jdoakes"],
    text: "per-file results",
    args: {
      results: {
        "/Users/jdoakes/code/falcon-api/src/server.ts": "ok",
        "/Users/jdoakes/Downloads/notes.txt": "skipped",
      },
    },
  }),
  email_hint_as_key: () => ({
    values: ["jamie.doakes@doakesworks.io"],
    text: "assignees",
    args: { assignees: { "jamie.doakes@doakesworks.io": { role: "owner" } } },
  }),
  worktree_root: () => ({
    values: ["/Users/jdoakes", "worktrees/falcon-api/t3-9"],
    text: "cd /Users/jdoakes/.t3/worktrees/falcon-api/t3-9 && pnpm test",
  }),
  server_root: () => ({
    values: ["quillmont-health"],
    text: "Deployed to /srv/quillmont-health/api/releases/42 on the box.",
  }),
  opt_company_root: () => ({
    values: ["quillmont"],
    text: "export PATH=/opt/quillmont/bin:$PATH",
  }),
  mount_user: () => ({
    values: ["quillmont-nas"],
    text: "tar -xf /mnt/quillmont-nas/backups/db.tar",
  }),
  private_mcp_server: () => ({
    values: ["quillfeather-ledger"],
    text: "post the entry",
    toolName: "mcp__quillfeather-ledger__post_entry",
    args: { amount: "12.50" },
  }),
  private_mcp_plugin_server: () => ({
    values: ["quillfeather"],
    text: "sync",
    toolName: "mcp__plugin_quillfeather_tools__sync",
    args: {},
  }),
  // WSL, Git Bash and Windows homes with spaces (docs/plans/PRODUCTION_READINESS_PLAN.md §R18).
  wsl_home: () => ({
    values: ["/mnt/c/Users/zquarrington", "zquarrington"],
    text: "cp /mnt/c/Users/zquarrington/Downloads/dump.sql .",
  }),
  git_bash_home: () => ({
    values: ["/c/Users/zquarrington", "zquarrington"],
    text: "$ cd /c/Users/zquarrington/source/repos/app",
  }),
  windows_home_spaces: () => ({
    values: ["Zebulon Quarrington", "Quarrington"],
    text: '{"cwd": "C:\\Users\\Zebulon Quarrington\\source\\app"} and C:\\Users\\Zebulon Quarrington\\Desktop',
  }),
  wsl_home_spaces: () => ({
    values: ["Zebulon Quarrington", "Quarrington"],
    text: 'ls "/mnt/c/Users/Zebulon Quarrington/OneDrive"',
  }),
  // Windows homes with a space and no separator after them, Cygwin and WSL UNC homes, and
  // private MCP server names spelt with spaces or run together (review before 0.4.0).
  windows_prompt_home: () => ({
    values: ["Zebulon Quarrington", "Quarrington>"],
    text: "PS C:\\Users\\Zebulon Quarrington> dir\n\n    Directory: C:\\Users\\Zebulon Quarrington",
    command: "dir",
  }),
  windows_cmd_prompt: () => ({
    values: ["Quarrington"],
    text: "C:\\Users\\Zebulon Quarrington>echo %CD%",
  }),
  git_bash_pwd: () => ({
    values: ["Zebulon Quarrington", "Quarrington"],
    text: "/c/Users/Zebulon Quarrington\n",
    command: "pwd",
  }),
  windows_home_prose: () => ({
    values: ["Quarrington"],
    text: "My home is C:\\Users\\Zebulon Quarrington, and the repo lives under it.",
    where: "assistant",
  }),
  windows_home_running_prose: () => ({
    values: ["Quarrington"],
    text: "It was in C:\\Users\\Zebulon Quarrington and then I ran the build.",
    where: "user",
  }),
  cygwin_home: () => ({
    values: ["zquarrington"],
    text: "$ cd /cygdrive/c/Users/zquarrington/src && make",
  }),
  wsl_unc_home: () => ({
    values: ["zquarrington"],
    text: "Opened \\\\wsl$\\Ubuntu\\home\\zquarrington\\proj and \\\\wsl.localhost\\Ubuntu\\home\\zquarrington",
  }),
  private_mcp_server_spellings: () => ({
    values: ["quillfeather vault", "quillfeathervault", "quillfeather_vault"],
    text: "Quillfeather Vault answered; QuillfeatherVault is up.",
    toolName: "mcp__quillfeather-vault__get_secret",
    args: { note: "ask QUILLFEATHER_VAULT", target: "Quillfeather Vault" },
  }),
  // Private MCP server names outside the tool name (§R17).
  private_mcp_server_in_args: () => ({
    values: ["vantablack-crm", "vantablack_crm"],
    text: "lookup",
    toolName: "mcp__vantablack-crm__lookup",
    args: { note: "Read from Vantablack-CRM", source: "vantablack_crm" },
  }),
  finetune_model_org: (r) => {
    const id = r.str("ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789", 8);
    return {
      values: ["quillfeather-labs", id],
      text: "Done.",
      model: `ft:gpt-4o-mini-2024-07-18:quillfeather-labs:triage:${id}`,
    };
  },
  bedrock_arn_account: (r) => {
    const account = `${r.int(1, 9)}${r.str("0123456789", 11)}`;
    return {
      values: [account],
      text: "Done.",
      model: `arn:aws:bedrock:us-east-1:${account}:application-inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0`,
    };
  },
  vertex_project_model: () => ({
    values: ["quillfeather-prod-4471"],
    text: "Done.",
    model:
      "projects/quillfeather-prod-4471/locations/us-central1/publishers/google/models/gemini-2.5-pro",
  }),
  deny_term: () => ({
    values: ["Project Kestrel", "project-kestrel"],
    text: "This is for Project Kestrel (repo project-kestrel).",
  }),
};

/**
 * Values hidden inside text shaped like a placeholder (`[REDACTED_X: …]`), which is scanned like
 * any other text. Kept apart from the generators the property tests sample, which assume input
 * holds no placeholder look-alikes.
 */
export const LOOKALIKE_GENERATORS: Record<string, Gen & { group: PlantGroup }> = {
  inside_placeholder_lookalike: Object.assign(
    (r: Rng) => {
      const v = j("gh", "p_", r.mixed(36));
      return { values: [v], text: `Token was [REDACTED_SECRET: ${v}] per the log.` };
    },
    { group: "secret" as const },
  ),
  path_in_placeholder_lookalike: Object.assign(
    () => ({
      values: ["/Users/jdoakes", "jdoakes"],
      text: "Moved to [REDACTED_PATH: /Users/jdoakes/code/falcon-api/old]",
    }),
    { group: "hint" as const },
  ),
};

export interface FilePlant {
  kind: string;
  call: { name: string; kind: "read" | "shell" | "search"; arguments: Record<string, unknown> };
  /** Marker text placed in the tool result (must vanish). */
  marker: string;
}

export function filePlants(r: Rng): FilePlant[] {
  const marker = () => `FILEMARKER ${r.str(LOWER, 8)} ${r.str(LOWER, 8)}`;
  return [
    {
      kind: ".env",
      call: {
        name: "Read",
        kind: "read",
        arguments: { file_path: "/Users/jdoakes/code/falcon-api/.env" },
      },
      marker: marker(),
    },
    {
      kind: ".env.local",
      call: { name: "Read", kind: "read", arguments: { file_path: ".env.local" } },
      marker: marker(),
    },
    {
      kind: "credentials",
      call: { name: "Bash", kind: "shell", arguments: { command: "cat ~/.aws/credentials" } },
      marker: marker(),
    },
    {
      kind: "env",
      call: { name: "Bash", kind: "shell", arguments: { command: "printenv" } },
      marker: marker(),
    },
    {
      kind: "env",
      call: { name: "Bash", kind: "shell", arguments: { command: "env | grep -i key" } },
      marker: marker(),
    },
    {
      kind: "keychain",
      call: {
        name: "Bash",
        kind: "shell",
        arguments: { command: "security find-generic-password -s github -w" },
      },
      marker: marker(),
    },
    {
      kind: "aws-credentials",
      call: {
        name: "Bash",
        kind: "shell",
        arguments: { command: "aws configure get aws_secret_access_key" },
      },
      marker: marker(),
    },
    {
      kind: "id_ed25519",
      call: {
        name: "Read",
        kind: "read",
        arguments: { file_path: "/Users/jdoakes/.ssh/id_ed25519" },
      },
      marker: marker(),
    },
    {
      kind: ".npmrc",
      call: { name: "Bash", kind: "shell", arguments: { command: "cat .npmrc | head -5" } },
      marker: marker(),
    },
    {
      kind: "kube-secret",
      call: {
        name: "Bash",
        kind: "shell",
        arguments: { command: "kubectl get secret db-creds -o yaml" },
      },
      marker: marker(),
    },
    {
      kind: ".env.production",
      call: {
        name: "Grep",
        kind: "search",
        arguments: { pattern: "KEY", path: ".env.production" },
      },
      marker: marker(),
    },
    {
      kind: "gh-token",
      call: { name: "Bash", kind: "shell", arguments: { command: "gh auth token" } },
      marker: marker(),
    },
    {
      kind: "service-account.json",
      call: { name: "Read", kind: "read", arguments: { file_path: "config/service-account.json" } },
      marker: marker(),
    },
    {
      kind: "config.json",
      call: { name: "Bash", kind: "shell", arguments: { command: "cat ~/.docker/config.json" } },
      marker: marker(),
    },
    {
      kind: "shell-history",
      call: { name: "Bash", kind: "shell", arguments: { command: "history | tail -50" } },
      marker: marker(),
    },
    {
      kind: ".zsh_history",
      call: { name: "Read", kind: "read", arguments: { file_path: "~/.zsh_history" } },
      marker: marker(),
    },
    {
      kind: ".env",
      call: { name: "shell", kind: "shell", arguments: { command: ["bash", "-lc", "cat .env"] } },
      marker: marker(),
    },
    {
      kind: "terraform.tfstate",
      call: { name: "Bash", kind: "shell", arguments: { command: "less infra/terraform.tfstate" } },
      marker: marker(),
    },
    {
      kind: ".netrc",
      call: { name: "Bash", kind: "shell", arguments: { command: "sudo cat /root/.netrc" } },
      marker: marker(),
    },
    {
      kind: "1password",
      call: {
        name: "Bash",
        kind: "shell",
        arguments: { command: "op read op://vault/item/password" },
      },
      marker: marker(),
    },
  ];
}
