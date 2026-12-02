import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyRelease,
  bumpVersion,
  changelogSection,
  commitAndTag,
  compareSemver,
  createShell,
  distTagFor,
  fileAtRevision,
  integrityOf,
  localPublishProblems,
  manifestProblems,
  npmVersionProblems,
  oidcProblems,
  packageJsonVersion,
  pushRelease,
  ReleaseError,
  releaseChangelog,
  releaseManifest,
  resolveBase,
  today,
  undoRelease,
  versionChange,
  versionProblems,
} from "../src/lib.mjs";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name) => fs.readFileSync(path.join(fixtures, name), "utf8");

function tempDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "release-tools-test-")));
}

describe("versions", () => {
  it("bumps patch, minor, major and explicit versions", () => {
    assert.equal(bumpVersion("0.3.0", "patch"), "0.3.1");
    assert.equal(bumpVersion("0.3.0", "minor"), "0.4.0");
    assert.equal(bumpVersion("0.3.0", "major"), "1.0.0");
    assert.equal(bumpVersion("0.3.1-beta.2", "patch"), "0.3.1");
    assert.equal(bumpVersion("0.3.0", "v0.5.0-beta.1"), "0.5.0-beta.1");
    assert.throws(() => bumpVersion("0.3.0", "huge"), ReleaseError);
  });

  it("orders versions by semver precedence", () => {
    assert.ok(compareSemver("0.10.0", "0.9.9") > 0);
    assert.ok(compareSemver("1.0.0-beta.2", "1.0.0-beta.10") < 0);
    assert.ok(compareSemver("1.0.0-beta.1", "1.0.0") < 0);
    assert.equal(compareSemver("1.2.3", "1.2.3"), 0);
  });

  it("publishes prereleases under next and releases under latest", () => {
    assert.equal(distTagFor("0.4.0"), "latest");
    assert.equal(distTagFor("0.4.0-rc.1"), "next");
  });

  it("detects a version change between two package.json revisions", () => {
    const pkg = (version) => JSON.stringify({ name: "x", version }, null, 2);
    assert.deepEqual(versionChange(pkg("0.3.0"), pkg("0.3.1")), {
      changed: true,
      before: "0.3.0",
      after: "0.3.1",
    });
    assert.deepEqual(versionChange(pkg("0.3.0"), pkg("0.3.0")), {
      changed: false,
      before: "0.3.0",
      after: "0.3.0",
    });
    // A dependency edit leaves the version alone.
    const deps = JSON.stringify({ name: "x", version: "0.3.0", dependencies: { a: "1" } });
    assert.equal(versionChange(pkg("0.3.0"), deps).changed, false);
    assert.deepEqual(versionChange(null, pkg("0.1.0")), {
      changed: true,
      before: null,
      after: "0.1.0",
    });
    assert.throws(() => versionChange(pkg("0.1.0"), "{}"), /no version/);
  });

  it("refuses versions that are published, not newer than latest, or prereleases on latest", () => {
    const registry = { versions: ["0.2.0", "0.3.0"], latest: "0.3.0" };
    const check = (version, distTag) => versionProblems({ name: "x", version, distTag, registry });
    assert.deepEqual(check("0.3.1", "latest"), []);
    assert.match(check("0.3.0", "latest").join(), /already published/);
    assert.match(check("0.2.5", "latest").join(), /not newer/);
    assert.match(check("0.4.0-rc.1", "latest").join(), /prerelease/);
    assert.deepEqual(check("0.4.0-rc.1", "next"), []);
    assert.deepEqual(
      versionProblems({
        name: "x",
        version: "0.1.0",
        distTag: "latest",
        registry: { versions: [], latest: null },
      }),
      [],
    );
  });
});

describe("changelog", () => {
  it("moves Unreleased into a dated version section (fixture)", () => {
    const after = releaseChangelog(fixture("CHANGELOG.before.md"), "0.4.0", "2026-12-02");
    assert.equal(after, fixture("CHANGELOG.after.md"));
    // The release notes are exactly the moved entries.
    assert.equal(
      changelogSection(after, "0.4.0"),
      [
        "- `traces upload --publish --yes` needs the name-detection model or `--no-ner`.",
        "- Fix a crash when a session file is empty.",
        "",
        "### Redaction",
        "",
        "- Object keys are redacted too (redact@0.3.0).",
        "",
      ].join("\n"),
    );
  });

  it("works on the repo's changelogs", () => {
    const root = path.resolve(fixtures, "../../../..");
    for (const file of ["packages/cli/CHANGELOG.md", "apps/agent/CHANGELOG.md"]) {
      const text = fs.readFileSync(path.join(root, file), "utf8");
      const withEntry = text.replace("## Unreleased\n", "## Unreleased\n\n- A change.\n");
      const after = releaseChangelog(withEntry, "9.9.9", "2026-12-02");
      // Other PRs may already have entries under Unreleased; they move along with this one.
      assert.ok(changelogSection(after, "9.9.9").startsWith("- A change.\n"), file);
      assert.match(after, /## Unreleased\n\n## 9\.9\.9 - 2026-12-02\n\n- A change\.\n/);
      assert.equal(after.match(/^## Unreleased$/gm).length, 1);
    }
  });

  it("handles Unreleased as the last section and CRLF line endings", () => {
    assert.equal(
      releaseChangelog("# C\r\n\r\n## Unreleased\r\n\r\n- One.\r\n\r\n\r\n", "1.0.0", "2026-01-31"),
      "# C\n\n## Unreleased\n\n## 1.0.0 - 2026-01-31\n\n- One.\n",
    );
  });

  it("refuses an empty Unreleased section", () => {
    assert.throws(
      () => releaseChangelog("## Unreleased\n\n\n## 0.3.0\n\n- x\n", "0.3.1", "2026-12-02"),
      /is empty/,
    );
  });

  it("refuses a missing or duplicated Unreleased heading", () => {
    assert.throws(() => releaseChangelog("## 0.3.0\n- x\n", "0.3.1", "2026-12-02"), /found 0/);
    assert.throws(
      () => releaseChangelog("## Unreleased\n- a\n## Unreleased\n- b\n", "0.3.1", "2026-12-02"),
      /found 2/,
    );
  });

  it("refuses a version that already has a section", () => {
    assert.throws(
      () => releaseChangelog("## Unreleased\n\n- a\n\n## 0.3.0\n\n- b\n", "0.3.0", "2026-12-02"),
      /already has a section for 0.3.0/,
    );
    assert.throws(
      () =>
        releaseChangelog(
          "## Unreleased\n\n- a\n\n## 0.3.1 - 2026-11-01\n\n- b\n",
          "0.3.1",
          "2026-12-02",
        ),
      /already has a section/,
    );
  });

  it("refuses bad versions and dates", () => {
    assert.throws(() => releaseChangelog("## Unreleased\n- a\n", "next", "2026-12-02"), /semver/);
    assert.throws(() => releaseChangelog("## Unreleased\n- a\n", "1.0.0", "2 Dec"), /YYYY-MM-DD/);
  });

  it("finds a version's section with or without a date, and not a prerelease of it", () => {
    const text =
      "## 0.3.0-beta.1\n\n- beta\n\n## 0.3.0\n\n- plain\n\n## 0.2.0 - 2026-01-01\n\n- dated\n";
    assert.equal(changelogSection(text, "0.3.0"), "- plain\n");
    assert.equal(changelogSection(text, "0.3.0-beta.1"), "- beta\n");
    assert.equal(changelogSection(text, "0.2.0"), "- dated\n");
    assert.throws(() => changelogSection(text, "0.1.0"), /no section/);
    assert.throws(() => changelogSection("## 0.1.0\n\n## 0.0.1\n", "0.1.0"), /empty/);
  });

  it("dates sections in UTC", () => {
    assert.equal(today(new Date("2026-12-02T23:59:59-05:00")), "2026-12-03");
  });
});

describe("applyRelease", () => {
  function fixturePackage() {
    const dir = tempDir();
    const files = {
      pkg: path.join(dir, "package.json"),
      ts: path.join(dir, "version.ts"),
      changelog: path.join(dir, "CHANGELOG.md"),
    };
    fs.writeFileSync(
      files.pkg,
      '{\n  "name": "@traces-host/example",\n  "version": "0.3.0",\n  "dependencies": { "x": "1.0.0" }\n}\n',
    );
    fs.writeFileSync(files.ts, 'export const CLI_VERSION = "0.3.0";\n');
    fs.copyFileSync(path.join(fixtures, "CHANGELOG.before.md"), files.changelog);
    const versionFiles = [
      packageJsonVersion(files.pkg),
      {
        file: files.ts,
        pattern: /(export const CLI_VERSION = )"[^"]*"/,
        replacement: (v) => `$1"${v}"`,
      },
    ];
    return { dir, files, versionFiles };
  }

  it("bumps every version file and moves the changelog, and restores them", () => {
    const { dir, files, versionFiles } = fixturePackage();
    try {
      const before = Object.fromEntries(
        Object.entries(files).map(([k, f]) => [k, fs.readFileSync(f, "utf8")]),
      );
      const release = applyRelease({
        versionFiles,
        changelog: files.changelog,
        version: "0.4.0",
        date: "2026-12-02",
      });
      assert.deepEqual(release.files, [files.pkg, files.ts, files.changelog]);
      const pkg = fs.readFileSync(files.pkg, "utf8");
      assert.equal(JSON.parse(pkg).version, "0.4.0");
      assert.equal(pkg, before.pkg.replace('"version": "0.3.0"', '"version": "0.4.0"'));
      assert.equal(fs.readFileSync(files.ts, "utf8"), 'export const CLI_VERSION = "0.4.0";\n');
      assert.equal(fs.readFileSync(files.changelog, "utf8"), fixture("CHANGELOG.after.md"));
      release.restore();
      for (const [k, f] of Object.entries(files)) {
        assert.equal(fs.readFileSync(f, "utf8"), before[k], k);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes nothing when any edit fails", () => {
    const { dir, files, versionFiles } = fixturePackage();
    try {
      fs.writeFileSync(files.changelog, "# No unreleased section\n");
      const pkg = fs.readFileSync(files.pkg, "utf8");
      assert.throws(
        () =>
          applyRelease({
            versionFiles,
            changelog: files.changelog,
            version: "0.4.0",
            date: "2026-12-02",
          }),
        /Unreleased/,
      );
      assert.equal(fs.readFileSync(files.pkg, "utf8"), pkg);
      assert.equal(fs.readFileSync(files.ts, "utf8"), 'export const CLI_VERSION = "0.3.0";\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("publishing checks", () => {
  it("requires GitHub Actions with an OIDC token", () => {
    assert.match(oidcProblems({}).join(), /only in the GitHub Actions release workflow/);
    assert.match(oidcProblems({ GITHUB_ACTIONS: "true" }).join(), /id-token: write/);
    assert.deepEqual(
      oidcProblems({
        GITHUB_ACTIONS: "true",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t",
      }),
      [],
    );
  });

  it("requires npm 11.5.1 or later", () => {
    assert.deepEqual(npmVersionProblems("11.5.1"), []);
    assert.deepEqual(npmVersionProblems("12.0.0"), []);
    assert.match(npmVersionProblems("11.5.0").join(), /needs npm 11\.5\.1/);
    assert.match(npmVersionProblems("10.9.2").join(), /needs npm/);
    assert.match(npmVersionProblems("").join(), /cannot tell/);
  });

  it("computes npm's integrity of a tarball", () => {
    const dir = tempDir();
    try {
      const file = path.join(dir, "x.tgz");
      fs.writeFileSync(file, "tarball bytes");
      const expected = createHash("sha512").update("tarball bytes").digest("base64");
      assert.equal(integrityOf(file), `sha512-${expected}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks the pack manifest against the checkout", () => {
    const manifest = releaseManifest({
      name: "@traces-host/code",
      version: "0.2.0",
      commit: "abc",
      packages: [
        { name: "@traces-host/code-linux-x64", file: "a.tgz", integrity: "sha512-a", extra: 1 },
        { name: "@traces-host/code", file: "b.tgz", integrity: "sha512-b" },
      ],
    });
    assert.equal(manifest.distTag, "latest");
    assert.deepEqual(manifest.packages[0], {
      name: "@traces-host/code-linux-x64",
      file: "a.tgz",
      integrity: "sha512-a",
    });
    const expected = {
      name: "@traces-host/code",
      version: "0.2.0",
      commit: "abc",
      packageNames: ["@traces-host/code-linux-x64", "@traces-host/code"],
    };
    assert.deepEqual(manifestProblems(manifest, expected), []);
    assert.match(manifestProblems(manifest, { ...expected, version: "0.2.1" }).join(), /version/);
    assert.match(
      manifestProblems(manifest, { ...expected, commit: "def" }).join(),
      /built from abc/,
    );
    assert.match(
      manifestProblems(manifest, {
        ...expected,
        packageNames: [...expected.packageNames].reverse(),
      }).join(),
      /in that order/,
    );
    assert.match(
      manifestProblems(
        {
          ...manifest,
          packages: [{ ...manifest.packages[0], file: "../x.tgz" }, manifest.packages[1]],
        },
        expected,
      ).join(),
      /bad file name/,
    );
    assert.match(manifestProblems({ schema: 2 }, expected).join(), /schema/);
  });
});

describe("git", () => {
  function repo() {
    const root = tempDir();
    const remote = path.join(root, "remote.git");
    const work = path.join(root, "work");
    const sh = createShell({ cwd: work, quiet: true });
    const g = (...args) => {
      const res = sh.capture("git", args);
      assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
      return res.stdout;
    };
    fs.mkdirSync(work);
    createShell({ cwd: root, quiet: true }).run("git", [
      "init",
      "--quiet",
      "--bare",
      "-b",
      "main",
      remote,
    ]);
    g("init", "--quiet", "-b", "main");
    g("config", "user.email", "test@example.invalid");
    g("config", "user.name", "Test");
    g("config", "commit.gpgsign", "false");
    g("config", "tag.gpgsign", "false");
    g("remote", "add", "origin", remote);
    fs.writeFileSync(path.join(work, "package.json"), '{ "version": "0.1.0" }\n');
    g("add", ".");
    g("commit", "--quiet", "-m", "Initial");
    g("push", "--quiet", "origin", "main");
    return {
      root,
      remote,
      work,
      sh,
      g,
      cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    };
  }

  it("reads a file at the commit before a push, falling back to HEAD^ for a zero or unknown before", () => {
    const r = repo();
    try {
      const first = r.g("rev-parse", "HEAD");
      fs.writeFileSync(path.join(r.work, "package.json"), '{ "version": "0.2.0" }\n');
      r.g("commit", "--quiet", "-am", "Bump");
      assert.equal(resolveBase(r.sh, first), first);
      assert.equal(resolveBase(r.sh, "0".repeat(40)), first);
      assert.equal(resolveBase(r.sh, "f".repeat(40)), first);
      assert.equal(resolveBase(r.sh, ""), first);
      assert.equal(JSON.parse(fileAtRevision(r.sh, first, "package.json")).version, "0.1.0");
      assert.equal(fileAtRevision(r.sh, first, "missing.json"), null);
      assert.throws(() => fileAtRevision(r.sh, "f".repeat(40), "package.json"), /unknown revision/);
    } finally {
      r.cleanup();
    }
  });

  it("allows a laptop release only on a clean main equal to origin/main", () => {
    const r = repo();
    try {
      assert.deepEqual(localPublishProblems(r.sh, { tag: "cli-v0.2.0" }), []);

      fs.writeFileSync(path.join(r.work, "dirty.txt"), "x");
      assert.match(localPublishProblems(r.sh, { tag: "cli-v0.2.0" }).join(), /uncommitted/);
      fs.rmSync(path.join(r.work, "dirty.txt"));

      r.g("commit", "--quiet", "--allow-empty", "-m", "Local only");
      assert.match(localPublishProblems(r.sh, { tag: "cli-v0.2.0" }).join(), /is not origin\/main/);
      r.g("reset", "--quiet", "--hard", "origin/main");

      r.g("tag", "cli-v0.2.0");
      assert.match(localPublishProblems(r.sh, { tag: "cli-v0.2.0" }).join(), /already exists/);
      r.g("tag", "-d", "cli-v0.2.0");

      r.g("switch", "--quiet", "-c", "t3/other");
      assert.match(localPublishProblems(r.sh, { tag: "cli-v0.2.0" }).join(), /only on main/);
    } finally {
      r.cleanup();
    }
  });

  it("commits and tags a release, and undoes both", () => {
    const r = repo();
    try {
      const start = r.g("rev-parse", "HEAD");
      fs.writeFileSync(path.join(r.work, "package.json"), '{ "version": "0.2.0" }\n');
      const before = commitAndTag(r.sh, {
        files: ["package.json"],
        message: "Release x v0.2.0",
        tag: "cli-v0.2.0",
      });
      assert.equal(before, start);
      assert.equal(r.g("log", "-1", "--format=%s"), "Release x v0.2.0");
      assert.equal(r.g("rev-parse", "cli-v0.2.0^{commit}"), r.g("rev-parse", "HEAD"));
      assert.equal(r.g("cat-file", "-t", "cli-v0.2.0"), "tag"); // annotated
      // --resume expects exactly this state.
      assert.deepEqual(localPublishProblems(r.sh, { tag: "cli-v0.2.0", resume: true }), []);

      undoRelease(r.sh, { before, tag: "cli-v0.2.0" });
      assert.equal(r.g("rev-parse", "HEAD"), start);
      assert.equal(r.g("tag", "--list"), "");
      assert.equal(r.g("status", "--porcelain"), "");
      assert.equal(
        fs.readFileSync(path.join(r.work, "package.json"), "utf8"),
        '{ "version": "0.1.0" }\n',
      );
      assert.match(
        localPublishProblems(r.sh, { tag: "cli-v0.2.0", resume: true }).join(),
        /right on top of origin\/main.*tag cli-v0\.2\.0 on HEAD/s,
      );
    } finally {
      r.cleanup();
    }
  });

  it("pushes main and the tag atomically", () => {
    const r = repo();
    try {
      fs.writeFileSync(path.join(r.work, "package.json"), '{ "version": "0.2.0" }\n');
      commitAndTag(r.sh, { files: ["package.json"], message: "Release", tag: "cli-v0.2.0" });
      pushRelease(r.sh, { tag: "cli-v0.2.0" });
      const remote = createShell({ cwd: r.remote, quiet: true });
      assert.equal(remote.capture("git", ["rev-parse", "main"]).stdout, r.g("rev-parse", "HEAD"));
      assert.equal(
        remote.capture("git", ["rev-parse", "cli-v0.2.0^{commit}"]).stdout,
        r.g("rev-parse", "HEAD"),
      );

      // If main moved on the remote, neither main nor the tag lands.
      const other = path.join(r.root, "other");
      createShell({ cwd: r.root, quiet: true }).run("git", ["clone", "--quiet", r.remote, other]);
      const o = createShell({ cwd: other, quiet: true });
      o.run("git", [
        "-c",
        "user.email=o@example.invalid",
        "-c",
        "user.name=O",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Elsewhere",
      ]);
      o.run("git", ["push", "--quiet", "origin", "main"]);
      fs.writeFileSync(path.join(r.work, "package.json"), '{ "version": "0.3.0" }\n');
      commitAndTag(r.sh, { files: ["package.json"], message: "Release 3", tag: "cli-v0.3.0" });
      assert.throws(() => pushRelease(r.sh, { tag: "cli-v0.3.0" }), ReleaseError);
      assert.notEqual(
        remote.capture("git", ["rev-parse", "--verify", "--quiet", "refs/tags/cli-v0.3.0"]).status,
        0,
      );
    } finally {
      r.cleanup();
    }
  });
});
