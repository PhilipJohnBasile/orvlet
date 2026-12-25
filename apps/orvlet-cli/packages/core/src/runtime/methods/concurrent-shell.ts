// A `!command` typed while a turn is running (ledger row 1852, specs/composer-context-references.md,
// "While a turn is running"). The command runs at once through the same executor, permission rules and
// approval prompt as any model call, alongside the running turn and without interrupting it. Its output
// joins the model's context at the turn's next request boundary (after the current tool batch), or at the
// start of the next turn when no boundary is left, as a model-only `composer_context` reminder; the user
// sees the live Bash row from the tool events. Nothing here touches the turn's own messages.
import { randomUUID } from "node:crypto";
import { createMessageId } from "../deps.js";
import type { TraceContext } from "../deps.js";
import { systemReminderAttachmentEntry } from "../../agent/message-history.js";
import { stringifyToolResultOutput } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  buildComposerContextAttachment,
  composerReferenceToolCall,
} from "./composer-context.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { commitTurnRequestEntries } from "./turn-output-token-continuation.js";
import type { ToolCall } from "@orvlet/contracts";

export type ConcurrentShellResult =
  | { status: "no_active_turn" }
  | { status: "not_run"; reason: string }
  | {
      status: "ran" | "failed";
      toolCallId: string;
      /** The text that joins the model's context (and the TUI may show in a notice). */
      text: string;
      /** The output joins the model's context at the turn's next request boundary, else at the next turn. */
      delivery: "next_request";
    };

const MAX_COMMAND_CHARS = 4_000;
const MAX_PENDING = 20;

/**
 * Runs the command alongside the active turn. Returns `no_active_turn` when no turn is running (the
 * caller submits the message normally) and `not_run` for a refusal that never reached the executor.
 */
export async function runShellCommandDuringTurn(
  this: AgentRuntimeInternal,
  command: string,
  options: { signal?: AbortSignal; traceContext?: TraceContext } = {},
): Promise<ConcurrentShellResult> {
  if (!this.activeTurn) return { status: "no_active_turn" };
  const trimmed = command.trim();
  if (this.config.taskType === "subagent_child") return { status: "not_run", reason: "Subagents do not take user shell commands." };
  if (trimmed.length === 0 || trimmed.length > MAX_COMMAND_CHARS || /[\r\n]/u.test(trimmed)) {
    return { status: "not_run", reason: `Use a one-line command of at most ${MAX_COMMAND_CHARS} characters.` };
  }
  if (!this.registry.get("Bash")) return { status: "not_run", reason: "The Bash tool is not available in this task." };
  if ((this.pendingSideShellContext?.length ?? 0) >= MAX_PENDING) {
    return { status: "not_run", reason: "Too many shell outputs are waiting to join the conversation; wait for the turn to take them." };
  }
  const traceContext = options.traceContext ?? this.rootTraceContext;
  const call = composerReferenceToolCall({ kind: "shell", index: 0, command: trimmed });
  const toolCall = { id: `composer_${randomUUID()}`, name: call.name, input: call.input } as ToolCall;
  let text: string;
  let succeeded = false;
  try {
    const schedule = await this.scheduleTools([toolCall]);
    const { results } = await this.executeTools([toolCall], schedule, {
      ...(options.signal ? { signal: options.signal } : {}),
      traceContext,
    });
    const result = results[0];
    if (!result) text = "Not run: the tool did not start.";
    else if (!result.success) text = `Not run: ${result.error?.message ?? stringifyToolResultOutput(result)}`;
    else {
      succeeded = true;
      text = stringifyToolResultOutput(result);
    }
  } catch (error) {
    if (options.signal?.aborted) throw error;
    text = `Not run: ${error instanceof Error ? error.message : String(error)}`;
  }
  const { body } = buildComposerContextAttachment(
    [{ label: `${call.label} (run with ! while the turn was working)`, text }],
    { shellOnly: true, whileWorking: true },
  );
  (this.pendingSideShellContext ??= []).push(body);
  return { status: succeeded ? "ran" : "failed", toolCallId: toolCall.id, text, delivery: "next_request" };
}

/**
 * Moves waiting shell outputs into the conversation. With a running turn's loop state they join its
 * next request; without one they are added to the history (the next turn sees them).
 */
export async function flushPendingSideShellContext(
  runtime: AgentRuntimeInternal,
  state?: Pick<RegularTurnLoopState, "turnRequestState" | "turnTraceContext">,
): Promise<number> {
  const bodies = runtime.pendingSideShellContext;
  if (!bodies || bodies.length === 0) return 0;
  runtime.pendingSideShellContext = [];
  const traceContext = state?.turnTraceContext ?? runtime.rootTraceContext;
  for (const body of bodies) {
    const entry = systemReminderAttachmentEntry("composer_context", body);
    if (state) commitTurnRequestEntries(runtime, state.turnRequestState, [entry]);
    else runtime.messageHistory.addAttachment("composer_context", body, []);
    await runtime.persistSyntheticUserNoticeForSession({
      messageID: createMessageId(),
      sessionId: runtime.sessionId,
      source: "composer_context",
      metadata: { runtimeMessage: entry.metadata },
      text: body,
      traceContext,
    });
  }
  return bodies.length;
}
