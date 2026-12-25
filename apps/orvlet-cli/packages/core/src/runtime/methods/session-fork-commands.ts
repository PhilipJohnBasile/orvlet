import { buildExecutionStateEntry, readRuntimeExecutionState } from "../execution-state.js";
import {
  CoreErrorType,
  SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  createCoreError,
  createMessageId,
  createSessionId,
  type MessageId,
  type TargetCompletionVerificationPayload,
  type MessageWithParts,
  type SessionId,
  type SessionInfo,
  type TraceContext,
  type TurnId,
} from "../deps.js";
import type { ForkAtMessageGuardedOptions } from "./session-fork-drop-guard.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type {
  StableConversationForkChildMetadata,
  StableConversationForkGoalBoundary,
  StableConversationForkOptions,
  ConversationBeforeInputForkOptions,
  SelectionSideChatCreateOptions,
  StableConversationForkTarget,
  WorkspaceForkResult,
} from "../types.js";
import { stableForkError } from "./session-fork-support.js";
import { planForkDropGuard, summarizeSessionTurns, type ForkDropGuardRefusal, type SessionTurnSummary } from "./session-fork-drop-guard.js";
import { buildForkedSessionInput } from "./session-fork-identities.js";
import { commitAtomicConversationFork } from "./session-fork-atomic-commit.js";
import { bindForkedExternalAgentSession } from "./external-agent-fork.js";
import { deriveForkedGoalStatusFromCopiedVerifications } from "./session-fork-goals.js";
import {
  forkSourceMessagesForSession,
  asRecord,
  resolveForkHistoryEndIndex,
  buildForkHistoryMessages,
} from "./session-fork-history.js";

export async function createSelectionSideConversation(
  this: AgentRuntimeInternal,
  options: SelectionSideChatCreateOptions,
): Promise<WorkspaceForkResult> {
  if (!options.sourceCommandId.trim()) {
    throw stableForkError("Selection side chat sourceCommandId must not be empty");
  }
  if (!this.sessionStore?.commitForkBundle) {
    throw stableForkError("Selection side chat requires commitForkBundle");
  }
  const parentSession = await this.sessionStore.getSession(this.sessionId);
  if (!parentSession) throw stableForkError(`Session not found: ${this.sessionId}`);
  const parentMessages = await this.sessionStore.messages({ sessionID: this.sessionId });
  const activeMessages = forkSourceMessagesForSession(parentMessages, parentSession);
  const history = selectionSideChatHistoryMessages(activeMessages, this.activeTurn?.turnId);
  const targetMessageId = history.at(-1)?.info.id ?? createMessageId();
  return await commitAtomicConversationFork(this, {
    modelSelection: options.modelSelection,
    goalBoundary: { kind: "none" },
    kind: "selection_side_chat",
    messages: history,
    parentSession,
    revisionAtDecision: options.revisionAtDecision,
    sourceCommandId: options.sourceCommandId,
    targetMessageId,
    traceContext: options.traceContext ?? this.rootTraceContext,
  });
}

function selectionSideChatHistoryMessages(
  activeMessages: readonly MessageWithParts[],
  activeTurnId?: TurnId,
): MessageWithParts[] {
  if (!activeTurnId) return [...activeMessages];
  const activeUserIndex = activeMessages.findIndex(
    (message) =>
      message.info.role === "user" &&
      message.info.anchor?.turnId === activeTurnId &&
      message.info.anchor.origin === "realUser",
  );
  if (activeUserIndex >= 0) return activeMessages.slice(0, activeUserIndex + 1);
  const activeTurnStart = activeMessages.findIndex(
    (message) => message.info.anchor?.turnId === activeTurnId,
  );
  return activeTurnStart >= 0 ? activeMessages.slice(0, activeTurnStart) : [...activeMessages];
}

export async function createForkedSession(
  runtime: AgentRuntimeInternal,
  options: {
    parentSession: SessionInfo;
    forkedSessionId?: SessionId;
    stableForkMetadata?: StableConversationForkChildMetadata;
  },
): Promise<SessionId> {
  if (!runtime.sessionStore) {
    throw createCoreError(CoreErrorType.ConfigurationError, "Fork requires a session adapter.", {
      context: {
        hasSessionStore: false,
      },
      recoverable: true,
    });
  }

  const forkedSessionId = options.forkedSessionId ?? createSessionId();
  const input = buildForkedSessionInput(runtime, options.parentSession, forkedSessionId);
  // legacy workspace fork Compatible branch is. V4 stable/compact-edit The entrance is completely built bundle,
  // Not to pass here child-only metadata The original word, otherwise, will be reintroduced into the line-by-line supplement window.
  if (options.stableForkMetadata) {
    if (!runtime.sessionStore.createForkedSessionWithMetadata) {
      throw stableForkError("Stable fork requires atomic child metadata persistence", {
        forkedSessionId,
        sourceCommandId: options.stableForkMetadata.sourceCommandId,
      });
    }
    const persisted = await runtime.sessionStore.createForkedSessionWithMetadata(
      input,
      options.stableForkMetadata,
    );
    return persisted.id;
  } else {
    await runtime.sessionStore.createSession(input);
  }

  await runtime.sessionStore.saveSessionEntry?.(
    buildExecutionStateEntry(forkedSessionId, readRuntimeExecutionState(runtime)),
  );
  return forkedSessionId;
}

export async function resolveLegacyForkGoalBoundary(runtime: AgentRuntimeInternal, messages: readonly MessageWithParts[]): Promise<StableConversationForkGoalBoundary> {
  const latest = [...messages].reverse().find(message => message.info.role === "assistant");
  if (latest?.info.anchor?.goalBoundary) return latest.info.anchor.goalBoundary;
  const target = await runtime.sessionStore?.readTarget?.({sessionID: runtime.sessionId});
  if (!target) return {kind: "none"};
  const messageIds = new Set(messages.map(message => String(message.info.id)));
  const entries = (await runtime.sessionStore?.sessionEntries?.({sessionID: runtime.sessionId, type: SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION}) ?? [])
    .filter(entry => {const payload = asRecord(asRecord(entry.data).payload); return payload.targetId === target.targetID &&
      (typeof payload.anchorAssistantMessageId !== "string" || messageIds.has(payload.anchorAssistantMessageId));});
  const payloads = entries.map(entry => asRecord(asRecord(entry.data).payload) as unknown as TargetCompletionVerificationPayload);
  return {kind: "snapshot", target: {...target, status: deriveForkedGoalStatusFromCopiedVerifications(target.status, payloads)}, verificationEntryIds: entries.map(entry => entry.id)};
}

/** legacy workspace/checkpoint fork; V4 stable and compact-edit Prohibited calling. */
export async function forkConversationFromMessage(
  this: AgentRuntimeInternal,
  options: {
    forkedSessionId?: SessionId;
    sourceCommandId?: string;
    targetMessageId: MessageId;
    traceContext: TraceContext;
    beforeTarget?: true;
  },
): Promise<WorkspaceForkResult> {
  if (!this.sessionStore) {
    throw createCoreError(CoreErrorType.ConfigurationError, "Fork requires a session adapter.", {
      context: {
        hasSessionStore: false,
      },
      recoverable: true,
    });
  }

  const parentSession = await this.sessionStore.getSession(this.sessionId);
  if (!parentSession) {
    throw createCoreError(CoreErrorType.SessionNotFound, `Session not found: ${this.sessionId}`, {
      context: {
        sessionId: this.sessionId,
      },
      recoverable: true,
    });
  }

  const parentMessages = await this.sessionStore.messages({
    sessionID: this.sessionId,
  });
  // fork It will occur after re-edit and compression, and the copy source must be UI transcript the word.
  // activeSessionMessages It is the model to restore the meaning, it will compact boundary Cut the old worklog;
  // fork child Need to retain fork History is visible, but still to be excluded rewind/edit The old branch.
  const forkSourceMessages = forkSourceMessagesForSession(parentMessages, parentSession);
  const targetIndex = forkSourceMessages.findIndex(
    (message) => message.info.id === options.targetMessageId,
  );
  if (targetIndex < 0) {
    throw stableForkError(
      `Fork target message not found in session store: ${options.targetMessageId}`,
      { messageId: options.targetMessageId },
    );
  }

  const legacyForkHistoryEndIndex = resolveForkHistoryEndIndex(
    forkSourceMessages,
    targetIndex,
    true,
  );
  const forkHistoryMessages = options.beforeTarget
    ? conversationHistoryBeforeInput(forkSourceMessages, options.targetMessageId)
    : buildForkHistoryMessages(
        parentMessages,
        forkSourceMessages,
        targetIndex,
        legacyForkHistoryEndIndex,
      );

  return commitAtomicConversationFork(this, {
    forkedSessionId: options.forkedSessionId, sourceCommandId: options.sourceCommandId ?? "",
    parentSession, messages: forkHistoryMessages, targetMessageId: options.targetMessageId,
    goalBoundary: await resolveLegacyForkGoalBoundary(this, forkHistoryMessages),
    traceContext: options.traceContext,
  });
}

/** V4 running stable fork Public entrance: pure transcript copy, Not to read/Recovery workspace checkpoint. */
export async function forkStableConversationAtMessage(
  this: AgentRuntimeInternal,
  options: StableConversationForkOptions,
): Promise<WorkspaceForkResult> {
  if (!options.sourceCommandId.trim()) {
    throw stableForkError("Stable fork sourceCommandId must not be empty");
  }
  if (!this.sessionStore?.commitForkBundle) {
    throw stableForkError("Stable fork requires commitForkBundle");
  }
  const parentSession = await this.sessionStore.getSession(this.sessionId);
  if (!parentSession) throw stableForkError(`Session not found: ${this.sessionId}`);
  const parentMessages = await this.sessionStore.messages({ sessionID: this.sessionId });
  const activeMessages = forkSourceMessagesForSession(parentMessages, parentSession);
  const history = stableForkHistoryMessages(activeMessages, options.target);
  const result = await commitAtomicConversationFork(this, {
    modelSelection: options.modelSelection,
    forkedSessionId: options.forkedSessionId,
    goalBoundary: options.goalBoundary,
    messages: history,
    parentSession,
    revisionAtDecision: options.revisionAtDecision,
    sourceCommandId: options.sourceCommandId,
    target: options.target,
    targetMessageId: options.target.boundaryMessageId as MessageId,
    traceContext: options.traceContext ?? this.rootTraceContext,
  });
  await bindForkedExternalAgentSession.call(this, {
    forkedSessionId: String(result.forkedSessionId),
    droppedMessages: Boolean(this.activeTurn) || history.length !== activeMessages.length,
  });
  return result;
}

/** compact-covered edit: Copy the target before the real user enters active conversation prefix. */
export async function forkConversationBeforeMessage(
  this: AgentRuntimeInternal,
  options: ConversationBeforeInputForkOptions,
): Promise<WorkspaceForkResult> {
  if (!this.sessionStore?.commitForkBundle) {
    throw stableForkError("Fork requires a session adapter");
  }
  const parentSession = await this.sessionStore.getSession(this.sessionId);
  if (!parentSession) throw stableForkError(`Session not found: ${this.sessionId}`);
  const parentMessages = await this.sessionStore.messages({
    sessionID: this.sessionId,
  });
  const activeMessages = forkSourceMessagesForSession(parentMessages, parentSession);
  const prefix = conversationHistoryBeforeInput(activeMessages, options.targetMessageId);
  return await commitAtomicConversationFork(this, {
    commandFact: options.commandFact,
    modelSelection: options.modelSelection,
    forkedSessionId: options.forkedSessionId,
    goalBoundary: options.goalBoundary,
    initialInput: options.initialInput,
    messages: prefix,
    parentSession,
    sourceCommandId: options.sourceCommandId,
    targetMessageId: options.targetMessageId,
    traceContext: options.traceContext ?? this.rootTraceContext,
  });
}

function conversationHistoryBeforeInput(
  activeMessages: readonly MessageWithParts[],
  targetMessageId: MessageId,
): MessageWithParts[] {
  const targetIndex = activeMessages.findIndex((message) => message.info.id === targetMessageId);
  if (targetIndex < 0) {
    throw stableForkError(`Fork target input not found: ${targetMessageId}`, {
      targetMessageId,
    });
  }
  const target = activeMessages[targetIndex];
  if (target?.info.role !== "user") {
    throw stableForkError("Fork-before-input target is not a user message", {
      targetMessageId,
    });
  }
  return activeMessages.slice(0, targetIndex);
}

/**
 * stable resolver It has given a goal product turn The only segment. core retain segment Before the beginning
 * of active transcript Preview and request ordered ids in active branch Strictly continued; no longer
 * parentID or “the same assistant turn”to boundary after the expansion.
 */
function stableForkHistoryMessages(
  activeMessages: readonly MessageWithParts[],
  target: StableConversationForkTarget,
): MessageWithParts[] {
  if (
    target.orderedMessageIds.length === 0 ||
    target.orderedMessageIds.at(-1) !== target.boundaryMessageId
  ) {
    throw stableForkError("Stable fork target has an invalid boundary", {
      boundaryMessageId: target.boundaryMessageId,
    });
  }
  if (new Set(target.orderedMessageIds).size !== target.orderedMessageIds.length) {
    throw stableForkError("Stable fork target contains duplicate message ids");
  }

  const indexById = new Map(
    activeMessages.map((message, index) => [String(message.info.id), index]),
  );
  const segmentStartIndex = indexById.get(target.orderedMessageIds[0]!);
  if (segmentStartIndex === undefined) {
    throw stableForkError("Stable fork target is not an active transcript segment", {
      messageId: target.orderedMessageIds[0],
    });
  }
  for (const [offset, messageId] of target.orderedMessageIds.entries()) {
    const actual = activeMessages[segmentStartIndex + offset];
    if (String(actual?.info.id) !== messageId) {
      throw stableForkError("Stable fork target is not a contiguous active transcript segment", {
        messageId,
      });
    }
  }
  const selectedSegment = activeMessages.slice(
    segmentStartIndex,
    segmentStartIndex + target.orderedMessageIds.length,
  );
  const boundary = selectedSegment.at(-1);
  if (boundary?.info.role !== "assistant" || boundary.info.error) {
    throw stableForkError("Stable fork boundary is not a completed assistant message", {
      boundaryMessageId: target.boundaryMessageId,
    });
  }
  return [...activeMessages.slice(0, segmentStartIndex), ...selectedSegment];
}


/** Thrown when the drop guard refuses a cut; `.refusal` says why and nothing was copied. */
export class ForkDropGuardError extends Error {
  override readonly name = "ForkDropGuardError";
  constructor(readonly refusal: ForkDropGuardRefusal) {
    super(refusal.message);
  }
}

/**
 * Fork this session at an earlier message (SDK callers, row 1880). A conversation copy only: the
 * parent session keeps every message, the workspace is not touched, and the cut is refused unless it
 * drops exactly the turns the caller declared.
 */
export async function forkSessionAtMessageGuarded(
  this: AgentRuntimeInternal,
  options: ForkAtMessageGuardedOptions,
): Promise<WorkspaceForkResult & { droppedMessageIds: string[]; droppedTurnIds: string[] }> {
  if (!this.sessionStore?.commitForkBundle) {
    throw stableForkError("Fork requires a session adapter that can commit a fork");
  }
  const parentSession = await this.sessionStore.getSession(this.sessionId);
  if (!parentSession) throw stableForkError(`Session not found: ${this.sessionId}`);
  const parentMessages = await this.sessionStore.messages({ sessionID: this.sessionId });
  const active = forkSourceMessagesForSession(parentMessages, parentSession);
  const plan = planForkDropGuard(active, {
    ...(options.atMessageId !== undefined ? { atMessageId: options.atMessageId } : {}),
    ...(options.throughTurn !== undefined ? { throughTurn: options.throughTurn } : {}),
    expectDrop: options.expectDrop,
  });
  if (!plan.ok) throw new ForkDropGuardError(plan);
  const result = await commitAtomicConversationFork(this, {
    ...(options.forkedSessionId ? { forkedSessionId: options.forkedSessionId } : {}),
    goalBoundary: { kind: "none" },
    messages: plan.keptMessages,
    parentSession,
    sourceCommandId: options.sourceCommandId,
    targetMessageId: plan.targetMessageId as MessageId,
    traceContext: options.traceContext ?? this.rootTraceContext,
  });
  // Row 3102: an external agent's own session is forked natively or restarted, never shared by the two tasks.
  await bindForkedExternalAgentSession.call(this, { forkedSessionId: String(result.forkedSessionId), droppedMessages: plan.droppedMessageIds.length > 0 });
  return { ...result, droppedMessageIds: plan.droppedMessageIds, droppedTurnIds: plan.droppedTurnIds };
}

/** The turns of the active transcript, for callers that choose where to cut. */
export async function listSessionTurns(this: AgentRuntimeInternal): Promise<SessionTurnSummary[]> {
  if (!this.sessionStore) return [];
  const session = await this.sessionStore.getSession(this.sessionId);
  if (!session) return [];
  const messages = await this.sessionStore.messages({ sessionID: this.sessionId });
  return summarizeSessionTurns(forkSourceMessagesForSession(messages, session));
}

export type { ForkAtMessageGuardedOptions } from "./session-fork-drop-guard.js";
