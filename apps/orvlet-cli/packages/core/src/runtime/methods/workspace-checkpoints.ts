import { forkTurnBriefEntries } from "../turn-briefs/fork.js";
import {
  CoreErrorType,
  RewindScope,
  SessionEventType,
  createCoreError,
  createMessageId,
  getCurrentTraceContext,
  parseCheckpointCreatedPayload,
  parseWorkspaceCheckpointArtifact,
} from "../deps.js";
import type {
  MessageId,
  MessageWithParts,
  SessionId,
  TraceContext,
  WorkspaceCheckpointArtifact,
} from "../deps.js";
import {
  selectCheckpointForRewind,
  previewTextFromMessage,
  formatWorkspaceForkNoticeBody,
  cloneMessageForFork,
  clonePartForFork,
} from "../helpers/index.js";
import {
  buildForkHistoryMessages,
  commitAtomicConversationFork,
  resolveLegacyForkGoalBoundary,
  forkSourceMessagesForSession,
  resolveForkHistoryEndIndex,
} from "./session-fork.js";
import { forkWorkspaceAtMessage, restoreWorkspaceCheckpointFiles, prepareWorkspaceFork } from "./workspace-fork.js";
import type {
  WorkspaceRewindRestoredFile,
  WorkspaceForkResult,
  WorkspaceCheckpointSummary,
} from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";

export async function restoreWorkspaceCheckpointArtifact(
  this: AgentRuntimeInternal,
  artifact: WorkspaceCheckpointArtifact,
  traceContext: TraceContext,
  abortSignal?: AbortSignal,
): Promise<WorkspaceRewindRestoredFile[]> {
  return await restoreWorkspaceCheckpointFiles(this, artifact.files, traceContext, abortSignal);
}

export async function copySessionMessagesForFork(
  this: AgentRuntimeInternal,
  options: {
    forkedSessionId: SessionId;
    messages: MessageWithParts[];
    traceContext: TraceContext;
  },
): Promise<{
  copiedMessageCount: number;
  messageIdMap: Map<MessageId, MessageId>;
}> {
  if (!this.sessionStore) {
    return { copiedMessageCount: 0, messageIdMap: new Map() };
  }

  const messageIdMap = new Map<MessageId, MessageId>();
  let copied = 0;
  for (const message of options.messages) {
    const nextMessageId = createMessageId();
    messageIdMap.set(message.info.id, nextMessageId);
    await this.persistMessage(
      cloneMessageForFork(message.info, {
        forkedSessionId: options.forkedSessionId,
        messageIdMap,
        nextMessageId,
      }),
      options.traceContext,
      { sessionID: message.info.sessionID, id: message.info.id },
    );

    for (const part of message.parts) {
      await this.persistPart(
        clonePartForFork(part, {
          forkedSessionId: options.forkedSessionId,
          nextMessageId,
          messageIdMap,
        }),
        options.traceContext,
        { sessionID: part.sessionID, id: part.id },
      );
    }
    copied += 1;
  }

  if (this.sessionStore.sessionEntries && this.sessionStore.saveSessionEntry) {
    const entries = await this.sessionStore.sessionEntries({ sessionID: this.sessionId });
    for (const entry of forkTurnBriefEntries(entries, options.forkedSessionId, messageIdMap)) {
      await this.sessionStore.saveSessionEntry(entry);
    }
  }
  return { copiedMessageCount: copied, messageIdMap };
}

export async function listWorkspaceCheckpoints(
  this: AgentRuntimeInternal,
  options: { limit?: number } = {},
): Promise<WorkspaceCheckpointSummary[]> {
  const sessionEvents = await this.eventStore.getEvents(this.sessionId);
  const previews = await this.loadCheckpointMessagePreviews();
  const summaries = sessionEvents
    .filter((event) => event.type === SessionEventType.CheckpointCreated)
    .map((event) => {
      const checkpoint = parseCheckpointCreatedPayload(event.payload);
      return { checkpoint, timestamp: event.timestamp };
    })
    .filter(
      ({ checkpoint }) =>
        checkpoint.scope === RewindScope.Workspace || checkpoint.scope === RewindScope.Both,
    )
    .map(({ checkpoint, timestamp }) => ({
      checkpointId: checkpoint.checkpointId,
      compactBoundaryId: checkpoint.compactBoundaryId,
      coveredByCompact: checkpoint.coveredByCompact,
      createdAt: timestamp,
      diffRef: checkpoint.diffRef,
      fileCount: checkpoint.fileCount,
      messageId: checkpoint.messageId,
      targetMessageId: checkpoint.targetMessageId,
      toolMessageId: checkpoint.toolMessageId,
      preview: previews.get(checkpoint.targetMessageId ?? checkpoint.messageId),
      scope: checkpoint.scope,
      snapshotRef: checkpoint.snapshotRef,
    }))
    .reverse();

  return options.limit && options.limit > 0 ? summaries.slice(0, options.limit) : summaries;
}

export async function forkWorkspaceFromCheckpoint(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    forkedSessionId?: SessionId;
    sourceCommandId?: string;
    targetCheckpointId?: string;
    targetMessageId?: MessageId;
    traceContext?: TraceContext;
  } = {},
): Promise<WorkspaceForkResult> {
  if (!options.sourceCommandId) throw new Error("Fork requires the exact admitted source command identity.");
  const traceContext = options.traceContext ?? getCurrentTraceContext() ?? this.rootTraceContext;

  // message The target fork The word is"History contains target rounds, workspace stops fork a moment".
  // Restore the goal itself checkpoint of beforeContent it will return the newly produced document/delete —
  // fork Share workspace with the parent, and the parent’s product is lost (most evident when the latest response is split).
  // message fork Only cancelled fork after the point checkpoint; explicit checkpoint The goal (/fork latest,
  // targetCheckpointId)still retained"Back to that checkpoint before modification"of rewind the language.
  if (options.targetMessageId && !options.targetCheckpointId) {
    return await forkWorkspaceAtMessage.call(this, {
      abortSignal: options.abortSignal,
      forkedSessionId: options.forkedSessionId,
      sourceCommandId: options.sourceCommandId,
      targetMessageId: options.targetMessageId,
      traceContext,
    });
  }

  const sessionEvents = await this.eventStore.getEvents(this.sessionId);
  const checkpoint = selectCheckpointForRewind(sessionEvents, options.targetCheckpointId);

  if (!checkpoint) {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      options.targetCheckpointId
        ? `Checkpoint not found: ${options.targetCheckpointId}`
        : "No workspace checkpoint is available yet.",
      {
        context: {
          targetCheckpointId: options.targetCheckpointId,
          targetMessageId: options.targetMessageId,
        },
        recoverable: true,
      },
    );
  }

  if (!this.sessionStore || !this.artifactStore || !this.fileSystemPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Fork requires session, artifact, and file-system adapters.",
      {
        context: {
          hasArtifactStore: Boolean(this.artifactStore),
          hasFileSystemPort: Boolean(this.fileSystemPort),
          hasSessionStore: Boolean(this.sessionStore),
        },
        recoverable: true,
      },
    );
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

  const read = await this.artifactStore.readToolResultArtifact(
    {
      uri: checkpoint.snapshotRef,
      trace: traceContext,
    },
    { signal: options.abortSignal },
  );
  const artifact = parseWorkspaceCheckpointArtifact(JSON.parse(read.content));
  const parentMessages = await this.sessionStore.messages({ sessionID: this.sessionId });
  // After the re-edit session store will be retained rewind The old branch.
  // fork The history must be based on active branch, Otherwise the sub-session will be brought back to the old prompt and was cancelled assistant.
  const forkSourceMessages = forkSourceMessagesForSession(parentMessages, parentSession);
  const targetMessageIdResolved = checkpoint.targetMessageId ?? checkpoint.messageId;
  const targetIndex = forkSourceMessages.findIndex(
    (message) => message.info.id === targetMessageIdResolved,
  );
  if (targetIndex < 0) {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      `Checkpoint message not found in session store: ${targetMessageIdResolved}`,
      {
        context: {
          checkpointId: checkpoint.checkpointId,
          messageId: targetMessageIdResolved,
        },
        recoverable: true,
      },
    );
  }

  const forkHistoryEndIndex = resolveForkHistoryEndIndex(forkSourceMessages, targetIndex, false);
  const forkHistoryMessages = buildForkHistoryMessages(parentMessages, forkSourceMessages, targetIndex, forkHistoryEndIndex);
  const preparation = prepareWorkspaceFork(this, artifact.files, traceContext, options.abortSignal);
  const result = await commitAtomicConversationFork(this, {
    forkedSessionId: options.forkedSessionId, sourceCommandId: options.sourceCommandId,
    parentSession, messages: forkHistoryMessages, targetMessageId: targetMessageIdResolved,
    goalBoundary: await resolveLegacyForkGoalBoundary(this, forkHistoryMessages),
    traceContext, beforeCommit: preparation.beforeCommit, rollbackPreparation: preparation.rollbackPreparation,
    restoredFileCount: () => preparation.restoredFiles().length,
    noticeText: () => formatWorkspaceForkNoticeBody({checkpoint, parentSessionId: this.sessionId, restoredFiles: preparation.restoredFiles()}),
  });
  return {...result, checkpoint, targetCheckpointId: checkpoint.checkpointId, restoredFiles: preparation.restoredFiles(),
    response: `${result.response} Restored ${preparation.restoredFiles().length} workspace files to checkpoint ${checkpoint.checkpointId}.`};
}

export async function loadCheckpointMessagePreviews(
  this: AgentRuntimeInternal,
): Promise<Map<MessageId, string>> {
  if (!this.sessionStore) return new Map();

  const messages = await this.sessionStore.messages({ sessionID: this.sessionId });
  const messagesById = new Map(messages.map((message) => [message.info.id, message]));
  const previews = new Map<MessageId, string>();

  for (const message of messages) {
    const source =
      message.info.role === "assistant" ? messagesById.get(message.info.parentID) : message;
    const preview = source ? previewTextFromMessage(source) : undefined;
    if (preview) {
      previews.set(message.info.id, preview);
    }
  }

  return previews;
}
