// ============================================================
// driver-side tool activity watch: sub-agent is about to rewrite the workspace → engine cache
// ============================================================
// Like workflow-driver-concurrency.ts, model activity takes the same approach: read-only on the actor runtime's session flow; don't touch the turn
// This is just one event—`ToolCallStarted`; it is determined by the executor after authorization and sent before the handler executes
// After analyzing `readOnly` / `sideEffectScope` (Bash's read-only command is finalized), the contracts of
// `isWorkspaceMutatingToolCall`; the same applies to `isWorldTouchingToolCall`, the number of calls that "touched the outside world"
// That number determines whether a cache item is pure (see below).
//
// The same subscription is also responsible for **counting** ask tool calls, both total and write-call counts, because AskStats needs it, and
// `TurnResult.events` has no tool events—counts show `toolCalls` is always 0 (test: production log line 2097
// ask without exception, including a sub-agent explicitly writing documents) startAsk is zero, after repair / nudge and the rounds,
// So the last time askStats The report is this ask The whole amount.
//
// Two calculations of work are different:`toolCalls` All of them are called (audit)`worldToolCalls` Only those who see or move the outside world
// — the contract (`submit_result`, `escalate`) no, otherwise each typed ask it will seem like they’ve “touched the world” because of the results of the deal
// pure ask The exemption is not one.
//
// each of ask Report only one closing door: engine side closing door is shut and so on, less report several times is only the province incident traffic; change ask when reset.
//
// The same subscription is recorded **last time** the name of the tool calls with a limited target clue (`node-progress` of `lastTool`). The name is `ToolCallStarted` there is no entry, no entry —
// It was only earlier `ToolCallScheduled` So here you subscribe both: scheduled Take the input toolCallId with one hand,
// started Take it back, press the clue, and then remove that hand started The fall `lastTool`, with two numbers at the same time,
// Thus, a call that is rejected by authority, never really running, will not be “the thing it is doing.”

import {
  isWorkspaceMutatingToolCall,
  isWorldTouchingToolCall,
  SessionEventType,
  type SessionEvent,
  type SessionId,
  type ToolCallScheduledPayload,
  type ToolCallStartedPayload,
} from "@orvlet/contracts";
import type { AgentRuntime } from "@orvlet/core";
import type { AskLastTool } from "@orvlet/dynamic-workflow";
import { summarizeToolCall } from "./workflow-driver-tool-target.js";

/**
 * to be recognized scheduled It is a lot of hands, and in normal circumstances, each hand is closely followed started taken, but authorized
 * Rejected, cancelled, or a whole set of overtelling calls will not be — no limit, one long ask they can be saved into a memory leak.
 * The oldest hand is thrown away Map Follow the insert sequence: The new call is the answer to “What it is doing”.
 */
const MAX_PENDING_SCHEDULED_CALLS = 64;

/** a ask The number of instruments observed within (`AskStats` The two fields are it). */
export interface ActorToolCounts {
  /** All calls, including `submit_result` / `escalate` such agreement tools. */
  toolCalls: number;
  /** those who view or move the outside world (read files, run commands, access to the network); for 0 That is this ask It is pure. */
  worldToolCalls: number;
}

interface ActorToolActivity {
  /** Changed ask Time to zero: counting again, the next ask The first entry must be re-apported once. */
  reset(): void;
  /** this ask The tool calling count is observed so far. */
  counts(): ActorToolCounts;
  /** this ask until now**Recently**One time really running the tool is called; no time is absent. */
  lastTool(): AskLastTool | undefined;
  /** Subscribe to runtime of `ToolCallStarted` session events;minimum stub runtime no subscribeEvents time space operation. */
  observe(runtime: AgentRuntime, sessionId: SessionId): void;
  unsubscribe(): void;
}

export function createActorToolActivity(handlers: {
  /** current ask The sub-agent is about to implement a tool that will rewrite workspace (each) ask At least once). */
  onMutating(): void;
}): ActorToolActivity {
  let reported = false;
  let toolCalls = 0;
  let worldToolCalls = 0;
  let lastTool: AskLastTool | undefined;
  /** toolCallId → scheduled The name and entrance, etc started to recognize. */
  const scheduled = new Map<string, ToolCallSummaryHold>();
  let unsubscribeEvents: (() => void) | undefined;
  return {
    reset: () => {
      reported = false;
      toolCalls = 0;
      worldToolCalls = 0;
      lastTool = undefined;
      scheduled.clear();
    },
    counts: () => ({ toolCalls, worldToolCalls }),
    lastTool: () => lastTool,
    observe: (runtime, sessionId) => {
      if (typeof (runtime as Partial<AgentRuntime>).subscribeEvents !== "function") return;
      unsubscribeEvents = runtime.subscribeEvents({
        onSessionEvent: (event: SessionEvent) => {
          if (event.sessionId !== sessionId) return;
          if (event.type === SessionEventType.ToolCallScheduled) {
            holdScheduled(scheduled, event.payload as ToolCallScheduledPayload);
            return;
          }
          if (event.type !== SessionEventType.ToolCallStarted) return;
          const capability = event.payload as ToolCallStartedPayload;
          const hold = scheduled.get(String(capability.toolCallId));
          scheduled.delete(String(capability.toolCallId));
          lastTool =
            summarizeToolCall({
              ...(hold === undefined ? {} : { input: hold.input }),
              toolName: capability.toolName ?? hold?.toolName,
            }) ?? lastTool;
          toolCalls++;
          if (isWorldTouchingToolCall(capability)) worldToolCalls++;
          if (!isWorkspaceMutatingToolCall(capability)) return;
          if (reported) return;
          reported = true;
          handlers.onMutating();
        },
      });
    },
    unsubscribe: () => {
      unsubscribeEvents?.();
      unsubscribeEvents = undefined;
    },
  };
}

/** scheduled One hand remaining in the incident (name) + and the corresponding started Take it away. */
interface ToolCallSummaryHold {
  toolName?: string;
  input?: unknown;
}

/** Keep a hand scheduled Enter and press the table {@link MAX_PENDING_SCHEDULED_CALLS} The oldest (the oldest) */
function holdScheduled(
  scheduled: Map<string, ToolCallSummaryHold>,
  payload: ToolCallScheduledPayload,
): void {
  scheduled.set(String(payload.toolCallId), { toolName: payload.toolName, input: payload.input });
  while (scheduled.size > MAX_PENDING_SCHEDULED_CALLS) {
    const oldest = scheduled.keys().next();
    if (oldest.done === true) return;
    scheduled.delete(oldest.value);
  }
}
