import { QUALITY_PRESETS, SORTS } from "@traces-host/api-contract";
import { toSearchResponse } from "@traces-host/core-server";
import { AGENT_IDS, AGENT_LABELS, TOOL_KINDS } from "@traces-host/format";
import type { Metadata } from "next";
import Link from "next/link";
import { ExploreResults } from "@/components/explore/explore-results";
import { ExportButton } from "@/components/export-panel";
import { Button, buttonClasses } from "@/components/ui/button";
import { Checkbox, Input, Label, Select } from "@/components/ui/input";
import { cn } from "@/lib/cn";
import {
  activeFilterCount,
  exploreHref,
  parseExploreParams,
  type RawParams,
} from "@/lib/search-params";
import { getViewer } from "@/server/auth";
import { getServices } from "@/server/context";

export const metadata: Metadata = {
  title: "Explore traces",
  description:
    "Search published coding-agent traces by agent, model, language, tools, tokens, quality and author reputation.",
};

const SORT_LABELS: Record<(typeof SORTS)[number], string> = {
  relevance: "Relevance",
  hot: "Hot",
  top: "Top",
  new: "New",
};
const PRESET_LABELS: Record<(typeof QUALITY_PRESETS)[number], string> = {
  all: "All",
  no_negatives: "No negatives (q ≥ 0.45, rep ≥ 0)",
  trusted: "Trusted (q ≥ 0.6, rep ≥ 50)",
};
const TOOL_KIND_LABELS: Record<string, string> = { ask_user: "ask user", mcp: "MCP" };

function Fieldset({ legend, children }: { legend: string; children: React.ReactNode }) {
  return (
    <fieldset className="flex flex-col gap-1.5 border-t border-border pt-3 first:border-t-0 first:pt-0">
      <legend className="mb-1 text-xs font-semibold tracking-wide text-fg-subtle uppercase">
        {legend}
      </legend>
      {children}
    </fieldset>
  );
}

export default async function ExplorePage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const raw = await searchParams;
  const { query, params, invalid } = parseExploreParams(raw);
  // Relevance without a query is meaningless → fall back to hot.
  if (query.sort === "relevance" && !query.q) query.sort = "hot";
  const services = await getServices();
  const authed = await getViewer();
  const viewer = authed?.viewer ?? null;
  const result = toSearchResponse(await services.search.search(query, viewer));
  const selected = (key: string) => new Set((params[key] ?? "").split(",").filter(Boolean));
  const agents = selected("agent");
  const toolKinds = selected("toolKind");
  const filterCount = activeFilterCount(params);
  const { sort: _sort, ...filter } = params;
  // Remount the results list whenever the query changes (resets "load more" state).
  const resultsKey = exploreHref(params);

  return (
    <div className="grid gap-8 lg:grid-cols-[17rem_1fr]">
      <aside
        aria-label="Filters"
        className="lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:overflow-y-auto lg:pr-1"
      >
        <form method="get" action="/explore" className="flex flex-col gap-4">
          {params.q ? <input type="hidden" name="q" value={params.q} /> : null}
          {params.sort ? <input type="hidden" name="sort" value={params.sort} /> : null}
          <div className="flex items-center justify-between">
            <h2 className="font-semibold">Filters{filterCount ? ` (${filterCount})` : ""}</h2>
            {filterCount ? (
              <Link
                href={exploreHref({ q: params.q ?? "", sort: params.sort ?? "" })}
                className="text-sm text-accent-text hover:underline"
              >
                Clear
              </Link>
            ) : null}
          </div>

          <Fieldset legend="Agent">
            {AGENT_IDS.map((a) => (
              <label key={a} className="flex items-center gap-2 text-sm">
                <Checkbox name="agent" value={a} defaultChecked={agents.has(a)} /> {AGENT_LABELS[a]}
              </label>
            ))}
          </Fieldset>

          <Fieldset legend="Model & language">
            <Label htmlFor="f-model" className="sr-only">
              Model
            </Label>
            <Input
              id="f-model"
              name="model"
              placeholder="Model, e.g. claude-sonnet-4-5"
              defaultValue={params.model ?? ""}
            />
            <Label htmlFor="f-language" className="sr-only">
              Languages
            </Label>
            <Input
              id="f-language"
              name="language"
              placeholder="Languages, e.g. typescript,rust"
              defaultValue={params.language ?? ""}
            />
            <Label htmlFor="f-tag" className="sr-only">
              Tags
            </Label>
            <Input
              id="f-tag"
              name="tag"
              placeholder="Tags, comma separated"
              defaultValue={params.tag ?? ""}
            />
            <Label htmlFor="f-author" className="sr-only">
              Author
            </Label>
            <Input
              id="f-author"
              name="author"
              placeholder="Author username"
              defaultValue={params.author ?? ""}
            />
          </Fieldset>

          <Fieldset legend="Tools used">
            <div className="grid grid-cols-2 gap-x-2 gap-y-1.5">
              {TOOL_KINDS.map((k) => (
                <label key={k} className="flex items-center gap-2 text-sm">
                  <Checkbox name="toolKind" value={k} defaultChecked={toolKinds.has(k)} />{" "}
                  {TOOL_KIND_LABELS[k] ?? k}
                </label>
              ))}
            </div>
            <Label htmlFor="f-mintc" className="mt-1 text-xs text-fg-muted">
              Min tool calls
            </Label>
            <Input
              id="f-mintc"
              name="minToolCalls"
              type="number"
              min={0}
              inputMode="numeric"
              defaultValue={params.minToolCalls ?? ""}
            />
          </Fieldset>

          <Fieldset legend="Size & date">
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="f-mintok" className="text-xs text-fg-muted">
                  Min tokens
                </Label>
                <Input
                  id="f-mintok"
                  name="minTokens"
                  type="number"
                  min={0}
                  step={1000}
                  inputMode="numeric"
                  defaultValue={params.minTokens ?? ""}
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="f-maxtok" className="text-xs text-fg-muted">
                  Max tokens
                </Label>
                <Input
                  id="f-maxtok"
                  name="maxTokens"
                  type="number"
                  min={0}
                  step={1000}
                  inputMode="numeric"
                  defaultValue={params.maxTokens ?? ""}
                />
              </div>
            </div>
            <Label htmlFor="f-since" className="text-xs text-fg-muted">
              Published since
            </Label>
            <Input id="f-since" name="since" type="date" defaultValue={params.since ?? ""} />
          </Fieldset>

          <Fieldset legend="Quality">
            <Label htmlFor="f-preset" className="text-xs text-fg-muted">
              Preset
            </Label>
            <Select id="f-preset" name="preset" defaultValue={params.preset ?? ""}>
              <option value="">Default</option>
              {QUALITY_PRESETS.map((p) => (
                <option key={p} value={p}>
                  {PRESET_LABELS[p]}
                </option>
              ))}
            </Select>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="f-minrep" className="text-xs text-fg-muted">
                  Min author rep
                </Label>
                <Input
                  id="f-minrep"
                  name="minRep"
                  type="number"
                  inputMode="numeric"
                  defaultValue={params.minRep ?? ""}
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="f-minq" className="text-xs text-fg-muted">
                  Min quality
                </Label>
                <Input
                  id="f-minq"
                  name="minQuality"
                  type="number"
                  min={0}
                  max={1}
                  step={0.05}
                  inputMode="decimal"
                  defaultValue={params.minQuality ?? ""}
                />
              </div>
            </div>
            <Label htmlFor="f-reasoning" className="text-xs text-fg-muted">
              Reasoning
            </Label>
            <Select id="f-reasoning" name="reasoning" defaultValue={params.reasoning ?? ""}>
              <option value="">Any</option>
              <option value="raw">Raw reasoning</option>
              <option value="summary">Summarized reasoning</option>
              <option value="none">No reasoning</option>
            </Select>
            <label className="mt-1 flex items-center gap-2 text-sm">
              <Checkbox
                name="includeHidden"
                value="true"
                defaultChecked={params.includeHidden === "true"}
              />{" "}
              Include hidden (heavily downvoted)
            </label>
          </Fieldset>

          <Button type="submit" className="w-full">
            Apply filters
          </Button>
        </form>
      </aside>

      <section aria-labelledby="explore-title" className="flex min-w-0 flex-col gap-4">
        <h1 id="explore-title" className="sr-only">
          Explore traces
        </h1>
        <search>
          <form method="get" action="/explore" className="flex gap-2">
            {Object.entries(params)
              .filter(([k]) => k !== "q")
              .map(([k, v]) => (
                <input key={k} type="hidden" name={k} value={v} />
              ))}
            <Label htmlFor="q" className="sr-only">
              Search traces
            </Label>
            <Input
              id="q"
              name="q"
              type="search"
              placeholder="Search titles, prompts and tool output…"
              defaultValue={params.q ?? ""}
              className="h-10 text-base"
              maxLength={500}
            />
            <Button type="submit" size="lg">
              Search
            </Button>
          </form>
        </search>

        <div className="flex flex-wrap items-center gap-2">
          <nav
            aria-label="Sort"
            className="flex gap-1 rounded-lg border border-border bg-bg-subtle p-0.5"
          >
            {SORTS.filter((s) => s !== "relevance" || params.q).map((s) => (
              <Link
                key={s}
                href={exploreHref(params, { sort: s })}
                aria-current={query.sort === s ? "true" : undefined}
                className={cn(
                  "rounded-md px-3 py-1 text-sm",
                  query.sort === s
                    ? "bg-bg font-medium text-fg shadow-xs"
                    : "text-fg-muted hover:text-fg",
                )}
              >
                {SORT_LABELS[s]}
              </Link>
            ))}
          </nav>
          <div className="ml-auto">
            <ExportButton filter={filter} signedIn={Boolean(authed)} label="Export results" />
          </div>
        </div>

        {invalid.length ? (
          <p
            role="status"
            className="rounded-lg border border-warn/40 bg-warn-subtle px-3 py-2 text-sm text-warn-text"
          >
            Ignored invalid filter{invalid.length > 1 ? "s" : ""}: {invalid.join(", ")}.{" "}
            <Link href={exploreHref(params)} className="underline">
              Clean URL
            </Link>
          </p>
        ) : null}

        <ExploreResults
          key={resultsKey}
          initial={result}
          params={{ ...params, sort: query.sort }}
          viewerId={authed?.user.id ?? null}
        />
        {!authed ? (
          <p className="text-center text-sm text-fg-subtle">
            <Link href="/sign-in" className={buttonClasses({ variant: "link", size: "sm" })}>
              Sign in
            </Link>{" "}
            to vote, build collections and export datasets.
          </p>
        ) : null}
      </section>
    </div>
  );
}
