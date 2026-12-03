import { compareSemver, isSemver } from "@traces-host/agent-protocol";
import {
  type AuthPromptParams,
  type InitializeResult,
  type MethodName,
  type MethodParams,
  type MethodResult,
  MIN_CLI_VERSION,
  PROTOCOL_VERSION,
  type ProgressParams,
  RPC_ERROR,
  type RpcErrorName,
} from "@traces-host/cli-protocol";
import { AgentCoreError } from "../errors.js";
import type { AgentLogger } from "../types.js";
import { isRecord, silentLogger } from "../util.js";

/** The CLI's stdin/stdout as lines (the host spawns the process; see the fork's `cli.ts`). */
export interface LineTransport {
  /** Writes one line to the CLI's stdin (without the newline). */
  send(line: string): void;
  /** Lines from the CLI's stdout. Ends when the process exits. */
  readonly lines: AsyncIterable<string>;
  /** The last lines the CLI wrote to stderr (for error messages). */
  stderrTail(): string[];
  /** Stops the CLI. */
  close(): Promise<void>;
}

/** Lines pushed by a host (e.g. from a child process's stdout) as the `lines` of a LineTransport. */
export class LineQueue implements AsyncIterable<string> {
  #items: string[] = [];
  #ended = false;
  #wake: (() => void) | null = null;

  push(line: string): void {
    if (this.#ended) return;
    this.#items.push(line);
    this.#wake?.();
  }

  /** No more lines (the process exited). */
  end(): void {
    this.#ended = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<string> {
    while (true) {
      while (this.#items.length > 0) yield this.#items.shift() as string;
      if (this.#ended) return;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
      this.#wake = null;
    }
  }
}

export const INSTALL_CLI_COMMAND = "npm install -g @traces-host/cli";
export const UPDATE_CLI_COMMAND = "npm install -g @traces-host/cli@latest";

/** The traces CLI answered with an error (`rpcName` says which). Messages are user-facing. */
export class TracesCliError extends AgentCoreError {
  override name = "TracesCliError";
  constructor(
    message: string,
    readonly rpcName: RpcErrorName,
    readonly rpcCode: number,
  ) {
    super(message);
  }
}

/**
 * `upload` with `publish: true` was refused because name detection didn't run on the prepared
 * trace and the user didn't opt out (`RPC_ERROR.nerRequired`). See `nerRequiredForm`.
 */
export function isNerRequiredError(err: unknown): err is TracesCliError {
  return (
    err instanceof TracesCliError &&
    (err.rpcCode === RPC_ERROR.nerRequired || err.rpcName === "NerRequiredForPublishError")
  );
}

/** The traces CLI is too old to serve `traces rpc` at this protocol version. */
export class CliOutdatedError extends AgentCoreError {
  override name = "CliOutdatedError";
  constructor(detail?: string) {
    super(
      `Your traces CLI is too old for Traces Code (it needs ${MIN_CLI_VERSION} or newer)` +
        `${detail ? `: ${detail}` : ""}. Update it with \`${UPDATE_CLI_COMMAND}\`.`,
    );
  }
}

/** The traces CLI exited (or never started) before answering. */
export class CliExitedError extends AgentCoreError {
  override name = "CliExitedError";
  constructor(readonly stderr: string[]) {
    const tail = stderr.filter((l) => l.trim()).slice(-3);
    super(`The traces CLI stopped unexpectedly${tail.length ? `: ${tail.join(" ")}` : "."}`);
  }
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** Milliseconds; null waits as long as it takes. Defaults per method (see LONG_METHODS). */
  timeoutMs?: number | null;
  onProgress?: (p: ProgressParams) => void;
  onAuthPrompt?: (p: AuthPromptParams) => void;
}

/** Methods that wait on the user, the network or local models: no default timeout. */
const LONG_METHODS = new Set<MethodName>(["auth.login", "redaction.download", "prepare", "upload"]);
const DEFAULT_TIMEOUT_MS = 30_000;

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
  opts: RequestOptions;
}

export interface TracesCliOptions {
  transport: LineTransport;
  /** Who is driving the CLI, e.g. `{ name: "traces-code", version }` (logged by the CLI). */
  client: { name: string; version: string };
  logger?: AgentLogger;
}

/**
 * Drives the user's installed traces CLI over `traces rpc` (@traces-host/cli-protocol). The CLI
 * does all the work with its own login, settings and models; this only asks and relays.
 */
export class TracesCli {
  #next = 1;
  #pending = new Map<number, Pending>();
  #closed: Error | null = null;
  readonly #logger: AgentLogger;
  readonly #transport: LineTransport;

  private constructor(opts: TracesCliOptions) {
    this.#transport = opts.transport;
    this.#logger = opts.logger ?? silentLogger;
    void this.#read();
  }

  /**
   * Starts the session: `initialize`, checking that both sides speak the same protocol and that the
   * CLI is at least `MIN_CLI_VERSION`. An older CLI would leave fields Traces Code relies on unset
   * (`nerRequiredForPublish` reads as false), so it is refused rather than half-supported. A
   * version that isn't semver (a local build) is accepted; the server's own minimum still applies.
   */
  static async connect(
    opts: TracesCliOptions,
  ): Promise<{ cli: TracesCli; info: InitializeResult }> {
    const cli = new TracesCli(opts);
    try {
      const info = await cli.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        client: opts.client,
      });
      if (isSemver(info.cliVersion) && compareSemver(info.cliVersion, MIN_CLI_VERSION) < 0)
        throw new CliOutdatedError(`it is ${info.cliVersion}`);
      return { cli, info };
    } catch (err) {
      await cli.close();
      if (err instanceof TracesCliError && err.rpcName === "ProtocolError")
        throw new CliOutdatedError(err.message);
      // A CLI that predates `traces rpc` rejects the command and exits.
      if (err instanceof CliExitedError && err.stderr.some((l) => /unknown command/i.test(l)))
        throw new CliOutdatedError();
      throw err;
    }
  }

  request<M extends MethodName>(
    method: M,
    params: MethodParams<M>,
    opts: RequestOptions = {},
  ): Promise<MethodResult<M>> {
    if (this.#closed) return Promise.reject(this.#closed);
    if (opts.signal?.aborted) return Promise.reject(abortError());
    const id = this.#next++;
    const timeoutMs =
      opts.timeoutMs === undefined
        ? LONG_METHODS.has(method)
          ? null
          : DEFAULT_TIMEOUT_MS
        : opts.timeoutMs;
    return new Promise<MethodResult<M>>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        this.#notify("$/cancel", { id });
        finish();
        reject(abortError());
      };
      const finish = () => {
        this.#pending.delete(id);
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      this.#pending.set(id, {
        resolve: (v) => {
          finish();
          resolve(v as MethodResult<M>);
        },
        reject: (e) => {
          finish();
          reject(e);
        },
        opts,
      });
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== null) {
        timer = setTimeout(() => {
          this.#notify("$/cancel", { id });
          finish();
          reject(new AgentCoreError(`The traces CLI didn't answer ${method} in time.`));
        }, timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }
      this.#write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Asks the CLI to exit, then closes the transport. Safe to call more than once. */
  async close(): Promise<void> {
    if (!this.#closed) {
      await this.request("shutdown", {}, { timeoutMs: 2000 }).catch(() => {});
      this.#closed ??= new AgentCoreError("The traces CLI session is closed.");
    }
    await this.#transport.close().catch(() => {});
  }

  #write(msg: unknown): void {
    try {
      this.#transport.send(JSON.stringify(msg));
    } catch (err) {
      this.#logger.warn("traces CLI: write failed", { error: String(err) });
    }
  }

  #notify(method: string, params: unknown): void {
    if (!this.#closed) this.#write({ jsonrpc: "2.0", method, params });
  }

  async #read(): Promise<void> {
    try {
      for await (const line of this.#transport.lines) this.#handle(line);
    } catch (err) {
      this.#logger.warn("traces CLI: read failed", { error: String(err) });
    }
    const exited = new CliExitedError(this.#transport.stderrTail());
    this.#closed ??= exited;
    for (const p of [...this.#pending.values()]) p.reject(exited);
  }

  #handle(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      this.#logger.debug("traces CLI: ignoring a non-JSON line");
      return;
    }
    if (!isRecord(msg)) return;
    if (typeof msg.id === "number") {
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      if (isRecord(msg.error)) {
        const data = isRecord(msg.error.data) ? msg.error.data : {};
        const message = typeof msg.error.message === "string" ? msg.error.message : "Failed.";
        const code = typeof msg.error.code === "number" ? msg.error.code : RPC_ERROR.internalError;
        if (code === RPC_ERROR.cancelled) pending.reject(abortError());
        else
          pending.reject(
            new TracesCliError(
              message,
              (typeof data.name === "string" ? data.name : "Error") as RpcErrorName,
              code,
            ),
          );
      } else pending.resolve(msg.result);
      return;
    }
    if (typeof msg.method !== "string" || !isRecord(msg.params)) return;
    const target = typeof msg.params.id === "number" ? this.#pending.get(msg.params.id) : undefined;
    if (!target) return;
    if (msg.method === "$/progress") target.opts.onProgress?.(msg.params as ProgressParams);
    else if (msg.method === "auth.prompt")
      target.opts.onAuthPrompt?.(msg.params as unknown as AuthPromptParams);
  }
}

function abortError(): Error {
  const e = new Error("Cancelled.");
  e.name = "AbortError";
  return e;
}
