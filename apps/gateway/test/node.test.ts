/**
 * The node:http adapter, driven with stand-in request/response objects (no sockets or ports).
 */
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { silentLogger } from "@traces-host/core-server";
import { describe, expect, it } from "vitest";
import { createNodeListener, toWebRequest, writeWebResponse } from "../src/node.js";

function fakeReq(opts: {
  method: string;
  url: string;
  headers?: Record<string, string | string[]>;
  body?: string[];
}): IncomingMessage {
  const req = Readable.from((opts.body ?? []).map((s) => Buffer.from(s))) as unknown as Record<
    string,
    unknown
  >;
  req.method = opts.method;
  req.url = opts.url;
  req.headers = opts.headers ?? {};
  return req as unknown as IncomingMessage;
}

class FakeRes extends EventEmitter {
  status = 0;
  headers: Record<string, string> = {};
  chunks: Buffer[] = [];
  ended = false;
  destroyed = false;
  headersSent = false;
  writableFinished = false;
  writeHead(status: number, headers: Record<string, string>) {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }
  write(chunk: Uint8Array) {
    this.chunks.push(Buffer.from(chunk));
    return true;
  }
  end(chunk?: string) {
    if (chunk) this.chunks.push(Buffer.from(chunk));
    this.ended = true;
    this.writableFinished = true;
    this.emit("finish");
  }
  destroy() {
    this.destroyed = true;
  }
  text() {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

describe("node adapter", () => {
  it("converts IncomingMessage to a Request with a streamed body", async () => {
    const req = toWebRequest(
      fakeReq({
        method: "POST",
        url: "/tc/1/infer?x=1",
        headers: { "x-tc-session": "abc", "x-multi": ["a", "b"], host: "evil.test" },
        body: ['{"a":', "1}"],
      }),
      new AbortController().signal,
    );
    expect(req.method).toBe("POST");
    expect(new URL(req.url).pathname + new URL(req.url).search).toBe("/tc/1/infer?x=1");
    expect(new URL(req.url).host).toBe("gateway.internal");
    expect(req.headers.get("x-tc-session")).toBe("abc");
    expect(req.headers.get("x-multi")).toBe("a, b");
    expect(await req.text()).toBe('{"a":1}');

    const get = toWebRequest(
      fakeReq({ method: "GET", url: "/healthz" }),
      new AbortController().signal,
    );
    expect(get.body).toBeNull();
  });

  it("writes a streamed Response and drops hop-by-hop headers", async () => {
    const res = new FakeRes();
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("event: a\n\n"));
        c.enqueue(enc.encode("event: b\n\n"));
        c.close();
      },
    });
    await writeWebResponse(
      res as unknown as ServerResponse,
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream", connection: "close" },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers).toEqual({ "content-type": "text/event-stream" });
    expect(res.text()).toBe("event: a\n\nevent: b\n\n");
    expect(res.ended).toBe(true);
  });

  it("aborts the handler's signal and cancels the body when the client disconnects", async () => {
    const res = new FakeRes();
    let cancelled = false;
    let signal: AbortSignal | undefined;
    let sent: () => void = () => {};
    const firstChunkSent = new Promise<void>((r) => {
      sent = r;
    });
    const listener = createNodeListener(async (_req, ctx) => {
      signal = ctx.signal;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("partial"));
        },
        pull() {
          sent();
          return new Promise(() => {});
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }, silentLogger);
    listener(fakeReq({ method: "GET", url: "/tc/1/catalog" }), res as unknown as ServerResponse);
    await firstChunkSent;
    res.emit("close");
    await new Promise((r) => setTimeout(r, 0));
    expect(signal?.aborted).toBe(true);
    expect(cancelled).toBe(true);
    expect(res.text()).toBe("partial");
  });

  it("answers 500 when the handler throws", async () => {
    const res = new FakeRes();
    createNodeListener(async () => {
      throw new Error("boom");
    }, silentLogger)(fakeReq({ method: "GET", url: "/" }), res as unknown as ServerResponse);
    await new Promise((r) => setTimeout(r, 0));
    expect(res.status).toBe(500);
    expect(JSON.parse(res.text()).type).toBe("error");
  });
});
