// Lazy blame for the file viewer (specs/review-and-diff.md). The Host runs `git blame --porcelain`
// for the visible range only; loaded lines are cached per file content and shown as gutter labels.
import { useEffect, useMemo, useRef, useState } from "react";
import { GIT_BLAME_MAX_LINES, type GitBlameLine, type GitBlameRequest, type GitBlameResult } from "@orvlet/shared";

export interface BlameLabels {
  notCommitted: string;
}

/** A CSS string literal; CSS escapes differ from JSON, so only quote, backslash and newlines are escaped. */
export function toCssStringLiteral(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]+/g, " ")}"`;
}

export function formatBlameGutterLabel(line: GitBlameLine, labels: BlameLabels): string {
  if (line.isUncommitted) {
    return labels.notCommitted;
  }
  const author = line.author.length > 12 ? `${line.author.slice(0, 11)}…` : line.author;
  return `${line.commit.slice(0, 7)} ${author}`;
}

/**
 * Gutter CSS for `[data-column-number]` elements inside the viewer's shadow root. Every line gets a
 * fixed-width slot so the gutter does not shift while ranges load.
 */
export function buildBlameGutterCss(lines: Iterable<GitBlameLine>, labels: BlameLabels): string {
  const rules = [
    "[data-column-number]::before{content:\"\";display:inline-block;width:21ch;margin-right:1.5ch;" +
      "text-align:left;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;vertical-align:top;" +
      "color:var(--color-foreground-subtle);font-family:var(--font-mono);}",
  ];
  for (const line of lines) {
    rules.push(
      `[data-column-number="${line.line}"]::before{content:${toCssStringLiteral(formatBlameGutterLabel(line, labels))};}`,
    );
  }
  return rules.join("");
}

export function formatBlameDetail(line: GitBlameLine, labels: BlameLabels): string {
  if (line.isUncommitted) {
    return labels.notCommitted;
  }
  const date = line.authorTime > 0 ? new Date(line.authorTime * 1000).toISOString().slice(0, 10) : "";
  return [line.commit.slice(0, 10), line.author, date, line.summary].filter(Boolean).join(" · ");
}

/**
 * How recent a line's last change is, for the blame heatmap (specs/file-editor.md, "Git gutters"):
 * 4 within a week (and uncommitted lines), 3 within a month, 2 within six months, 1 within two
 * years, 0 older. Absolute, so a level never changes as more ranges load.
 */
export function blameAgeLevel(line: GitBlameLine, nowSeconds: number): 0 | 1 | 2 | 3 | 4 {
  if (line.isUncommitted || line.authorTime <= 0) return line.isUncommitted ? 4 : 0;
  const age = Math.max(0, nowSeconds - line.authorTime);
  const day = 86_400;
  if (age <= 7 * day) return 4;
  if (age <= 30 * day) return 3;
  if (age <= 182 * day) return 2;
  if (age <= 730 * day) return 1;
  return 0;
}

export interface BlameAuthorSummary {
  author: string;
  /** Loaded lines last changed by this author. */
  lines: number;
  /** Distinct commits of this author among those lines. */
  commits: number;
  firstTime: number;
  lastTime: number;
  /** Commits per week between the author's first and last commit in these lines (at least one week). */
  commitsPerWeek: number;
}

/**
 * Per-author facts over the blame lines loaded so far (the visible range and a screen either side),
 * most lines first. Uncommitted lines are not attributed to anyone.
 */
export function summarizeBlameAuthors(lines: Iterable<GitBlameLine>): BlameAuthorSummary[] {
  const byAuthor = new Map<string, { lines: number; commits: Set<string>; first: number; last: number }>();
  for (const line of lines) {
    if (line.isUncommitted) continue;
    const entry = byAuthor.get(line.author) ?? { lines: 0, commits: new Set<string>(), first: Infinity, last: 0 };
    entry.lines += 1;
    entry.commits.add(line.commit);
    if (line.authorTime > 0) {
      entry.first = Math.min(entry.first, line.authorTime);
      entry.last = Math.max(entry.last, line.authorTime);
    }
    byAuthor.set(line.author, entry);
  }
  return [...byAuthor]
    .map(([author, entry]) => {
      const first = Number.isFinite(entry.first) ? entry.first : 0;
      const weeks = Math.max(1, (entry.last - first) / (7 * 86_400));
      return {
        author,
        lines: entry.lines,
        commits: entry.commits.size,
        firstTime: first,
        lastTime: entry.last,
        commitsPerWeek: Math.round((entry.commits.size / weeks) * 10) / 10,
      };
    })
    .sort((left, right) => right.lines - left.lines || left.author.localeCompare(right.author));
}

/** The author line of a blame tooltip: share of the loaded lines and commit velocity. */
export function formatBlameAuthorVelocity(summary: BlameAuthorSummary, loadedLines: number): string {
  const since = summary.firstTime > 0 ? new Date(summary.firstTime * 1000).toISOString().slice(0, 10) : "";
  return (
    `${summary.author}: ${summary.lines} of ${loadedLines} loaded lines, ` +
    `${summary.commits} ${summary.commits === 1 ? "commit" : "commits"}, ` +
    `${summary.commitsPerWeek} a week${since ? ` since ${since}` : ""}`
  );
}

/** The next range to request, or null when the visible range is already loaded. */
export function nextBlameRange(
  visible: { startLine: number; endLine: number },
  loaded: ReadonlySet<number>,
  requested: ReadonlySet<number>,
): { startLine: number; endLine: number } | null {
  let first: number | null = null;
  for (let line = visible.startLine; line <= visible.endLine; line += 1) {
    if (!loaded.has(line) && !requested.has(line)) {
      first = line;
      break;
    }
  }
  if (first === null) {
    return null;
  }
  // Load a screen above and below as well, bounded by the Host limit.
  const span = visible.endLine - visible.startLine + 1;
  const startLine = Math.max(1, Math.min(first, visible.startLine - span));
  return { startLine, endLine: Math.min(visible.endLine + span, startLine + GIT_BLAME_MAX_LINES - 1) };
}

export type BlameStatus =
  | { status: "off" }
  | { status: "loading" }
  | { status: "ready" }
  | { status: "unavailable"; message: string };

export function useCodeViewerBlame(params: {
  enabled: boolean;
  getBlame: ((request: GitBlameRequest) => Promise<GitBlameResult>) | null;
  workspacePath: string | null | undefined;
  workspaceIdentity?: string;
  path: string | null | undefined;
  /** Changes when the file content changes, which drops cached blame. */
  contentKey: string;
  visibleRange: { startLine: number; endLine: number } | null;
}) {
  const { enabled, getBlame, workspacePath, workspaceIdentity, path, contentKey, visibleRange } = params;
  const [lines, setLines] = useState<ReadonlyMap<number, GitBlameLine>>(() => new Map());
  const [status, setStatus] = useState<BlameStatus>({ status: "off" });
  const requestedRef = useRef(new Set<number>());
  const generationRef = useRef(0);

  useEffect(() => {
    generationRef.current += 1;
    requestedRef.current = new Set();
    setLines(new Map());
    setStatus(enabled ? { status: "loading" } : { status: "off" });
  }, [contentKey, enabled, path, workspacePath]);

  useEffect(() => {
    if (!enabled || !getBlame || !workspacePath || !path || !visibleRange) {
      return;
    }
    if (status.status === "unavailable") {
      // Failures are shown and never retried automatically.
      return;
    }
    const range = nextBlameRange(visibleRange, new Set(lines.keys()), requestedRef.current);
    if (!range) {
      return;
    }
    for (let line = range.startLine; line <= range.endLine; line += 1) {
      requestedRef.current.add(line);
    }
    const generation = generationRef.current;
    void getBlame({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      path,
      startLine: range.startLine,
      endLine: range.endLine,
    })
      .then((result) => {
        if (generation !== generationRef.current) return;
        if (result.status !== "ok") {
          setStatus({ status: "unavailable", message: result.message });
          return;
        }
        setLines((current) => {
          const next = new Map(current);
          for (const line of result.lines) next.set(line.line, line);
          return next;
        });
        setStatus({ status: "ready" });
      })
      .catch((error: unknown) => {
        if (generation !== generationRef.current) return;
        setStatus({ status: "unavailable", message: error instanceof Error ? error.message : String(error) });
      });
  }, [enabled, getBlame, lines, path, status.status, visibleRange, workspaceIdentity, workspacePath]);

  return useMemo(() => ({ lines, status }), [lines, status]);
}
