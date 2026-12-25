// Append context to a session without starting a turn (row 1856, specs/acp.md "Append context
// without a turn"). The items join the transcript and the model's history at once, so the next turn
// sees them, but nothing runs: no model request, no reply, no title generation, no prompt
// suggestions and no UserPromptSubmit hooks.
import {
  createMessageId,
  createPartId,
  type MessageId,
  type TraceContext,
} from "../deps.js";
import { realUserRuntimeMetadata } from "../../agent/message-history.js";
import { buildRuntimeUserEntriesFromTurn } from "../helpers/conversation.js";
import type { AgentRuntimeInternal } from "../internal.js";

export const APPEND_CONTEXT_MAX_ITEMS = 100;
export const APPEND_CONTEXT_MAX_TEXT_CHARS = 200_000;

export type AppendContextItem =
  /** A message that appears like one the user wrote. */
  | { kind: "message"; text: string }
  /** A raw history item with the role it should have in the model's context. */
  | { kind: "raw"; role: "user" | "assistant"; text: string };

export interface AppendContextResult {
  messageIds: string[];
}

export class AppendContextRefusedError extends Error {
  override readonly name = "AppendContextRefusedError";
}

export async function appendContextItems(
  this: AgentRuntimeInternal,
  items: readonly AppendContextItem[],
  options: { traceContext?: TraceContext } = {},
): Promise<AppendContextResult> {
  if (items.length === 0 || items.length > APPEND_CONTEXT_MAX_ITEMS) {
    throw new AppendContextRefusedError(`Append between 1 and ${APPEND_CONTEXT_MAX_ITEMS} items.`);
  }
  for (const item of items) {
    if (item.text.trim().length === 0 || item.text.length > APPEND_CONTEXT_MAX_TEXT_CHARS) {
      throw new AppendContextRefusedError(`Each item needs text of 1 to ${APPEND_CONTEXT_MAX_TEXT_CHARS} characters.`);
    }
  }
  if (this.activeTurn) {
    throw new AppendContextRefusedError("A turn is running; append context between turns.");
  }
  const traceContext = options.traceContext ?? this.rootTraceContext;
  // The session is created in the store when this is its first content; the first item names it.
  await this.ensureSessionPersisted(items[0]!.text, traceContext);

  // The first turn builds the model history from the context sources; items appended before that
  // would be replaced by it, so the context is built now.
  await this.ensureContextInitialized(traceContext);

  const messageIds: string[] = [];
  for (const item of items) {
    const messageId = createMessageId() as MessageId;
    if (item.kind === "raw" && item.role === "assistant") {
      const created = Date.now();
      this.messageHistory.addAssistant(item.text);
      await this.persistAssistantMessage(
        messageId,
        (this.latestConversationMessageId ?? messageId) as MessageId,
        created,
        { completed: created, finish: "stop" },
        traceContext,
      );
      await this.persistPart(
        {
          id: createPartId(),
          sessionID: this.sessionId,
          messageID: messageId,
          type: "text",
          text: item.text,
          time: { start: created, end: created },
        },
        traceContext,
      );
    } else {
      this.messageHistory.addEntries(
        buildRuntimeUserEntriesFromTurn(item.text, []).map((entry) =>
          entry.kind !== "attachment" ? { ...entry, metadata: realUserRuntimeMetadata() } : entry,
        ),
      );
      await this.persistUserPrompt(messageId, item.text, [], traceContext, {
        inputPresentation: undefined,
      });
    }
    messageIds.push(String(messageId));
  }
  return { messageIds };
}
