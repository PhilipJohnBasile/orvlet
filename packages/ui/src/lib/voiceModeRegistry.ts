// Which task panes of this window can run voice conversation mode (specs/voice-conversation.md,
// "Entry points"). Each task pane registers its controls; the composer's Voice mode button reads
// its own task's entry, and the wake word starts the focused (else most recent) pane. The panes own
// the conversation state; this registry only routes the button and the wake word to them.
import { useSyncExternalStore } from "react";
import type { VoicePhase } from "@/lib/voiceConversationState.js";

export interface VoiceModeControls {
  sessionId: string;
  phase: VoicePhase;
  focused: boolean;
  toggle(): void;
  start(): void;
}

let entries: Array<{ id: number; controls: VoiceModeControls }> = [];
/** Phases in which the microphone is open for voice mode (an error or off pane is not running). */
const RUNNING_PHASES: ReadonlySet<VoicePhase> = new Set(["starting", "listening", "thinking", "speaking"]);
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Registers a pane; returns an updater and an unregister function. */
export function registerVoiceMode(controls: VoiceModeControls): {
  update(next: VoiceModeControls): void;
  unregister(): void;
} {
  const id = nextId++;
  entries = [...entries, { id, controls }];
  emit();
  return {
    update(next) {
      entries = entries.map((entry) => (entry.id === id ? { id, controls: next } : entry));
      emit();
    },
    unregister() {
      entries = entries.filter((entry) => entry.id !== id);
      emit();
    },
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function controlsFor(sessionId: string | null | undefined): VoiceModeControls | null {
  if (!sessionId) return null;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.controls.sessionId === sessionId) return entry.controls;
  }
  return null;
}

/** The voice mode controls of a task's pane, or null (a draft, or no pane). */
export function useVoiceModeControls(sessionId: string | null | undefined): VoiceModeControls | null {
  return useSyncExternalStore(
    subscribe,
    () => controlsFor(sessionId),
    () => null,
  );
}

/**
 * The voice mode shortcut (in-app `toggleVoiceMode`, or the system-wide one): stops voice mode where
 * it runs, else starts it in the focused pane (else the most recently registered one). Returns
 * "stopped", "started", or null when no task pane can run voice mode.
 */
export function toggleVoiceModeFromShortcut(): "started" | "stopped" | null {
  const running = [...entries].reverse().find((entry) => RUNNING_PHASES.has(entry.controls.phase));
  if (running) {
    running.controls.toggle();
    return "stopped";
  }
  const target =
    [...entries].reverse().find((entry) => entry.controls.focused) ?? entries[entries.length - 1];
  if (!target) return null;
  target.controls.start();
  return "started";
}

/** The wake word: starts voice mode in the focused pane, else the most recently registered one. */
export function startVoiceModeFromWake(): boolean {
  const target =
    [...entries].reverse().find((entry) => entry.controls.focused) ?? entries[entries.length - 1];
  if (!target) return false;
  target.controls.start();
  return true;
}
