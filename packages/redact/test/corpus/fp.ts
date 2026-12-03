/**
 * False-positive corpus: realistic, non-sensitive content from coding sessions that looks
 * random or structured (lockfiles, hashes, base64 assets, UUIDs, minified JS, git logs,
 * versions, long identifiers). Nothing here should be redacted.
 */
import { ALNUM, B64, DIGITS, HEX, LOWER, Rng } from "./random.js";

export interface FpItem {
  name: string;
  text: string;
  /** Detection categories that are expected by design for this item (e.g. git_sha in git logs). */
  allow?: string[];
  /** Tool-call arguments checked through the full pipeline (keys and numbers) besides `text`. */
  args?: Record<string, unknown>;
  /** Tool name of that call (checked through the full pipeline). */
  toolName?: string;
  /** Model id of that call's message (checked through the full pipeline). */
  model?: string;
  /** Output of that call (a shell command unless `toolName` is set), checked through the full pipeline. */
  result?: string;
}

const uuid = (r: Rng) =>
  `${r.str(HEX, 8)}-${r.str(HEX, 4)}-4${r.str(HEX, 3)}-a${r.str(HEX, 3)}-${r.str(HEX, 12)}`;

const GENERATORS: Record<string, (r: Rng) => FpItem> = {
  npm_lock: (r) => ({
    name: "package-lock entry",
    text: `"node_modules/${r.pick(["lodash", "react-dom", "zod", "esbuild"])}": {\n  "version": "${r.int(1, 18)}.${r.int(0, 30)}.${r.int(0, 20)}",\n  "resolved": "https://registry.npmjs.org/x/-/x-1.2.3.tgz",\n  "integrity": "sha512-${r.str(B64, 86)}==",\n  "dev": true\n}`,
  }),
  yarn_lock: (r) => ({
    name: "yarn.lock entry",
    text: `"@babel/core@^7.${r.int(0, 30)}.0":\n  version "7.${r.int(0, 30)}.${r.int(0, 9)}"\n  resolved "https://registry.yarnpkg.com/@babel/core/-/core-7.24.0.tgz"\n  integrity sha512-${r.str(B64, 86)}==`,
  }),
  pnpm_lock: (r) => ({
    name: "pnpm-lock entry",
    text: `  /vitest@${r.int(1, 5)}.${r.int(0, 9)}.${r.int(0, 9)}:\n    resolution: {integrity: sha512-${r.str(B64, 86)}==}\n    engines: {node: '>=18'}`,
  }),
  go_sum: (r) => ({
    name: "go.sum",
    text: `github.com/stretchr/testify v1.${r.int(1, 9)}.0 h1:${r.str(B64, 43)}=\ngithub.com/stretchr/testify v1.8.4/go.mod h1:${r.str(B64, 43)}=`,
  }),
  cargo_lock: (r) => ({
    name: "Cargo.lock",
    text: `[[package]]\nname = "serde"\nversion = "1.0.${r.int(100, 220)}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${r.str(HEX, 64)}"`,
  }),
  poetry_lock: (r) => ({
    name: "poetry.lock",
    text: `files = [\n    {file = "requests-2.31.0-py3-none-any.whl", hash = "sha256:${r.str(HEX, 64)}"},\n]`,
  }),
  docker_digest: (r) => ({
    name: "docker digest",
    text: `FROM node:22-alpine@sha256:${r.str(HEX, 64)}\nRUN corepack enable`,
  }),
  uuid_code: (r) => ({
    name: "uuids in code",
    text: `const ids = ["${uuid(r)}", "${uuid(r)}"];\nawait db.insert(users).values({ id: "${uuid(r)}", name: "test" });`,
  }),
  uuid_log: (r) => ({
    name: "uuid log",
    text: `[info] request ${uuid(r)} completed in ${r.int(3, 900)}ms (trace_id=${r.str(HEX, 32)})`,
    allow: ["high_entropy"],
  }),
  data_uri: (r) => ({
    name: "base64 image",
    text: `<img src="data:image/png;base64,${r.str(B64, 400)}==" alt="logo" />`,
  }),
  css_hash: (r) => ({
    name: "css asset hashes",
    text: `.hero{background:url(/assets/hero.${r.str(HEX, 8)}.webp)}\n<link rel="stylesheet" href="/_next/static/css/${r.str(HEX, 16)}.css">\n<script src="/assets/index-${r.str(ALNUM, 8)}.js"></script>`,
  }),
  minified_js: (r) => ({
    name: "minified js",
    text: `!function(e,t){"object"==typeof exports?module.exports=t():e.lib=t()}(this,function(){var e=${r.int(1, 99)},t=function(n){return n*e};return{a:t,b:"${r.str(LOWER, 6)}"}});var o=Object.defineProperty,i=(e,t)=>o(e,"name",{value:t,configurable:!0});`,
  }),
  sourcemap: (r) => ({
    name: "source map",
    text: `{"version":3,"file":"index.js","mappings":"AAAA,SAASA,${r.str("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", 6)};AACA,OAAO,KAAK","names":["foo","bar"]}`,
  }),
  git_log: (r) => ({
    name: "git log oneline",
    text: `${r.str(HEX, 7)} fix: handle abort in retry loop\n${r.str(HEX, 7)} chore: bump vitest to 5.1.2\n${r.str(HEX, 7)} feat(cli): add --no-ner flag`,
    allow: ["git_sha"],
  }),
  git_log_bots: (r) => ({
    name: "git log with bot and Claude co-authors",
    text: `commit ${r.str(HEX, 40)}\nAuthor: dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>\nDate:   Tue Nov 18 10:00:00 2026 +0000\n\n    chore(deps): bump vitest from 5.1.1 to 5.1.2\n\n    Signed-off-by: dependabot[bot] <support@github.com>\n    Co-Authored-By: Claude Opus 4.5 <noreply@anthropic.com>\n    Co-authored-by: GitHub <noreply@github.com>`,
    allow: ["git_sha"],
  }),
  git_status: () => ({
    name: "git status",
    text: "On branch main\nYour branch is up to date with 'origin/main'.\n\nChanges not staged for commit:\n\tmodified:   src/http.ts\n\tmodified:   test/http.test.ts",
  }),
  versions: (r) => ({
    name: "versions",
    text: `node v${r.int(18, 26)}.${r.int(0, 20)}.${r.int(0, 9)}\nnpm ${r.int(8, 11)}.${r.int(0, 9)}.${r.int(0, 9)}\nChrome/120.0.6099.${r.int(100, 200)} Safari/537.36\nversion 1.2.3.4 released\npython==3.12.1`,
  }),
  semver_ranges: () => ({
    name: "semver",
    text: `"dependencies": {"react": "^19.3.0", "zod": "~4.6.7", "ink": ">=8.0.0 <9", "@types/node": "26.6.11"}`,
  }),
  timestamps: (r) => ({
    name: "timestamps",
    text: `2026-11-${String(r.int(10, 28))}T10:${r.int(10, 59)}:${r.int(10, 59)}.123Z INFO server started pid=${r.int(1000, 99999)} port=3000\nepoch=${1700000000 + r.int(0, 9e7)} elapsed_ms=${r.int(1, 99999)}`,
  }),
  stack_trace: (r) => ({
    name: "stack trace",
    text: `Error: ECONNRESET\n    at TLSSocket.onConnectEnd (node:_tls_wrap:${r.int(1000, 1800)}:19)\n    at retry (src/http.ts:${r.int(10, 300)}:${r.int(1, 80)})\n    at processTicksAndRejections (node:internal/process/task_queues:105:5)`,
  }),
  long_identifiers: (r) => ({
    name: "long identifiers",
    text: `export const DEFAULT_MAX_TOOL_RESULT_BYTES = 64 * 1024;\nfunction createPostgresConnectionPoolWithRetries() {}\nconst useInfiniteScrollPaginationQuery = ${r.int(1, 9)};\nclass AbstractSingletonProxyFactoryBean {}\nget_user_profile_by_external_identifier_v2()`,
  }),
  env_references: () => ({
    name: "env references",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions syntax is the test input
    text: "const key = process.env.OPENAI_API_KEY;\napiKey: import.meta.env.VITE_PUBLIC_KEY,\n  token: ${{ secrets.NPM_TOKEN }}\nexport API_KEY=$API_KEY\npassword: <your-password>",
  }),
  env_placeholders: () => ({
    name: "env placeholders",
    text: "API_KEY=your-api-key-here\nSECRET_KEY=changeme\nDATABASE_URL=postgres://user:password@localhost:5432/app\nJWT_SECRET=\nREDIS_URL=redis://localhost:6379",
  }),
  test_cards: () => ({
    name: "stripe test cards",
    text: "Use 4242 4242 4242 4242 with any future date, or 4000 0566 5566 5556 for debit.",
  }),
  example_emails: () => ({
    name: "example emails",
    text: "Invite alice@example.com and bob@example.org; noreply@anthropic.com co-authored.\n@decorator\n@types/node@26.6.11\nicon@2x.png",
  }),
  local_urls: (r) => ({
    name: "local urls",
    text: `http://localhost:${r.int(3000, 9000)}/api\nhttp://127.0.0.1:5432\nhttp://192.168.1.${r.int(2, 250)}:8080\nhttp://10.0.${r.int(0, 9)}.${r.int(1, 250)}/health\n[::1]:3000`,
  }),
  hex_colors: (r) => ({
    name: "colors",
    text: `--primary: #${r.str(HEX, 6)};\n--accent: #${r.str(HEX, 8)};\ncolor: rgb(${r.int(0, 255)}, ${r.int(0, 255)}, ${r.int(0, 255)});`,
  }),
  ml_floats: (r) => ({
    name: "floats",
    text: `weights = [${Array.from({ length: 6 }, () => (r.next() * 2 - 1).toFixed(6)).join(", ")}]\nloss: 0.${r.str(DIGITS, 6)}, lr: 3e-4`,
  }),
  sql: () => ({
    name: "sql",
    text: "CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, created_at timestamptz DEFAULT now());",
  }),
  k8s_yaml: () => ({
    name: "k8s yaml",
    text: "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: api\nspec:\n  replicas: 3\n  template:\n    spec:\n      containers:\n        - name: api\n          image: ghcr.io/org/api:1.4.2\n          ports:\n            - containerPort: 8080",
  }),
  line_numbers: (r) => ({
    name: "line numbers",
    text: `src/http.ts:${r.int(1, 999)}:${r.int(1, 99)} - error TS2345\n  ${r.int(100, 999)} | const x = 1;\nL${r.int(10, 400)}-L${r.int(401, 900)}`,
  }),
  numbers: (r) => ({
    name: "numeric ids",
    text: `order #${r.int(100000, 999999)} total 1234.56\nissue #${r.int(1000, 99999)}\nPID ${r.int(1000, 65000)}\nsize 1048576 bytes\nduration 1830000`,
  }),
  prose: () => ({
    name: "prose",
    text: "The retry logic was flaky because the timer fired after the abort signal. I refactored it to use an AbortController and added a regression test that runs 1000 iterations.",
  }),
  public_github_link: () => ({
    name: "public link",
    text: "See https://github.com/vitest-dev/vitest/issues/4321 and https://nodejs.org/api/test.html for details.",
  }),
  hashes_in_tests: (r) => ({
    name: "sha256 expectation",
    text: `expect(sha256("abc")).toBe("${r.str(HEX, 64)}");`,
  }),
  base64_json: (r) => ({
    name: "base64 payload in test",
    text: `const fixture = Buffer.from("${Buffer.from(JSON.stringify({ hello: "world", n: r.int(1, 99) })).toString("base64")}", "base64");`,
  }),
  cuid_ids: (r) => ({
    name: "cuid/nanoid ids",
    text: `id: "c${r.str(LOWER + DIGITS, 24)}"\nslug: "${r.str(LOWER, 5)}-${r.str(LOWER, 6)}-${r.str(LOWER, 4)}"`,
    allow: ["high_entropy"],
  }),
  css_modules: (r) => ({
    name: "css modules",
    text: `<div class="Button_root__${r.str(ALNUM, 5)} Button_primary__${r.str(ALNUM, 5)}">`,
  }),
  tailwind: () => ({
    name: "tailwind classes",
    text: 'className="flex min-h-screen flex-col items-center justify-between p-24 md:grid-cols-[minmax(0,1fr)_320px]"',
  }),
  python_code: () => ({
    name: "python",
    text: "def retry(fn, attempts=3):\n    for attempt in range(attempts):\n        try:\n            return fn()\n        except TimeoutError as e:  # noqa: PERF203\n            time.sleep(2 ** attempt)\n    raise RuntimeError('exhausted')",
  }),
  private_ips: (r) => ({
    name: "private ips",
    text: `inet 192.168.${r.int(0, 255)}.${r.int(1, 254)} netmask 0xffffff00 broadcast 192.168.1.255\ninet 10.${r.int(0, 255)}.${r.int(0, 255)}.${r.int(1, 254)}\ninet6 fe80::1c2a:3bff:fe4d:5e6f%en0 prefixlen 64`,
  }),
  dates: () => ({
    name: "dates",
    text: "Released 2026-11-20. Due 11/28/2026. Meeting on 2026/12/01 at 10:30.",
  }),
  cpp_scopes: () => ({
    name: "c++ scopes",
    text: "std::vector<int> v; boost::asio::io_context ctx; Foo::Bar::baz(); a::b::c",
  }),
  times: () => ({ name: "times", text: "00:00:12:34 elapsed; 12:30:45 local; 1:2:3:4:5:6" }),
  epoch_ms_args: (r) => ({
    name: "epoch milliseconds in arguments",
    text: "scheduled",
    args: {
      created_at: 1_700_000_000_000 + r.int(0, 90_000_000_000),
      expires_at_ms: 1_760_000_000_000 + r.int(0, 90_000_000_000),
      since: 1_700_000_000 + r.int(0, 90_000_000),
    },
  }),
  pid_args: (r) => ({
    name: "pids and ports in arguments",
    text: "kill",
    args: { pid: r.int(100, 4_194_304), ppid: r.int(1, 99_999), port: r.int(1024, 65_535) },
  }),
  byte_size_args: (r) => ({
    name: "byte sizes in arguments",
    text: "upload",
    args: {
      size: r.pick([
        1_048_576, 104_857_600, 268_435_456, 1_073_741_824, 2_147_483_648, 4_294_967_296,
      ]),
      bytes: r.int(1_000_000, 9_900_000_000),
      limits: { max_body_bytes: r.int(10_000_000, 5_000_000_000), timeout_ms: 600_000 },
    },
  }),
  order_id_args: (r) => ({
    name: "order and record ids in arguments",
    text: "lookup",
    args: {
      order_id: r.int(5_000_000_000_000, 6_500_000_000_000),
      order_number: r.int(1_000_000, 99_999_999),
      line_items: [{ id: r.int(10_000_000_000, 40_000_000_000), quantity: r.int(1, 9) }],
      issue_id: r.int(1_000_000_000, 3_000_000_000),
    },
  }),
  object_keys_args: (r) => ({
    name: "ordinary object keys",
    text: "config",
    args: {
      headers: { "Content-Type": "application/json", "X-Request-Id": uuid(r) },
      env: { NODE_ENV: "test", PORT: "3000", LOG_LEVEL: "debug" },
      "src/http.ts": { line: r.int(1, 400) },
      [`${r.int(2000, 2030)}-11-20`]: "release",
    },
  }),
  hex_digests: (r) => ({
    name: "hex digests, etags and object ids",
    text: r.pick([
      `MD5 (release.tar.gz) = ${r.hex(32)}`,
      `md5: ${r.hex(32)}`,
      `ETag: "${r.hex(32)}"`,
      `etag = "${r.hex(32)}"`,
      `{"_id": "${r.hex(24)}", "ownerId": "${r.hex(32)}"}`,
      `ObjectId("${r.hex(24)}")`,
      `${r.hex(64)}  dist/app.tar.gz`,
      `${r.hex(32)}  ./build/index.js`,
      `"requestId": "${r.hex(32)}"`,
      `trace_id=${r.hex(32)} span_id=${r.hex(16)}`,
      `sha256: ${r.hex(64)}`,
      `"checksum": "${r.hex(64)}"`,
      `commit: ${r.hex(40)}`,
      `"uuid": "${r.hex(32)}"`,
    ]),
    // A 40-character hex after "commit" is a git SHA by design (replaced by a fake SHA).
    allow: ["git_sha"],
  }),
  system_paths: (r) => ({
    name: "system and toolchain paths",
    text: r.pick([
      "export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH",
      "which python3 -> /usr/local/bin/python3",
      "Using /opt/conda/envs/py311/bin/python",
      "ls /Volumes/Macintosh HD/Applications",
      "mounted /mnt/c/Windows/System32",
      "DocumentRoot /var/www/html",
      "/opt/hostedtoolcache/node/20.11.0/x64/bin/node",
      "data_dir = /data/postgres/16/main",
      "cp dist/* /srv/www/htdocs/",
      '<img src="/media/logo.png">',
    ]),
  }),
  windows_paths: (r) => ({
    name: "Windows, WSL and Git Bash system paths",
    text: r.pick([
      "/c/Program Files/Git/bin/bash.exe --login",
      "export PATH=/mnt/c/Program Files/nodejs:$PATH",
      'cd "C:\\Program Files (x86)\\Steam"',
      "C:\\Users\\Public\\Documents\\shared.txt",
      "/mnt/c/Users/Default/AppData/Local",
      "/mnt/c/Users/All Users/Microsoft",
      "/mnt/data/models/llama.gguf",
      "/mnt/c/Windows/System32/cmd.exe",
      "/c/Windows/System32/drivers/etc/hosts",
    ]),
  }),
  public_mcp_tools: (r) => ({
    name: "public MCP tools",
    text: "ok",
    toolName: r.pick([
      "mcp__github__create_pull_request",
      "mcp__context7__get-library-docs",
      "mcp__playwright__browser_navigate",
      "mcp__sequential-thinking__sequentialthinking",
      "mcp__claude_ai_Linear__list_issues",
      "mcp__plugin_playwright_playwright__browser_click",
      "mcp__sentry__get_issue_details",
    ]),
    args: { q: "retry" },
  }),
  public_models: (r) => ({
    name: "public model ids",
    text: "ok",
    model: r.pick([
      "claude-opus-4-5-20251101",
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "claude-sonnet-4-5@20250929",
      "gpt-5.1-codex",
      "~anthropic/claude-sonnet-latest",
      "accounts/fireworks/models/llama-v3p1-70b-instruct",
      "moonshotai/Kimi-K2-Instruct-0905",
      "gemini-2.5-pro",
    ]),
    args: {},
  }),
  // Structured output with name-like keys and columns that holds no person (§R16).
  ci_jobs_json: (r) => ({
    name: "CI jobs as JSON",
    text: "ok",
    args: { command: "gh run view --json jobs" },
    result: JSON.stringify({
      jobs: r
        .pick([
          ["Build and test", "Lint", "Typecheck"],
          ["Build And Test", "Run Tests", "Set Up Node"],
          ["Install Dependencies", "Deploy Preview", "Release Please"],
          ["CodeQL", "Dependency Review", "Close Stale Issues"],
          ["Unit Tests", "Smoke Tests", "Publish Package"],
        ])
        .map((name, i) => ({
          name,
          conclusion: "success",
          steps: [{ name: "Checkout Code", number: i + 1 }, { name: "Setup Pnpm" }],
        })),
    }),
  }),
  package_json: (r) => ({
    name: "package.json",
    text: "ok",
    args: { command: "cat package.json" },
    result: JSON.stringify(
      {
        name: r.pick(["@acme/web", "falcon-api", "lodash", "my-app"]),
        version: `${r.int(0, 9)}.${r.int(0, 30)}.${r.int(0, 9)}`,
        description: "A Fast HTTP Client",
        author: r.pick(["Vercel", "Microsoft Corporation", "Google LLC", "OpenJS Foundation"]),
        contributors: ["dependabot[bot]"],
        scripts: { build: "tsc -b", test: "vitest run" },
        dependencies: { react: "^19.0.0", zod: "^3.23.8" },
      },
      null,
      2,
    ),
  }),
  enum_json: (r) => ({
    name: "enum-like JSON values",
    text: "ok",
    args: { command: "curl -s localhost:3000/api/me" },
    result: JSON.stringify({
      user: r.pick(["Admin", "Guest", "System", "Anonymous", "Default"]),
      name: r.pick(["Default", "Pro Plan", "Main", "Starter Plan", "Untitled"]),
      display_name: r.pick(["Admin", "Default Workspace", "Team Plan", "Production"]),
      owner: r.pick(["Organization", "System", "Admin User", "Unknown"]),
      status: r.pick(["Active", "Pending Review", "Archived"]),
      contact: r.pick(["Support Team", "Sales", "Billing"]),
    }),
  }),
  tool_json: (r) => ({
    name: "tool and package listings as JSON",
    text: "ok",
    args: {
      command: r.pick(["pnpm list --json", "docker inspect web-1", "kubectl get pods -o json"]),
    },
    result: r.pick([
      '[{"name":"@acme/web","version":"1.0.0","dependencies":{"react":{"version":"19.0.0"}}}]',
      '[{"Name":"/web-1","Config":{"User":"node","Image":"postgres:16-alpine"}}]',
      '{"items":[{"metadata":{"name":"web-7d9f8c-x2x9z","namespace":"default"}}]}',
      '{"extensions":[{"displayName":"Docker Explorer"},{"displayName":"GitHub Pull Requests"},{"displayName":"Prettier - Code formatter"}]}',
      '{"parameters":[{"name":"Authorization","in":"header"},{"name":"X-Request-Id","in":"header"}]}',
      '{"author":{"login":"octocat"},"title":"Fix Retry Loop","assignees":[{"login":"hubot"}]}',
    ]),
  }),
  tables_no_people: (r) => ({
    name: "tables without people",
    text: "ok",
    args: { command: "psql -c 'select * from plans'" },
    result: r.pick([
      " id |     name      | price\n----+---------------+-------\n  1 | Starter Plan  |     0\n  2 | Pro Plan      |    20\n(2 rows)",
      "| Name | Version | License |\n|---|---|---|\n| react | 19.0.0 | MIT |\n| Next.js | 15.1.0 | MIT |\n| React Router | 7.0.0 | MIT |",
      "name,version,license\nlodash,4.17.21,MIT\nzod,3.23.8,MIT\n",
      "+----+-----------+\n| id | user      |\n+----+-----------+\n|  1 | root      |\n|  2 | admin     |\n+----+-----------+",
      "| Step | Status |\n|---|---|\n| Run Tests | ok |\n| Build Image | ok |",
      "Name\tStatus\nweb\tRunning\napi\tStopped\n",
    ]),
  }),
  // Review before 0.4.0: phrases under name keys, plain-word MCP servers, YAML, TOML, keyword
  // arguments and SQL without people, Windows system folders before a prompt.
  placeholder_phrases: (r) => {
    const phrase = r.pick([
      "Hello World",
      "San Francisco",
      "Getting Started",
      "Rich Text",
      "Material Icons",
      "Roboto Mono",
      "Stack Overflow",
      "Hacker News",
      "Breaking Change",
      "Needs Repro",
    ]);
    return {
      name: "placeholder phrases under name keys",
      text: "ok",
      toolName: "mcp__github__get_file_contents",
      args: { old_string: `h1 = "${phrase}"`, new_string: 'h1 = "Hi"' },
      result: JSON.stringify([{ name: phrase, labels: [{ name: phrase }] }, { title: phrase }]),
    };
  },
  plain_word_mcp_servers: (r) => ({
    name: "MCP servers named with plain words",
    text: "ok",
    toolName: r.pick([
      "mcp__context__resolve",
      "mcp__ref__ref_search_documentation",
      "mcp__browser__navigate",
      "mcp__magic__21st_magic_component_builder",
      "mcp__shadcn__get_add_command_for_items",
      "mcp__serena__find_symbol",
      "mcp__xcodebuild__build_sim",
      "mcp__mermaid__render",
      "mcp__semgrep__semgrep_scan",
      "mcp__snyk__snyk_code_scan",
      "mcp__unity__run_tests",
      "mcp__blender__get_scene_info",
      "mcp__posthog__query-run",
      "mcp__desktop-commander__read_file",
    ]),
    args: { q: "keep the context window small; the browser ref and magic numbers" },
    result: "The context window, browser, ref, magic, serena and unity scene are fine.",
  }),
  yaml_toml_no_people: (r) => ({
    name: "YAML and TOML without people",
    text: "ok",
    args: { command: "cat config" },
    result: r.pick([
      "name: CI\non: [push]\njobs:\n  test:\n    name: Build And Test\n    steps:\n      - name: Checkout Code\n      - name: Setup Node\n      - name: Run Tests\n      - name: Lighthouse CI",
      "name: Deploy Preview\non:\n  pull_request:\njobs:\n  deploy:\n    environment:\n      name: Preview Env\n    steps:\n      - name: Upload Coverage\n        uses: codecov/codecov-action@v4",
      '[package]\nname = "falcon-api"\nversion = "0.1.0"\nauthors = ["dependabot[bot]"]\n\n[[bin]]\nname = "server"',
      '[tool.poetry]\nname = "falcon"\nauthors = ["Falcon Team <team@falcon.dev>"]\n',
      "services:\n  web:\n    container_name: web\n    image: node:22\n  db:\n    image: postgres:16",
    ]),
  }),
  kwargs_and_sql_no_people: (r) => ({
    name: "keyword arguments and SQL without people",
    text: "ok",
    args: { command: "cat seed" },
    result: r.pick([
      'parser.add_argument("--name", default="Hello World")\napp = FastAPI(title="Falcon API")\nrun(name="Smoke Tests", retries=3)',
      "INSERT INTO plans (id, name, price) VALUES (1, 'Pro Plan', 20), (2, 'Starter Plan', 0);",
      "INSERT INTO events (id, kind, payload) VALUES (1, 'signup', '{\"ok\":true}');",
      "INSERT INTO users (id, username, role) VALUES (1, 'admin', 'Admin User'), (2, 'ci-bot', 'System');",
      'Task(name="Build Docker Image", owner="Platform Team")',
    ]),
  }),
  windows_prompts: (r) => ({
    name: "Windows prompts in system folders",
    text: r.pick([
      "PS C:\\Users\\Public> dir",
      "C:\\Users\\Default>echo %CD%",
      "C:\\Program Files\\Git>git --version",
      "PS C:\\Windows\\System32> whoami",
    ]),
  }),
  storage_local: () => ({
    name: "js .local",
    text: "chrome.storage.local.get(['key']); this.local = true; settings.local.enabled",
  }),
};

/** Builds `n` items per generator. */
export function buildFpCorpus(seed = 99, n = 6): FpItem[] {
  const r = new Rng(seed);
  const out: FpItem[] = [];
  for (const gen of Object.values(GENERATORS)) for (let i = 0; i < n; i++) out.push(gen(r));
  return out;
}
