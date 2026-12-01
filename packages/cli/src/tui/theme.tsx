import type { AgentId } from "@traces-host/format";
import { Text } from "ink";
import { createContext, type ReactNode, useContext } from "react";

export interface Theme {
  color: boolean;
}

const ThemeContext = createContext<Theme>({ color: true });

export function ThemeProvider({ color, children }: { color: boolean; children: ReactNode }) {
  return <ThemeContext.Provider value={{ color }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const t = useContext(ThemeContext);
  /** Returns the color name only when colors are enabled. */
  const c = (name: string): string | undefined => (t.color ? name : undefined);
  return { ...t, c };
}

export const AGENT_LABEL: Record<AgentId, string> = {
  "claude-code": "claude",
  codex: "codex",
  pi: "pi",
  opencode: "opencode",
  "gemini-cli": "gemini",
  "traces-code": "traces",
};

const AGENT_COLOR: Record<AgentId, string> = {
  "claude-code": "#d97757",
  codex: "green",
  pi: "cyan",
  opencode: "blue",
  "gemini-cli": "magenta",
  "traces-code": "yellow",
};

export function AgentBadge({ agent, width = 8 }: { agent: AgentId; width?: number }) {
  const { c } = useTheme();
  return (
    <Text color={c(AGENT_COLOR[agent])}>{AGENT_LABEL[agent].padEnd(width).slice(0, width)}</Text>
  );
}

export function KeyHint({ k, label }: { k: string; label: string }) {
  const { c } = useTheme();
  return (
    <Text>
      <Text bold color={c("cyan")}>
        {k}
      </Text>
      <Text dimColor> {label} </Text>
    </Text>
  );
}
