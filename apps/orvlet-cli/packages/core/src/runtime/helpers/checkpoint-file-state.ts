// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// File state at a checkpoint (specs/trajectory-time-travel-row3408.md). Pure: the runtime passes the
// task's file history and the checkpoint boundary; the rule reuses the restore planner's target.
import {
  compareHistoryPosition,
  planPathTargets,
  recordsAfterBoundary,
  sortHistoryRecords,
  type CheckpointBoundary,
  type FileHistoryRecord,
} from "./checkpoint-tree-plan.js";

export interface CheckpointPathState {
  path: string;
  /** `null` = the file did not exist; absent when `omitted` is set. */
  content?: string | null;
  omitted?: "unrecorded" | "tooLarge" | "binary";
}

export interface CheckpointFileStatePlan {
  files: CheckpointPathState[];
  notTracked: Array<{ path: string; toolNames: string[] }>;
  unreadable: Array<{ id: string; message: string }>;
}

function isAfter(record: FileHistoryRecord, boundary: CheckpointBoundary): boolean {
  if (boundary.kind === "all") return true;
  const order = compareHistoryPosition(record, boundary.position);
  return boundary.kind === "after" ? order > 0 : order >= 0;
}

/**
 * The content of every path the history changed, at `boundary`: the restore target when a later record
 * changed the path, otherwise what the newest earlier record left behind.
 */
export function fileStateAtBoundary(
  records: readonly FileHistoryRecord[],
  boundary: CheckpointBoundary,
  maxBytes: number,
): CheckpointFileStatePlan {
  const after = planPathTargets(recordsAfterBoundary(records, boundary));
  const state = new Map<string, CheckpointPathState>();
  const notTracked = new Map<string, Set<string>>(
    [...after.notTracked.entries()].map(([path, tools]) => [path, new Set(tools)]),
  );
  const unreadable = [...after.unreadableRecords];
  for (const record of sortHistoryRecords(records).filter((candidate) => !isAfter(candidate, boundary))) {
    if (record.shell) {
      for (const change of record.changes ?? []) {
        const tools = notTracked.get(change.path) ?? new Set<string>();
        tools.add(record.toolName);
        notTracked.set(change.path, tools);
      }
      continue;
    }
    if (!record.changes) {
      unreadable.push({ id: record.id, message: record.readError ?? "The checkpoint could not be read." });
      continue;
    }
    // Oldest first, so the newest earlier record wins.
    for (const change of record.changes) {
      state.set(
        change.path,
        change.after === undefined ? { path: change.path, omitted: "unrecorded" } : { path: change.path, content: change.after },
      );
    }
  }
  for (const planned of after.paths.values()) {
    state.set(planned.path, { path: planned.path, content: planned.target });
  }
  const files = [...state.values()]
    .map((entry): CheckpointPathState =>
      typeof entry.content === "string" && Buffer.byteLength(entry.content, "utf8") > maxBytes
        ? { path: entry.path, omitted: "tooLarge" }
        : entry,
    )
    .sort((left, right) => left.path.localeCompare(right.path));
  return {
    files,
    notTracked: [...notTracked.entries()]
      .map(([path, tools]) => ({ path, toolNames: [...tools].sort() }))
      .sort((left, right) => left.path.localeCompare(right.path)),
    unreadable,
  };
}
