/** Upgrade problem in a stop. field and `escalation-raised` The same source of the incident, another question moment. */
export interface DynamicWorkflowRunPendingQuestion {
  /** The only problem in the whole id (form as `dwfq-<runId Part of>-<seq>`); `resolveQuestion` Only recognize it. */
  qid: string;
  /** Questioned actor, `refToString` The form (as `actor#1@1`). Always present, and in run Only a certain place. */
  actor: string;
  /**
   * The human-readable actor name (in a script, the `"poet"` in `agent("poet")`).
   *
   * **Anonymous actors lack this field, and no fallback label is synthesized**: the underlying rendering decisions, notification side, and sidebars each
   * do their own wording (one to be read as a phrase, one to be cast into a column). Synthesizing a name like "actor#1@1" here
   * would only prevent either consumer from recovering the fact that the actor has no name.
   */
  actorName?: string;
  question: string;
  /** actor Additional text (`escalate` The optional `context`). */
  context?: string;
  /** Question time ( epoch ms). The main agent according to it judges “how long this question has been waiting.” */
  askedAt: number;
}

/**
 * {@link DynamicWorkflowRunPort.resolveQuestion} The structure refuses the reason.The three are the models**Three different
 * The next step**, So you have to distinguish: go to the right picture id / No need to do anything / This is run No more need for answers.
 */
export type DynamicWorkflowResolveQuestionRefusalReason =
  /** This is not in the registration qid: wrong, or from the deadly process id (The stay is not permanent). */
  | "unknown_question"
  /** This question has been answered, actor I have been following that answer. */
  | "already_resolved"
  /** qid which belongs run / ask No longer in the flight (annulled, failed or ended), no one is waiting for this answer. */
  | "run_not_in_flight";

/**
 * `resolveQuestion` Structured results: Failure reason rather than throw, and
 * {@link DynamicWorkflowRunSubmitResult} The same argument: All three reasons are the business branch that the caller can expect.
 *
 * `message` By implementing the side of writing well (declare the current situation and the next step) instead of leaving to the tool layer: distinguishing key and document separate maintenance,
 * The two places later will say different words, and the reader here is a model — what it read is its next step.
 */
export type DynamicWorkflowResolveQuestionResult =
  | { ok: true; qid: string }
  | { ok: false; reason: DynamicWorkflowResolveQuestionRefusalReason; message: string };

export interface DynamicWorkflowRunWaitOptions {
  signal?: AbortSignal;
}

/** the page parameters of the event log; cursor = journal sequence (appendEvent The single distribution). */
export interface DynamicWorkflowRunEventPage {
  /** Only take sequence Strictly greater than the value of the event; the lack of money is taken from the beginning. */
  afterSequence?: number;
  limit?: number;
}

/**
 * one one run The incident**Forms of agreement**: sequence + Type of incident + JSON The load.
 *
 * Do not use the engine again `RunEvent`: This is a package (@orvlet/dynamic-workflow)The wordboard, take it
 * import entered contracts It will allow each port holding layer to compile depending on the engine’s internal type
 * JSON the form,`type` Untransparent string,`payload` Interpreted by the reader as required.
 */
export interface DynamicWorkflowRunEvent {
  sequence: number;
  type: string;
  payload: Record<string, unknown>;
  /** The load {@link boundDynamicWorkflowRunEventPayload} The original fact is still existing journal). */
  truncated?: boolean;
}

/**
 * Run event payload. **Every payload crossing the contract boundary is limited**, except two naturally unlimited event fields:
 * `actor-created`'s `persona.system` (the whole system prompt) and
 * node-level error `finalText` (they should not be subject to a "probably not too long" threshold).
 *
 * The limit is **structural** (string length / number of entries / number of keys / depth) rather than total bytes: it can be
 * applied field by field, with no need to sum up first, nor will one huge field exhaust the remaining fields' quota.
 */
export const DYNAMIC_WORKFLOW_RUN_EVENT_PAYLOAD_LIMITS = {
  maxStringLength: 2_048,
  maxArrayItems: 32,
  maxKeys: 32,
  maxDepth: 6,
} as const;

/**
 * Make a run event payload fit within {@link DYNAMIC_WORKFLOW_RUN_EVENT_PAYLOAD_LIMITS}
 * and normalize it into a **JSON-serializable** form.
 *
 * Two consumers share this normalized form:
 *   1. The event page returned by `listEvents` (the detail page's event log);
 *   2. The item appended to the parent session's `dynamic_workflow_run_progress` session events → `workflowRuns`).
 *
 * Normalization is not optional busywork, but necessary: any non-finite number (`Infinity` / `NaN`) under `JSON.stringify`
 * becomes `null`—meaning "one write, one drop". And rather than letting every reader handle it separately,
 * normalize it to `null` once, so the returned value has structural equality: `JSON.parse(JSON.stringify(x)) === x`.
 */
export function boundDynamicWorkflowRunEventPayload(payload: Record<string, unknown>): {
  payload: Record<string, unknown>;
  truncated: boolean;
} {
  let truncated = false;
  const markTruncated = (): void => {
    truncated = true;
  };
  const bounded = boundJsonValue(payload, 0, markTruncated);
  return {
    payload: isJsonRecord(bounded) ? bounded : {},
    truncated,
  };
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Cut back `undefined` This value is not carried out (the caller from the object)/The number is ignored). */
function boundJsonValue(value: unknown, depth: number, markTruncated: () => void): unknown {
  const limits = DYNAMIC_WORKFLOW_RUN_EVENT_PAYLOAD_LIMITS;

  if (value === null) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    // Infinity / NaN Not legal JSON The numbers; split into null Not to give JSON.stringify Do this secretly.
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    if (value.length <= limits.maxStringLength) return value;
    markTruncated();
    return truncateSurrogateSafe(value, limits.maxStringLength);
  }
  if (typeof value !== "object") {
    // undefined / function / symbol / bigint: The missing ( bigint Not too JSON The sequence).
    return undefined;
  }

  if (depth >= limits.maxDepth) {
    markTruncated();
    return undefined;
  }

  if (Array.isArray(value)) {
    const items =
      value.length > limits.maxArrayItems ? value.slice(0, limits.maxArrayItems) : value;
    if (items.length < value.length) markTruncated();
    const out: unknown[] = [];
    for (const item of items) {
      const boundedItem = boundJsonValue(item, depth + 1, markTruncated);
      // The empty hole in the group will change the subliminal meaning, so the untold elements are set into null Not to be jumped.
      out.push(boundedItem === undefined ? null : boundedItem);
    }
    return out;
  }

  const entries = Object.entries(value as Record<string, unknown>);
  const kept = entries.length > limits.maxKeys ? entries.slice(0, limits.maxKeys) : entries;
  if (kept.length < entries.length) markTruncated();
  const out: Record<string, unknown> = {};
  for (const [key, item] of kept) {
    const boundedItem = boundJsonValue(item, depth + 1, markTruncated);
    if (boundedItem !== undefined) out[key] = boundedItem;
  }
  return out;
}

/**
 * by UTF-16 it is not unlikely, but it is not unlike a separate agent lone surrogate) — it is not a legal text
 * It will also drop down JSON The codec is erroneous when some operate.The agent is preferable to fall in the middle of less than a coin.
 */
function truncateSurrogateSafe(value: string, maxLength: number): string {
  const cut = value.slice(0, maxLength);
  const lastCode = cut.charCodeAt(cut.length - 1);
  const isHighSurrogate = lastCode >= 0xd800 && lastCode <= 0xdbff;
  return isHighSurrogate ? cut.slice(0, -1) : cut;
}
