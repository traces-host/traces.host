#!/usr/bin/env node
// A stand-in for npm in the release flow tests: `view`, `publish`, `whoami` and `--version` against a JSON registry
// in $FAKE_NPM_STATE. Every call is appended to its `calls` list. $FAKE_NPM_FAIL_PUBLISH makes `publish` fail for
// the package names it lists (comma-separated), or for every package when it is "*".
import { createHash } from "node:crypto";
import fs from "node:fs";

const stateFile = process.env.FAKE_NPM_STATE;
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const args = process.argv.slice(2);
state.calls.push(args);
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const exit = (code, out = "", err = "") => {
  save();
  if (out) process.stdout.write(`${out}\n`);
  if (err) process.stderr.write(`${err}\n`);
  process.exit(code);
};

if (args[0] === "--version") exit(0, state.npmVersion ?? "11.6.0");
if (args[0] === "whoami") exit(state.loggedIn === false ? 1 : 0, "tester", "ENEEDAUTH");
if (args[0] === "view") {
  const spec = args[1];
  const at = spec.lastIndexOf("@");
  const [name, version] = at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, undefined];
  const pkg = state.packages[name];
  if (!pkg) exit(1, "", "npm error code E404");
  if (version) exit(0, pkg.versions[version] ?? "");
  const versions = Object.keys(pkg.versions);
  exit(0, JSON.stringify({ "dist-tags": pkg.distTags ?? {}, versions }));
}
if (args[0] === "publish") {
  const tarball = args[1];
  const tag = args.find((a) => a.startsWith("--tag="))?.slice(6) ?? "latest";
  const manifest = JSON.parse(
    (await import("node:child_process")).spawnSync(
      "tar",
      ["-xzOf", tarball, "package/package.json"],
      { encoding: "utf8" },
    ).stdout,
  );
  const fail = (process.env.FAKE_NPM_FAIL_PUBLISH ?? "").split(",");
  if (fail.includes("*") || fail.includes(manifest.name)) exit(1, "", "npm error publish failed");
  if (args.includes("--dry-run")) exit(0, `+ ${manifest.name}@${manifest.version} (dry-run)`);
  state.packages[manifest.name] ??= { versions: {}, distTags: {} };
  const pkg = state.packages[manifest.name];
  if (pkg.versions[manifest.version]) exit(1, "", "npm error cannot publish over");
  pkg.versions[manifest.version] =
    `sha512-${createHash("sha512").update(fs.readFileSync(tarball)).digest("base64")}`;
  pkg.distTags[tag] = manifest.version;
  exit(0, `+ ${manifest.name}@${manifest.version}`);
}
exit(1, "", `fake npm: unsupported ${args.join(" ")}`);
