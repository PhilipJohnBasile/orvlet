/**
 * Workflow run details page adaptation and observation:
 * the run head / cold read, plus the event log lines `node-waiting` / `node-executing` / `concurrency-changed`.
 * The subordinate label is **not in** here: it is only a word in a triangle, rendered directly by the protocol actor state.
 *
 * Extracted from the pure rules of workflowRunPanel.ts (to preserve the max-lines limit), and one thing: **the moment received
 * registration**. The protocol only has a relative amount (`cooldownMs` — the engine has no clock deadline); only the UI registers
 * "the first time it saw this situation" by object identity (WeakMap): the protocol keeps the same object reference for unchanged `concurrency`,
 * and a replacement with a new event is a new object, so it re-registers. This is not put into the contract, because it is a local observation, not an engine fact.
 */
import type { WorkflowRunConcurrency } from "@orvlet/shared/orvlet-protocol-v4";
import type { WorkflowRunEventItem, WorkflowRunEventLine } from "./workflowRunPanel.js";

const MS_PER_SECOND = 1_000;
const I18N_PREFIX = "chat.toolCall.workflow.run.";
const EVENT_KEY_PREFIX = `${I18N_PREFIX}event.`;

type FormatMessage = (descriptor: { id: string }, values?: Record<string, string>) => string;

/**
 * Throttle reason mapping: known reason codes mapped to i18n keys.
 * Unmapped reason strings fall back to displaying the raw reason text.
 */
const REASON_LABEL_KEY: Readonly<Record<string, string>> = {
  rate_limited: "throttle.reason.rateLimited",
  provider_overloaded: "throttle.reason.overloaded",
  server_error: "throttle.reason.transient",
  network_error: "throttle.reason.transient",
  timeout: "throttle.reason.transient",
  stream_idle_timeout: "throttle.reason.transient",
  stale_connection: "throttle.reason.transient",
  proxy_error: "throttle.reason.transient",
};

export function throttleReasonLabel(reason: string, formatMessage: FormatMessage): string {
  const key = REASON_LABEL_KEY[reason];
  return key === undefined ? reason : formatMessage({ id: `${I18N_PREFIX}${key}` });
}

// ── receiving the time of registration ──

const concurrencyReceivedAt = new WeakMap<WorkflowRunConcurrency, number>();

function stamp<T extends object>(registry: WeakMap<T, number>, subject: T, now: number): number {
  const seen = registry.get(subject);
  if (seen !== undefined) return seen;
  registry.set(subject, now);
  return now;
}

// ── run head ──

interface WorkflowRunConcurrencyView {
  /**
   * The number on the chip: **actual** — jointly `min(cap, limit)` —
   * sharing the bars cap with the run's own limit. This time the user sees
   * it run at this moment: how many sub-agents can be flying, which of the
   * two fields is working, without reading numbers to answer the question.
   */
  cap: number;
  ceiling: number;
  /** Colded deadline (epoch ms); No cooling or absence at the time of expiration. */
  cooldownUntil?: number;
}

/**
 * Run head and number of readings. Only when **the actual combination <
 * ceiling** at the time: a run on the roof has nothing to say. Cooling
 * from receipt time + `cooldownMs` tweeted deadline; expired is absent —
 * the UI does not show a time that has passed.
 */
export function workflowRunConcurrencyView(
  concurrency: WorkflowRunConcurrency | undefined,
  now: number,
): WorkflowRunConcurrencyView | undefined {
  if (concurrency === undefined) return undefined;
  const effective = Math.min(concurrency.cap, concurrency.limit ?? concurrency.cap);
  if (effective >= concurrency.ceiling) return undefined;
  const view: WorkflowRunConcurrencyView = { cap: effective, ceiling: concurrency.ceiling };
  if (concurrency.cooldownMs !== undefined) {
    const until = stamp(concurrencyReceivedAt, concurrency, now) + concurrency.cooldownMs;
    if (until > now) view.cooldownUntil = until;
  }
  return view;
}

// ── The Event Diary ──

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refText(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const { siteId, ordinal } = value;
  if (typeof siteId !== "string" || siteId.length === 0) return undefined;
  return typeof ordinal === "number" ? `${siteId}@${ordinal}` : siteId;
}

/**
 * 3 responses to adaptation (node-waiting / node-executing /
 * concurrency-changed) → events in the journal; the rest of the types
 * return undefined (return to the headline default and the bottom
 * workflowRunEventLines). The rest of the branches follow the same
 * discipline: defensive reading, an unreadable event never hangs the
 * whole page; tone default: waiting is not failure, cap change is not —
 * they are self-adjusted when running.
 */
export function workflowRunConcurrencyEventLine(
  event: WorkflowRunEventItem,
  formatMessage: FormatMessage,
): WorkflowRunEventLine | undefined {
  const { payload } = event;
  const base = {
    sequence: event.sequence,
    type: event.type,
    ...(event.truncated ? { truncated: event.truncated as true } : {}),
    tone: "default" as const,
  };
  const withDetail = (label: string, detail: string | undefined): WorkflowRunEventLine => ({
    ...base,
    label,
    ...(detail === undefined ? {} : { detail }),
  });
  switch (event.type) {
    // node-waiting: cause=slot is on the front of the door, there is
    // nothing else to say; cause=backoff with runner of — avoid the cause
    // and time: the logs do not show these details, and the event logs are
    // their only point of departure.
    case "node-waiting": {
      if (payload.cause === "memory") {
        return withDetail(
          formatMessage({ id: `${EVENT_KEY_PREFIX}nodeWaitingMemory` }),
          refText(payload.instance),
        );
      }
      if (payload.cause !== "backoff") {
        return withDetail(
          formatMessage({ id: `${EVENT_KEY_PREFIX}nodeWaitingSlot` }),
          refText(payload.instance),
        );
      }
      const reason =
        typeof payload.reason === "string"
          ? throttleReasonLabel(payload.reason, formatMessage)
          : "?";
      const seconds =
        typeof payload.delayMs === "number"
          ? String(Math.ceil(payload.delayMs / MS_PER_SECOND))
          : "?";
      return withDetail(
        formatMessage({ id: `${EVENT_KEY_PREFIX}nodeWaitingBackoff` }, { reason, seconds }),
        refText(payload.instance),
      );
    }
    case "node-executing":
      return withDetail(
        formatMessage({ id: `${EVENT_KEY_PREFIX}nodeExecuting` }),
        refText(payload.instance),
      );
    case "concurrency-changed": {
      const previous = typeof payload.previous === "number" ? String(payload.previous) : "?";
      const next = typeof payload.next === "number" ? String(payload.next) : "?";
      const key =
        typeof payload.key === "string" && payload.key.length > 0 ? payload.key : undefined;
      return withDetail(
        formatMessage({ id: `${EVENT_KEY_PREFIX}concurrencyChanged` }, { previous, next }),
        key,
      );
    }
    default:
      return undefined;
  }
}
