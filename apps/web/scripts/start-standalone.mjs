/**
 * Starts the standalone Next server (Railway start command; PORT comes from the platform).
 *
 * Next's standalone server binds to $HOSTNAME, and containers set HOSTNAME to their own
 * hostname, so the server would not accept connections on every interface. `::` listens on
 * IPv4 and IPv6 (Railway's private network is IPv6). LISTEN_HOST overrides it.
 */
process.env.HOSTNAME = process.env.LISTEN_HOST || "::";

await import("../.next/standalone/apps/web/server.js");
