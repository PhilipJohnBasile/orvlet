// ============================================================
// Shared internals for workflow-run introspection (ListWorkflowRuns / GetWorkflowRun)
// ============================================================
//
// These three things must be kept identical, so they live here rather than being repeated in both handlers:
//
//   1. **Business failures from a missing capability**: "The port is absent." or "Unavailable" → the whole run service is not constructed, and
//      "The port is present but the method is absent." — the same applies to models: this session lacks the capability.
//      Two tools, two verdicts, one document.
//   2. **The failure code**. `ToolHandlerFailure.errorCode` has type number (on the executor side
//      `isToolHandlerFailure` narrows by number, so two stable keys
//      (`workflow_introspection_unavailable` / `run_not_found`) are matched on the message up front —
//      It is the only point at which the model and log can be read.
//   3. **The guide document**. Both tool descriptions should state that running a "Bern Session" workflow will automatically send notifications to the carrier of the product.
//      The text split is equivalent to two default behaviors for the model.

import { escapeXml } from "../../runtime-task/notification.js";
import type { ToolHandlerFailure } from "../types.js";

/**
 * The business failure code. The number itself does not enter the model (the executor projects it as `code: "1"`); the key is the message prefix.
 * The two numbers must be different: absence of capability and an unknown run are two things the model must handle separately.
 */
const WORKFLOW_RUN_INTROSPECTION_ERROR_CODE = {
  INTROSPECTION_UNAVAILABLE: 1,
  RUN_NOT_FOUND: 2,
} as const;

/**
 * "This session has no workflow capability." **Never** silently fall back to the list: that would make the model treat "this project didn't produce a
 * workflow" and "this session can't read a workflow" as the same conclusion (the same reason CreateWorkflow reduces it by the same amount).
 */
export function workflowIntrospectionUnavailableFailure(): ToolHandlerFailure {
  return {
    result: false,
    errorCode: WORKFLOW_RUN_INTROSPECTION_ERROR_CODE.INTROSPECTION_UNAVAILABLE,
    message:
      "workflow_introspection_unavailable: this session cannot read workflow runs — workflow execution is not available here, so no run history is reachable. This is a capability gap, not an empty project.",
  };
}

export function workflowRunNotFoundFailure(runId: string): ToolHandlerFailure {
  return {
    result: false,
    errorCode: WORKFLOW_RUN_INTROSPECTION_ERROR_CODE.RUN_NOT_FOUND,
    message: `run_not_found: no workflow run with ID ${runId} exists for this project. Use ListWorkflowRuns to see the runs that do.`,
  };
}

/**
 * The two tools describe the shared distinctive guidelines.
 *
 * No interrogation — the user’s express request is looking at flying run when it is still the right move; here only default.
 */
export const WORKFLOW_RUN_INTROSPECTION_STEERING = [
  "Runs this session starts settle on their own: you receive a completion notification carrying the final output. Do NOT poll this tool while waiting for one — continue with other work.",
  "Reach for it when: (a) the user asks how a workflow is going, (b) you want to review this project's earlier runs, including ones other sessions started, (c) a completion notification was truncated and you need the run's full record by ID.",
].join("\n");

/**
 * epoch ms → ISO 8601 (UTC). The timing of the structurated output is epoch ms (journal The original fact is that the model
 * ISO: that directly expresses how long ago it occurred, without requiring interpretation of a sequence of 13 The numbers are counted.
 *
 * The bad value (NaN / I’m going back to the original number, not to the wrong one — a time-touch should not make the whole tool result fail.
 */
export function formatWorkflowRunTimestamp(epochMs: number): string {
  if (!Number.isFinite(epochMs)) return String(epochMs);
  try {
    return new Date(epochMs).toISOString();
  } catch {
    return String(epochMs);
  }
}

/** Time long stairs. one definition, summary shared with the format — the two parts of each writing will be broken down at a certain time. */
const DURATION_MS = {
  second: 1_000,
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
} as const;

function padTwo(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/**
 * milliseconds → It is a long time to read (`40s` / `5m 10s` / `2h 15m` / `3d 2h`).
 *
 * Formats durations compactly (e.g. 40s, 5m 10s, 2h 15m, 3d 2h) using two significant units.
 * (The same 60 Uninterrupted units, not zero times `1m 5s` and `1m 50s` And the sun is not a little bit.
 * Non-limited values and negative values (the clock return) 0, Never let one time turn the whole tool into the result NaN.
 */
export function formatWorkflowRunDuration(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? ms : 0;
  if (total < DURATION_MS.minute) return `${Math.floor(total / DURATION_MS.second)}s`;
  if (total < DURATION_MS.hour) {
    const minutes = Math.floor(total / DURATION_MS.minute);
    const seconds = Math.floor((total % DURATION_MS.minute) / DURATION_MS.second);
    return `${minutes}m ${padTwo(seconds)}s`;
  }
  if (total < DURATION_MS.day) {
    const hours = Math.floor(total / DURATION_MS.hour);
    const minutes = Math.floor((total % DURATION_MS.hour) / DURATION_MS.minute);
    return `${hours}h ${padTwo(minutes)}m`;
  }
  const days = Math.floor(total / DURATION_MS.day);
  const hours = Math.floor((total % DURATION_MS.day) / DURATION_MS.hour);
  return `${days}d ${hours}h`;
}

/**
 * “How long ago.” `at` disappearance or not limited number of times `undefined` — read this side **the whole missing** this age,
 * Not to render one 0 or “ unknown": No time for old journal I can’t say age, that’s a fact.
 */
export function formatRelativeAge(now: number, at: number | undefined): string | undefined {
  if (at === undefined || !Number.isFinite(at) || !Number.isFinite(now)) return undefined;
  return `${formatWorkflowRunDuration(now - at)} ago`;
}

/** formatting ISO the timestamp and relative age; when age is unknown, show only ISO The moment. */
export function formatWorkflowRunInstant(now: number, at: number): string {
  const age = formatRelativeAge(now, at);
  const iso = formatWorkflowRunTimestamp(at);
  return age === undefined ? iso : `${iso} (${age})`;
}

/**
 * a thousand points.`toLocaleString` The result depends on the host ICU Data, and every word on the model must be tested
 * It’s hard to put it up, so it’s your own sign.
 */
export function formatWorkflowRunCount(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const sign = value < 0 ? "-" : "";
  const digits = String(Math.trunc(Math.abs(value)));
  return sign + digits.replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
}

/**
 * Collapses attribute whitespace to preserve XML formatting across lines.
 * while label Free text (the name of the user or the script first line).
 */
export function workflowRunAttribute(name: string, value: string | number | boolean): string {
  const text = typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : String(value);
  return `${name}="${escapeXml(text)}"`;
}

/**
 * Translation**Recycled** runtime-task The report on the project ( notification.ts): Both are the same category
 * XML-ish The model face is projected, and a copy of the second conversion table will only be crossed when a particular adjustment is made.
 */
export { escapeXml as escapeWorkflowRunText };
