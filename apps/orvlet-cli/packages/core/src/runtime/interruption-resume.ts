// Resume after an interrupted turn (specs/interrupted-turns.md). The runtime starts one model-only
// turn whose hidden message tells the model what happened. It never replays a stored tool call: a
// call that was in flight has the unknown-outcome result in the model history (session-history
// hydrator), and the model decides what to do next under the normal approval rules.

import type { TurnResult } from "./types.js";
import { wrapSystemReminderForSource } from "../system-reminder/source.js";
import type { AgentRuntimeInternal } from "./internal.js";
import type { InterruptionResumeFacts, ResumeInterruptedTurnOptions } from "./runtime-method-types.js";
export type { InterruptionResumeFacts, ResumeInterruptedTurnOptions } from "./runtime-method-types.js";

const REASON_TEXT: Record<InterruptionResumeFacts["reason"], string> = {
  ended: "Orvlet or the agent process stopped while the previous turn was running.",
  sleep: "The computer went to sleep while the previous turn was running.",
  network: "The connection to the model was lost during the previous turn.",
};

/** The hidden message of the resume turn (plain text, before the system-reminder wrapper). */
export function formatInterruptionResumeMessage(facts: InterruptionResumeFacts): string {
  const lines = [
    `The previous turn was interrupted and did not finish. ${REASON_TEXT[facts.reason]}`,
    "The user chose Resume: continue the task from the last completed step.",
  ];
  if (facts.unknownToolCalls.length > 0) {
    lines.push(
      "These tool calls were running when the turn was interrupted. Their outcome is unknown: each may or may not have taken effect.",
    );
    for (const call of facts.unknownToolCalls) {
      lines.push(`- ${call.toolName}${call.title ? `: ${call.title}` : ""} (call ${call.toolCallId})`);
    }
    lines.push(
      "Do not assume they ran or failed. Check the current state (files, processes, command output) before repeating any of them.",
    );
  } else if (facts.pendingModelStep) {
    lines.push("Every tool call of the previous turn finished; its results are above. Take the next step.");
  }
  lines.push("Do not repeat steps that already completed. If the task is already done, say so briefly.");
  return lines.join("\n");
}

export function resumeInterruptedTurn(
  this: AgentRuntimeInternal,
  options: ResumeInterruptedTurnOptions,
): Promise<TurnResult> {
  const prompt = wrapSystemReminderForSource(
    "target_continuation",
    formatInterruptionResumeMessage(options),
  );
  return this.executeTurn(prompt, undefined, {
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    ...(options.inputId !== undefined ? { inputId: options.inputId } : {}),
    ...(options.traceContext ? { traceContext: options.traceContext } : {}),
    // A resume sent from outside this Mac's window keeps that origin (row #3453).
    ...(options.turnOrigin ? { turnOrigin: options.turnOrigin } : {}),
    inputSource: "interruption_resume",
    inputVisibility: "model-only",
  });
}
