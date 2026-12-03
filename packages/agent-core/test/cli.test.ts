import type { PrepareResult, ProgressParams } from "@traces-host/cli-protocol";
import { MIN_CLI_VERSION, PROTOCOL_VERSION, RPC_ERROR } from "@traces-host/cli-protocol";
import { describe, expect, it } from "vitest";
import {
  CliExitedError,
  CliOutdatedError,
  isNerRequiredError,
  LineQueue,
  type LineTransport,
  TracesCli,
  TracesCliError,
} from "../src/cli/client.js";
import {
  blockedMessage,
  downloadQuestion,
  formatCounts,
  isUnchanged,
  nerPartial,
  nerRequiredForm,
  parseTracesCommand,
  progressMessage,
  resultMessage,
  reviewLines,
} from "../src/cli/describe.js";

type Req = { id?: number; method: string; params?: Record<string, unknown> };

/** An in-memory traces CLI: `serve` answers each request; `push` sends a raw line. */
class FakeCli implements LineTransport {
  sent: Req[] = [];
  closed = false;
  cliVersion = MIN_CLI_VERSION;
  stderr: string[] = [];
  #queue: string[] = [];
  #wake: (() => void) | null = null;
  #ended = false;

  constructor(
    private readonly serve: (req: Req, cli: FakeCli) => unknown | undefined = () => undefined,
  ) {}

  send(line: string): void {
    const req = JSON.parse(line) as Req;
    this.sent.push(req);
    if (req.method === "initialize" && req.id !== undefined) {
      this.reply(req.id, { protocolVersion: PROTOCOL_VERSION, cliVersion: this.cliVersion });
      return;
    }
    if (req.method === "shutdown" && req.id !== undefined) {
      this.reply(req.id, {});
      this.end();
      return;
    }
    const r = this.serve(req, this);
    if (r !== undefined && req.id !== undefined) this.reply(req.id, r);
  }

  reply(id: number, result: unknown) {
    this.push(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  fail(id: number, code: number, message: string, name: string) {
    this.push(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, data: { name } } }));
  }

  notify(method: string, params: unknown) {
    this.push(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  push(line: string) {
    this.#queue.push(line);
    this.#wake?.();
  }

  end() {
    this.#ended = true;
    this.#wake?.();
  }

  get lines(): AsyncIterable<string> {
    const self = this;
    return {
      async *[Symbol.asyncIterator]() {
        while (true) {
          while (self.#queue.length) yield self.#queue.shift()!;
          if (self.#ended) return;
          await new Promise<void>((r) => {
            self.#wake = r;
          });
          self.#wake = null;
        }
      },
    };
  }

  stderrTail() {
    return this.stderr;
  }

  async close() {
    this.closed = true;
    this.end();
  }
}

const client = { name: "traces-code", version: "0.2.0" };

describe("LineQueue", () => {
  it("yields pushed lines in order and ends", async () => {
    const q = new LineQueue();
    q.push("a");
    const seen: string[] = [];
    const reading = (async () => {
      for await (const line of q) seen.push(line);
    })();
    q.push("b");
    await Promise.resolve();
    q.push("c");
    q.end();
    q.push("ignored");
    await reading;
    expect(seen).toEqual(["a", "b", "c"]);
  });
});

describe("TracesCli", () => {
  it("initializes with the protocol version and relays progress for its own request", async () => {
    const fake = new FakeCli((req, cli) => {
      if (req.method === "upload" && req.id !== undefined) {
        cli.notify("$/progress", { id: req.id, phase: "upload", fraction: 0.5 });
        cli.notify("$/progress", { id: 999, phase: "upload", fraction: 0.1 });
        return { traceId: "t_1", status: "draft", url: "https://x/drafts/t_1" };
      }
      return undefined;
    });
    const { cli, info } = await TracesCli.connect({ transport: fake, client });
    expect(info.cliVersion).toBe(MIN_CLI_VERSION);
    expect(fake.sent[0]).toMatchObject({
      method: "initialize",
      params: { protocolVersion: PROTOCOL_VERSION, client },
    });
    const progress: ProgressParams[] = [];
    const r = await cli.request(
      "upload",
      { prepareId: "p", publish: false },
      { onProgress: (p) => progress.push(p) },
    );
    expect(r.traceId).toBe("t_1");
    expect(progress).toEqual([{ id: 2, phase: "upload", fraction: 0.5 }]);
    await cli.close();
    expect(fake.sent.at(-1)?.method).toBe("shutdown");
    expect(fake.closed).toBe(true);
  });

  it("turns CLI errors into TracesCliError and cancellations into AbortError", async () => {
    const fake = new FakeCli((req, cli) => {
      if (req.method === "auth.status" && req.id !== undefined)
        cli.fail(req.id, RPC_ERROR.failed, "You're not logged in.", "NotLoggedInError");
      return undefined;
    });
    const { cli } = await TracesCli.connect({ transport: fake, client });
    const err = await cli.request("auth.status", {}).catch((e) => e);
    expect(err).toBeInstanceOf(TracesCliError);
    expect(err).toMatchObject({ rpcName: "NotLoggedInError", message: "You're not logged in." });

    const controller = new AbortController();
    const pending = cli.request("prepare", { session: "s" }, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fake.sent.at(-1)).toMatchObject({ method: "$/cancel", params: { id: 3 } });
    await cli.close();
  });

  it("fails pending requests with the CLI's stderr when it exits", async () => {
    const fake = new FakeCli();
    const { cli } = await TracesCli.connect({ transport: fake, client });
    const pending = cli.request("prepare", { session: "s" });
    fake.stderr.push("error: node:sqlite is unavailable");
    fake.end();
    const err = await pending.catch((e) => e);
    expect(err).toBeInstanceOf(CliExitedError);
    expect(err.message).toContain("node:sqlite is unavailable");
    await expect(cli.request("auth.status", {})).rejects.toBeInstanceOf(CliExitedError);
  });

  it("times out short requests", async () => {
    const fake = new FakeCli();
    const { cli } = await TracesCli.connect({ transport: fake, client });
    await expect(cli.request("auth.status", {}, { timeoutMs: 5 })).rejects.toThrow(/in time/);
    expect(fake.sent.at(-1)).toMatchObject({ method: "$/cancel" });
    await cli.close();
  });

  it("explains an outdated CLI", async () => {
    const old = new FakeCli();
    old.send = function (line) {
      this.sent.push(JSON.parse(line));
      this.stderr.push('error: Unknown command "rpc". Run `traces --help` for usage.');
      this.end();
    };
    await expect(TracesCli.connect({ transport: old, client })).rejects.toBeInstanceOf(
      CliOutdatedError,
    );

    const mismatch = new FakeCli();
    mismatch.send = function (line) {
      const req = JSON.parse(line) as Req;
      this.sent.push(req);
      if (req.method === "initialize")
        this.fail(req.id!, RPC_ERROR.failed, "speaks protocol 2", "ProtocolError");
      else this.end();
    };
    const err = await TracesCli.connect({ transport: mismatch, client }).catch((e) => e);
    expect(err).toBeInstanceOf(CliOutdatedError);
    expect(err.message).toMatch(/npm install -g @traces-host\/cli@latest/);
  });

  it("refuses a CLI below MIN_CLI_VERSION and accepts newer or non-semver builds", async () => {
    const old = new FakeCli();
    old.cliVersion = "0.3.0";
    const err = await TracesCli.connect({ transport: old, client }).catch((e) => e);
    expect(err).toBeInstanceOf(CliOutdatedError);
    expect(err.message).toContain(`needs ${MIN_CLI_VERSION} or newer`);
    expect(err.message).toContain("it is 0.3.0");
    expect(old.closed).toBe(true);

    for (const v of [MIN_CLI_VERSION, "9.0.0", "dev"]) {
      const ok = new FakeCli();
      ok.cliVersion = v;
      const { cli, info } = await TracesCli.connect({ transport: ok, client });
      expect(info.cliVersion).toBe(v);
      await cli.close();
    }
  });
});

const prepared: PrepareResult = {
  prepareId: "p1",
  sessionKey: "traces-code:ses_1",
  title: "Fix the retry loop",
  messageCount: 12,
  counts: { path: 3, secret: 1, email: 0 },
  riskFlags: [{ code: "ner_not_run", severity: "high", message: "NER did not run." }],
  blocked: false,
  findings: [],
  ner: { status: "not-downloaded", backend: null },
  warnings: [],
  previous: null,
};

describe("describe helpers", () => {
  it("parses /traces subcommands", () => {
    expect(parseTracesCommand("")).toEqual({ action: "status" });
    expect(parseTracesCommand(" Upload ")).toEqual({ action: "upload", publish: false });
    expect(parseTracesCommand("publish")).toEqual({ action: "upload", publish: true });
    expect(parseTracesCommand("publish now")).toEqual({ action: "help", unknown: "publish now" });
    expect(parseTracesCommand("frobnicate")).toEqual({ action: "help", unknown: "frobnicate" });
  });

  it("formats counts and decides when an upload would only repeat the last one", () => {
    expect(formatCounts(prepared.counts)).toBe("3 path, 1 secret");
    expect(formatCounts({})).toBe("nothing redacted");
    const prev = { traceId: "t", published: false, uploadedAt: "x", sameContent: true };
    expect(isUnchanged(null, false)).toBe(false);
    expect(isUnchanged(prev, false)).toBe(true);
    expect(isUnchanged(prev, true)).toBe(false);
    expect(isUnchanged({ ...prev, published: true }, true)).toBe(true);
    expect(isUnchanged({ ...prev, sameContent: false }, false)).toBe(false);
  });

  it("describes the review, including a running session and another CLI account", () => {
    const lines = reviewLines(prepared, {
      running: true,
      accountMismatch: { agent: "octo", cli: "other" },
    });
    expect(lines).toEqual(
      expect.arrayContaining([
        '"Fix the retry loop" (12 messages)',
        "Redacted: 3 path, 1 secret.",
        "High risk: NER did not run.",
        "Names were not checked with the local name detector.",
        "The session is still running: it uploads as of its last finished step.",
      ]),
    );
    expect(lines.join("\n")).toContain("signed in as @other, not @octo");
  });

  it("explains a blocked session without the secret itself", () => {
    const msg = blockedMessage({
      ...prepared,
      blocked: true,
      findings: [{ category: "secret", rule: "aws", field: "messages[3]", preview: "AKIA…(20)" }],
    });
    expect(msg).toContain("1 value(s)");
    expect(msg).toContain("secret in messages[3]: AKIA…(20)");
  });

  it("asks how to publish when name detection didn't run", () => {
    const status = {
      strength: "low" as const,
      nerEnabled: true,
      declined: false,
      available: true,
      detects: "person, organization and location names",
      models: [{ name: "bert-base-NER", approxMb: 110, cached: false, note: null }],
    };
    const p = { ...prepared, nerRequiredForPublish: true };
    expect(reviewLines(p, { running: false, accountMismatch: null }).join("\n")).toContain(
      "Publishing needs the name detector",
    );
    expect(
      reviewLines(prepared, { running: false, accountMismatch: null }).join("\n"),
    ).not.toContain("Publishing needs the name detector");
    const form = nerRequiredForm(p, status);
    expect(form.message).toContain("the name detector isn't downloaded");
    expect(form.options.map((o) => o.value)).toEqual(["download", "without", "draft"]);
    expect(form.options[0]!.description).toContain("bert-base-NER, about 110 MB");
    expect(form.defaultChoice).toBe("download");
    // Nothing to download (unavailable here, or a failure with the models present): no download.
    const unavailable = nerRequiredForm(
      { ...p, ner: { status: "unavailable", backend: null } },
      { ...status, available: false },
    );
    expect(unavailable.message).toContain("can't run on this computer");
    expect(unavailable.options.map((o) => o.value)).toEqual(["without", "draft"]);
    expect(unavailable.defaultChoice).toBe("draft");
    const failed = nerRequiredForm(
      { ...p, ner: { status: "loaded", backend: "bert-base-NER" } },
      { ...status, models: status.models.map((m) => ({ ...m, cached: true })) },
    );
    expect(failed.message).toContain("failed while redacting");
    expect(failed.options.map((o) => o.value)).toEqual(["without", "draft"]);
  });

  it("asks before publishing a session the name detector only partly scanned", () => {
    const p = {
      prepareId: "p1",
      sessionKey: "traces-code:ses_1",
      title: "t",
      messageCount: 2,
      counts: {},
      riskFlags: [
        {
          code: "ner_budget_exceeded",
          severity: "high" as const,
          message: "10 bytes of text exceeded the NER budget",
        },
      ],
      blocked: false,
      findings: [],
      ner: { status: "loaded" as const, backend: "bert-base-NER", partial: true },
      nerRequiredForPublish: true,
      warnings: [],
      previous: null,
    };
    const status = {
      strength: "low" as const,
      nerEnabled: true,
      declined: false,
      available: true,
      detects: "names",
      models: [{ name: "bert-base-NER", approxMb: 110, cached: true, note: null }],
    };
    expect(nerPartial(p)).toBe(true);
    expect(reviewLines(p, { running: false, accountMismatch: null }).join("\n")).toContain(
      "more text than the name detector scans",
    );
    const form = nerRequiredForm(p, status);
    expect(form.message).toContain("part of it was checked by rules only");
    expect(form.options.map((o) => o.value)).toEqual(["draft", "partial"]);
    expect(form.defaultChoice).toBe("draft");
    // A failed run, or a CLI that doesn't report `partial`, gets the usual question.
    const failed = {
      ...p,
      riskFlags: [...p.riskFlags, { code: "ner_failed", severity: "high" as const, message: "x" }],
    };
    expect(nerPartial(failed)).toBe(false);
    expect(nerRequiredForm(failed, status).options.map((o) => o.value)).toEqual([
      "without",
      "draft",
    ]);
    expect(nerPartial({ ...p, ner: { status: "loaded", backend: "bert-base-NER" } })).toBe(false);
  });

  it("recognises a refused publish", () => {
    expect(
      isNerRequiredError(
        new TracesCliError("no NER", "NerRequiredForPublishError", RPC_ERROR.nerRequired),
      ),
    ).toBe(true);
    expect(isNerRequiredError(new TracesCliError("x", "TracesError", RPC_ERROR.failed))).toBe(
      false,
    );
    expect(isNerRequiredError(new Error("x"))).toBe(false);
  });

  it("asks before downloading only the missing models", () => {
    const status = {
      strength: "high" as const,
      nerEnabled: true,
      declined: false,
      available: true,
      detects: "names and more",
      models: [
        { name: "bert-base-NER", approxMb: 110, cached: true, note: null },
        { name: "openai/privacy-filter", approxMb: 950, cached: false, note: "Uses 4 GB." },
      ],
    };
    expect(downloadQuestion(status)).toContain("(openai/privacy-filter, about 950 MB, once)");
    expect(downloadQuestion({ ...status, nerEnabled: false })).toBeNull();
    expect(
      downloadQuestion({ ...status, models: status.models.map((m) => ({ ...m, cached: true })) }),
    ).toBeNull();
  });

  it("words progress and results", () => {
    expect(progressMessage({ id: 1, phase: "upload", fraction: 0.42 })).toBe("Uploading… 42%");
    expect(progressMessage({ id: 1, phase: "done", fraction: 1 })).toBeNull();
    const r = {
      traceId: "t",
      status: "published",
      url: "https://traces.host/t/t",
      isUpdate: false,
      timedOut: false,
      lastError: null,
      collection: null,
      summary: "",
    };
    expect(resultMessage(r)).toBe("Published: https://traces.host/t/t");
    expect(resultMessage({ ...r, status: "draft", url: "u" })).toMatch(
      /^Draft ready for review: u/,
    );
  });
});
