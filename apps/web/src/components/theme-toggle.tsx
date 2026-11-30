"use client";

import { useState } from "react";
import { MonitorIcon, MoonIcon, SunIcon } from "@/components/ui/icons";

export type ThemeChoice = "system" | "light" | "dark";

const NEXT: Record<ThemeChoice, ThemeChoice> = { system: "light", light: "dark", dark: "system" };
const LABEL: Record<ThemeChoice, string> = {
  system: "System theme",
  light: "Light theme",
  dark: "Dark theme",
};

/**
 * Cycles system → light → dark. The choice lives in a cookie that the root layout reads on the
 * server, so the right theme is in the first HTML byte (no inline script needed under the CSP).
 */
export function ThemeToggle({ initial }: { initial: ThemeChoice }) {
  const [theme, setTheme] = useState<ThemeChoice>(initial);

  function cycle() {
    const next = NEXT[theme];
    setTheme(next);
    const root = document.documentElement;
    if (next === "system") {
      delete root.dataset.theme;
      // biome-ignore lint/suspicious/noDocumentCookie: tiny preference cookie, no Cookie Store API fallback needed
      document.cookie = "theme=; Path=/; Max-Age=0; SameSite=Lax";
    } else {
      root.dataset.theme = next;
      // biome-ignore lint/suspicious/noDocumentCookie: tiny preference cookie
      document.cookie = `theme=${next}; Path=/; Max-Age=31536000; SameSite=Lax`;
    }
  }

  const Icon = theme === "light" ? SunIcon : theme === "dark" ? MoonIcon : MonitorIcon;
  return (
    <button
      type="button"
      onClick={cycle}
      className="inline-flex h-8 w-8 items-center justify-center rounded-md text-fg-subtle transition-colors hover:bg-bg-muted hover:text-fg"
      aria-label={`${LABEL[theme]} (click to change)`}
      title={LABEL[theme]}
    >
      <Icon className="h-[17px] w-[17px]" />
    </button>
  );
}
