// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The checkpoint tree's use of Git step checkpoints (row 3408, specs/trajectory-time-travel-row3408.md):
// shell-only steps, and the Git file state of a point merged with the file-tool state.
import { groupTurnSteps, parseCheckpointTreeId, type ConversationTurn, type FileHistoryRecord } from "../helpers/checkpoint-tree-plan.js";
import type { CheckpointPathState } from "../helpers/checkpoint-file-state.js";
import { gitFileState, resolveGitPoint, type GitPoint, type GitUnavailable } from "../helpers/git-checkpoint-file-state.js";
import type { GitStepCheckpointRecord } from "../helpers/git-step-checkpoint.js";
import type { TurnWorktreeTreePort } from "../types.js";

export const GIT_STEP_ID_PREFIX = "git:";

export type TurnStep =
  | { kind: "records"; records: FileHistoryRecord[]; time: number }
  | { kind: "git"; record: GitStepCheckpointRecord; time: number };

/** A turn's steps in order: tool-record steps, plus Git steps of batches that left no tool record. */
export function turnStepsWithGit(
  turn: ConversationTurn,
  turnRecords: readonly FileHistoryRecord[],
  gitRecords: readonly GitStepCheckpointRecord[],
): TurnStep[] {
  const steps: TurnStep[] = groupTurnSteps(turnRecords).map((records) => ({ kind: "records", records, time: records.at(-1)!.time }));
  const covered = new Set(turnRecords.flatMap((record) => (record.toolMessageId ? [record.toolMessageId] : [])));
  for (const record of gitRecords) {
    if (record.kind !== "step" || record.userMessageId !== turn.userMessageId || !record.toolMessageId) continue;
    if (covered.has(record.toolMessageId) || !record.git) continue;
    covered.add(record.toolMessageId);
    steps.push({ kind: "git", record, time: record.createdAt });
  }
  return steps.sort((left, right) => left.time - right.time);
}

/** The Git checkpoint key of a `step:git:<key>` id, or null. */
export function gitStepKey(checkpointId: string): string | null {
  const parsed = parseCheckpointTreeId(checkpointId);
  return parsed?.kind === "step" && parsed.checkpointId.startsWith(GIT_STEP_ID_PREFIX)
    ? parsed.checkpointId.slice(GIT_STEP_ID_PREFIX.length)
    : null;
}

/** Which Git point a checkpoint id names. */
export function gitPointFor(
  checkpointId: string,
  turns: readonly ConversationTurn[],
  records: readonly FileHistoryRecord[],
): GitPoint | null {
  const key = gitStepKey(checkpointId);
  if (key) return { kind: "gitStep", key };
  const parsed = parseCheckpointTreeId(checkpointId);
  if (!parsed) return null;
  if (parsed.kind === "start") return { kind: "start", firstUserMessageId: turns[0]?.userMessageId ?? null };
  if (parsed.kind === "turn") {
    const toolMessageIds = records
      .filter((record) => record.kind === "tool" && record.messageId === parsed.userMessageId && record.toolMessageId)
      .map((record) => record.toolMessageId!);
    return { kind: "turn", userMessageId: parsed.userMessageId, toolMessageIds };
  }
  if (parsed.kind === "step") {
    const record = records.find((candidate) => candidate.kind === "tool" && candidate.id === parsed.checkpointId);
    return { kind: "step", toolMessageId: record?.toolMessageId ?? null };
  }
  return null;
}

export interface GitFileStateFields {
  git: {
    commit: string;
    head: string | null;
    store?: string;
    skippedFiles: string[];
    skippedCredentialFiles?: string[];
    truncatedPaths: number;
  } | null;
  gitUnavailable?: GitUnavailable;
}

/**
 * Merges the Git file state of a point into the file-tool state (paths already in display form). With a
 * checkpoint, Git's content wins for every path it lists and those paths leave `notTracked`.
 */
export async function withGitFileState<T extends { files: CheckpointPathState[]; notTracked: Array<{ path: string; toolNames: string[] }> }>(
  input: {
    port: TurnWorktreeTreePort | undefined;
    checkpointId: string;
    turns: readonly ConversationTurn[];
    records: readonly FileHistoryRecord[];
    gitRecords: readonly GitStepCheckpointRecord[];
    maxBytes: number;
  },
  base: T,
): Promise<T & GitFileStateFields> {
  const point = gitPointFor(input.checkpointId, input.turns, input.records);
  if (!point || !input.port?.checkpoint) return { ...base, git: null, gitUnavailable: "notRecorded" };
  const resolution = resolveGitPoint(input.gitRecords, point);
  if (!("record" in resolution)) return { ...base, git: null, gitUnavailable: resolution.unavailable };
  const recorded = resolution.record.git;
  // A checkpoint that expired, went with its task or lost its store is never shown as exact.
  if (input.port.checkpointAvailable && !(await input.port.checkpointAvailable(recorded.root, recorded.commit, recorded.store).catch(() => false))) {
    return { ...base, git: null, gitUnavailable: "gone" };
  }
  const { files, truncated } = await gitFileState(input.port, input.gitRecords, resolution.record, input.maxBytes);
  const byPath = new Map<string, CheckpointPathState>(base.files.map((file) => [file.path, file]));
  for (const file of files) {
    const { path } = file;
    byPath.set(path, file.omitted ? { path, omitted: file.omitted } : { path, content: file.content ?? null });
  }
  const fromGit = new Set(files.map((file) => file.path));
  const { commit, head, store, skippedFiles, skippedCredentialFiles } = resolution.record.git;
  return {
    ...base,
    files: [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path)),
    notTracked: base.notTracked.filter((entry) => !fromGit.has(entry.path)),
    git: {
      commit,
      head,
      ...(store ? { store } : {}),
      skippedFiles,
      ...(skippedCredentialFiles?.length ? { skippedCredentialFiles } : {}),
      truncatedPaths: truncated,
    },
  };
}
