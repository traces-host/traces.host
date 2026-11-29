import type { ToolCallPart } from "@traces-host/format";
import { describe, expect, it } from "vitest";
import { classifyShellCommand, classifyToolCall, sensitivePathKind } from "../src/detect/files.js";

const call = (kind: ToolCallPart["kind"], args: Record<string, unknown>): ToolCallPart => ({
  type: "tool_call",
  id: "c",
  name: "T",
  kind,
  arguments: args,
});

describe("sensitive files", () => {
  it.each([
    [".env", ".env"],
    ["/app/.env.production.local", ".env.production.local"],
    ["~/.aws/credentials", "credentials"],
    ["/home/u/.ssh/id_rsa", "id_rsa"],
    ["/home/u/.ssh/config", "config"],
    ["certs/server.key", "server.key"],
    ["tls.pem", "tls.pem"],
    [".npmrc", ".npmrc"],
    ["~/.docker/config.json", "config.json"],
    ["~/.kube/config", "config"],
    ["~/.zsh_history", ".zsh_history"],
    ["gcp/service-account-prod.json", "service-account-prod.json"],
    ["infra/terraform.tfstate", "terraform.tfstate"],
    ["prod.tfvars", "prod.tfvars"],
    ["/Users/u/Library/Application Support/Google/Chrome/Default/Cookies", "Cookies"],
    ["~/.codex/auth.json", "auth.json"],
  ])("%s is sensitive", (p, kind) => {
    expect(sensitivePathKind(p)).toBe(kind);
  });

  it.each([
    ".env.example",
    ".env.sample",
    "src/env.ts",
    "README.md",
    "id_rsa.pub",
    "/home/u/.ssh/id_ed25519.pub",
    "config.json",
    "keyboard.ts",
  ])("%s is not", (p) => {
    expect(sensitivePathKind(p)).toBeNull();
  });

  it.each([
    ["cat .env", ".env"],
    ["cat .env | grep DB", ".env"],
    ["sudo -E tail -n 5 ~/.aws/credentials", "credentials"],
    ["bash -lc 'head -3 .env.local'", ".env.local"],
    ["grep -r KEY .env*", ".env"],
    ["source .env && node x.js", ".env"],
    ["mysql < .my.cnf", ".my.cnf"],
    ["printenv", "env"],
    ["env | sort", "env"],
    ["echo $OPENAI_API_KEY", "env"],
    ["security find-generic-password -s x -w", "keychain"],
    ["aws configure get aws_secret_access_key", "aws-credentials"],
    ["gh auth token", "gh-token"],
    ["gcloud auth print-access-token", "gcloud-token"],
    ["kubectl get secret db -o yaml", "kube-secret"],
    ["git show HEAD:.env", ".env"],
    ["history", "shell-history"],
  ])("%s prints secrets", (cmd, kind) => {
    expect(classifyShellCommand(cmd)?.kind).toBe(kind);
  });

  it.each([
    "ls -la .env",
    "rm .env",
    "chmod 600 ~/.ssh/id_rsa",
    "echo 'A=1' >> .env",
    "git add .env.example",
    "git status",
    "npm test",
    "cat README.md",
    "env NODE_ENV=test vitest",
    "export PATH=$PATH:/x",
  ])("%s does not", (cmd) => {
    expect(classifyShellCommand(cmd)).toBeNull();
  });

  it("classifies tool calls from path args, commands and patches", () => {
    expect(classifyToolCall(call("read", { file_path: "/x/.env" }))?.kind).toBe(".env");
    expect(classifyToolCall(call("search", { pattern: "KEY", path: ".env.local" }))?.kind).toBe(
      ".env.local",
    );
    expect(classifyToolCall(call("search", { pattern: "x", glob: "**/.env*" }))?.kind).toBe(".env");
    expect(
      classifyToolCall(call("shell", { command: ["bash", "-lc", "cat ~/.netrc"] }))?.kind,
    ).toBe(".netrc");
    expect(
      classifyToolCall(
        call("edit", {
          input: "*** Begin Patch\n*** Update File: config/.env\n+A=1\n*** End Patch",
        }),
      )?.kind,
    ).toBe(".env");
    expect(classifyToolCall(call("read", { file_path: "src/index.ts" }))).toBeNull();
  });
});
