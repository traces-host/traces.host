import { describe, expect, it } from "vitest";
import {
  b64urlDecode,
  b64urlEncode,
  deriveSigningSecret,
  gatewayError,
  mintToken,
  parseAgentClient,
  sessionKey,
  sha256Hex,
  signedHeaders,
  signRequest,
  verifySignature,
  verifyToken,
} from "../src/index.js";

const SECRET = "x".repeat(40);
const NOW = new Date("2026-11-30T12:00:00Z");

describe("encoding", () => {
  it("round-trips base64url", () => {
    const bytes = new Uint8Array([0, 1, 250, 251, 252, 253, 254, 255]);
    expect(b64urlDecode(b64urlEncode(bytes))).toEqual(bytes);
    expect(b64urlDecode("not base64!")).toBeNull();
  });

  it("hashes like sha256", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("tokens", () => {
  it("mints and verifies", async () => {
    const minted = await mintToken(SECRET, "u_abc", { now: NOW });
    expect(minted.token.startsWith("tc1.")).toBe(true);
    const res = await verifyToken(SECRET, minted.token, { now: NOW });
    expect(res).toEqual({ ok: true, payload: minted.payload });
    expect(minted.signingSecret).toBe(await deriveSigningSecret(SECRET, minted.token));
  });

  it("rejects tampering, wrong secret and expiry", async () => {
    const { token } = await mintToken(SECRET, "u_abc", { now: NOW, ttlSec: 60 });
    const [p, body, mac] = token.split(".") as [string, string, string];
    const forged = `${p}.${b64urlEncode(new TextEncoder().encode('{"v":1,"sub":"u_admin","iat":1,"exp":9999999999,"jti":"x"}'))}.${mac}`;
    expect((await verifyToken(SECRET, forged, { now: NOW })).ok).toBe(false);
    expect(await verifyToken("y".repeat(40), token, { now: NOW })).toEqual({
      ok: false,
      reason: "bad_mac",
    });
    expect(await verifyToken(SECRET, token, { now: new Date(NOW.getTime() + 61_000) })).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(await verifyToken(SECRET, `${p}.${body}`, { now: NOW })).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("refuses short secrets", async () => {
    await expect(mintToken("short", "u_abc")).rejects.toThrow(/at least/);
  });
});

describe("signatures", () => {
  const base = { method: "POST", pathAndQuery: "/tc/1/infer", session: "s1", body: '{"a":1}' };

  it("verifies a fresh signature and rejects changes", async () => {
    const ts = Math.floor(NOW.getTime() / 1000);
    const sig = await signRequest("secret", { ...base, ts });
    const ok = await verifySignature(
      "secret",
      { ...base, ts: String(ts), signature: sig },
      { now: NOW },
    );
    expect(ok).toEqual({ ok: true });
    for (const change of [
      { body: '{"a":2}' },
      { session: "s2" },
      { pathAndQuery: "/tc/1/usage" },
      { method: "GET" },
    ]) {
      const res = await verifySignature(
        "secret",
        { ...base, ...change, ts: String(ts), signature: sig },
        { now: NOW },
      );
      expect(res).toEqual({ ok: false, reason: "bad_signature" });
    }
  });

  it("rejects stale or missing signatures", async () => {
    const ts = Math.floor(NOW.getTime() / 1000) - 301;
    const sig = await signRequest("secret", { ...base, ts });
    expect(
      await verifySignature("secret", { ...base, ts: String(ts), signature: sig }, { now: NOW }),
    ).toEqual({ ok: false, reason: "stale" });
    expect(
      await verifySignature("secret", { ...base, ts: null, signature: sig }, { now: NOW }),
    ).toEqual({ ok: false, reason: "missing" });
  });

  it("builds the header set", async () => {
    const h = await signedHeaders({
      token: "tc1.a.b",
      signingSecret: "secret",
      clientVersion: "0.1.0",
      ...base,
      now: NOW,
    });
    expect(h.authorization).toBe("Bearer tc1.a.b");
    expect(h["x-tc-client"]).toBe("traces-code/0.1.0");
    expect(parseAgentClient(h["x-tc-client"])).toBe("0.1.0");
    expect(parseAgentClient("curl/8.0")).toBeNull();
    expect(parseAgentClient("traces-code/0.0.0-local")).toBe("0.0.0-local");
    expect(parseAgentClient("traces-code/1.2.3-beta.1+abc")).toBe("1.2.3-beta.1+abc");
    expect(parseAgentClient("traces-code/local")).toBeNull();
  });

  it("derives the session key like sourceKeyHash", async () => {
    expect(await sessionKey("ses_1")).toBe(await sha256Hex("traces-code:ses_1"));
  });
});

describe("errors", () => {
  it("uses the Anthropic envelope", () => {
    const e = gatewayError("limit_reached", "Limit", { window: "5h", resetsAt: "x" });
    expect(e.status).toBe(429);
    expect(e.body.error.type).toBe("rate_limit_error");
    expect(e.body.tc).toEqual({ code: "limit_reached", window: "5h", resetsAt: "x" });
  });
});
