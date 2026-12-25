// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// File state from Git step checkpoints (row 3408, specs/trajectory-time-travel-row3408.md, "File state
// at a checkpoint"). Which checkpoint stands for a point, and the content of every path the task's
// checkpoints changed, read through the Host's tree port.
import type { TurnWorktreeTreePort } from "../types.js";
import type { GitStepCheckpointRecord } from "./git-step-checkpoint.js";

/** At most this many paths are listed from Git for one point. */
export const GIT_FILE_STATE_MAX_PATHS = 500;

export type GitPoint =
  | { kind: "start"; firstUserMessageId: string | null }
  | { kind: "turn"; userMessageId: string; toolMessageIds: readonly string[] }
  | { kind: "step"; toolMessageId: string | null }
  | { kind: "gitStep"; key: string };

export type GitUnavailable = "notGit" | "notRecorded" | "failed" | "off" | "gone";

export type GitPointResolution =
  | { record: GitStepCheckpointRecord & { git: NonNullable<GitStepCheckpointRecord["git"]> } }
  | { unavailable: GitUnavailable; reason?: string };

function resolved(record: GitStepCheckpointRecord | undefined): GitPointResolution {
  if (!record) return { unavailable: "notRecorded" };
  if (record.git) return { record: record as GitStepCheckpointRecord & { git: NonNullable<GitStepCheckpointRecord["git"]> } };
  return { unavailable: record.unavailable ?? "failed", ...(record.reason ? { reason: record.reason } : {}) };
}

/**
 * The checkpoint that holds the files of a point: a step's after-batch checkpoint; a turn's last
 * checkpoint, which must be the one after its last tool batch; `start`: the first turn's turn-start.
 */
export function resolveGitPoint(records: readonly GitStepCheckpointRecord[], point: GitPoint): GitPointResolution {
  if (point.kind === "gitStep") return resolved(records.find((record) => record.key === point.key));
  if (point.kind === "step") {
    if (!point.toolMessageId) return { unavailable: "notRecorded" };
    return resolved(records.findLast((record) => record.kind === "step" && record.toolMessageId === point.toolMessageId));
  }
  if (point.kind === "start") {
    const first = records[0];
    if (!first || !point.firstUserMessageId || first.kind !== "turnStart" || first.userMessageId !== point.firstUserMessageId) {
      return { unavailable: "notRecorded" };
    }
    return resolved(first);
  }
  const ofTurn = records.filter((record) => record.userMessageId === point.userMessageId);
  const last = ofTurn.at(-1);
  const lastToolMessage = point.toolMessageIds.at(-1);
  if (last && lastToolMessage && !ofTurn.some((record) => record.kind === "step" && record.toolMessageId === lastToolMessage)) {
    return { unavailable: "notRecorded" };
  }
  return resolved(last);
}

export interface GitFileStateEntry {
  /** Relative to the checkpoint's project folder (its scope), with "/" separators. */
  path: string;
  content?: string | null;
  omitted?: "binary" | "tooLarge";
}

const changeCache = new WeakMap<TurnWorktreeTreePort, Map<string, string[]>>();

/** Every path that differs between consecutive Git checkpoints of the task in the point's repository. */
async function changedPaths(
  port: TurnWorktreeTreePort,
  records: readonly GitStepCheckpointRecord[],
  root: string,
  scope: string,
): Promise<string[]> {
  const commits = records.flatMap((record) =>
    record.git && record.git.root === root && record.git.scope === scope ? [record.git.commit] : [],
  );
  const cache = changeCache.get(port) ?? new Map<string, string[]>();
  changeCache.set(port, cache);
  const paths = new Set<string>();
  for (let index = 1; index < commits.length; index += 1) {
    const from = commits[index - 1]!;
    const to = commits[index]!;
    if (from === to) continue;
    const key = `${root}\0${scope}\0${from}\0${to}`;
    let changed = cache.get(key);
    if (!changed) {
      changed = await port.checkpointChanges!(root, scope, from, to);
      cache.set(key, changed);
    }
    for (const path of changed) paths.add(path);
  }
  return [...paths].sort();
}

/** The content of every path the task's Git checkpoints changed, in the point's checkpoint. */
export async function gitFileState(
  port: TurnWorktreeTreePort,
  records: readonly GitStepCheckpointRecord[],
  record: GitStepCheckpointRecord & { git: NonNullable<GitStepCheckpointRecord["git"]> },
  maxBytes: number,
): Promise<{ files: GitFileStateEntry[]; truncated: number }> {
  if (!port.checkpointChanges || !port.readCheckpointFile) return { files: [], truncated: 0 };
  const { root, scope, commit } = record.git;
  const all = await changedPaths(port, records, root, scope);
  const listed = all.slice(0, GIT_FILE_STATE_MAX_PATHS);
  const files: GitFileStateEntry[] = [];
  for (const path of listed) {
    const file = await port.readCheckpointFile(root, commit, path, maxBytes);
    // Git paths are relative to the repository root; the project folder is `scope` inside it.
    const shown = scope && path.startsWith(`${scope}/`) ? path.slice(scope.length + 1) : path;
    if (file.kind === "text") files.push({ path: shown, content: file.content });
    else if (file.kind === "absent") files.push({ path: shown, content: null });
    else files.push({ path: shown, omitted: file.kind });
  }
  return { files, truncated: all.length - listed.length };
}
