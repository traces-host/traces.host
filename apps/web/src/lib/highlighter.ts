"use client";

import type { HighlighterCore, ThemedToken } from "shiki/core";

/**
 * Lazily loaded Shiki (fine-grained core + JavaScript regex engine: no WASM, so no
 * 'wasm-unsafe-eval' in the CSP). Languages load on first use. Output is tokens, rendered as
 * React elements — never HTML strings.
 */
type Loader = () => Promise<{ default: unknown }>;

const LANGS: Record<string, Loader> = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  dockerfile: () => import("shiki/langs/dockerfile.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
};

const ALIASES: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  console: "bash",
  shellscript: "bash",
  py: "python",
  rs: "rust",
  yml: "yaml",
  md: "markdown",
  patch: "diff",
  "c++": "cpp",
  cs: "csharp",
  rb: "ruby",
  kt: "kotlin",
  docker: "dockerfile",
  golang: "go",
  jsonc: "json",
  json5: "json",
};

export function resolveLang(lang: string | null | undefined): string | null {
  if (!lang) return null;
  const l = lang.toLowerCase().trim();
  const name = ALIASES[l] ?? l;
  return LANGS[name] ? name : null;
}

/** Above this size highlighting is skipped (plain text stays fast for huge tool outputs). */
export const MAX_HIGHLIGHT_CHARS = 60_000;

let core: Promise<HighlighterCore> | null = null;
const loaded = new Map<string, Promise<void>>();

function getCore(): Promise<HighlighterCore> {
  core ??= (async () => {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark] =
      await Promise.all([
        import("shiki/core"),
        import("shiki/engine/javascript"),
        import("shiki/themes/github-light.mjs"),
        import("shiki/themes/github-dark.mjs"),
      ]);
    return createHighlighterCore({
      themes: [light.default, dark.default],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    });
  })();
  return core;
}

export async function highlight(code: string, lang: string): Promise<ThemedToken[][] | null> {
  const name = resolveLang(lang);
  if (!name || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const h = await getCore();
  let p = loaded.get(name);
  if (!p) {
    p = LANGS[name]!().then((m) =>
      h.loadLanguage(m.default as Parameters<HighlighterCore["loadLanguage"]>[0]),
    );
    loaded.set(name, p);
  }
  await p;
  const r = h.codeToTokens(code, {
    lang: name,
    themes: { light: "github-light", dark: "github-dark" },
    defaultColor: false,
  });
  return r.tokens;
}
