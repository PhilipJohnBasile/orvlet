// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Explicit `/clear` lineage-boundary guards across fork, merge-back, state-file handoff,
 * and scheduled fresh-context turns (specs/composer-and-thread-ergonomics.md §3.5.1, row 3301).
 *
 * Pure and browser-safe: zero I/O, zero side effects. Always enforces canonical workspace identity
 * (`workspaceIdentity?.trim() || workspacePath`) and never leaks pre-clear messages or secrets.
 */
import { resolveWorkspaceKey } from "@orvlet/shared";

export interface ClearBoundaryWorkspaceRef {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
}

export interface ClearBoundaryRunRecord {
  readonly runId?: string;
  readonly ordinal: number;
  readonly status: "queued" | "running" | "completed" | "failed" | "cancelled" | "cancelled_before_start";
  readonly freshContext?: boolean;
  readonly scheduledTaskId?: string;
  readonly cancelledBeforeStart?: boolean;
  readonly boundaryId?: string;
  readonly occurredAt?: number;
}

export interface ClearBoundaryMessageEntry {
  readonly id?: string;
  readonly ordinal?: number;
  readonly role?: "user" | "assistant" | "system" | "tool";
  readonly text?: string;
  readonly turnIndex?: number;
  readonly fileCount?: number;
  readonly scheduledTaskId?: string;
  readonly freshContext?: boolean;
  readonly clearMarker?: boolean;
  readonly marker?: {
    readonly type?: string;
    readonly strategy?: string;
    readonly status?: string;
    readonly reason?: string;
    readonly boundaryId?: string;
  };
  readonly boundaryId?: string;
  readonly occurredAt?: number;
}

export interface ResolvedClearBoundary {
  readonly index: number;
  readonly ordinal: number;
  readonly boundaryId?: string;
  readonly occurredAt?: number;
}

export interface PendingContextTransfer {
  readonly id: string;
  readonly kind: "fork" | "merge_back";
  readonly sourceThreadId: string;
  readonly targetThreadId: string;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly createdAt: number;
  readonly state: "pending" | "applied" | "superseded" | "cancelled";
}

export interface ClearTransferGuardInput {
  readonly threadId: string;
  readonly workspace: ClearBoundaryWorkspaceRef;
  readonly freshContext: boolean;
  readonly scheduledTaskId?: string;
  readonly pendingTransfers: readonly PendingContextTransfer[];
}

export type ClearTransferGuardDecision =
  | {
      readonly allowed: true;
      readonly supersedesForkTransferIds: readonly string[];
      readonly activeForkTransfer?: PendingContextTransfer;
      readonly activeMergeBackTransfer?: PendingContextTransfer;
      readonly supersededMergeBackTransferIds: readonly string[];
      readonly isolatedScheduledFresh: boolean;
    }
  | {
      readonly allowed: false;
      readonly code:
        | "multiple_merge_back_sources"
        | "pending_merge_back_requires_message"
        | "fresh_blocked_by_pending_transfer"
        | "workspace_identity_mismatch";
      readonly message: string;
    };

export interface ClearBoundarySliceResult<T extends ClearBoundaryMessageEntry> {
  readonly items: readonly T[];
  readonly boundary: ResolvedClearBoundary | null;
  readonly omittedBeforeBoundaryCount: number;
  readonly omittedScheduledFreshCount: number;
  readonly reason: "no-clear-boundary" | "sliced-after-clear" | "fresh-context-turn";
}

export interface ClearGuardedForkContext<T extends ClearBoundaryMessageEntry> {
  readonly workspaceKey: string;
  readonly sourceThreadId: string;
  readonly boundary: ResolvedClearBoundary | null;
  readonly items: readonly T[];
  readonly omittedBeforeBoundaryCount: number;
  readonly omittedScheduledFreshCount: number;
}

export interface ClearGuardedMergeBackResult<T extends ClearBoundaryMessageEntry> {
  readonly workspaceKey: string;
  readonly forkThreadId: string;
  readonly targetThreadId: string;
  readonly boundary: ResolvedClearBoundary | null;
  readonly items: readonly T[];
  readonly omittedBeforeBoundaryCount: number;
  readonly omittedScheduledFreshCount: number;
  readonly hasContent: boolean;
  readonly summaryMarkdown: string | null;
}

export function isScheduledFreshEntry(
  entry: Pick<ClearBoundaryMessageEntry, "freshContext" | "scheduledTaskId"> | Pick<ClearBoundaryRunRecord, "freshContext" | "scheduledTaskId">,
): boolean {
  return entry.freshContext === true && typeof entry.scheduledTaskId === "string" && entry.scheduledTaskId.trim().length > 0;
}

export function isRunCancelledBeforeStart(run: Pick<ClearBoundaryRunRecord, "status" | "cancelledBeforeStart">): boolean {
  return run.cancelledBeforeStart === true || run.status === "cancelled_before_start";
}

/** Ordinal of the latest started non-scheduled fresh-context / `/clear` run (0 when none exists). */
export function clearBoundaryOrdinalFromRuns(runs: readonly ClearBoundaryRunRecord[]): number {
  let boundary = 0;
  for (const run of runs) {
    if (run.freshContext === true && run.status !== "queued" && !isRunCancelledBeforeStart(run) && !isScheduledFreshEntry(run) && run.ordinal > boundary) {
      boundary = run.ordinal;
    }
  }
  return boundary;
}

/** True when a timeline/transcript entry marks an explicit completed `/clear` context boundary. */
export function isExplicitClearBoundaryEntry(entry: ClearBoundaryMessageEntry): boolean {
  if (isScheduledFreshEntry(entry)) return false;
  if (entry.clearMarker === true) return true;
  if (entry.marker) {
    const isClearStrategy = entry.marker.strategy === "clear" || entry.marker.reason === "strategy:clear";
    const isCompleted = entry.marker.status === undefined || entry.marker.status === "success" || entry.marker.status === "completed";
    if (isClearStrategy && isCompleted) return true;
  }
  return entry.freshContext === true && entry.scheduledTaskId === undefined;
}

/** Finds the latest effective `/clear` boundary across transcript entries (and optional run records). */
export function findLatestClearBoundary(
  entries: readonly ClearBoundaryMessageEntry[],
  runs?: readonly ClearBoundaryRunRecord[],
): ResolvedClearBoundary | null {
  let latest: ResolvedClearBoundary | null = null;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (!isExplicitClearBoundaryEntry(entry)) continue;
    const ordinal = typeof entry.ordinal === "number" && Number.isFinite(entry.ordinal) ? entry.ordinal : index + 1;
    const boundaryId = entry.boundaryId ?? entry.marker?.boundaryId;
    latest = { index, ordinal, ...(boundaryId ? { boundaryId } : {}), ...(entry.occurredAt !== undefined ? { occurredAt: entry.occurredAt } : {}) };
  }
  if (runs?.length) {
    const runOrdinal = clearBoundaryOrdinalFromRuns(runs);
    if (runOrdinal > (latest?.ordinal ?? 0)) {
      const matched = runs.findLast(
        (run) => run.ordinal === runOrdinal && run.freshContext === true && run.status !== "queued" && !isRunCancelledBeforeStart(run) && !isScheduledFreshEntry(run),
      );
      latest = {
        index: -1,
        ordinal: runOrdinal,
        ...(matched?.boundaryId ? { boundaryId: matched.boundaryId } : {}),
        ...(matched?.occurredAt !== undefined ? { occurredAt: matched.occurredAt } : {}),
      };
    }
  }
  return latest;
}

/** Slices transcript/turn entries strictly after the latest effective `/clear` boundary. */
export function sliceContextAfterClearBoundary<T extends ClearBoundaryMessageEntry>(
  entries: readonly T[],
  options?: { readonly runs?: readonly ClearBoundaryRunRecord[]; readonly freshContext?: boolean; readonly excludeScheduledFresh?: boolean },
): ClearBoundarySliceResult<T> {
  const boundary = findLatestClearBoundary(entries, options?.runs);
  if (options?.freshContext === true) {
    return { items: [], boundary, omittedBeforeBoundaryCount: entries.length, omittedScheduledFreshCount: 0, reason: "fresh-context-turn" };
  }
  const excludeScheduled = options?.excludeScheduledFresh !== false;
  const kept: T[] = [];
  let omittedBeforeBoundaryCount = 0;
  let omittedScheduledFreshCount = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (boundary !== null) {
      const beforeByIndex = boundary.index >= 0 && index <= boundary.index;
      const beforeByOrdinal = boundary.index < 0 && boundary.ordinal > 0 && (entry.ordinal !== undefined ? entry.ordinal < boundary.ordinal : true);
      if (beforeByIndex || beforeByOrdinal) {
        omittedBeforeBoundaryCount += 1;
        continue;
      }
    }
    if (excludeScheduled && isScheduledFreshEntry(entry)) {
      omittedScheduledFreshCount += 1;
      continue;
    }
    kept.push(entry);
  }
  return { items: kept, boundary, omittedBeforeBoundaryCount, omittedScheduledFreshCount, reason: boundary ? "sliced-after-clear" : "no-clear-boundary" };
}

/** Evaluates pending fork and merge-back context transfers when starting a turn or `/clear`. */
export function evaluateClearTransferGuard(input: ClearTransferGuardInput): ClearTransferGuardDecision {
  const threadWorkspaceKey = resolveWorkspaceKey(input.workspace);
  const pendingForTarget = input.pendingTransfers.filter((t) => t.state === "pending" && t.targetThreadId === input.threadId);
  for (const transfer of pendingForTarget) {
    const transferWorkspaceKey = resolveWorkspaceKey({ workspacePath: transfer.workspacePath, workspaceIdentity: transfer.workspaceIdentity });
    if (transferWorkspaceKey !== threadWorkspaceKey) {
      return { allowed: false, code: "workspace_identity_mismatch", message: `Context transfer ${transfer.id} belongs to workspace "${transferWorkspaceKey}", not "${threadWorkspaceKey}".` };
    }
  }
  const isScheduledFresh = input.freshContext && typeof input.scheduledTaskId === "string" && input.scheduledTaskId.trim().length > 0;
  const supersedesForkTransfer = input.freshContext && !isScheduledFresh;
  const pendingForks = pendingForTarget.filter((t) => t.kind === "fork").sort((a, b) => a.createdAt - b.createdAt);
  const pendingMergeBacks = pendingForTarget.filter((t) => t.kind === "merge_back").sort((a, b) => a.createdAt - b.createdAt);
  if (new Set(pendingMergeBacks.map((t) => t.sourceThreadId)).size > 1) {
    return { allowed: false, code: "multiple_merge_back_sources", message: `Thread ${input.threadId} has pending merge-back transfers from multiple forks.` };
  }
  const latestMergeBack = pendingMergeBacks.at(-1);
  const supersededMergeBackTransferIds = pendingMergeBacks.filter((t) => t.id !== latestMergeBack?.id).map((t) => t.id);
  const activeForkTransfer = supersedesForkTransfer ? undefined : pendingForks.at(-1);
  const supersedesForkTransferIds = supersedesForkTransfer ? pendingForks.map((t) => t.id) : [];

  if (input.freshContext && (activeForkTransfer !== undefined || latestMergeBack !== undefined)) {
    return latestMergeBack !== undefined
      ? { allowed: false, code: "pending_merge_back_requires_message", message: "Send a message without /clear to apply the merged context first." }
      : { allowed: false, code: "fresh_blocked_by_pending_transfer", message: "A fresh session can't start while a fork or merge is still being applied." };
  }
  return {
    allowed: true,
    supersedesForkTransferIds,
    ...(activeForkTransfer ? { activeForkTransfer } : {}),
    ...(latestMergeBack ? { activeMergeBackTransfer: latestMergeBack } : {}),
    supersededMergeBackTransferIds,
    isolatedScheduledFresh: isScheduledFresh,
  };
}

/** Prepares a fork's inherited context strictly after the source thread's latest `/clear` boundary. */
export function prepareForkContextAfterClear<T extends ClearBoundaryMessageEntry>(input: {
  readonly sourceThreadId: string;
  readonly sourceWorkspace: ClearBoundaryWorkspaceRef;
  readonly targetWorkspace?: ClearBoundaryWorkspaceRef;
  readonly entries: readonly T[];
  readonly runs?: readonly ClearBoundaryRunRecord[];
}): ClearGuardedForkContext<T> {
  const sourceKey = resolveWorkspaceKey(input.sourceWorkspace);
  if (input.targetWorkspace) {
    const targetKey = resolveWorkspaceKey(input.targetWorkspace);
    if (targetKey !== sourceKey) throw new Error(`Cannot fork context across workspace identities ("${sourceKey}" -> "${targetKey}").`);
  }
  const sliced = sliceContextAfterClearBoundary(input.entries, { ...(input.runs ? { runs: input.runs } : {}), excludeScheduledFresh: true });
  return {
    workspaceKey: sourceKey,
    sourceThreadId: input.sourceThreadId,
    boundary: sliced.boundary,
    items: sliced.items,
    omittedBeforeBoundaryCount: sliced.omittedBeforeBoundaryCount,
    omittedScheduledFreshCount: sliced.omittedScheduledFreshCount,
  };
}

/** Prepares a fork merge-back summary strictly after the fork's latest `/clear` boundary. */
export function prepareMergeBackSummaryAfterClear<T extends ClearBoundaryMessageEntry>(input: {
  readonly forkThreadId: string;
  readonly forkTitle: string;
  readonly targetThreadId: string;
  readonly forkWorkspace: ClearBoundaryWorkspaceRef;
  readonly targetWorkspace: ClearBoundaryWorkspaceRef;
  readonly entries: readonly T[];
  readonly runs?: readonly ClearBoundaryRunRecord[];
  readonly maxEntries?: number;
}): ClearGuardedMergeBackResult<T> {
  const forkKey = resolveWorkspaceKey(input.forkWorkspace);
  const targetKey = resolveWorkspaceKey(input.targetWorkspace);
  if (forkKey !== targetKey) throw new Error(`Cannot merge back across workspace identities ("${forkKey}" -> "${targetKey}").`);
  const sliced = sliceContextAfterClearBoundary(input.entries, { ...(input.runs ? { runs: input.runs } : {}), excludeScheduledFresh: true });
  const limit = Math.max(1, Math.min(input.maxEntries ?? 8, 32));
  const meaningful = sliced.items.filter((e) => typeof e.text === "string" && e.text.trim().length > 0).slice(-limit);
  if (meaningful.length === 0) {
    return {
      workspaceKey: targetKey,
      forkThreadId: input.forkThreadId,
      targetThreadId: input.targetThreadId,
      boundary: sliced.boundary,
      items: [],
      omittedBeforeBoundaryCount: sliced.omittedBeforeBoundaryCount,
      omittedScheduledFreshCount: sliced.omittedScheduledFreshCount,
      hasContent: false,
      summaryMarkdown: null,
    };
  }
  const safeTitle = input.forkTitle.trim().replace(/\s+/gu, " ").slice(0, 80);
  const lines = [
    `Merged back from the fork${safeTitle ? ` "${safeTitle}"` : ""}:`,
    "",
    ...meaningful.map((entry, idx) => {
      const label = entry.turnIndex !== undefined ? `Turn ${entry.turnIndex}` : entry.role === "assistant" ? "Assistant" : `Entry ${idx + 1}`;
      const body = (entry.text ?? "").trim().slice(0, 2_000).split("\n").map((line) => `> ${line}`).join("\n");
      const files = typeof entry.fileCount === "number" && entry.fileCount > 0 ? `\n> ${entry.fileCount} file${entry.fileCount === 1 ? "" : "s"} changed` : "";
      return `> **${label}:**\n${body}${files}`;
    }),
  ];
  return {
    workspaceKey: targetKey,
    forkThreadId: input.forkThreadId,
    targetThreadId: input.targetThreadId,
    boundary: sliced.boundary,
    items: meaningful,
    omittedBeforeBoundaryCount: sliced.omittedBeforeBoundaryCount,
    omittedScheduledFreshCount: sliced.omittedScheduledFreshCount,
    hasContent: true,
    summaryMarkdown: lines.join("\n"),
  };
}

/** Prepares context for a scheduled fresh-session turn (`freshContext: true`), enforcing zero prior leakage. */
export function prepareScheduledFreshTurnContext<T extends ClearBoundaryMessageEntry>(input: {
  readonly threadId: string;
  readonly scheduledTaskId: string;
  readonly workspace: ClearBoundaryWorkspaceRef;
  readonly entries: readonly T[];
  readonly runs?: readonly ClearBoundaryRunRecord[];
  readonly pendingTransfers?: readonly PendingContextTransfer[];
}):
  | { readonly allowed: true; readonly items: readonly []; readonly preservedThreadBoundaryOrdinal: number; readonly omittedPriorCount: number }
  | { readonly allowed: false; readonly code: string; readonly message: string } {
  const guard = evaluateClearTransferGuard({
    threadId: input.threadId,
    workspace: input.workspace,
    freshContext: true,
    scheduledTaskId: input.scheduledTaskId,
    pendingTransfers: input.pendingTransfers ?? [],
  });
  if (!guard.allowed) return { allowed: false, code: guard.code, message: guard.message };
  const sliced = sliceContextAfterClearBoundary(input.entries, { ...(input.runs ? { runs: input.runs } : {}), freshContext: true });
  return { allowed: true, items: [], preservedThreadBoundaryOrdinal: sliced.boundary?.ordinal ?? 0, omittedPriorCount: sliced.omittedBeforeBoundaryCount };
}
