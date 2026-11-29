import { rm } from "node:fs/promises";
import { z } from "zod";
import { readJsonFile, writeFileAtomic } from "../util/fs.js";
import { debug } from "../util/log.js";

export const KEYCHAIN_SERVICE = "traces.host";

export const OAuthCredentials = z.object({
  kind: z.literal("oauth"),
  accessToken: z.string(),
  refreshToken: z.string().nullable(),
  /** Epoch ms; null when the server did not report a lifetime. */
  expiresAt: z.number().nullable(),
  clientId: z.string(),
  tokenEndpoint: z.string(),
  revocationEndpoint: z.string().nullable(),
});
export const ApiKeyCredentials = z.object({
  kind: z.literal("api_key"),
  apiKey: z.string(),
});
export const StoredCredentials = z.discriminatedUnion("kind", [
  OAuthCredentials,
  ApiKeyCredentials,
]);
export type OAuthCredentials = z.infer<typeof OAuthCredentials>;
export type ApiKeyCredentials = z.infer<typeof ApiKeyCredentials>;
export type StoredCredentials = z.infer<typeof StoredCredentials>;

/** Minimal keychain surface (implemented with @napi-rs/keyring; faked in tests). */
export interface Keyring {
  get(service: string, account: string): Promise<string | null>;
  set(service: string, account: string, secret: string): Promise<void>;
  delete(service: string, account: string): Promise<boolean>;
}

export type CredentialBackend = "keychain" | "file";

/** Loads @napi-rs/keyring lazily. Returns null when the native module is unavailable. */
export async function loadNativeKeyring(): Promise<Keyring | null> {
  try {
    const mod = (await import("@napi-rs/keyring")) as typeof import("@napi-rs/keyring");
    const { AsyncEntry } = mod;
    return {
      get: (s, a) => new AsyncEntry(s, a).getPassword().then((v) => v ?? null),
      set: (s, a, secret) => new AsyncEntry(s, a).setPassword(secret),
      delete: (s, a) => new AsyncEntry(s, a).deleteCredential(),
    };
  } catch (err) {
    debug("keyring unavailable:", (err as Error).message);
    return null;
  }
}

type CredentialFile = Record<string, unknown>;

/**
 * Stores credentials per API origin in the OS keychain (service "traces.host", account = origin),
 * falling back to `credentials.json` (0600, directory 0700) when the keychain can't be used.
 */
export class CredentialStore {
  constructor(
    private readonly filePath: string,
    private readonly keyring: Keyring | null | (() => Promise<Keyring | null>) = loadNativeKeyring,
  ) {}

  #resolved: Keyring | null | undefined;

  async #keyring(): Promise<Keyring | null> {
    if (this.#resolved === undefined) {
      this.#resolved = typeof this.keyring === "function" ? await this.keyring() : this.keyring;
    }
    return this.#resolved;
  }

  async #readFile(): Promise<CredentialFile> {
    const data = await readJsonFile<CredentialFile>(this.filePath);
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  }

  async #writeFile(data: CredentialFile): Promise<void> {
    if (Object.keys(data).length === 0) {
      await rm(this.filePath, { force: true });
      return;
    }
    await writeFileAtomic(this.filePath, `${JSON.stringify(data, null, 2)}\n`, {
      mode: 0o600,
      dirMode: 0o700,
    });
  }

  async load(
    origin: string,
  ): Promise<{ creds: StoredCredentials; backend: CredentialBackend } | null> {
    const kr = await this.#keyring();
    if (kr) {
      try {
        const raw = await kr.get(KEYCHAIN_SERVICE, origin);
        if (raw) {
          const parsed = StoredCredentials.safeParse(JSON.parse(raw));
          if (parsed.success) return { creds: parsed.data, backend: "keychain" };
        }
      } catch (err) {
        debug("keychain read failed:", (err as Error).message);
      }
    }
    const file = await this.#readFile();
    const parsed = StoredCredentials.safeParse(file[origin]);
    return parsed.success ? { creds: parsed.data, backend: "file" } : null;
  }

  /** Saves to the keychain when possible, otherwise to the 0600 file. Returns the backend used. */
  async save(origin: string, creds: StoredCredentials): Promise<CredentialBackend> {
    const value = JSON.stringify(StoredCredentials.parse(creds));
    const kr = await this.#keyring();
    if (kr) {
      try {
        await kr.set(KEYCHAIN_SERVICE, origin, value);
        // Don't leave a stale copy behind in the fallback file.
        const file = await this.#readFile();
        if (origin in file) {
          delete file[origin];
          await this.#writeFile(file);
        }
        return "keychain";
      } catch (err) {
        debug("keychain write failed, using file fallback:", (err as Error).message);
      }
    }
    const file = await this.#readFile();
    file[origin] = JSON.parse(value);
    await this.#writeFile(file);
    return "file";
  }

  /** Removes credentials from both backends. Returns true when anything was deleted. */
  async delete(origin: string): Promise<boolean> {
    let deleted = false;
    const kr = await this.#keyring();
    if (kr) {
      try {
        deleted = (await kr.delete(KEYCHAIN_SERVICE, origin)) || deleted;
      } catch (err) {
        debug("keychain delete failed:", (err as Error).message);
      }
    }
    const file = await this.#readFile();
    if (origin in file) {
      delete file[origin];
      await this.#writeFile(file);
      deleted = true;
    }
    return deleted;
  }

  async backendName(): Promise<CredentialBackend> {
    return (await this.#keyring()) ? "keychain" : "file";
  }
}
