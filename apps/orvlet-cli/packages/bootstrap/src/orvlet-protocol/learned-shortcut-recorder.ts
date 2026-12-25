// Learned shortcut recording (specs/learned-shortcut-replay.md, row 1981): the runtime's own event
// stream is the source of truth for a turn's input and the steps it scheduled. A small decorator on
// the session event store keeps the draft and reports a successful turn's replayable steps to the
// owning Host, which stores them under the workspace's `.orvlet/learned-shortcuts.json`. The Host
// never needs to scrape a UI event channel, and the same record works for every renderer.
import {
  SessionEventType,
  type SessionEvent,
  type SessionEventStorePort,
} from "@orvlet/contracts";
import { isLearnedShortcutTool, type LearnedShortcutStep } from "@orvlet/shared/learned-shortcuts";

export interface LearnedShortcutRecord {
  request: string;
  steps: LearnedShortcutStep[];
}

export interface LearnedShortcutRecorderPort {
  /** Reports a successful turn's steps; a failure leaves the shortcut unrecorded. */
  record(input: LearnedShortcutRecord): Promise<unknown>;
}

export interface LearnedShortcutEventRecorder {
  observe(event: SessionEvent): void;
  /** Waits for any in-flight report; for shutdown and tests. */
  flush(): Promise<void>;
}

interface Draft {
  request: string;
  steps: LearnedShortcutStep[];
  toolCallIds: Set<string>;
}

/** What a TurnStarted/ToolCallScheduled/TurnComplete event contributes to a draft. */
export function learnedShortcutEventRecorder(
  port: LearnedShortcutRecorderPort,
): LearnedShortcutEventRecorder {
  const drafts = new Map<string, Draft>();
  const writes = new Set<Promise<void>>();
  function observe(event: SessionEvent): void {
    const turnId = String(event.turnId ?? "");
    if (!turnId) return;
    if (event.type === SessionEventType.TurnStarted) {
      const input = (event.payload as { input?: unknown } | undefined)?.input;
      if (typeof input === "string" && input.trim() && !drafts.has(turnId)) {
        drafts.set(turnId, { request: input, steps: [], toolCallIds: new Set() });
      }
      return;
    }
    if (event.type === SessionEventType.ToolCallScheduled) {
      const payload = event.payload as
        | { toolCallId?: unknown; toolName?: unknown; input?: unknown }
        | undefined;
      const draft = drafts.get(turnId);
      if (
        draft &&
        typeof payload?.toolCallId === "string" &&
        typeof payload.toolName === "string" &&
        !draft.toolCallIds.has(payload.toolCallId) &&
        isLearnedShortcutTool(payload.toolName) &&
        payload.input &&
        typeof payload.input === "object" &&
        !Array.isArray(payload.input)
      ) {
        draft.toolCallIds.add(payload.toolCallId);
        draft.steps.push({
          tool: payload.toolName,
          input: payload.input as Record<string, unknown>,
          approvalScope: "once",
        });
      }
      return;
    }
    if (event.type !== SessionEventType.TurnComplete && event.type !== SessionEventType.TurnError) {
      return;
    }
    const draft = drafts.get(turnId);
    drafts.delete(turnId);
    const resultType =
      event.type === SessionEventType.TurnComplete
        ? (event.payload as { resultType?: unknown } | undefined)?.resultType
        : "error";
    if (
      !draft ||
      draft.steps.length === 0 ||
      event.type !== SessionEventType.TurnComplete ||
      (resultType !== undefined && resultType !== "success")
    ) {
      return;
    }
    const write = port
      .record({ request: draft.request, steps: draft.steps })
      .catch(() => undefined)
      .then(() => undefined)
      .finally(() => writes.delete(write));
    writes.add(write);
  }
  return {
    observe,
    async flush() {
      while (writes.size > 0) await Promise.all([...writes]);
    },
  };
}

/**
 * Wraps a session event store so every appended event also feeds the learned shortcut recorder.
 * The append's own result is returned unchanged; recording never blocks or changes persistence.
 */
export function withLearnedShortcutRecording(
  store: SessionEventStorePort,
  recorder: LearnedShortcutEventRecorder,
): SessionEventStorePort {
  // Delegate every method explicitly: a spread would drop a class instance's prototype methods.
  return {
    async append(event: SessionEvent): Promise<SessionEvent> {
      const saved = await store.append(event);
      recorder.observe(saved);
      return saved;
    },
    getEvents: (sessionId) => store.getEvents(sessionId),
    getEventsAfter: (sessionId, sequenceNumber) => store.getEventsAfter(sessionId, sequenceNumber),
    getLatestSequenceNumber: (sessionId) => store.getLatestSequenceNumber(sessionId),
    deleteSession: (sessionId) => store.deleteSession(sessionId),
    ...(store.getStats ? { getStats: () => store.getStats!() } : {}),
    ...(store.pruneTransientEvents
      ? { pruneTransientEvents: (nowMs?: number) => store.pruneTransientEvents!(nowMs) }
      : {}),
  };
}
