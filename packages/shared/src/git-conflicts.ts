// Merge-conflict parsing and resolution (specs/merge-conflicts.md). Pure: the Host, the UI and the
// agent's ResolveConflicts tool share it, so every side sees the same hunks.

/** The operation that stopped on conflicts, read from the Git directory; null when none is recorded. */
export type GitConflictOperation = "merge" | "rebase" | "cherry-pick" | "revert";

export type GitConflictChoice = "ours" | "theirs" | "both";

export interface GitConflictHunk {
  /** 0-based position among the file's hunks. */
  index: number;
  /** 1-based line of the `<<<<<<<` marker. */
  startLine: number;
  /** 1-based line of the `>>>>>>>` marker. */
  endLine: number;
  oursLabel: string;
  theirsLabel: string;
  baseLabel: string | null;
  ours: string[];
  theirs: string[];
  /** Base lines from the markers (diff3) or from the index; null when unavailable. */
  base: string[] | null;
}

export interface GitConflictParseResult {
  hunks: GitConflictHunk[];
  /** Markers out of order or unterminated; hunk actions are unavailable. */
  malformed: boolean;
  /** Why the file is malformed, for the user and the agent. */
  malformedReason?: string;
  lineEnding: "\n" | "\r\n";
}

const MARKER_START = "<<<<<<<";
const MARKER_BASE = "|||||||";
const MARKER_SEPARATOR = "=======";
const MARKER_END = ">>>>>>>";

/** The label after a marker, or null when the line is not exactly that marker. */
function markerLabel(line: string, marker: string): string | null {
  if (!line.startsWith(marker)) return null;
  const rest = line.slice(marker.length);
  if (rest.length === 0) return "";
  if (rest[0] !== " ") return null;
  return rest.slice(1).trim();
}

function isMarker(line: string, marker: string): boolean {
  return markerLabel(line, marker) !== null;
}

/** Splits text into lines without their endings; a final newline does not add an empty line. */
export function splitConflictLines(text: string): { lines: string[]; lineEnding: "\n" | "\r\n"; trailingNewline: boolean } {
  const crlf = (text.match(/\r\n/gu) ?? []).length;
  const lf = (text.match(/\n/gu) ?? []).length - crlf;
  const lineEnding = crlf > lf ? "\r\n" : "\n";
  const trailingNewline = text.endsWith("\n");
  const body = trailingNewline ? text.slice(0, text.endsWith("\r\n") ? -2 : -1) : text;
  const lines = body.length === 0 && !trailingNewline ? [] : body.split(/\r?\n/u);
  return { lines, lineEnding, trailingNewline };
}

/** True when any line of the text is a conflict start, separator or end marker. */
export function hasConflictMarkers(text: string): boolean {
  return splitConflictLines(text).lines.some(
    (line) => isMarker(line, MARKER_START) || isMarker(line, MARKER_END),
  );
}

type ParseState = "outside" | "ours" | "base" | "theirs";

/** Finds the conflict hunks of a working-tree file. */
export function parseConflictMarkers(text: string): GitConflictParseResult {
  const { lines, lineEnding } = splitConflictLines(text);
  const hunks: GitConflictHunk[] = [];
  let state: ParseState = "outside";
  let current: Omit<GitConflictHunk, "endLine"> | null = null;
  const fail = (reason: string, line: number): GitConflictParseResult => ({
    hunks: [],
    malformed: true,
    malformedReason: `${reason} (line ${line})`,
    lineEnding,
  });
  for (const [offset, line] of lines.entries()) {
    const lineNumber = offset + 1;
    const start = markerLabel(line, MARKER_START);
    const base = markerLabel(line, MARKER_BASE);
    const end = markerLabel(line, MARKER_END);
    const separator = line === MARKER_SEPARATOR || line.startsWith(`${MARKER_SEPARATOR} `);
    if (state === "outside") {
      if (start !== null) {
        current = {
          index: hunks.length,
          startLine: lineNumber,
          oursLabel: start,
          theirsLabel: "",
          baseLabel: null,
          ours: [],
          theirs: [],
          base: null,
        };
        state = "ours";
      } else if (end !== null) {
        return fail("An end marker without a start marker", lineNumber);
      }
      continue;
    }
    if (start !== null) return fail("A conflict starts inside another conflict", lineNumber);
    if (state === "ours") {
      if (base !== null) {
        current!.baseLabel = base;
        current!.base = [];
        state = "base";
      } else if (separator) {
        state = "theirs";
      } else if (end !== null) {
        return fail("A conflict ends before its ======= separator", lineNumber);
      } else {
        current!.ours.push(line);
      }
      continue;
    }
    if (state === "base") {
      if (separator) state = "theirs";
      else if (end !== null) return fail("A conflict ends before its ======= separator", lineNumber);
      else current!.base!.push(line);
      continue;
    }
    // theirs
    if (end !== null) {
      hunks.push({ ...current!, theirsLabel: end, endLine: lineNumber });
      current = null;
      state = "outside";
    } else if (base !== null) {
      return fail("A base marker after the ======= separator", lineNumber);
    } else {
      current!.theirs.push(line);
    }
  }
  if (state !== "outside") return fail("A conflict is not closed with >>>>>>>", current?.startLine ?? lines.length);
  return { hunks, malformed: false, lineEnding };
}

/**
 * Gives each working-file hunk without a base the base of the diff3 hunk (from
 * `git merge-file -p --diff3` of the index stages) with the same ours and theirs text, in order.
 */
export function attachConflictBases(
  hunks: readonly GitConflictHunk[],
  diff3Text: string | null,
): GitConflictHunk[] {
  if (diff3Text === null) return hunks.map((hunk) => ({ ...hunk }));
  const merged = parseConflictMarkers(diff3Text);
  const candidates = merged.malformed ? [] : merged.hunks.filter((hunk) => hunk.base !== null);
  let cursor = 0;
  return hunks.map((hunk) => {
    if (hunk.base !== null) return { ...hunk };
    const same = (left: readonly string[], right: readonly string[]) =>
      left.length === right.length && left.every((line, index) => line === right[index]);
    for (let index = cursor; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      if (same(candidate.ours, hunk.ours) && same(candidate.theirs, hunk.theirs)) {
        cursor = index + 1;
        // The diff3 labels are object ids; name the source instead.
        return { ...hunk, base: [...candidate.base!], baseLabel: "common ancestor" };
      }
    }
    return { ...hunk };
  });
}

export type GitConflictResolveResult =
  | { ok: true; content: string }
  | { ok: false; reason: "malformed" | "unknown-hunk"; message: string };

/** Replaces the chosen hunks; the other hunks keep their markers. */
export function applyConflictChoices(
  text: string,
  choices: readonly { index: number; choice: GitConflictChoice }[],
): GitConflictResolveResult {
  const parsed = parseConflictMarkers(text);
  if (parsed.malformed) {
    return { ok: false, reason: "malformed", message: `The conflict markers are malformed: ${parsed.malformedReason}. Edit the file manually.` };
  }
  const byIndex = new Map(choices.map((entry) => [entry.index, entry.choice]));
  for (const index of byIndex.keys()) {
    if (!parsed.hunks.some((hunk) => hunk.index === index)) {
      return { ok: false, reason: "unknown-hunk", message: `Conflict ${index + 1} does not exist. Review the file again.` };
    }
  }
  const { lines, trailingNewline } = splitConflictLines(text);
  const out: string[] = [];
  let cursor = 0;
  for (const hunk of parsed.hunks) {
    const choice = byIndex.get(hunk.index);
    if (!choice) continue;
    out.push(...lines.slice(cursor, hunk.startLine - 1));
    if (choice === "ours" || choice === "both") out.push(...hunk.ours);
    if (choice === "theirs" || choice === "both") out.push(...hunk.theirs);
    cursor = hunk.endLine;
  }
  out.push(...lines.slice(cursor));
  const joined = out.join(parsed.lineEnding);
  return { ok: true, content: out.length > 0 && trailingNewline ? `${joined}${parsed.lineEnding}` : joined };
}

/** Largest conflicted file the Host parses (larger files are edited manually). */
export const GIT_CONFLICT_MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface GitConflictStateRequest {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface GitConflictState {
  operation: GitConflictOperation | null;
  /** Conflicted files inside the workspace, sorted by path. */
  files: { path: string; workspaceRelativePath: string }[];
}

export interface GitConflictFileRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  path: string;
}

export type GitConflictFileKind = "text" | "binary" | "too-large" | "missing";

export interface GitConflictFile {
  path: string;
  kind: GitConflictFileKind;
  /** The working-tree text; null unless kind is "text". */
  content: string | null;
  /** SHA-256 (hex) of the file bytes; null when the file is missing. */
  fingerprint: string | null;
  hunks: GitConflictHunk[];
  malformed: boolean;
  malformedReason?: string;
  hasMarkers: boolean;
  operation: GitConflictOperation | null;
}

export type GitConflictMutationResult =
  | { status: "ok"; fingerprint: string | null }
  | {
      status: "stale" | "refused" | "malformed" | "markers-present" | "not-conflicted" | "failed";
      message: string;
    };

export interface GitConflictResolveHunksRequest extends GitConflictFileRequest {
  expectedFingerprint: string;
  choices: { index: number; choice: GitConflictChoice }[];
}

export interface GitConflictSaveRequest extends GitConflictFileRequest {
  expectedFingerprint: string;
  content: string;
}

export interface GitConflictMarkResolvedRequest extends GitConflictFileRequest {
  /** The user confirmed in the conflict view; the Host refuses without it. */
  confirmed: true;
  /** Stage even though conflict markers remain (the user saw the warning). */
  allowMarkers?: boolean;
}

/** User-facing name of an operation in progress. */
export function describeConflictOperation(operation: GitConflictOperation | null): string {
  switch (operation) {
    case "merge":
      return "Merge";
    case "rebase":
      return "Rebase";
    case "cherry-pick":
      return "Cherry-pick";
    case "revert":
      return "Revert";
    default:
      return "Conflict resolution";
  }
}

/** The Git command that continues the operation, for the reminder; null when none is recorded. */
export function conflictContinueCommand(operation: GitConflictOperation | null): string | null {
  switch (operation) {
    case "merge":
      return "git merge --continue";
    case "rebase":
      return "git rebase --continue";
    case "cherry-pick":
      return "git cherry-pick --continue";
    case "revert":
      return "git revert --continue";
    default:
      return null;
  }
}
