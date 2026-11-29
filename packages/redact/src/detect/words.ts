/**
 * Word lists used to avoid over-redaction. All entries are lowercase.
 */

/** Whitespace-separated words; `_` stands for a space inside multi-word phrases. */
function set(words: string): Set<string> {
  return new Set(
    words
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w.replace(/_/g, " ")),
  );
}

/**
 * Identity hints equal to one of these are too generic to redact as free words
 * (they are still rewritten inside home paths, slugs and `~user`).
 */
export const COMMON_WORDS = set(`
  admin administrator root user users username guest default nobody daemon
  dev devs developer test tester tests demo example sample temp tmp public private shared
  ubuntu debian centos fedora alpine arch linux mac macos macbook imac pc desktop laptop server servers
  ec2-user vagrant runner build builder ci cd node app apps main master work code src git github docker
  owner info mail support team staff system service services web www api data local localhost home
  host hosts pi oracle postgres mysql redis www-data http https ssh ftp sftp operator worker
  the and for with will can may not but all any one two new old you your our their his her him
  are was were has had have this that these those then than them they what when where which who
  why how its it's into from over under about after before more most some such only own same
  out off now use used uses using set get put run go make made like just also back way well
  max min mark grant bill rose joy hope faith dawn summer june april august sky hunter chase lane
  dean drew frank gene guy jack pat ray rich rob sue ted wade ward young king bishop baker cook
  fisher hill wood stone green brown white black gray grey long little short rice price bell
  walker mason page case field ford hall park rock river lake star moon sun day night light
  love art may win key keys lock open close file files path paths line lines name names value
  true false null none nil void yes no ok okay hello hi hey thanks please sorry
  john jane doe foo bar baz qux quux alice bob carol dave eve mallory trent
`);

/** Hostnames that identify nothing (OS defaults). */
export const GENERIC_HOSTNAMES = set(`
  localhost localhost.localdomain mac macbook macbook-pro macbook-air imac mac-mini mac-studio mac-pro
  ubuntu debian raspberrypi desktop laptop pc computer server host docker-desktop
`);

/** Email providers whose domain is not identifying. */
export const PUBLIC_EMAIL_DOMAINS = set(`
  gmail.com googlemail.com outlook.com hotmail.com live.com msn.com yahoo.com ymail.com icloud.com
  me.com mac.com aol.com proton.me protonmail.com pm.me fastmail.com fastmail.fm hey.com gmx.com gmx.de
  gmx.net web.de mail.com zoho.com yandex.com yandex.ru qq.com 163.com 126.com tutanota.com tuta.io
  hushmail.com mailbox.org posteo.de users.noreply.github.com example.com example.org example.net
`);

/**
 * Well-known technology / company / product names that NER models love to tag as
 * ORG/PERSON/LOCATION in coding transcripts. Never redacted by NER.
 */
export const TECH_TERMS = set(`
  react reactjs node nodejs node.js deno bun npm pnpm yarn npx vite vitest jest mocha chai playwright cypress
  webpack rollup esbuild swc babel eslint prettier biome turbo turborepo nx lerna typescript javascript
  python java kotlin swift rust go golang ruby php perl scala elixir erlang haskell clojure dart flutter
  c# csharp f# lua julia zig nim ocaml r matlab sql graphql grpc protobuf json yaml toml xml html css sass
  scss less tailwind tailwindcss bootstrap redux zustand mobx jotai recoil rxjs lodash underscore jquery
  angular vue vuejs nuxt svelte sveltekit solid solidjs astro remix next next.js nextjs gatsby expo
  express fastify koa hono nestjs django flask fastapi rails laravel symfony spring springboot quarkus
  prisma drizzle typeorm sequelize knex mongoose zod yup trpc apollo relay urql axios fetch
  postgres postgresql mysql mariadb sqlite redis mongodb mongo dynamodb cassandra elasticsearch opensearch
  kafka rabbitmq nats clickhouse snowflake bigquery supabase firebase firestore clerk auth0 okta
  docker kubernetes k8s helm terraform pulumi ansible vagrant nginx apache caddy traefik envoy istio
  aws amazon gcp google azure microsoft apple meta facebook instagram twitter x linkedin github gitlab
  bitbucket vercel netlify railway heroku render fly fly.io cloudflare fastly akamai digitalocean linode
  hetzner stripe paypal braintree twilio sendgrid mailgun postmark resend slack discord teams zoom
  jira confluence linear notion figma sketch trello asana sentry datadog grafana prometheus newrelic
  honeycomb pagerduty opsgenie splunk loki tempo jaeger opentelemetry otel
  openai anthropic claude gpt chatgpt gemini bard llama mistral cohere groq xai grok deepseek qwen
  huggingface hugging_face ollama langchain llamaindex copilot cursor codex windsurf cline aider
  linux unix macos mac windows ubuntu debian fedora centos alpine arch android ios ipados watchos
  chrome chromium firefox safari edge opera brave electron tauri webkit blink v8 spidermonkey
  vscode vs_code visual_studio intellij webstorm pycharm xcode vim neovim emacs nano sublime atom zed
  git svn mercurial homebrew brew apt yum dnf pacman pip pipx poetry uv conda cargo rustup gradle maven
  ant make cmake bazel buck ninja meson llvm clang gcc msvc wasm webassembly
  rest http https tcp udp tls ssl ssh dns oauth oidc saml jwt cors csrf xss api sdk cli tui gui ui ux
  json-schema openapi swagger postman insomnia curl wget httpie
  s3 ec2 lambda cloudfront route53 iam sqs sns ecs eks fargate rds aurora cloudwatch bedrock sagemaker
  ink commander yargs chalk ora inquirer zx execa
  traces traces.host
`);

/** Countries / continents: too coarse to be identifying, very common in code (locales, tz). */
export const COARSE_LOCATIONS = set(`
  africa antarctica asia europe oceania australia america americas north south east west
  usa us u.s. u.s.a. united_states uk u.k. united_kingdom britain england scotland wales ireland
  canada mexico brazil argentina chile peru colombia venezuela germany france spain portugal italy
  netherlands belgium switzerland austria sweden norway denmark finland iceland poland czechia
  ukraine russia turkey greece israel egypt nigeria kenya south_africa india china japan korea
  south_korea north_korea taiwan singapore indonesia malaysia thailand vietnam philippines pakistan
  bangladesh iran iraq saudi_arabia uae new_zealand eu emea apac latam utc gmt pst est cet
`);
