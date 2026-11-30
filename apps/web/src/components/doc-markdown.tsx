import Link from "next/link";
import type { ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { CodeBlock } from "@/components/trace/code-block";
import { rewriteDocHref, slugify } from "@/lib/docs";

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object" && "props" in node)
    return textOf((node as { props: { children?: ReactNode } }).props.children);
  return "";
}

function heading(Tag: "h2" | "h3" | "h4") {
  return function Heading({ children }: { children?: ReactNode }) {
    const id = slugify(textOf(children));
    return (
      <Tag id={id} className="group scroll-mt-24">
        {children}
        <a
          href={`#${id}`}
          className="ml-2 font-normal text-fg-subtle no-underline! opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
          aria-label="Link to this section"
        >
          #
        </a>
      </Tag>
    );
  };
}

const components: Components = {
  h2: heading("h2"),
  h3: heading("h3"),
  h4: heading("h4"),
  a({ href, children }) {
    const target = rewriteDocHref(href ?? "");
    if (target.startsWith("/") || target.startsWith("#"))
      return <Link href={target}>{children}</Link>;
    return (
      <a href={target} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  pre({ children }) {
    return <>{children}</>;
  },
  code({ className, children }) {
    const text = textOf(children);
    const lang = /language-([\w+#-]+)/.exec(className ?? "")?.[1];
    if (!lang && !text.includes("\n")) return <code>{children}</code>;
    return (
      <CodeBlock
        code={text.replace(/\n$/, "")}
        lang={lang ?? null}
        className="my-3"
        maxHeight="none"
      />
    );
  },
};

/** Server-rendered Markdown for our own docs (trusted, but raw HTML is still not rendered). */
export function DocMarkdown({ source }: { source: string }) {
  return (
    <div className="prose-th prose-docs">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} skipHtml>
        {source}
      </ReactMarkdown>
    </div>
  );
}
