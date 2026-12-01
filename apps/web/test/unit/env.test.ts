import { describe, expect, it } from "vitest";
import { webEnv } from "../../src/server/env";

describe("webEnv MIN_AGENT_VERSION", () => {
  it("defaults to 0.0.0 and trims the value", () => {
    expect(webEnv({}).MIN_AGENT_VERSION).toBe("0.0.0");
    expect(webEnv({ MIN_AGENT_VERSION: " 0.3.1 " }).MIN_AGENT_VERSION).toBe("0.3.1");
  });

  it("rejects a value the gateway would refuse to start with", () => {
    expect(() => webEnv({ MIN_AGENT_VERSION: "1.0" })).toThrow(
      /MIN_AGENT_VERSION: must be a semver/,
    );
  });
});
