// Review changes (specs/change-review.md): pure helpers for the renderer — collecting the patches
// to review within the limits, anchoring findings to diff lines, staleness by fingerprint, the Fix
// steer and the status text.
import {
  CHANGE_REVIEW_MAX_FILE_PATCH_CHARS,
  CHANGE_REVIEW_MAX_FILES,
  CHANGE_REVIEW_MAX_TOTAL_PATCH_CHARS,
  type ChangeReviewFile,
  type ChangeReviewFinding,
  type ChangeReviewProgressPhase,
  type ChangeReviewSeverity,
} from "@orvlet/shared/change-review";
import { parseGitFilePatch, type GitChangeSourceId, type GitDiffResult } from "@orvlet/shared";
import type { DiffLineComment } from "@/lib/diffLineText.js";

export type ChangeReviewSourceId = Extract<GitChangeSourceId, "unstaged" | "staged" | "branch">;

export function isChangeReviewSource(sourceId: GitChangeSourceId): sourceId is ChangeReviewSourceId {
  return sourceId === "unstaged" || sourceId === "staged" || sourceId === "branch";
}

export function describeChangeReviewSource(sourceId: ChangeReviewSourceId, branchLabel?: string | null): string {
  if (sourceId === "unstaged") return "unstaged changes";
  if (sourceId === "staged") return "staged changes";
  return branchLabel ? `changes on branch ${branchLabel}` : "changes on this branch";
}

/** Renderer key of one review: `workspaceIdentity?.trim() || workspacePath` plus the source. */
export function getChangeReviewKey(params: {
  workspacePath: string;
  workspaceIdentity?: string | null;
  sourceId: ChangeReviewSourceId;
}): string {
  return `${params.workspaceIdentity?.trim() || params.workspacePath}\u0000${params.sourceId}`;
}

export interface ChangeReviewCandidate {
  /** The pane's path key for the change (used for getDiff and the card). */
  changePath: string;
  /** Workspace-relative path shown to the reviewer and in findings. */
  displayPath: string;
  kind: string;
  diff: Pick<GitDiffResult, "availability" | "patch" | "beforeContent" | "afterContent"> | null;
}

export interface CollectedChangeReviewFile extends ChangeReviewFile {
  changePath: string;
}

export interface ChangeReviewCollection {
  files: CollectedChangeReviewFile[];
  skipped: Array<{ path: string; reason: string }>;
}

/** A patch for a new file that the pane shows from its contents only. */
function synthesizeAddedFilePatch(path: string, contents: string): string {
  const lines = contents.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return [
    `--- /dev/null`,
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ].join("\n");
}

/** Patches to review, in the pane's order, within the file and size limits. */
export function collectChangeReviewFiles(candidates: readonly ChangeReviewCandidate[]): ChangeReviewCollection {
  const files: CollectedChangeReviewFile[] = [];
  const skipped: ChangeReviewCollection["skipped"] = [];
  let total = 0;
  for (const candidate of candidates) {
    const path = candidate.displayPath || candidate.changePath;
    const diff = candidate.diff;
    if (candidate.kind === "deleted") {
      skipped.push({ path, reason: "deleted" });
      continue;
    }
    if (!diff || diff.availability !== "patch") {
      skipped.push({
        path,
        reason: diff?.availability === "binary" ? "binary" : diff?.availability === "truncated" ? "too large" : "no diff",
      });
      continue;
    }
    let patch = diff.patch;
    if (!patch && diff.afterContent !== null && !diff.beforeContent) {
      patch = synthesizeAddedFilePatch(path, diff.afterContent);
    }
    if (!patch) {
      skipped.push({ path, reason: "no diff" });
      continue;
    }
    if (files.length >= CHANGE_REVIEW_MAX_FILES) {
      skipped.push({ path, reason: "file limit" });
      continue;
    }
    const clipped =
      patch.length > CHANGE_REVIEW_MAX_FILE_PATCH_CHARS
        ? `${patch.slice(0, CHANGE_REVIEW_MAX_FILE_PATCH_CHARS)}\n[… the rest of this file's diff was cut]`
        : patch;
    if (total + clipped.length > CHANGE_REVIEW_MAX_TOTAL_PATCH_CHARS) {
      skipped.push({ path, reason: "size limit" });
      continue;
    }
    total += clipped.length;
    files.push({ path, patch: clipped, changePath: candidate.changePath });
  }
  return { files, skipped };
}

/** New-side line numbers (added or context) that the patch shows. */
export function getPatchNewSideLines(patch: string): Set<number> {
  const lines = new Set<number>();
  const parsed = parseGitFilePatch(patch);
  for (const hunk of parsed?.hunks ?? []) {
    let newLine = hunk.newStart;
    for (const line of hunk.lines) {
      if (line.kind === "remove") continue;
      lines.add(newLine);
      newLine += 1;
    }
  }
  return lines;
}

export interface ReviewedFileRecord {
  changePath: string;
  displayPath: string;
  /** Fingerprint of the file's diff when it was reviewed (getReviewDiffFingerprint). */
  fingerprint: string;
  patch: string;
}

export interface AnchoredChangeReviewFinding extends ChangeReviewFinding {
  id: string;
  changePath: string;
  /** False: shown above the file's diff ("Outside the changed lines"). */
  anchored: boolean;
}

function normalizeFindingPath(path: string): string {
  return path.trim().replace(/\\/gu, "/").replace(/^\.\/+/u, "").replace(/^[ab]\//u, "");
}

/** Anchors findings to the reviewed files; findings for other paths are dropped and counted. */
export function anchorChangeReviewFindings(
  findings: readonly ChangeReviewFinding[],
  reviewed: readonly ReviewedFileRecord[],
): { findings: AnchoredChangeReviewFinding[]; droppedCount: number } {
  const byPath = new Map<string, { record: ReviewedFileRecord; lines: Set<number> }>();
  for (const record of reviewed) {
    const entry = { record, lines: getPatchNewSideLines(record.patch) };
    byPath.set(normalizeFindingPath(record.displayPath), entry);
    byPath.set(normalizeFindingPath(record.changePath), entry);
  }
  const anchored: AnchoredChangeReviewFinding[] = [];
  let droppedCount = 0;
  findings.forEach((finding, index) => {
    const match = byPath.get(normalizeFindingPath(finding.path));
    if (!match) {
      droppedCount += 1;
      return;
    }
    const startLine = Math.min(finding.startLine, finding.endLine);
    const endLine = Math.max(finding.startLine, finding.endLine);
    anchored.push({
      ...finding,
      path: match.record.displayPath,
      startLine,
      endLine,
      id: `finding-${index}`,
      changePath: match.record.changePath,
      anchored: match.lines.has(endLine),
    });
  });
  return { findings: anchored, droppedCount };
}

/** The code the finding points at, from the reviewed patch (new side), for the Fix steer. */
export function extractFindingCode(patch: string, startLine: number, endLine: number): string {
  const parsed = parseGitFilePatch(patch);
  const out: string[] = [];
  for (const hunk of parsed?.hunks ?? []) {
    let newLine = hunk.newStart;
    for (const line of hunk.lines) {
      if (line.kind === "remove") continue;
      if (newLine >= startLine && newLine <= endLine) out.push(line.text);
      newLine += 1;
    }
  }
  return out.join("\n");
}

/** The anchored comment the Fix button sends through the diff comment steer. */
export function buildChangeReviewFixComment(
  finding: Pick<ChangeReviewFinding, "severity" | "title" | "body" | "startLine" | "endLine">,
  patch: string,
): DiffLineComment {
  const body = finding.body.trim();
  return {
    range: { start: finding.startLine, end: finding.endLine, side: "additions" },
    code: extractFindingCode(patch, finding.startLine, finding.endLine),
    comment: `Fix this review finding (${finding.severity}): ${finding.title}${body ? `\n\n${body}` : ""}`,
  };
}

export function describeChangeReviewPhase(
  phase: "collecting" | ChangeReviewProgressPhase,
  detail?: string,
): string {
  if (phase === "collecting") return "collecting changes";
  if (phase === "reading") return detail ? `reading ${detail.replace(/^(Read|Grep|Glob|lsp_\w+)\s+/u, "")}` : "reading the code";
  if (phase === "finishing") return "checking findings";
  return "waiting for the model";
}

/**
 * One line about the repository review rules of a review (specs/change-review.md, "Repository
 * review rules"), or null when the agent did not report them.
 */
export function describeChangeReviewRules(
  rules: { status: "applied" | "none" | "untrusted" | "unavailable"; rules: readonly unknown[]; sources: readonly string[]; droppedCount: number } | null | undefined,
): string | null {
  if (!rules) return null;
  if (rules.status === "untrusted") return "Review rules: none — this folder is not trusted, so its AGENTS.md files add no rules";
  if (rules.status === "unavailable") return "Review rules: none — the AGENTS.md files could not be read";
  if (rules.status === "none") return "Review rules: none — no AGENTS.md file has a Review rules section";
  const count = rules.rules.length;
  const dropped = rules.droppedCount > 0 ? ` (${rules.droppedCount} left out by the limits)` : "";
  return `Review rules: ${count} ${count === 1 ? "rule" : "rules"} applied from ${rules.sources.join(", ")}${dropped}`;
}

export function formatChangeReviewSummary(count: number): string {
  return `Review complete — ${count} ${count === 1 ? "issue" : "issues"} found`;
}

export function formatChangeReviewUsage(
  usage: { totalTokens: number } | null | undefined,
  costUsd: number | undefined,
): string | null {
  if (!usage || usage.totalTokens <= 0) return null;
  const tokens = `${Math.round(usage.totalTokens).toLocaleString("en-US")} tokens`;
  if (costUsd === undefined) return tokens;
  const cost = costUsd < 0.01 ? "<$0.01" : `$${costUsd.toFixed(2)}`;
  return `${tokens} · ${cost}`;
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
}

export const CHANGE_REVIEW_SEVERITY_LABEL: Record<ChangeReviewSeverity, string> = {
  high: "High",
  medium: "Medium",
  low: "Low",
};
