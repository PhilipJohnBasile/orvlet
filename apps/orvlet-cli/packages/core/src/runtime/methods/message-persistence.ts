import type { AiAttribution } from "@orvlet/shared/ai-participants";
import type { ModelInputMessage, RuntimeInputPresentation } from "@orvlet/contracts";
import { createModelId, createModelProviderId } from "@orvlet/contracts";
import { SessionEventType, createPartId, traceContextToLogContext } from "../deps.js";
import type {
  EnvInfo, MessageId,
  MessagePart,
  MessageVisibility,
  Model,
  SessionId,
  SessionProjection,
  SessionStorePort,
  TraceContext,
  SyntheticUserMessageSource,
  TurnInputIntentMetadata,
  TurnExecutionKind,
} from "../deps.js";
import { emptyTokenUsageInfo, toTokenUsageInfo } from "../helpers/index.js";
import type { ResolvedTurnAttachment } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  buildSyntheticUserNoticeMessageMetadata,
  buildSyntheticUserNoticePartMetadata,
  buildSyntheticUserNoticeSemantics,
} from "./synthetic-notice-metadata.js";
import { buildPersistedConversationInputIntent } from "./input-intent-persistence.js";
import { reportTranscriptSaveDisabled, reportTranscriptSaveFailure } from "./transcript-save-state.js";
import { buildProjectionAnchor, mapSyntheticSourceToAnchorOrigin } from "./projection-anchor.js";

export async function persistUserPrompt(
  this: AgentRuntimeInternal,
  messageID: MessageId,
  input: string,
  attachments: ResolvedTurnAttachment[] | undefined,
  traceContext: TraceContext,
  options?: {
    /**
     * drain: the injected input persists the translation meaning as a permanent fact (metadata.turnSteerDelivery),
     * the "cold recovery" queue = the independent wheel / guide = the current round of the United Nations, and the live structure stays consistent.
     */
    steerDelivery?: "guide" | "queue";
    inputPresentation?: RuntimeInputPresentation;
    /**
     * Promotion atomicity: given an accounting id and store, when supported, the accounting is promoted
     * and message/parts are persisted in the same transaction — eliminating the window where a queue is consumed but the transcript has no
     * user message ("the old orphan window" drained by the trans store with no transaction).
     */
    sessionInputId?: string;
    /** V4 command: it must be present; it must pass CLI admission, and it cannot change to a new id at drain time. */
    sourceCommandId?: string;
    clientId?: string;
    intent?: TurnInputIntentMetadata;
    /** The execution meaning required for cold recovery; it cannot exist only in the live TurnStarted. */
    executionKind?: TurnExecutionKind;
    /** The engine adds the text at the starting point; it also remains for cold recovery. */
    epilogueStart?: number;
    /** A private `!!command` message: never given to a model (specs/composer-context-references.md). */
    privateShell?: boolean;
    /** Who carries out this turn (specs/multi-ai-chat.md); cold hydration reads it back. */
    ai?: AiAttribution;
  },
): Promise<void> {
  this.latestConversationMessageId = messageID;
  if (!this.sessionStore) return;

  const created = Date.now();
  const tools = Object.fromEntries(this.getTools().map((tool) => [tool.name, true]));
  const conversationInputIntent = buildPersistedConversationInputIntent(
    input,
    options?.intent,
    "drained",
  );
  const message: Parameters<SessionStorePort["saveMessage"]>[0] = {
    id: messageID,
    sessionID: this.sessionId,
    role: "user",
    time: {
      created,
    },
    agent: this.config.agentName ?? "orvlet-agent",
    modelSelection: this.getSessionModelSelection(),
    contextSnapshot: buildPersistedContextSnapshot(this.config.envInfo),
    semantics: {
      origin: "real_user",
      kind: "user_prompt",
      ...(options?.privateShell ? { source: "composer_shell_private" } : {}),
      uiVisibility: "visible",
      providerVisibility: options?.privateShell ? "hidden" : "visible",
      transcriptVisibility: "visible",
    },
    anchor: buildProjectionAnchor(
      traceContext,
      "realUser",
      options?.intent?.sourceCommandId ?? options?.sourceCommandId,
    ),
    system: this.config.systemPrompt,
    tools,
    ...(options?.inputPresentation ||
    options?.steerDelivery ||
    options?.clientId ||
    options?.intent ||
    options?.executionKind ||
    options?.ai ||
    options?.epilogueStart !== undefined
      ? {
          metadata: {
            ...(options?.ai ? { ai: options.ai } : {}),
            ...(options?.steerDelivery ? { turnSteerDelivery: options.steerDelivery } : {}),
            ...(options?.inputPresentation ? { inputPresentation: options.inputPresentation } : {}),
            ...(options?.intent ? { inputIntent: options.intent } : {}),
            ...(conversationInputIntent ? { conversationInputIntent } : {}),
            ...((options?.intent?.clientId ?? options?.clientId)
              ? { inputClientId: options?.intent?.clientId ?? options?.clientId }
              : {}),
            ...(options?.executionKind ? { executionKind: options.executionKind } : {}),
            ...(options?.epilogueStart === undefined
              ? {}
              : { epilogueStart: options.epilogueStart }),
          },
        }
      : {}),
  };
  const parts: MessagePart[] = [
    {
      id: createPartId(),
      sessionID: this.sessionId,
      messageID,
      type: "text",
      text: input,
      time: {
        start: created,
        end: created,
      },
    },
    ...(attachments ?? []).map(
      (attachment): MessagePart => ({
        id: createPartId(),
        sessionID: this.sessionId,
        messageID,
        type: "file",
        mime: attachment.mime,
        filename: attachment.filename,
        url: attachment.url,
        source: attachment.source,
        metadata: attachment.metadata,
      }),
    ),
  ];

  if (options?.sessionInputId && this.sessionStore.promoteSessionInput) {
    await this.sessionStore.promoteSessionInput({
      id: options.sessionInputId,
      sessionID: this.sessionId,
      message,
      parts,
    });
    this.logger?.debug("Session input promoted", {
      ...traceContextToLogContext(traceContext),
      event: "session_input.promoted",
      messageId: messageID,
      module: "core.runtime",
      sessionInputId: options.sessionInputId,
      status: "completed",
    });
    const sourceCommandId =
      options.intent?.sourceCommandId ?? options.sourceCommandId ?? options.sessionInputId;
    // After the promotion transaction is submitted: only the gateway can release the live-input pin at this boundary.
    // If queue remove/TurnStarted clears it, LRU churn will flush the transcript; unfortunately, when it has not yet landed
    // commands/query Degraded to unknown, Repeat the same input.
    await this.appendEvent(
      this.createEvent(
        SessionEventType.SessionInputPromoted,
        {
          pendingInputId: options.sessionInputId,
          sourceCommandId,
          messageId: messageID,
        },
        traceContext,
      ),
      traceContext,
    );
    return;
  }

  await this.persistMessage(message, traceContext);
  for (const part of parts) {
    await this.persistPart(part, traceContext);
  }
}

export async function persistSyntheticUserNotice(
  this: AgentRuntimeInternal,
  messageID: MessageId,
  text: string,
  traceContext: TraceContext,
): Promise<void> {
  await this.persistSyntheticUserNoticeForSession({
    messageID,
    sessionId: this.sessionId,
    source: "rewind",
    text,
    traceContext,
  });
}

export async function persistSyntheticUserNoticeForSession(
  this: AgentRuntimeInternal,
  options: {
    messageID: MessageId;
    sourceCommandId?: string;
    sessionId: SessionId;
    source: SyntheticUserMessageSource;
    text: string;
    traceContext: TraceContext;
    /** Additional structures metadata, will be with `{ source }` Combination is written part.metadata Up to, to UI Identify the type of message. */
    metadata?: Record<string, unknown>;
    visibility?: MessageVisibility;
  },
): Promise<void> {
  if (options.sessionId === this.sessionId) {
    this.latestConversationMessageId = options.messageID;
  }
  if (!this.sessionStore) return;

  const created = Date.now();
  const visibility = options.visibility ?? "model-only";
  const messageMetadata = buildSyntheticUserNoticeMessageMetadata(
    options.source,
    visibility,
    options.metadata,
  );
  const partMetadata = buildSyntheticUserNoticePartMetadata(
    options.source,
    visibility,
    options.metadata,
  );
  await this.persistMessage(
    {
      id: options.messageID,
      sessionID: options.sessionId,
      role: "user",
      time: {
        created,
      },
      agent: this.config.agentName ?? "orvlet-agent",
      metadata: messageMetadata,
      modelSelection: this.getSessionModelSelection(),
      semantics: buildSyntheticUserNoticeSemantics(options.source, visibility),
      anchor: buildProjectionAnchor(
        options.traceContext,
        mapSyntheticSourceToAnchorOrigin(options.source),
        options.sourceCommandId,
      ),
      source: options.source,
      system: this.config.systemPrompt,
      synthetic: true,
      tools: Object.fromEntries(this.getTools().map((tool) => [tool.name, true])),
      visibility,
    },
    options.traceContext,
  );
  await this.persistPart(
    {
      id: createPartId(),
      sessionID: options.sessionId,
      messageID: options.messageID,
      type: "text",
      text: options.text,
      synthetic: true,
      time: {
        start: created,
        end: created,
      },
      metadata: partMetadata,
    },
    options.traceContext,
  );
}

export async function persistAssistantMessage(
  this: AgentRuntimeInternal,
  messageID: MessageId,
  parentID: MessageId,
  created: number,
  update:
    | {
        appendedMessages?: ModelInputMessage[];
        completed?: number;
        error?: { name: string; data?: Record<string, unknown> };
        finish?: string;
        signedReasoningReset?: boolean;
        tokens?: ReturnType<typeof toTokenUsageInfo>;
        /** How an AssistantDisplay hook made the message show (specs/hooks.md, "Display hooks"). */
        assistantDisplay?: { text?: string; hidden?: true };
        /** An external agent's message: it never takes the task's selected model (specs/multi-ai-chat.md). */
        ai?: AiAttribution; structured?: unknown;
      }
    | undefined,
  traceContext: TraceContext,
  model?: Model,
): Promise<void> {
  this.latestConversationMessageId = messageID; this.latestAssistantMessageId = messageID;
  if (traceContext.turnId) this.latestAssistantTurnId = traceContext.turnId;
  if (!this.sessionStore) return;
  const selection = update?.ai ? undefined : this.getSessionModelSelection();
  const providerId =
    model?.providerId ?? (selection && createModelProviderId(selection.providerId));
  const modelId = model?.modelId ?? (selection && createModelId(selection.modelId));

  await this.persistMessage(
    {
      id: messageID,
      sessionID: this.sessionId,
      role: "assistant",
      time: {
        created,
        completed: update?.completed,
      },
      error: update?.error,
      parentID,
      // The default model may be switched during the request; the model request path must be clearly entered to generate this
      // The default value is retained only to the existing non-passing model results synthetic/fallback The path.
      modelId,
      providerId,
      mode: this.config.mode ?? "build",
      planEnabled: this.getPlanEnabled(),
      agent: this.config.agentName ?? "orvlet-agent",
      path: {
        cwd: this.workingDirectory,
        // cwd can be Bash cd The change, root The session initial workspace identity must be retained.
        root: this.workspaceRoot,
      },
      cost: 0,
      tokens: update?.tokens ?? emptyTokenUsageInfo(),
      finish: update?.finish, ...(update?.structured !== undefined ? { structured: update.structured } : {}),
      ...(update?.appendedMessages?.length || update?.assistantDisplay || update?.ai || update?.signedReasoningReset
        ? {
            metadata: {
              ...(update.ai ? { ai: update.ai } : {}),
              ...(update.appendedMessages?.length ? { adapterAppendedMessages: update.appendedMessages } : {}),
              ...(update.assistantDisplay ? { assistantDisplay: update.assistantDisplay } : {}),
              ...(update.signedReasoningReset ? { signedReasoningReset: true } : {}),
            },
          }
        : {}),
      semantics: {
        origin: "agent_runtime",
        kind: "assistant_response",
        uiVisibility: "visible",
        providerVisibility: "visible",
        transcriptVisibility: "visible",
      },
      anchor: buildProjectionAnchor(traceContext),
    },
    traceContext,
  );
}

export async function persistMessage(
  this: AgentRuntimeInternal,
  input: Parameters<SessionStorePort["saveMessage"]>[0],
  traceContext: TraceContext,
  copyFrom?: Parameters<SessionStorePort["saveMessage"]>[1],
): Promise<void> {
  if (!this.sessionStore) return reportTranscriptSaveDisabled(this, traceContext);
  const store = this.sessionStore;
  const operation = {
    kind: "message" as const,
    run: () => store.saveMessage(input, copyFrom),
    onFailure: (error: unknown) => reportTranscriptSaveFailure(this, error, traceContext),
  };
  try {
    if (this.transcriptWrites) {
      const landed = await this.transcriptWrites.write(operation);
      if (!landed) return;
    } else {
      await operation.run();
    }
  } catch (error) {
    await operation.onFailure(error);
    throw error;
  }
  this.logger?.debug("Session message persisted", {
    ...traceContextToLogContext(traceContext),
    event: "session.message.persisted",
    messageId: input.id,
    module: "core.runtime",
    role: input.role,
    status: "completed",
  });
}

export async function persistPart(
  this: AgentRuntimeInternal,
  input: MessagePart,
  traceContext: TraceContext,
  copyFrom?: Parameters<SessionStorePort["savePart"]>[1],
): Promise<void> {
  if (!this.sessionStore) return reportTranscriptSaveDisabled(this, traceContext);
  const store = this.sessionStore;
  const operation = {
    kind: "part" as const,
    run: () => store.savePart(input, copyFrom),
    onFailure: (error: unknown) => reportTranscriptSaveFailure(this, error, traceContext),
  };
  try {
    if (this.transcriptWrites) {
      const landed = await this.transcriptWrites.write(operation);
      if (!landed) return;
    } else {
      await operation.run();
    }
  } catch (error) {
    await operation.onFailure(error);
    throw error;
  }
  this.logger?.debug("Session part persisted", {
    ...traceContextToLogContext(traceContext),
    event: "session.part.persisted",
    messageId: input.messageID,
    module: "core.runtime",
    partId: input.id,
    partType: input.type,
    status: "completed",
  });
}

function buildPersistedContextSnapshot(envInfo: EnvInfo | undefined): { envInfo: EnvInfo } | undefined {
  return envInfo ? { envInfo: { ...envInfo } } : undefined;
}

export async function rebuildProjection(this: AgentRuntimeInternal): Promise<SessionProjection> {
  const events = await this.eventStore.getEvents(this.sessionId);
  return this.eventReducer.reduce(events);
}
