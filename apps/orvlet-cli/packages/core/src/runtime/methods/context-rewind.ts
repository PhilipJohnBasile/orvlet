// Context checkpoints and rewinds requested by the agent (specs/context-rewind-tools.md). The
// runtime owns them in memory; a pending rewind is applied at the start of the next model step,
// after runtime commands are drained, by replacing whole rounds of the model context with the
// agent's report. The transcript, approvals and files are never touched.

import type { ContextRewindPort } from "@orvlet/contracts";
import { modelMessageContentToText } from "../deps.js";
import {
  createRuntimeUserEntry,
  legacySyntheticRuntimeMetadata,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { TurnRequestState } from "./turn-loop-state.js";
import {
  commitTurnRequestEntries,
  filterTurnLocalRequestEntries,
  preserveCanonicalContextPrefix,
} from "./turn-output-token-continuation.js";
import type { ContextCheckpointRecord, ContextRewindState } from "../runtime-method-types.js";
export type { ContextCheckpointRecord, ContextRewindState } from "../runtime-method-types.js";

function stateOf(runtime: AgentRuntimeInternal): ContextRewindState {
  runtime.contextRewindState ??= { checkpoints: new Map(), nextId: 1 };
  return runtime.contextRewindState;
}

export function createContextRewindPort(runtime: AgentRuntimeInternal): ContextRewindPort {
  return {
    checkpoint(input) {
      const state = stateOf(runtime);
      const id = `ctx_${state.nextId}`;
      state.nextId += 1;
      state.checkpoints.set(id, { id, label: input.label, toolCallId: input.toolCallId, used: false });
      return { checkpointId: id };
    },
    requestRewind(input) {
      const state = stateOf(runtime);
      const checkpoint = state.checkpoints.get(input.checkpointId);
      if (!checkpoint) return { accepted: false, reason: `There is no context checkpoint ${input.checkpointId}.` };
      if (checkpoint.used) return { accepted: false, reason: `Checkpoint ${input.checkpointId} was already rewound to.` };
      if (state.pending) return { accepted: false, reason: "A rewind is already scheduled for the next step." };
      state.pending = { checkpointId: input.checkpointId, report: input.report, toolCallId: input.toolCallId };
      return { accepted: true };
    },
  };
}

function isToolResultFor(entry: RuntimeMessageEntry, toolCallId: string): boolean {
  return entry.kind !== "attachment" && entry.message.role === "tool" && entry.message.toolCallId === toolCallId;
}

function callsTool(entry: RuntimeMessageEntry, toolCallId: string): boolean {
  return (
    entry.kind !== "attachment" &&
    entry.message.role === "assistant" &&
    (entry.message.toolCalls ?? []).some((call) => call.id === toolCallId)
  );
}

/**
 * Any user-role message that is not marked as synthetic is treated as the user's own words, whatever
 * it starts with (a message may legitimately begin with "<").
 */
function isRealUserMessage(entry: RuntimeMessageEntry): boolean {
  if (entry.kind === "attachment" || entry.message.role !== "user") return false;
  if (entry.metadata === undefined) return true;
  return entry.metadata.source === "real_user";
}

// Content shapes of tool results that carry the user's words even when the runtime flag was lost
// (a denial reason, an ExitPlanMode or workflow refine answer, artifact review feedback).
const USER_FEEDBACK_SHAPES: readonly RegExp[] = [
  /\[Artifact review\]/u,
  /\bThe user (?:reviewed|did not approve|denied|declined|rejected|refused|answered|said|wants)/iu,
  /\b(?:permission|approval)\b[^\n]{0,40}\b(?:denied|declined|rejected|refused)\b/iu,
  /\b(?:denied|declined|rejected|refused)\b[^\n]{0,40}\bby the user\b/iu,
];

/** True when a tool result carries the user's own words and must never be rewound away. */
function carriesUserFeedback(entry: RuntimeMessageEntry): boolean {
  if (entry.kind === "attachment" || entry.message.role !== "tool") return false;
  if (entry.userFeedback) return true;
  const text = modelMessageContentToText(entry.message.content);
  return USER_FEEDBACK_SHAPES.some((shape) => shape.test(text));
}

function callIdsOf(entries: readonly RuntimeMessageEntry[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "attachment" && entry.message.role === "assistant") {
      for (const call of entry.message.toolCalls ?? []) ids.add(call.id);
    }
  }
  return ids;
}

function resultIdsOf(entries: readonly RuntimeMessageEntry[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "attachment" && entry.message.role === "tool" && entry.message.toolCallId) {
      ids.add(entry.message.toolCallId);
    }
  }
  return ids;
}

/**
 * True when removing [start, end) keeps every tool call with its result: no removed result belongs
 * to a kept call, and no removed call has a kept result.
 */
function removalKeepsToolPairs(entries: readonly RuntimeMessageEntry[], start: number, end: number): boolean {
  const removed = entries.slice(start, end);
  const kept = [...entries.slice(0, start), ...entries.slice(end)];
  const removedCalls = callIdsOf(removed);
  const keptCalls = callIdsOf(kept);
  const keptResults = resultIdsOf(kept);
  for (const id of resultIdsOf(removed)) {
    if (!removedCalls.has(id) || keptCalls.has(id)) return false;
  }
  for (const id of removedCalls) {
    if (keptResults.has(id)) return false;
  }
  return true;
}

function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** The agent's report is data inside the block: it cannot close the block or open another one. */
export function neutralizeRewindReport(report: string): string {
  return report.replace(/<(\/?)(context_rewind(?:_refused)?)\b/giu, "&lt;$1$2");
}

type PlannedRewind =
  | { ok: true; start: number; end: number; removed: number }
  | { ok: false; reason: string };

/** Pure: the range [start, end) of entries a rewind replaces. */
export function planContextRewind(
  entries: readonly RuntimeMessageEntry[],
  checkpointToolCallId: string,
  rewindToolCallId: string,
): PlannedRewind {
  const checkpointAssistant = entries.findIndex((entry) => callsTool(entry, checkpointToolCallId));
  if (checkpointAssistant < 0) {
    return { ok: false, reason: "the checkpoint is no longer in the context (it was compacted or restored away)" };
  }
  // The checkpoint's round ends after the last tool result that follows its assistant message.
  let start = checkpointAssistant + 1;
  while (start < entries.length) {
    const entry = entries[start]!;
    if (entry.kind === "attachment" || entry.message.role !== "tool") break;
    start += 1;
  }
  if (!entries.slice(checkpointAssistant, start).some((entry) => isToolResultFor(entry, checkpointToolCallId))) {
    return { ok: false, reason: "the checkpoint's result is not in the context" };
  }
  const end = entries.findIndex((entry, index) => index >= start && callsTool(entry, rewindToolCallId));
  if (end < 0) return { ok: false, reason: "the rewind call is not in the context" };
  if (end <= start) return { ok: false, reason: "nothing happened between the checkpoint and the rewind" };
  const removed = entries.slice(start, end);
  if (removed.some(isRealUserMessage)) {
    return { ok: false, reason: "the user wrote after the checkpoint, and the user's messages are never removed" };
  }
  if (removed.some(carriesUserFeedback)) {
    return {
      ok: false,
      reason:
        "a tool result after the checkpoint carries the user's feedback (a denial reason or review answer), and the user's words are never removed",
    };
  }
  if (!removalKeepsToolPairs(entries, start, end)) {
    return { ok: false, reason: "the rewind would separate a tool call from its result" };
  }
  return { ok: true, start, end, removed: end - start };
}

/** Applies a scheduled rewind to the turn's request entries and the runtime history. */
export function applyPendingContextRewind(runtime: AgentRuntimeInternal, turnRequestState: TurnRequestState): void {
  const state = runtime.contextRewindState;
  const pending = state?.pending;
  if (!state || !pending) return;
  state.pending = undefined;
  const checkpoint = state.checkpoints.get(pending.checkpointId);
  const entries = turnRequestState.entries;
  const plan = checkpoint
    ? planContextRewind(entries, checkpoint.toolCallId, pending.toolCallId)
    : ({ ok: false, reason: "the checkpoint is unknown" } as const);
  if (!plan.ok) {
    const notice = createRuntimeUserEntry(
      `<context_rewind_refused checkpoint="${escapeAttribute(pending.checkpointId)}">\nContextRewind was not applied: ${plan.reason}. Your context is unchanged; keep working with it.\n</context_rewind_refused>`,
      legacySyntheticRuntimeMetadata(),
    );
    commitTurnRequestEntries(runtime, turnRequestState, [notice]);
    return;
  }
  checkpoint!.used = true;
  const replacement = createRuntimeUserEntry(
    [
      `<context_rewind checkpoint="${escapeAttribute(checkpoint!.id)}" label="${escapeAttribute(checkpoint!.label)}" removed_messages="${plan.removed}">`,
      `The work after checkpoint "${checkpoint!.label}" was removed from your context at your request. Files it changed stay changed. Your report of it:`,
      neutralizeRewindReport(pending.report),
      "</context_rewind>",
    ].join("\n"),
    legacySyntheticRuntimeMetadata(),
  );
  const next = [...entries.slice(0, plan.start), replacement, ...entries.slice(plan.end)];
  turnRequestState.entries = next;
  runtime.messageHistory.replaceMessages(
    preserveCanonicalContextPrefix(
      runtime.messageHistory.borrowReadOnlyRuntimeEntries(),
      filterTurnLocalRequestEntries(next),
    ),
  );
  runtime.logger?.info("Context rewound at the agent's request", {
    event: "context.rewind.applied",
    module: "core.runtime",
    removedMessages: plan.removed,
  });
}
