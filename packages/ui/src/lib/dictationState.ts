/**
 * Dictation UI state (specs/voice-input.md). Pure: the reducer and the readiness decision are unit
 * tested; `useDictation` drives them and talks to the platform.
 *
 * idle → preparing → (requesting →) listening → processing → idle, with the error phases
 * permissionDenied, unavailable and error. An attempt number makes late async results harmless.
 */
import type {
  VoiceEndReason,
  VoicePermissionKind,
  VoiceStatus,
} from "@orvlet/shared";

export type DictationPhase =
  | "idle"
  | "preparing"
  | "requesting"
  | "listening"
  | "processing"
  | "permissionDenied"
  | "unavailable"
  | "error";

export interface DictationState {
  phase: DictationPhase;
  /** Increases with every press that starts an attempt; async results of older attempts are ignored. */
  attempt: number;
  sessionId: string | null;
  /** Started by the push-to-talk shortcut (release stops). */
  pushToTalk: boolean;
  permission?: VoicePermissionKind;
  language?: string;
  downloadable?: boolean;
  message?: string;
}

export const INITIAL_DICTATION_STATE: DictationState = {
  phase: "idle",
  attempt: 0,
  sessionId: null,
  pushToTalk: false,
};

export type DictationAction =
  | { type: "begin"; pushToTalk: boolean }
  | { type: "permissionPrompt"; attempt: number; kind: VoicePermissionKind }
  | { type: "permissionGranted"; attempt: number }
  | { type: "permissionDenied"; attempt: number; kind: VoicePermissionKind }
  | { type: "unavailable"; attempt: number; language: string; downloadable: boolean; message?: string }
  | { type: "started"; attempt: number; sessionId: string }
  | { type: "failed"; attempt: number; message: string }
  | { type: "stop" }
  | { type: "cancel" }
  | { type: "ended"; sessionId: string; reason: VoiceEndReason; message?: string }
  | { type: "dismiss" };

/** Phases in which Escape cancels and the mic button shows a live session. */
export function isDictationActive(phase: DictationPhase): boolean {
  return phase === "preparing" || phase === "requesting" || phase === "listening" || phase === "processing";
}

export function isDictationProblem(phase: DictationPhase): boolean {
  return phase === "permissionDenied" || phase === "unavailable" || phase === "error";
}

export function dictationReducer(state: DictationState, action: DictationAction): DictationState {
  switch (action.type) {
    case "begin":
      if (isDictationActive(state.phase)) return state;
      return {
        phase: "preparing",
        attempt: state.attempt + 1,
        sessionId: null,
        pushToTalk: action.pushToTalk,
      };
    case "permissionPrompt":
      if (action.attempt !== state.attempt || state.phase !== "preparing") return state;
      return { ...state, phase: "requesting", permission: action.kind };
    case "permissionGranted":
      if (action.attempt !== state.attempt || state.phase !== "requesting") return state;
      return { ...state, phase: "preparing" };
    case "permissionDenied":
      if (action.attempt !== state.attempt || !isPreparingPhase(state.phase)) return state;
      return { ...state, phase: "permissionDenied", permission: action.kind, sessionId: null };
    case "unavailable":
      if (action.attempt !== state.attempt || !isPreparingPhase(state.phase)) return state;
      return {
        ...state,
        phase: "unavailable",
        language: action.language,
        downloadable: action.downloadable,
        ...(action.message ? { message: action.message } : {}),
        sessionId: null,
      };
    case "started":
      if (action.attempt !== state.attempt || state.phase !== "preparing") return state;
      return { ...state, phase: "listening", sessionId: action.sessionId };
    case "failed":
      if (action.attempt !== state.attempt || !isPreparingPhase(state.phase)) return state;
      return { ...state, phase: "error", message: action.message, sessionId: null };
    case "stop":
      if (state.phase === "listening") return { ...state, phase: "processing" };
      // Released or pressed again before the microphone was live: the attempt is abandoned.
      if (isPreparingPhase(state.phase)) return { ...INITIAL_DICTATION_STATE, attempt: state.attempt };
      return state;
    case "cancel":
      if (!isDictationActive(state.phase)) return state;
      return { ...INITIAL_DICTATION_STATE, attempt: state.attempt };
    case "ended":
      if (action.sessionId !== state.sessionId) return state;
      if (action.reason === "error") {
        return {
          ...state,
          phase: "error",
          sessionId: null,
          message: action.message ?? "Dictation stopped because of an error.",
        };
      }
      return { ...INITIAL_DICTATION_STATE, attempt: state.attempt };
    case "dismiss":
      if (!isDictationProblem(state.phase)) return state;
      return { ...INITIAL_DICTATION_STATE, attempt: state.attempt };
  }
}

function isPreparingPhase(phase: DictationPhase): boolean {
  return phase === "preparing" || phase === "requesting";
}

export type DictationReadiness =
  | { kind: "ready" }
  | { kind: "requestPermission"; permission: VoicePermissionKind }
  | { kind: "permissionDenied"; permission: VoicePermissionKind }
  | { kind: "unavailable"; language: string; downloadable: boolean }
  | { kind: "error"; message: string };

/**
 * What a press should do with the current status. A permission that was never asked for is
 * requested (this is the only prompt path besides Settings → Voice); a refused one is explained.
 */
export function resolveDictationReadiness(status: VoiceStatus | null | undefined): DictationReadiness {
  if (!status) return { kind: "error", message: "Voice input is not available." };
  if (!status.supported) {
    return {
      kind: "error",
      message:
        status.unsupportedReason === "platform"
          ? "Voice input is available on macOS only."
          : status.unsupportedReason === "os-version"
            ? "Voice input needs macOS 14 or later."
            : "This build does not include the voice helper.",
    };
  }
  if (status.error || !status.language) {
    return { kind: "error", message: status.error ?? "The voice status could not be read." };
  }
  const language = status.language.resolved ?? status.language.requested;
  if (status.language.availability === "unsupported") {
    return { kind: "unavailable", language, downloadable: false };
  }
  if (status.language.availability === "downloadable") {
    return { kind: "unavailable", language, downloadable: true };
  }
  if (status.inputSource !== "testAudio") {
    const microphone = permissionStep("microphone", status.microphone);
    if (microphone) return microphone;
  }
  const speech = permissionStep("speechRecognition", status.speechRecognition);
  if (speech) return speech;
  return { kind: "ready" };
}

function permissionStep(
  permission: VoicePermissionKind,
  value: VoiceStatus["microphone"],
): DictationReadiness | null {
  if (value === "notDetermined") return { kind: "requestPermission", permission };
  if (value === "denied" || value === "restricted") return { kind: "permissionDenied", permission };
  if (value === null) return { kind: "error", message: "The permission state could not be read." };
  return null;
}

/** Human text for a problem phase (the mic button tooltip and the inline notice). */
export function describeDictationProblem(state: DictationState): string | null {
  switch (state.phase) {
    case "permissionDenied":
      return state.permission === "speechRecognition"
        ? "Orvlet can't use speech recognition. Allow it in System Settings → Privacy & Security → Speech Recognition."
        : "Orvlet can't use the microphone. Allow it in System Settings → Privacy & Security → Microphone.";
    case "unavailable":
      return state.downloadable
        ? `On-device dictation for ${state.language ?? "this language"} isn't installed. Download it in Settings → Voice.`
        : `On-device dictation isn't available for ${state.language ?? "this language"}. Orvlet never sends audio to a server instead.`;
    case "error":
      return state.message ?? "Dictation failed.";
    default:
      return null;
  }
}

/** Accessible label of the mic button. */
export function dictationButtonLabel(phase: DictationPhase): string {
  switch (phase) {
    case "preparing":
      return "Starting dictation…";
    case "requesting":
      return "Waiting for microphone permission…";
    case "listening":
      return "Stop dictation";
    case "processing":
      return "Finishing dictation…";
    default:
      return "Dictate";
  }
}
