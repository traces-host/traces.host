/**
 * Stand-in for `@clerk/nextjs/server` in route tests. Tests choose the identity behind the next
 * request with `signInAs()` and inspect created/revoked API keys.
 */
import { vi } from "vitest";

export type TokenType = "session_token" | "oauth_token" | "api_key";

interface Identity {
  tokenType: TokenType;
  userId: string | null;
  orgId?: string | null;
  /** OAuth tokens: the Clerk OAuth app that issued the token, and its scopes. */
  clientId?: string | null;
  scopes?: string[] | null;
}

/** What the traces CLI's OAuth tokens carry (CLERK_OAUTH_CLIENT_ID in vitest.config.ts). */
export const CLI_OAUTH = {
  clientId: "oauth_client_test",
  scopes: ["profile", "email", "offline_access"],
};

let identity: Identity | null = null;

/** Clerk users returned by `clerkClient().users.getUser` (raw UserJSON). */
export const clerkUsers = new Map<string, Record<string, unknown>>();

export function signInAs(clerkUserId: string | null, tokenType: TokenType = "session_token") {
  identity =
    clerkUserId === null
      ? null
      : { tokenType, userId: clerkUserId, ...(tokenType === "oauth_token" ? CLI_OAUTH : {}) };
}

/** An OAuth access token with a chosen issuing app and scopes. */
export function signInWithOAuth(
  clerkUserId: string,
  token: { clientId: string | null; scopes: string[] | null },
) {
  identity = { tokenType: "oauth_token", userId: clerkUserId, ...token };
}

export function signInWithOrgKey(orgId: string) {
  identity = { tokenType: "api_key", userId: null, orgId };
}

export function signOut() {
  identity = null;
}

export const auth = vi.fn(async (opts?: { acceptsToken?: readonly string[] }) => {
  const accepted = opts?.acceptsToken ?? ["session_token"];
  if (!identity || !accepted.includes(identity.tokenType)) {
    return { isAuthenticated: false, tokenType: null, userId: null };
  }
  return {
    isAuthenticated: true,
    tokenType: identity.tokenType,
    userId: identity.userId,
    orgId: identity.orgId ?? null,
    clientId: identity.clientId ?? null,
    scopes: identity.scopes ?? null,
  };
});

export const apiKeys = {
  create: vi.fn(async (p: { name: string; subject: string }) => ({
    id: `ak_${Math.random().toString(36).slice(2, 10)}`,
    name: p.name,
    subject: p.subject,
    secret: `secret_${p.subject}`,
  })),
  get: vi.fn(),
  list: vi.fn(),
  revoke: vi.fn(),
};

export const clerkClient = vi.fn(async () => ({
  users: {
    getUser: vi.fn(async (id: string) => {
      const raw = clerkUsers.get(id);
      if (!raw) throw new Error(`Clerk user ${id} not found`);
      return { id, raw };
    }),
    deleteUser: vi.fn(async () => ({})),
  },
  apiKeys,
}));

export function resetClerk() {
  identity = null;
  clerkUsers.clear();
  auth.mockClear();
  apiKeys.create.mockClear();
}
