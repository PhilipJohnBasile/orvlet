/**
 * The "Hey Orvlet" wake word (specs/voice-conversation.md, "Wake word"): when Main may listen for
 * it, and whether a transcript contains it. Pure.
 */
import type { VoicePermissionState, VoiceWakeWordRecognizer, VoiceWakeWordState } from "@orvlet/shared";

const GREETINGS = new Set(["hey", "hi", "okay", "ok"]);
/** Spellings a recognizer produces for the name, as one word or two. */
// "orblet": faster-whisper-base; "orvett": macOS SpeechAnalyzer on-device recognizer saying "Hey Orvlet".
const NAMES_ONE_WORD = new Set(["orvlet", "orvlets", "orvelet", "orvlette", "orblet", "orvett"]);
const NAMES_TWO_WORDS = new Set(["orv let", "orb let", "or let"]);

/** Lowercase words without punctuation. */
export function wakeWords(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/gu, "")
    .replace(/[^a-z0-9\s]/gu, " ")
    .split(/\s+/u)
    .filter(Boolean);
}

/** True when a greeting is directly followed by the name. */
export function matchesWakePhrase(text: string): boolean {
  const words = wakeWords(text);
  for (let index = 0; index < words.length - 1; index += 1) {
    if (!GREETINGS.has(words[index]!)) continue;
    const next = words[index + 1]!;
    if (NAMES_ONE_WORD.has(next)) return true;
    const pair = `${next} ${words[index + 2] ?? ""}`;
    if (NAMES_TWO_WORDS.has(pair)) return true;
  }
  return false;
}

/** Two seconds between a detection and listening again, so one phrase starts voice mode once. */
export const WAKE_WORD_COOLDOWN_MS = 2_000;

export interface WakeWordGateInput {
  enabled: boolean;
  supported: boolean;
  microphone: VoicePermissionState | null;
  /** On-device recognition availability for the language (needed only by the on-device recognizer). */
  language: "installed" | "downloadable" | "unsupported" | null;
  /** What hears the phrase; the Orvlet Engine routes need no on-device speech model. Default on-device. */
  recognizer?: VoiceWakeWordRecognizer;
  /** Unpackaged test mode: an audio file and scripted transcripts replace the mic and recognizer. */
  testInput: boolean;
  windowCount: number;
  screenLocked: boolean;
  suspended: boolean;
  /** A dictation or conversation is using the microphone. */
  sessionActive: boolean;
  now: number;
  lastDetectionAt: number | null;
}

/** `listening` when Main should listen now; otherwise why not. Never implies a permission prompt. */
export function shouldListenForWakeWord(input: WakeWordGateInput): VoiceWakeWordState {
  if (!input.enabled) return "off";
  if (!input.supported) return "unavailable";
  if (!input.testInput) {
    // `notRequired`: a test-audio helper, which never opens a microphone.
    if (input.microphone !== "granted" && input.microphone !== "notRequired") return "needsMicrophone";
    if ((input.recognizer ?? "onDevice") === "onDevice" && input.language !== "installed") return "needsLanguage";
  }
  if (input.windowCount === 0 || input.screenLocked || input.suspended || input.sessionActive) return "paused";
  if (input.lastDetectionAt !== null && input.now - input.lastDetectionAt < WAKE_WORD_COOLDOWN_MS) return "paused";
  return "listening";
}
