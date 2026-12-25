// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// "Keep both" for a selected change in a compare view (specs/review-and-diff.md, "Keep both", row 2425): the
// result contains the original (removed) text followed by the proposed (added) text; context is kept as is.
import type { GitDiffHunk } from "@orvlet/shared";

type HunkLines = Pick<GitDiffHunk, "lines">;

/** Result lines for one hunk after Keep both: context, then the original, then the proposed text per change run. */
export function keepBothLines(hunk: HunkLines): string[] {
  const out: string[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const flush = () => {
    out.push(...removed, ...added);
    removed = [];
    added = [];
  };
  for (const line of hunk.lines) {
    if (line.kind === "remove") removed.push(line.text);
    else if (line.kind === "add") added.push(line.text);
    else {
      flush();
      out.push(line.text);
    }
  }
  flush();
  return out;
}
