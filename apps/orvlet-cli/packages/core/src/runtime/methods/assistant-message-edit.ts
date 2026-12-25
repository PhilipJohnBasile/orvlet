// Editing a finished assistant message (specs/assistant-message-edit.md): the answer text and the
// thinking text of one stored message are replaced in the transcript, the provider-visible history is
// rebuilt from the transcript (so the next model request carries the edit), and an
// `assistant_message_edited` event tells clients to update the rows. No turn runs; nothing else changes.
import { SessionEventType, hydrateMessageHistoryFromSession } from "../deps.js";
import type { MessageId, MessagePart, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { rebuildContextPrefix } from "./context-refresh.js";

export type AssistantMessageEditResult =
  | { ok: true; changed: boolean }
  | { ok: false; reasonCode: AssistantMessageEditRejection };

export type AssistantMessageEditRejection =
  | "guard.assistantEditTurnActive"
  | "guard.assistantEditTargetMissing"
  | "guard.assistantEditUnsupportedShape"
  | "guard.assistantEditEmpty"
  | "guard.assistantEditNothingToEdit";

export async function editAssistantMessage(
  this: AgentRuntimeInternal,
  options: { messageId: MessageId; text?: string; reasoning?: string; traceContext: TraceContext },
): Promise<AssistantMessageEditResult> {
  const store = this.sessionStore;
  if (!store) return { ok: false, reasonCode: "guard.assistantEditTargetMissing" };
  if (this.activeTurn || this.activeTurnStartReservation) {
    return { ok: false, reasonCode: "guard.assistantEditTurnActive" };
  }
  const messages = await store.messages({ sessionID: this.sessionId });
  const target = messages.find((message) => message.info.id === options.messageId);
  if (!target || target.info.role !== "assistant" || target.info.error) {
    return { ok: false, reasonCode: "guard.assistantEditTargetMissing" };
  }
  const textParts = target.parts.filter((part): part is Extract<MessagePart, { type: "text" }> => part.type === "text" && part.ignored !== true);
  const reasoningParts = target.parts.filter((part): part is Extract<MessagePart, { type: "reasoning" }> => part.type === "reasoning");
  // One answer and one thinking block per message: anything else has no single text to replace.
  if (textParts.length > 1 || reasoningParts.length > 1) {
    return { ok: false, reasonCode: "guard.assistantEditUnsupportedShape" };
  }
  const wantsText = options.text !== undefined;
  const wantsReasoning = options.reasoning !== undefined;
  if (!wantsText && !wantsReasoning) return { ok: false, reasonCode: "guard.assistantEditNothingToEdit" };
  if ((wantsText && textParts.length === 0) || (wantsReasoning && reasoningParts.length === 0)) {
    return { ok: false, reasonCode: "guard.assistantEditNothingToEdit" };
  }
  if ((wantsText && options.text!.trim().length === 0) || (wantsReasoning && options.reasoning!.trim().length === 0)) {
    return { ok: false, reasonCode: "guard.assistantEditEmpty" };
  }
  const textPart = textParts[0];
  const reasoningPart = reasoningParts[0];
  const textChanged = wantsText && textPart !== undefined && textPart.text !== options.text;
  const reasoningChanged = wantsReasoning && reasoningPart !== undefined && reasoningPart.text !== options.reasoning;
  if (!textChanged && !reasoningChanged) return { ok: true, changed: false };

  const written: MessagePart[] = [];
  const previousInfo = target.info;
  try {
    if (textChanged && textPart) {
      const next = { ...textPart, text: options.text! };
      await store.savePart(next);
      written.push(textPart);
    }
    if (reasoningChanged && reasoningPart) {
      // A provider signature binds the old thinking text; a replayed edit would be rejected, so the
      // signature is dropped and the edited text is replayed as plain thinking.
      const { metadata: _signed, ...unsigned } = reasoningPart;
      await store.savePart({ ...unsigned, text: options.reasoning! });
      written.push(reasoningPart);
    }
    // A display override (hook) described the old text; the edited text is the text shown.
    const metadata = previousInfo.metadata;
    if (textChanged && metadata && "assistantDisplay" in metadata) {
      const { assistantDisplay: _display, ...rest } = metadata;
      const { metadata: _old, ...infoWithoutMetadata } = previousInfo;
      await store.saveMessage({ ...infoWithoutMetadata, ...(Object.keys(rest).length > 0 ? { metadata: rest } : {}) });
    }
    await this.appendEvent(
      this.createEvent(
        SessionEventType.AssistantMessageEdited,
        {
          entityId: String(options.messageId),
          ...(textChanged ? { text: options.text! } : {}),
          ...(reasoningChanged ? { reasoning: options.reasoning! } : {}),
        },
        options.traceContext,
      ),
      options.traceContext,
    );
  } catch (error) {
    for (const part of written) await store.savePart(part).catch(() => undefined);
    await store.saveMessage(previousInfo).catch(() => undefined);
    throw error;
  }
  await rebuildHistoryFromTranscript(this, options.traceContext);
  this.logger?.info("Assistant message edited", {
    event: "assistant.message.edited",
    messageId: String(options.messageId),
    module: "core.runtime",
    reasoningChanged,
    status: "completed",
    textChanged,
  });
  return { ok: true, changed: true };
}

/** Rebuilds the provider-visible history from the transcript, honoring any rewind branch. */
async function rebuildHistoryFromTranscript(runtime: AgentRuntimeInternal, traceContext: TraceContext): Promise<void> {
  const store = runtime.sessionStore;
  if (!store) return;
  const [session, messages] = await Promise.all([
    store.getSession(runtime.sessionId),
    store.messages({ sessionID: runtime.sessionId }),
  ]);
  const revert = session?.revert;
  runtime.messageHistory.reset();
  await hydrateMessageHistoryFromSession({
    artifactStore: runtime.artifactStore,
    branchCutAfterMessageId: revert?.branchCutAfterMessageID,
    history: runtime.messageHistory,
    messages,
    rewindCreatedMessageId: revert?.createdMessageID,
    rewindKeptMessageIds: revert?.keptMessageIDs,
    rewindTargetMessageId: revert?.targetMessageID,
  });
  rebuildContextPrefix(runtime);
  runtime.injectTargetStateIntoMessageHistory(await runtime.readSessionTargetForContext(traceContext));
}
