import type { OrvletPersistedMessage, OrvletPersistedMessagePart } from "./orvlet-task-types-core.js";

// The Orvlet runtime emits every LLM call in the same user turn as a separate assistant message (all with time.created/completed).
// The old task projection model has only one assistant per turn, and the UI is designed for this model too (one assistant → an "already working for X seconds" block).
// Here we merge adjacent assistant messages into one, restoring the unchanged "one assistant per turn";
// Old project data is already strictly that shape, so for it this is a no-op.
//
// Also derive turnIndex from the order in which user messages appear, fixing the underlying bug in `toTaskChatMessages`
// — the wrong secondary bug with `Math.floor(index / 2)` when there are multiple assistant messages.
export function coalesceConsecutiveOrvletAssistants(
  messages: readonly OrvletPersistedMessage[],
): OrvletPersistedMessage[] {
  const merged: OrvletPersistedMessage[] = [];
  for (const message of messages) {
    const last = merged[merged.length - 1];
    // Synthetic timelines such as compact/fork/goal verifier: although their role is assistant,
    // they are message boundaries, not the original text of the same turn; including them in the merge would muddy the timeline and count maintenance time into the previous response.
    if (
      message.role === "assistant" &&
      last?.role === "assistant" &&
      !last.syntheticTimeline &&
      !message.syntheticTimeline &&
      last.goalIteration === message.goalIteration
    ) {
      merged[merged.length - 1] = mergeAssistantPair(last, message);
      continue;
    }
    merged.push(message);
  }

  let turn = -1;
  return merged.map((message) => {
    if (message.role === "user") {
      turn += 1;
    }
    const effectiveTurn = turn < 0 ? 0 : turn;
    return message.turnIndex === effectiveTurn ? message : { ...message, turnIndex: effectiveTurn };
  });
}

function mergeAssistantPair(
  first: OrvletPersistedMessage,
  next: OrvletPersistedMessage,
): OrvletPersistedMessage {
  const firstTools = first.tools ?? [];
  const nextTools = next.tools ?? [];
  const mergedTools =
    firstTools.length + nextTools.length > 0 ? [...firstTools, ...nextTools] : undefined;

  const toolIndexOffset = firstTools.length;
  const firstParts = first.parts ?? [];
  const shiftedNextParts: OrvletPersistedMessagePart[] = (next.parts ?? []).map((part) =>
    part.type === "tool-call"
      ? { type: "tool-call", toolIndex: part.toolIndex + toolIndexOffset }
      : part,
  );
  const mergedParts =
    firstParts.length + shiftedNextParts.length > 0
      ? [...firstParts, ...shiftedNextParts]
      : undefined;

  const mergedContent = first.content + next.content;
  const mergedThought =
    first.thought === undefined && next.thought === undefined
      ? undefined
      : (first.thought ?? "") + (next.thought ?? "");

  // If no turn has a completed time yet, the turn is considered not finished; duration is left to the UI to show "in progress".
  const durationMs =
    first.durationMs === undefined || next.durationMs === undefined
      ? undefined
      : Math.max(next.timestamp + next.durationMs - first.timestamp, 0);

  const characterCount =
    first.characterCount === undefined && next.characterCount === undefined
      ? undefined
      : mergedContent.length;
  const mergedMessageIds = collectMergedMessageIds(first, next);

  return {
    ...first,
    content: mergedContent,
    timestamp: first.timestamp,
    model: next.model ?? first.model,
    durationMs,
    characterCount,
    interrupted: next.interrupted ?? first.interrupted,
    feedback: next.feedback ?? first.feedback,
    mergedMessageIds: mergedMessageIds.length > 0 ? mergedMessageIds : undefined,
    goalIteration: next.goalIteration ?? first.goalIteration,
    attachments: next.attachments ?? first.attachments,
    tools: mergedTools,
    thought: mergedThought,
    parts: mergedParts,
    checkpointState: next.checkpointState ?? first.checkpointState,
    checkpointReason: next.checkpointReason ?? first.checkpointReason,
    checkpointUpdatedAt: next.checkpointUpdatedAt ?? first.checkpointUpdatedAt,
    bodyRefs: next.bodyRefs ?? first.bodyRefs,
    toolSlice: next.toolSlice ?? first.toolSlice,
  };
}

function collectMergedMessageIds(
  first: OrvletPersistedMessage,
  next: OrvletPersistedMessage,
): string[] {
  const ids = [
    first.id,
    ...(first.mergedMessageIds ?? []),
    next.id,
    ...(next.mergedMessageIds ?? []),
  ].filter((id): id is string => Boolean(id));
  return [...new Set(ids)];
}
