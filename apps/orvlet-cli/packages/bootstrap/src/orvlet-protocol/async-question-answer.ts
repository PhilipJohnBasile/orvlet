import type { SessionId, SessionStorePort } from "@orvlet/contracts";
import { modelVisibleMessages } from "@orvlet/shared";
import { ASYNC_QUESTION_TOOL_NAME, asyncQuestionInputSchema, type AsyncQuestionAnswer } from "@orvlet/shared/orvlet-protocol-v4";

function refuse(code: string, message: string): never {
  throw Object.assign(new Error(message), { reasonCode: `guard.asyncQuestion.${code}` });
}
/** Called within the existing CommandInbox per-session admission gate, before durable input save. */
export async function validateAsyncQuestionAnswer(store: SessionStorePort, sessionId: SessionId, answer: AsyncQuestionAnswer): Promise<void> {
  if (!store.listSessionInputs || !store.saveSessionInput) refuse("unavailable", "This task cannot persist an asynchronous answer.");
  const session = await store.getSession(sessionId);
  if (!session || session.taskType === "subagent_child" || session.taskType === "workflow_child") refuse("unavailable", "This task cannot accept an asynchronous answer.");
  const messages = modelVisibleMessages(await store.messages({ sessionID: sessionId }));
  const message = messages.find((candidate) => candidate.info.id === answer.messageId && candidate.info.role === "assistant");
  const parts = message?.parts.filter((part) => part.type === "tool" && part.callID === answer.toolCallId);
  const part = parts?.length === 1 ? parts[0] : undefined;
  if (!part || part.type !== "tool" || part.tool !== ASYNC_QUESTION_TOOL_NAME || part.state.status !== "completed") refuse("orphaned", "This question is no longer available in this task.");
  const parsed = asyncQuestionInputSchema.safeParse(part.state.input);
  if (!parsed.success || JSON.stringify(parsed.data) !== JSON.stringify(answer.question)) refuse("stale", "This question changed. Reload it before answering.");
  const inputs = await store.listSessionInputs({ sessionID: sessionId });
  for (const input of inputs) {
    const intent = input.payload.conversationInputIntent as { asyncQuestionAnswer?: AsyncQuestionAnswer } | undefined;
    const previous = intent?.asyncQuestionAnswer;
    if (previous?.messageId === answer.messageId && previous.toolCallId === answer.toolCallId) refuse("answered", "An answer was already submitted for this question. Send a correction as an ordinary message.");
  }
}
