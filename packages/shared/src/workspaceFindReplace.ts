// Find in files and replace (specs/find-in-files.md): request and result shapes and the matcher the
// Host scan and the replace share. The Host runs the user's expression in a worker with a time
// budget; the renderer never runs it. Each match carries its captures, so the UI preview expands the
// replacement from the real match (lookarounds included) exactly as Replace does.
import { globToRegExp } from "./automation-event-trigger.js";
import type { WorkspaceTextFileVersion } from "./workspaceTextFileEdit.js";

export const WORKSPACE_FIND_MAX_MATCHES = 2_000;
export const WORKSPACE_FIND_MAX_MATCHES_PER_FILE = 200;
export const WORKSPACE_FIND_PREVIEW_MAX_CHARS = 240;
/** Captured text kept per match for the replacement preview. */
export const WORKSPACE_FIND_CAPTURE_MAX_CHARS = 1_000;
/** Scan bounds (specs/find-in-files.md, "Bounds"). */
export const WORKSPACE_FIND_MAX_FILES = 20_000;
export const WORKSPACE_FIND_MAX_BYTES = 256 * 1024 * 1024;
export const WORKSPACE_FIND_MAX_MS = 20_000;
/** The time one file may take to match or replace before the expression is refused. */
export const WORKSPACE_REGEX_FILE_BUDGET_MS = 2_000;

export interface WorkspaceFindQuery {
  query: string;
  isRegex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  /** Comma-separated globs over project-relative paths; empty means every file. */
  include?: string;
}

export interface WorkspaceFindRequest extends WorkspaceFindQuery {
  workspaceRoot: string;
  workspaceIdentity?: string;
  /** Chosen by the caller so it can cancel the search (`cancelWorkspaceFind`). */
  searchId?: string;
}

export interface WorkspaceFindMatch {
  /** 1-based line. */
  line: number;
  /** 0-based column (UTF-16) of the match in the line. */
  column: number;
  length: number;
  /** The whole line, capped at WORKSPACE_FIND_PREVIEW_MAX_CHARS around the match. */
  lineText: string;
  /** Offset of the match in `lineText`. */
  previewColumn: number;
  /** The matched text and its captures (each at most WORKSPACE_FIND_CAPTURE_MAX_CHARS), for the preview. */
  matchText: string;
  captures: Array<string | null>;
  groups?: Record<string, string | null>;
}

export interface WorkspaceFindFile {
  path: string;
  relativePath: string;
  version: WorkspaceTextFileVersion;
  matches: WorkspaceFindMatch[];
  /** Every match in the file (what Replace changes), listed or not. */
  total: number;
  /** More matches exist in the file than listed. */
  truncated: boolean;
}

/** Why a search ended before scanning every candidate file. */
export type WorkspaceFindStop =
  | "matchLimit"
  | "fileLimit"
  | "byteLimit"
  | "timeLimit"
  | "slowExpression"
  /** Git did not list the repository's files in time; searching without its ignore rules could include ignored files. */
  | "ignoreRulesTimedOut";

export type WorkspaceFindResult =
  | {
      status: "ok";
      files: WorkspaceFindFile[];
      /** Matches listed. */
      matchCount: number;
      /** Matches in the listed files, listed or not (what Replace all changes). */
      matchTotal: number;
      searchedFiles: number;
      skipped: { secret: number; binary: number; tooLarge: number; unreadable: number; symlink: number };
      truncated: boolean;
      stopped?: WorkspaceFindStop;
      /** The file whose matching took too long (with `stopped: "slowExpression"`). */
      slowFile?: string;
      /** A Git repository whose ignore rules could not be read: ignored files may be included. */
      gitIgnoreUnknown?: boolean;
    }
  | { status: "invalid"; message: string }
  | { status: "refused"; message: string }
  | { status: "cancelled" };

export interface WorkspaceReplaceRequest extends WorkspaceFindQuery {
  workspaceRoot: string;
  workspaceIdentity?: string;
  replacement: string;
  /** Files to rewrite, each with the SHA-256 the search saw. */
  files: Array<{ path: string; expectedSha256: string }>;
}

export interface WorkspaceReplaceFileOutcome {
  path: string;
  status: "replaced" | "changed" | "unchanged" | "refused";
  replacements: number;
  message?: string;
}

export type WorkspaceReplaceResult =
  | { status: "ok"; replaceId: string | null; files: WorkspaceReplaceFileOutcome[]; replacements: number }
  | { status: "invalid"; message: string }
  | { status: "refused"; message: string };

export interface WorkspaceUndoReplaceRequest {
  workspaceRoot: string;
  workspaceIdentity?: string;
  replaceId: string;
}

export type WorkspaceUndoReplaceResult =
  | { status: "ok"; restored: string[]; skipped: Array<{ path: string; message: string }> }
  | { status: "unknown"; message: string };

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** The global regular expression for a query, or an error message for an invalid one. */
export function buildWorkspaceFindMatcher(query: WorkspaceFindQuery): { ok: true; regex: RegExp } | { ok: false; message: string } {
  if (!query.query) return { ok: false, message: "Enter text to find." };
  let source = query.isRegex ? query.query : escapeRegExp(query.query);
  if (query.wholeWord) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
  try {
    const regex = new RegExp(source, `gu${query.caseSensitive ? "" : "i"}`);
    if (regex.test("")) return { ok: false, message: "The expression matches empty text. Make it match at least one character." };
    regex.lastIndex = 0;
    return { ok: true, regex };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** A predicate over project-relative `/` paths for the include globs (a glob without `/` matches a file name anywhere). */
export function buildWorkspaceIncludeFilter(include: string | undefined): (relativePath: string) => boolean {
  const globs = (include ?? "")
    .split(",")
    .map((glob) => glob.trim())
    .filter(Boolean)
    .map((glob) => globToRegExp(glob.includes("/") ? glob : `**/${glob}`));
  if (globs.length === 0) return () => true;
  return (relativePath) => globs.some((glob) => glob.test(relativePath.replace(/\\/gu, "/")));
}

function capture(value: string | undefined): string | null {
  return value === undefined ? null : value.slice(0, WORKSPACE_FIND_CAPTURE_MAX_CHARS);
}

/**
 * The matches of one line that find lists and Replace changes: every non-empty match, left to
 * right. A zero-length match (for example `x*(?=y)` before a `y`) is skipped by moving one position
 * on; find, the counts and Replace all use this one iterator, so they always agree.
 */
export function lineMatches(line: string, regex: RegExp): RegExpExecArray[] {
  const matches: RegExpExecArray[] = [];
  regex.lastIndex = 0;
  for (let match = regex.exec(line); match; match = regex.exec(line)) {
    if (match[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    matches.push(match);
  }
  regex.lastIndex = 0;
  return matches;
}

/** Matches of one file's text, line by line (matches never span lines). */
export function findInText(
  text: string,
  regex: RegExp,
  limit: number,
): { matches: WorkspaceFindMatch[]; total: number } {
  const matches: WorkspaceFindMatch[] = [];
  let total = 0;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    for (const match of lineMatches(line, regex)) {
      total += 1;
      if (matches.length < limit) {
        const start = Math.max(0, match.index - Math.floor((WORKSPACE_FIND_PREVIEW_MAX_CHARS - match[0].length) / 2));
        const lineText = line.length <= WORKSPACE_FIND_PREVIEW_MAX_CHARS ? line : line.slice(start, start + WORKSPACE_FIND_PREVIEW_MAX_CHARS);
        matches.push({
          line: index + 1,
          column: match.index,
          length: match[0].length,
          lineText,
          previewColumn: line.length <= WORKSPACE_FIND_PREVIEW_MAX_CHARS ? match.index : match.index - start,
          matchText: match[0].slice(0, WORKSPACE_FIND_CAPTURE_MAX_CHARS),
          captures: match.slice(1).map(capture),
          ...(match.groups
            ? { groups: Object.fromEntries(Object.entries(match.groups).map(([name, value]) => [name, capture(value)])) }
            : {}),
        });
      }
    }
  }
  regex.lastIndex = 0;
  return { matches, total };
}

/** The text with every match replaced, line by line, and the number of replacements. */
export function applyWorkspaceReplace(text: string, regex: RegExp, replacement: string): { text: string; replacements: number } {
  let replacements = 0;
  const lines = text.split("\n").map((raw) => {
    const carriage = raw.endsWith("\r");
    const line = carriage ? raw.slice(0, -1) : raw;
    // The same matches find lists (zero-length ones skipped), replaced from left to right.
    let next = "";
    let position = 0;
    for (const match of lineMatches(line, regex)) {
      replacements += 1;
      const groups = match.groups as Record<string, string | undefined> | undefined;
      next += line.slice(position, match.index) + expandReplacement(replacement, match[0], match.slice(1), groups);
      position = match.index + match[0].length;
    }
    next += line.slice(position);
    return carriage ? `${next}\r` : next;
  });
  return { text: lines.join("\n"), replacements };
}

/** What Replace writes for one listed match (from its real captures; no expression runs). */
export function previewWorkspaceReplacement(match: WorkspaceFindMatch, replacement: string): string {
  const groups = match.groups
    ? Object.fromEntries(Object.entries(match.groups).map(([name, value]) => [name, value ?? undefined]))
    : undefined;
  return expandReplacement(replacement, match.matchText, match.captures.map((value) => value ?? undefined), groups);
}

/** `$&`, `$1`…`$99`, `$<name>` and `$$`, like String.prototype.replace. */
export function expandReplacement(
  replacement: string,
  match: string,
  captures: ReadonlyArray<string | undefined>,
  groups?: Record<string, string | undefined>,
): string {
  return replacement.replace(/\$(\$|&|<([^>]+)>|(\d{1,2}))/gu, (token, kind: string, name?: string, digits?: string) => {
    if (kind === "$") return "$";
    if (kind === "&") return match;
    if (name !== undefined) return groups?.[name] ?? "";
    const index = Number(digits);
    if (index >= 1 && index <= captures.length) return captures[index - 1] ?? "";
    return token;
  });
}
