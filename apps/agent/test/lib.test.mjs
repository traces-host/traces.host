import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { shadowWorkspaceTypes } from "../scripts/lib.mjs";

/** A workspace whose root has @types, with an upstream tree nested inside it the way .upstream is. */
function workspace() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "traces-code-lib-test-")));
  const upstream = path.join(root, "apps/agent/.upstream");
  const typesPackage = (dir, name, version) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, "package.json"), JSON.stringify({ version }));
  };
  for (const name of ["node", "react", "only-ours"])
    typesPackage(path.join(root, "node_modules/@types"), name, "workspace");
  // Bun's hoisted store, with the types upstream installed.
  for (const name of ["node", "react", "bun"])
    typesPackage(path.join(upstream, "node_modules/.bun/node_modules/@types"), name, "upstream");
  return { root, upstream, types: path.join(upstream, "node_modules/@types") };
}

const version = (dir) =>
  JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version;

describe("shadowWorkspaceTypes", () => {
  it("links upstream's copy of each @types package an ancestor workspace also has", () => {
    const { root, upstream, types } = workspace();
    try {
      assert.deepEqual(shadowWorkspaceTypes(upstream), ["node", "react"]);
      assert.equal(version(path.join(types, "node")), "upstream");
      assert.equal(version(path.join(types, "react")), "upstream");
      // Relative, so it keeps working if the tree moves.
      assert.equal(fs.readlinkSync(path.join(types, "node")), "../.bun/node_modules/@types/node");
      // Upstream doesn't have it, so there is nothing to link.
      assert.equal(fs.existsSync(path.join(types, "only-ours")), false);
      // Not in an ancestor, so the lookup can't leak.
      assert.equal(fs.existsSync(path.join(types, "bun")), false);
      assert.deepEqual(shadowWorkspaceTypes(upstream), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps packages upstream installed directly and replaces dangling links", () => {
    const { root, upstream, types } = workspace();
    try {
      fs.mkdirSync(types, { recursive: true });
      fs.symlinkSync("../somewhere-gone", path.join(types, "node"));
      fs.mkdirSync(path.join(types, "react"));
      fs.writeFileSync(
        path.join(types, "react/package.json"),
        JSON.stringify({ version: "direct" }),
      );
      assert.deepEqual(shadowWorkspaceTypes(upstream), ["node"]);
      assert.equal(version(path.join(types, "node")), "upstream");
      assert.equal(version(path.join(types, "react")), "direct");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does nothing without an installed tree", () => {
    const { root, upstream, types } = workspace();
    try {
      fs.rmSync(path.join(upstream, "node_modules"), { recursive: true });
      assert.deepEqual(shadowWorkspaceTypes(upstream), []);
      assert.equal(fs.existsSync(types), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
