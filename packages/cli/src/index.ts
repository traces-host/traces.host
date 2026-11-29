import { CommanderError } from "commander";
import { CliError } from "./api/errors.js";
import { buildProgram } from "./program.js";
import { isDebug } from "./util/log.js";
import { err } from "./util/style.js";

async function main(): Promise<void> {
  const program = buildProgram();
  program.exitOverride();
  try {
    await program.parseAsync(process.argv);
  } catch (e) {
    if (e instanceof CommanderError) {
      process.exitCode = e.exitCode;
      return;
    }
    if (e instanceof CliError) {
      process.stderr.write(`${err.red("error:")} ${e.message}\n`);
      process.exitCode = e.exitCode;
      return;
    }
    if ((e as Error)?.name === "AbortError") {
      process.exitCode = 130;
      return;
    }
    process.stderr.write(`${err.red("error:")} ${(e as Error)?.message ?? String(e)}\n`);
    if (isDebug() && e instanceof Error && e.stack) process.stderr.write(`${e.stack}\n`);
    else process.stderr.write(err.dim("Run with --debug for details.\n"));
    process.exitCode = 1;
  }
}

process.on("SIGINT", () => {
  // Ink handles Ctrl-C itself while the TUI is mounted; this covers plain commands.
  process.stderr.write("\n");
  process.exit(130);
});

void main();
