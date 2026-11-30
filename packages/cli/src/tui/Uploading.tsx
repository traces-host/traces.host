import { Box, Text, useInput } from "ink";
import type { UploadPhase, UploadResult } from "../core/upload.js";
import { describeResult } from "../core/upload.js";
import { pad, renderBar } from "../util/format.js";
import { AgentBadge, KeyHint, useTheme } from "./theme.js";
import type { SessionRow } from "./types.js";

export interface UploadItem {
  row: SessionRow;
  title: string;
  fraction: number;
  phase: UploadPhase | "queued";
  result?: UploadResult;
  error?: string;
}

const PHASE_LABEL: Record<UploadItem["phase"], string> = {
  queued: "queued",
  compress: "compressing",
  create: "starting",
  upload: "uploading",
  complete: "finishing",
  processing: "processing",
  done: "done",
};

export function Uploading({
  items,
  width,
  onQuit,
  collectionRef = null,
}: {
  items: UploadItem[];
  width: number;
  onQuit(): void;
  /** `owner/name` the uploads go into, if any. */
  collectionRef?: string | null;
}) {
  const { c } = useTheme();
  const finished = items.every((i) => i.result || i.error);
  useInput((input, key) => {
    if (finished && (input === "q" || key.return || key.escape)) onQuit();
  });
  const titleW = Math.max(16, Math.min(50, width - 50));
  return (
    <Box flexDirection="column">
      <Text bold>{finished ? "Done" : "Uploading…"}</Text>
      <Box flexDirection="column" marginY={1}>
        {items.map((it) => {
          const ok = it.result && it.result.status !== "failed";
          return (
            <Box key={it.row.key} flexDirection="column">
              <Text wrap="truncate-end">
                <AgentBadge agent={it.row.ref.agent} /> {pad(it.title, titleW)}{" "}
                <Text color={c(it.error ? "red" : ok ? "green" : "cyan")}>
                  {renderBar(it.error ? 0 : it.fraction, 20)}
                </Text>{" "}
                <Text dimColor>
                  {it.error ? "failed" : it.result ? it.result.status : PHASE_LABEL[it.phase]}
                </Text>
              </Text>
              {it.result ? (
                <Text color={c(ok ? "green" : "red")} wrap="truncate-end">
                  {"   "}
                  {ok ? "✓" : "✗"} {describeResult(it.result, collectionRef)}
                </Text>
              ) : null}
              {it.error ? (
                <Text color={c("red")} wrap="wrap">
                  {"   "}✗ {it.error}
                </Text>
              ) : null}
            </Box>
          );
        })}
      </Box>
      {finished ? (
        <Text>
          <KeyHint k="q" label="quit" />
        </Text>
      ) : (
        <Text dimColor>Ctrl-C cancels remaining uploads.</Text>
      )}
    </Box>
  );
}
