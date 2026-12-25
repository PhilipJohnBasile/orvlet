// editAssistantMessage (specs/assistant-message-edit.md): replace the answer and/or thinking text of one
// finished assistant message through the runtime, which persists it, rebuilds the model history and
// announces the edit. The handler only resolves the row to its transcript message and relays rejections.
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { MessageId } from "@orvlet/contracts";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";
import { V4RowTranslationError } from "./row-translation-error.js";

class V4AssistantEditRejectedError extends Error {
  constructor(readonly reasonCode: string) {
    super(`editAssistantMessage rejected: ${reasonCode}`);
    this.name = "V4AssistantEditRejectedError";
  }
}

async function editAssistantMessage(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["editAssistantMessage"];
  const record = requireRecord(host, envelope.sessionId);
  const resolution = host.resolveRowActionTarget?.(
    record.app.sessionId,
    payload.target,
    "editAssistantMessage",
  );
  if (!resolution?.ok || !resolution.messageId || resolution.row.kind !== "assistantText") {
    throw new V4RowTranslationError("editAssistantMessage", payload.target.rowId);
  }
  // A running turn owns the transcript tail: the edit waits for the user to stop or for the turn to end.
  if (record.activeAbortController) throw new V4AssistantEditRejectedError("guard.assistantEditTurnActive");
  const result = await record.app.runtime.editAssistantMessage({
    messageId: resolution.messageId as MessageId,
    ...(payload.text !== undefined ? { text: payload.text } : {}),
    ...(payload.reasoning !== undefined ? { reasoning: payload.reasoning } : {}),
    traceContext: record.traceContext,
  });
  if (!result.ok) throw new V4AssistantEditRejectedError(result.reasonCode);
  return undefined;
}

export const assistantEditHandlers = { editAssistantMessage };
