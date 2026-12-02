import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Parses real command lines through the commander program and checks which options reach the
 * command runners (stubbed here, so nothing touches the disk or the network).
 */
const calls = vi.hoisted(() => ({
  list: [] as unknown[],
  preview: [] as unknown[],
  upload: [] as unknown[],
  tui: [] as unknown[],
}));

vi.mock("../src/commands/list.js", () => ({
  runList: async (_ctx: unknown, o: unknown) => void calls.list.push(o),
}));
vi.mock("../src/commands/preview.js", () => ({
  runPreview: async (_ctx: unknown, _s: string, o: unknown) => {
    calls.preview.push(o);
    return 0;
  },
}));
vi.mock("../src/commands/upload.js", () => ({
  runUpload: async (_ctx: unknown, _s: string[], o: unknown) => {
    calls.upload.push(o);
    return 0;
  },
}));
vi.mock("../src/tui/run.js", () => ({
  runTui: async (_ctx: unknown, o: unknown) => void calls.tui.push(o),
}));

import { buildProgram } from "../src/program.js";

async function run(...argv: string[]) {
  const program = buildProgram({ makeContext: () => ({}) as never });
  program.exitOverride();
  await program.parseAsync(argv, { from: "user" });
}

afterEach(() => {
  calls.list.length = 0;
  calls.preview.length = 0;
  calls.upload.length = 0;
  calls.tui.length = 0;
});

describe("redaction and agent flags on subcommands", () => {
  it("upload <session> honours --no-ner, --strength and --agent after the subcommand", async () => {
    await run("upload", "abcd1234", "--no-ner", "--strength", "high", "--agent", "pi", "--yes");
    expect(calls.upload[0]).toMatchObject({
      ner: false,
      strength: "high",
      agent: "pi",
      yes: true,
    });
  });

  it("upload passes --download-ner through", async () => {
    await run("upload", "abcd1234", "--publish", "--yes", "--download-ner");
    expect(calls.upload[0]).toMatchObject({
      publish: true,
      yes: true,
      downloadNer: true,
      ner: true,
    });
  });

  it("upload keeps NER on and the model unset by default", async () => {
    await run("upload", "abcd1234");
    expect(calls.upload[0]).toMatchObject({ ner: true, strength: undefined, agent: undefined });
  });

  it("upload with no sessions passes the flags to the picker", async () => {
    await run("upload", "--strength", "high", "--no-ner", "--publish");
    expect(calls.tui[0]).toMatchObject({ ner: false, strength: "high", publish: true });
  });

  it("preview honours the flags", async () => {
    await run("preview", "abcd1234", "--strength", "high", "--agent", "codex");
    expect(calls.preview[0]).toMatchObject({ ner: true, strength: "high", agent: "codex" });
  });

  it("list --agent filters by agent", async () => {
    await run("list", "--agent", "pi", "--limit", "5");
    expect(calls.list[0]).toMatchObject({ agent: "pi", limit: 5 });
  });

  it("flags written before the subcommand still count", async () => {
    await run("--no-ner", "--strength", "high", "upload", "abcd1234");
    expect(calls.upload[0]).toMatchObject({ ner: false, strength: "high" });
  });

  it("bare traces still opens the picker with the root flags", async () => {
    await run("--agent", "codex", "--strength", "high");
    expect(calls.tui[0]).toMatchObject({ agent: "codex", ner: true, strength: "high" });
  });
});
