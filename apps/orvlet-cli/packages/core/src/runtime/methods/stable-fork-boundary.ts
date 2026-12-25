import { captureRuntimePipelineScratchpadBoundary } from "../helpers/pipeline-scratchpad.js";
import { SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION } from "../deps.js";
import type {
  MessageId,
  MessageProjectionAnchor,
  SessionEntryInfo,
  SessionGoal,
  TraceContext,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

interface VerificationEntryPayload {
  anchorAssistantMessageId?: string;
  targetId?: string;
}

/**
 * Before TurnComplete is seen, the historical facts needed for the fork are fixed to the final assistant.
 * productTurnId belongs to the bootstrap project area and is fixed here to the core authoritative raw message segment;
 * the resolver will add productTurnId to the projection candidate; the core copy `~qN` algorithm is prohibited.
 */
export async function persistStableForkCompletionBoundary(
  runtime: AgentRuntimeInternal,
  input: {
    boundaryMessageId: MessageId;
    startMessageId: MessageId;
    historyRoundCount: number;
    traceContext: TraceContext;
  },
): Promise<void> {
  const store = runtime.sessionStore;
  if (!store) return;
  const generation = runtime.branchGeneration;
  const assertCurrentBranch = () => {
    if (runtime.shuttingDown || runtime.branchGeneration !== generation) {
      throw new Error("The completed turn belongs to an earlier conversation branch.");
    }
  };

  const messages = await store.messages({ sessionID: runtime.sessionId });
  assertCurrentBranch();
  const boundaryIndex = messages.findLastIndex(
    (message) =>
      message.info.id === input.boundaryMessageId &&
      message.info.role === "assistant" &&
      !message.info.error &&
      message.info.time.completed !== undefined,
  );
  const startIndex = messages.findLastIndex(
    (message, index) =>
      index <= boundaryIndex && message.info.id === input.startMessageId,
  );
  const boundary = messages[boundaryIndex];
  if (
    startIndex < 0 ||
    boundaryIndex < startIndex ||
    boundary?.info.role !== "assistant" ||
    boundary.info.error ||
    boundary.info.time.completed === undefined
  ) {
    // Compatibility applies only to part of SessionStorePort, the old adapter/test double, and before turn reception.
    // edit/rewind rewrites the transcript. When there is no exact segment, do not write a false anchor; resolver
    // still judged under legacy no-discrimination rules.
    return;
  }

  const orderedMessageIds = messages
    .slice(startIndex, boundaryIndex + 1)
    .map((message) => message.info.id);
  const prefixMessageIds = new Set(
    messages
      .slice(0, boundaryIndex + 1)
      .map((message) => String(message.info.id)),
  );
  const target =
    typeof store.readTarget === "function"
      ? await store.readTarget({ sessionID: runtime.sessionId })
      : null;
  const goalBoundary = target
    ? {
        kind: "snapshot" as const,
        target: stableGoalSnapshot(target),
        verificationEntryIds: await verificationEntryIdsAtBoundary(
          runtime,
          target,
          prefixMessageIds,
        ),
      }
    : { kind: "none" as const };

  assertCurrentBranch();
  const pipelineScratchpadBoundary = await captureRuntimePipelineScratchpadBoundary(runtime);
  assertCurrentBranch();
  const anchor: MessageProjectionAnchor = {
    ...boundary.info.anchor,
    ...(input.traceContext.turnId ? { turnId: input.traceContext.turnId } : {}),
    historyRoundCount: input.historyRoundCount,
    orderedMessageIds,
    boundaryMessageId: input.boundaryMessageId,
    goalBoundary,
    ...(pipelineScratchpadBoundary ? { pipelineScratchpadBoundary } : {}),
  };
  await store.saveMessage({ ...boundary.info, anchor });
  assertCurrentBranch();
  // Recheck registered owner replacement before TurnComplete can make this anchor forkable.
  if (pipelineScratchpadBoundary) await captureRuntimePipelineScratchpadBoundary(runtime);
  assertCurrentBranch();
}

function stableGoalSnapshot(target: SessionGoal): SessionGoal {
  // The active run field belongs to the parent's current acting right, not the child's inherited state of the production adapter.
  // cloneTargetForFork will be empty; anchor likewise, to avoid query/diagnostic errors in history.
  return {
    ...target,
    activeInputId: null,
    activeRunStartedAtMs: null,
    activeRunLastSeenAtMs: null,
    time: { ...target.time },
  };
}

async function verificationEntryIdsAtBoundary(
  runtime: AgentRuntimeInternal,
  target: SessionGoal,
  prefixMessageIds: ReadonlySet<string>,
): Promise<string[]> {
  const store = runtime.sessionStore;
  if (!store?.sessionEntries) {
    // The goal is not to read the verifier ledger; you cannot create empty boundaries, otherwise child silence may be lost
    // Fork before the verifier point. An evident failure will stop TurnComplete/canFork before the authority anchor is published.
    return [];
  }
  const entries = await store.sessionEntries({
    sessionID: runtime.sessionId,
    type: SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  });
  return entries.flatMap((entry) => {
    const payload = verificationEntryPayload(entry);
    if (payload?.targetId !== target.targetID) return [];
    if (
      payload.anchorAssistantMessageId &&
      !prefixMessageIds.has(payload.anchorAssistantMessageId)
    ) {
      return [];
    }
    return [entry.id];
  });
}

function verificationEntryPayload(
  entry: SessionEntryInfo,
): VerificationEntryPayload | null {
  if (
    !entry.data ||
    typeof entry.data !== "object" ||
    Array.isArray(entry.data)
  )
    return null;
  const payload = (entry.data as { payload?: unknown }).payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return null;
  const record = payload as Record<string, unknown>;
  return {
    ...(typeof record.targetId === "string"
      ? { targetId: record.targetId }
      : {}),
    ...(typeof record.anchorAssistantMessageId === "string"
      ? { anchorAssistantMessageId: record.anchorAssistantMessageId }
      : {}),
  };
}
