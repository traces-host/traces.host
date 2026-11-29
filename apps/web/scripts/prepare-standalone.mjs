/**
 * Completes the `output: "standalone"` bundle after `next build`. Next leaves the client assets
 * (`.next/static`) and `public/` out of it on purpose, expecting a CDN or a copy step.
 */
import { cpSync, existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("..", import.meta.url));
// outputFileTracingRoot is the repo root, so the app sits at apps/web inside the bundle.
const bundle = `${app}.next/standalone/apps/web/`;

if (!existsSync(`${bundle}server.js`)) {
  console.error(`prepare-standalone: ${bundle}server.js not found (did next build run?)`);
  process.exit(1);
}

for (const dir of [".next/static", "public"]) {
  if (!existsSync(`${app}${dir}`)) continue;
  rmSync(`${bundle}${dir}`, { recursive: true, force: true });
  cpSync(`${app}${dir}`, `${bundle}${dir}`, { recursive: true });
}

console.log("prepare-standalone: copied client assets into the standalone bundle");
