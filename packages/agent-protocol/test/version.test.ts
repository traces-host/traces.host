import { describe, expect, it } from "vitest";
import { compareSemver, isSemver, meetsMinimumVersion } from "../src/index.js";

describe("compareSemver", () => {
  it("orders core versions numerically", () => {
    expect(compareSemver("0.2.10", "0.2.9")).toBe(1);
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("0.9.9", "1.0.0")).toBe(-1);
    expect(compareSemver("v1.2.3", "1.2.3")).toBe(0);
    expect(compareSemver("1.2.3+build.5", "1.2.3")).toBe(0);
  });

  it("puts prereleases before their release", () => {
    expect(compareSemver("1.0.0-beta.1", "1.0.0")).toBe(-1);
    expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareSemver("1.0.0-beta.2", "1.0.0-beta.10")).toBe(-1);
    expect(compareSemver("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(compareSemver("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    expect(compareSemver("1.0.1-beta", "1.0.0")).toBe(1);
  });

  it("rejects malformed versions", () => {
    expect(isSemver("1.2")).toBe(false);
    expect(isSemver("1.2.3-")).toBe(false);
    expect(isSemver("0.0.0")).toBe(true);
    expect(() => compareSemver("1.2", "1.2.3")).toThrow(/semver/);
  });
});

describe("meetsMinimumVersion", () => {
  it("compares MAJOR.MINOR.PATCH numerically", () => {
    expect(meetsMinimumVersion("1.2.3", "1.2.3")).toBe(true);
    expect(meetsMinimumVersion("1.2.10", "1.2.9")).toBe(true);
    expect(meetsMinimumVersion("2.0.0", "1.9.9")).toBe(true);
    expect(meetsMinimumVersion("1.2.2", "1.2.3")).toBe(false);
    expect(meetsMinimumVersion("0.9.9", "1.0.0")).toBe(false);
    expect(meetsMinimumVersion("v1.0.0", "1.0.0")).toBe(true);
  });

  it("treats prerelease and development builds as their release", () => {
    expect(meetsMinimumVersion("0.0.0-local", "0.0.0")).toBe(true);
    expect(meetsMinimumVersion("1.0.0-beta.1", "1.0.0")).toBe(true);
    expect(meetsMinimumVersion("1.0.0+abc123", "1.0.0")).toBe(true);
    expect(meetsMinimumVersion("1.0.0", "1.0.0-rc.1")).toBe(true);
    expect(meetsMinimumVersion("0.9.9-local", "1.0.0")).toBe(false);
  });

  it("never lets a malformed version through and rejects a malformed minimum", () => {
    expect(meetsMinimumVersion("local", "0.0.0")).toBe(false);
    expect(meetsMinimumVersion("1.2", "0.0.0")).toBe(false);
    expect(meetsMinimumVersion("", "0.0.0")).toBe(false);
    expect(() => meetsMinimumVersion("1.0.0", "1.0")).toThrow(/semver/);
  });
});
