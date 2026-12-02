import { Traces, type TracesContext } from "@traces-host/sdk";
import { createRpcMethods } from "../rpc/methods.js";
import { runRpcServer } from "../rpc/server.js";
import { CLI_VERSION } from "../version.js";

/**
 * `traces rpc`: serves @traces-host/cli-protocol on stdin/stdout until stdin closes or the client
 * sends `shutdown`. Diagnostics (`--debug`) go to stderr; stdout carries protocol messages only.
 */
export async function runRpc(ctx: TracesContext): Promise<void> {
  const methods = createRpcMethods({ traces: new Traces(ctx), cliVersion: CLI_VERSION });
  await runRpcServer({
    input: process.stdin,
    output: process.stdout,
    handlers: methods.handlers,
    onClose: () => methods.close(),
  });
  process.stdin.pause();
}
