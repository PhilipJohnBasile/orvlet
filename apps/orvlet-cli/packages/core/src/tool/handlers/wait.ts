import {
  SessionEventType,
  WAIT_TOOL_NAME,
  WaitInputSchema,
  WaitOutputSchema,
  WaitInputJsonSchema,
  WaitOutputJsonSchema,
  type WaitOutput,
} from "@orvlet/contracts";
import type { ToolEntry } from "../types.js";
import { throwIfWaitCancelled, waitWithTimer } from "../adapters/wait-timer.js";

export const waitToolEntry: ToolEntry = {
  aliases: ["Sleep"],
  capability: "Wait briefly without starting a shell or accessing external resources",
  metadata: {
    name: WAIT_TOOL_NAME,
    description:
      "Wait for 1–60000 milliseconds. Cancellation stops the wait. Use task notifications for background jobs and automations for future work.",
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    maxOutputBytes: 1024,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  inputSchema: WaitInputJsonSchema,
  outputSchema: WaitOutputJsonSchema,
  runtimeInputSchema: WaitInputSchema,
  runtimeOutputSchema: WaitOutputSchema,
  handler: async (input, context) => {
    const { duration_ms } = WaitInputSchema.parse(input);
    throwIfWaitCancelled(context.abortSignal);
    if (context.emitEvent)
      await context.emitEvent({
        id: crypto.randomUUID() as never,
        sessionId: context.sessionId,
        turnId: context.turnId,
        type: SessionEventType.ToolCallProgress,
        timestamp: new Date(),
        traceId: context.traceId,
        sequenceNumber: 0,
        payload: {
          toolCallId: context.toolCallId as never,
          toolName: WAIT_TOOL_NAME,
          elapsedMs: 0,
        },
      });
    const elapsed_ms = await waitWithTimer(duration_ms, context.abortSignal);
    throwIfWaitCancelled(context.abortSignal);
    return { requested_ms: duration_ms, elapsed_ms, completed: true } satisfies WaitOutput;
  },
  permission: {
    permission: "wait",
    reason: "Wait uses only an in-memory timer",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 1024, maxModelBytes: 1024, strategy: "inline" },
  timeout: { kind: "none" },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Wait was cancelled." },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
