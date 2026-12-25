// "Keep both" for a change in the Review pane (specs/review-and-diff.md, "Keep both", row 2425): the working file keeps the proposed
// (added) lines and gets the original (removed) lines back above them. Built as a patch against the working file so git apply
// checks that the file still matches the hunk before anything is written.
import type { GitDiffHunk } from "@orvlet/shared";

export interface KeepBothPatch {
  patch: string;
  /** Original lines put back. */
  restoredLineCount: number;
}

/** Null when a hunk has no removed lines (nothing to keep). */
export function buildKeepBothPatch(repoPath: string, hunks: readonly GitDiffHunk[]): KeepBothPatch | null {
  const quoted = repoPath.replace(/[\\"]/gu, "\\$&");
  const header = [`diff --git "a/${quoted}" "b/${quoted}"`, `--- "a/${quoted}"`, `+++ "b/${quoted}"`];
  const body: string[] = [];
  let delta = 0;
  let restored = 0;
  for (const hunk of [...hunks].sort((left, right) => left.newStart - right.newStart)) {
    const lines: string[] = [];
    let before = 0;
    let after = 0;
    let removedRun: string[] = [];
    let addedRun: string[] = [];
    const flush = () => {
      for (const text of removedRun) {
        lines.push(`+${text}`);
        after += 1;
        restored += 1;
      }
      for (const text of addedRun) {
        lines.push(` ${text}`);
        before += 1;
        after += 1;
      }
      removedRun = [];
      addedRun = [];
    };
    for (const line of hunk.lines) {
      if (line.kind === "remove") removedRun.push(line.text);
      else if (line.kind === "add") addedRun.push(line.text);
      else {
        flush();
        lines.push(` ${line.text}`);
        before += 1;
        after += 1;
      }
    }
    flush();
    if (lines.every((line) => line.startsWith(" "))) continue;
    body.push(`@@ -${hunk.newStart},${before} +${hunk.newStart + delta},${after} @@`, ...lines);
    delta += after - before;
  }
  return body.length === 0 ? null : { patch: `${[...header, ...body].join("\n")}\n`, restoredLineCount: restored };
}
