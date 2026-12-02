// The release flow end to end on a temp git repo with a bare "origin", a stub adapter and a fake npm
// (fixtures/fake-npm.mjs) that keeps its registry in a JSON file. Nothing touches the network or the real npm.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BASE_ENV,
  createShell,
  integrityOf,
  packageJsonVersion,
  ReleaseError,
  today,
} from "../src/lib.mjs";
import { main } from "../src/release.mjs";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const NAME = "@traces-host/example";
const GITHUB_ENV = [
  "GITHUB_ACTIONS",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "GITHUB_OUTPUT",
  "GITHUB_REF",
];

let t;

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "release-flow-test-")));
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  const bin = path.join(root, "bin");
  const stateFile = path.join(root, "npm.json");
  fs.mkdirSync(path.join(work, "pkg"), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "npm"),
    `#!/bin/sh\nexec "${process.execPath}" "${path.join(fixtures, "fake-npm.mjs")}" "$@"\n`,
  );
  fs.chmodSync(path.join(bin, "npm"), 0o755);
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      calls: [],
      packages: { [NAME]: { versions: { "0.3.0": "sha512-old" }, distTags: { latest: "0.3.0" } } },
    }),
  );

  const extraEnv = {};
  const env = () => ({
    ...BASE_ENV,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    FAKE_NPM_STATE: stateFile,
    ...extraEnv,
  });
  const sh = createShell({ cwd: work, env, quiet: true });
  const g = (...args) => {
    const res = sh.capture("git", args);
    assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
    return res.stdout;
  };
  createShell({ cwd: root, quiet: true }).run("git", [
    "init",
    "--quiet",
    "--bare",
    "-b",
    "main",
    remote,
  ]);
  g("init", "--quiet", "-b", "main");
  for (const [k, v] of [
    ["user.email", "test@example.invalid"],
    ["user.name", "Test"],
    ["commit.gpgsign", "false"],
    ["tag.gpgsign", "false"],
  ])
    g("config", k, v);
  g("remote", "add", "origin", remote);
  const packageJson = path.join(work, "pkg/package.json");
  const changelog = path.join(work, "pkg/CHANGELOG.md");
  fs.writeFileSync(packageJson, `{\n  "name": "${NAME}",\n  "version": "0.3.0"\n}\n`);
  fs.copyFileSync(path.join(fixtures, "CHANGELOG.before.md"), changelog);
  g("add", ".");
  g("commit", "--quiet", "-m", "Initial");
  g("push", "--quiet", "origin", "main");

  const builds = [];
  const options = { failBuild: false };
  const adapter = {
    name: NAME,
    workspace: NAME,
    short: "cli",
    tagPrefix: "cli-v",
    repoRoot: work,
    packageJson,
    changelog,
    versionFiles: [packageJsonVersion(packageJson)],
    usage: "Example usage",
    env,
    packageNames: () => [NAME],
    build(ctx) {
      builds.push(ctx.version);
      if (options.failBuild) throw new ReleaseError("build failed");
    },
    pack(ctx, dir) {
      const stage = fs.mkdtempSync(path.join(root, "stage-"));
      fs.mkdirSync(path.join(stage, "package"));
      fs.writeFileSync(
        path.join(stage, "package/package.json"),
        JSON.stringify({ name: NAME, version: ctx.version }),
      );
      const tarball = path.join(dir, `traces-host-example-${ctx.version}.tgz`);
      sh.run("tar", ["-czf", tarball, "-C", stage, "package"]);
      return [{ name: NAME, tarball }];
    },
  };
  const state = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const publishes = () => state().calls.filter((c) => c[0] === "publish");
  const run = (...argv) => main(adapter, argv);
  const bump = (version) => {
    const text = fs
      .readFileSync(packageJson, "utf8")
      .replace(/"version": "[^"]*"/, `"version": "${version}"`);
    fs.writeFileSync(packageJson, text);
    g("commit", "--quiet", "-am", `Bump to ${version}`);
  };
  const outputs = () => {
    const file = path.join(root, "outputs.txt");
    process.env.GITHUB_OUTPUT = file;
    return () =>
      Object.fromEntries(
        fs
          .readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .map((l) => l.split("=")),
      );
  };
  return {
    root,
    remote,
    work,
    sh,
    g,
    adapter,
    builds,
    options,
    extraEnv,
    state,
    publishes,
    run,
    bump,
    outputs,
    packageJson,
    changelog,
  };
}

const savedEnv = {};
beforeEach(() => {
  for (const key of GITHUB_ENV) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  mock.method(console, "log", () => {});
  mock.method(console, "error", () => {});
  t = setup();
});
afterEach(() => {
  mock.restoreAll();
  for (const key of GITHUB_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(t.root, { recursive: true, force: true });
});

const version = (file) => JSON.parse(fs.readFileSync(file, "utf8")).version;
const oidc = () => {
  process.env.GITHUB_ACTIONS = "true";
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://token.example.invalid";
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "token";
};

describe("modes", () => {
  it("refuses to run without a mode and points at prepare", async () => {
    await assert.rejects(t.run(), /no mode given.*release prepare/s);
    await assert.rejects(t.run("patch"), /unknown mode "patch"/);
  });

  it("refuses flags that don't belong to a mode", async () => {
    await assert.rejects(
      t.run("prepare", "patch", "--dry-run"),
      /--dry-run can't be used with prepare/,
    );
    await assert.rejects(t.run("publish", "--dir", "x", "--otp", "1"), /--otp can't be used/);
    await assert.rejects(t.run("prepare"), /needs one version argument/);
  });
});

describe("prepare", () => {
  it("bumps the version, moves the changelog and dry-runs the publish without committing", async () => {
    t.g("switch", "--quiet", "-c", "t3/release-cli-0.4.0");
    const head = t.g("rev-parse", "HEAD");
    await t.run("prepare", "minor");

    assert.equal(version(t.packageJson), "0.4.0");
    const changelog = fs.readFileSync(t.changelog, "utf8");
    assert.equal(
      changelog,
      fs
        .readFileSync(path.join(fixtures, "CHANGELOG.after.md"), "utf8")
        .replace("## 0.4.0 - 2026-12-02", `## 0.4.0 - ${today()}`),
    );
    assert.deepEqual(t.builds, ["0.4.0"]);
    const [publish] = t.publishes();
    assert.ok(publish.includes("--dry-run"), publish.join(" "));
    assert.ok(publish.includes("--tag=latest"));
    assert.equal(t.state().packages[NAME].versions["0.4.0"], undefined, "nothing is published");
    assert.equal(t.g("rev-parse", "HEAD"), head, "nothing is committed");
    assert.deepEqual(
      t
        .g("status", "--porcelain")
        .split("\n")
        .map((l) => l.trim())
        .sort(),
      ["M pkg/CHANGELOG.md", "M pkg/package.json"],
    );
  });

  it("restores every file when a check fails", async () => {
    t.options.failBuild = true;
    await assert.rejects(t.run("prepare", "patch"), /build failed/);
    assert.equal(version(t.packageJson), "0.3.0");
    assert.equal(t.g("status", "--porcelain"), "");
    assert.equal(t.publishes().length, 0);
  });

  it("refuses an empty Unreleased section before touching anything", async () => {
    fs.writeFileSync(t.changelog, "# Changelog\n\n## Unreleased\n\n## 0.3.0\n\n- x\n");
    t.g("commit", "--quiet", "-am", "Empty unreleased");
    await assert.rejects(t.run("prepare", "patch"), /Unreleased" in the changelog is empty/);
    assert.equal(version(t.packageJson), "0.3.0");
    assert.equal(t.g("status", "--porcelain"), "");
    assert.deepEqual(t.builds, []);
  });

  it("refuses a version that is already on npm or a dirty tree", async () => {
    await assert.rejects(t.run("prepare", "0.3.0"), /already 0\.3\.0/);
    await assert.rejects(t.run("prepare", "0.2.9"), /not newer/);
    fs.writeFileSync(path.join(t.work, "stray.txt"), "x");
    await assert.rejects(t.run("prepare", "patch"), /uncommitted changes/);
  });
});

describe("detect", () => {
  it("releases a push that changes the version to one not on npm", async () => {
    const before = t.g("rev-parse", "HEAD");
    t.bump("0.3.1");
    const read = t.outputs();
    await t.run("detect", "--base", before);
    assert.deepEqual(read(), {
      release: "true",
      version: "0.3.1",
      dist_tag: "latest",
      git_tag: "cli-v0.3.1",
      prerelease: "false",
    });
  });

  it("skips a push that leaves the version alone", async () => {
    const read = t.outputs();
    fs.appendFileSync(t.packageJson, "\n");
    t.g("commit", "--quiet", "-am", "Touch package.json");
    await t.run("detect", "--base", t.g("rev-parse", "HEAD^"));
    assert.equal(read().release, "false");
  });

  it("skips a version that is already on npm, and marks prereleases", async () => {
    const before = t.g("rev-parse", "HEAD");
    t.bump("0.4.0-rc.1");
    const read = t.outputs();
    await t.run("detect", "--base", before);
    assert.equal(read().prerelease, "true");
    assert.equal(read().dist_tag, "next");

    fs.writeFileSync(path.join(t.root, "outputs.txt"), "");
    const state = t.state();
    state.packages[NAME].versions["0.4.0-rc.1"] = "sha512-x";
    fs.writeFileSync(path.join(t.root, "npm.json"), JSON.stringify(state));
    await t.run("detect", "--base", before);
    assert.equal(read().release, "false");
  });

  it("always runs a manual dry run, and publishes manually only from main", async () => {
    const read = t.outputs();
    process.env.GITHUB_REF = "refs/heads/t3/release-cli-0.3.1";
    await t.run("detect", "--manual", "--dry-run");
    assert.equal(read().release, "true");
    await assert.rejects(t.run("detect", "--manual"), /only on main/);
  });
});

describe("pack and publish", () => {
  async function packed() {
    t.bump("0.3.1");
    const dir = path.join(t.root, "release");
    await t.run("pack", "--dir", dir);
    return dir;
  }

  it("packs the checkout's version with a manifest of the tarballs", async () => {
    const dir = await packed();
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8"));
    assert.equal(manifest.version, "0.3.1");
    assert.equal(manifest.commit, t.g("rev-parse", "HEAD"));
    assert.equal(
      manifest.packages[0].integrity,
      integrityOf(path.join(dir, manifest.packages[0].file)),
    );
    await assert.rejects(t.run("pack", "--dir", dir), /is not empty/);
  });

  it("refuses to publish outside GitHub Actions or without OIDC", async () => {
    const dir = await packed();
    await assert.rejects(
      t.run("publish", "--dir", dir),
      /only in the GitHub Actions release workflow/,
    );
    process.env.GITHUB_ACTIONS = "true";
    await assert.rejects(t.run("publish", "--dir", dir), /id-token: write/);
    assert.equal(t.publishes().length, 0);
  });

  it("refuses npm older than 11.5.1", async () => {
    const dir = await packed();
    oidc();
    const state = t.state();
    state.npmVersion = "11.4.2";
    fs.writeFileSync(path.join(t.root, "npm.json"), JSON.stringify(state));
    await assert.rejects(t.run("publish", "--dir", dir), /needs npm 11\.5\.1/);
  });

  it("publishes exactly the packed tarball with provenance and never calls whoami", async () => {
    const dir = await packed();
    oidc();
    const read = t.outputs();
    await t.run("publish", "--dir", dir);
    const [publish] = t.publishes();
    assert.ok(publish.includes("--provenance"), publish.join(" "));
    assert.ok(!publish.includes("--provenance=false"));
    assert.ok(publish.includes("--tag=latest"));
    assert.ok(!publish.includes("--dry-run"));
    assert.ok(!t.state().calls.some((c) => c[0] === "whoami"));
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8"));
    assert.equal(t.state().packages[NAME].versions["0.3.1"], manifest.packages[0].integrity);
    assert.equal(read().git_tag, "cli-v0.3.1");

    // A re-run (after the tag or release step failed) skips what npm already has.
    await t.run("publish", "--dir", dir);
    assert.equal(t.publishes().length, 1);
  });

  it("refuses a tarball changed after packing, or a different checkout", async () => {
    const dir = await packed();
    oidc();
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8"));
    const tarball = path.join(dir, manifest.packages[0].file);
    const original = fs.readFileSync(tarball);
    fs.appendFileSync(tarball, "x");
    await assert.rejects(t.run("publish", "--dir", dir), /doesn't match the integrity/);
    fs.writeFileSync(tarball, original);

    t.g("commit", "--quiet", "--allow-empty", "-m", "Later");
    await assert.rejects(t.run("publish", "--dir", dir), /was built from/);
    assert.equal(t.publishes().length, 0);
  });

  it("stops when npm has the version with other contents", async () => {
    const dir = await packed();
    oidc();
    const state = t.state();
    state.packages[NAME].versions["0.3.1"] = "sha512-other";
    fs.writeFileSync(path.join(t.root, "npm.json"), JSON.stringify(state));
    await assert.rejects(t.run("publish", "--dir", dir), /already on npm with other contents/);
    // A dry run reports it instead.
    await t.run("publish", "--dir", dir, "--dry-run");
    assert.equal(t.publishes().length, 0);
  });

  it("dry-runs the publish", async () => {
    const dir = await packed();
    oidc();
    await t.run("publish", "--dir", dir, "--dry-run");
    const [publish] = t.publishes();
    assert.ok(publish.includes("--dry-run"));
    assert.ok(publish.includes("--provenance"));
    assert.equal(t.state().packages[NAME].versions["0.3.1"], undefined);
  });
});

describe("notes", () => {
  it("prints a version's changelog section", async () => {
    fs.writeFileSync(t.changelog, "## Unreleased\n\n## 0.3.0 - 2026-11-01\n\n- Something.\n");
    const write = mock.method(process.stdout, "write", () => true);
    try {
      await t.run("notes");
      await t.run("notes", "0.3.0");
    } finally {
      write.mock.restore();
    }
    assert.deepEqual(
      write.mock.calls.map((c) => c.arguments[0]),
      ["- Something.\n", "- Something.\n"],
    );
  });
});

describe("--local-publish", () => {
  it("bumps, commits, tags, publishes without provenance and pushes atomically", async () => {
    await t.run("--local-publish", "patch", "--yes");
    assert.equal(version(t.packageJson), "0.3.1");
    assert.equal(t.g("log", "-1", "--format=%s"), `Release ${NAME} v0.3.1`);
    assert.equal(t.g("status", "--porcelain"), "");
    const head = t.g("rev-parse", "HEAD");
    const remote = createShell({ cwd: t.remote, quiet: true });
    assert.equal(remote.capture("git", ["rev-parse", "main"]).stdout, head);
    assert.equal(remote.capture("git", ["rev-parse", "cli-v0.3.1^{commit}"]).stdout, head);
    const [publish] = t.publishes();
    assert.ok(publish.includes("--provenance=false"), publish.join(" "));
    assert.ok(t.state().packages[NAME].versions["0.3.1"]);
    assert.match(fs.readFileSync(t.changelog, "utf8"), /## Unreleased\n\n## 0\.3\.1 - /);
  });

  it("undoes the commit and tag when the publish fails", async () => {
    const head = t.g("rev-parse", "HEAD");
    t.extraEnv.FAKE_NPM_FAIL_PUBLISH = "*";
    await assert.rejects(t.run("--local-publish", "patch", "--yes"), /npm publish exited/);
    assert.equal(t.g("rev-parse", "HEAD"), head);
    assert.equal(t.g("tag", "--list"), "");
    assert.equal(t.g("status", "--porcelain"), "");
    assert.equal(version(t.packageJson), "0.3.0");
    const remote = createShell({ cwd: t.remote, quiet: true });
    assert.equal(remote.capture("git", ["rev-parse", "main"]).stdout, head);
  });

  it("restores the files when a check fails before the commit", async () => {
    t.options.failBuild = true;
    await assert.rejects(t.run("--local-publish", "patch", "--yes"), /build failed/);
    assert.equal(t.g("status", "--porcelain"), "");
    assert.equal(t.g("tag", "--list"), "");
  });

  it("refuses off main, behind origin/main, or without npm login", async () => {
    t.g("commit", "--quiet", "--allow-empty", "-m", "Unpushed");
    await assert.rejects(t.run("--local-publish", "patch", "--yes"), /is not origin\/main/);
    t.g("reset", "--quiet", "--hard", "origin/main");
    const state = t.state();
    state.loggedIn = false;
    fs.writeFileSync(path.join(t.root, "npm.json"), JSON.stringify(state));
    await assert.rejects(t.run("--local-publish", "patch", "--yes"), /not logged in to npm/);
    t.g("switch", "--quiet", "-c", "t3/x");
    await assert.rejects(t.run("--local-publish", "patch", "--yes"), /only on main/);
    assert.equal(t.publishes().length, 0);
  });

  it("releases the version already on main with only a tag when no bump is given", async () => {
    t.bump("0.3.1");
    t.g("push", "--quiet", "origin", "main");
    const head = t.g("rev-parse", "HEAD");
    await t.run("--local-publish", "--yes");
    assert.equal(t.g("rev-parse", "HEAD"), head);
    const remote = createShell({ cwd: t.remote, quiet: true });
    assert.equal(remote.capture("git", ["rev-parse", "cli-v0.3.1^{commit}"]).stdout, head);
  });

  it("aborts without --yes when nobody can confirm, undoing the commit", async () => {
    const head = t.g("rev-parse", "HEAD");
    await assert.rejects(t.run("--local-publish", "patch"), /aborted; nothing was published/);
    assert.equal(t.g("rev-parse", "HEAD"), head);
    assert.equal(t.g("tag", "--list"), "");
  });
});
