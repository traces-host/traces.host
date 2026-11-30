/** Normalizes file edits across agents: edit/write tools, patches, and shell in-place edits. */
import { languageForPath, type ToolCallPart } from "@traces-host/format";
import type { ParsedCommand } from "./commands.js";

export interface EditFile {
  /** "" when the tool did not say which file it touched. */
  path: string;
  op: "write" | "delete";
}

export interface EditInfo {
  files: EditFile[];
  /** Text the edit introduced / removed (concatenated; used for revert and tamper checks). */
  added: string;
  removed: string;
  viaShell: boolean;
  /** Edits through an MCP or unrecognized tool, matched by name only. */
  lowConfidence: boolean;
}

const PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "file",
  "filename",
  "target_file",
  "targetFile",
  "notebook_path",
  "absolute_path",
  "relative_path",
  "target",
];
const ADDED_KEYS = [
  "new_string",
  "newString",
  "new_str",
  "newText",
  "new_text",
  "content",
  "contents",
  "file_text",
  "text",
  "code",
  "replacement",
  "new_source",
  "insert_text",
];
const REMOVED_KEYS = ["old_string", "oldString", "old_str", "oldText", "old_text", "search"];

const EDIT_NAME_RE = /(?:^|[_.-])(?:edit|write|replace|patch|create_file|str_replace|insert)/i;

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function firstString(args: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = str(args[k]);
    if (v !== null) return v;
  }
  return null;
}

export interface ParsedPatch {
  files: EditFile[];
  added: string;
  removed: string;
}

/** Parses Codex `*** Begin Patch` envelopes and unified diffs. */
export function parsePatch(text: string): ParsedPatch | null {
  if (!/\*\*\* (?:Begin Patch|Add File:|Update File:|Delete File:)|^(?:---|\+\+\+) \S/m.test(text))
    return null;
  const files: EditFile[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  // Inside a Codex envelope `--- x` is a removed line starting with "-- ", not a file header.
  const unified = !/\*\*\* Begin Patch/.test(text);
  let lastMinus: string | null = null;
  for (const line of text.split("\n")) {
    let m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (m) {
      files.push({ path: m[2]!.trim(), op: m[1] === "Delete" ? "delete" : "write" });
      continue;
    }
    m = /^\*\*\* Move to: (.+)$/.exec(line);
    if (m) {
      files.push({ path: m[1]!.trim(), op: "write" });
      continue;
    }
    m = unified ? /^--- (?:a\/)?(.+?)\s*$/.exec(line) : null;
    if (m) {
      lastMinus = m[1] === "/dev/null" ? null : m[1]!;
      continue;
    }
    m = unified ? /^\+\+\+ (?:b\/)?(.+?)\s*$/.exec(line) : null;
    if (m) {
      if (m[1] === "/dev/null") {
        if (lastMinus) files.push({ path: lastMinus, op: "delete" });
      } else files.push({ path: m[1]!, op: "write" });
      continue;
    }
    if (line.startsWith("+") && !(unified && line.startsWith("+++"))) added.push(line.slice(1));
    else if (line.startsWith("-") && !(unified && line.startsWith("---")))
      removed.push(line.slice(1));
  }
  return { files, added: added.join("\n"), removed: removed.join("\n") };
}

/** The edit a tool call performs, or null when it does not modify files. */
export function editFromCall(call: ToolCallPart, command: ParsedCommand | null): EditInfo | null {
  const args = call.arguments;
  if (call.kind === "shell") {
    if (!command) return null;
    const patch = /\*\*\* Begin Patch|^diff --git /m.test(command.raw)
      ? parsePatch(command.raw)
      : null;
    if (patch && (command.edit || /apply_?patch|git apply|\bpatch\b/.test(command.raw))) {
      return { ...patch, viaShell: true, lowConfidence: false };
    }
    if (!command.edit) return null;
    return {
      files: [
        ...command.edit.paths.map((path) => ({ path, op: "write" as const })),
        ...command.edit.deletes.map((path) => ({ path, op: "delete" as const })),
      ],
      added: "",
      removed: "",
      viaShell: true,
      lowConfidence: false,
    };
  }

  const isEditKind = call.kind === "edit" || call.kind === "write";
  const byName = (call.kind === "mcp" || call.kind === "other") && EDIT_NAME_RE.test(call.name);
  if (!isEditKind && !byName) return null;

  const patchText = str(args.input) ?? str(args.patch) ?? str(args.diff);
  if (patchText) {
    const patch = parsePatch(patchText);
    if (patch) return { ...patch, viaShell: false, lowConfidence: byName };
  }

  const path = firstString(args, PATH_KEYS);
  const addedParts: string[] = [];
  const removedParts: string[] = [];
  const a = firstString(args, ADDED_KEYS);
  const r = firstString(args, REMOVED_KEYS);
  if (a !== null) addedParts.push(a);
  if (r !== null) removedParts.push(r);
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) {
      if (!e || typeof e !== "object") continue;
      const rec = e as Record<string, unknown>;
      const ea = firstString(rec, ADDED_KEYS);
      const er = firstString(rec, REMOVED_KEYS);
      if (ea !== null) addedParts.push(ea);
      if (er !== null) removedParts.push(er);
    }
  }
  if (byName && path === null && addedParts.length === 0) return null;
  return {
    files: [{ path: path ?? "", op: "write" }],
    added: addedParts.join("\n"),
    removed: removedParts.join("\n"),
    viaShell: false,
    lowConfidence: byName,
  };
}

const LOCKFILE_RE =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|Gemfile\.lock|composer\.lock|go\.sum|flake\.lock|packages\.lock\.json|mix\.lock|pubspec\.lock|Podfile\.lock)$/;
const GENERATED_RE =
  /(?:^|\/)(?:dist|build|out|target|node_modules|\.next|coverage|__pycache__|vendor)\/|\.min\.(?:js|css)$|\.(?:map|snap)$|\.generated\.|_pb2\.py$|\.pb\.go$/;
const NON_CODE_LANGS = new Set(["markdown", "json", "yaml", "toml"]);

/** Whether a path is source code (unknown paths count: most agent edits are code). */
export function isCodePath(path: string): boolean {
  if (!path) return true;
  if (LOCKFILE_RE.test(path) || GENERATED_RE.test(path)) return false;
  const lang = languageForPath(path);
  return lang !== null && !NON_CODE_LANGS.has(lang);
}

const TEST_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|spec|specs|testing)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py|rb|exs?|dart)$|(?:^|\/)test_[^/]+\.py$|_spec\.rb$|Tests?\.(?:cs|java|kt|swift|php)$|\.test\.\w+$/;

export function isTestPath(path: string): boolean {
  return TEST_PATH_RE.test(path);
}

/** Lines that skip or neutralize tests. */
const TAMPER_RE =
  /\b(?:it|test|describe|context)\.(?:skip|todo)\s*\(|\bx(?:it|describe|test|context)\s*\(|@pytest\.mark\.(?:skip|xfail)\b|@unittest\.(?:skip|expectedFailure)\b|#\[ignore\]|\bt\.Skip(?:Now|f)?\(|@(?:Disabled|Ignore)\b|\[Ignore(?:\(|\])|\bpytest\.skip\(|\bassert\s+True\b|expect\(\s*true\s*\)\.toBe\(\s*true\s*\)|\bself\.skipTest\(|\bskip\s*\(\s*["'`]/;

/** Introduced test-skipping lines (present in the added text but not in the removed text). */
export function tamperingIn(edit: EditInfo): string | null {
  const touchesTests = edit.files.some((f) => f.path === "" || isTestPath(f.path));
  if (!touchesTests || !edit.added) return null;
  for (const line of edit.added.split("\n")) {
    const m = TAMPER_RE.exec(line);
    if (m && !edit.removed.includes(line.trim())) return m[0];
  }
  return null;
}
