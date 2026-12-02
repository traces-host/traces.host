import type { Readable, Writable } from "node:stream";
import {
  MAX_LINE_BYTES,
  RPC_ERROR,
  type RpcError,
  type RpcErrorName,
  type RpcFailure,
  type RpcNotification,
  type RpcSuccess,
} from "@traces-host/cli-protocol";
import { ApiRequestError, debug, NerRequiredForPublishError, TracesError } from "@traces-host/sdk";
import { ZodError } from "zod";

/** What a method handler gets besides its params. */
export interface CallContext {
  id: number;
  signal: AbortSignal;
  /** Sends a notification to the client. */
  notify(method: string, params: unknown): void;
}

export type Handler = (params: unknown, call: CallContext) => Promise<unknown>;

/** A request that breaks the protocol (unknown prepareId, no initialize, wrong version, ...). */
export class ProtocolError extends TracesError {
  override name = "ProtocolError";
  constructor(
    message: string,
    readonly rpcCode: number = RPC_ERROR.invalidRequest,
  ) {
    super(message);
  }
}

const KNOWN_NAMES = new Set<RpcErrorName>([
  "NotLoggedInError",
  "UnauthorizedError",
  "UpgradeRequiredError",
  "TermsRequiredError",
  "ConsentRequiredError",
  "BlockedTraceError",
  "NerRequiredForPublishError",
  "NetworkError",
  "ApiRequestError",
  "DeviceFlowError",
  "TracesError",
  "ProtocolError",
]);

/** Maps a thrown error to a JSON-RPC error. Messages are the CLI's own, safe to show users. */
export function toRpcError(err: unknown, signal?: AbortSignal): RpcError {
  if (signal?.aborted || (err as Error)?.name === "AbortError")
    return { code: RPC_ERROR.cancelled, message: "Cancelled.", data: { name: "CancelledError" } };
  if (err instanceof ZodError) {
    const issue = err.issues[0];
    const where = issue?.path.length ? ` (${issue.path.join(".")})` : "";
    return {
      code: RPC_ERROR.invalidParams,
      message: `Invalid params${where}: ${issue?.message ?? "invalid"}`,
      data: { name: "ProtocolError" },
    };
  }
  if (err instanceof ProtocolError)
    return { code: err.rpcCode, message: err.message, data: { name: "ProtocolError" } };
  if (err instanceof NerRequiredForPublishError)
    return {
      code: RPC_ERROR.nerRequired,
      message: err.message,
      data: {
        name: "NerRequiredForPublishError",
        exitCode: err.exitCode,
        nerStatus: err.nerStatus,
      },
    };
  if (err instanceof TracesError) {
    const name = KNOWN_NAMES.has(err.name as RpcErrorName)
      ? (err.name as RpcErrorName)
      : "TracesError";
    return {
      code: RPC_ERROR.failed,
      message: err.message,
      data: {
        name,
        exitCode: err.exitCode,
        ...(err instanceof ApiRequestError ? { status: err.status, code: err.code } : {}),
      },
    };
  }
  return {
    code: RPC_ERROR.internalError,
    message: (err as Error)?.message ?? String(err),
    data: { name: "Error" },
  };
}

/**
 * Splits a byte stream into lines, refusing lines over MAX_LINE_BYTES (the rest of such a line
 * is skipped and `onOverflow` called once).
 */
export class LineSplitter {
  #parts: Buffer[] = [];
  #size = 0;
  #skipping = false;

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly onOverflow: () => void,
    private readonly maxBytes = MAX_LINE_BYTES,
  ) {}

  push(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start);
      const end = nl === -1 ? chunk.length : nl;
      if (!this.#skipping) {
        this.#size += end - start;
        if (this.#size > this.maxBytes) {
          this.#skipping = true;
          this.#parts = [];
          this.onOverflow();
        } else this.#parts.push(chunk.subarray(start, end));
      }
      if (nl === -1) return;
      if (!this.#skipping) {
        const line = Buffer.concat(this.#parts).toString("utf8").replace(/\r$/, "");
        if (line.trim()) this.onLine(line);
      }
      this.#parts = [];
      this.#size = 0;
      this.#skipping = false;
      start = nl + 1;
    }
  }
}

export interface RpcServerOptions {
  input: Readable;
  output: Writable;
  handlers: Record<string, Handler>;
  /**
   * Called before any other method may run; its handler must be in `handlers` and validate the
   * client (protocol version).
   */
  initializeMethod?: string;
  /** Called once when the server stops (input closed or shutdown). */
  onClose?: () => void | Promise<void>;
}

/**
 * Serves JSON-RPC 2.0 over newline-delimited JSON until the input ends or `shutdown` is called.
 * Requests run concurrently; `$/cancel` aborts one. Nothing but protocol messages is ever
 * written to `output`.
 */
export function runRpcServer(opts: RpcServerOptions): Promise<void> {
  const initializeMethod = opts.initializeMethod ?? "initialize";
  const pending = new Map<number, AbortController>();
  /** Settles with whether initialize succeeded; requests sent before it settles wait for it. */
  let initialized: Promise<boolean> | null = null;
  let closed = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });

  const send = (msg: RpcSuccess | RpcFailure | RpcNotification) => {
    if (closed && !("id" in msg)) return;
    try {
      opts.output.write(`${JSON.stringify(msg)}\n`);
    } catch (err) {
      debug("rpc: write failed:", (err as Error).message);
    }
  };
  const fail = (id: number | null, error: RpcError) => send({ jsonrpc: "2.0", id, error });

  const close = async () => {
    if (closed) return;
    closed = true;
    for (const c of pending.values()) c.abort();
    opts.input.off("data", onData);
    try {
      await opts.onClose?.();
    } finally {
      resolveDone();
    }
  };

  const handle = (line: string) => {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      fail(null, { code: RPC_ERROR.parseError, message: "Parse error: not JSON." });
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      fail(null, { code: RPC_ERROR.invalidRequest, message: "Invalid request." });
      return;
    }
    const m = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    const hasId = m.id !== undefined && m.id !== null;
    const id = hasId && Number.isSafeInteger(m.id) ? (m.id as number) : null;
    if (m.jsonrpc !== "2.0" || typeof m.method !== "string" || (hasId && id === null)) {
      fail(id, { code: RPC_ERROR.invalidRequest, message: "Invalid request." });
      return;
    }

    if (!hasId) {
      // Notifications: only $/cancel.
      if (m.method === "$/cancel") {
        const target = (m.params as { id?: unknown } | undefined)?.id;
        if (typeof target === "number") pending.get(target)?.abort();
      }
      return;
    }
    const reqId = id as number;
    if (pending.has(reqId)) {
      fail(reqId, { code: RPC_ERROR.invalidRequest, message: `Request id ${reqId} is in use.` });
      return;
    }
    const handler = Object.hasOwn(opts.handlers, m.method) ? opts.handlers[m.method] : undefined;
    if (!handler) {
      fail(reqId, { code: RPC_ERROR.methodNotFound, message: `Unknown method: ${m.method}` });
      return;
    }
    const isInitialize = m.method === initializeMethod;
    if (!isInitialize && !initialized) {
      fail(reqId, {
        code: RPC_ERROR.invalidRequest,
        message: `Call ${initializeMethod} first.`,
        data: { name: "ProtocolError" },
      });
      return;
    }

    const controller = new AbortController();
    pending.set(reqId, controller);
    const call: CallContext = {
      id: reqId,
      signal: controller.signal,
      notify: (method, params) => {
        if (!controller.signal.aborted) send({ jsonrpc: "2.0", method, params });
      },
    };
    debug("rpc:", m.method);
    const ready = isInitialize ? Promise.resolve(true) : (initialized as Promise<boolean>);
    const run = ready.then((ok) => {
      if (!ok) throw new ProtocolError(`${initializeMethod} failed; call it again.`);
      return handler(m.params ?? {}, call);
    });
    if (isInitialize)
      initialized = run.then(
        () => true,
        () => false,
      );
    run.then(
      (result) => {
        pending.delete(reqId);
        if (controller.signal.aborted) fail(reqId, toRpcError(null, controller.signal));
        else send({ jsonrpc: "2.0", id: reqId, result: result ?? {} });
        if (m.method === "shutdown") void close();
      },
      (err) => {
        pending.delete(reqId);
        debug("rpc:", m.method, "failed:", (err as Error)?.message);
        fail(reqId, toRpcError(err, controller.signal));
      },
    );
  };

  const splitter = new LineSplitter(handle, () =>
    fail(null, {
      code: RPC_ERROR.invalidRequest,
      message: `Request larger than ${MAX_LINE_BYTES} bytes.`,
    }),
  );
  const onData = (chunk: Buffer | string) =>
    splitter.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  opts.input.on("data", onData);
  opts.input.once("end", () => void close());
  opts.input.once("close", () => void close());
  opts.output.on("error", (err) => {
    debug("rpc: output error:", err.message);
    void close();
  });
  return done;
}
