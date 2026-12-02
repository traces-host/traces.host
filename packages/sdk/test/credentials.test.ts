import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { CredentialStore, KEYCHAIN_SERVICE } from "../src/core/credentials.js";
import { memoryKeyring, tempDir } from "./helpers.js";

const ORIGIN = "https://traces.test";

describe("CredentialStore", () => {
  it("stores credentials in the keychain (service traces.host, account = origin)", async () => {
    const kr = memoryKeyring();
    const file = join(await tempDir(), "cfg", "credentials.json");
    const s = new CredentialStore(file, kr);
    expect(await s.save(ORIGIN, { kind: "api_key", apiKey: "ak" })).toBe("keychain");
    expect(JSON.parse(kr.data.get(`${KEYCHAIN_SERVICE}|${ORIGIN}`)!)).toEqual({
      kind: "api_key",
      apiKey: "ak",
    });
    await expect(stat(file)).rejects.toThrow();
    expect(await s.load(ORIGIN)).toEqual({
      creds: { kind: "api_key", apiKey: "ak" },
      backend: "keychain",
    });
    expect(await s.delete(ORIGIN)).toBe(true);
    expect(await s.load(ORIGIN)).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "falls back to a 0600 file in a 0700 directory when the keychain fails",
    async () => {
      const file = join(await tempDir(), "config", "traces", "credentials.json");
      const s = new CredentialStore(file, memoryKeyring({ fail: true }));
      expect(await s.save(ORIGIN, { kind: "api_key", apiKey: "secret-key" })).toBe("file");
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(file))).mode & 0o777).toBe(0o700);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
        [ORIGIN]: { kind: "api_key", apiKey: "secret-key" },
      });
      expect(await s.load(ORIGIN)).toEqual({
        creds: { kind: "api_key", apiKey: "secret-key" },
        backend: "file",
      });
      // Other origins are kept separately.
      await s.save("https://staging.traces.test", { kind: "api_key", apiKey: "other" });
      expect(await s.delete(ORIGIN)).toBe(true);
      expect(await s.load(ORIGIN)).toBeNull();
      expect((await s.load("https://staging.traces.test"))?.creds).toEqual({
        kind: "api_key",
        apiKey: "other",
      });
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    },
  );

  it("uses the file when the native keyring module is missing", async () => {
    const file = join(await tempDir(), "credentials.json");
    const s = new CredentialStore(file, async () => null);
    expect(await s.backendName()).toBe("file");
    expect(await s.save(ORIGIN, { kind: "api_key", apiKey: "k" })).toBe("file");
    expect((await s.load(ORIGIN))?.backend).toBe("file");
  });

  it("removes a stale file copy once the keychain works again", async () => {
    const file = join(await tempDir(), "credentials.json");
    await new CredentialStore(file, memoryKeyring({ fail: true })).save(ORIGIN, {
      kind: "api_key",
      apiKey: "old",
    });
    const s = new CredentialStore(file, memoryKeyring());
    expect(await s.save(ORIGIN, { kind: "api_key", apiKey: "new" })).toBe("keychain");
    await expect(stat(file)).rejects.toThrow();
  });

  it("ignores malformed stored values", async () => {
    const kr = memoryKeyring();
    kr.data.set(`${KEYCHAIN_SERVICE}|${ORIGIN}`, "{not json");
    const s = new CredentialStore(join(await tempDir(), "c.json"), kr);
    expect(await s.load(ORIGIN)).toBeNull();
  });
});
