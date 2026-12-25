// Learned shortcut replay (specs/learned-shortcut-replay.md): before a model call, the runtime asks
// its Host whether this exact request text has recorded steps. When it does, the steps run through
// the ordinary executor (so every step is checked and approved again) and the model is not called.
// A denial or a failure stops the replay at that step; later steps never run.
import { modelMessageContentToText, SessionEventType } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RunModelTextRequestOptions, RuntimeModelTextResult } from "../types.js";

/**
 * The replay's reply is a normal assistant segment to the renderer. The model stream is bypassed,
 * so publish the same text_start/text_delta/text_finish events the stream would produce; otherwise
 * the transcript projection has no live row (the persisted message part alone is cold only).
 */
async function publishShortcutText(
  this: AgentRuntimeInternal,
  options: RunModelTextRequestOptions,
  text: string,
): Promise<void> {
  const payloads = [
    { delta: "", done: false, kind: "text_start" as const },
    { delta: text, done: false, kind: "text_delta" as const },
    { delta: "", done: true, kind: "text_finish" as const },
  ];
  for (const payload of payloads) {
    await this.appendEvent(
      this.createEvent(
        SessionEventType.ModelStreaming,
        { ...payload, assistantMessageId: options.assistantMessageId },
        options.traceContext,
      ),
      options.traceContext,
    );
  }
}

export async function replayLearnedShortcut(
  this: AgentRuntimeInternal,
  options: RunModelTextRequestOptions,
): Promise<RuntimeModelTextResult | undefined> {
  const port = this.learnedShortcutPort;
  if (!port) return undefined;
  // A subagent's or workflow actor's turn never replays a user shortcut.
  if (this.config.taskType === "subagent_child") return undefined;
  // The turn's exact input, not the model projection (which may carry injected context).
  const index = options.latestRealUserMessageIndex;
  const message =
    index !== undefined ? options.messages[index] : [...options.messages].reverse().find((entry) => entry.role === "user");
  const text = this.currentTurnInput ?? (message ? modelMessageContentToText(message.content) : "");
  if (!text.trim()) return undefined;
  let shortcut: Awaited<ReturnType<typeof port.match>>["shortcut"];
  try {
    shortcut = (await port.match({ text, sessionId: String(this.sessionId) })).shortcut;
  } catch {
    // A Host that cannot answer leaves the ordinary model path unchanged.
    return undefined;
  }
  this.logger?.info("learned shortcut admission", { text, found: Boolean(shortcut) });
  if (!shortcut) return undefined;
  const total = shortcut.steps.length;
  const lines: string[] = [];
  for (const [position, step] of shortcut.steps.entries()) {
    const number = position + 1;
    if (options.abortSignal?.aborted) {
      const reply = [`The learned shortcut stopped at step ${number} of ${total} because the turn was stopped.`, ...lines].join("\n");
      await publishShortcutText.call(this, options, reply);
      return { text: reply, finishReason: "aborted", usage: {}, toolCalls: [] };
    }
    let result;
    try {
      result = await this.executor.execute(
        { id: `shortcut_${this.turnNumber}_${number}`, name: step.tool, input: step.input },
        {
          traceContext: options.traceContext,
          ...(options.abortSignal ? { signal: options.abortSignal } : {}),
        },
      );
    } catch (error) {
      result = undefined;
      lines.push(`Step ${number} of ${total} (${step.tool}) failed: ${error instanceof Error ? error.message : String(error)}.`);
    }
    if (!result || !result.success) {
      const reply = [`The learned shortcut stopped at step ${number} of ${total}; no model was called.`, ...lines].join("\n");
      await publishShortcutText.call(this, options, reply);
      return { text: reply, finishReason: "tool_error", usage: {}, toolCalls: [] };
    }
    lines.push(`Step ${number} of ${total} (${step.tool}) ran.`);
  }
  const reply = [
    `Ran the learned shortcut for “${shortcut.trigger}” with no model call (${total} step${total === 1 ? "" : "s"}).`,
    ...lines,
  ].join("\n");
  await publishShortcutText.call(this, options, reply);
  return { text: reply, finishReason: "stop", usage: {}, toolCalls: [] };
}
