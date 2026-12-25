import { runtimeScratchpadMaintenance } from "../helpers/pipeline-scratchpad.js";
import { scratchpadBoundaryForMessages } from "../helpers/scratchpad-conversation-transition.js";
import { scratchpadCheckpointKey, type PreparedScratchpadFork } from "../../subagent/pipeline-scratchpad-v153-row-1166.js";
import { forkTurnBriefEntries } from "../turn-briefs/fork.js";
import { resolveExecutionState } from "@orvlet/shared";
import {
  SESSION_ENTRY_RESOURCE_ATTACHMENT,
  resourceAttachmentEntriesForFork,
} from "@orvlet/shared/session-resource-attachments";
import { buildExecutionStateEntry, readRuntimeExecutionState } from "../execution-state.js";
import type {
  ForkCommitBundle,
  ForkCommitResult,
  ModelSelection,
} from "@orvlet/contracts";
import {
  RewindStrategy,
  SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  SessionEventType,
  createSessionId,
  traceContextToLogContext,
  type MessageId,
  type MessageWithParts,
  type SessionId,
  type SessionInfo,
  type TraceContext,
} from "../deps.js";
import { cloneMessageForFork, clonePartForFork } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type {
  StableConversationForkGoalBoundary,
  StableConversationForkTarget,
  WorkspaceForkResult,
} from "../types.js";
import {
  stableForkError,
  resolveForkModelSelection,
  buildModelSelectionEntry,
} from "./session-fork-support.js";
import {
  buildForkedSessionInput,
  collectForkGoalSnapshots,
  collectVerifierEntryIds,
  createForkIdentityMap,
  remapGoalForFork,
  cloneVerifierEntryForAtomicFork,
} from "./session-fork-identities.js";
import {
  buildAtomicForkNotice,
  buildSelectionSideChatBoundary,
  withoutSelectionSideChatGoalBoundary,
} from "./session-fork-notices.js";

export async function commitAtomicConversationFork(runtime: AgentRuntimeInternal, options: Parameters<typeof commitAtomicConversationForkPrepared>[1]): Promise<WorkspaceForkResult> {
  if (!options.sourceCommandId || options.sourceCommandId.trim() !== options.sourceCommandId || options.sourceCommandId.length > 200 || /\p{Cc}/u.test(options.sourceCommandId)) throw new Error("Fork requires the exact admitted source command identity.");
  if (options.kind === "selection_side_chat") return commitAtomicConversationForkPrepared(runtime, options);
  const maintenance = runtimeScratchpadMaintenance(runtime);
  const latest = scratchpadBoundaryForMessages(runtime, options.messages);
  const references = options.messages.flatMap(message => message.info.anchor?.pipelineScratchpadBoundary ? [message.info.anchor.pipelineScratchpadBoundary] : []);
  if (latest) references.push(latest);
  else if (references.length > 0) throw new Error("The retained fork boundary has no exact scratchpad checkpoint.");
  const childSessionId = options.forkedSessionId ?? createSessionId();
  if (!maintenance) {
    const history = await runtime.sessionStore?.sessionEntries?.({sessionID: runtime.sessionId, type: "runtime/pipeline_scratchpad"}) ?? [];
    if (history.length || references.some(reference => reference.snapshotId !== null)) throw new Error("The exact fork scratchpad owner is unavailable.");
    return commitAtomicConversationForkPrepared(runtime, {...options, forkedSessionId: childSessionId});
  }
  return maintenance.withForkCheckpoints(childSessionId, references, prepared =>
    commitAtomicConversationForkPrepared(runtime, {...options, forkedSessionId: childSessionId}, prepared));
}

async function commitAtomicConversationForkPrepared(
  runtime: AgentRuntimeInternal,
  options: {
    commandFact?: ForkCommitBundle["commandFact"];
    modelSelection?: ModelSelection;
    forkedSessionId?: SessionId;
    goalBoundary: StableConversationForkGoalBoundary;
    initialInput?: ForkCommitBundle["initialInput"];
    messages: readonly MessageWithParts[];
    parentSession: SessionInfo;
    revisionAtDecision?: number;
    sourceCommandId: string;
    targetMessageId: MessageId;
    target?: StableConversationForkTarget;
    traceContext: TraceContext;
    kind?: "fork" | "selection_side_chat";
    beforeCommit?: (signal?: AbortSignal) => Promise<void>;
    rollbackPreparation?: () => Promise<void>;
    restoredFileCount?: () => number;
    noticeText?: () => string;
  },
  scratchpad?: PreparedScratchpadFork,
): Promise<WorkspaceForkResult> {
  const store = runtime.sessionStore;
  if (!store?.commitForkBundle) {
    throw stableForkError("Stable fork requires commitForkBundle");
  }
  const childSessionId = options.forkedSessionId ?? createSessionId();
  const kind = options.kind ?? "fork";
  const currentExecutionState = readRuntimeExecutionState(runtime);
  const historicalInfo = [...options.messages]
    .reverse()
    .find((message) => message.info.role === "assistant")?.info;
  // Preserve the original stable fork The historical authority is not allowed to add entry Cover it as the current authority of the Father’s task.
  const executionState =
    kind === "selection_side_chat" || historicalInfo?.role !== "assistant"
      ? currentExecutionState
      : resolveExecutionState(historicalInfo);
  // Support dialogue is clearly not copied Goal target/verifier entries, can not continue
  // The father news goalBoundary given to strict fork clone, Otherwise arbitrary Goal The state requires no existence
  // child-local identity. Only removed Goal Recovered boundary, Keep the father’s dialogue original as a model.
  const sourceMessages =
    kind === "selection_side_chat"
      ? options.messages.map(withoutSelectionSideChatGoalBoundary)
      : options.messages;
  const modelSelection = resolveForkModelSelection(runtime, sourceMessages, options.modelSelection);
  const referencedEntryIds =
    kind === "selection_side_chat"
      ? new Set<string>()
      : collectVerifierEntryIds(sourceMessages, options.goalBoundary);
  const allEntries = referencedEntryIds.size
    ? await store.sessionEntries?.({
        sessionID: runtime.sessionId,
        type: SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
      })
    : [];
  if (referencedEntryIds.size && !allEntries) {
    throw stableForkError("Stable fork verifier boundary cannot be loaded");
  }
  const entryById = new Map((allEntries ?? []).map((entry) => [entry.id, entry]));
  const entries = [...referencedEntryIds].map((id) => {
    const entry = entryById.get(id);
    if (!entry) {
      throw stableForkError("Stable fork verifier boundary references missing entries", {
        verificationEntryId: id,
      });
    }
    return entry;
  });
  const goalSnapshots =
    kind === "selection_side_chat"
      ? []
      : collectForkGoalSnapshots(sourceMessages, options.goalBoundary);
  const identities = createForkIdentityMap({
    childSessionId,
    entries,
    goalSnapshots,
    messages: sourceMessages,
    parentSessionId: runtime.sessionId,
  });
  const copiedMessages = sourceMessages.map((message) => {
    const nextMessageId = identities.messageIds.get(message.info.id)!;
    const cloned = {
      info: cloneMessageForFork(message.info, {
        forkedSessionId: childSessionId,
        messageIdMap: identities.messageIds,
        nextMessageId,
        turnIdMap: identities.turnIds,
        productTurnIdMap: identities.productTurnIds,
        targetIdMap: identities.targetIds,
        verificationEntryIdMap: identities.verifierEntryIds,
        strictLocalReferences: true,
        scratchpadReferences: scratchpad?.references,
      }),
      parts: message.parts.map((part) =>
        clonePartForFork(part, {
          forkedSessionId: childSessionId,
          nextMessageId,
          nextPartId: identities.partIds.get(part.id),
          partIdMap: identities.partIds,
          messageIdMap: identities.messageIds,
          turnIdMap: identities.turnIds,
          targetIdMap: identities.targetIds,
          verificationIdMap: identities.verificationIds,
          toolCallIdMap: identities.toolCallIds,
          strictLocalReferences: true,
        }),
      ),
    };
    if (kind !== "selection_side_chat") return cloned;
    // The historical heritage of the side screen is only for model reference; UI Starting with an empty side screen, avoid misrepresenting it as normal fork.
    return {
      ...cloned,
      info: {
        ...cloned.info,
        visibility: "model-only" as const,
        semantics: {
          origin: cloned.info.semantics?.origin ?? "migration",
          kind: cloned.info.semantics?.kind ?? "system_reminder",
          ...(cloned.info.semantics?.source ? { source: cloned.info.semantics.source } : {}),
          uiVisibility: "hidden" as const,
          providerVisibility: "visible" as const,
          transcriptVisibility: "hidden" as const,
        },
      },
    };
  });
  const clonedEntries = entries.map((entry) => cloneVerifierEntryForAtomicFork(entry, identities));
  const briefEntries = kind === "selection_side_chat" ? [] : forkTurnBriefEntries(
    await store.sessionEntries?.({ sessionID: runtime.sessionId }) ?? [],
    childSessionId, identities.messageIds, identities.turnIds,
  );
  // Durable resource references stay on a fork (specs/client-protocol-extensions.md, row 1832).
  const resourceEntries = kind === "selection_side_chat" ? [] : resourceAttachmentEntriesForFork(
    await store.sessionEntries?.({ sessionID: runtime.sessionId, type: SESSION_ENTRY_RESOURCE_ATTACHMENT }) ?? [],
    childSessionId,
  ) as unknown as typeof briefEntries;
  const modelSelectionEntry = buildModelSelectionEntry(childSessionId, modelSelection);
  if (kind === "selection_side_chat") {
    copiedMessages.push(buildSelectionSideChatBoundary(runtime, childSessionId, modelSelection));
  }

  const commandFact = options.commandFact ?? {
    parentSessionId: String(runtime.sessionId),
    sourceCommandId: options.sourceCommandId,
    ack: {
      commandId: options.sourceCommandId,
      status: "accepted" as const,
      revisionAtDecision: options.revisionAtDecision ?? 0,
      result: {
        type: kind === "selection_side_chat" ? "createSelectionSideSession" : "forkAssistant",
        sessionId: String(childSessionId),
      },
    },
    metadata: {
      forkOrigin: {
        parentSessionId: String(runtime.sessionId),
        targetMessageId: String(options.targetMessageId),
      },
      ...(options.target ? { forkTarget: options.target } : {}),
    },
  };
  const goal =
    kind !== "selection_side_chat" && options.goalBoundary.kind === "snapshot"
      ? {
          source: remapGoalForFork(options.goalBoundary.target, identities),
          status: options.goalBoundary.target.status,
        }
      : undefined;
  const existingFact = (await store.sessionEntries?.({sessionID: runtime.sessionId, type: "v4/command_fact"}) ?? [])
    .find(entry => entry.id === `v4_command_fact:child:${runtime.sessionId}:${options.sourceCommandId}`);
  if (existingFact) {
    const childId = (existingFact.data as {ack?: {result?: {sessionId?: string}}}).ack?.result?.sessionId;
    if (!childId || !await store.getSession(childId as SessionId)) throw new Error("The committed fork command fact is unavailable.");
    return {forkedSessionId: childId as SessionId, parentSessionId: runtime.sessionId, targetMessageId: options.targetMessageId,
      copiedMessageCount: options.messages.length, restoredFiles: [], response: `Fork command already committed as session ${childId}.`};
  }
  scratchpad?.assertCurrent();
  const prepare = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    scratchpad?.assertCurrent();
    await options.beforeCommit?.(signal);
    signal.throwIfAborted();
    if (kind !== "selection_side_chat") {
    copiedMessages.push(
      ...buildAtomicForkNotice(runtime, {
        identities,
        scratchpadBoundary: scratchpadBoundaryForMessages(runtime, sourceMessages) && scratchpad?.references.get(scratchpadCheckpointKey(scratchpadBoundaryForMessages(runtime, sourceMessages)!)),
        modelSelection,
        executionState,
        noticeText: options.noticeText,
        restoredFileCount: options.restoredFileCount,
        sourceCommandId: options.sourceCommandId,
        targetMessageId: options.targetMessageId,
      }),
    );
  }
    scratchpad?.assertCurrent();
  };
  const committedChild: ForkCommitResult = await store.commitForkBundle({
    child: buildForkedSessionInput(runtime, options.parentSession, childSessionId, kind),
    ...(scratchpad ? {scratchpadSource: {sessionID: runtime.sessionId, expectedRevert: options.parentSession.revert ?? null, entries: scratchpad.expectedEntries}} : {}),
    messages: copiedMessages,
    copySources: {
      messages: Object.fromEntries(
        [...identities.messageIds].map(([source, target]) => [target, source]),
      ),
      parts: Object.fromEntries(
        [...identities.partIds].map(([source, target]) => [target, source]),
      ),
    },
    // Selection of entry and child/message/verifier the contract; otherwise child First registration can be read
    // Cold, cold, and recovery will return workspace default thought. entry The discs are packed adapter and responsible.
    // Plan The power must enter the atom child bundle, It can not only be copied by the old permission.
    entries: [
      ...clonedEntries.map((item) => item.entry),
      ...briefEntries,
      ...resourceEntries,
      ...(scratchpad?.entries ?? []),
      modelSelectionEntry,
      buildExecutionStateEntry(childSessionId, executionState),
    ],
    ...(goal ? { goal } : {}),
    ...(options.initialInput ? { initialInput: options.initialInput } : {}),
    commandFact,
  }, {prepare, rollback: async () => { await options.rollbackPreparation?.(); }});
  if (committedChild.commitDisposition === "replayed") {
    return {forkedSessionId: committedChild.id, parentSessionId: runtime.sessionId, targetMessageId: options.targetMessageId,
      copiedMessageCount: options.messages.length, restoredFiles: [], response: `Fork command already committed as session ${committedChild.id}.`};
  }
  const forkedSessionId = committedChild.id;
  let postCommitWarning = "";
  if (kind !== "selection_side_chat") {
    try {
    const forkedEvent = runtime.createEvent(
      SessionEventType.SessionForked,
      {
        originalSessionId: runtime.sessionId,
        forkedSessionId,
        forkPoint: options.messages.length,
        targetMessageId: options.targetMessageId,
        restoredFileCount: options.restoredFileCount?.() ?? 0,
        strategy: RewindStrategy.ForkRequired,
      },
      options.traceContext,
    );
      await runtime.appendEvent(forkedEvent, options.traceContext);
    } catch (error) {
      postCommitWarning = ` Fork committed, but its parent notification failed: ${error instanceof Error ? error.message : String(error)}.`;
      runtime.logger?.warn("Parent fork event append failed after durable fork commit", {
        ...traceContextToLogContext(options.traceContext),
        error: error instanceof Error ? error.message : String(error),
        event: "session.fork.parent_event.failed_after_commit",
        forkedSessionId,
        module: "core.runtime",
        parentSessionId: runtime.sessionId,
      });
    }
  }
  return {
    copiedMessageCount: options.messages.length,
    forkedSessionId,
    parentSessionId: runtime.sessionId,
    targetMessageId: options.targetMessageId,
    restoredFiles: [],
    response:
      kind === "selection_side_chat"
        ? `Created selection side chat ${forkedSessionId}.`
        : `Forked session ${forkedSessionId} from message ${options.targetMessageId}: copied ${options.messages.length} messages.${postCommitWarning}`,
  };
}

/**
 * Create using Father active transcript The stable sliding boundary. only retain the presented round when it is being produced
 * real-user input, Excluding after assistant/tool the increase; goal, queue Not replicated with the blocking mode.
 */
