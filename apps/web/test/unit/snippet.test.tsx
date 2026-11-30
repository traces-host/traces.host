import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Snippet } from "@/components/trace/trace-card";

describe("Snippet", () => {
  it("turns ts_headline markers (U+E000 / U+E001) into <mark> and leaves other text alone", () => {
    const html = renderToStaticMarkup(<Snippet text={"the importer now streams rows instead"} />);
    expect(html).toContain(">streams</mark>");
    expect(html.match(/<mark/g)).toHaveLength(1);
    expect(html).toContain("the importer now ");
  });

  it("renders unmarked text without any highlight", () => {
    const html = renderToStaticMarkup(<Snippet text="plain snippet" />);
    expect(html).not.toContain("<mark");
    expect(html).toContain("plain snippet");
  });
});
