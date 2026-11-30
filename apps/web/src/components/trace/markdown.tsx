"use client";

import type { Element, ElementContent, Root, RootContent, Text } from "hast";
import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { parsePlaceholder, splitPlaceholders } from "@/lib/placeholders";
import { CodeBlock } from "./code-block";
import { RedactionChip } from "./redaction-chip";

/**
 * rehype plugin: splits text nodes on redaction placeholders into <span data-redaction> so
 * they render as chips. Code is skipped here (CodeBlock handles placeholders itself).
 */
function rehypeRedactions() {
  const visit = (node: Root | Element) => {
    const next: (RootContent | ElementContent)[] = [];
    for (const child of node.children) {
      if (child.type === "element") {
        if (child.tagName !== "pre" && child.tagName !== "code") visit(child);
        next.push(child);
      } else if (child.type === "text") {
        const parts = splitPlaceholders(child.value);
        if (parts.length === 1 && parts[0]!.type === "text") {
          next.push(child);
          continue;
        }
        for (const p of parts) {
          if (p.type === "text") next.push({ type: "text", value: p.value } satisfies Text);
          else
            next.push({
              type: "element",
              tagName: "span",
              properties: { dataRedaction: p.value },
              children: [{ type: "text", value: p.value }],
            } satisfies Element);
        }
      } else next.push(child);
    }
    node.children = next as typeof node.children;
  };
  return (tree: Root) => visit(tree);
}

const SAFE_PROTOCOLS = /^(https?:|mailto:|#|\/)/i;

const components: Components = {
  // Untrusted content: links never get a referrer or opener, and never run script URLs.
  a({ href, children }) {
    const safe = typeof href === "string" && SAFE_PROTOCOLS.test(href) ? href : undefined;
    if (!safe) return <span className="underline decoration-dotted">{children}</span>;
    return (
      <a href={safe} target="_blank" rel="nofollow noopener noreferrer ugc">
        {children}
      </a>
    );
  },
  // Remote images are never loaded from trace content (tracking pixels / privacy).
  img({ alt, src }) {
    return (
      <span className="rounded-xs bg-surface-container px-1.5 py-0.5 text-body-small text-on-surface-variant">
        [image{alt ? `: ${alt}` : ""}
        {typeof src === "string" && src ? ` — ${src.slice(0, 80)}` : ""}]
      </span>
    );
  },
  span(props) {
    const value = (props as { "data-redaction"?: string })["data-redaction"];
    if (typeof value === "string") {
      const parsed = parsePlaceholder(value);
      return (
        <RedactionChip
          segment={{
            type: "redaction",
            value,
            category: parsed?.category ?? "UNKNOWN",
            index: parsed?.index ?? null,
            detail: parsed?.detail ?? null,
          }}
        />
      );
    }
    return <span>{props.children}</span>;
  },
  pre({ children }) {
    return <>{children}</>;
  },
  code({ className, children, node }) {
    const text = String(children ?? "");
    const isBlock =
      (node?.position && node.position.start.line !== node.position.end.line) ||
      /language-/.test(className ?? "") ||
      text.includes("\n");
    if (!isBlock) {
      return (
        <code>
          {splitPlaceholders(text).map((s, i) =>
            s.type === "text" ? (
              s.value
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: positional segments
              <RedactionChip key={i} segment={s} />
            ),
          )}
        </code>
      );
    }
    const lang = /language-([\w+#-]+)/.exec(className ?? "")?.[1] ?? null;
    return <CodeBlock code={text.replace(/\n$/, "")} lang={lang} className="my-2" />;
  },
};

/** Markdown for untrusted trace text: no raw HTML (escaped as text), no images, safe links. */
export const Markdown = memo(function Markdown({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  return (
    <div className={className ?? "prose-th prose-sm-th"}>
      <ReactMarkdown
        skipHtml={false}
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeRedactions]}
        components={components}
        disallowedElements={["script", "style", "iframe", "object", "embed", "form", "input"]}
        unwrapDisallowed
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
