import { QUALITY_PRESETS, SORTS } from "@traces-host/api-contract";
import { toSearchResponse } from "@traces-host/core-server";
import { AGENT_IDS, AGENT_LABELS, TOOL_KINDS } from "@traces-host/format";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { ExploreResults } from "@/components/explore/explore-results";
import { SearchLimitedNotice } from "@/components/explore/search-limited";
import { ExportButton } from "@/components/export-panel";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { ChevronDownIcon, SearchIcon } from "@/components/ui/icons";
import { Checkbox, Input, Label, Select } from "@/components/ui/input";
import { SegmentedNav } from "@/components/ui/segmented";
import { formatInt } from "@/lib/format";
import {
  activeFilterCount,
  exploreHref,
  parseExploreParams,
  type RawParams,
} from "@/lib/search-params";
import { getViewer } from "@/server/auth";
import { getServices } from "@/server/context";
import { limitPageSearch } from "@/server/page-limits";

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
  no_negatives: "No negatives (quality ≥ 0.45, rep ≥ 0)",
  trusted: "Trusted (quality ≥ 0.6, rep ≥ 50)",
};
const TOOL_KIND_LABELS: Record<string, string> = { ask_user: "ask user", mcp: "MCP" };

/** Collapsible filter group; starts open when one of its filters is active. */
function FilterGroup({
  legend,
  active = 0,
  children,
}: {
  legend: string;
  active?: number;
  children: ReactNode;
}) {
  return (
    <details
      open={active > 0}
      className="details-reset group border-t border-border first:border-t-0"
    >
      <summary className="flex cursor-pointer items-center gap-2 py-3 text-[13px] font-medium text-fg select-none">
        <span className="flex-1">{legend}</span>
        {active ? (
          <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-fg px-1 text-[11px] font-medium text-bg tabular-nums">
            {active}
          </span>
        ) : null}
        <ChevronDownIcon className="h-3.5 w-3.5 text-fg-subtle transition-transform group-open:rotate-180" />
      </summary>
      <fieldset className="flex flex-col gap-3 pb-4">
        <legend className="sr-only">{legend}</legend>
        {children}
      </fieldset>
    </details>
  );
}

function CheckRow({
  name,
  value,
  checked,
  children,
}: {
  name: string;
  value: string;
  checked: boolean;
  children: ReactNode;
}) {
  return (
    <label className="-mx-1.5 flex cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-1 text-sm text-fg-muted hover:bg-bg-muted hover:text-fg has-[:checked]:text-fg">
      <Checkbox name={name} value={value} defaultChecked={checked} />
      {children}
    </label>
  );
}

function SmallField({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Label htmlFor={id} className="text-xs font-normal text-fg-muted">
        {label}
      </Label>
      {children}
    </div>
  );
}

export default async function ExplorePage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const raw = await searchParams;
  const { query, params, invalid } = parseExploreParams(raw);
  // Relevance without a query is meaningless → fall back to hot.
  if (query.sort === "relevance" && !query.q) query.sort = "hot";
  // Same per-IP limit as GET /api/v1/traces, for searches the URL asks for.
  const limited = Object.keys(params).length > 0 ? await limitPageSearch("search") : null;
  const services = await getServices();
  const authed = await getViewer();
  const viewer = authed?.viewer ?? null;
  const result = limited
    ? { items: [], nextCursor: null, total: null }
    : toSearchResponse(await services.search.search(query, viewer));
  const selected = (key: string) => new Set((params[key] ?? "").split(",").filter(Boolean));
  const agents = selected("agent");
  const toolKinds = selected("toolKind");
  const filterCount = activeFilterCount(params);
  const { sort: _sort, ...filter } = params;
  // Remount the results list whenever the query changes (resets "load more" state).
  const resultsKey = exploreHref(params);
  const count = (...keys: string[]) => keys.filter((k) => params[k]).length;

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-3">
        <p className="text-fg-muted">
          Search published traces by agent, model, language, tools and quality.
        </p>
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
            <div className="relative min-w-0 flex-1">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-subtle" />
              <Input
                id="q"
                name="q"
                type="search"
                placeholder="Search titles, prompts and tool output"
                defaultValue={params.q ?? ""}
                className="h-10 pl-9 text-[15px]"
                maxLength={500}
              />
            </div>
            <Button type="submit" size="lg" variant="secondary">
              Search
            </Button>
          </form>
        </search>
      </header>

      <div className="grid gap-8 lg:grid-cols-[14.5rem_minmax(0,1fr)] lg:gap-10">
        <aside
          aria-label="Filters"
          className="lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:self-start lg:overflow-y-auto lg:pr-1"
        >
          <form method="get" action="/explore" className="flex flex-col">
            {params.q ? <input type="hidden" name="q" value={params.q} /> : null}
            {params.sort ? <input type="hidden" name="sort" value={params.sort} /> : null}
            <div className="flex h-8 items-center justify-between">
              <h2 className="text-sm font-semibold">Filters</h2>
              {filterCount ? (
                <Link
                  href={exploreHref({ q: params.q ?? "", sort: params.sort ?? "" })}
                  className="text-[13px] text-fg-muted hover:text-fg"
                >
                  Clear all
                </Link>
              ) : null}
            </div>

            <div className="mt-1 flex flex-col">
              <FilterGroup legend="Agent" active={count("agent")}>
                <div className="flex flex-col">
                  {AGENT_IDS.map((a) => (
                    <CheckRow key={a} name="agent" value={a} checked={agents.has(a)}>
                      {AGENT_LABELS[a]}
                    </CheckRow>
                  ))}
                </div>
              </FilterGroup>

              <FilterGroup
                legend="Model, language & author"
                active={count("model", "language", "tag", "author")}
              >
                <SmallField id="f-model" label="Model">
                  <Input
                    id="f-model"
                    name="model"
                    placeholder="claude-sonnet-4-5"
                    defaultValue={params.model ?? ""}
                  />
                </SmallField>
                <SmallField id="f-language" label="Languages">
                  <Input
                    id="f-language"
                    name="language"
                    placeholder="typescript, rust"
                    defaultValue={params.language ?? ""}
                  />
                </SmallField>
                <SmallField id="f-tag" label="Tags">
                  <Input
                    id="f-tag"
                    name="tag"
                    placeholder="debugging, refactor"
                    defaultValue={params.tag ?? ""}
                  />
                </SmallField>
                <SmallField id="f-author" label="Author">
                  <Input
                    id="f-author"
                    name="author"
                    placeholder="username"
                    defaultValue={params.author ?? ""}
                  />
                </SmallField>
              </FilterGroup>

              <FilterGroup legend="Tools used" active={count("toolKind", "minToolCalls")}>
                <div className="grid grid-cols-2 gap-x-3">
                  {TOOL_KINDS.map((k) => (
                    <CheckRow key={k} name="toolKind" value={k} checked={toolKinds.has(k)}>
                      {TOOL_KIND_LABELS[k] ?? k}
                    </CheckRow>
                  ))}
                </div>
                <SmallField id="f-mintc" label="Min tool calls">
                  <Input
                    id="f-mintc"
                    name="minToolCalls"
                    type="number"
                    min={0}
                    inputMode="numeric"
                    defaultValue={params.minToolCalls ?? ""}
                  />
                </SmallField>
              </FilterGroup>

              <FilterGroup legend="Size & date" active={count("minTokens", "maxTokens", "since")}>
                <div className="grid grid-cols-2 gap-2">
                  <SmallField id="f-mintok" label="Min tokens">
                    <Input
                      id="f-mintok"
                      name="minTokens"
                      type="number"
                      min={0}
                      step={1000}
                      inputMode="numeric"
                      defaultValue={params.minTokens ?? ""}
                    />
                  </SmallField>
                  <SmallField id="f-maxtok" label="Max tokens">
                    <Input
                      id="f-maxtok"
                      name="maxTokens"
                      type="number"
                      min={0}
                      step={1000}
                      inputMode="numeric"
                      defaultValue={params.maxTokens ?? ""}
                    />
                  </SmallField>
                </div>
                <SmallField id="f-since" label="Published since">
                  <Input id="f-since" name="since" type="date" defaultValue={params.since ?? ""} />
                </SmallField>
              </FilterGroup>

              <FilterGroup
                legend="Quality"
                active={count("preset", "minRep", "minQuality", "reasoning", "includeHidden")}
              >
                <SmallField id="f-preset" label="Preset">
                  <Select id="f-preset" name="preset" defaultValue={params.preset ?? ""}>
                    <option value="">Default</option>
                    {QUALITY_PRESETS.map((p) => (
                      <option key={p} value={p}>
                        {PRESET_LABELS[p]}
                      </option>
                    ))}
                  </Select>
                </SmallField>
                <div className="grid grid-cols-2 gap-2">
                  <SmallField id="f-minrep" label="Min author rep">
                    <Input
                      id="f-minrep"
                      name="minRep"
                      type="number"
                      inputMode="numeric"
                      defaultValue={params.minRep ?? ""}
                    />
                  </SmallField>
                  <SmallField id="f-minq" label="Min quality">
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
                  </SmallField>
                </div>
                <SmallField id="f-reasoning" label="Reasoning">
                  <Select id="f-reasoning" name="reasoning" defaultValue={params.reasoning ?? ""}>
                    <option value="">Any</option>
                    <option value="raw">Raw reasoning</option>
                    <option value="summary">Summarized reasoning</option>
                    <option value="none">No reasoning</option>
                  </Select>
                </SmallField>
                <CheckRow
                  name="includeHidden"
                  value="true"
                  checked={params.includeHidden === "true"}
                >
                  Include hidden (heavily downvoted)
                </CheckRow>
              </FilterGroup>
            </div>

            <Button type="submit" variant="outline" className="mt-3 w-full">
              Apply filters
            </Button>
          </form>
        </aside>

        <section aria-labelledby="explore-title" className="flex min-w-0 flex-col gap-4">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <SegmentedNav
              label="Sort"
              items={SORTS.filter((s) => s !== "relevance" || params.q).map((s) => ({
                href: exploreHref(params, { sort: s }),
                label: SORT_LABELS[s],
                current: query.sort === s,
              }))}
            />
            {result.total !== null ? (
              <span className="text-[13px] text-fg-subtle tabular-nums">
                {formatInt(result.total)} {result.total === 1 ? "trace" : "traces"}
              </span>
            ) : null}
            <div className="ml-auto">
              <ExportButton filter={filter} signedIn={Boolean(authed)} label="Export results" />
            </div>
          </div>

          {invalid.length ? (
            <Callout tone="warn">
              <p>
                Ignored invalid filter{invalid.length > 1 ? "s" : ""}: {invalid.join(", ")}.{" "}
                <Link href={exploreHref(params)} className="font-medium underline">
                  Clean up the URL
                </Link>
              </p>
            </Callout>
          ) : null}

          {limited ? (
            <SearchLimitedNotice retryAfterSec={limited.retryAfterSec} />
          ) : (
            <ExploreResults
              key={resultsKey}
              initial={result}
              params={{ ...params, sort: query.sort }}
              viewerId={authed?.user.id ?? null}
            />
          )}
          {!authed ? (
            <p className="text-center text-sm text-fg-subtle">
              <Link href="/sign-in" className="font-medium text-fg-muted underline hover:text-fg">
                Sign in
              </Link>{" "}
              to vote, build collections and export datasets.
            </p>
          ) : null}
        </section>
      </div>
    </div>
  );
}
