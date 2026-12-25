/**
 * The voice controller's per-session extras (specs/voice-input.md, "Microphone, dictionary and
 * recent dictations" and "Filler words"): the `start` params for the dictionary and the chosen
 * microphone, filler-word cleanup, and the recent dictations kept in memory.
 */
import {
  cleanDictationText,
  VOICE_RECENT_DICTATIONS_MAX,
  VOICE_VOCABULARY_MAX_TERMS,
  type VoiceEndReason,
  type VoiceEvent,
  type VoiceRecentDictation,
} from "@orvlet/shared";
import type { Session, VoiceSessionPreferences } from "./voiceControllerTypes.js";

/** Route session termination to the owning dictation, conversation, or wake listener. */
export function notifyVoiceSessionEnded(
  current: Session,
  reason: VoiceEndReason,
  text: string,
  error?: { code: string; message: string },
  clip?: Extract<VoiceEvent, { type: "ended" }>["clip"],
): void {
  if (current.mode === "wake") {
    current.wake?.onEnded(reason === "error");
    return;
  }
  if (current.mode === "conversation") {
    current.owner.sendConversation?.({ sessionId: current.id, type: "ended", reason, ...(error ? { error } : {}) });
    return;
  }
  current.owner.send({ sessionId: current.id, type: "ended", reason, text, ...(error ? { error } : {}), ...(clip ? { clip } : {}) });
}

/** Read the controller's current session without retaining a second owner or session. */
export function isActiveConversationOwner(current: Session | null, ownerId: number, sessionId: string): boolean {
  return Boolean(current && current.owner.id === ownerId && current.id === sessionId
    && current.mode === "conversation" && current.state === "active");
}

/** `start` params for the dictionary and the microphone; never a device for a test audio file. */
export function sessionInputParams(
  preferences: VoiceSessionPreferences,
  testAudioFile: string | null | undefined,
): { vocabulary?: string[]; inputDevice?: string; voiceProcessing?: boolean } {
  const vocabulary = (preferences.vocabulary ?? []).slice(0, VOICE_VOCABULARY_MAX_TERMS);
  return {
    ...(vocabulary.length > 0 ? { vocabulary } : {}),
    ...(!testAudioFile && preferences.inputDevice ? { inputDevice: preferences.inputDevice } : {}),
    ...(preferences.voiceProcessing ? { voiceProcessing: true } : {}),
  };
}

/** For the log: which input a session opened, never a device name or UID. */
export function describeInput(input: string | undefined): string {
  if (!input) return "";
  return `, input ${input === "default" || input === "testAudio" ? input : "selected microphone"}`;
}

/** A session's text with filler words removed when the session asks for it. */
export function cleanedText(current: Session, text: string): string {
  return current.removeFillerWords ? cleanDictationText(text) : text;
}

/** Recent dictations: final text of stopped dictations, newest first, in memory only. */
export function createRecentDictations(now: () => number) {
  let entries: VoiceRecentDictation[] = [];
  return {
    remember(current: Session, text: string): void {
      const trimmed = text.trim();
      if (!trimmed || (current.mode !== "recognize" && current.mode !== "record")) return;
      const endedAt = now();
      const duration = current.startedAt ? Math.max(0, Math.round((endedAt - current.startedAt) / 100) / 10) : null;
      const entry: VoiceRecentDictation = {
        id: current.id,
        timestamp: endedAt,
        text: trimmed,
        ...(duration !== null ? { durationSeconds: duration } : {}),
      };
      entries = [entry, ...entries.filter((existing) => existing.id !== current.id)].slice(0, VOICE_RECENT_DICTATIONS_MAX);
    },
    list: (): VoiceRecentDictation[] => entries.map((entry) => ({ ...entry })),
    clear(): void {
      entries = [];
    },
  };
}
