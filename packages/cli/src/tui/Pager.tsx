import type { Trace } from "@traces-host/format";
import { Box, Text, useInput } from "ink";
import { useMemo, useState } from "react";
import { splitPlaceholders, traceToLines } from "./content.js";
import { KeyHint, useTheme } from "./theme.js";

export interface PagerProps {
  trace: Trace | null;
  heading: string;
  width: number;
  height: number;
  /** Shown instead of content (loading / errors). */
  message?: string | null;
  onClose(): void;
  onNext?: () => void;
  onPrev?: () => void;
}

export function Pager(props: PagerProps) {
  const { c, color } = useTheme();
  const [top, setTop] = useState(0);
  const lines = useMemo(
    () => (props.trace ? traceToLines(props.trace, Math.max(20, props.width - 1)) : []),
    [props.trace, props.width],
  );
  const body = Math.max(3, props.height - 4);
  const maxTop = Math.max(0, lines.length - body);
  const t = Math.min(top, maxTop);

  useInput((input, key) => {
    const scroll = (d: number) =>
      setTop((x) => Math.max(0, Math.min(maxTop, Math.min(x, maxTop) + d)));
    if (key.upArrow || input === "k") scroll(-1);
    else if (key.downArrow || input === "j") scroll(1);
    else if (key.pageUp || input === "b") scroll(-body);
    else if (key.pageDown || input === " ") scroll(body);
    else if (key.home || input === "g") setTop(0);
    else if (key.end || input === "G") setTop(maxTop);
    else if (input === "n" && props.onNext) {
      setTop(0);
      props.onNext();
    } else if (input === "N" && props.onPrev) {
      setTop(0);
      props.onPrev();
    } else if (input === "q" || key.escape || input === "v") props.onClose();
  });

  return (
    <Box flexDirection="column">
      <Text bold wrap="truncate-end">
        {props.heading}
        <Text dimColor>
          {lines.length > 0
            ? `  lines ${t + 1}-${Math.min(lines.length, t + body)} of ${lines.length}`
            : ""}
        </Text>
      </Text>
      <Text dimColor>
        Redacted content exactly as it would be uploaded. Placeholders are highlighted.
      </Text>
      {props.message ? (
        <Text color={c("yellow")}>{props.message}</Text>
      ) : (
        lines.slice(t, t + body).map((l) => (
          <Text
            key={l.id}
            wrap="truncate-end"
            bold={l.kind === "header"}
            dimColor={l.kind === "meta"}
          >
            {splitPlaceholders(l.text || " ").map((seg) =>
              seg.placeholder ? (
                <Text
                  key={seg.start}
                  color={c("black")}
                  backgroundColor={color ? "yellow" : undefined}
                  bold={!color}
                >
                  {seg.text}
                </Text>
              ) : (
                seg.text
              ),
            )}
          </Text>
        ))
      )}
      <Box marginTop={1}>
        <Text wrap="truncate-end">
          <KeyHint k="↑↓/space" label="scroll" />
          {props.onNext ? <KeyHint k="n/N" label="next/prev trace" /> : null}
          <KeyHint k="q" label="back" />
        </Text>
      </Box>
    </Box>
  );
}
