import type { TracesContext } from "@traces-host/sdk";
import { TracesError } from "@traces-host/sdk";
import { render } from "ink";
import { colorEnabled } from "../util/style.js";
import { App } from "./App.js";
import { createTuiDeps, type TuiOptions } from "./deps.js";
import { ThemeProvider } from "./theme.js";

/** Runs the interactive picker → review → confirm → upload flow. */
export async function runTui(ctx: TracesContext, opts: TuiOptions): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new TracesError(
      "The interactive picker needs a terminal. Use `traces list` and `traces upload <session…> --yes` instead.",
    );
  }
  const deps = await createTuiDeps(ctx, opts);
  const instance = render(
    <ThemeProvider color={colorEnabled(process.stdout)}>
      <App deps={deps} />
    </ThemeProvider>,
    { exitOnCtrlC: true, patchConsole: true },
  );
  try {
    await instance.waitUntilExit();
  } finally {
    await deps.flush();
  }
  for (const w of new Set(deps.warnings)) process.stderr.write(`warning: ${w}\n`);
}
