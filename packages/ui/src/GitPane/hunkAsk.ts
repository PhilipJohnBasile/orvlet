// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// "Ask agent" on a hunk (specs/review-and-diff.md, "Keep triage"): the message quotes the file, the hunk header
// and its removed and added lines, followed by the user's question. It is sent to the pane's task through the
// same steer path as diff comments (`sendSteerTextToTask`).
import type { GitDiffHunk } from "@orvlet/shared";

export function formatHunkHeader(hunk: Pick<GitDiffHunk, "oldStart" | "oldLines" | "newStart" | "newLines" | "section">): string {
  const tail = hunk.section ? ` ${hunk.section}` : "";
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${tail}`;
}

export function buildHunkAskMessage(input: { path: string; hunk: GitDiffHunk; question: string }): string {
  const body = input.hunk.lines
    .filter((line) => line.kind !== "context")
    .map((line) => `${line.kind === "add" ? "+" : "-"}${line.text}`)
    .join("\n");
  return [
    `Question about a change in ${input.path}:`,
    "",
    "```diff",
    formatHunkHeader(input.hunk),
    body,
    "```",
    "",
    input.question.trim(),
  ].join("\n");
}
