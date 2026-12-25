// ============================================================
// AgentRuntime-backed WorkflowDriver: pure helpers
// ============================================================
// Extracted from workflow-driver.ts to satisfy the oxlint max-lines limit (400). Do not touch the driver's state purity and
// Constants (deferred, actor session id building, upgrade and budget qid pieces, nudge / schema results, judgments and statistics
// Shot and turn failure handling is moved into this file; the public mintActorSessionId is still exported from workflow-driver.ts.

import {
  CoreErrorType,
  createSessionId,
  type SessionId,
  type SubmitVerdict as ContractsSubmitVerdict,
  type SubmitViolation,
} from "@orvlet/contracts";
import type { TurnResult } from "@orvlet/core";
import {
  refToString,
  WorkflowError,
  type ActorRef,
  type AskStats,
  type InstanceRef,
  type PersonaSpec,
  type Violation,
  type WorkflowReportSink,
} from "@orvlet/dynamic-workflow";
import type { ActorToolCounts } from "./workflow-driver-tool-activity.js";
import type { Deferred, SessionState } from "./workflow-driver-types.js";

export function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * actor session id: run scope + character safety.
 *
 * The old scheme `createSessionId("wf-actor-" + refToString(actor))` had two drawbacks: no runId, so
 * the same site×ordinal actor in two runs would hit the same id; and it carried `#`/`@` (the refToString
 * form is `actor#1@1`), while the session id enters URLs, document routes, and logs.
 */
/**
 * actor session id: safety of the run field and character set.
 *
 * **Export is intentional**: the progress projection must attach a Session id to the `actor-created` event (Boundary C does not take it,
 * while "compute the Session id from (runId, actorRef)" must be implemented in exactly one place—if every place computes it,
 * eventually they will not match and a non-existent session will be opened on the details page. run service calls this function (tests assert equality on both sides).
 */
export function mintActorSessionId(runId: string, actor: ActorRef): SessionId {
  return createSessionId(
    `dwf-${sanitizeIdSegment(runId)}-${sanitizeIdSegment(refToString(actor))}`,
  );
}

/**
 * Shake the arbitrary line into `[A-Za-z0-9.\-_]`, of them `_` Only as a conversion output appears.
 *
 * **Two steps, the order is the contract**: First to write `_` transformed into `__`, and again `[A-Za-z0-9.-]` Other characters are displayed in individual `_`.
 * The turn is in turn and failure (the second step is produced) `_` The first step will be duplicated again `_` Fall to the second step
 * The display is consistent, so the two steps can be connected safely.
 *
 * Why to turn that step: without it, `my_actor#1` and `my#actor#1` all
 * are overlaped `my_actor_1` — a real collision.
 * Simple whitelists prevent name collisions without requiring external dictionaries.
 *
 * The remaining (smaller) assumptions: two**differently**The special characters are still displayed `_`, So I guessed `a#b` and `a@b` It will hit.
 * Today with predictable sites id The specific character appears in a fixed location (`actor#N@M`, Site specialized `kind#N/M`),
 * There is no such homogeneous gaps; to really eliminate, it is necessary to give each special character a separate code.
 */
function sanitizeIdSegment(value: string): string {
  return value.replace(/_/g, "__").replace(/[^A-Za-z0-9.-]/g, "_");
}

/**
 * once ask The maximum number of upgrades (and nudge The budget of the family).
 *
 * Beyond the top**Not a mistake, but a discipline**: The second 4 The second calls obtained the normal result of “progressing by the best judgment of itself”.
 * Upgrade is not written dwf_node Line ( waiting is not the work volume), so this number is the only field.
 */
export const MAX_ESCALATIONS_PER_ASK = 3;

/** The budget expires when returning to the model tool result document (common result, not error). */
export const ESCALATION_BUDGET_EXHAUSTED =
  `Escalation budget exhausted: at most ${MAX_ESCALATIONS_PER_ASK} escalations per task. ` +
  "Do not call escalate again. Proceed on your best judgement with the information you have, " +
  "and state in your final result the assumptions you relied on and the doubts that remain.";

/** actor session id Outside of a piece, qid Parts of the candidate series (from short to long, the last is complete) runId). */
export function questionIdFragments(runId: string): string[] {
  // `dwfrun-` Preview for each run It is the same, only to be left qid Longening without increasing recognition.
  const body = runId.startsWith("dwfrun-") ? runId.slice("dwfrun-".length) : runId;
  const full = sanitizeIdSegment(body);
  const candidates = [full.slice(0, 8), full.slice(0, 16), full];
  // Shortly runId The top three candidates are degraded into the same line; weighing only for not to do an unreasonable repetition table.
  return [...new Set(candidates)];
}

/**
 * actor of**Effective Name**: Take directly `persona.name`, The absence or emptiness is anonymous.
 *
 * There is no need to be normalized here — driver received persona
 * it’s already the engine `normalizePersona` the product
 * (scheduler the `actor.persona` As it was delivered `createActorSession`), therefore `spec.name` It is
 * The engine identifies the valid name:`actor-created` The name of the incident, amend-resume the cache identity key,
 * DuplicateActorName The key is all that.
 *
 * **intentionally not trim**, and {@link normalizeEscalationContext} Anonymous judgment of the engine is
 * `name !== undefined && name !== ""`(engine.ts of createActor), One is called `"  "` of actor
 * The engine is**The famous**, Holds the cache identity key. Here if trim Anonymous and the same actor It’s “No Name”
 * Give two answers on this matter — and that’s what upgrading records
 * are to get to identify the questioner. follow the engine.
 */
export function effectiveActorName(persona: PersonaSpec): string | undefined {
  const name = persona.name;
  return name === undefined || name === "" ? undefined : name;
}

/** `escalate` The optional context: The emptiness is equal to the absence (the model is often empty, falling in the event is only noise). */
export function normalizeEscalationContext(context: string | undefined): string | undefined {
  const trimmed = context?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

/** turn The model was not submitted at the end nudge The tip. */
export const NUDGE_PROMPT =
  "You ended your turn without submitting a result. Call the submit_result tool now with a payload conforming to the required schema.";

/**
 * typed ask of schema Note: Add to the instructions original text, tell the model to use submit_result Submitted in accordance schema The result.
 * Format (This Note is Contract): Separation Line + One word requires calling tools + to shrink 2 of space JSON Schema + One word result and restrictions.
 * The word does not contain.” exactly once” — the repair cycle model
 * will be legally called multiple times submit_result.
 */
export function schemaEpilogue(schema: unknown): string {
  const rendered = schema === undefined ? "(any JSON value)" : JSON.stringify(schema, null, 2);
  return [
    "",
    "",
    "---",
    "When you have finished, call the `submit_result` tool to submit your final result. Its `result` argument must be a JSON value conforming to this JSON Schema:",
    "",
    rendered,
    "",
    "Pass the conforming JSON as the `result` argument — do not wrap it or add commentary.",
  ].join("\n");
}

/**
 * Typed ask schema epilogue indicates tool conclusion.
 * The same form of the bone (two empty lines) + The separation line, GUI The end note is overlaped according to the limit index rather than the text, not affected.
 */
export const TYPED_TOOL_EPILOGUE = [
  "",
  "",
  "---",
  "When you have finished, call the `submit_result` tool to submit your final result. Its `result` argument must match the tool's declared schema — pass the conforming JSON directly, do not wrap it or add commentary.",
].join("\n");

/** The engine Violation → contracts SubmitViolation (the structure of the structure, 1:1). */
export function mapViolations(violations: readonly Violation[]): SubmitViolation[] {
  return violations.map((v) => ({ path: v.path, expected: v.expected, got: v.got }));
}

/** Synthesizing a second value rejection (driver Locally blocked, without the engine). */
export function rejectWith(message: string): ContractsSubmitVerdict {
  return {
    accept: false,
    violations: [{ path: "$", expected: message, got: "submit_result call" }],
  };
}

/**
 * from TurnResult + Tools of activity observation AskStats. tokens The engine is the only strongly dependent field (the budget is reduced); turns with two
 * Tools for counting journal The record, which `toolCalls === 0` Let this ask It is still fatal after importing cache closure**pure** ask, `worldToolCalls`
 * Tracks external side effects excluding contract tools (submit_result / escalate).
 * It will not be pure because of the results.
 *
 * The number was from `result.events` The number `ToolCallStarted`, while TurnResult The number of events
 * No tool incident — production journal of 2097 the line ask to
 * `toolCalls` all is 0, the sub-agent of the document is clearly written ask
 * The judgment is under this 0 On, after closing the door, every cache item will be considered pure as usual, just leaving the closing door to prevent
 * Changed by driver The tool activity is**session stream**Number (there is the place where the tool calls actually appear), by ask Completed after entering.
 */
function statsFromTurn(result: TurnResult, toolCounts: ActorToolCounts): AskStats {
  const usage = result.usage;
  return {
    tokens: usage?.totalTokens ?? 0,
    toolCalls: toolCounts.toolCalls,
    turns: usage?.modelRequestCount ?? 1,
    worldToolCalls: toolCounts.worldToolCalls,
  };
}

/** judgment executeTurn of reject Is it “User”/The engine cancelled (normally ended, not counted) driver and failure). */
export function isTurnCancelled(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { type?: unknown }).type === CoreErrorType.TurnCancelled
  );
}

/** Make it arbitrary (non-model layer) turn Failure is one node grade WorkflowError (DriverError), Preserve the original cause. */
export function toWorkflowError(error: unknown): WorkflowError {
  if (error instanceof WorkflowError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new WorkflowError("DriverError", `Subagent turn failed: ${message}`, { cause: error });
}

// ——————————— Model-side failure handling: constants and pure helpers ———————————

/** ProviderStop in detail provider The original text (notification and journal All of them can not be without boundaries.) */
export const PROVIDER_STOP_RAW_MESSAGE_MAX_CHARS = 2000;

/** Instant reboot continuation (and nudge The same mechanism: the same permanent runtime A new round turn). */
export const TRANSIENT_CONTINUE_PROMPT =
  "The previous model request failed transiently and was abandoned; continue from where you left off.";

const TRANSIENT_BACKOFF_BASE_MS = 2_000;
const TRANSIENT_BACKOFF_MAX_MS = 60_000;

/** runner The same curve: 2s Twice up 60s Covered, covered [0.5, 1] The trembling. */
export function transientBackoffMs(attempt: number, random: () => number = Math.random): number {
  const raw = Math.min(TRANSIENT_BACKOFF_MAX_MS, TRANSIENT_BACKOFF_BASE_MS * 2 ** (attempt - 1));
  return Math.round(raw * (0.5 + 0.5 * random()));
}

/** adapter The wrong Retry-After (`context.retryAfterMs`, A layer cause It is read according to the form. */
export function readRetryAfterMs(error: unknown): number | undefined {
  for (const candidate of [error, (error as { cause?: unknown } | undefined)?.cause]) {
    const context = (candidate as { context?: { retryAfterMs?: unknown } } | undefined)?.context;
    const value = context?.retryAfterMs;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

/** Notification of the document by the name of the agent: there is a name, otherwise `site@ordinal`. */
export function subagentLabel(state: Pick<SessionState, "actor" | "actorName">): string {
  return state.actorName ?? refToString(state.actor);
}

export const defaultSchedule = (callback: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(callback, delayMs);
  if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
  return () => clearTimeout(timer);
};

/**
 * once turn Analysis of two facts of the return to the engine, the order is loadable:
 *   1. `askProgress` → `node-progress`: This is ask Run to the next round, using several tools, where you have been moving recently;
 *   2. `askStats` → `usage-updated`: How much does this round take? token (No matter accept / text / nudge Reported one time).
 * Progress is before, so the one who has read the new dose must have read the progress that has earned it
 * Let this order have a place to be pointed out, rather than two lines of the call point.
 */
export function reportTurnObservations(
  sink: WorkflowReportSink,
  state: SessionState,
  instance: InstanceRef,
  result: TurnResult,
): void {
  sink.askProgress(instance, state.modelActivity.noteTurnResolved());
  sink.askStats(instance, statsFromTurn(result, state.modelActivity.toolCounts()));
}
