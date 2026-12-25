import { createPartId } from "../deps.js";
import type { MessageId, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeModelStreamSnapshot } from "../types.js";
import { hasAssistantReasoningContent } from "./turn-output-token-continuation.js";

export async function persistCancelledStreamSnapshot(
  runtime: AgentRuntimeInternal,
  options: {
    assistantCreatedAt: number;
    assistantMessageId: MessageId;
    snapshot: RuntimeModelStreamSnapshot;
    traceContext: TraceContext;
  },
): Promise<void> {
  // user stop Time model requests will be with unusual withdrawal, the end of the successful path text/reasoning
  // Persistence won’t do it; only here flush This process has arrived text/reasoning, The tool is still waiting for the final route to be processed.
  const completedAt = Date.now();
  for (const reasoning of options.snapshot.reasoning) {
    if (!hasAssistantReasoningContent(reasoning)) continue;
    await runtime.persistPart(
      {
        id: createPartId(),
        sessionID: runtime.sessionId,
        messageID: options.assistantMessageId,
        type: "reasoning",
        text: reasoning.text,
        ...(reasoning.blockIndex !== undefined ? { blockIndex: reasoning.blockIndex } : {}),
        metadata: reasoning.providerOptions,
        time: {
          start: options.assistantCreatedAt,
          end: completedAt,
        },
      },
      options.traceContext,
    );
  }
  const nonEmptyTextBlocks = (options.snapshot.textBlocks ?? []).filter(
    (block) => block.text.length > 0,
  );
  if (nonEmptyTextBlocks.length > 0) {
    for (const block of nonEmptyTextBlocks) {
      await runtime.persistPart(
        {
          id: createPartId(),
          sessionID: runtime.sessionId,
          messageID: options.assistantMessageId,
          type: "text",
          text: block.text,
          ...(block.blockIndex !== undefined ? { blockIndex: block.blockIndex } : {}),
          time: {
            start: options.assistantCreatedAt,
            end: completedAt,
          },
        },
        options.traceContext,
      );
    }
    return;
  }
  if (!options.snapshot.text) {
    return;
  }
  await runtime.persistPart(
    {
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: options.assistantMessageId,
      type: "text",
      text: options.snapshot.text,
      time: {
        start: options.assistantCreatedAt,
        end: completedAt,
      },
    },
    options.traceContext,
  );
}
