import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_CONFIG,
  editConfigList,
  loadRedactConfig,
  parseRedactConfig,
  saveRedactConfig,
  serializeRedactConfig,
  setConfigValue,
} from "../src/core/config.js";
import { resolvePaths } from "../src/paths.js";
import { tempDir } from "./helpers.js";

describe("redact.toml", () => {
  it("defaults when the file is missing", async () => {
    expect(await loadRedactConfig(join(await tempDir(), "nope.toml"))).toEqual(DEFAULT_CONFIG);
  });

  it("parses and validates every key", () => {
    const cfg = parseRedactConfig(
      'deny = ["Acme Corp", "project-falcon"]\nallow = ["my-oss"]\nner = false\nkeep_project_name = true\n',
    );
    expect(cfg).toEqual({
      deny: ["Acme Corp", "project-falcon"],
      allow: ["my-oss"],
      ner: false,
      strength: "low",
      keep_project_name: true,
    });
    expect(parseRedactConfig('strength = "high"').strength).toBe("high");
    expect(parseRedactConfig("ner = true")).toEqual({ ...DEFAULT_CONFIG, ner: true });
  });

  it("rejects invalid TOML, wrong types, empty entries and unknown keys", () => {
    expect(() => parseRedactConfig("deny = [")).toThrow(ConfigError);
    expect(() => parseRedactConfig('ner = "yes"')).toThrow(/ner/);
    expect(() => parseRedactConfig('strength = "max"')).toThrow(/strength/);
    expect(() => parseRedactConfig('deny = ["", "x"]')).toThrow(/empty/);
    expect(() => parseRedactConfig("colour = true")).toThrow(/unknown key/);
  });

  it("reads the older ner_model as the strength that runs that model", () => {
    expect(parseRedactConfig('ner_model = "small"')).toEqual(DEFAULT_CONFIG);
    expect(parseRedactConfig('ner_model = "large"\nner = false')).toEqual({
      ...DEFAULT_CONFIG,
      ner: false,
      strength: "high",
    });
    // An explicit strength wins over a leftover ner_model.
    expect(parseRedactConfig('ner_model = "large"\nstrength = "low"').strength).toBe("low");
    expect(() => parseRedactConfig('ner_model = "huge"')).toThrow(
      /ner_model was replaced by strength \("low" or "high"\)/,
    );
    // Saving writes strength, not ner_model.
    const text = serializeRedactConfig(parseRedactConfig('ner_model = "large"'));
    expect(text).toMatch(/^strength = "high"$/m);
    expect(text).not.toMatch(/^ner_model/m);
  });

  it("set/add/remove keep the config valid", () => {
    let cfg = setConfigValue(DEFAULT_CONFIG, "deny", ["a, b", "b", "c"]);
    expect(cfg.deny).toEqual(["a", "b", "c"]);
    cfg = editConfigList(cfg, "deny", "remove", ["B"]);
    expect(cfg.deny).toEqual(["a", "c"]);
    cfg = editConfigList(cfg, "allow", "add", ["x"]);
    expect(cfg.allow).toEqual(["x"]);
    cfg = setConfigValue(cfg, "keep_project_name", ["yes"]);
    expect(cfg.keep_project_name).toBe(true);
    cfg = setConfigValue(cfg, "deny", []);
    expect(cfg.deny).toEqual([]);
    expect(() => setConfigValue(cfg, "ner", ["true", "false"])).toThrow(/exactly one/);
    expect(() => editConfigList(cfg, "ner", "add", ["x"])).toThrow(/deny or allow/);
    expect(setConfigValue(cfg, "strength", [" High "]).strength).toBe("high");
    expect(() => setConfigValue(cfg, "strength", ["medium"])).toThrow(/low, high/);
    expect(() => setConfigValue(cfg, "strength", ["low", "high"])).toThrow(/low, high/);
    expect(() => setConfigValue(cfg, "ner_model", ["large"])).toThrow(/unknown key/);
    expect(() => setConfigValue(cfg, "deny", ["x".repeat(201)])).toThrow();
  });

  it.skipIf(process.platform === "win32")(
    "saves atomically with private permissions and round-trips",
    async () => {
      const path = join(await tempDir(), "traces", "redact.toml");
      const cfg = { ...DEFAULT_CONFIG, deny: ['quote "me"', "ünïcode"] };
      await saveRedactConfig(path, cfg);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect(await readFile(path, "utf8")).toMatch(/^# traces redaction settings/);
      expect(await loadRedactConfig(path)).toEqual(cfg);
    },
  );
});

describe("paths", () => {
  it("follows XDG variables and TRACES_* overrides", () => {
    const p = resolvePaths({}, "/home/u");
    expect(p.redactConfig).toBe("/home/u/.config/traces/redact.toml");
    expect(p.uploadsState).toBe("/home/u/.local/state/traces/uploads.json");
    expect(p.summaryCache).toBe("/home/u/.cache/traces/summaries.json");
    expect(p.modelsDir).toBe("/home/u/.cache/traces/models");
    const x = resolvePaths(
      { XDG_CONFIG_HOME: "/x/cfg", XDG_STATE_HOME: "/x/st", XDG_CACHE_HOME: "relative" },
      "/home/u",
    );
    expect(x.configDir).toBe("/x/cfg/traces");
    expect(x.stateDir).toBe("/x/st/traces");
    expect(x.cacheDir).toBe("/home/u/.cache/traces");
    expect(resolvePaths({ TRACES_CONFIG_DIR: "/t/c" }, "/h").credentials).toBe(
      "/t/c/credentials.json",
    );
  });
});
