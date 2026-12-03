import { PassThrough } from "node:stream";
import {
  PROTOCOL_VERSION,
  type PrepareResult,
  RPC_ERROR,
  type RpcFailure,
  type RpcNotification,
  type RpcSuccess,
} from "@traces-host/cli-protocol";
import { Traces } from "@traces-host/sdk";
import { describe, expect, it } from "vitest";
import { createRpcMethods } from "../src/rpc/methods.js";
import { type Handler, LineSplitter, runRpcServer } from "../src/rpc/server.js";
import { json, stageFixture, testContext, tick, uploadServer } from "./helpers.js";

const SID = "11111111-1111-4111-8111-111111111111";
const API = "https://traces.test";

type Message = RpcSuccess | RpcFailure | RpcNotification;

/** A client over in-memory pipes: `call` resolves with the response, notifications are kept. */
function connect(handlers: Record<string, Handler>, onClose?: () => void) {
  const input = new PassThrough();
  const output = new PassThrough();
  const raw: string[] = [];
  const messages: Message[] = [];
  const waiting = new Map<number, (m: RpcSuccess | RpcFailure) => void>();
  let buf = "";
  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      raw.push(line);
      const msg = JSON.parse(line) as Message;
      messages.push(msg);
      if ("id" in msg && msg.id !== null) waiting.get(msg.id)?.(msg);
      nl = buf.indexOf("\n");
    }
  });
  const done = runRpcServer({ input, output, handlers, onClose });
  let next = 1;
  const send = (obj: unknown) => input.write(`${JSON.stringify(obj)}\n`);
  const call = (method: string, params: unknown = {}, id = next++) =>
    new Promise<RpcSuccess | RpcFailure>((resolve) => {
      waiting.set(id, resolve);
      send({ jsonrpc: "2.0", id, method, params });
    });
  const result = async <T>(method: string, params: unknown = {}): Promise<T> => {
    const r = await call(method, params);
    if ("error" in r) throw new Error(`${method}: ${r.error.message}`);
    return r.result as T;
  };
  const notifications = (method: string) =>
    messages.filter((m): m is RpcNotification => !("id" in m) && m.method === method);
  return { input, output, raw, messages, call, result, send, notifications, done };
}

const init = { protocolVersion: PROTOCOL_VERSION, client: { name: "test", version: "1.0.0" } };

async function cliServer(
  opts: {
    env?: Record<string, string>;
    me?: Record<string, unknown>;
    /** Changes the SDK client before the methods use it (test hooks). */
    patch?: (traces: Traces) => void;
  } = {},
) {
  const { tmp, root } = await stageFixture("claude-code", "claude");
  const srv = uploadServer(
    {
      [`POST ${API}/api/v1/me/terms`]: () =>
        json(200, {
          id: "u1",
          username: "jdoe",
          displayName: null,
          avatarUrl: null,
          reputation: 0,
          role: "user",
          canVote: false,
          tosAcceptedAt: "2026-12-01",
          termsAccepted: true,
          termsVersion: "v2",
        }),
    },
    { me: opts.me },
  );
  const ctx = await testContext({ fetch: srv.fetch, env: opts.env ?? { TRACES_TOKEN: "tok" } });
  const traces = new Traces(ctx, { home: tmp, env: { CLAUDE_CONFIG_DIR: root } });
  opts.patch?.(traces);
  const methods = createRpcMethods({ traces, cliVersion: "9.9.9" });
  const client = connect(methods.handlers, () => methods.close());
  return { ...client, srv, ctx };
}

describe("traces rpc: protocol", () => {
  it("answers parse errors, unknown methods and requests before initialize", async () => {
    const c = connect({ initialize: async () => ({ ok: true }), echo: async (p) => p });
    c.input.write("not json\n");
    await tick(5);
    expect(c.messages[0]).toMatchObject({ id: null, error: { code: RPC_ERROR.parseError } });

    expect(await c.call("echo", { a: 1 })).toMatchObject({
      error: { code: RPC_ERROR.invalidRequest, message: "Call initialize first." },
    });
    expect(await c.call("nope")).toMatchObject({ error: { code: RPC_ERROR.methodNotFound } });
    expect(await c.call("initialize")).toMatchObject({ result: { ok: true } });
    expect(await c.call("echo", { a: 1 })).toMatchObject({ result: { a: 1 } });
    c.input.end();
    await c.done;
  });

  it("lets requests sent right after initialize wait for it", async () => {
    let release!: () => void;
    const c = connect({
      initialize: () =>
        new Promise((r) => {
          release = () => r({});
        }),
      echo: async (p) => p,
    });
    const init = c.call("initialize");
    const echo = c.call("echo", { a: 2 });
    await tick(5);
    release();
    expect(await init).toMatchObject({ result: {} });
    expect(await echo).toMatchObject({ result: { a: 2 } });
    c.input.end();
    await c.done;
  });

  it("cancels a request with $/cancel and stops on input end", async () => {
    let closed = false;
    const c = connect(
      {
        initialize: async () => ({}),
        wait: (_p, call) =>
          new Promise((_r, reject) =>
            call.signal.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      },
      () => {
        closed = true;
      },
    );
    await c.call("initialize");
    const waiting = c.call("wait", {}, 42);
    await tick(5);
    c.send({ jsonrpc: "2.0", method: "$/cancel", params: { id: 42 } });
    expect(await waiting).toMatchObject({
      id: 42,
      error: { code: RPC_ERROR.cancelled, data: { name: "CancelledError" } },
    });
    c.input.end();
    await c.done;
    expect(closed).toBe(true);
  });

  it("refuses lines over the size limit and keeps going", () => {
    const lines: string[] = [];
    let overflows = 0;
    const s = new LineSplitter(
      (l) => lines.push(l),
      () => overflows++,
      10,
    );
    s.push(Buffer.from('{"a":1}\n{"bbbbbbbbbbbbbb'));
    s.push(Buffer.from('bbbbbbbbb"}\n{"c":'));
    s.push(Buffer.from("3}\r\n"));
    expect(lines).toEqual(['{"a":1}', '{"c":3}']);
    expect(overflows).toBe(1);
  });
});

describe("traces rpc: methods", () => {
  it("rejects a client that speaks another protocol version", async () => {
    const c = await cliServer();
    const r = await c.call("initialize", { ...init, protocolVersion: PROTOCOL_VERSION + 1 });
    expect(r).toMatchObject({
      error: { code: RPC_ERROR.failed, data: { name: "ProtocolError" } },
    });
    expect((r as RpcFailure).error.message).toMatch(/npm install -g @traces-host\/cli@latest/);
    c.input.end();
  });

  it("prepares, asks for the disclaimer, uploads with progress and remembers the upload", async () => {
    const c = await cliServer();
    expect(await c.result("initialize", init)).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      cliVersion: "9.9.9",
      redactorVersion: expect.stringMatching(/^redact@/),
      apiOrigin: API,
    });
    expect(await c.result("auth.status")).toEqual({
      loggedIn: true,
      kind: "env",
      username: "jdoe",
    });
    expect(await c.result("sessions.resolve", { session: SID.slice(0, 8) })).toMatchObject({
      agent: "claude-code",
      sessionId: SID,
      // The fixture was just copied, so it counts as written to a moment ago.
      state: "active",
    });

    const p = await c.result<PrepareResult>("prepare", { session: SID, ner: false });
    expect(p).toMatchObject({
      sessionKey: `claude-code:${SID}`,
      blocked: false,
      ner: { status: "disabled", backend: null, optOut: true },
      nerRequiredForPublish: false,
      previous: null,
    });
    expect(p.prepareId).toBeTruthy();

    // No upload until the user accepted the disclaimer.
    expect(await c.call("upload", { prepareId: p.prepareId, publish: false })).toMatchObject({
      error: { code: RPC_ERROR.failed, data: { name: "ConsentRequiredError" } },
    });
    expect(c.srv.calls.some((r) => r.method === "PUT")).toBe(false);

    const consent = await c.result<{ disclaimerAccepted: boolean; disclaimerText: string }>(
      "consent.status",
      { publish: false },
    );
    expect(consent).toMatchObject({ disclaimerAccepted: false, terms: null });
    expect(consent.disclaimerText).toMatch(/CC0/);
    await c.result("consent.acceptDisclaimer");

    const up = await c.result("upload", { prepareId: p.prepareId, publish: false });
    expect(up).toMatchObject({
      traceId: "t_1",
      status: "draft",
      url: `${API}/drafts/t_1`,
      collection: null,
      summary: `draft ready for review: ${API}/drafts/t_1`,
    });
    const phases = c.notifications("$/progress").map((n) => (n.params as { phase: string }).phase);
    expect(phases).toEqual(expect.arrayContaining(["parse", "redact", "upload", "done"]));

    const again = await c.result<PrepareResult>("prepare", { session: SID, ner: false });
    expect(again.previous).toMatchObject({ traceId: "t_1", published: false, sameContent: true });
    // Different redaction settings redact the same session differently: not a repeat.
    const stronger = await c.result<PrepareResult>("prepare", {
      session: SID,
      ner: false,
      strength: "high",
    });
    expect(stronger.previous).toMatchObject({ traceId: "t_1", sameContent: false });
    await c.result("release", { prepareId: stronger.prepareId });
    await c.result("release", { prepareId: again.prepareId });
    expect(await c.call("upload", { prepareId: again.prepareId, publish: false })).toMatchObject({
      error: { data: { name: "ProtocolError" } },
    });

    // stdout carries protocol messages only.
    for (const line of c.raw) expect(JSON.parse(line)).toHaveProperty("jsonrpc", "2.0");
    await c.result("shutdown");
    await c.done;
  });

  it("reports the Terms to accept before publishing and accepts the given version", async () => {
    const c = await cliServer({ me: { termsAccepted: false, termsVersion: "v2" } });
    await c.result("initialize", init);
    const s = await c.result<{ terms: unknown }>("consent.status", { publish: true });
    expect(s.terms).toEqual({
      version: "v2",
      links: expect.objectContaining({ terms: `${API}/terms` }),
    });
    await c.result("consent.acceptTerms", { version: "v2" });
    const accept = c.srv.calls.find((r) => r.url.endsWith("/me/terms"));
    expect(JSON.parse(accept!.body!.toString("utf8"))).toEqual({ version: "v2" });
    c.input.end();
    await c.done;
  });

  it("refuses to publish without name detection (nerRequired) until the client opts out", async () => {
    const c = await cliServer({ me: { termsAccepted: true, termsVersion: "v1" } });
    await c.result("initialize", init);
    await c.result("consent.acceptDisclaimer");
    // The model isn't downloaded and prepare never downloads: NER doesn't run.
    const p = await c.result<PrepareResult>("prepare", { session: SID });
    expect(p.ner).toMatchObject({
      status: "not-downloaded",
      backend: null,
      optOut: false,
      partial: false,
    });
    expect(p.nerRequiredForPublish).toBe(true);
    expect(p.riskFlags).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "ner_not_run", severity: "high" })]),
    );
    const refused = await c.call("upload", { prepareId: p.prepareId, publish: true });
    expect(refused).toMatchObject({
      error: {
        code: RPC_ERROR.nerRequired,
        data: { name: "NerRequiredForPublishError", nerStatus: "not-downloaded" },
      },
    });
    expect(c.srv.calls.some((r) => r.method === "PUT")).toBe(false);

    // Publishing without name detection is an explicit choice: prepare again with ner: false.
    const optedOut = await c.result<PrepareResult>("prepare", { session: SID, ner: false });
    expect(optedOut.nerRequiredForPublish).toBe(false);
    const up = await c.result<{ traceId: string }>("upload", {
      prepareId: optedOut.prepareId,
      publish: true,
    });
    expect(up.traceId).toBe("t_1");
    c.input.end();
    await c.done;
  });

  it("refuses to publish a trace NER only partly scanned until the client passes allowPartialNer", async () => {
    const c = await cliServer({
      me: { termsAccepted: true, termsVersion: "v1" },
      // As if NER loaded and the trace was over its 2 MB budget.
      patch: (traces) => {
        const prepare = traces.prepare.bind(traces);
        traces.prepare = async (...args) => {
          const p = await prepare(...args);
          p.nerStatus = "loaded";
          p.report.riskFlags.push({
            code: "ner_budget_exceeded",
            severity: "high",
            message: "10 bytes of text exceeded the NER budget",
          });
          return p;
        };
      },
    });
    await c.result("initialize", init);
    await c.result("consent.acceptDisclaimer");
    const p = await c.result<PrepareResult>("prepare", { session: SID });
    expect(p.ner.partial).toBe(true);
    expect(p.nerRequiredForPublish).toBe(true);
    expect(await c.call("upload", { prepareId: p.prepareId, publish: true })).toMatchObject({
      error: {
        code: RPC_ERROR.nerRequired,
        data: { name: "NerRequiredForPublishError", nerStatus: "partial" },
      },
    });
    expect(c.srv.calls.some((r) => r.method === "PUT")).toBe(false);

    const accepted = await c.result<PrepareResult>("prepare", {
      session: SID,
      allowPartialNer: true,
    });
    expect(accepted.ner.partial).toBe(true);
    expect(accepted.nerRequiredForPublish).toBe(false);
    const up = await c.result<{ traceId: string }>("upload", {
      prepareId: accepted.prepareId,
      publish: true,
    });
    expect(up.traceId).toBe("t_1");
    c.input.end();
    await c.done;
  });

  it("validates params and maps SDK errors", async () => {
    const c = await cliServer({ env: {} });
    await c.result("initialize", init);
    expect(await c.call("prepare", { session: "" })).toMatchObject({
      error: { code: RPC_ERROR.invalidParams },
    });
    expect(await c.call("prepare", { session: "x", extra: 1 })).toMatchObject({
      error: { code: RPC_ERROR.invalidParams },
    });
    expect(await c.result("auth.status")).toEqual({ loggedIn: false, kind: null, username: null });
    expect(await c.call("consent.status", { publish: true })).toMatchObject({
      error: { code: RPC_ERROR.failed, data: { name: "NotLoggedInError" } },
    });
    expect(await c.call("sessions.resolve", { session: "zzzzzzzz" })).toMatchObject({
      error: { code: RPC_ERROR.failed, data: { name: "TracesError" } },
    });
    c.input.end();
    await c.done;
  });

  it("reports which NER models a strength needs without downloading", async () => {
    const c = await cliServer();
    await c.result("initialize", init);
    const s = await c.result<{ strength: string; models: { name: string; cached: boolean }[] }>(
      "redaction.status",
      { strength: "high" },
    );
    expect(s.strength).toBe("high");
    expect(s.models.map((m) => [m.name, m.cached])).toEqual([
      ["bert-base-NER", false],
      ["openai/privacy-filter", false],
    ]);
    c.input.end();
    await c.done;
  });
});
