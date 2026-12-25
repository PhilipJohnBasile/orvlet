import type { OrvletMessageWithParts } from "@orvlet/shared";
import { isExplicitClearBoundaryEntry } from "@orvlet/services/context-transfer/clearLineageBoundary";
import { buildBranchMergeMarkdown, type BranchTreeNode } from "./branchTreeModel.js";

// Branch diff (specs/conversation-branch-diff.md): a conversation as a list of visible entries and
// the alignment of two such lists. Pure.

export interface TranscriptEntry {
  role: "user" | "assistant" | "tool";
  text: string;
}

function hiddenMessage(message: OrvletMessageWithParts): boolean {
  const info = message.info as {
    synthetic?: boolean;
    visibility?: string;
    semantics?: { uiVisibility?: string; transcriptVisibility?: string };
  };
  if (info.semantics?.uiVisibility === "hidden" || info.semantics?.transcriptVisibility === "hidden") return true;
  if (info.visibility === "model-only") return true;
  return info.synthetic === true && message.info.role === "user";
}

/** The visible entries of a conversation in order. */
export function transcriptEntries(messages: readonly OrvletMessageWithParts[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const message of messages) {
    if (hiddenMessage(message)) continue;
    const texts: string[] = [];
    const tools: TranscriptEntry[] = [];
    for (const part of message.parts) {
      if (part.type === "text" && !part.synthetic && !part.ignored && part.text.trim()) texts.push(part.text.trim());
      if (part.type === "tool") tools.push({ role: "tool", text: `Tool ${part.tool}: ${part.state.status}` });
    }
    const role = message.info.role;
    if (texts.length > 0) entries.push({ role, text: texts.join("\n\n") });
    entries.push(...tools);
  }
  return entries;
}

function completedClear(message: OrvletMessageWithParts): boolean {
  return message.parts.some((part) => {
    if (part.type === "timeline" && part.timelineType === "context_compaction") {
      return typeof part.status === "string" && typeof part.reason === "string"
        && isExplicitClearBoundaryEntry({ marker: { reason: part.reason, status: part.status } });
    }
    if (part.type !== "compaction") return false;
    const status = part.metadata?.["timelineStatus"];
    return typeof status === "string" && typeof part.reason === "string"
      && isExplicitClearBoundaryEntry({ marker: { reason: part.reason, status } });
  });
}

function startsScheduledTurn(message: OrvletMessageWithParts): boolean {
  if (message.info.role !== "user" || message.info.semantics?.kind !== "compact_summary") return false;
  return message.parts.some((part) => part.type === "compaction" && part.reason === "scheduled:fresh");
}

/** Merge-back has a narrower source than the read-only branch comparison. Keep the parent's
 * full transcript for matching replies the fork inherited before a later parent clear. */
export function branchMergeMarkdown(
  branch: Pick<BranchTreeNode, "title" | "turns">,
  parent: readonly OrvletMessageWithParts[],
  fork: readonly OrvletMessageWithParts[],
): string | null {
  const cut = fork.findLastIndex(completedClear);
  const eligible: OrvletMessageWithParts[] = [];
  const scheduledPrompts = new Set<string>();
  let scheduled: "awaiting" | "running" | undefined;
  let omitTitle = cut >= 0;
  for (let i = cut + 1; i < fork.length; i++) {
    const message = fork[i]!;
    if (startsScheduledTurn(message)) {
      scheduled = "awaiting";
      omitTitle = true;
      continue;
    }
    if (hiddenMessage(message)) continue;
    if (message.info.role === "user") {
      scheduled = scheduled === "awaiting" ? "running" : undefined;
      if (scheduled) scheduledPrompts.add(message.info.messageId);
    } else if (scheduledPrompts.has(message.info.parentMessageId)) continue;
    if (!scheduled) eligible.push(message);
  }
  const difference = diffBranches(transcriptEntries(parent), transcriptEntries(eligible));
  const results = difference.rows.flatMap(row => row.kind === "changed" && row.right ? [row.right] : []);
  // A generated title can itself quote the original prompt. Never fall back to the checkpoint previews.
  return buildBranchMergeMarkdown(omitTitle ? { ...branch, title: "Selected branch" } : branch, results);
}

export type BranchDiffRow =
  | { kind: "shared"; entry: TranscriptEntry }
  | { kind: "changed"; left: TranscriptEntry | null; right: TranscriptEntry | null };

export interface BranchDiff {
  /** Shared entries before the first difference (the history up to the fork point). */
  sharedPrefix: TranscriptEntry[];
  /** Everything after it: shared entries and paired divergent runs. */
  rows: BranchDiffRow[];
  shared: number;
  leftOnly: number;
  rightOnly: number;
  /**
   * False when the differing middle was too long to align (more than `BRANCH_DIFF_MAX_CELLS`
   * comparisons): it is then shown as one changed run, left against right, without matching.
   */
  aligned: boolean;
}

/** The largest alignment table the renderer builds (entries left × entries right of the middle). */
export const BRANCH_DIFF_MAX_CELLS = 250_000;

const same = (left: TranscriptEntry, right: TranscriptEntry) => left.role === right.role && left.text === right.text;

type SequenceItem = { kind: "shared" | "left" | "right"; entry: TranscriptEntry };

/** Longest-common-subsequence alignment of two lists, in one flat table of `left × right` cells. */
function alignMiddle(left: readonly TranscriptEntry[], right: readonly TranscriptEntry[]): SequenceItem[] {
  const rowsCount = left.length;
  const width = right.length + 1;
  // lengths[i * width + j]: LCS of left[i..] and right[j..].
  const lengths = new Uint32Array((rowsCount + 1) * width);
  for (let i = rowsCount - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      lengths[i * width + j] = same(left[i]!, right[j]!)
        ? lengths[(i + 1) * width + j + 1]! + 1
        : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    }
  }
  const sequence: SequenceItem[] = [];
  let i = 0;
  let j = 0;
  while (i < rowsCount && j < right.length) {
    if (same(left[i]!, right[j]!)) {
      sequence.push({ kind: "shared", entry: left[i]! });
      i += 1;
      j += 1;
    } else if (lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!) {
      sequence.push({ kind: "left", entry: left[i]! });
      i += 1;
    } else {
      sequence.push({ kind: "right", entry: right[j]! });
      j += 1;
    }
  }
  for (; i < rowsCount; i += 1) sequence.push({ kind: "left", entry: left[i]! });
  for (; j < right.length; j += 1) sequence.push({ kind: "right", entry: right[j]! });
  return sequence;
}

/**
 * Aligns two conversations with a longest common subsequence on (role, text). The common start
 * and end are matched first without a table; only the differing middle is aligned, and only when
 * it is at most `BRANCH_DIFF_MAX_CELLS` comparisons.
 */
export function diffBranches(left: readonly TranscriptEntry[], right: readonly TranscriptEntry[]): BranchDiff {
  let head = 0;
  while (head < left.length && head < right.length && same(left[head]!, right[head]!)) head += 1;
  let tail = 0;
  while (
    tail < left.length - head &&
    tail < right.length - head &&
    same(left[left.length - 1 - tail]!, right[right.length - 1 - tail]!)
  ) {
    tail += 1;
  }
  const middleLeft = left.slice(head, left.length - tail);
  const middleRight = right.slice(head, right.length - tail);
  const aligned = middleLeft.length * middleRight.length <= BRANCH_DIFF_MAX_CELLS;
  const middle: SequenceItem[] = aligned
    ? alignMiddle(middleLeft, middleRight)
    : [
        ...middleLeft.map((entry): SequenceItem => ({ kind: "left", entry })),
        ...middleRight.map((entry): SequenceItem => ({ kind: "right", entry })),
      ];
  const sequence: SequenceItem[] = [
    ...left.slice(0, head).map((entry): SequenceItem => ({ kind: "shared", entry })),
    ...middle,
    ...left.slice(left.length - tail).map((entry): SequenceItem => ({ kind: "shared", entry })),
  ];

  let prefixEnd = 0;
  while (prefixEnd < sequence.length && sequence[prefixEnd]!.kind === "shared") prefixEnd += 1;
  const sharedPrefix = sequence.slice(0, prefixEnd).map((item) => item.entry);
  const rows: BranchDiffRow[] = [];
  let pendingLeft: TranscriptEntry[] = [];
  let pendingRight: TranscriptEntry[] = [];
  const flush = () => {
    const count = Math.max(pendingLeft.length, pendingRight.length);
    for (let index = 0; index < count; index += 1) {
      rows.push({ kind: "changed", left: pendingLeft[index] ?? null, right: pendingRight[index] ?? null });
    }
    pendingLeft = [];
    pendingRight = [];
  };
  for (const item of sequence.slice(prefixEnd)) {
    if (item.kind === "shared") {
      flush();
      rows.push({ kind: "shared", entry: item.entry });
    } else if (item.kind === "left") pendingLeft.push(item.entry);
    else pendingRight.push(item.entry);
  }
  flush();
  return {
    sharedPrefix,
    rows,
    shared: sequence.filter((item) => item.kind === "shared").length,
    leftOnly: sequence.filter((item) => item.kind === "left").length,
    rightOnly: sequence.filter((item) => item.kind === "right").length,
    aligned,
  };
}

export function entryRoleLabel(entry: TranscriptEntry): string {
  return entry.role === "user" ? "You" : entry.role === "assistant" ? "Assistant" : "Tool";
}
