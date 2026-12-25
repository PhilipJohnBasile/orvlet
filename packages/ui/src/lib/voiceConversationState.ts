// Voice conversation mode state in the renderer (specs/voice-conversation.md, "State machine").
// Pure: the reducer, and the decisions on utterances (echo, approvals) and barge-in. The hook
// (useVoiceConversation) owns the side effects.
import {
  admitTranscriptionChunk,
  createIncrementalTranscriptionSession,
  type IncrementalTranscriptionSegment,
  type IncrementalTranscriptionSession,
  type VoiceConversationHearing,
  type VoiceConversationInput,
} from "@orvlet/shared";
import type { DictationReadiness } from "@/lib/dictationState.js";
import { parseVoiceApprovalCommand, type VoiceApprovalCommand } from "@/lib/voiceApproval.js";
import { parseVoiceTaskCommand, type VoiceTaskCommand } from "@/lib/voiceTaskCommands.js";

export type VoicePhase = "off" | "starting" | "listening" | "thinking" | "speaking" | "error";

export interface VoiceConversationState {
  phase: VoicePhase;
  sessionId: string | null;
  /** On-device recognition streams text while the user speaks; the Orvlet Engine does not. */
  liveTranscripts: boolean;
  voiceProcessingActive?: boolean;
  voiceProcessingFallback?: boolean;
  /** The transcription route Main started, and what it captures (null from an older Main). */
  hearing: VoiceConversationHearing | null;
  input: VoiceConversationInput | null;
  userSpeaking: boolean;
  userSpeakingSince: number | null;
  /** What was heard since the last utterance (the session's live partial segment). */
  caption: string;
  /**
   * The attempt's incremental transcription session (specs/incremental-transcription-session.md):
   * partial replacements and the finalized timed captions of utterances the mode acted on.
   */
  transcriptSession: IncrementalTranscriptionSession;
  approvalPending: boolean;
  /** The pending request is one voice may answer ("approve" / "deny"); false when nothing is pending. */
  approvalByVoice: boolean;
  /** The latest reply speech: when it started, when it ended (null while speaking), and whether the user barged in. */
  speechStartedAt: number | null;
  speechEndedAt: number | null;
  bargedIn: boolean;
  /** Recently spoken reply text, to recognize its echo. */
  spoken: string;
  error: string | null;
  notice: string | null;
}

export const INITIAL_VOICE_CONVERSATION_STATE: VoiceConversationState = {
  phase: "off",
  sessionId: null,
  liveTranscripts: true,
  hearing: null,
  input: null,
  userSpeaking: false,
  userSpeakingSince: null,
  caption: "",
  transcriptSession: createIncrementalTranscriptionSession(),
  approvalPending: false,
  approvalByVoice: false,
  speechStartedAt: null,
  speechEndedAt: null,
  bargedIn: false,
  spoken: "",
  error: null,
  notice: null,
};

/** Spoken text kept for echo checks. */
const SPOKEN_MEMORY_CHARS = 2_000;
/** An utterance that starts this soon after the reply ended is still its echo. */
export const ECHO_TAIL_MS = 300;
/** Speech that continues this long after the reply ended is the user's, after the echo. */
export const ECHO_CONTINUE_MS = 1_000;
/** Without live transcripts, speech this long interrupts the reply. */
export const BARGE_IN_ACTIVITY_MS = 600;

export type VoiceConversationAction =
  | { type: "start" }
  | {
      type: "started";
      sessionId: string;
      liveTranscripts: boolean;
      voiceProcessingActive?: boolean;
      voiceProcessingFallback?: boolean;
      hearing?: VoiceConversationHearing;
      input?: VoiceConversationInput;
    }
  | { type: "startFailed"; message: string }
  | { type: "activity"; speaking: boolean; at: number }
  | { type: "transcript"; text: string }
  /** An utterance the mode acted on: closes its segment as one timed caption. */
  | { type: "utteranceFinalized"; text: string; startedAt: number; endedAt: number }
  | { type: "utteranceHandled" }
  | { type: "sent" }
  | { type: "speechStarted"; at: number; text: string }
  | { type: "speechIdle"; at: number; replyDone: boolean }
  | { type: "replyDone" }
  | { type: "bargeIn"; at: number }
  /** `byVoice`: the first pending request is one voice may answer. */
  | { type: "approval"; pending: boolean; byVoice?: boolean }
  | { type: "notice"; message: string | null }
  | { type: "ended"; message?: string }
  | { type: "stop" }
  | { type: "dismiss" };

/** Feeds the next chunk of this attempt's transcription session, in the order events arrived. */
function admitNextChunk(
  state: VoiceConversationState,
  chunk: { text: string; final?: boolean; startedAtMs?: number; endedAtMs?: number },
): IncrementalTranscriptionSession {
  return admitTranscriptionChunk(state.transcriptSession, {
    seq: state.transcriptSession.nextSeq,
    ...chunk,
  }).session;
}

export function isVoiceConversationActive(state: VoiceConversationState): boolean {
  return state.phase === "starting" || state.phase === "listening" || state.phase === "thinking" || state.phase === "speaking";
}

export function voiceConversationReducer(
  state: VoiceConversationState,
  action: VoiceConversationAction,
): VoiceConversationState {
  switch (action.type) {
    case "start":
      if (isVoiceConversationActive(state)) return state;
      return { ...INITIAL_VOICE_CONVERSATION_STATE, phase: "starting" };
    case "started":
      if (state.phase !== "starting") return state;
      return {
        ...state,
        phase: "listening",
        sessionId: action.sessionId,
        liveTranscripts: action.liveTranscripts,
        voiceProcessingActive: action.voiceProcessingActive,
        voiceProcessingFallback: action.voiceProcessingFallback,
        hearing: action.hearing ?? null,
        input: action.input ?? null,
      };
    case "startFailed":
      if (state.phase !== "starting") return state;
      return { ...INITIAL_VOICE_CONVERSATION_STATE, phase: "error", error: action.message };
    case "activity":
      if (!isVoiceConversationActive(state)) return state;
      return {
        ...state,
        userSpeaking: action.speaking,
        userSpeakingSince: action.speaking ? action.at : null,
      };
    case "transcript": {
      if (!isVoiceConversationActive(state)) return state;
      const transcriptSession = admitNextChunk(state, { text: action.text });
      return { ...state, transcriptSession, caption: transcriptSession.partialText };
    }
    case "utteranceFinalized": {
      if (!isVoiceConversationActive(state) || !action.text.trim()) return state;
      const transcriptSession = admitNextChunk(state, {
        text: action.text,
        final: true,
        startedAtMs: action.startedAt,
        endedAtMs: action.endedAt,
      });
      return { ...state, transcriptSession, caption: transcriptSession.partialText };
    }
    case "utteranceHandled": {
      if (!isVoiceConversationActive(state)) return { ...state, caption: "" };
      const transcriptSession = admitNextChunk(state, { text: "" });
      return { ...state, transcriptSession, caption: transcriptSession.partialText };
    }
    case "sent": {
      if (!isVoiceConversationActive(state)) return state;
      const transcriptSession = state.caption ? admitNextChunk(state, { text: "" }) : state.transcriptSession;
      return { ...state, phase: "thinking", transcriptSession, caption: "", notice: null };
    }
    case "speechStarted": {
      if (state.phase !== "thinking" && state.phase !== "listening" && state.phase !== "speaking") return state;
      const continuing = state.phase === "speaking";
      return {
        ...state,
        phase: "speaking",
        speechStartedAt: continuing ? state.speechStartedAt : action.at,
        speechEndedAt: null,
        bargedIn: continuing ? state.bargedIn : false,
        spoken: `${state.spoken} ${action.text}`.slice(-SPOKEN_MEMORY_CHARS),
      };
    }
    case "speechIdle":
      if (state.phase !== "speaking") return state;
      return { ...state, phase: action.replyDone ? "listening" : "thinking", speechEndedAt: action.at };
    case "replyDone":
      if (state.phase !== "thinking") return state;
      return { ...state, phase: "listening" };
    case "bargeIn":
      if (state.phase !== "speaking") return state;
      return { ...state, phase: "listening", speechEndedAt: action.at, bargedIn: true };
    case "approval": {
      const byVoice = action.pending && action.byVoice === true;
      if (state.approvalPending === action.pending && state.approvalByVoice === byVoice) return state;
      return { ...state, approvalPending: action.pending, approvalByVoice: byVoice };
    }
    case "notice":
      return { ...state, notice: action.message };
    case "ended":
      if (state.phase === "off") return state;
      return action.message
        ? { ...INITIAL_VOICE_CONVERSATION_STATE, phase: "error", error: action.message }
        : INITIAL_VOICE_CONVERSATION_STATE;
    case "stop":
      return INITIAL_VOICE_CONVERSATION_STATE;
    case "dismiss":
      return state.phase === "error" ? INITIAL_VOICE_CONVERSATION_STATE : state;
  }
}

/** Lowercase words, for echo comparisons. */
export function speechWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’']/gu, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Removes the leading words of `text` that the reply itself said (its echo). */
export function stripEcho(text: string, spoken: string): string {
  const said = new Set(speechWords(spoken));
  const tokens = text.trim().split(/\s+/u).filter(Boolean);
  let index = 0;
  while (index < tokens.length) {
    const words = speechWords(tokens[index]!);
    if (words.length > 0 && !words.every((word) => said.has(word))) break;
    index += 1;
  }
  return tokens.slice(index).join(" ");
}

export type UtteranceDecision =
  | { kind: "send"; text: string }
  | { kind: "answer"; command: VoiceApprovalCommand }
  | { kind: "answerOnScreen" }
  /** Start, check or steer another task (ledger row 1891); never sent to the open task. */
  | { kind: "taskCommand"; command: VoiceTaskCommand }
  | { kind: "ignore"; reason: "empty" | "echo" };

/**
 * What to do with one utterance. The reply's own echo is dropped first (so a spoken "Say approve or
 * deny" can never answer anything); then, while a request is pending, only approve/deny commands
 * for a request voice may answer are taken, and nothing is sent to the model.
 */
export function decideUtterance(
  state: VoiceConversationState,
  utterance: { text: string; startedAt: number; endedAt: number },
  context: { pendingRequest: boolean; voiceMayAnswer: boolean; taskCommands?: boolean },
): UtteranceDecision {
  let text = utterance.text.trim();
  if (!text) return { kind: "ignore", reason: "empty" };
  const windowStart = state.speechStartedAt;
  const windowEnd = state.speechEndedAt;
  const duringReply =
    windowStart !== null &&
    utterance.startedAt >= windowStart - ECHO_TAIL_MS &&
    (windowEnd === null || utterance.startedAt < windowEnd + ECHO_TAIL_MS);
  if (duringReply) {
    const userKeptTalking = windowEnd !== null && utterance.endedAt > windowEnd + ECHO_CONTINUE_MS;
    if (!state.bargedIn && !userKeptTalking) return { kind: "ignore", reason: "echo" };
    text = stripEcho(text, state.spoken);
    if (!text) return { kind: "ignore", reason: "echo" };
  }
  if (context.pendingRequest) {
    const command = parseVoiceApprovalCommand(text);
    if (command && context.voiceMayAnswer) return { kind: "answer", command };
    return { kind: "answerOnScreen" };
  }
  const taskCommand = context.taskCommands === false ? null : parseVoiceTaskCommand(text);
  if (taskCommand) return { kind: "taskCommand", command: taskCommand };
  return { kind: "send", text };
}

/** Whether the user is talking over the reply (and it should stop). */
export function decideBargeIn(state: VoiceConversationState, now: number): boolean {
  if (state.phase !== "speaking" || !state.userSpeaking) return false;
  if (!state.liveTranscripts) {
    return state.userSpeakingSince !== null && now - state.userSpeakingSince >= BARGE_IN_ACTIVITY_MS;
  }
  const heard = speechWords(state.caption);
  if (heard.length === 0) return false;
  const said = new Set(speechWords(state.spoken));
  const novel = heard.filter((word) => !said.has(word));
  return novel.length >= 1 && novel.length / heard.length >= 0.5;
}

/** Why voice mode cannot start, in the same words as dictation. */
export function describeVoiceReadinessProblem(readiness: DictationReadiness): string {
  switch (readiness.kind) {
    case "ready":
      return "";
    case "requestPermission":
    case "permissionDenied":
      return readiness.permission === "speechRecognition"
        ? "Orvlet can't use speech recognition. Allow it in System Settings → Privacy & Security → Speech Recognition."
        : "Orvlet can't use the microphone. Allow it in System Settings → Privacy & Security → Microphone.";
    case "unavailable":
      return readiness.downloadable
        ? `On-device speech recognition for ${readiness.language} isn't installed. Download it in Settings → Voice.`
        : `On-device speech recognition isn't available for ${readiness.language}. Orvlet never sends audio to a server instead.`;
    case "error":
      return readiness.message;
  }
}

/** One finalized timed caption for the panel, with offsets from the first caption's start. */
export interface VoiceTimedCaption {
  text: string;
  /** `mm:ss–mm:ss` offsets from the first timed caption of the attempt. */
  range: string;
}

function captionOffset(ms: number): string {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/**
 * The finalized timed captions of this attempt (specs/voice-conversation.md, "Timed source
 * captions"). Segments without both supplied times are not given invented cue times.
 */
export function voiceTimedCaptions(
  state: VoiceConversationState,
): (VoiceTimedCaption & { segment: IncrementalTranscriptionSegment })[] {
  const timed = state.transcriptSession.segments.filter(
    (segment): segment is IncrementalTranscriptionSegment & { startMs: number; endMs: number } =>
      segment.startMs !== null && segment.endMs !== null && segment.text.trim().length > 0,
  );
  if (timed.length === 0) return [];
  const origin = timed[0]!.startMs;
  return timed.map((segment) => ({
    segment,
    text: segment.text.trim(),
    range: `${captionOffset(segment.startMs - origin)}–${captionOffset(segment.endMs - origin)}`,
  }));
}

/** The panel's main label. */
export function describeVoicePhase(state: VoiceConversationState): string {
  if (state.phase === "error") return state.error ?? "Voice mode stopped.";
  if (state.approvalPending && state.phase !== "speaking") return "Waiting for your approval on screen";
  switch (state.phase) {
    case "starting":
      return "Starting…";
    case "listening":
      return state.userSpeaking ? "Hearing you…" : "Listening";
    case "thinking":
      return "Thinking…";
    case "speaking":
      return "Speaking";
    default:
      return "Voice mode is off";
  }
}

/**
 * The panel's hint line under the main label (specs/voice-conversation.md, "Panel"): a notice wins;
 * while a request voice may answer is pending it says how to answer it by voice.
 */
export function describeVoiceHint(state: VoiceConversationState, silentReplies: boolean): string {
  if (state.notice) return state.notice;
  if (state.approvalPending && state.approvalByVoice) return "Say \"approve\" or \"deny\"";
  return silentReplies
    ? "No local voice: replies are not spoken."
    : "Speak naturally; pause to send. Talk over the reply to interrupt.";
}

/**
 * The panel's route line (specs/voice-conversation.md, "Panel"): what captures, what hears the
 * user, which model answers and what speaks, all as reported by Main and the task, never guessed.
 * Null while nothing is captured (voice mode off, starting or failed).
 */
export function describeVoiceRoute(
  state: VoiceConversationState,
  route: {
    replyModel: string | null;
    speech:
      | "engineVoice"
      | "neuralVoice"
      | "kokoro"
      | "maya2"
      | "voxcpm2"
      | "zonos2"
      | "fish-s2-pro"
      | "voiceProfile"
      | "designedVoice"
      | "systemVoice"
      | "none";
  },
): string | null {
  if (!isVoiceConversationActive(state) || state.phase === "starting") return null;
  const capture = state.input === "testAudio" ? "Test audio file" : state.input === "microphone" ? "Microphone on" : null;
  const hearing = state.hearing
    ? {
        onDevice: "on-device recognition",
        orvletEngine: "Orvlet Engine transcription",
        localWhisper: `local Whisper (${state.hearing.engine === "localWhisper" ? state.hearing.model : ""})`,
        testScript: "scripted test transcripts",
      }[state.hearing.engine]
    : null;
  const speech = {
    engineVoice: "Orvlet Engine voice",
    neuralVoice: "the neural voice (Qwen3-TTS)",
    kokoro: "Kokoro (local model)",
    maya2: "Maya 2 Native (local model)",
    voxcpm2: "VoxCPM2 (local model)",
    zonos2: "Zonos 2 (local model)",
    "fish-s2-pro": "Fish Audio S2 Pro (local model)",
    voiceProfile: "a voice profile (local model)",
    designedVoice: "a designed voice (local model)",
    systemVoice: "system voice",
    none: "not spoken",
  }[route.speech];
  const parts = [
    capture,
    hearing ? `hearing with ${hearing}` : null,
    route.replyModel ? `replies from ${route.replyModel}` : null,
    `replies ${route.speech === "none" ? speech : `spoken with ${speech}`}`,
  ].filter((part): part is string => Boolean(part));
  const line = parts.join(" · ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}
