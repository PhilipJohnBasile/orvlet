// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shell-origin files of a turn's change summary (specs/review-and-diff.md, "Last turn"): added to the
// file-tool result of the Last turn query and to cold-hydrated turn summaries.
import {
  SessionEventType,
  type DiffHunk,
  type SessionEvent,
  type TurnFileChangeSummary,
  type TurnId,
} from "@orvlet/contracts";
import type { V4ConversationFileChangesResult } from "@orvlet/shared/orvlet-protocol-v4";

function isSplitProductTurnId(turnId: string | null | undefined): boolean {
  return Boolean(turnId?.includes("~"));
}

/** Reads one shell-origin file's hunks from the turn's start and end trees; empty when unavailable. */
export type ReadShellPatch = (
  shell: { root: string; startTree: string; endTree: string },
  treePath: string,
) => Promise<DiffHunk[]>;

interface ModelCompleteShellFile {
  path: string;
  treePath: string | undefined;
  additions: number;
  deletions: number;
}

/** Prefer the turn's deferred receipt. Older sessions kept the shell data on ModelComplete. */
function readShellSummary(
  events: readonly SessionEvent[],
  messageIds: readonly string[],
  targetTurnId?: TurnId | null,
): {
  status: "tracked" | "unavailable";
  trees?: { root: string; startTree: string; endTree: string };
  files: ModelCompleteShellFile[];
} | null {
  // The turn of the queried row: its own id, or the turn whose TurnStarted names the row's user message.
  const turnIds = new Set<string>();
  if (targetTurnId && !isSplitProductTurnId(String(targetTurnId))) turnIds.add(String(targetTurnId));
  const messages = new Set(messageIds);
  for (const candidate of events) {
    if (candidate.type !== SessionEventType.TurnStarted || !candidate.turnId) continue;
    const messageId = (candidate.payload as { messageId?: unknown } | undefined)?.messageId;
    if (typeof messageId === "string" && messages.has(messageId)) turnIds.add(String(candidate.turnId));
  }
  const event = [...events]
    .reverse()
    .find((candidate) => {
      const payload = candidate.payload as { fileChanges?: TurnFileChangeSummary; messageId?: unknown } | undefined;
      if (!payload?.fileChanges?.shell) return false;
      if (candidate.type === SessionEventType.TurnFileChangesCaptured) {
        if (typeof payload.messageId === "string" && messages.size > 0) {
          return messages.has(payload.messageId);
        }
        return turnIds.has(String(candidate.turnId ?? ""));
      }
      return candidate.type === SessionEventType.ModelComplete && turnIds.has(String(candidate.turnId ?? ""));
    });
  const summary = (event?.payload as { fileChanges?: TurnFileChangeSummary } | undefined)?.fileChanges;
  const shell = summary?.shell;
  if (!summary || !shell) return null;
  const files = (Array.isArray(summary.items) ? summary.items : [])
    .filter((item) => item.origin === "shell" && typeof item.path === "string" && item.path.length > 0)
    .map((item) => ({
      path: item.path,
      treePath: typeof item.treePath === "string" ? item.treePath : undefined,
      additions: item.additions > 0 ? item.additions : 0,
      deletions: item.deletions > 0 ? item.deletions : 0,
    }));
  const trees =
    shell.status === "tracked" && shell.root && shell.startTree && shell.endTree
      ? { root: shell.root, startTree: shell.startTree, endTree: shell.endTree }
      : undefined;
  return { status: shell.status, ...(trees ? { trees } : {}), files };
}

/** Adds the turn's shell-origin files (labelled `origin: "shell"`) to a file-tool result. */
export async function withShellFiles(
  result: V4ConversationFileChangesResult,
  events: readonly SessionEvent[],
  messageIds: readonly string[],
  targetTurnId: TurnId | null | undefined,
  readShellPatch: ReadShellPatch | undefined,
): Promise<V4ConversationFileChangesResult> {
  const shell = readShellSummary(events, messageIds, targetTurnId);
  if (!shell) return result;
  const known = new Set(result.items.map((item) => item.path));
  const added = await Promise.all(
    shell.files
      .filter((file) => !known.has(file.path))
      .map(async (file) => {
        let patches: DiffHunk[] = [];
        if (shell.trees && file.treePath && readShellPatch) {
          patches = await readShellPatch(shell.trees, file.treePath).catch(() => []);
        }
        return {
          path: file.path,
          additions: file.additions,
          deletions: file.deletions,
          writeCount: 1,
          toolNames: [] as string[],
          origin: "shell" as const,
          patches,
        };
      }),
  );
  const items = [...result.items, ...added].sort((left, right) => left.path.localeCompare(right.path));
  return {
    files: items.length,
    additions: items.reduce((total, item) => total + item.additions, 0),
    deletions: items.reduce((total, item) => total + item.deletions, 0),
    ...(result.state ? { state: result.state } : {}),
    shell: shell.status,
    items,
  };
}


/**
 * Cold hydration (a task opened again): a turn whose recorded summary lists shell-origin files gets
 * them in its card, also when it has no file-tool checkpoint at all.
 */
export function addShellSummaries(
  summaries: Map<string, TurnFileChangeSummary>,
  events: readonly SessionEvent[],
  durableMessageIds: ReadonlySet<string>,
): void {
  const legacy = new Map<string, SessionEvent>();
  for (const event of events) {
    if (event.type === SessionEventType.ModelComplete && event.turnId &&
      (event.payload as { fileChanges?: unknown } | undefined)?.fileChanges !== undefined) {
      legacy.set(String(event.turnId), event);
    }
  }
  for (const started of events) {
    const deferred = started.type === SessionEventType.TurnFileChangesCaptured;
    if ((!deferred && started.type !== SessionEventType.TurnStarted) || !started.turnId) continue;
    const messageId = (started.payload as { messageId?: unknown } | undefined)?.messageId;
    if (typeof messageId !== "string" || !durableMessageIds.has(messageId)) continue;
    const recorded = deferred ? started : legacy.get(String(started.turnId));
    const summary = (recorded?.payload as { fileChanges?: TurnFileChangeSummary } | undefined)?.fileChanges;
    if (!summary?.shell) continue;
    const existing = summaries.get(messageId);
    const known = new Set((existing?.items ?? []).map((item) => item.path));
    const shellItems = (Array.isArray(summary.items) ? summary.items : []).filter(
      (item) => item.origin === "shell" && !known.has(item.path),
    );
    if (shellItems.length === 0 && !existing) continue;
    const items = [...(existing?.items ?? []), ...shellItems].sort((left, right) => left.path.localeCompare(right.path));
    summaries.set(messageId, {
      additions: items.reduce((total, item) => total + item.additions, 0),
      deletions: items.reduce((total, item) => total + item.deletions, 0),
      files: items.length,
      items,
      shell: summary.shell,
    });
  }
}

