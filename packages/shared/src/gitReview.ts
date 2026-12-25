/**
 * Review pane contracts shared by the Host and the UI (specs/review-and-diff.md).
 * The diff parser and fingerprint live here so the Host and the renderer identify hunks identically;
 * the Host still recomputes the diff and never applies a patch supplied by the renderer.
 */
import type { GitRepositoryRequest } from "./git.js";

/** `keepBoth` (unstaged only): the working file keeps the proposed lines and gets the removed (original) lines back above them. */
export type GitHunkAction = "stage" | "unstage" | "revert" | "keepBoth";
export type GitHunkSource = "unstaged" | "staged";

/** One line of a hunk body, without its trailing newline. */
export interface GitDiffHunkLine {
  kind: "context" | "add" | "remove";
  text: string;
  /** The line is followed by `\ No newline at end of file`. */
  noNewlineAtEnd: boolean;
}

export interface GitDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Text after the second `@@`, usually the enclosing function. */
  section: string;
  lines: GitDiffHunkLine[];
  /** FNV-1a fingerprint of the header coordinates and body; see getGitDiffHunkFingerprint. */
  fingerprint: string;
}

export interface GitDiffFilePatch {
  /** Lines before the first `@@` (diff --git, index, mode, rename and ---/+++ lines). */
  headerLines: string[];
  oldPath: string | null;
  newPath: string | null;
  isNewFile: boolean;
  isDeletedFile: boolean;
  isRename: boolean;
  isBinary: boolean;
  hunks: GitDiffHunk[];
}

export interface GitHunkSelection {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  fingerprint: string;
  /** Indices into the hunk's `lines`; omitted means every changed line of the hunk. */
  lineIndices?: number[];
}

export interface GitDiffHunksRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
  path: string;
  source: GitHunkSource;
}

/** `file` is null when the file has no text hunks in this source. */
export type GitDiffHunksResult =
  | { status: "ok"; file: GitDiffFilePatch | null }
  | { status: "unavailable"; message: string };

export interface GitApplyHunksRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
  /** Absolute or workspace-relative path of the file, as the Review pane lists it. */
  path: string;
  source: GitHunkSource;
  action: GitHunkAction;
  hunks: GitHunkSelection[];
}

export type GitApplyHunksResult =
  | { status: "applied"; undoToken?: string; changedLineCount: number }
  | { status: "stale"; message: string }
  | { status: "conflict"; message: string; detail?: string }
  | { status: "refused"; message: string }
  | { status: "not-repository"; message: string };

export interface GitUndoHunkRevertRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
  undoToken: string;
}

export type GitUndoHunkRevertResult =
  | { status: "applied" }
  | { status: "expired"; message: string }
  | { status: "conflict"; message: string; detail?: string };

export interface GitBlameRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
  path: string;
  startLine: number;
  endLine: number;
}

export interface GitBlameLine {
  line: number;
  commit: string;
  author: string;
  /** Seconds since the epoch. */
  authorTime: number;
  summary: string;
  isUncommitted: boolean;
}

export type GitBlameResult =
  | { status: "ok"; lines: GitBlameLine[] }
  | { status: "unavailable"; message: string };

export const GIT_BLAME_MAX_LINES = 400;

/** FNV-1a (32-bit) as 8 hex characters. Not a security boundary; it detects content drift. */
export function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function hunkBodyText(lines: readonly GitDiffHunkLine[]): string {
  return lines
    .map((line) => {
      const prefix = line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
      return `${prefix}${line.text}${line.noNewlineAtEnd ? "\n\\" : ""}`;
    })
    .join("\n");
}

export function getGitDiffHunkFingerprint(
  hunk: Pick<GitDiffHunk, "oldStart" | "oldLines" | "newStart" | "newLines" | "lines">,
): string {
  return fnv1aHex(
    `${hunk.oldStart},${hunk.oldLines},${hunk.newStart},${hunk.newLines}\n${hunkBodyText(hunk.lines)}`,
  );
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Reverses Git's C-style path quoting (octal escapes are UTF-8 bytes). */
export function unquoteGitPath(raw: string): string {
  const value = raw;
  if (!value.startsWith('"') || !value.endsWith('"') || value.length < 2) {
    return value;
  }
  const bytes: number[] = [];
  const inner = value.slice(1, -1);
  const escapes: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index]!;
    if (char !== "\\") {
      bytes.push(...new TextEncoder().encode(char));
      continue;
    }
    const next = inner[index + 1] ?? "";
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(inner.slice(index + 1, index + 4), 8));
      index += 3;
      continue;
    }
    bytes.push(escapes[next] ?? next.charCodeAt(0));
    index += 1;
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function stripPathPrefix(raw: string): string | null {
  const value = unquoteGitPath(raw.replace(/\t.*$/, ""));
  if (value === "/dev/null") {
    return null;
  }
  return value.replace(/^[ab]\//, "");
}

/**
 * The two paths of a `diff --git a/<old> b/<new>` line (quoted or not). Git prints no `---`/`+++`
 * lines for a binary change or a mode-only change, so this header is then the only source of paths.
 */
export function parseGitDiffHeaderPaths(line: string): { oldPath: string; newPath: string } | null {
  const rest = line.slice("diff --git ".length);
  const quoted = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*")$/u.exec(rest) ?? /^("(?:[^"\\]|\\.)*") (\S+)$/u.exec(rest);
  if (quoted) {
    const oldPath = stripPathPrefix(quoted[1]!);
    const newPath = stripPathPrefix(quoted[2]!);
    return oldPath && newPath ? { oldPath, newPath } : null;
  }
  // Unquoted: the same path twice (`a/X b/X`) is split in the middle; otherwise at the last " b/".
  if (rest.length % 2 === 1) {
    const half = (rest.length - 1) / 2;
    const left = rest.slice(0, half);
    const right = rest.slice(half + 1);
    if (left.startsWith("a/") && right.startsWith("b/") && left.slice(2) === right.slice(2)) {
      return { oldPath: left.slice(2), newPath: right.slice(2) };
    }
  }
  const split = rest.lastIndexOf(" b/");
  if (!rest.startsWith("a/") || split < 0) return null;
  return { oldPath: rest.slice(2, split), newPath: rest.slice(split + 3) };
}

/**
 * Parses the first file of a unified diff (as produced by `git diff` for one path).
 * Returns null when the text contains no file header and no hunk.
 */
export function parseGitFilePatch(patch: string): GitDiffFilePatch | null {
  const rawLines = patch.split("\n");
  if (rawLines.at(-1) === "") {
    rawLines.pop();
  }
  const result: GitDiffFilePatch = {
    headerLines: [],
    oldPath: null,
    newPath: null,
    isNewFile: false,
    isDeletedFile: false,
    isRename: false,
    isBinary: false,
    hunks: [],
  };
  let index = 0;
  let sawDiffHeader = false;
  for (; index < rawLines.length; index += 1) {
    const line = rawLines[index]!;
    if (line.startsWith("@@")) {
      break;
    }
    if (line.startsWith("diff --git ")) {
      if (sawDiffHeader) {
        // A second file starts; this parser handles one file.
        return finalize(result);
      }
      sawDiffHeader = true;
      const paths = parseGitDiffHeaderPaths(line);
      if (paths) {
        result.oldPath = paths.oldPath;
        result.newPath = paths.newPath;
      }
    }
    result.headerLines.push(line);
    if (line.startsWith("new file mode")) result.isNewFile = true;
    else if (line.startsWith("deleted file mode")) result.isDeletedFile = true;
    else if (line.startsWith("rename from ")) {
      result.isRename = true;
      result.oldPath = unquoteGitPath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      result.isRename = true;
      result.newPath = unquoteGitPath(line.slice("rename to ".length));
    } else if (line.startsWith("--- ")) {
      result.oldPath = stripPathPrefix(line.slice(4)) ?? (result.isRename ? result.oldPath : null);
    } else if (line.startsWith("+++ ")) {
      result.newPath = stripPathPrefix(line.slice(4)) ?? (result.isRename ? result.newPath : null);
    } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      result.isBinary = true;
    }
  }

  // Paths taken from the `diff --git` line: a created file has no old path, a deleted one no new path.
  if (result.isNewFile) result.oldPath = null;
  if (result.isDeletedFile) result.newPath = null;
  let current: Omit<GitDiffHunk, "fingerprint"> | null = null;
  const pushCurrent = () => {
    if (current) {
      result.hunks.push({ ...current, fingerprint: getGitDiffHunkFingerprint(current) });
    }
  };
  for (; index < rawLines.length; index += 1) {
    const line = rawLines[index]!;
    const header = HUNK_HEADER.exec(line);
    if (header) {
      pushCurrent();
      current = {
        oldStart: Number(header[1]),
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        section: (header[5] ?? "").trim(),
        lines: [],
      };
      continue;
    }
    if (line.startsWith("diff --git ")) {
      break;
    }
    if (!current) {
      continue;
    }
    if (line.startsWith("\\")) {
      const previous = current.lines.at(-1);
      if (previous) {
        previous.noNewlineAtEnd = true;
      }
      continue;
    }
    const prefix = line[0];
    const text = line.slice(1);
    if (prefix === "+") current.lines.push({ kind: "add", text, noNewlineAtEnd: false });
    else if (prefix === "-") current.lines.push({ kind: "remove", text, noNewlineAtEnd: false });
    else if (prefix === " " || line === "") {
      current.lines.push({ kind: "context", text, noNewlineAtEnd: false });
    }
  }
  pushCurrent();
  return finalize(result);

  function finalize(value: GitDiffFilePatch): GitDiffFilePatch | null {
    if (value.headerLines.length === 0 && value.hunks.length === 0) {
      return null;
    }
    return value;
  }
}

/**
 * A shell command that applies `patch` with `git apply`, as a quoted heredoc so nothing is expanded.
 * The delimiter is lengthened until no patch line equals it. The command is only copied, never run by Orvlet.
 */
export function buildGitApplyCommand(patch: string): string {
  let delimiter = "ORVLET_PATCH";
  const lines = new Set(patch.split("\n"));
  while (lines.has(delimiter)) {
    delimiter = `${delimiter}_END`;
  }
  const body = patch.endsWith("\n") ? patch : `${patch}\n`;
  return `git apply <<'${delimiter}'\n${body}${delimiter}\n`;
}
