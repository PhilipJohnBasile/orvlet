export type PullRequestReviewSide = "LEFT" | "RIGHT";

export interface PullRequestReviewDiffFile {
  path: string;
  patch: string | null;
}

export interface PullRequestReviewDiffLine {
  line: number;
  side: PullRequestReviewSide;
  kind: "added" | "removed" | "context";
  content: string;
}

/** Returns only lines GitHub supplied inside unified-diff hunks. */
export function parsePullRequestReviewDiff(patch: string | null): PullRequestReviewDiffLine[] {
  if (!patch) return [];

  const lines: PullRequestReviewDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const rawLine of patch.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith("\\") || line.length === 0) continue;

    const marker = line[0];
    const content = line.slice(1);
    if (marker === " ") {
      if (newLine > 0) lines.push({ line: newLine, side: "RIGHT", kind: "context", content });
      oldLine += 1;
      newLine += 1;
    } else if (marker === "+") {
      if (newLine > 0) lines.push({ line: newLine, side: "RIGHT", kind: "added", content });
      newLine += 1;
    } else if (marker === "-") {
      if (oldLine > 0) lines.push({ line: oldLine, side: "LEFT", kind: "removed", content });
      oldLine += 1;
    }
  }

  return lines;
}

export function pullRequestReviewDraftKey(path: string, line: number, side: PullRequestReviewSide): string {
  return JSON.stringify([path, line, side]);
}
