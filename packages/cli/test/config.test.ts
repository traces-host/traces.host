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
      ner_model: "small",
      keep_project_name: true,
    });
    expect(parseRedactConfig('ner_model = "large"').ner_model).toBe("large");
    expect(parseRedactConfig("ner = true")).toEqual({ ...DEFAULT_CONFIG, ner: true });
  });

  it("rejects invalid TOML, wrong types, empty entries and unknown keys", () => {
    expect(() => parseRedactConfig("deny = [")).toThrow(ConfigError);
    expect(() => parseRedactConfig('ner = "yes"')).toThrow(/ner/);
    expect(() => parseRedactConfig('ner_model = "huge"')).toThrow(/ner_model/);
    expect(() => parseRedactConfig('deny = ["", "x"]')).toThrow(/empty/);
    expect(() => parseRedactConfig("colour = true")).toThrow(/unknown key/);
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
    expect(setConfigValue(cfg, "ner_model", [" Large "]).ner_model).toBe("large");
    expect(() => setConfigValue(cfg, "ner_model", ["medium"])).toThrow(/small, large/);
    expect(() => setConfigValue(cfg, "ner_model", ["small", "large"])).toThrow(/small, large/);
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
