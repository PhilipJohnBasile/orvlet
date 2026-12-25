// The configurable status line (specs/tui.md, "Status line"): which items are drawn in the
// composer's status row, in order, and how they are shortened to fit. Pure.
import type { TuiStatusLineItem } from "./app-preferences.js";
import type { TuiSessionCost } from "./app-session-cost.js";
import { formatTuiSessionCost } from "./app-session-cost.js";
import { formatTuiThroughput, type TuiThroughput } from "./app-throughput.js";
import { displayWidth, truncateDisplay } from "./app-terminal-width.js";
import type { TuiGitStatus } from "@orvlet/contracts";

export interface TuiStatusLineData {
  model: string;
  effort: string;
  mode?: string;
  contextUsed?: number;
  contextWindow?: number;
  cost: TuiSessionCost;
  branch?: string;
  /** Fresh Git facts for `branch`, `changes` and `pr` (specs/tui.md); `branch` above is the startup snapshot. */
  git?: TuiGitStatus;
  throughput?: TuiThroughput;
}

/** How a segment is coloured: a role in the active theme, never a fixed colour. */
export type TuiStatusTone = "success" | "danger" | "warning" | "accent" | "muted";

export interface TuiStatusLineSegment {
  item: TuiStatusLineItem;
  text: string;
  tone?: TuiStatusTone;
}

const MODE_LABELS: Record<string, string> = {
  build: "Ask before changes",
  edit: "Edit",
  plan: "Plan",
  yolo: "Full access",
  auto: "Auto",
};
const SEPARATOR = " | ";

function compactTokens(value: number): string {
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/u, "")}K`;
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/u, "")}M`;
}

function segmentText(item: TuiStatusLineItem, data: TuiStatusLineData): string | undefined {
  switch (item) {
    case "model":
      return data.model || undefined;
    case "effort":
      return data.effort.trim() || "-";
    case "mode":
      return data.mode ? (MODE_LABELS[data.mode] ?? data.mode) : undefined;
    case "context": {
      const used = data.contextUsed;
      if (used === undefined || !Number.isFinite(used) || used < 0) return undefined;
      const window = data.contextWindow;
      return window && window > 0
        ? `ctx ${compactTokens(used)} (${Math.round((used / window) * 100)}%)`
        : `ctx ${compactTokens(used)}`;
    }
    case "cost":
      return formatTuiSessionCost(data.cost);
    case "branch":
      return data.git?.branch?.trim() || data.branch?.trim() || undefined;
    case "changes":
      return formatChanges(data.git?.changes);
    case "pr":
      return formatPullRequest(data.git?.pullRequest);
    case "speed":
      return data.throughput ? formatTuiThroughput(data.throughput) : undefined;
  }
}

/** `3 files +42 -7`; nothing when the checkout matches its base. */
export function formatChanges(changes: TuiGitStatus["changes"]): string | undefined {
  if (!changes || (changes.files === 0 && changes.added === 0 && changes.removed === 0)) return undefined;
  return `${changes.files} ${changes.files === 1 ? "file" : "files"} +${changes.added} -${changes.removed}`;
}

/** `PR #12 open, checks passing`; a draft, merged or closed pull request says so. */
export function formatPullRequest(pullRequest: TuiGitStatus["pullRequest"]): string | undefined {
  if (!pullRequest) return undefined;
  const parts = [`PR #${pullRequest.number} ${pullRequest.state}`];
  if (pullRequest.state === "open" || pullRequest.state === "draft") {
    if (pullRequest.checks) parts.push(`checks ${pullRequest.checks}`);
    if (pullRequest.review === "approved") parts.push("approved");
    else if (pullRequest.review === "changes-requested") parts.push("changes requested");
  }
  return parts.join(", ");
}

function pullRequestTone(pullRequest: NonNullable<TuiGitStatus["pullRequest"]>): TuiStatusTone {
  if (pullRequest.checks === "failing" || pullRequest.review === "changes-requested" || pullRequest.state === "closed") return "danger";
  if (pullRequest.state === "merged") return "accent";
  if (pullRequest.checks === "pending" || pullRequest.state === "draft") return "warning";
  if (pullRequest.checks === "passing" || pullRequest.review === "approved") return "success";
  return "muted";
}

function segmentTone(item: TuiStatusLineItem, data: TuiStatusLineData): TuiStatusTone | undefined {
  if (item === "pr" && data.git?.pullRequest) return pullRequestTone(data.git.pullRequest);
  // Added and removed lines read as one value; the sign decides: clean is muted, a change is the accent.
  if (item === "changes") return "accent";
  return undefined;
}

export function tuiStatusLineSegments(
  items: readonly TuiStatusLineItem[],
  data: TuiStatusLineData,
): TuiStatusLineSegment[] {
  const segments: TuiStatusLineSegment[] = [];
  for (const item of items) {
    const text = segmentText(item, data);
    if (!text) continue;
    const tone = segmentTone(item, data);
    segments.push({ item, text, ...(tone ? { tone } : {}) });
  }
  return segments;
}

/** Fits the segments into `width`: the last ones are shortened first, then dropped; never wrapped. */
export function fitTuiStatusLine(segments: readonly TuiStatusLineSegment[], width: number): TuiStatusLineSegment[] {
  const fitted = [...segments];
  const total = () =>
    fitted.reduce((sum, segment) => sum + displayWidth(segment.text), 0) + SEPARATOR.length * Math.max(0, fitted.length - 1);
  while (fitted.length > 0 && total() > width) {
    const last = fitted[fitted.length - 1] as TuiStatusLineSegment;
    const overflow = total() - width;
    const room = displayWidth(last.text) - overflow;
    if (room >= 4) {
      fitted[fitted.length - 1] = { ...last, text: truncateDisplay(last.text, room) };
    } else {
      fitted.pop();
    }
  }
  return fitted;
}

export const TUI_STATUS_LINE_SEPARATOR = SEPARATOR;
