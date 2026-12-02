/** Response helpers, cookies and a capped body reader for the tracker's WHATWG handler. */

/**
 * The tracker serves no scripts at all. Styles come from one same-origin stylesheet; avatars
 * from GitHub (through Clerk) only.
 */
export const CSP = [
  "default-src 'none'",
  "style-src 'self'",
  "img-src 'self' https://avatars.githubusercontent.com https://img.clerk.com",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "private, no-store",
};

function withHeaders(extra: Record<string, string> = {}, cookies: string[] = []): Headers {
  const h = new Headers({ ...SECURITY_HEADERS, ...extra });
  for (const c of cookies) h.append("set-cookie", c);
  return h;
}

export function html(body: string, status = 200, cookies: string[] = []): Response {
  return new Response(body, {
    status,
    headers: withHeaders(
      { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP },
      cookies,
    ),
  });
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: withHeaders({ "content-type": "application/json" }),
  });
}

export function redirect(location: string, cookies: string[] = []): Response {
  return new Response(null, { status: 303, headers: withHeaders({ location }, cookies) });
}

export function css(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: withHeaders({
      "content-type": "text/css; charset=utf-8",
      "cache-control": "public, max-age=3600",
    }),
  });
}

export function notFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: withHeaders({ "content-type": "text/plain; charset=utf-8" }),
  });
}

/** Escapes text for HTML element content and quoted attribute values. */
export function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function parseCookies(header: string | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    const name = part.slice(0, i).trim();
    if (name && !out.has(name)) out.set(name, part.slice(i + 1).trim());
  }
  return out;
}

/**
 * `__Host-` cookies: Secure, Path=/, no Domain, so only this origin can set or read them.
 * Max-Age 0 clears one.
 */
export function cookie(name: string, value: string, maxAgeSec: number): string {
  return `${name}=${value}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}; HttpOnly; Secure; SameSite=Lax`;
}

export class BodyTooLargeError extends Error {
  constructor() {
    super("Request body too large");
    this.name = "BodyTooLargeError";
  }
}

/** Reads a body as text, failing as soon as it passes `max` bytes (whatever Content-Length says). */
export async function readBodyCapped(request: Request, max: number): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) throw new BodyTooLargeError();
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
