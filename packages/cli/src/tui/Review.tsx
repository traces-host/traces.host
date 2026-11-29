import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { formatCounts, type PreparedTrace } from "../core/redaction.js";
import { pad, renderBar, truncate } from "../util/format.js";
import { AgentBadge, KeyHint, useTheme } from "./theme.js";
import type { SessionRow } from "./types.js";

export interface ReviewItem {
  row: SessionRow;
  title: string;
  status: "pending" | "running" | "done" | "error";
  prepared?: PreparedTrace;
  error?: string;
  excluded: boolean;
}

export interface ReviewProps {
  items: ReviewItem[];
  width: number;
  height: number;
  /** e.g. "Downloading NER model 12 MB / 108 MB" */
  status?: string | null;
  onView(index: number): void;
  onToggleExclude(index: number): void;
  onContinue(): void;
  onBack(): void;
  onQuit(): void;
}

export function uploadable(items: ReviewItem[]): ReviewItem[] {
  return items.filter(
    (i) => i.status === "done" && i.prepared && !i.prepared.blocked && !i.excluded,
  );
}

export function Review(props: ReviewProps) {
  const { c } = useTheme();
  const [cursor, setCursor] = useState(0);
  const done = props.items.filter((i) => i.status === "done" || i.status === "error").length;
  const total = props.items.length;
  const finished = done === total;
  const ready = uploadable(props.items);
  const cur = Math.min(cursor, Math.max(0, total - 1));

  useInput((input, key) => {
    if (key.upArrow || input === "k") setCursor((x) => Math.max(0, Math.min(x, total - 1) - 1));
    else if (key.downArrow || input === "j")
      setCursor((x) => Math.max(0, Math.min(total - 1, x + 1)));
    else if (input === "v") {
      if (props.items[cur]?.prepared) props.onView(cur);
    } else if (input === "x" || input === " ") props.onToggleExclude(cur);
    else if (key.return) {
      if (finished && ready.length > 0) props.onContinue();
    } else if (key.escape || key.backspace) props.onBack();
    else if (input === "q") props.onQuit();
  });

  // Each item takes 2+ lines; show a window around the cursor.
  const perItem = 3;
  const room = Math.max(1, Math.floor((props.height - 7) / perItem));
  const start = Math.max(0, Math.min(cur - Math.floor(room / 2), total - room));
  const shown = props.items.slice(start, start + room);
  const titleW = Math.max(16, props.width - 13 - 10);

  return (
    <Box flexDirection="column">
      <Text bold>
        Review redaction{" "}
        <Text dimColor>
          {finished
            ? `${ready.length} of ${total} ready to upload`
            : `redacting ${Math.min(done + 1, total)}/${total} ${renderBar(done / Math.max(1, total), 16)}`}
        </Text>
      </Text>
      {props.status ? <Text color={c("cyan")}>{props.status}</Text> : null}
      <Box flexDirection="column" marginTop={1}>
        {shown.map((item, i) => {
          const idx = start + i;
          const isCursor = idx === cur;
          const p = item.prepared;
          const blocked = Boolean(p?.blocked);
          const mark = item.excluded || blocked ? "☐" : "☑";
          return (
            <Box key={item.row.key} flexDirection="column">
              <Text wrap="truncate-end" bold={isCursor}>
                <Text color={c(isCursor ? "cyan" : "gray")}>{isCursor ? "›" : " "} </Text>
                <Text color={c(blocked ? "red" : item.excluded ? "gray" : "green")}>{mark} </Text>
                <AgentBadge agent={item.row.ref.agent} />{" "}
                {pad(p ? p.trace.title : item.title, titleW)}
                {blocked ? (
                  <Text color={c("red")} bold>
                    {" "}
                    BLOCKED
                  </Text>
                ) : null}
                {item.excluded && !blocked ? <Text dimColor> excluded</Text> : null}
              </Text>
              <Box paddingLeft={4} flexDirection="column">
                {item.status === "pending" ? <Text dimColor>waiting…</Text> : null}
                {item.status === "running" ? <Text dimColor>redacting…</Text> : null}
                {item.status === "error" ? (
                  <Text color={c("red")}>could not read session: {item.error}</Text>
                ) : null}
                {p ? (
                  <>
                    <Text dimColor wrap="truncate-end">
                      {p.trace.stats.messages} messages · redacted: {formatCounts(p.report)}
                    </Text>
                    {p.report.riskFlags.map((f) => (
                      <Text
                        key={`${f.code}:${f.message}`}
                        wrap="truncate-end"
                        color={c(
                          f.severity === "high" ? "red" : f.severity === "warn" ? "yellow" : "gray",
                        )}
                        bold={f.severity === "high"}
                      >
                        {f.severity === "high" ? "▲ " : f.severity === "warn" ? "△ " : "· "}
                        {f.message}
                      </Text>
                    ))}
                    {blocked
                      ? p.report.verification.findings.slice(0, 5).map((f) => (
                          <Text
                            key={`${f.field}:${f.rule}:${f.preview}`}
                            color={c("red")}
                            wrap="truncate-end"
                          >
                            ✗ {f.category} ({f.rule}) survived in {f.field}:{" "}
                            {truncate(f.preview, 40)}
                          </Text>
                        ))
                      : null}
                    {blocked ? (
                      <Text dimColor>
                        Blocked traces are never uploaded. Add the value to `deny` or report a bug.
                      </Text>
                    ) : null}
                  </>
                ) : null}
              </Box>
            </Box>
          );
        })}
        {total > shown.length ? <Text dimColor>{total - shown.length} more…</Text> : null}
      </Box>
      <Box marginTop={1}>
        <Text wrap="truncate-end">
          <KeyHint k="↑↓" label="move" />
          <KeyHint k="v" label="view redacted" />
          <KeyHint k="x" label="exclude" />
          {finished && ready.length > 0 ? <KeyHint k="enter" label="continue" /> : null}
          <KeyHint k="esc" label="back" />
          <KeyHint k="q" label="quit" />
        </Text>
      </Box>
    </Box>
  );
}
