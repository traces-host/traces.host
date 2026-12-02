import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildOutput,
  combinedLicense,
  hostTarget,
  MAIN_PACKAGE,
  mainManifest,
  platformManifest,
  platformPackageName,
  reportsVersion,
  TARGETS,
  tarballName,
} from "../scripts/npm-packages.mjs";

const agentDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const launcherPath = path.join(agentDir, "npm/launcher.cjs");
const { candidates, findBinary } = createRequire(import.meta.url)(launcherPath);
const packageNames = new Set(TARGETS.map(platformPackageName));

function tempDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "traces-code-npm-test-")));
}

/** Writes node_modules/<name>/{package.json,bin/<executable>} under root. */
function installFake(root, name, version, executable, contents = "") {
  const dir = path.join(root, "node_modules", name);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version }));
  const file = path.join(dir, "bin", executable);
  fs.writeFileSync(file, contents);
  fs.chmodSync(file, 0o755);
  return { dir, file };
}

describe("targets", () => {
  it("are upstream's 12 build targets with unique package names", () => {
    assert.deepEqual(
      TARGETS.map((t) => t.suffix),
      [
        "linux-arm64",
        "linux-x64",
        "linux-x64-baseline",
        "linux-arm64-musl",
        "linux-x64-musl",
        "linux-x64-baseline-musl",
        "darwin-arm64",
        "darwin-x64",
        "darwin-x64-baseline",
        "windows-arm64",
        "windows-x64",
        "windows-x64-baseline",
      ],
    );
    assert.equal(packageNames.size, 12);
  });

  it("finds each binary where upstream's build script writes it", () => {
    const win = TARGETS.find((t) => t.suffix === "windows-x64");
    const mac = TARGETS.find((t) => t.suffix === "darwin-arm64");
    assert.equal(buildOutput(win), "dist/cli-windows-x64/bin/traces-code.exe");
    assert.equal(buildOutput(mac), "dist/cli-darwin-arm64/bin/traces-code");
  });

  it("picks the plain build for the host", () => {
    assert.equal(hostTarget("darwin", "arm64").suffix, "darwin-arm64");
    assert.equal(hostTarget("linux", "x64").suffix, "linux-x64");
    assert.equal(hostTarget("win32", "x64").suffix, "windows-x64");
    assert.equal(hostTarget("freebsd", "x64"), undefined);
  });
});

describe("manifests", () => {
  it("restricts each platform package to its os and cpu", () => {
    const musl = TARGETS.find((t) => t.suffix === "linux-x64-baseline-musl");
    const manifest = platformManifest(musl, "1.2.3");
    assert.equal(manifest.name, "@traces-host/code-linux-x64-baseline-musl");
    assert.equal(manifest.version, "1.2.3");
    assert.deepEqual(manifest.os, ["linux"]);
    assert.deepEqual(manifest.cpu, ["x64"]);
    assert.match(manifest.description, /without AVX2.*musl/);
    assert.equal(manifest.license, "MIT");
    assert.equal(manifest.publishConfig.access, "public");
    assert.equal(manifest.publishConfig.provenance, true);
    assert.deepEqual(
      platformManifest(
        TARGETS.find((t) => t.os === "win32"),
        "1.2.3",
      ).os,
      ["win32"],
    );
  });

  it("makes every platform package an exact optional dependency of the main package", () => {
    const manifest = mainManifest("1.2.3");
    assert.equal(manifest.name, MAIN_PACKAGE);
    assert.deepEqual(manifest.bin, { "traces-code": "bin/traces-code.cjs" });
    assert.deepEqual(new Set(Object.keys(manifest.optionalDependencies)), packageNames);
    for (const version of Object.values(manifest.optionalDependencies))
      assert.equal(version, "1.2.3");
    assert.equal(manifest.scripts, undefined, "the main package must not need install scripts");
    assert.equal(manifest.dependencies, undefined);
    assert.deepEqual(manifest.publishConfig, { access: "public", provenance: true });
  });

  it("names tarballs the way npm pack does", () => {
    assert.equal(tarballName("@traces-host/code", "0.1.0"), "traces-host-code-0.1.0.tgz");
    assert.equal(
      tarballName("@traces-host/code-darwin-arm64", "0.1.0-beta.1"),
      "traces-host-code-darwin-arm64-0.1.0-beta.1.tgz",
    );
  });

  it("keeps upstream OpenCode's license after ours", () => {
    const text = combinedLicense("MIT ours\n", "MIT License\n\nCopyright (c) 2025 opencode\n");
    assert.ok(text.indexOf("MIT ours") < text.indexOf("Copyright (c) 2025 opencode"));
    assert.match(text, /fork of OpenCode/);
  });
});

describe("launcher candidates", () => {
  const platforms = {
    linux: ["arm64", "x64"],
    darwin: ["arm64", "x64"],
    windows: ["arm64", "x64"],
  };
  for (const [platform, arches] of Object.entries(platforms)) {
    for (const arch of arches) {
      for (const musl of [false, true]) {
        for (const avx2 of [false, true]) {
          it(`${platform}-${arch} musl=${musl} avx2=${avx2} only names published packages`, () => {
            const names = candidates({ platform, arch, musl, avx2 });
            assert.ok(names.length > 0);
            for (const name of names) assert.ok(packageNames.has(name), name);
            assert.equal(new Set(names).size, names.length);
          });
        }
      }
    }
  }

  it("prefers the variant that matches the machine", () => {
    const first = (input) => candidates(input)[0];
    assert.equal(first({ platform: "darwin", arch: "arm64" }), "@traces-host/code-darwin-arm64");
    assert.equal(
      first({ platform: "darwin", arch: "x64", avx2: false }),
      "@traces-host/code-darwin-x64-baseline",
    );
    assert.equal(
      first({ platform: "linux", arch: "x64", avx2: true }),
      "@traces-host/code-linux-x64",
    );
    assert.equal(
      first({ platform: "linux", arch: "x64", musl: true, avx2: false }),
      "@traces-host/code-linux-x64-baseline-musl",
    );
    assert.equal(
      first({ platform: "linux", arch: "arm64", musl: true }),
      "@traces-host/code-linux-arm64-musl",
    );
    assert.deepEqual(candidates({ platform: "windows", arch: "arm64" }), [
      "@traces-host/code-windows-arm64",
      "@traces-host/code-windows-x64",
      "@traces-host/code-windows-x64-baseline",
    ]);
  });
});

describe("launcher binary lookup", () => {
  it("returns the first installed candidate with the launcher's version", () => {
    const root = tempDir();
    try {
      installFake(root, "@traces-host/code-linux-x64", "0.0.9", "traces-code");
      const good = installFake(
        root,
        "@traces-host/code-linux-x64-baseline",
        "0.1.0",
        "traces-code",
      );
      const from = path.join(root, "node_modules", "@traces-host", "code");
      fs.mkdirSync(from, { recursive: true });
      const names = candidates({ platform: "linux", arch: "x64", avx2: true });
      assert.deepEqual(findBinary(names, "linux", "0.1.0", from), { binary: good.file });
      assert.deepEqual(findBinary(names, "linux", "0.2.0", from), {
        mismatched: [
          "@traces-host/code-linux-x64@0.0.9",
          "@traces-host/code-linux-x64-baseline@0.1.0",
        ],
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("looks for traces-code.exe on Windows", () => {
    const root = tempDir();
    try {
      installFake(root, "@traces-host/code-windows-x64", "0.1.0", "traces-code");
      const exe = installFake(
        root,
        "@traces-host/code-windows-x64-baseline",
        "0.1.0",
        "traces-code.exe",
      );
      const names = candidates({ platform: "windows", arch: "x64", avx2: true });
      assert.deepEqual(findBinary(names, "windows", "0.1.0", root), { binary: exe.file });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("launcher process", { skip: process.platform === "win32" }, () => {
  const script = '#!/bin/sh\necho "args:$*"\nexit 3\n';

  it("runs the installed platform binary with the arguments and exit status", () => {
    const host = hostTarget();
    if (!host) return;
    const root = tempDir();
    try {
      const main = path.join(root, "node_modules", MAIN_PACKAGE);
      fs.mkdirSync(path.join(main, "bin"), { recursive: true });
      fs.writeFileSync(
        path.join(main, "package.json"),
        JSON.stringify({ name: MAIN_PACKAGE, version: "0.1.0" }),
      );
      fs.copyFileSync(launcherPath, path.join(main, "bin/traces-code.cjs"));
      installFake(root, platformPackageName(host), "0.1.0", "traces-code", script);
      // An x64 machine without AVX2 would prefer the baseline build; install it too so the test doesn't depend on it.
      const baseline = TARGETS.find(
        (t) => t.os === host.os && t.arch === host.arch && t.baseline && !t.musl,
      );
      if (baseline)
        installFake(root, platformPackageName(baseline), "0.1.0", "traces-code", script);
      const env = { ...process.env };
      delete env.TRACES_CODE_BIN_PATH;
      const result = spawnSync(
        process.execPath,
        [path.join(main, "bin/traces-code.cjs"), "run", "--x"],
        {
          encoding: "utf8",
          env,
        },
      );
      assert.equal(result.stdout.trim(), "args:run --x", result.stderr);
      assert.equal(result.status, 3);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("explains a missing platform package", () => {
    const root = tempDir();
    try {
      const main = path.join(root, "node_modules", MAIN_PACKAGE);
      fs.mkdirSync(path.join(main, "bin"), { recursive: true });
      fs.writeFileSync(
        path.join(main, "package.json"),
        JSON.stringify({ name: MAIN_PACKAGE, version: "0.1.0" }),
      );
      fs.copyFileSync(launcherPath, path.join(main, "bin/traces-code.cjs"));
      const env = { ...process.env };
      delete env.TRACES_CODE_BIN_PATH;
      const result = spawnSync(process.execPath, [path.join(main, "bin/traces-code.cjs")], {
        encoding: "utf8",
        env,
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /no Traces Code 0\.1\.0 binary is installed/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("honors TRACES_CODE_BIN_PATH", () => {
    const root = tempDir();
    try {
      const bin = path.join(root, "custom");
      fs.writeFileSync(bin, script);
      fs.chmodSync(bin, 0o755);
      const result = spawnSync(process.execPath, [launcherPath, "a"], {
        encoding: "utf8",
        env: { ...process.env, TRACES_CODE_BIN_PATH: bin },
      });
      assert.equal(result.stdout.trim(), "args:a");
      assert.equal(result.status, 3);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("release script", () => {
  it("accepts --version output with or without a v prefix", () => {
    assert.ok(reportsVersion("traces-code v0.1.0", "0.1.0"));
    assert.ok(reportsVersion("0.1.0", "0.1.0"));
    assert.ok(reportsVersion("traces-code 0.1.0\n", "0.1.0"));
  });

  it("rejects --version output for any other version", () => {
    assert.ok(!reportsVersion("traces-code v0.1.1", "0.1.0"));
    assert.ok(!reportsVersion("traces-code v0.1.0-beta.1", "0.1.0"));
    assert.ok(!reportsVersion("traces-code v10.1.0", "0.1.0"));
    assert.ok(!reportsVersion("traces-code vv0.1.0", "0.1.0"));
    assert.ok(!reportsVersion("", "0.1.0"));
  });

  it("prints its usage with --help without touching anything", () => {
    const result = spawnSync(
      process.execPath,
      [path.join(agentDir, "scripts/release.mjs"), "--help"],
      {
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /pnpm --filter @traces-host\/agent release/);
  });
});
