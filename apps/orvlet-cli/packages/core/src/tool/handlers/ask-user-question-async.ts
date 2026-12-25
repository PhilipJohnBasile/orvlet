import { z } from "zod";
import { ASYNC_QUESTION_TOOL_NAME, asyncQuestionInputSchema } from "@orvlet/shared/orvlet-protocol-v4";
import type { ToolEntry } from "../types.js";
export const askUserQuestionAsyncToolEntry: ToolEntry = {
  capability: "Ask a clarification while continuing independent work",
  timeout: { defaultMs: 30000, maxMs: 30000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "The question was cancelled." },
  trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
  outputSchema: { type: "object" },
  permission: { permission: "userInteraction.askQuestionAsync", patternSources: ["toolName"], denyPriority: "beforeAsk", reason: "Show a clarification without performing an action", riskLevel: "low", sideEffectScope: "none", needsApproval: false },
  resultBudget: { maxInlineBytes: 2000, maxModelBytes: 2000, strategy: "truncate", preview: { maxBytes: 2000, direction: "head" } },
  metadata: {
    name: ASYNC_QUESTION_TOOL_NAME,
    description: "Ask a non-blocking clarification only when the user explicitly wants asynchronous questions and you can continue independent work. The user can answer later inline. Continue working without assuming an answer. Never use this for tool permission, plan approval, or authorization. Use AskUserQuestion when progress depends on the answer.",
    readOnly: true, destructive: false, concurrentSafe: true,
    requiresUserInteraction: false, needsApproval: false,
    sideEffectScope: "none", riskLevel: "low", timeoutMs: 30000, maxOutputBytes: 2000,
  },
  inputSchema: z.toJSONSchema(asyncQuestionInputSchema),
  runtimeInputSchema: asyncQuestionInputSchema,
  handler: async (input, context) => {
    if (context.automationTurn) throw new Error("Asynchronous questions are unavailable in automation turns.");
    asyncQuestionInputSchema.parse(input);
    return { questionId: context.toolCallId, status: "pending", message: "Your question is shown in the task. Keep working without assuming an answer. A user may explicitly submit an answer later as an ordinary message; this never grants tool permission." };
  },
  formatModelContent: (output) => JSON.stringify(output),
};
