import { AGENT_IDS, type AgentId } from "@traces-host/format";
import type { SessionRef } from "@traces-host/parsers";
import { Box, Text, useInput } from "ink";
import { useEffect, useMemo, useState } from "react";
import type { DisplaySummary } from "../core/sessions.js";
import { compactNumber, pad, relativeTime } from "../util/format.js";
import { fuzzyScore } from "../util/fuzzy.js";
import { AGENT_LABEL, AgentBadge, KeyHint, useTheme } from "./theme.js";
import type { SessionRow } from "./types.js";

export interface PickerProps {
  rows: SessionRow[];
  summaries: ReadonlyMap<string, DisplaySummary | Error>;
  selected: ReadonlySet<string>;
  width: number;
  height: number;
  loading: boolean;
  notice?: string | null;
  initialAgent?: AgentId | null;
  now: number;
  onToggle(key: string): void;
  onSetSelected(keys: string[], selected: boolean): void;
  onContinue(keys: string[]): void;
  onPreview(ref: SessionRef): void;
  onQuit(): void;
  /** Rows currently on screen (lazy summaries); `all` when a filter needs every title. */
  onVisible(refs: SessionRef[], all: boolean): void;
}

const STATE_LABEL: Record<SessionRow["state"], string> = {
  new: "new",
  uploaded: "uploaded",
  changed: "changed",
  active: "active",
};

interface Columns {
  title: number;
  project: number;
  model: number;
  showProject: boolean;
  showModel: boolean;
}

function layout(width: number): Columns {
  // cursor+check(3) + agent(9) + date(10) + msgs(6) + tokens(8) + state(9)
  const fixed = 3 + 9 + 10 + 6 + 8 + 9;
  const showModel = width >= 110;
  const showProject = width >= 90;
  const project = showProject ? 15 : 0;
  const model = showModel ? 17 : 0;
  const title = Math.max(10, width - fixed - project - model - 2);
  return { title, project, model, showProject, showModel };
}

export function filterRows(
  rows: SessionRow[],
  summaries: ReadonlyMap<string, DisplaySummary | Error>,
  query: string,
  agent: AgentId | null,
): SessionRow[] {
  const byAgent = agent ? rows.filter((r) => r.ref.agent === agent) : rows;
  if (!query.trim()) return byAgent;
  const scored: { row: SessionRow; score: number; idx: number }[] = [];
  byAgent.forEach((row, idx) => {
    const s = summaries.get(row.key);
    const hay =
      s && !(s instanceof Error)
        ? `${s.title} ${s.project} ${row.ref.agent} ${s.model ?? ""} ${row.ref.sessionId}`
        : `${row.ref.agent} ${row.ref.sessionId}`;
    const score = fuzzyScore(query, hay);
    if (score !== null) scored.push({ row, score, idx });
  });
  // Best matches first; ties keep newest-first order.
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored.map((s) => s.row);
}

export function Picker(props: PickerProps) {
  const { c, color } = useTheme();
  const [cursor, setCursor] = useState(0);
  const [offset, setOffset] = useState(0);
  const [query, setQuery] = useState("");
  const [filtering, setFiltering] = useState(false);
  const [agent, setAgent] = useState<AgentId | null>(props.initialAgent ?? null);

  const agentsPresent = useMemo(
    () => AGENT_IDS.filter((a) => props.rows.some((r) => r.ref.agent === a)),
    [props.rows],
  );
  const filtered = useMemo(
    () => filterRows(props.rows, props.summaries, query, agent),
    [props.rows, props.summaries, query, agent],
  );
  // header (2) + column header (1) + footer (2) + filter line (1)
  const listHeight = Math.max(3, props.height - 6 - (props.notice ? 1 : 0));
  const maxCursor = Math.max(0, filtered.length - 1);
  const cur = Math.min(cursor, maxCursor);
  let off = offset;
  if (cur < off) off = cur;
  if (cur >= off + listHeight) off = cur - listHeight + 1;
  off = Math.max(0, Math.min(off, Math.max(0, filtered.length - listHeight)));
  const visible = filtered.slice(off, off + listHeight);

  useEffect(() => {
    if (off !== offset) setOffset(off);
    if (cur !== cursor) setCursor(cur);
  });

  const visibleKey = visible.map((r) => r.key).join("|");
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run only when the visible window or filter changes
  useEffect(() => {
    props.onVisible(
      visible.map((r) => r.ref),
      query.trim().length > 0,
    );
  }, [visibleKey, query]);

  const move = (delta: number) =>
    setCursor((x) => Math.max(0, Math.min(maxCursor, Math.min(x, maxCursor) + delta)));

  useInput((input, key) => {
    if (filtering) {
      if (key.escape) {
        setFiltering(false);
        setQuery("");
      } else if (key.return) setFiltering(false);
      else if (key.backspace || key.delete) setQuery((q) => q.slice(0, -1));
      else if (key.upArrow) move(-1);
      else if (key.downArrow) move(1);
      else if (input && !key.ctrl && !key.meta && !key.tab) {
        setQuery((q) => q + input);
        setCursor(0);
      }
      return;
    }
    if (key.upArrow || input === "k") move(-1);
    else if (key.downArrow || input === "j") move(1);
    else if (key.pageUp) move(-listHeight);
    else if (key.pageDown) move(listHeight);
    else if (key.home || input === "g") setCursor(0);
    else if (key.end || input === "G") setCursor(maxCursor);
    else if (input === " ") {
      const row = filtered[cur];
      if (row) props.onToggle(row.key);
    } else if (input === "a") {
      const keys = filtered.map((r) => r.key);
      const allSelected = keys.length > 0 && keys.every((k) => props.selected.has(k));
      props.onSetSelected(keys, !allSelected);
    } else if (input === "/") {
      setFiltering(true);
    } else if (key.tab) {
      const order: (AgentId | null)[] = [null, ...agentsPresent];
      const i = order.indexOf(agent);
      setAgent(order[(i + 1) % order.length] ?? null);
      setCursor(0);
    } else if (input === "p") {
      const row = filtered[cur];
      if (row) props.onPreview(row.ref);
    } else if (key.return) {
      const keys = props.rows.filter((r) => props.selected.has(r.key)).map((r) => r.key);
      if (keys.length > 0) props.onContinue(keys);
      else if (filtered[cur]) props.onContinue([filtered[cur]!.key]);
    } else if (input === "q" || key.escape) {
      if (query) setQuery("");
      else props.onQuit();
    }
  });

  const cols = layout(props.width);
  const selectedCount = props.selected.size;
  const box = (on: boolean) => (on ? "☑" : "☐");

  return (
    <Box flexDirection="column">
      <Box>
        <Text bold>traces</Text>
        <Text dimColor>
          {"  "}
          {props.loading
            ? "finding sessions…"
            : `${filtered.length} of ${props.rows.length} sessions`}
          {"  "}agent: {agent ? AGENT_LABEL[agent] : "all"}
          {selectedCount > 0 ? `  ·  ${selectedCount} selected` : ""}
        </Text>
      </Box>
      {props.notice ? (
        <Text color={c("yellow")} wrap="truncate-end">
          ! {props.notice}
        </Text>
      ) : null}
      <Text>
        {filtering || query ? (
          <Text>
            <Text color={c("cyan")}>/</Text>
            {query}
            {filtering ? <Text inverse={color}>{color ? " " : "_"}</Text> : null}
          </Text>
        ) : (
          <Text dimColor>Press / to filter, tab to switch agent</Text>
        )}
      </Text>
      <Text dimColor wrap="truncate-end">
        {"   "}
        {pad("AGENT", 9)}
        {pad("TITLE", cols.title)} {cols.showProject ? pad("PROJECT", cols.project) : ""}
        {pad("DATE", 10)}
        {pad("MSGS", 5, "right")} {pad("TOKENS", 7, "right")}{" "}
        {cols.showModel ? pad("MODEL", cols.model) : ""}
        {pad("STATE", 9)}
      </Text>
      {filtered.length === 0 ? (
        <Text dimColor>
          {props.loading
            ? "Loading…"
            : query
              ? "No sessions match the filter."
              : "No sessions found. Run `traces doctor`."}
        </Text>
      ) : (
        visible.map((row, i) => {
          const s = props.summaries.get(row.key);
          const sum = s && !(s instanceof Error) ? s : null;
          const isCursor = off + i === cur;
          const isSel = props.selected.has(row.key);
          const title = sum ? sum.title : s instanceof Error ? "(unreadable)" : "…";
          const stateColor =
            row.state === "new"
              ? "green"
              : row.state === "changed"
                ? "yellow"
                : row.state === "active"
                  ? "magenta"
                  : "gray";
          return (
            <Box key={row.key}>
              <Text inverse={isCursor && color} bold={isCursor && !color} wrap="truncate-end">
                <Text color={c(isSel ? "cyan" : "gray")}>
                  {isCursor && !color ? ">" : " "}
                  {box(isSel)}{" "}
                </Text>
                <AgentBadge agent={row.ref.agent} width={8} /> {pad(title, cols.title)}{" "}
                {cols.showProject ? (
                  <Text dimColor={!isCursor}>{pad(sum?.project ?? "", cols.project)}</Text>
                ) : null}
                {pad(relativeTime(row.ref.mtimeMs, props.now), 10)}
                {pad(sum ? String(sum.messageCount) : "", 5, "right")}{" "}
                {pad(sum ? compactNumber(sum.totalTokens) : "", 7, "right")}{" "}
                {cols.showModel ? pad(sum?.model ?? "", cols.model) : null}
                <Text color={c(stateColor)}>{pad(STATE_LABEL[row.state], 9)}</Text>
              </Text>
            </Box>
          );
        })
      )}
      <Box marginTop={1}>
        <Text wrap="truncate-end">
          <KeyHint k="↑↓" label="move" />
          <KeyHint k="space" label="select" />
          <KeyHint k="a" label="all" />
          <KeyHint k="/" label="filter" />
          <KeyHint k="tab" label="agent" />
          <KeyHint k="p" label="preview" />
          <KeyHint k="enter" label="continue" />
          <KeyHint k="q" label="quit" />
        </Text>
      </Box>
    </Box>
  );
}
