import { describe, expect, it } from "vitest";
import { compileHints } from "../src/detect/hints.js";
import { scanText } from "../src/index.js";
import { applyDetections, PlaceholderAllocator } from "../src/placeholders.js";
import { Scanner } from "../src/scan.js";
import { hints } from "./helpers.js";

const H = hints({
  usernames: ["jmarlow"],
  homeDirs: ["/Users/jmarlow"],
  fullNames: ["Jmarlow Brightwater"],
  hostnames: ["Jmarlows-MacBook-Pro.local", "Jmarlow’s MacBook Pro"],
  emails: ["jmarlow@acme-labs.dev"],
  gitOwners: ["acme-labs"],
  projectRoot: "/Users/jmarlow/code/rocket",
  deny: ["Project Falcon"],
});

function redact(text: string, h = H, keep = false): string {
  const scanner = new Scanner(compileHints(h, keep));
  const { accepted } = scanner.scan(text, { gitContext: false });
  return applyDetections(text, accepted, new PlaceholderAllocator()).text;
}

describe("identity hints", () => {
  it.each([
    ["/Users/jmarlow/code/rocket/src/a.ts", "/workspace/project/src/a.ts"],
    ["cd /Users/jmarlow/code/rocket && ls", "cd /workspace/project && ls"],
    ["/Users/jmarlow/code/rocket-old/x", "~/code/rocket-old/x"],
    ["/Users/jmarlow/Downloads/f.pdf", "~/Downloads/f.pdf"],
    ["/users/JMARLOW/Downloads", "~/Downloads"],
    ['{"cwd":"\\/Users\\/jmarlow\\/code\\/rocket"}', '{"cwd":"\\/workspace\\/project"}'],
    ["p=%2FUsers%2Fjmarlow%2Fcode%2Frocket%2Fa", "p=%2Fworkspace%2Fproject%2Fa"],
    [
      "~/.claude/projects/-Users-jmarlow-code-rocket/s.jsonl",
      "~/.claude/projects/-workspace-project/s.jsonl",
    ],
    ["sessions/--Users-jmarlow-code-rocket--/x", "sessions/--workspace-project--/x"],
    ["C:\\Users\\jmarlow\\AppData", "~\\AppData"],
    ['{"p":"C:\\\\Users\\\\jmarlow\\\\x"}', '{"p":"~\\\\x"}'],
    ["C:/Users/jmarlow/x", "~/x"],
    ["cp ~jmarlow/.zshrc .", "cp ~/.zshrc ."],
  ])("rewrites %s", (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  it("keeps the project folder name when asked", () => {
    expect(redact("/Users/jmarlow/code/rocket/a.ts", H, true)).toBe("/workspace/rocket/a.ts");
  });

  it("redacts names, usernames, hosts, emails, owners and deny terms consistently", () => {
    const out = redact(
      "Jmarlow Brightwater (jmarlow) on Jmarlows-MacBook-Pro wrote to jmarlow@acme-labs.dev about Project Falcon and project-falcon; Brightwater approved. Jmarlow’s MacBook Pro is online.",
    );
    expect(out).not.toMatch(/jmarlow|brightwater|falcon|macbook|acme/i);
    expect(out.match(/\[REDACTED_PERSON_1\]/g)?.length).toBe(2);
    expect(out).toContain("[REDACTED_PERSON_1]");
    expect(out).toContain("[REDACTED_USERNAME_1]");
    expect(out).toContain("[REDACTED_EMAIL_1]");
    expect(out).toContain("[REDACTED_CUSTOM_1]");
    expect(out.match(/\[REDACTED_HOST_1\]/g)?.length).toBe(2);
  });

  it("slug forms of the username are redacted", () => {
    expect(redact("cache -Users-jmarlow-scratch-x")).toBe(
      "cache -Users-[REDACTED_USERNAME_1]-scratch-x",
    );
  });

  it("avoids over-redaction of short / common hint values as free words", () => {
    const h = hints({ usernames: ["admin", "jo"], homeDirs: ["/home/admin"] });
    expect(redact("the admin panel and jo jokes", h)).toBe("the admin panel and jo jokes");
    expect(redact("/home/admin/app/x.py", h)).toBe("~/app/x.py");
    expect(redact("/home/jo/x", hints({ usernames: ["jo"] }))).toBe("~/x");
  });

  it("does not match hints inside longer words", () => {
    expect(redact("jmarlowite pjmarlow jmarlows")).toBe("jmarlowite pjmarlow jmarlows");
  });

  it("honours the allow list", () => {
    const h = hints({ usernames: ["jmarlow"], gitOwners: ["acme-labs"], allow: ["acme-labs"] });
    expect(redact("acme-labs/rocket by jmarlow", h)).toBe(
      "acme-labs/rocket by [REDACTED_USERNAME_1]",
    );
  });

  it("rewrites every other working directory to its own project target", () => {
    const h = hints({
      ...H,
      extraRoots: [
        "/Users/jmarlow/.t3/worktrees/rocket/t3-1/",
        "/srv/clientco/app",
        "/srv/clientco/app/sub", // inside another extra root
        "/Users/jmarlow/code/rocket/packages/a", // inside the project
        "/Users/jmarlow", // the home directory itself
        "/srv", // too short
      ],
    });
    expect(
      redact(
        "cd /Users/jmarlow/.t3/worktrees/rocket/t3-1/src && cp /srv/clientco/app/sub/x /Users/jmarlow/code/rocket/packages/a/y",
        h,
      ),
    ).toBe(
      "cd /workspace/project-2/src && cp /workspace/project-3/sub/x /workspace/project/packages/a/y",
    );
    expect(redact("-Users-jmarlow--t3-worktrees-rocket-t3-1/s.jsonl", h)).toBe(
      "-workspace-project-2/s.jsonl",
    );
    expect(redact("/Users/jmarlow/Downloads/x", h)).toBe("~/Downloads/x");
  });

  it("keeps extra root folder names apart when keeping project names", () => {
    const h = hints({
      ...H,
      extraRoots: ["/Users/jmarlow/.t3/worktrees/rocket", "/srv/clientco/rocket", "/srv/web/api"],
    });
    expect(
      redact(
        "/Users/jmarlow/code/rocket/a /Users/jmarlow/.t3/worktrees/rocket/b /srv/clientco/rocket/c /srv/web/api/d",
        h,
        true,
      ),
    ).toBe("/workspace/rocket/a /workspace/rocket-2/b /workspace/rocket-3/c /workspace/api/d");
  });

  it("scanText reports hint findings without values", () => {
    const f = scanText("hi jmarlow", H);
    expect(f).toEqual([
      {
        category: "username",
        rule: "hint-username",
        start: 3,
        end: 10,
        label: "USERNAME",
        confidence: "high",
      },
    ]);
  });
});
