// The two real adapters: their version edits apply to copies of the real files, and they name the right packages.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { adapter as agent, satisfiesCaret } from "../../../apps/agent/scripts/release.mjs";
import { adapter as cli } from "../../cli/scripts/release.mjs";
import { applyRelease } from "../src/lib.mjs";

/** Applies an adapter's release edits to temp copies of its real files and returns the new texts. */
function releaseCopies(adapter, version) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "release-adapter-test-")));
  try {
    const copy = (file) => {
      const target = path.join(dir, `${fs.readdirSync(dir).length}-${path.basename(file)}`);
      fs.copyFileSync(file, target);
      return target;
    };
    const versionFiles = adapter.versionFiles.map((v) => ({ ...v, file: copy(v.file) }));
    const changelog = copy(adapter.changelog);
    fs.writeFileSync(
      changelog,
      fs
        .readFileSync(changelog, "utf8")
        .replace("## Unreleased\n", "## Unreleased\n\n- A change.\n"),
    );
    applyRelease({ versionFiles, changelog, version, date: "2026-12-02" });
    return {
      files: versionFiles.map((v) => fs.readFileSync(v.file, "utf8")),
      changelog: fs.readFileSync(changelog, "utf8"),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("the CLI adapter", () => {
  it("bumps package.json and src/version.ts together", () => {
    const { files, changelog } = releaseCopies(cli, "9.9.9");
    assert.equal(JSON.parse(files[0]).version, "9.9.9");
    assert.match(files[1], /export const CLI_VERSION = "9\.9\.9";/);
    assert.match(changelog, /## Unreleased\n\n## 9\.9\.9 - 2026-12-02\n\n- A change\./);
  });

  it("releases @traces-host/cli as cli-v<version>", () => {
    assert.equal(cli.name, "@traces-host/cli");
    assert.equal(cli.tagPrefix, "cli-v");
    assert.deepEqual(cli.packageNames("1.0.0"), ["@traces-host/cli"]);
    const pkg = JSON.parse(fs.readFileSync(cli.packageJson, "utf8"));
    assert.equal(pkg.name, cli.name);
    assert.equal(pkg.publishConfig.provenance, true);
  });
});

describe("the Traces Code adapter", () => {
  it("bumps apps/agent/package.json", () => {
    const { files, changelog } = releaseCopies(agent, "9.9.9");
    const before = fs.readFileSync(agent.packageJson, "utf8");
    assert.equal(JSON.parse(files[0]).version, "9.9.9");
    assert.equal(files[0], before.replace(/"version": "[^"]*"/, '"version": "9.9.9"'));
    assert.match(changelog, /## 9\.9\.9 - 2026-12-02\n\n- A change\./);
  });

  it("publishes the 12 platform packages before @traces-host/code, as code-v<version>", () => {
    const names = agent.packageNames("1.0.0");
    assert.equal(names.length, 13);
    assert.equal(names.at(-1), "@traces-host/code");
    assert.ok(names.slice(0, -1).every((n) => n.startsWith("@traces-host/code-")));
    assert.equal(agent.tagPrefix, "code-v");
    assert.equal(agent.workspace, "@traces-host/agent");
  });

  it("matches upstream's bun with a caret range", () => {
    assert.ok(satisfiesCaret("1.3.5", "1.3.2"));
    assert.ok(!satisfiesCaret("1.2.9", "1.3.2"));
    assert.ok(!satisfiesCaret("2.0.0", "1.3.2"));
    assert.ok(satisfiesCaret("0.4.3", "0.4.1"));
    assert.ok(!satisfiesCaret("0.5.0", "0.4.1"));
  });
});
