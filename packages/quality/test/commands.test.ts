import { describe, expect, it } from "vitest";
import { stripPrefixes, tokenize } from "../src/commands.js";
import { classifyCheck, extractCommand, parseCommand } from "../src/index.js";

const cat = (cmd: string) => parseCommand(cmd).check?.category ?? null;

describe("extractCommand", () => {
  it("reads the command across agent argument shapes", () => {
    expect(extractCommand({ command: "npm test" })).toBe("npm test");
    expect(extractCommand({ cmd: "pnpm test", workdir: "/w" })).toBe("pnpm test");
    expect(extractCommand({ input: "pnpm test --run" })).toBe("pnpm test --run");
    expect(extractCommand({ command: ["bash", "-lc", "cd app && pnpm test"] })).toBe(
      "cd app && pnpm test",
    );
    expect(extractCommand({ command: ["/bin/zsh", "-c", "make check"] })).toBe("make check");
    expect(extractCommand({ command: ["git", "status"] })).toBe("git status");
    expect(extractCommand({ session_id: 3, chars: "" })).toBeNull();
  });
});

describe("check classification", () => {
  it.each([
    ["pnpm test", "test"],
    ["npm t", "test"],
    ["npm run test:unit", "test"],
    ["pnpm --filter web test", "test"],
    ["pnpm -r run typecheck", "typecheck"],
    ["yarn workspace api test", "test"],
    ["bun test", "test"],
    ["cd app && CI=1 npx vitest run src/retry.test.ts", "test"],
    ["uv run pytest -q tests/test_http.py", "test"],
    ["python3 -m pytest -x", "test"],
    ["poetry run python -m unittest discover", "test"],
    ["go test ./...", "test"],
    ["go vet ./...", "lint"],
    ["cargo clippy --all-targets", "lint"],
    ["cargo check", "typecheck"],
    ["cargo build --release", "build"],
    ["./gradlew test", "test"],
    ["./mvnw -q verify", "test"],
    ["make check", "test"],
    ["make", "build"],
    ["just lint", "lint"],
    ["npx tsc --noEmit", "typecheck"],
    ["pnpm exec biome check .", "lint"],
    ["turbo run build", "build"],
    ["nx run-many -t test", "test"],
    ["dotnet test", "test"],
    ["xcodebuild -scheme App test", "test"],
    ["timeout 120 pytest", "test"],
    ["node --test", "test"],
    ["ruff check src", "lint"],
    ["prettier --check .", "lint"],
  ])("%s → %s", (cmd, expected) => {
    expect(cat(cmd)).toBe(expected);
  });

  it.each([
    "pnpm install",
    "pnpm add -D vitest",
    "make clean",
    "pytest --collect-only",
    "vitest --version",
    "ruff format src",
    "prettier --write .",
    "git commit -m test",
    "echo pnpm test",
  ])("%s is not a check", (cmd) => {
    expect(cat(cmd)).toBeNull();
  });

  it("strips wrappers and env assignments", () => {
    expect(stripPrefixes(tokenize("FOO=1 BAR='x y' timeout 60 npx vitest"))).toEqual(["vitest"]);
    expect(stripPrefixes(tokenize("(cd app"))).toEqual(["cd", "app"]);
    expect(classifyCheck(["python3.12", "-m", "pytest"])).toBeNull(); // not normalized here
    expect(classifyCheck(stripPrefixes(["python3.12", "-m", "pytest"]))?.category).toBe("test");
  });
});

describe("masking, background and watch", () => {
  it("detects commands whose exit status hides the check result", () => {
    expect(parseCommand("pnpm test || true").masked).toBe(true);
    expect(parseCommand("pnpm test | tail -20").masked).toBe(true);
    expect(parseCommand("pnpm test; echo done").masked).toBe(true);
    expect(parseCommand("pnpm test\necho done").masked).toBe(true);
    expect(parseCommand("pnpm test && echo ok").masked).toBe(false);
    expect(parseCommand("set -o pipefail; pnpm test | tail").masked).toBe(false);
    expect(parseCommand("pnpm test 2>&1").masked).toBe(false);
  });

  it("flags background and watch runs", () => {
    expect(parseCommand("pnpm test &").background).toBe(true);
    expect(parseCommand("npm run dev &").background).toBe(true);
    expect(parseCommand("vitest --watch").watch).toBe(true);
    expect(parseCommand("tsc -w").watch).toBe(true);
    expect(parseCommand("ls 2>&1").background).toBe(false);
  });
});

describe("probes, polling and shell edits", () => {
  it("recognizes read-only exploration", () => {
    expect(parseCommand("ls -la && cat package.json").probe).toBe(true);
    expect(parseCommand("git status").probe).toBe(true);
    expect(parseCommand("grep -rn retry src | head -5").probe).toBe(true);
    expect(parseCommand("rg foo").probe).toBe(true);
    expect(parseCommand("git commit -am x").probe).toBe(false);
    expect(parseCommand("pnpm test").probe).toBe(false);
  });

  it("treats redirects into files and in-place edits as edits", () => {
    const e1 = parseCommand("echo 'export {}' > src/index.ts");
    expect(e1.probe).toBe(false);
    expect(e1.edit?.paths).toEqual(["src/index.ts"]);
    expect(parseCommand("sed -i 's/a/b/' src/x.ts").edit?.paths).toEqual(["src/x.ts"]);
    expect(parseCommand("rm -f src/old.test.ts").edit?.deletes).toEqual(["src/old.test.ts"]);
    expect(parseCommand("echo hi > /dev/null").edit).toBeNull();
    expect(parseCommand("echo hi > /tmp/scratch.txt").edit).toBeNull();
    // stderr redirects (2>) are logs, not edits.
    expect(parseCommand("pnpm test 2> err.log").edit).toBeNull();
  });

  it("does not read heredoc bodies as commands", () => {
    const p = parseCommand("cat > src/a.ts <<'EOF'\npytest\nmake test\nEOF");
    expect(p.check).toBeNull();
    expect(p.edit?.paths).toEqual(["src/a.ts"]);
  });

  it("keeps quoted operators inside one command", () => {
    const p = parseCommand(`echo "a && b; c | d"`);
    expect(p.parts).toHaveLength(1);
    expect(p.probe).toBe(true);
  });

  it("marks polling", () => {
    expect(parseCommand("sleep 5 && curl -s localhost:3000/health").polling).toBe(true);
    expect(parseCommand("gh run watch 123").polling).toBe(true);
    expect(parseCommand("pnpm test").polling).toBe(false);
  });
});
