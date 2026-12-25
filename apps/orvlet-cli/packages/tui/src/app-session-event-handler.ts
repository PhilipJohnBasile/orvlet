import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import type { TuiCopy } from "@orvlet/i18n";
import React from "react";
import { applySessionEventToState } from "./app-events.js";
import { describeSessionEvent } from "./state.js";
import { isSubagentToolMirror } from "./app-subagent-events.js";

type SessionEventHandlers = Parameters<typeof applySessionEventToState>[1];

/**
 * A memory window of applied event ids.
 *
 * Why it is needed: the cross-turn permanent subscription and the per-turn `onEvent` will **at the same time** see the same thing, and the mirror itself
 * is idempotent (a shared reducer returns null for the same event), not a rewrite —
 * `assistant_message` is an unconditional append, so double-counting would make the response appear twice on screen.
 *
 * A window is enough: the two sinks emit at the same time and trigger the sequence; duplicates are always close together, and there is no need to remember the whole session.
 */
const MAX_REMEMBERED_EVENT_IDS = 2_048;

/**
 * Only events from the **main session** are allowed to be rendered.
 *
 * Why filtering is required: actor / subsession raw events enter through `notifyExternalChildSessionEvent`
 * into **the same external sink as the parent runtime**, and **keep their own child sessionId** (the protocol relies on this
 * to route detached live sessions to the table). The TUI sink hangs on that same collection and gets the same per-turn onEvent,
 * so without filtering, actor message flow, tool calls, submit_result, and turn_complete would all be drawn into the main view.
 *
 * dwf progress is itself a **parent session** event (`session.events.ts:134` "Append to Father Session"), so the toolcard's
 * settlement completion cycle is not affected — they still work on the TUI's only two surfaces.
 *
 * Better a little extra rendering under the main sessionId than a missing id that lets the whole empty section be redrawn.
 */
function isMainSessionEvent(event: SessionEvent, mainSessionId: string | undefined): boolean {
  // Tool mirrors deliberately carry the parent's sessionId. They are activity
  // metadata, not parent transcript/tool/usage facts.
  if (isSubagentToolMirror(event)) return false;
  if (!mainSessionId) return true;
  const eventSessionId = typeof event.sessionId === "string" ? event.sessionId : undefined;
  if (eventSessionId === undefined) return true;
  return eventSessionId === mainSessionId;
}

type SessionEventApplierInput = SessionEventHandlers & {
  subscribeSessionEvents?: (sink: (event: SessionEvent) => void) => () => void;
  observeSessionEvent?: (event: SessionEvent) => void;
  /** Collects a main-session `model_anomaly_warning` for the warnings viewer (specs/tui-warnings-viewer.md). */
  observeWarning?: (event: SessionEvent) => void;
  copy: TuiCopy;
  getMainSessionId?: () => string | undefined;
  setLastEvent: (event: string) => void;
};

/**
 * Full access stream: session gate → Go to Weight → apply to the state.
 *
 * Exporting a pure function (with the seen-set held by the caller) rather than only keeping a hook is intended to make **Effects** testable:
 * A regression where turn_complete's actor fallback appends content to the main transcription can only be ruled out at the pipeline level,
 * not at the word level; whether return is actually applied cannot be proven.
 *
 * The gate is established before weighing: foreign events should not take up weighing window slots (windows are bounded; if actor events are displaced,
 * the main session will repeat into the past).
 */
function applyMainSessionEvent(
  event: SessionEvent,
  applied: Set<string>,
  input: SessionEventApplierInput,
): boolean {
  if (!isMainSessionEvent(event, input.getMainSessionId?.())) return false;
  if (!rememberSessionEvent(applied, event)) return false;
  input.setLastEvent(describeSessionEvent(event));
  applySessionEventToState(event, input, input.copy);
  if (event.type === SessionEventType.ModelAnomalyWarning) input.observeWarning?.(event);
  return true;
}

export function useSessionEventApplier(
  input: SessionEventApplierInput,
): (event: SessionEvent) => void {
  const appliedEventIdsRef = React.useRef<Set<string>>(new Set());
  const applyEvent = React.useCallback(
    (event: SessionEvent) => {
      input.observeSessionEvent?.(event);
      applyMainSessionEvent(event, appliedEventIdsRef.current, input);
    },
    [input],
  );
  useSessionEventSubscription(input.subscribeSessionEvents, applyEvent);
  return applyEvent;
}

/** A stable subscription survives renders; both event sources share the applier. */
function useSessionEventSubscription(
  subscribe: ((sink: (event: SessionEvent) => void) => () => void) | undefined,
  applyEvent: (event: SessionEvent) => void,
): void {
  const latest = React.useRef(applyEvent);
  latest.current = applyEvent;
  React.useEffect(() => subscribe?.((event) => latest.current(event)), [subscribe]);
}

/**
 * Record this event; returning false indicates it has been applied (the caller should proceed through the entire flow).
 *
 * Events without an id are always released: it is better to render once redundantly than to drop the entire event because one key is missing.
 */
function rememberSessionEvent(applied: Set<string>, event: SessionEvent): boolean {
  const eventId = typeof event.id === "string" && event.id.length > 0 ? event.id : undefined;
  if (eventId === undefined) return true;
  if (applied.has(eventId)) return false;
  applied.add(eventId);
  if (applied.size > MAX_REMEMBERED_EVENT_IDS) {
    // Set preserves insertion order; the oldest entries are removed first.
    const excess = applied.size - MAX_REMEMBERED_EVENT_IDS;
    let removed = 0;
    for (const id of applied) {
      applied.delete(id);
      removed += 1;
      if (removed >= excess) break;
    }
  }
  return true;
}
