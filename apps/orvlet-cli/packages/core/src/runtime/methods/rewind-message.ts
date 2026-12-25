import type { SessionRevert } from "@orvlet/contracts";
import { commitScratchpadConversationTransition, scratchpadBoundaryForMessages } from "../helpers/scratchpad-conversation-transition.js";
import { settleTurnBriefs } from "../turn-briefs/settlement.js";
import { supersedeShellCheckpoint } from "./turn-shell-checkpoint.js";
/* eslint-disable max-lines -- rewind message primitive and cascade sharing package conversation/workspace to avoid divergence when /rewind behavior changes. */
import {
  RewindScope,
  RewindStrategy,
  SessionEventType,
  activeSessionMessages,
  createMessageId,
  evaluateRewindTarget,
  hydrateMessageHistoryFromSession,
  hydrateReadFileStateFromSession,
  parseWorkspaceCheckpointArtifact,
  selectActiveConversationBranch,
  traceContextToLogContext,
} from "../deps.js";
import type {
  CheckpointCreatedPayload,
  MessageId,
  MessageWithParts,
  SessionEvent,
  TraceContext,
  TurnId,
  WorkspaceCheckpointArtifact,
} from "../deps.js";
import {
  activeSuffixMessageIdsForRewind,
  buildMessageRewindEvaluationItems,
  createTurnCancelledError,
  formatUnavailableRewindResponse,
  formatWorkspaceRewindNoticeBody,
  getLatestActiveSessionMessageId,
  isTurnCancellationError,
  selectCheckpointForMessage,
  selectCheckpointsForMessages,
  throwIfTurnAborted,
} from "../helpers/index.js";
import type {
  ConversationRewindResult,
  WorkspaceRewindRestoredFile,
  WorkspaceRewindResult,
} from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { rebuildContextPrefix } from "./context-refresh.js";
import { prepareWorkspaceFork } from "./workspace-fork.js";
import { rollbackExternalAgentAfterRewind } from "./external-agent-rollback.js";
import { mainTurnCacheHitAggregateFromMessages } from "./turn-model-step-usage.js";

export async function rewindToMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    scope: RewindScope;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<ConversationRewindResult | WorkspaceRewindResult> {
  await settleTurnBriefs(this);
  supersedeShellCheckpoint(this);
  if (options.scope === RewindScope.Workspace) {
    return this.rewindWorkspaceToMessage(options);
  }

  if (options.scope === RewindScope.Both) return rewindBothToMessage.call(this, options, false);

  return this.rewindConversationToMessage(options);
}

export async function rewindCascadeToMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    scope: RewindScope;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<ConversationRewindResult | WorkspaceRewindResult> {
  await settleTurnBriefs(this);
  supersedeShellCheckpoint(this);
  if (options.scope === RewindScope.Workspace) {
    return rewindWorkspaceCascadeToMessage.call(this, options);
  }

  if (options.scope === RewindScope.Both) return rewindBothToMessage.call(this, options, true);

  return this.rewindConversationToMessage(options);
}

/** Joint legacy Both transition: prepare all inputs, then journal files inside the registered checkpoint queue. */
async function rewindBothToMessage(this: AgentRuntimeInternal, options: Parameters<typeof rewindToMessage>[0], cascade: boolean): Promise<ConversationRewindResult | WorkspaceRewindResult> {
  const conversationPlan = await buildConversationRewindPlan.call(this, options);
  if (conversationPlan.kind === "unavailable") return finishUnavailableConversationRewind.call(this, {
    evaluation: conversationPlan.evaluation, events: options.events, reason: conversationPlan.reason,
    rewindId: conversationPlan.rewindId, targetMessageId: options.targetMessageId, traceContext: options.traceContext,
  });
  const sessionEvents = await this.eventStore.getEvents(this.sessionId);
  const suffix = cascade ? activeSuffixMessageIdsForRewind(await readActiveMessagesForWorkspaceRewind.call(this), options.targetMessageId) : [];
  const checkpoints = cascade ? selectCheckpointsForMessages(sessionEvents, suffix.length ? suffix : [options.targetMessageId]) :
    [selectCheckpointForMessage(sessionEvents, options.targetMessageId)].filter((item): item is CheckpointCreatedPayload => item !== undefined);
  const checkpoint = checkpoints[0];
  if (!checkpoint || !this.artifactStore || !this.fileSystemPort) return this.finishUnavailableRewind({
    events: options.events, reason: !checkpoint ? "target_checkpoint_not_found" : !this.artifactStore ? "artifact_store_not_configured" : "file_system_port_not_configured",
    rewindId: conversationPlan.rewindId, scope: options.scope, targetMessageId: options.targetMessageId, traceContext: options.traceContext,
  });
  const evaluation = evaluateRewindTarget({checkpointAvailable: true,
    items: buildMessageRewindEvaluationItems(await readActiveMessagesForWorkspaceRewind.call(this)),
    scope: RewindScope.Workspace, targetMessageId: options.targetMessageId});
  if (evaluation.strategy !== RewindStrategy.ActiveChain) {
    // Preserve the existing files-only compacted path without claiming a conversation transition.
    return cascade ? rewindWorkspaceCascadeToMessage.call(this, options) : this.rewindWorkspaceToMessage(options);
  }
  const artifacts: WorkspaceCheckpointArtifact[] = [];
  for (const target of [...checkpoints].reverse()) {
    throwIfTurnAborted(options.abortSignal);
    try { artifacts.push(await readWorkspaceCheckpointArtifact.call(this, {checkpoint: target, traceContext: options.traceContext, abortSignal: options.abortSignal})); }
    catch (error) {
      if (isTurnCancellationError(error, options.abortSignal)) throw createTurnCancelledError(error);
      return this.finishUnavailableRewind({checkpoint: target, events: options.events, reason: "checkpoint_snapshot_unavailable",
        rewindId: conversationPlan.rewindId, scope: options.scope, targetMessageId: options.targetMessageId, traceContext: options.traceContext});
    }
  }
  const workspace = prepareWorkspaceFork(this, artifacts.flatMap(artifact => artifact.files), options.traceContext, options.abortSignal);
  let committed = false;
  try {
    const conversation = await applyConversationRewindPlan.call(this, {
      ...options, plan: conversationPlan, scope: RewindScope.Both,
      workspaceCheckpoint: checkpoint, beforeCommit: workspace.beforeCommit, rollbackPreparation: workspace.rollbackPreparation, onCommitted: () => {committed = true;},
    });
    return {...conversation, response: `Rewound workspace through ${checkpoints.length} checkpoint${checkpoints.length === 1 ? "" : "s"} to checkpoint ${checkpoint.checkpointId}: restored ${workspace.restoredFiles().length} file${workspace.restoredFiles().length === 1 ? "" : "s"}.\n${conversation.response}`};
  } catch (error) {
    if (committed) throw new Error(`Both rewind committed, but its projection or notification failed: ${error instanceof Error ? error.message : String(error)}`, {cause: error});
    throw error;
  }
}

export async function rewindWorkspaceToMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    scope: RewindScope;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<WorkspaceRewindResult> {
  supersedeShellCheckpoint(this);
  const sessionEvents = await this.eventStore.getEvents(this.sessionId);
  const checkpoint = selectCheckpointForMessage(sessionEvents, options.targetMessageId);
  if (!checkpoint) {
    return this.finishUnavailableRewind({
      events: options.events,
      reason: "target_checkpoint_not_found",
      rewindId: `rewind_${crypto.randomUUID()}`,
      scope: options.scope,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  return this.rewindWorkspaceToCheckpoint({
    abortSignal: options.abortSignal,
    events: options.events,
    targetCheckpointId: checkpoint.checkpointId,
    traceContext: options.traceContext,
  });
}

async function rewindWorkspaceCascadeToMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    scope: RewindScope;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<WorkspaceRewindResult> {
  const sessionEvents = await this.eventStore.getEvents(this.sessionId);
  const activeMessages = await readActiveMessagesForWorkspaceRewind.call(this);
  const suffixMessageIds = activeSuffixMessageIdsForRewind(activeMessages, options.targetMessageId);
  const checkpoints = selectCheckpointsForMessages(
    sessionEvents,
    suffixMessageIds.length > 0 ? suffixMessageIds : [options.targetMessageId],
  );
  if (checkpoints.length === 0) {
    return this.finishUnavailableRewind({
      events: options.events,
      reason: "target_checkpoint_not_found",
      rewindId: `rewind_${crypto.randomUUID()}`,
      scope: options.scope,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  if (checkpoints.length === 1) {
    return this.rewindWorkspaceToCheckpoint({
      abortSignal: options.abortSignal,
      events: options.events,
      targetCheckpointId: checkpoints[0]!.checkpointId,
      traceContext: options.traceContext,
    });
  }

  return rewindWorkspaceToCheckpoints.call(this, {
    abortSignal: options.abortSignal,
    checkpoints,
    events: options.events,
    targetMessageId: options.targetMessageId,
    traceContext: options.traceContext,
  });
}

async function readActiveMessagesForWorkspaceRewind(
  this: AgentRuntimeInternal,
): Promise<MessageWithParts[]> {
  if (!this.sessionStore) return [];

  const session = await this.sessionStore.getSession(this.sessionId);
  const persistedMessages = await this.sessionStore.messages({
    sessionID: this.sessionId,
  });
  return activeSessionMessages(persistedMessages, {
    branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: session?.revert?.createdMessageID,
    rewindKeptMessageIds: session?.revert?.keptMessageIDs,
    rewindTargetMessageId: session?.revert?.targetMessageID,
  });
}

async function rewindWorkspaceToCheckpoints(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    checkpoints: CheckpointCreatedPayload[];
    events: SessionEvent[];
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<WorkspaceRewindResult> {
  const baselineCheckpoint = options.checkpoints[0]!;
  const latestCheckpoint = options.checkpoints.at(-1)!;
  const rewindId = `rewind_${crypto.randomUUID()}`;

  if (!this.artifactStore || !this.fileSystemPort) {
    return this.finishUnavailableRewind({
      checkpoint: latestCheckpoint,
      events: options.events,
      reason: !this.artifactStore
        ? "artifact_store_not_configured"
        : "file_system_port_not_configured",
      rewindId,
      targetCheckpointId: latestCheckpoint.checkpointId,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  const evaluation = evaluateRewindTarget({
    checkpointAvailable: true,
    items: buildMessageRewindEvaluationItems(await readActiveMessagesForWorkspaceRewind.call(this)),
    scope: RewindScope.Workspace,
    targetMessageId: options.targetMessageId,
  });

  if (
    evaluation.strategy !== RewindStrategy.ActiveChain &&
    evaluation.strategy !== RewindStrategy.FileOnly
  ) {
    return this.finishUnavailableRewind({
      checkpoint: latestCheckpoint,
      evaluation,
      events: options.events,
      reason: evaluation.reason,
      rewindId,
      targetCheckpointId: latestCheckpoint.checkpointId,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  const checkpointsToRestore = [...options.checkpoints].reverse();
  const artifacts: Array<{
    checkpoint: CheckpointCreatedPayload;
    artifact: WorkspaceCheckpointArtifact;
  }> = [];
  for (const checkpoint of checkpointsToRestore) {
    throwIfTurnAborted(options.abortSignal);
    try {
      artifacts.push({
        checkpoint,
        artifact: await readWorkspaceCheckpointArtifact.call(this, {
          checkpoint,
          traceContext: options.traceContext,
          abortSignal: options.abortSignal,
        }),
      });
    } catch (error) {
      if (isTurnCancellationError(error, options.abortSignal)) {
        throw createTurnCancelledError(error);
      }
      this.logger?.warn("Workspace cascade rewind checkpoint read failed", {
        ...traceContextToLogContext(options.traceContext),
        checkpointId: checkpoint.checkpointId,
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "rewind.cascade.snapshot.read.failed",
        module: "core.runtime",
        snapshotRef: checkpoint.snapshotRef,
        status: "failed",
      });
      return this.finishUnavailableRewind({
        checkpoint,
        events: options.events,
        reason: "checkpoint_snapshot_unavailable",
        rewindId,
        targetCheckpointId: checkpoint.checkpointId,
        targetMessageId: options.targetMessageId,
        traceContext: options.traceContext,
      });
    }
  }

  const restoredFiles: WorkspaceRewindRestoredFile[] = [];
  for (const { artifact } of artifacts) {
    throwIfTurnAborted(options.abortSignal);
    // cascade is UI The outer high-level interface of the message level can be withdrawn. one message level can pass through several
    // The document changes checkpoint. Read the whole first artifact, Repeat the file according to the creation order;
    // artifact Lack of/Damage such predictable failure will not occur workspace After half returning.
    restoredFiles.push(
      ...(await this.restoreWorkspaceCheckpointArtifact(
        artifact,
        options.traceContext,
        options.abortSignal,
      )),
    );
  }

  const createdMessageId = createMessageId();
  const noticeBody = `${formatWorkspaceRewindNoticeBody({
    checkpoint: baselineCheckpoint,
    evaluation,
    restoredFiles,
    rewindId,
  })}\nrestoredCheckpoints: ${options.checkpoints.length}`;
  await this.persistSyntheticUserNotice(createdMessageId, noticeBody, options.traceContext);
  this.messageHistory.addAttachment("rewind_notice", noticeBody);

  const event = this.createEvent(
    SessionEventType.RewindTriggered,
    {
      rewindId,
      scope: RewindScope.Workspace,
      strategy: evaluation.strategy,
      targetMessageId: options.targetMessageId,
      targetCheckpointId: baselineCheckpoint.checkpointId,
      compactBoundaryId: evaluation.compactBoundaryId,
      restoredSnapshotRef: baselineCheckpoint.snapshotRef,
      createdMessageId,
      reason: evaluation.reason,
    },
    options.traceContext,
  );
  await this.appendEvent(event, options.traceContext);
  options.events.push(event);

  const fileText = `${restoredFiles.length} file${restoredFiles.length === 1 ? "" : "s"}`;
  const checkpointText = `${options.checkpoints.length} checkpoint${options.checkpoints.length === 1 ? "" : "s"}`;
  const strategyText =
    evaluation.strategy === RewindStrategy.FileOnly
      ? " Workspace files were restored; conversation history stayed at the compacted context."
      : "";

  return {
    checkpoint: baselineCheckpoint,
    evaluation,
    restoredFiles,
    response: `Rewound workspace through ${checkpointText} to checkpoint ${baselineCheckpoint.checkpointId}: restored ${fileText}.${strategyText}`,
    rewindId,
    strategy: evaluation.strategy,
  };
}

async function readWorkspaceCheckpointArtifact(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    checkpoint: CheckpointCreatedPayload;
    traceContext: TraceContext;
  },
): Promise<WorkspaceCheckpointArtifact> {
  const read = await this.artifactStore!.readToolResultArtifact(
    {
      uri: options.checkpoint.snapshotRef,
      trace: options.traceContext,
    },
    { signal: options.abortSignal },
  );
  return parseWorkspaceCheckpointArtifact(JSON.parse(read.content));
}
type ConversationRewindPlan =
  | {
      // ConversationRewindResult.evaluation the fields of external results,
      // but available plan has finished active-chain Examination, the event must be followed evaluation.
      evaluation: NonNullable<ConversationRewindResult["evaluation"]>;
      branchCutAfterMessageId: MessageId;
      branchGeneration: number;
      expectedRevert: SessionRevert | null;
      keptMessages: MessageWithParts[];
      kind: "available";
      persistedMessages: MessageWithParts[];
      removedTurnIds: string[];
      rewindId: string;
    }
  | {
      evaluation?: NonNullable<ConversationRewindResult["evaluation"]>;
      kind: "unavailable";
      reason: string;
      rewindId: string;
    };

export async function rewindConversationToMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    scope?: RewindScope;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<ConversationRewindResult> {
  await settleTurnBriefs(this);
  supersedeShellCheckpoint(this);
  const plan = await buildConversationRewindPlan.call(this, {
    targetMessageId: options.targetMessageId,
    // Only pure conversation scope enable assistant It is backward ( v4 edit/retry the path);
    // both/cascade The clear flow keeps strict target scrutiny.
    remapAssistantAnchor: options.scope === undefined || options.scope === RewindScope.Conversation,
  });
  if (plan.kind === "unavailable") {
    return finishUnavailableConversationRewind.call(this, {
      evaluation: plan.evaluation,
      events: options.events,
      reason: plan.reason,
      rewindId: plan.rewindId,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  const applied = await applyConversationRewindPlan.call(this, {
    abortSignal: options.abortSignal,
    events: options.events,
    plan,
    targetMessageId: options.targetMessageId,
    traceContext: options.traceContext,
  });
  // Row 3102 / WS-2F: rewind the external agent natively when supported, otherwise rotate its session.
  await rollbackExternalAgentAfterRewind.call(this, options.traceContext, {
    keptMessageCount: applied.keptMessageCount,
    targetMessageId: String(options.targetMessageId),
  });
  return applied;
}

async function buildConversationRewindPlan(
  this: AgentRuntimeInternal,
  options: {
    targetMessageId: MessageId;
    /**
     * assistant Back to the shutdown: only pure conversation scope (v4 editUserQuery/retryTurn
     * of `/rewind conversation <assistantMessageId>`)to open; cascade/both The manifestation TUI
     * The flow is strict user prompt The goal of training ( precheck reject, Undisclosed extension of the rollback).
     */
    remapAssistantAnchor?: boolean;
  },
): Promise<ConversationRewindPlan> {
  const rewindId = `rewind_${crypto.randomUUID()}`;
  if (!this.sessionStore) {
    return {
      kind: "unavailable",
      reason: "conversation_rewind_requires_session_store",
      rewindId,
    };
  }

  const session = await this.sessionStore.getSession(this.sessionId);
  const persistedMessages = await this.sessionStore.messages({
    sessionID: this.sessionId,
  });
  // rewind target can be present compact boundary Previous: Position edit target Only time
  // Applications append-only branch cut, compact scope Only used provider history, cannot be hidden in advance target.
  const activeMessages = selectActiveConversationBranch(persistedMessages, {
    branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: session?.revert?.createdMessageID,
    rewindKeptMessageIds: session?.revert?.keptMessageIDs,
    rewindTargetMessageId: session?.revert?.targetMessageID,
  });
  const requestedIndex = activeMessages.findIndex(
    (message) => message.info.id === options.targetMessageId,
  );
  // v4 editUserQuery/retryTurn Use the same turn of assistant messageId as rewind the point,
  // because user Not stable messageId. Returning the point to which it belongs turn of user prompt,
  // Let the permanent news and the history of operation be from that prompt Start cutting, and avoid editing recurring or cold recovery when bringing back the old branch.
  let targetIndex = requestedIndex;
  if (
    options.remapAssistantAnchor === true &&
    requestedIndex >= 0 &&
    !isRewindableUserPrompt(activeMessages[requestedIndex]!)
  ) {
    targetIndex = -1;
    for (let index = requestedIndex - 1; index >= 0; index -= 1) {
      if (isRewindableUserPrompt(activeMessages[index]!)) {
        targetIndex = index;
        break;
      }
    }
  }
  const effectiveTargetMessageId =
    targetIndex >= 0 ? activeMessages[targetIndex]!.info.id : options.targetMessageId;
  const evaluation = evaluateRewindTarget({
    items: buildMessageRewindEvaluationItems(activeMessages),
    scope: RewindScope.Conversation,
    targetMessageId: effectiveTargetMessageId,
  });

  if (evaluation.strategy !== RewindStrategy.ActiveChain || targetIndex < 0) {
    return {
      evaluation,
      kind: "unavailable",
      reason:
        targetIndex < 0
          ? requestedIndex < 0
            ? "target_message_not_found"
            : "target_message_is_not_user_prompt"
          : evaluation.reason,
      rewindId,
    };
  }

  const targetMessage = activeMessages[targetIndex]!;
  if (!isRewindableUserPrompt(targetMessage)) {
    // The Strong Route ( remapAssistantAnchor Not opened: No user prompt the goal to maintain precheck reject.
    return {
      evaluation,
      kind: "unavailable",
      reason: "target_message_is_not_user_prompt",
      rewindId,
    };
  }

  return {
    evaluation,
    branchCutAfterMessageId: persistedMessages.at(-1)!.info.id as MessageId,
    branchGeneration: (session?.revert?.branchGeneration ?? 0) + 1,
    expectedRevert: session?.revert ?? null,
    keptMessages: activeMessages.slice(0, targetIndex),
    kind: "available",
    persistedMessages,
    removedTurnIds: activeMessages
      .slice(targetIndex)
      .flatMap((message) =>
        message.info.anchor?.turnId ? [String(message.info.anchor.turnId)] : [],
      ),
    rewindId,
  };
}

async function applyConversationRewindPlan(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    plan: Extract<ConversationRewindPlan, { kind: "available" }>;
    targetMessageId: MessageId;
    traceContext: TraceContext;
    scope?: RewindScope;
    workspaceCheckpoint?: CheckpointCreatedPayload;
    beforeCommit?: (signal?: AbortSignal) => Promise<void>;
    rollbackPreparation?: () => Promise<void>;
    onCommitted?: () => void;
  },
): Promise<ConversationRewindResult> {
  throwIfTurnAborted(options.abortSignal);
  const {
    branchCutAfterMessageId,
    branchGeneration,
    evaluation,
    keptMessages,
    persistedMessages,
    removedTurnIds,
    rewindId,
  } = options.plan;
  await commitScratchpadConversationTransition(this, {
    beforeCommit: async () => {
      await cancelRemovedBranchBackgroundTasks.call(this, {removedTurnIds, traceContext: options.traceContext});
      await options.beforeCommit?.();
    }, rollbackPreparation: options.rollbackPreparation, onCommitted: () => options.onCommitted?.(),
    messages: persistedMessages, target: scratchpadBoundaryForMessages(this, keptMessages), expectedRevert: options.plan.expectedRevert,
    revert: {keptMessageIDs: keptMessages.map(message => message.info.id as MessageId),
      branchCutAfterMessageID: branchCutAfterMessageId, branchGeneration,
      messageID: keptMessages.at(-1)?.info.id ?? options.targetMessageId,
      kind: "conversation_rewind", scope: options.scope ?? RewindScope.Conversation, targetMessageID: options.targetMessageId},
  });
  let event: SessionEvent;
  try {
  await rebuildConversationDerivedState.call(this, {
    branchCutAfterMessageId,
    keptMessageIds: keptMessages.map((message) => message.info.id as MessageId),
    persistedMessages,
    targetMessageId: options.targetMessageId,
    traceContext: options.traceContext,
  });

  event = this.createEvent(
    SessionEventType.RewindTriggered,
    {
      rewindId,
      scope: options.scope ?? RewindScope.Conversation,
      ...(options.workspaceCheckpoint ? {targetCheckpointId: options.workspaceCheckpoint.checkpointId, restoredSnapshotRef: options.workspaceCheckpoint.snapshotRef} : {}),
      strategy: evaluation.strategy,
      targetMessageId: options.targetMessageId,
      compactBoundaryId: evaluation.compactBoundaryId,
      branchCutAfterMessageId,
      branchGeneration,
      reason: evaluation.reason,
    },
    options.traceContext,
  );
  await this.appendEvent(event, options.traceContext);
  } catch (error) {
    throw new Error(`Conversation rewind committed, but its projection or notification failed: ${error instanceof Error ? error.message : String(error)}`, {cause: error});
  }

  options.events.push(event);

  this.logger?.info("Conversation rewind applied", {
    ...traceContextToLogContext(options.traceContext),
    event: "rewind.conversation.completed",
    keptMessageCount: keptMessages.length,
    branchGeneration,
    module: "core.runtime",
    status: "completed",
    targetMessageId: options.targetMessageId,
  });

  return {
    evaluation,
    keptMessageCount: keptMessages.length,
    response: `Rewound conversation to before message ${options.targetMessageId}.`,
    rewindId,
    strategy: evaluation.strategy,
    targetMessageId: options.targetMessageId,
  };
}

export async function cancelRemovedBranchBackgroundTasks(
  this: AgentRuntimeInternal,
  options: { removedTurnIds: string[]; traceContext: TraceContext },
): Promise<void> {
  const removed = new Set(options.removedTurnIds);
  if (removed.size === 0) return;
  const tasks = Object.values(this.runtimeTaskRegistry.all()).filter(
    (task) =>
      task.branchGeneration === this.branchGeneration &&
      task.turnId !== undefined &&
      removed.has(String(task.turnId)) &&
      task.status === "running",
  );
  for (const task of tasks) {
    const result = await this.stopBackgroundTask(task.taskId, {
      traceContext: options.traceContext,
    });
    if (!result.ok) {
      // fail closed: It is not possible to confirm that the old branch background work has stopped, not submitted branch cut, Not to touch workspace.
      throw new Error(`rewind background task cancellation failed: ${task.taskId}`);
    }
  }
}

async function finishUnavailableConversationRewind(
  this: AgentRuntimeInternal,
  options: {
    evaluation?: NonNullable<ConversationRewindResult["evaluation"]>;
    events: SessionEvent[];
    reason: string;
    rewindId: string;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<ConversationRewindResult> {
  // failed/The conflict has not been submitted once branch cut, cannot be falsified RewindTriggered.
  // otherwise live projection The judgment UI, while store/provider history The old branch remains.
  return {
    evaluation: options.evaluation,
    keptMessageCount: 0,
    response: formatUnavailableRewindResponse(options.reason, undefined, options.targetMessageId),
    rewindId: options.rewindId,
    strategy: options.evaluation?.strategy ?? RewindStrategy.Unavailable,
    targetMessageId: options.targetMessageId,
  };
}

export async function rebuildConversationDerivedState(
  this: AgentRuntimeInternal,
  options: {
    branchCutAfterMessageId: MessageId;
    keptMessageIds: MessageId[];
    persistedMessages: MessageWithParts[];
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<void> {
  const branchOptions = {
    branchCutAfterMessageId: options.branchCutAfterMessageId,
    rewindKeptMessageIds: options.keptMessageIds,
    rewindTargetMessageId: options.targetMessageId,
  };

  // branch Reconstruction and avoidance compact/microcompact/read cache or provider usage The old branch.
  this.messageHistory.reset();
  await hydrateMessageHistoryFromSession({
    artifactStore: this.artifactStore,
    history: this.messageHistory,
    messages: options.persistedMessages,
    ...branchOptions,
  });
  await hydrateReadFileStateFromSession({
    messages: options.persistedMessages,
    readFileState: this.readFileState,
    workingDirectory: this.workingDirectory,
    workspaceRoot: this.workspaceRoot,
    ...branchOptions,
  });
  rebuildContextPrefix(this);
  this.injectTargetStateIntoMessageHistory(
    await this.readSessionTargetForContext(options.traceContext),
  );

  const activeMessages = activeSessionMessages(options.persistedMessages, branchOptions);
  const timelineActiveMessages = activeSessionMessages(options.persistedMessages, {
    ...branchOptions,
    includeCompactPreservedSegment: false,
  });
  const latestAssistant = [...timelineActiveMessages]
    .reverse()
    .find((message) => message.info.role === "assistant");
  this.latestConversationMessageId = getLatestActiveSessionMessageId(timelineActiveMessages);
  this.latestAssistantMessageId = latestAssistant?.info.id;
  this.latestAssistantTurnId = latestAssistant?.info.anchor?.turnId as TurnId | undefined;
  this.lastAssistantCompletedAtMs =
    latestAssistant && "completed" in latestAssistant.info.time
      ? latestAssistant.info.time.completed
      : undefined;
  this.messageHistory.setCacheMiss();
  this.mainTurnCacheHitAggregate = mainTurnCacheHitAggregateFromMessages({
    activeMessages,
    persistedMessages: options.persistedMessages,
  });
  this.turnNumber = activeMessages.filter(
    (message) => message.info.role === "user" && !message.info.summary,
  ).length;
  this.currentTurnFileChanges = new Map();
  this.autoCompactConsecutiveFailures = 0;
  this.lastAutoCompactPostTokens = undefined;
}

function isRewindableUserPrompt(message: MessageWithParts): boolean {
  return message.info.role === "user" && !message.info.summary;
}
