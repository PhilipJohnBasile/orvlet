import { createPartId } from "../deps.js";
import type { MessageId, TraceContext } from "../deps.js";
import { toTokenUsageInfo } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeModelTextResult } from "../types.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { announceAssistantDisplay, runAssistantDisplayHooks } from "./hooks-assistant-display.js";

export async function persistToolModelStepFinish(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    assistantCreatedAt: number;
    assistantMessageId: MessageId;
    modelTraceContext: TraceContext;
    result: RuntimeModelTextResult;
  },
): Promise<void> {
  const model = state.model;
  if (!model) {
    throw new Error("Model-backed turn step finish requires the loop Model");
  }
  await runtime.persistPart(
    {
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: options.assistantMessageId,
      type: "step-finish",
      reason: options.result.finishReason,
      cost: 0,
      tokens: toTokenUsageInfo(options.result.usage),
    },
    options.modelTraceContext,
  );
  // AssistantDisplay hooks (specs/hooks.md, "Display hooks"): how the message is shown; the stored text stays.
  const display = await runAssistantDisplayHooks(runtime, {
    messageId: String(options.assistantMessageId),
    text: options.result.text,
    traceContext: options.modelTraceContext,
  });
  await runtime.persistAssistantMessage(
    options.assistantMessageId,
    state.currentUserMessageId,
    options.assistantCreatedAt,
    {
      completed: Date.now(),
      finish: options.result.finishReason,
      appendedMessages: options.result.appendedMessages,
      ...(options.result.signedReasoningReset ? { signedReasoningReset: true } : {}),
      tokens: toTokenUsageInfo(options.result.usage),
      ...(display ? { assistantDisplay: display } : {}),
    },
    options.modelTraceContext,
    model,
  );
  if (display) await announceAssistantDisplay(runtime, String(options.assistantMessageId), display, options.modelTraceContext);
}
