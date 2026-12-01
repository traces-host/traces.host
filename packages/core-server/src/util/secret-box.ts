/**
 * AES-256-GCM sealing for secrets kept in Postgres (provider API keys, manual redaction strings).
 * Format: `sb1:<iv b64url>:<ciphertext+tag b64url>`. The key comes from SECRETS_ENCRYPTION_KEY
 * (32 bytes, base64). Plaintext is never logged; callers only ever show `last4` of API keys.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface SecretBox {
  seal(plaintext: string): string;
  open(sealed: string): string;
}

const PREFIX = "sb1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Parses a base64 (or base64url) 32-byte key; throws with a readable message otherwise. */
export function parseSecretsKey(value: string): Buffer {
  const key = Buffer.from(
    value.trim(),
    value.includes("-") || value.includes("_") ? "base64url" : "base64",
  );
  if (key.length !== 32) {
    throw new Error(
      "SECRETS_ENCRYPTION_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32)",
    );
  }
  return key;
}

export function createSecretBox(key: string | Buffer): SecretBox {
  const k = typeof key === "string" ? parseSecretsKey(key) : key;
  if (k.length !== 32) throw new Error("secret box key must be 32 bytes");
  return {
    seal(plaintext) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", k, iv);
      const ct = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      return `${PREFIX}:${iv.toString("base64url")}:${ct.toString("base64url")}`;
    },
    open(sealed) {
      const [prefix, ivB64, ctB64] = sealed.split(":");
      if (prefix !== PREFIX || !ivB64 || !ctB64) throw new Error("unrecognized secret format");
      const iv = Buffer.from(ivB64, "base64url");
      const data = Buffer.from(ctB64, "base64url");
      if (iv.length !== IV_BYTES || data.length < TAG_BYTES) throw new Error("corrupt secret");
      const decipher = createDecipheriv("aes-256-gcm", k, iv);
      decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
      return Buffer.concat([
        decipher.update(data.subarray(0, data.length - TAG_BYTES)),
        decipher.final(),
      ]).toString("utf8");
    },
  };
}
