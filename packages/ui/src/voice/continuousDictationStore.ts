// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Cross-thread and browser-annotation continuous dictation store (WS-2E).
 * Pins an active recording session to its originating `taskId` (or browser-annotation `pageKey`)
 * so switching active tasks keeps transcribing exclusively into the originating draft without
 * dropping or misrouting text.
 */
import { useSyncExternalStore } from "react";

export type ContinuousDictationOrigin =
  | { kind: "task"; taskId: string; workspaceKey?: string }
  | { kind: "browser-annotation"; pageKey: string; taskId?: string };

export interface ContinuousDictationSession {
  sessionId: string;
  origin: ContinuousDictationOrigin;
  targetKey: string;
  startedAt: number;
  lastTranscript: string;
  active: boolean;
}

export interface ContinuousDictationState {
  activeSession: ContinuousDictationSession | null;
  activeViewTaskId: string | null;
  /** Transcript text buffered for an unmounted originating draft while the user switched away. */
  bufferedByTargetKey: Record<string, string>;
}

export interface ContinuousDictationSink {
  onTranscript: (text: string, isFinal: boolean) => void;
  onRevert?: () => void;
}

export function dictationTargetKey(origin: ContinuousDictationOrigin): string {
  if (origin.kind === "task") {
    return origin.workspaceKey
      ? `task:${origin.workspaceKey}::${origin.taskId}`
      : `task:${origin.taskId}`;
  }
  return `browser-annotation:${origin.pageKey}`;
}

let state: ContinuousDictationState = {
  activeSession: null,
  activeViewTaskId: null,
  bufferedByTargetKey: {},
};

const listeners = new Set<() => void>();
const sinks = new Map<string, ContinuousDictationSink>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getContinuousDictationState(): ContinuousDictationState {
  return state;
}

export function subscribeContinuousDictation(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useContinuousDictationState(): ContinuousDictationState {
  return useSyncExternalStore(
    subscribeContinuousDictation,
    getContinuousDictationState,
    getContinuousDictationState,
  );
}

/** Registers a mounted draft sink for one target key; returns an unregister callback. */
export function registerDictationTargetSink(
  targetKey: string,
  sink: ContinuousDictationSink,
): () => void {
  sinks.set(targetKey, sink);
  return () => {
    if (sinks.get(targetKey) === sink) {
      sinks.delete(targetKey);
    }
  };
}

/** Pins a new recording session to its immutable originating target. */
export function startPinnedDictationSession(input: {
  sessionId: string;
  origin: ContinuousDictationOrigin;
  now?: number;
}): ContinuousDictationSession {
  const targetKey = dictationTargetKey(input.origin);
  const frozenOrigin: ContinuousDictationOrigin =
    input.origin.kind === "task"
      ? Object.freeze({
          kind: "task" as const,
          taskId: input.origin.taskId,
          ...(input.origin.workspaceKey ? { workspaceKey: input.origin.workspaceKey } : {}),
        })
      : Object.freeze({
          kind: "browser-annotation" as const,
          pageKey: input.origin.pageKey,
          ...(input.origin.taskId ? { taskId: input.origin.taskId } : {}),
        });
  const session: ContinuousDictationSession = {
    sessionId: input.sessionId,
    origin: frozenOrigin,
    targetKey,
    startedAt: input.now ?? Date.now(),
    lastTranscript: "",
    active: true,
  };
  state = {
    ...state,
    activeSession: session,
  };
  emit();
  return session;
}

/** Updates the user's currently viewed task WITHOUT cancelling or rerouting a pinned session. */
export function setActiveDictationViewTask(taskId: string | null): void {
  if (state.activeViewTaskId === taskId) return;
  state = {
    ...state,
    activeViewTaskId: taskId,
  };
  emit();
}

/**
 * Routes an incoming transcript strictly to the session's pinned originating target.
 * If the origin target is mounted, updates its live sink; otherwise buffers into that origin's
 * draft slot so switching tasks never drops or misroutes text into another task.
 */
export function deliverPinnedDictationTranscript(input: {
  sessionId: string;
  text: string;
  isFinal: boolean;
}): { delivered: boolean; buffered: boolean; targetKey: string | null } {
  const session = state.activeSession;
  if (!session || session.sessionId !== input.sessionId) {
    return { delivered: false, buffered: false, targetKey: null };
  }
  const targetKey = session.targetKey;
  const sink = sinks.get(targetKey);
  const nextSession: ContinuousDictationSession = {
    ...session,
    lastTranscript: input.text,
  };

  if (sink) {
    sink.onTranscript(input.text, input.isFinal);
    state = { ...state, activeSession: nextSession };
    emit();
    return { delivered: true, buffered: false, targetKey };
  }

  const nextBuffered = { ...state.bufferedByTargetKey };
  if (input.text.trim()) {
    nextBuffered[targetKey] = input.text;
  }
  state = {
    ...state,
    activeSession: nextSession,
    bufferedByTargetKey: nextBuffered,
  };
  emit();
  return { delivered: false, buffered: true, targetKey };
}

/** Ends or cancels a pinned session; cancelled sessions discard unmounted buffers for that target. */
export function endPinnedDictationSession(
  sessionId: string,
  reason: "completed" | "cancelled" | "error",
): void {
  const session = state.activeSession;
  if (!session || session.sessionId !== sessionId) return;
  const targetKey = session.targetKey;
  const sink = sinks.get(targetKey);
  const nextBuffered = { ...state.bufferedByTargetKey };
  if (reason === "cancelled") {
    sink?.onRevert?.();
    delete nextBuffered[targetKey];
  }
  state = {
    ...state,
    activeSession: null,
    bufferedByTargetKey: nextBuffered,
  };
  emit();
}

/** Returns and clears any transcript buffered for a target while it was unmounted. */
export function consumeBufferedDictationForTarget(targetKey: string): string | null {
  const text = state.bufferedByTargetKey[targetKey];
  if (!text) return null;
  const nextBuffered = { ...state.bufferedByTargetKey };
  delete nextBuffered[targetKey];
  state = { ...state, bufferedByTargetKey: nextBuffered };
  emit();
  return text;
}

export function getBufferedDictationForTarget(targetKey: string): string | null {
  return state.bufferedByTargetKey[targetKey] ?? null;
}

export function isDictationBackgroundedForView(
  current: ContinuousDictationState = state,
): boolean {
  const session = current.activeSession;
  if (!session || !session.active) return false;
  if (session.origin.kind === "task") {
    return current.activeViewTaskId !== null && current.activeViewTaskId !== session.origin.taskId;
  }
  return (
    session.origin.taskId !== undefined &&
    current.activeViewTaskId !== null &&
    current.activeViewTaskId !== session.origin.taskId
  );
}

/** Test-only reset helper. */
export function resetContinuousDictationStore(): void {
  sinks.clear();
  state = {
    activeSession: null,
    activeViewTaskId: null,
    bufferedByTargetKey: {},
  };
  emit();
}
