// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Complete tool-call/result compaction boundary alignment (`specs/qwen-execution-hardening.md` §14):
// prevents a compaction split from severing an assistant tool_calls turn from its matching
// role="tool" result messages.

import { isRuntimeAttachmentEntry, type RuntimeMessageEntry } from "../agent/message-history.js";

export interface AlignedCompactionSplit {
  readonly entriesForSummary: RuntimeMessageEntry[];
  readonly preservedEntries: RuntimeMessageEntry[];
  readonly adjustedCount: number;
}

function collectToolCallIdsFromEntry(entry: RuntimeMessageEntry): string[] {
  if (isRuntimeAttachmentEntry(entry) || entry.message.role !== "assistant") return [];
  const ids: string[] = [];
  for (const call of entry.message.toolCalls ?? []) {
    if (call.id) ids.push(call.id);
  }
  return ids;
}

function toolResultCallId(entry: RuntimeMessageEntry): string | undefined {
  if (isRuntimeAttachmentEntry(entry)) return undefined;
  if (entry.message.role === "tool" && typeof entry.message.toolCallId === "string" && entry.message.toolCallId) {
    return entry.message.toolCallId;
  }
  return undefined;
}

/**
 * Aligns a compaction split `(entriesForSummary, preservedEntries)` so neither side starts with
 * an orphaned `role: "tool"` result nor ends with an assistant `toolCalls` message whose matching
 * `role: "tool"` results were placed on the other side of the seam.
 */
export function alignCompactionBoundaryToCompleteToolTurns(
  entriesForSummary: readonly RuntimeMessageEntry[],
  preservedEntries: readonly RuntimeMessageEntry[],
): AlignedCompactionSplit {
  if (entriesForSummary.length === 0 || preservedEntries.length === 0) {
    return {
      entriesForSummary: [...entriesForSummary],
      preservedEntries: [...preservedEntries],
      adjustedCount: 0,
    };
  }

  const summary = [...entriesForSummary];
  const preserved = [...preservedEntries];
  let adjustedCount = 0;

  // Iterate until seam has zero cross-boundary toolCallId dependencies.
  for (let guard = 0; guard < summary.length + preserved.length; guard += 1) {
    const preservedResultIds = new Set<string>();
    const preservedAssistantCallIds = new Set<string>();
    for (const entry of preserved) {
      const resId = toolResultCallId(entry);
      if (resId) preservedResultIds.add(resId);
      for (const callId of collectToolCallIdsFromEntry(entry)) {
        preservedAssistantCallIds.add(callId);
      }
    }

    // Any leading orphan tool result in `preserved` whose assistant call lives in `summary`
    // pulls the suffix of `summary` starting at that assistant call into `preserved`.
    const neededCallIds = new Set<string>();
    for (const resId of preservedResultIds) {
      if (!preservedAssistantCallIds.has(resId)) neededCallIds.add(resId);
    }

    if (neededCallIds.size === 0) break;

    let cutIndex = -1;
    for (let i = summary.length - 1; i >= 0; i -= 1) {
      const callIds = collectToolCallIdsFromEntry(summary[i]!);
      if (callIds.some((id) => neededCallIds.has(id))) {
        cutIndex = i;
        break;
      }
    }
    if (cutIndex < 0) break;

    const moved = summary.splice(cutIndex);
    preserved.unshift(...moved);
    adjustedCount += moved.length;
  }

  return {
    entriesForSummary: summary,
    preservedEntries: preserved,
    adjustedCount,
  };
}
