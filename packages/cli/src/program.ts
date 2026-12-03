import { type AgentId, LOCAL_AGENT_IDS } from "@traces-host/format";
import {
  createContext,
  DEFAULT_API_URL,
  STRENGTHS,
  type Strength,
  setDebug,
  type TracesContext,
  TracesError,
} from "@traces-host/sdk";
import { Command, InvalidArgumentError, Option } from "commander";
import { runLogin, runLogout, runWhoami } from "./commands/auth.js";
import {
  runConfigEdit,
  runConfigEditList,
  runConfigGet,
  runConfigPath,
  runConfigSet,
  runConfigShow,
} from "./commands/config.js";
import { runDoctor } from "./commands/doctor.js";
import { runList } from "./commands/list.js";
import { runPreview } from "./commands/preview.js";
import { runPull } from "./commands/pull.js";
import { runRpc } from "./commands/rpc.js";
import { runUpload } from "./commands/upload.js";
import { CLI_CLIENT, CLI_VERSION } from "./version.js";

interface GlobalOpts {
  api?: string;
  debug?: boolean;
}

function parseLimit(v: string): number {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) throw new InvalidArgumentError("must be a positive integer");
  return n;
}

const agentOption = () =>
  new Option("--agent <agent>", "only sessions from this agent").choices(LOCAL_AGENT_IDS);
const strengthOption = () =>
  new Option(
    "--strength <strength>",
    "redaction strength: low (small NER model for names, ~110 MB) or high (small and large models for names and other personal data, ~1.06 GB); default from redact.toml",
  ).choices(STRENGTHS);

interface RedactionOpts {
  agent?: AgentId;
  ner: boolean;
  strength?: Strength;
}

/**
 * `--agent`, `--no-ner` and `--strength` are defined on the root (for the bare `traces` picker)
 * and on `upload`, `preview` and `list`. Commander matches root options anywhere on the command
 * line, so in `traces upload x --no-ner` the root receives the flag and the subcommand only sees
 * its defaults. Merge both, so a flag counts wherever it is written.
 */
export function redactionOpts(cmd: Command, own: Partial<RedactionOpts>): RedactionOpts {
  const root = cmd.parent?.opts<Partial<RedactionOpts>>() ?? {};
  return {
    agent: own.agent ?? root.agent,
    ner: own.ner !== false && root.ner !== false,
    strength: own.strength ?? root.strength,
  };
}

/** Builds the commander program. `onExitCode` receives non-zero exit codes from actions. */
export function buildProgram(
  opts: {
    onExitCode?: (code: number) => void;
    makeContext?: (g: GlobalOpts) => TracesContext;
  } = {},
) {
  const setExit = opts.onExitCode ?? ((code: number) => (process.exitCode = code));
  const ctxFor = (cmd: Command): TracesContext => {
    const g = cmd.optsWithGlobals<GlobalOpts>();
    if (g.debug) setDebug(true);
    return opts.makeContext
      ? opts.makeContext(g)
      : createContext({ client: CLI_CLIENT, api: g.api });
  };

  const program = new Command("traces")
    .description("Upload coding-agent traces to traces.host with thorough local redaction.")
    .version(CLI_VERSION, "-v, --version")
    .option("--api <url>", `traces.host server (env TRACES_API_URL, default ${DEFAULT_API_URL})`)
    .option("--debug", "print debug information to stderr")
    .showHelpAfterError("(run `traces --help` for usage)")
    .addOption(agentOption().hideHelp())
    .option("--no-ner", "skip local NER (names are then redacted only by hints and your deny list)")
    .addOption(strengthOption())
    .allowExcessArguments(true)
    .action(async (o: { agent?: AgentId; ner: boolean; strength?: Strength }, cmd: Command) => {
      if (cmd.args.length > 0) {
        throw new TracesError(`Unknown command "${cmd.args[0]}". Run \`traces --help\` for usage.`);
      }
      const { runTui } = await import("./tui/run.js");
      await runTui(ctxFor(cmd), { agent: o.agent ?? null, ner: o.ner, strength: o.strength });
    });

  program
    .command("upload")
    .description("Upload sessions (opens the picker when no session is given)")
    .argument("[sessions...]", "session ids, unique id prefixes or session file paths")
    .option("--publish", "publish immediately (CC0-1.0) instead of creating private drafts")
    .option("-y, --yes", "accept the disclaimer and confirmations (non-interactive)")
    .option("--title <title>", "title for the trace (single session only)")
    .addOption(agentOption())
    .option("--no-ner", "skip local NER")
    .option(
      "--download-ner",
      "download the name detector if it's missing, without asking (publishing needs it unless --no-ner)",
    )
    .option(
      "--allow-partial-ner",
      "publish traces with more text than the name detector scans (about 2 MB); the rest is checked by rules only",
    )
    .addOption(strengthOption())
    .option("--json", "print results as JSON")
    .option("--force", "upload even if the session hasn't changed since the last upload")
    .option(
      "--collection <collection>",
      "add the uploaded traces to a collection you own or contribute to (owner/name, URL or id)",
    )
    .action(async (sessions: string[], own, cmd: Command) => {
      const ctx = ctxFor(cmd);
      const o = { ...own, ...redactionOpts(cmd, own) };
      if (sessions.length === 0) {
        if (o.json || o.yes)
          throw new TracesError(
            "Pass at least one session to upload non-interactively (see `traces list`).",
          );
        const { runTui } = await import("./tui/run.js");
        await runTui(ctx, {
          agent: o.agent ?? null,
          publish: o.publish,
          ner: o.ner,
          strength: o.strength,
          collection: o.collection,
        });
        return;
      }
      const code = await runUpload(ctx, sessions, o);
      if (code) setExit(code);
    });

  program
    .command("login")
    .description("Log in through the browser (OAuth device code)")
    .option("--no-browser", "print the URL instead of opening a browser")
    .action(async (o: { browser: boolean }, cmd: Command) => runLogin(ctxFor(cmd), o));

  program
    .command("logout")
    .description("Revoke and delete the stored login")
    .action(async (_o, cmd: Command) => runLogout(ctxFor(cmd)));

  program
    .command("whoami")
    .description("Show the logged-in account")
    .option("--json", "print as JSON")
    .action(async (o: { json?: boolean }, cmd: Command) => runWhoami(ctxFor(cmd), o));

  program
    .command("list")
    .description("List local sessions")
    .addOption(agentOption())
    .option("--json", "print as JSON")
    .option("--limit <n>", "maximum sessions to show (default 50)", parseLimit)
    .action(async (o, cmd: Command) =>
      runList(ctxFor(cmd), { ...o, agent: redactionOpts(cmd, o).agent }),
    );

  program
    .command("preview")
    .description("Print the exact redacted JSON that would be uploaded (offline, no login needed)")
    .argument("<session>", "session id, unique id prefix or session file path")
    .option("-o, --out <file>", "write the JSON to a file instead of stdout")
    .addOption(agentOption())
    .option("--no-ner", "skip local NER")
    .addOption(strengthOption())
    .option(
      "--surrogates",
      "show the training-ready form instead: placeholders replaced by synthetic values",
    )
    .action(async (session: string, o, cmd: Command) => {
      const code = await runPreview(ctxFor(cmd), session, { ...o, ...redactionOpts(cmd, o) });
      if (code) setExit(code);
    });

  const config = program
    .command("config")
    .description("Show or edit redaction settings (~/.config/traces/redact.toml)")
    .action(async (_o, cmd: Command) => runConfigShow(ctxFor(cmd)));
  config
    .command("get")
    .description("Print a setting (deny, allow, ner, strength, keep_project_name) or all settings")
    .argument("[key]")
    .action(async (key: string | undefined, _o, cmd: Command) => runConfigGet(ctxFor(cmd), key));
  config
    .command("set")
    .description(
      'Set a value, e.g. `set strength high`, `set ner false` or `set deny "Acme Corp" falcon`',
    )
    .argument("<key>")
    .argument("[values...]")
    .action(async (key: string, values: string[], _o, cmd: Command) =>
      runConfigSet(ctxFor(cmd), key, values),
    );
  config
    .command("add")
    .description("Add terms to deny or allow")
    .argument("<key>")
    .argument("<values...>")
    .action(async (key: string, values: string[], _o, cmd: Command) =>
      runConfigEditList(ctxFor(cmd), "add", key, values),
    );
  config
    .command("remove")
    .description("Remove terms from deny or allow")
    .argument("<key>")
    .argument("<values...>")
    .action(async (key: string, values: string[], _o, cmd: Command) =>
      runConfigEditList(ctxFor(cmd), "remove", key, values),
    );
  config
    .command("edit")
    .description("Open redact.toml in $EDITOR")
    .action(async (_o, cmd: Command) => runConfigEdit(ctxFor(cmd)));
  config
    .command("path")
    .description("Print the config file path")
    .action((_o, cmd: Command) => runConfigPath(ctxFor(cmd)));

  program
    .command("doctor")
    .description("Check agents, paths, NER model and server compatibility")
    .action(async (_o, cmd: Command) => {
      const code = await runDoctor(ctxFor(cmd));
      if (code) setExit(code);
    });

  program
    .command("pull")
    .description("Download a collection export (zip dataset)")
    .argument(
      "<collection>",
      "owner/name, a collection URL (https://traces.host/c/owner/name) or id",
    )
    .addOption(
      new Option("--format <format>", "export format")
        .choices(["canonical", "openai-chat"])
        .default("canonical"),
    )
    .addOption(
      new Option("--replacements <mode>", "redacted values as synthetic values or placeholders")
        .choices(["surrogates", "placeholders"])
        .default("surrogates"),
    )
    .option("-o, --out <file>", "output zip path")
    .action(async (target: string, o, cmd: Command) => {
      await runPull(ctxFor(cmd), target, o);
    });

  program
    .command("rpc")
    .description(
      "Serve the traces CLI to other programs (JSON-RPC 2.0 over stdio, as Traces Code uses it)",
    )
    .action(async (_o, cmd: Command) => runRpc(ctxFor(cmd)));

  return program;
}
