import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { REQUEST_ID_HEADER, requestIdFor } from "@/lib/request-id";

/** Pages that need a signed-in user. API routes authenticate inside their handlers. */
const isProtectedPage = createRouteMatcher([
  "/drafts(.*)",
  "/dashboard(.*)",
  "/settings(.*)",
  "/admin(.*)",
  "/cli/device(.*)",
]);

const isApi = (pathname: string) => pathname.startsWith("/api/") || pathname.startsWith("/schema/");

/**
 * Extra CSP sources merged into Clerk's strict (nonce + 'strict-dynamic') policy.
 * Trace content is untrusted: no remote images are ever rendered from it, so img-src only
 * allows avatars (GitHub via Clerk) and same-origin assets.
 */
const CSP_DIRECTIVES = {
  "default-src": ["self"],
  "img-src": [
    "self",
    "data:",
    "blob:",
    "https://img.clerk.com",
    "https://avatars.githubusercontent.com",
  ],
  "font-src": ["self", "data:"],
  "object-src": ["none"],
  "base-uri": ["self"],
  "form-action": ["self"],
  "frame-ancestors": ["none"],
  "worker-src": ["self", "blob:"],
  "manifest-src": ["self"],
  // Only in production: on http://localhost it would break every subresource in dev.
  ...(process.env.NODE_ENV === "production" ? { "upgrade-insecure-requests": [] } : {}),
};

export default clerkMiddleware(
  async (auth, req) => {
    if (isProtectedPage(req)) await auth.protect();
    // Request ID on the request (route handlers, logs, error reports) and the response.
    const reqId = requestIdFor(req.headers.get(REQUEST_ID_HEADER));
    const headers = new Headers(req.headers);
    headers.set(REQUEST_ID_HEADER, reqId);
    const res = NextResponse.next({ request: { headers } });
    res.headers.set(REQUEST_ID_HEADER, reqId);
    res.headers.set("x-content-type-options", "nosniff");
    res.headers.set("referrer-policy", "strict-origin-when-cross-origin");
    res.headers.set("x-frame-options", "DENY");
    res.headers.set("cross-origin-opener-policy", "same-origin");
    res.headers.set(
      "permissions-policy",
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    );
    if (process.env.NODE_ENV === "production") {
      res.headers.set("strict-transport-security", "max-age=63072000; includeSubDomains; preload");
    }
    return res;
  },
  // Pages get a per-request nonce CSP (Clerk adds its own origins). JSON APIs don't need one.
  (req) =>
    isApi(req.nextUrl.pathname)
      ? {}
      : {
          contentSecurityPolicy: {
            strict: true,
            directives: CSP_DIRECTIVES,
          },
        },
);

export const config = {
  matcher: [
    // Everything except Next internals and static files (unless they appear in search params).
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for API routes.
    "/(api|trpc)(.*)",
  ],
};
