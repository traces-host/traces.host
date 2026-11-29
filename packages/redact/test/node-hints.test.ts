import { describe, expect, it } from "vitest";
import { collectIdentityHints } from "../src/index.js";
import { gecosName, remoteOwner } from "../src/node/hints.js";

function fakeRun(table: Record<string, string>) {
  const calls: string[] = [];
  const run = async (cmd: string, args: string[]) => {
    const k = [cmd, ...args].join(" ");
    calls.push(k);
    return table[k] ?? null;
  };
  return { run, calls };
}

describe("collectIdentityHints", () => {
  it("collects macOS identity, git config and remote owners", async () => {
    const { run } = fakeRun({
      "scutil --get ComputerName": "Jmarlow’s MacBook Pro",
      "scutil --get LocalHostName": "Jmarlows-MacBook-Pro",
      "id -F": "Jmarlow Brightwater",
      "git config --global user.name": "Jmarlow Brightwater",
      "git config --global user.email": "1234+jmarlowb@users.noreply.github.com",
      "git -C /Users/jmarlow/code/rocket config user.email": "jmarlow@acme-labs.dev",
      "git -C /Users/jmarlow/code/rocket remote -v":
        "origin\tgit@github.com:acme-labs/rocket.git (fetch)\nfork\thttps://github.com/jmarlowb/rocket (push)",
    });
    const h = await collectIdentityHints({
      run,
      platform: "darwin",
      env: { USER: "jmarlow", HOME: "/Users/jmarlow" },
      osUser: { username: "jmarlow", homedir: "/Users/jmarlow" },
      hostname: "Jmarlows-MacBook-Pro.local",
      projectRoot: "/Users/jmarlow/code/rocket",
      deny: ["Falcon"],
      allow: ["rocket"],
    });
    expect(h.usernames).toEqual(["jmarlow"]);
    expect(h.homeDirs).toEqual(["/Users/jmarlow"]);
    expect(h.hostnames).toEqual([
      "Jmarlows-MacBook-Pro.local",
      "Jmarlow’s MacBook Pro",
      "Jmarlows-MacBook-Pro",
    ]);
    expect(h.fullNames).toEqual(["Jmarlow Brightwater"]);
    expect(h.emails).toEqual(["1234+jmarlowb@users.noreply.github.com", "jmarlow@acme-labs.dev"]);
    expect(h.gitOwners).toEqual(["acme-labs", "jmarlowb"]);
    expect(h.githubUsername).toBe("jmarlowb");
    expect(h.projectRoot).toBe("/Users/jmarlow/code/rocket");
    expect(h.deny).toEqual(["Falcon"]);
    expect(h.allow).toEqual(["rocket"]);
  });

  it("reads GECOS names on Linux and tolerates failing commands", async () => {
    const { run } = fakeRun({});
    const h = await collectIdentityHints({
      run,
      platform: "linux",
      env: {},
      home: "/home/dev1",
      osUser: { username: "dev1", homedir: "/home/dev1" },
      hostname: "build-box",
      passwd:
        "root:x:0:0:root:/root:/bin/bash\ndev1:x:1000:1000:Dana Veloso,,,:/home/dev1:/bin/zsh\n",
    });
    expect(h.fullNames).toEqual(["Dana Veloso"]);
    expect(h.usernames).toEqual(["dev1"]);
    expect(h.emails).toEqual([]);
    expect(h.githubUsername).toBeNull();
  });

  it("parses remotes and GECOS", () => {
    expect(remoteOwner("git@github.com:acme/x.git")).toBe("acme");
    expect(remoteOwner("https://gitlab.com/group/proj")).toBe("group");
    expect(remoteOwner("ssh://git@host:2222/~me/repo.git")).toBe("me");
    expect(remoteOwner("/local/path")).toBeNull();
    expect(gecosName("a:x:1:1:Ann Lee,Room 1:/h:/s", "a")).toBe("Ann Lee");
  });
});
