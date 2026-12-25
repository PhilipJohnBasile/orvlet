// AssistantDisplay hooks (specs/hooks.md, "Display hooks"): a hook may rewrite or hide an assistant
// message as it is shown to the user. The stored message and what is sent to the model never
// change: the override is kept beside the message (message metadata) and announced with an
// `assistant_display_updated` event that clients apply to their rows.
import { HookEventName, SessionEventType, type TraceContext } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

export interface AssistantDisplayOverride {
  text?: string;
  hidden?: true;
}

/**
 * Runs the AssistantDisplay hooks for a complete assistant message. Returns the override, or
 * undefined when no hook is configured, none changed the text, or a hook failed (a failing hook
 * shows the stored text).
 */
export async function runAssistantDisplayHooks(
  runtime: AgentRuntimeInternal,
  input: { messageId: string; text: string; traceContext: TraceContext; signal?: AbortSignal },
): Promise<AssistantDisplayOverride | undefined> {
  const runner = runtime.hookRunner;
  if (
    !runner?.matchersFor?.(HookEventName.AssistantDisplay).length ||
    runtime.shuttingDown ||
    runtime.config.taskType === "subagent_child" ||
    input.text.trim().length === 0
  ) {
    return undefined;
  }
  try {
    const result = await runner.run(
      {
        agentName: runtime.config.agentName,
        cwd: runtime.workingDirectory,
        hookEventName: HookEventName.AssistantDisplay,
        messageId: input.messageId,
        mode: runtime.getMode(),
        sessionId: runtime.sessionId,
        text: input.text,
        timestamp: new Date().toISOString(),
        traceId: input.traceContext.traceId,
        turnId: input.traceContext.turnId,
      },
      { ...(input.signal ? { signal: input.signal } : {}) },
    );
    const override = result.displayOverride;
    if (override?.hide === true) return { hidden: true };
    if (typeof override?.text === "string" && override.text !== input.text) return { text: override.text };
  } catch (error) {
    runtime.logger?.warn("AssistantDisplay hook run failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "hook.assistant_display.failed",
      module: "core.hooks",
    });
  }
  return undefined;
}

/** Announces the override so clients change how the message is shown. */
export async function announceAssistantDisplay(
  runtime: AgentRuntimeInternal,
  messageId: string,
  override: AssistantDisplayOverride,
  traceContext: TraceContext,
): Promise<void> {
  const event = runtime.createEvent(
    SessionEventType.AssistantDisplayUpdated,
    { entityId: messageId, ...(override.hidden ? { hidden: true } : { text: override.text }) },
    traceContext,
  );
  await runtime.appendEvent(event, traceContext);
}
