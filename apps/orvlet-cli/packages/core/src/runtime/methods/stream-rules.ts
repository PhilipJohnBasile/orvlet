// Stream rules (specs/stream-rules.md): watch the main agent's streamed text, stop the model
// request when a rule matches, discard the step's partial output and repeat the step with the
// rule's correction. Bounded per turn; a rule never touches permissions, tools or the model.

import {
  SessionEventType,
  STREAM_RECOVERY_DISCARDED_ERROR_NAME,
  STREAM_RECOVERY_DISCARDED_FINISH,
  TurnMachineImpl,
} from "../deps.js";
import type { MessageId, Model, TraceContext } from "../deps.js";
import type { StreamRuleFiredPayload } from "@orvlet/contracts";
import {
  buildStreamRuleCorrection,
  createStreamRuleMatcher,
  type StreamRuleMatch,
} from "@orvlet/shared/stream-rules";
import { systemReminderAttachmentEntry } from "../../agent/message-history.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { recordModelHistoryRound, type RegularTurnLoopState } from "./turn-loop-state.js";
import { commitTurnRequestEntries } from "./turn-output-token-continuation.js";

export interface StepStreamRuleWatch {
  /** Aborts the model request when a rule fires, and whenever the turn itself is aborted. */
  readonly signal: AbortSignal;
  onTextDelta(text: string): void;
  /** Checks a whole response that arrived without text deltas (non-streaming requests). */
  checkFinalText(text: string): void;
  fired(): StreamRuleMatch | undefined;
}

/**
 * A watch for one model step of the task's main agent, or undefined when no rule applies
 * (other query sources, no rules, or this turn's budget is spent).
 */
export function createStepStreamRuleWatch(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  querySource: string,
): StepStreamRuleWatch | undefined {
  const config = runtime.config.streamRules;
  if (querySource !== "main_turn" || !config || config.rules.length === 0) return undefined;
  if ((state.streamRuleFirings ?? 0) >= config.maxRetriesPerTurn) return undefined;
  const matcher = createStreamRuleMatcher(config.rules);
  const controller = new AbortController();
  let match: StreamRuleMatch | undefined;
  let sawDelta = false;
  const feed = (text: string) => {
    if (match) return;
    const found = matcher.push(text);
    if (!found) return;
    match = found;
    controller.abort(new Error(`Stream rule ${found.ruleId} matched`));
  };
  return {
    signal: AbortSignal.any([state.turnAbortSignal, controller.signal]),
    onTextDelta(text) {
      sawDelta = true;
      feed(text);
    },
    checkFinalText(text) {
      if (!sawDelta && text) feed(text);
    },
    fired: () => match,
  };
}

/**
 * Discards the step after a rule fired: the assistant message is closed as discarded (never shown
 * or sent back), the notice event is appended, and the correction joins this turn's requests.
 * The caller repeats the step.
 */
export async function discardStepForStreamRule(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  input: {
    assistantCreatedAt: number;
    assistantMessageId: MessageId;
    match: StreamRuleMatch;
    model: Model;
    traceContext: TraceContext;
  },
): Promise<void> {
  const attempt = (state.streamRuleFirings ?? 0) + 1;
  state.streamRuleFirings = attempt;
  const maxRetries = runtime.config.streamRules?.maxRetriesPerTurn ?? attempt;
  await runtime.persistAssistantMessage(
    input.assistantMessageId,
    state.currentUserMessageId,
    input.assistantCreatedAt,
    {
      completed: Date.now(),
      error: {
        name: STREAM_RECOVERY_DISCARDED_ERROR_NAME,
        data: { message: "Partial assistant output was discarded because a stream rule matched." },
      },
      finish: STREAM_RECOVERY_DISCARDED_FINISH,
    },
    input.traceContext,
    input.model,
  );
  const payload: StreamRuleFiredPayload = {
    ruleId: input.match.ruleId,
    ruleName: input.match.ruleName,
    source: input.match.source,
    attempt,
    maxRetries,
    excerpt: input.match.excerpt,
    assistantMessageId: String(input.assistantMessageId),
  };
  // Ids and counts only: the rule text and the matched output stay out of the logs.
  runtime.logger?.info("Stream rule matched; repeating the model step", {
    event: "stream_rule.fired",
    module: "core.runtime",
    status: "completed",
    ruleId: payload.ruleId,
    source: payload.source,
    attempt,
    maxRetries,
  });
  const event = runtime.createEvent(SessionEventType.StreamRuleFired, payload, input.traceContext);
  await runtime.appendEvent(event, input.traceContext);
  state.events.push(event);
  commitTurnRequestEntries(runtime, state.turnRequestState, [
    systemReminderAttachmentEntry("stream_rule", buildStreamRuleCorrection(input.match)),
  ]);
  // Same bookkeeping as a discarded streaming tail (streaming-recovery.ts): the step produced
  // nothing that is kept, and the next request starts a new step.
  state.modelResponse = "";
  state.modelStepCount += 1;
  recordModelHistoryRound(state);
  state.turnMachine = new TurnMachineImpl(state.turnMachine.receiveModelResponse(""));
  state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
}
