import type {
  MessageId,
  MessagePart,
  MessageWithParts,
  ToolPart,
} from "@orvlet/contracts";
import {
  parseReadFileStateMetadata,
  type PersistedReadFileStateMetadata,
} from "../tool/read-file-state-metadata.js";
import {
  normalizeReadFileStateMtimeMs,
  requestedPathField,
  setReadFileStateEntry,
} from "../tool/read-file-state.js";
import type { ReadFileStateMap } from "../tool/types.js";
import { activeSessionMessages } from "./session-history-hydrator.js";

const READ_FILE_UNCHANGED_STUB =
  "Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead.";

export interface ReadFileStateHydrationResult {
  restoredCount: number;
  skippedRangeReadCount: number;
  skippedUnreadableEditCount: number;
}

type CompletedToolPart = ToolPart & {
  state: ToolPart["state"] & {
    output: unknown;
    status: "completed";
  };
};

interface RestorableSnapshot {
  partOrder: number;
  requestedPath?: string;
  snapshot: PersistedReadFileStateMetadata;
}

export async function hydrateReadFileStateFromSession(input: {
  branchCutAfterMessageId?: MessageId;
  markRestoredFromSession?: boolean;
  messages: MessageWithParts[];
  readFileState: ReadFileStateMap;
  retainContextSeeds?: boolean;
  rewindCreatedMessageId?: MessageId;
  rewindKeptMessageIds?: readonly MessageId[];
  rewindTargetMessageId?: MessageId;
  workingDirectory: string;
  workspaceRoot: string;
}): Promise<ReadFileStateHydrationResult> {
  if (input.retainContextSeeds) {
    for (const [key, entry] of [...input.readFileState.entries()]) {
      if (!entry.seededFromContext) {
        input.readFileState.delete(key);
      }
    }
  } else {
    input.readFileState.clear();
  }

  const activeMessages = activeSessionMessages(input.messages, {
    branchCutAfterMessageId: input.branchCutAfterMessageId,
    includeCompactPreservedSegment: false,
    rewindCreatedMessageId: input.rewindCreatedMessageId,
    rewindKeptMessageIds: input.rewindKeptMessageIds,
    rewindTargetMessageId: input.rewindTargetMessageId,
  });

  const result: ReadFileStateHydrationResult = {
    restoredCount: 0,
    skippedRangeReadCount: 0,
    skippedUnreadableEditCount: 0,
  };

  for (const message of activeMessages) {
    if (message.info.role !== "assistant") continue;

    for (const item of inSnapshotOrder(dedupeParts(message.parts))) {
      if (restoreSnapshot(input.readFileState, item, input.markRestoredFromSession)) {
        result.restoredCount++;
      }
    }
  }

  return result;
}

function restoreSnapshot(
  readFileState: ReadFileStateMap,
  item: RestorableSnapshot,
  markRestoredFromSession: boolean | undefined,
): boolean {
  const { requestedPath, snapshot } = item;
  const fullWindow = isHistoricalFullReadWindow(snapshot);
  if (snapshot.tool !== "Read" && !fullWindow) return false;

  // Replay through setReadFileStateEntry so the runtime assigns its own globally monotonic
  // snapshotIndex across assistant messages and restarts, updates the O(1) index, and enforces LRU.
  setReadFileStateEntry(readFileState, {
    path: snapshot.path,
    ...requestedPathField(requestedPath, snapshot.path),
    contentSha256: snapshot.contentSha256,
    ...(snapshot.contentLength === undefined ? {} : { contentLength: snapshot.contentLength }),
    offset: fullWindow ? undefined : snapshot.offset,
    limit: fullWindow ? undefined : snapshot.limit,
    isPartialView: snapshot.isPartialView,
    readAt: new Date(snapshot.readAtMs),
    sourceTool: snapshot.tool,
    revisionId: snapshot.revisionId,
    mtimeMs: normalizeReadFileStateMtimeMs(snapshot.mtimeMs),
    sizeBytes: snapshot.sizeBytes,
    ...(markRestoredFromSession ? { restoredFromSession: true as const } : {}),
  });
  return true;
}

/**
 * Orders persisted ReadFileState snapshots within a single assistant message by `snapshotIndex`
 * when every snapshot carries one, reproducing exact live parallel execution write order.
 * Legacy messages without `snapshotIndex` preserve tool-part order.
 */
function inSnapshotOrder(parts: MessagePart[]): RestorableSnapshot[] {
  const snapshots: RestorableSnapshot[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (!isCompletedToolPart(part)) continue;
    if (part.tool === "Read" && isFileUnchangedOutput(part.state.output)) continue;
    const snapshot = parseReadFileStateMetadata(part.state.metadata);
    if (!snapshot || snapshot.tool !== part.tool) continue;
    snapshots.push({
      partOrder: index,
      requestedPath: inputFilePath(part),
      snapshot,
    });
  }
  if (snapshots.length <= 1) return snapshots;
  if (snapshots.some((item) => item.snapshot.snapshotIndex === undefined)) return snapshots;
  return [...snapshots].sort(
    (left, right) =>
      (left.snapshot.snapshotIndex! - right.snapshot.snapshotIndex!) ||
      (left.partOrder - right.partOrder),
  );
}

function isFileUnchangedOutput(output: unknown): boolean {
  if (output === READ_FILE_UNCHANGED_STUB) return true;
  const record = asRecord(output);
  return record?.type === "file_unchanged";
}

function inputFilePath(part: CompletedToolPart): string | undefined {
  const record = asRecord(part.state.input);
  const filePath = record?.file_path;
  return typeof filePath === "string" && filePath.length > 0 ? filePath : undefined;
}

interface HistoricalReadWindow {
  limit?: number;
  offset?: number;
}

function isHistoricalFullReadWindow({ offset, limit }: HistoricalReadWindow): boolean {
  return (offset ?? 1) <= 1 && limit === undefined;
}

function dedupeParts(parts: MessagePart[]): MessagePart[] {
  const byId = new Map<string, MessagePart>();
  for (const part of parts) {
    byId.set(part.id, part);
  }
  return [...byId.values()];
}

function isCompletedToolPart(part: MessagePart): part is CompletedToolPart {
  return part.type === "tool" && part.state.status === "completed" && "output" in part.state;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
