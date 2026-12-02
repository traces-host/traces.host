import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { PlaceholderAllocator } from "../src/placeholders.js";
import { convertRe2 } from "../src/rules/re2.js";
import { entropy } from "../src/util/entropy.js";
import { hmacSha256, sha256, toHex } from "../src/util/sha256.js";
import { REDACTOR_VERSION } from "../src/version.js";

describe("utilities", () => {
  it("sha256 / hmac match node:crypto", () => {
    for (const s of ["", "abc", "x".repeat(1000)]) {
      expect(toHex(sha256(new TextEncoder().encode(s)))).toBe(
        createHash("sha256").update(s).digest("hex"),
      );
      const key = new Uint8Array(40).fill(7);
      expect(toHex(hmacSha256(key, s))).toBe(createHmac("sha256", key).update(s).digest("hex"));
    }
  });

  it("entropy", () => {
    expect(entropy("aaaa")).toBe(0);
    expect(entropy("abcd")).toBe(2);
  });

  it("placeholders are consistent, seeded from existing ones, and fake SHAs keep shape", () => {
    const a = new PlaceholderAllocator(new Uint8Array(32));
    a.seed("x [REDACTED_EMAIL_4] y");
    expect(a.placeholder("EMAIL", "a@b.co")).toBe("[REDACTED_EMAIL_5]");
    expect(a.placeholder("EMAIL", "a@b.co")).toBe("[REDACTED_EMAIL_5]");
    expect(a.placeholder("PHONE", "1")).toBe("[REDACTED_PHONE_1]");
    const long = "0123456789abcdef0123456789abcdef01234567";
    a.registerLongSha(long);
    const fake = a.fakeSha(long);
    expect(fake).toMatch(/^[0-9a-f]{40}$/);
    expect(fake).not.toBe(long);
    expect(a.fakeSha("0123456")).toBe(fake.slice(0, 7));
    expect(a.fakeSha(long.toUpperCase())).toBe(fake.toUpperCase());
  });

  it("converts RE2 syntax", () => {
    expect(convertRe2("(?i)abc")).toEqual({ source: "abc", flags: "i" });
    const mixed = convertRe2("x(?i:ab)");
    expect(new RegExp(mixed.source, mixed.flags).test("xAB")).toBe(true);
    expect(new RegExp(mixed.source, mixed.flags).test("XAB")).toBe(false);
    expect(new RegExp(convertRe2("(?P<n>a)\\z").source).test("a")).toBe(true);
  });
});

describe("REDACTOR_VERSION", () => {
  it("matches packages/redact/package.json", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    expect(REDACTOR_VERSION).toBe(`redact@${pkg.version}`);
  });
});
