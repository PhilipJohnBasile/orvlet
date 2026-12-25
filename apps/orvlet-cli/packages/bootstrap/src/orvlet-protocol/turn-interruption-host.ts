// Interrupted turns in the agent process (specs/interrupted-turns.md).
//
// The agent that owns a session is the single owner of its Interrupted state. It is derived from the
// stored transcript and `runtime/turn_interruption` session entries (pure detection in
// orvlet-protocol-v4/turn-interruption.ts) and published to the v4 projection through the
// memory-only `turn_interruption_changed` event. Nothing else keeps it.
//
// Event order:
//   cold hydration      → detect → snapshot seed
//   turn failed (live)  → detect → turn_interruption_changed (network only)
//   powerResumed        → watch running turns → no progress in graceMs → marker entry → stop
//                         (expectedForegroundExecutionId) → turn settles → detect → event
//   resume / discard    → resolution entry → turn_interruption_changed(null) → (resume) new turn

import { randomUUID } from "node:crypto";
import {
  SessionEventType,
  type EventId,
  type MessageWithParts,
  type SessionEvent,
  type SessionId,
  type SessionStorePort,
  type TraceId,
  type TurnInterruptionChangedPayload,
} from "@orvlet/contracts";
import type { TurnInterruptionSnapshotState } from "@orvlet/shared/orvlet-protocol-v4";
import {
  SESSION_ENTRY_TURN_INTERRUPTION,
  detectTurnInterruption,
  failureDetailFromTurnErrorPayload,
  lastTurnAnchorMessageId,
  parseTurnInterruptionEntryData,
  type TurnInterruptionEntryData,
} from "../orvlet-protocol-v4/turn-interruption.js";
import type {
  OrvletProtocolAgentServerContext,
  OrvletProtocolSessionRecord,
} from "./server-types.js";
import { describeInterruptedTurnFiles, observeWorkspaceSnapshotEvent } from "./interrupted-files.js";

export const DEFAULT_SLEEP_STALL_GRACE_MS = 20_000;
const MIN_SLEEP_STALL_GRACE_MS = 1_000;
const MAX_SLEEP_STALL_GRACE_MS = 120_000;
const TURN_SETTLE_TIMEOUT_MS = 5_000;

export async function readTurnInterruptionEntries(
  store: Pick<SessionStorePort, "sessionEntries"> | undefined,
  sessionId: string,
): Promise<TurnInterruptionEntryData[]> {
  if (!store?.sessionEntries) return [];
  const entries = await store.sessionEntries({
    sessionID: sessionId as SessionId,
    type: SESSION_ENTRY_TURN_INTERRUPTION,
  });
  return entries
    .map((entry) => parseTurnInterruptionEntryData(entry.data))
    .filter((entry): entry is TurnInterruptionEntryData => entry !== undefined);
}

export async function saveTurnInterruptionEntry(
  store: Pick<SessionStorePort, "saveSessionEntry"> | undefined,
  sessionId: string,
  data: TurnInterruptionEntryData,
): Promise<void> {
  if (!store?.saveSessionEntry) throw new Error("fault.interruption.storeUnavailable");
  const now = Date.now();
  await store.saveSessionEntry({
    // One marker and one resolution per anchor: a repeated write replaces, never duplicates.
    id: `${sessionId}:turn_interruption:${data.anchorMessageId}:${data.kind}`,
    sessionID: sessionId as SessionId,
    type: SESSION_ENTRY_TURN_INTERRUPTION,
    touchSession: false,
    time: { created: now, updated: now },
    data,
  });
}

/** A session whose turn runs in this process is never Interrupted. */
export function recordHasActiveTurn(record: OrvletProtocolSessionRecord): boolean {
  const runtime = record.app.runtime;
  return (
    Boolean(record.activeAbortController) ||
    Boolean(runtime.getActiveTurnInfo?.()) ||
    Boolean(runtime.getActiveForegroundExecutionId?.())
  );
}

/** Detection for one session from the store; null while its turn runs here. */
export async function detectSessionTurnInterruption(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  messages?: readonly MessageWithParts[],
): Promise<TurnInterruptionSnapshotState | null> {
  const record = context.sessions.get(sessionId);
  if (record && recordHasActiveTurn(record)) return null;
  const store = context.deps.sessionStore;
  if (!store) return null;
  const [storedMessages, entries] = await Promise.all([
    messages ? Promise.resolve(messages) : store.messages({ sessionID: sessionId as SessionId }),
    readTurnInterruptionEntries(store, sessionId).catch(() => []),
  ]);
  const detected = detectTurnInterruption({ messages: storedMessages, entries });
  // Output tails of unknown-outcome commands and files changed since the turn started.
  return detected ? describeInterruptedTurnFiles(context, sessionId, detected, storedMessages) : null;
}

export async function publishTurnInterruption(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  interruption: TurnInterruptionSnapshotState | null,
): Promise<void> {
  const payload: TurnInterruptionChangedPayload = { interruption };
  const event: SessionEvent = {
    id: randomUUID() as EventId,
    sessionId: record.app.sessionId as SessionId,
    type: SessionEventType.TurnInterruptionChanged,
    timestamp: new Date(),
    traceId: record.traceContext.traceId as TraceId,
    sequenceNumber: 0,
    payload,
  };
  try {
    await record.app.runtime.appendEvent(event, record.traceContext);
  } catch (error) {
    context.logger?.warn("Interrupted turn state could not be published", {
      event: "turn_interruption.publish_failed",
      sessionId: record.app.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Re-detects and publishes (after a failed turn or a sleep stop). */
export async function refreshSessionTurnInterruption(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
): Promise<TurnInterruptionSnapshotState | null> {
  const record = context.sessions.get(sessionId);
  if (!record) return null;
  const interruption = await detectSessionTurnInterruption(context, sessionId);
  const current = context.v4Gateway?.getTurnInterruption(sessionId) ?? null;
  if (interruption || current) await publishTurnInterruption(context, record, interruption);
  return interruption;
}

// ── Sleep ─────────────────────────────────────────────────────────────────────────────────────

interface SleepWatch {
  foregroundExecutionId: string;
  startedAt: number;
  timer: ReturnType<typeof setTimeout>;
  suspendedAtMs?: number;
  resumedAtMs: number;
}

const sleepWatchesByContext = new WeakMap<
  OrvletProtocolAgentServerContext,
  Map<string, SleepWatch>
>();

function watchesOf(context: OrvletProtocolAgentServerContext): Map<string, SleepWatch> {
  let watches = sleepWatchesByContext.get(context);
  if (!watches) {
    watches = new Map();
    sleepWatchesByContext.set(context, watches);
  }
  return watches;
}

export interface PowerResumedParams {
  suspendedAtMs?: number;
  resumedAtMs: number;
  graceMs?: number;
}

export function parsePowerResumedParams(params: unknown): PowerResumedParams {
  const record =
    params && typeof params === "object" && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {};
  const finite = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const resumedAtMs = finite(record.resumedAtMs) ?? Date.now();
  const suspendedAtMs = finite(record.suspendedAtMs);
  const graceMs = finite(record.graceMs);
  return {
    resumedAtMs,
    ...(suspendedAtMs !== undefined ? { suspendedAtMs } : {}),
    ...(graceMs !== undefined
      ? { graceMs: Math.min(MAX_SLEEP_STALL_GRACE_MS, Math.max(MIN_SLEEP_STALL_GRACE_MS, graceMs)) }
      : {}),
  };
}

/**
 * The Mac woke up: watch every session whose foreground turn is waiting on the model. A turn that
 * shows no progress within the grace period is marked `sleep` and stopped with the execution id
 * captured now, so a turn that changed meanwhile is never stopped.
 */
export function handlePowerResumed(
  context: OrvletProtocolAgentServerContext,
  params: PowerResumedParams,
): { watchedSessionIds: string[] } {
  const watches = watchesOf(context);
  const graceMs = params.graceMs ?? DEFAULT_SLEEP_STALL_GRACE_MS;
  const watched: string[] = [];
  for (const [sessionId, record] of context.sessions) {
    if (record.temporary) continue;
    const foregroundExecutionId = record.app.runtime.getActiveForegroundExecutionId?.();
    if (!foregroundExecutionId) continue;
    // A long command is not a stall.
    if (context.v4Gateway?.hasRunningToolCall(sessionId)) continue;
    const previous = watches.get(sessionId);
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => {
      void stopStalledTurn(context, sessionId, foregroundExecutionId, params);
    }, graceMs);
    timer.unref?.();
    watches.set(sessionId, {
      foregroundExecutionId,
      startedAt: Date.now(),
      timer,
      resumedAtMs: params.resumedAtMs,
      ...(params.suspendedAtMs !== undefined ? { suspendedAtMs: params.suspendedAtMs } : {}),
    });
    watched.push(sessionId);
  }
  context.logger?.info("Power resumed: watching running turns", {
    event: "turn_interruption.power_resumed",
    graceMs,
    watchedCount: watched.length,
  });
  return { watchedSessionIds: watched };
}

/** Any event of the watched session counts as progress and ends its watch. */
function observeSleepWatchProgress(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  event: SessionEvent,
): void {
  const watches = sleepWatchesByContext.get(context);
  const watch = watches?.get(sessionId);
  if (!watch) return;
  if (event.type === SessionEventType.TurnInterruptionChanged) return;
  clearTimeout(watch.timer);
  watches!.delete(sessionId);
}

async function waitForTurnToSettle(record: OrvletProtocolSessionRecord): Promise<void> {
  const deadline = Date.now() + TURN_SETTLE_TIMEOUT_MS;
  while (Date.now() < deadline && recordHasActiveTurn(record)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function stopStalledTurn(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  foregroundExecutionId: string,
  params: PowerResumedParams,
): Promise<void> {
  const watches = sleepWatchesByContext.get(context);
  const watch = watches?.get(sessionId);
  if (!watch || watch.foregroundExecutionId !== foregroundExecutionId) return;
  watches!.delete(sessionId);
  const record = context.sessions.get(sessionId);
  const store = context.deps.sessionStore;
  if (!record || !store) return;
  if (record.app.runtime.getActiveForegroundExecutionId?.() !== foregroundExecutionId) return;
  // Raw provider activity is progress too: text held back (text tool calling) emits no event.
  const lastActivity = record.app.runtime.getLastProviderStreamActivityAt?.();
  if (lastActivity !== undefined && lastActivity >= watch.startedAt) return;
  try {
    const messages = await store.messages({ sessionID: sessionId as SessionId });
    const anchorMessageId = lastTurnAnchorMessageId(messages);
    if (!anchorMessageId) return;
    // The marker is written before the stop: a crash in between still shows the reason.
    await saveTurnInterruptionEntry(store, sessionId, {
      kind: "marker",
      anchorMessageId,
      reason: "sleep",
      resumedAtMs: params.resumedAtMs,
      ...(params.suspendedAtMs !== undefined ? { suspendedAtMs: params.suspendedAtMs } : {}),
    });
    const stopped = record.app.runtime.stopActiveForegroundExecution?.({
      expectedForegroundExecutionId: foregroundExecutionId,
      reason: "Interrupted: no progress after the Mac woke from sleep",
      origin: "system",
    });
    context.logger?.info("Stopped a turn stalled by sleep", {
      event: "turn_interruption.sleep_stop",
      sessionId,
      stopKind: stopped?.kind ?? "unsupported",
    });
    if (stopped?.kind !== "stopped") return;
    record.activeAbortController?.abort(new Error("Interrupted by sleep"));
    await waitForTurnToSettle(record);
    await refreshSessionTurnInterruption(context, sessionId);
  } catch (error) {
    context.logger?.warn("A turn stalled by sleep could not be stopped", {
      event: "turn_interruption.sleep_stop_failed",
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// ── Live observation ─────────────────────────────────────────────────────────────────────────

/**
 * Records an external agent's limit text for the failed turn's anchor (row 3107). An existing
 * marker for the same anchor keeps its reason and times; a turn already resolved is left alone.
 */
async function saveLimitFailureMarker(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  failureDetail: string,
): Promise<void> {
  const store = context.deps.sessionStore;
  if (!store) return;
  const messages = await store.messages({ sessionID: sessionId as SessionId });
  const anchorMessageId = lastTurnAnchorMessageId(messages);
  if (!anchorMessageId) return;
  const entries = await readTurnInterruptionEntries(store, sessionId).catch(() => []);
  if (entries.some((entry) => entry.kind === "resolution" && entry.anchorMessageId === anchorMessageId)) return;
  const existing = [...entries]
    .reverse()
    .find((entry) => entry.kind === "marker" && entry.anchorMessageId === anchorMessageId);
  await saveTurnInterruptionEntry(store, sessionId, {
    kind: "marker",
    anchorMessageId,
    reason: existing?.kind === "marker" ? existing.reason : "ended",
    ...(existing?.kind === "marker" && existing.suspendedAtMs !== undefined ? { suspendedAtMs: existing.suspendedAtMs } : {}),
    ...(existing?.kind === "marker" && existing.resumedAtMs !== undefined ? { resumedAtMs: existing.resumedAtMs } : {}),
    failureDetail,
  });
}

/** Called for every runtime event of a session (onSessionEvent). */
export function observeTurnInterruptionEvent(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  event: SessionEvent,
): void {
  const sessionId = record.app.sessionId;
  observeSleepWatchProgress(context, sessionId, event);
  observeWorkspaceSnapshotEvent(context, record, event);
  if (event.type !== SessionEventType.TurnError || record.temporary) return;
  // A lost connection shows Interrupted right away (the turn failed after its retries).
  // An external agent that stopped on a subscription limit (row 3107) leaves no assistant message,
  // so its limit text is captured here into a marker entry before detection runs; the banner then
  // shows which limit stopped the turn and when it resets instead of only the fixed reason.
  const failureDetail = failureDetailFromTurnErrorPayload(event.payload);
  void (async () => {
    await waitForTurnToSettle(record);
    if (failureDetail) await saveLimitFailureMarker(context, sessionId, failureDetail);
    await refreshSessionTurnInterruption(context, sessionId);
  })().catch((error: unknown) => {
    context.logger?.warn("Interrupted turn check after a failed turn failed", {
      event: "turn_interruption.refresh_failed",
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}
