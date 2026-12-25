// Transcript → SessionEvent The synthesis ( reduce(transcript) ≡ reduce(events)").
//
// The motivation: v4 Projections are the source of events, but some historical mutations (pure dialogue) fork copy message Not copied event,
// rewind Cut just moving message The book will give session The event logs cannot be covered transcript. Cold subscription
// Hydration does not recover event history from the event log ("fork-child history").
//
// This module is message of the transcript the opposite becomes reducer
// can be consumed SessionEvent the sequence —
// Repeat the whole set ProductProjection Logic, no need to write anymore message→row The parallel assembly.
// Synthesized events serve "view rebuilding": you only need to produce the smallest sequence that is "reconnect-equal" to the real event flow.
// v4 Cold recovery can only be restored ProductProjection The event is known; if transcript in
// tool/reasoning/subagent/compact part Without reverse synthesis, the historical visible operation mode after reactivation will disappear from the fast picture.
import { isAbsolute } from "node:path";
import { aiAttributionSchema, type AiAttribution } from "@orvlet/shared/ai-participants";
import { storedTaskShareRef } from "@orvlet/shared/task-share-history";
import type { BackgroundResultOriginMeta, MessagePart, MessageWithParts, TurnInputIntentMetadata } from "@orvlet/contracts";
import { getConversationModelOnlyTurnTriggerSource, getConversationMessageProjectionPolicy } from "@orvlet/shared";
import { conversationInputIntentSchema, workflowNotificationMetaSchema } from "@orvlet/shared/orvlet-protocol-v4";
import {
  isRealUserTurnStarter,
  workflowLaunchOfMessage,
} from "./transcript-hydration-message-facts.js";


export function parseJsonObject(input: string | undefined): Record<string, unknown> | null {
  if (!input) return null;
  try {
    const parsed = JSON.parse(input) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function stringField(
  source: Record<string, unknown> | undefined | null,
  key: string,
): string | undefined {
  const value = source?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The atomic fork writes its own system notice after the copied messages. Earlier
 * inherited notices have a different origin and cannot establish the direct parent. */
export function withForkImagePreviews(
  messages: readonly MessageWithParts[],
  sessionId: string,
): readonly MessageWithParts[] {
  let fork: { index: number; parent: string } | undefined;
  for (const [index, { info, parts }] of messages.entries()) {
    if (info.sessionID !== sessionId || info.role !== "assistant" ||
        info.semantics?.origin !== "system" || info.semantics.kind !== "timeline_event") continue;
    const origin = info.metadata?.forkOrigin;
    if (!origin || typeof origin !== "object" || !("parentSessionId" in origin) ||
        !("targetMessageId" in origin)) continue;
    for (const part of parts) {
      if (part.type !== "timeline" || part.timelineType !== "session_fork" ||
          part.status !== "completed" || part.sessionID !== sessionId || part.messageID !== info.id ||
          !part.parentSessionId || part.parentSessionId === sessionId ||
          part.parentSessionId !== origin.parentSessionId || !part.targetMessageId ||
          part.targetMessageId !== origin.targetMessageId) continue;
      if (fork) return messages;
      fork = { index, parent: part.parentSessionId };
    }
  }
  if (!fork) return messages;
  const { index: boundary, parent } = fork;
  return messages.map((message, index) => {
    const { info, parts } = message;
    if (index >= boundary || info.sessionID !== sessionId || !isRealUserTurnStarter(message) ||
        info.semantics?.origin !== "real_user" || info.semantics.kind !== "user_prompt" ||
        info.semantics.uiVisibility !== "visible") return message;
    const origin = info.metadata?.forkOrigin;
    if (!origin || typeof origin !== "object" || !("sessionId" in origin) ||
        origin.sessionId !== parent || !("messageId" in origin) ||
        typeof origin.messageId !== "string" || !origin.messageId) return message;
    const files = parts.filter((part) => part.type === "file");
    if (!files.length) return message;
    const intent = conversationInputIntentSchema.safeParse(info.metadata?.conversationInputIntent);
    if (!intent.success || files.length !== intent.data.attachments.length) return message;
    let changed = false;
    const attachments = intent.data.attachments.map((attachment, position) => {
      const file = files[position]!;
      if (attachment.previewRef !== undefined || !attachment.mime.startsWith("image/") ||
          !isAbsolute(attachment.ref) || file.sessionID !== sessionId || file.messageID !== info.id ||
          !file.mime.startsWith("image/") || file.source?.type !== "file" ||
          file.source.path !== attachment.ref || file.metadata?.originalUrl !== attachment.ref ||
          file.metadata.storageKind !== "artifact" || file.metadata.recoverability !== "provider_ready" ||
          file.metadata.artifactUri !== file.url || !storedTaskShareRef(file.url, parent)) return attachment;
      changed = true;
      return { ...attachment, previewRef: file.url };
    });
    if (!changed) return message;
    const metadata = { ...info.metadata, conversationInputIntent: { ...intent.data, attachments } };
    return { ...message, info: { ...info, metadata } };
  });
}

export function inputIntentOfMessage(message: MessageWithParts): TurnInputIntentMetadata | undefined {
  const fullIntent = conversationInputIntentSchema.safeParse(
    message.info.metadata?.conversationInputIntent,
  );
  if (fullIntent.success) {
    const value = fullIntent.data;
    return {
      sourceCommandId: value.sourceCommandId,
      queueItemId: value.queueItemId,
      clientId: value.clientId,
      kind: value.kind,
      // Seeed text to show the facts; goal of canonical objective Only to read permanently intent.text,
      // Prohibited from `/goal replace ...` Make the text a little bit/Keyword analysis.
      text: value.text,
      ...(value.modelSelection ? { modelSelection: value.modelSelection } : {}),
      ...(value.mode ? { mode: value.mode } : {}),
      ...(value.planEnabled !== undefined ? { planEnabled: value.planEnabled } : {}),
      ...(value.useModelCardDefaults === true ? { useModelCardDefaults: true } : {}),
      ...(value.turnOrigin === "remote-bridge" ? { turnOrigin: "remote-bridge" as const } : {}),
      admissionSeq: value.order.admissionSeq,
      admittedAt: value.admittedAt,
      requestedDelivery: value.delivery.requested,
      admittedDelivery: value.delivery.admitted,
      ...(value.order.queuePosition !== undefined
        ? { queuePosition: value.order.queuePosition }
        : {}),
      ...(value.delivery.fallbackReasonCode
        ? { fallbackReasonCode: value.delivery.fallbackReasonCode }
        : {}),
      ...(value.attachments.length > 0 ? { attachmentRefs: value.attachments } : {}),
      ...(value.provenance ? { provenance: value.provenance } : {}),
    };
  }

  // Only permanent before compatibility metadata seed of transcript; New writing all the full facts above.
  const value = message.info.metadata?.inputIntent;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const intent = value as Record<string, unknown>;
  if (
    typeof intent.sourceCommandId !== "string" ||
    typeof intent.queueItemId !== "string" ||
    typeof intent.clientId !== "string" ||
    (intent.kind !== "sendText" && intent.kind !== "sendGoalCommand") ||
    typeof intent.admissionSeq !== "number" ||
    typeof intent.admittedAt !== "number" ||
    (intent.requestedDelivery !== "auto" &&
      intent.requestedDelivery !== "startNow" &&
      intent.requestedDelivery !== "queue" &&
      intent.requestedDelivery !== "guide") ||
    (intent.admittedDelivery !== "startNow" &&
      intent.admittedDelivery !== "queue" &&
      intent.admittedDelivery !== "guide")
  ) {
    return undefined;
  }
  return value as TurnInputIntentMetadata;
}

/**
 * Who answered a turn (specs/multi-ai-chat.md). A turn from before attribution has none: its stored
 * model fields cannot tell an external agent's turn from the built-in agent's, so nothing is guessed.
 */
export function aiAttributionOfMessage(message: MessageWithParts): AiAttribution | undefined {
  const stamped = aiAttributionSchema.safeParse(message.info.metadata?.ai);
  return stamped.success ? stamped.data : undefined;
}

export function executionKindOfMessage(message: MessageWithParts): "agent" | "controlOnly" | undefined {
  const value = message.info.metadata?.executionKind;
  return value === "agent" || value === "controlOnly" ? value : undefined;
}

/**
 * The engine adds the text to the starting point: the hot route it is in TurnStarted to the up,
 * Cold route from user messages metadata read the same field. Only
 * recognize non-negative total numbers — other shapes are processed by
 * absence (there is better to display more).
 */
export function epilogueStartOfMessage(message: MessageWithParts): number | undefined {
  const value = message.info.metadata?.epilogueStart;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Additional rendering: FilePart → TurnStarted The information is presented ( TurnAttachmentMeta).
 * Cold subscription/fork-child the historical attachment transcript the
 * reverse synthesis — and live the same project entrance
 * (buildUserInputRow), guaranteed cold/The heat route is consistent.
 */
export function attachmentMetasOfMessage(
  parts: readonly MessagePart[],
): Array<{ fileName: string; mime: string; bytes: number; ref?: string }> {
  const fileParts = parts.filter(
    (part): part is Extract<MessagePart, { type: "file" }> => part.type === "file",
  );
  return fileParts.map((part, index) => {
    const urlIsStableRef = part.url.length > 0 && !part.url.startsWith("data:");
    const basenameFromUrl = urlIsStableRef ? (part.url.split(/[\\/]/).pop() ?? "") : "";
    return {
      fileName: part.filename ?? (basenameFromUrl || `attachment-${index + 1}`),
      mime: part.mime,
      bytes: part.metadata?.sizeBytes ?? 0,
      ...(urlIsStableRef ? { ref: part.url } : {}),
    };
  });
}

export function forkContextOfMessage(message: MessageWithParts):
  | {
      parentSessionId: string;
      restoredFileCount?: number;
      targetCheckpointId?: string;
      targetMessageId?: string;
    }
  | undefined {
  for (const part of message.parts) {
    if (part.type === "timeline" && part.timelineType === "session_fork") {
      return {
        parentSessionId: String(part.parentSessionId),
        ...(typeof part.restoredFileCount === "number"
          ? { restoredFileCount: part.restoredFileCount }
          : {}),
        ...(part.targetCheckpointId ? { targetCheckpointId: part.targetCheckpointId } : {}),
        ...(part.targetMessageId ? { targetMessageId: String(part.targetMessageId) } : {}),
      };
    }
    const metadata = part.type === "text" ? part.metadata : undefined;
    const context = forkContextFromMetadata(metadata);
    if (context) return context;
  }
  return message.info.role === "user" ? forkContextFromMetadata(message.info.metadata) : undefined;
}

export function forkContextFromMetadata(metadata: Record<string, unknown> | undefined):
  | {
      parentSessionId: string;
      restoredFileCount?: number;
      targetCheckpointId?: string;
      targetMessageId?: string;
    }
  | undefined {
  const forkContext = metadata?.forkContext;
  if (typeof forkContext !== "object" || forkContext === null || Array.isArray(forkContext)) {
    return undefined;
  }
  const context = forkContext as Record<string, unknown>;
  if (context.kind !== "session_fork" || typeof context.parentSessionId !== "string") {
    return undefined;
  }
  return {
    parentSessionId: context.parentSessionId,
    ...(typeof context.restoredFileCount === "number"
      ? { restoredFileCount: context.restoredFileCount }
      : {}),
    ...(typeof context.targetCheckpointId === "string"
      ? { targetCheckpointId: context.targetCheckpointId }
      : {}),
    ...(typeof context.targetMessageId === "string"
      ? { targetMessageId: context.targetMessageId }
      : {}),
  };
}

export function isForkTimelineMessage(message: MessageWithParts): boolean {
  return (
    getConversationMessageProjectionPolicy(message) === "timelineOnly" &&
    forkContextOfMessage(message) !== undefined
  );
}

// ── model-only Wake up the wheel──
// live The path background wake / goal continuation using TurnStarted(inputVisibility=
// model-only) Open independent wheels; cold roads cannot take such synthetic user Go through, let it go after assistant and enter
// The last round — live/cold the structure must be coherent source by
// shared projection policy
// The only maintenance; compact summary / rewind notice Untouched by the provokation synthetic context It does not run the wheels.

// ── guide steer The Union──
// drain Persistence user message with metadata.turnSteerDelivery: guide=The current wheel
// (not the border, queue=The Independent Wheel (Real) starter, and live It is consistent). legacy No signs queue.
export function steerDeliveryOfMessage(message: MessageWithParts): "guide" | "queue" | null {
  if (message.info.role !== "user") return null;
  const metadata = (message.info as { metadata?: unknown }).metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const delivery = (metadata as Record<string, unknown>).turnSteerDelivery;
  return delivery === "guide" || delivery === "queue" ? delivery : null;
}

/**
 * Rule of law: real user starter (guide steer except for — the current
 * round (or model-only
 * The awakening ( background wake / goal continuation Each one round).
 * Note to: live The “Status” ( active loop Unfinished notification to the current wheel) Cold route cannot be from permanent
 * Differentiate facts, united by borders — not lost, no air bubble, only
 * rounded with live there are known differences in the flow scene.
 */
export function isTurnBoundaryStarter(message: MessageWithParts): boolean {
  if (isRealUserTurnStarter(message)) {
    return steerDeliveryOfMessage(message) !== "guide";
  }
  // The start wheel is visible controlOnly The user wheel, must be as the limit to let the first round of output collection stop here (one session one) run down
  // It was the first message, but literally it remains an independent round of boundaries and cannot be joined into a round).
  if (workflowLaunchOfMessage(message)) return true;
  return getConversationModelOnlyTurnTriggerSource(message) !== null;
}

export function backgroundResultOriginMetaOfMessage(
  message: MessageWithParts,
): BackgroundResultOriginMeta | undefined {
  const messageMetadata = message.info.metadata;
  const partMetadata = message.parts.find((part) => part.type === "text")?.metadata;
  const candidate = messageMetadata?.originMeta ?? partMetadata?.originMeta;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
  const record = candidate as Record<string, unknown>;
  const backgroundSource = record.backgroundSource;
  const workId = typeof record.workId === "string" ? record.workId.trim() : "";
  const title = typeof record.title === "string" ? record.title.trim() : "";
  // Three values and BackgroundResultOriginMeta Keeping the synchronic ( contracts/src/events/session.events.ts).
  // "workflow" is workflow run (workId ≡ runId): to lose it, workflow The result will be after the cold recovery
  // The silence is degraded into a title-free model-only News, tool card→The link key on the detail page is lost.
  if (
    (backgroundSource !== "bash" &&
      backgroundSource !== "subagent" &&
      backgroundSource !== "workflow") ||
    !workId ||
    !title
  ) {
    return undefined;
  }
  // manifest The load ( workflowNotification)It is also a cold recovery: here if you only read the three-base fields, after the cold recovery
  // The cargo is lost — manifest return to the naked title line shared of
  // zod schema examination and deformation **only carrying**
  // The base field, never throw: this is a projected rebuilding path, a bad load should not hang the whole cold recovery.
  const workflowNotification = parseWorkflowNotificationMeta(record.workflowNotification);
  return {
    backgroundSource,
    title,
    workId,
    ...(workflowNotification ? { workflowNotification } : {}),
  };
}

/** Defence Analysis manifest Load: Deformed / The absence is back undefined (The calling party, according to this, leaves the field absent), never leaves. */
export function parseWorkflowNotificationMeta(
  value: unknown,
): BackgroundResultOriginMeta["workflowNotification"] {
  if (value === undefined || value === null) return undefined;
  const parsed = workflowNotificationMetaSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
