import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Railway runs `node apps/web/server.js` from the standalone bundle.
  output: "standalone",
  // Trace workspace packages from the monorepo root so the standalone bundle includes them.
  outputFileTracingRoot: path.resolve(process.cwd(), "../.."),
  // /docs/[slug] and /docs/llms.txt read the repo's docs/*.md at request time (paths relative
  // to apps/web).
  outputFileTracingIncludes: {
    "/docs/[slug]": ["../../docs/*.md"],
    "/docs/llms.txt": ["../../docs/*.md"],
  },
  // Workspace packages ship TypeScript sources.
  transpilePackages: [
    "@traces-host/agent-protocol",
    "@traces-host/api-contract",
    "@traces-host/core-server",
    "@traces-host/format",
    "@traces-host/pricing",
    "@traces-host/redact",
  ],
  // Native / runtime-loaded server deps stay external (installed as direct web dependencies).
  serverExternalPackages: ["pg-boss", "postgres", "pino", "@aws-sdk/client-s3"],
  // Decision: Cache Components stays OFF. Every page is rendered per request because the
  // nonce-based CSP needs a fresh nonce per response (PPR static shells cannot carry one), and
  // nearly every page is personalized (auth state, votes, drafts). Data is cached at the
  // HTTP layer instead (ETags on trace content, presigned URLs for blobs).
  cacheComponents: false,
  poweredByHeader: false,
  reactStrictMode: true,
  typedRoutes: false,
  // Lint runs through Biome at the repo root; type checking runs in `next build`.
  experimental: {
    // The workspace packages use NodeNext-style `./x.js` specifiers that point at `./x.ts`
    // sources. Turbopack (Next 16.4) cannot remap them and ignores `extensionAlias`, so the
    // app builds with webpack (`next build --webpack`), which honours this mapping.
    extensionAlias: {
      ".js": [".ts", ".tsx", ".js"],
      ".mjs": [".mts", ".mjs"],
    },
    // Bodies above this are rejected before reaching route handlers (uploads go straight to S3).
    proxyClientMaxBodySize: "1mb",
  },
  async headers() {
    return [
      {
        source: "/schema/:path*",
        headers: [{ key: "access-control-allow-origin", value: "*" }],
      },
    ];
  },
};

export default nextConfig;
