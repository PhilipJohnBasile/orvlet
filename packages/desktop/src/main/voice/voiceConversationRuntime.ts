/**
 * Turn taking for conversation and wake-word sessions (specs/voice-conversation.md, "Voice activity
 * and turn taking" and "Wake word"): level frames go through voice activity detection, each pause
 * commits one utterance, and its text goes to the owner window (conversation) or to the wake-phrase
 * check (wake word). The voice controller owns the session; this module only acts on the session it
 * is handed and drops results of a session that has ended.
 */
import { cleanDictationText, VOICE_TRANSCRIPT_MAX_CHARS, voiceHelperCommitResultSchema } from "@orvlet/shared";
import type { VoiceActivityEvent } from "./voiceActivity.js";
import type { EngineRealtimeEvent } from "./engineRealtimeTranscription.js";
import { decodeRecording, type Session, type VoiceControllerOptions } from "./voiceControllerTypes.js";
import { matchesWakePhrase } from "./voiceWakeWord.js";

/** A conversation commit finalizes recognition (about a second at most) or returns a recording. */
const COMMIT_TIMEOUT_MS = 15_000;
/** One utterance (at most two minutes of audio) through the Orvlet Engine. */
const UTTERANCE_TRANSCRIBE_TIMEOUT_MS = 60_000;
/** PCM held while the engine's realtime session opens: 20 s of 100 ms chunks. */
const PENDING_AUDIO_MAX_CHUNKS = 200;

export interface ConversationRuntimeContext {
  getSession(): Session | null;
  /** Ends `current` without an end event (the wake word was heard). */
  endSilently(current: Session): void;
  /** Ends `current` with an error (a `localWhisper` realtime failure). */
  endWithError(current: Session, code: string, message: string): void;
  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  transcribe: VoiceControllerOptions["transcribe"];
  /** Unpackaged test mode: scripted texts for successive utterances (consumed in order). */
  testTranscripts: string[] | null;
  now(): number;
  logger: VoiceControllerOptions["logger"];
}

export interface ConversationRuntime {
  handleLevel(current: Session, db: number): void;
  /** Native ANE SpeechDetector speech transition event. */
  handleActivity(current: Session, speaking: boolean, atMs: number): void;
  /** A live transcript of a conversation or wake session. */
  handleTranscript(current: Session, text: string): void;
  /** `localWhisper`: a PCM chunk from the helper, forwarded to the engine's realtime session. */
  handleAudio(current: Session, pcm: Uint8Array): void;
  /** `localWhisper`: the realtime session opened; audio held meanwhile is sent in order. */
  realtimeReady(current: Session): void;
  /** `localWhisper`: an event of the engine's realtime session (server-side Silero VAD and Whisper). */
  handleRealtime(current: Session, event: EngineRealtimeEvent): void;
}

export function createConversationRuntime(ctx: ConversationRuntimeContext): ConversationRuntime {
  /** The wake phrase was heard: the listener ends and Main's handler starts voice mode. */
  const wakeDetected = (current: Session): void => {
    if (ctx.getSession() !== current) return;
    const handlers = current.wake;
    ctx.endSilently(current);
    ctx.logger.info("[voice] wake word detected");
    handlers?.onDetected();
  };

  /** Text of a recorded utterance: the scripted test transcript, else the Orvlet Engine. */
  const transcribeUtterance = async (current: Session, audio: Uint8Array): Promise<string> => {
    if (ctx.testTranscripts) return ctx.testTranscripts.shift() ?? "";
    if (!ctx.transcribe) throw new Error("The Orvlet Engine is not available in this build.");
    const abort = current.abort ?? new AbortController();
    current.abort = abort;
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(UTTERANCE_TRANSCRIBE_TIMEOUT_MS)]);
    // A local Whisper wake listener names its checkpoint; otherwise the engine's default route.
    return ctx.transcribe(audio, current.language, signal, current.whisperModelPath);
  };

  /** The user paused: commit the utterance and hand its text to the owner (or the wake check). */
  const commitUtterance = (current: Session, activity: Extract<VoiceActivityEvent, { type: "speechEnd" }>): void => {
    const run = async (): Promise<void> => {
      if (ctx.getSession() !== current) return;
      let text: string;
      try {
        const result = voiceHelperCommitResultSchema.parse(
          await ctx.request("commit", { session: current.id }, COMMIT_TIMEOUT_MS),
        );
        if (ctx.getSession() !== current) return;
        text = result.text;
        if (!current.recognizes) {
          if (!result.audio) return;
          text = await transcribeUtterance(current, decodeRecording(result.audio));
        }
      } catch (error) {
        if (ctx.getSession() !== current) return;
        const message = error instanceof Error ? error.message : String(error);
        ctx.logger.warn(`[voice] utterance commit failed for session ${current.id}`);
        if (current.mode === "conversation") {
          current.owner.sendConversation?.({
            sessionId: current.id,
            type: "notice",
            code: "transcription_failed",
            message: message.slice(0, 2_000),
          });
        }
        return;
      }
      if (ctx.getSession() !== current) return;
      const utterance = text.trim().slice(0, VOICE_TRANSCRIPT_MAX_CHARS);
      if (current.mode === "wake") {
        // Checked in memory and dropped; nothing is sent, stored or logged.
        if (matchesWakePhrase(utterance)) wakeDetected(current);
        return;
      }
      const said = current.removeFillerWords ? cleanDictationText(utterance) : utterance;
      if (!said) return;
      current.owner.sendConversation?.({
        sessionId: current.id,
        type: "utterance",
        text: said,
        startedAt: Math.round(activity.startedAt),
        endedAt: Math.round(activity.endedAt),
      });
    };
    // Commits run one at a time, in the order the pauses happened.
    current.commits = (current.commits ?? Promise.resolve()).then(run, run);
  };

  /** Sends one PCM chunk; a send failure ends the session through the connector's error event. */
  const sendAudio = (current: Session, pcm: Uint8Array): void => {
    try {
      current.realtime?.appendPcm16(pcm);
    } catch {
      // The connector already reported the failure as an error event.
    }
  };

  /** Session-relative audio time (ms) as a wall-clock timestamp. */
  const audioTime = (current: Session, ms: number | undefined): number =>
    ms === undefined ? ctx.now() : Math.round((current.startedAt ?? ctx.now()) + ms);

  return {
    handleAudio(current, pcm) {
      if (current.state !== "active" && current.state !== "starting") return;
      if (current.realtime) {
        sendAudio(current, pcm);
        return;
      }
      const pending = (current.pendingAudio ??= []);
      if (pending.length < PENDING_AUDIO_MAX_CHUNKS) pending.push(pcm);
    },
    realtimeReady(current) {
      const pending = current.pendingAudio ?? [];
      current.pendingAudio = [];
      for (const pcm of pending) sendAudio(current, pcm);
    },
    handleRealtime(current, event) {
      if (ctx.getSession() !== current || current.mode !== "conversation") return;
      switch (event.type) {
        case "speechStarted":
          current.partialText = "";
          current.utteranceStartedAt = audioTime(current, event.audioStartMs);
          current.owner.sendConversation?.({
            sessionId: current.id,
            type: "activity",
            speaking: true,
            at: current.utteranceStartedAt,
          });
          return;
        case "speechStopped":
          current.utteranceEndedAt = audioTime(current, event.audioEndMs);
          current.owner.sendConversation?.({
            sessionId: current.id,
            type: "activity",
            speaking: false,
            at: current.utteranceEndedAt,
          });
          return;
        case "transcriptDelta": {
          current.partialText = `${current.partialText ?? ""}${event.delta}`.slice(0, VOICE_TRANSCRIPT_MAX_CHARS);
          const text = current.partialText.trim();
          current.owner.sendConversation?.({
            sessionId: current.id,
            type: "transcript",
            text: current.removeFillerWords ? cleanDictationText(text) : text,
          });
          return;
        }
        case "transcriptCompleted": {
          current.partialText = "";
          const utterance = event.text.trim().slice(0, VOICE_TRANSCRIPT_MAX_CHARS);
          const said = current.removeFillerWords ? cleanDictationText(utterance) : utterance;
          if (!said) return;
          const endedAt = current.utteranceEndedAt ?? ctx.now();
          current.owner.sendConversation?.({
            sessionId: current.id,
            type: "utterance",
            text: said,
            startedAt: Math.min(current.utteranceStartedAt ?? endedAt, endedAt),
            endedAt,
          });
          return;
        }
        case "error":
          ctx.logger.warn(`[voice] realtime transcription failed for session ${current.id}`);
          ctx.endWithError(current, "transcription_failed", event.message.slice(0, 2_000));
          return;
      }
    },
    handleLevel(current, db) {
      if (!current.vad || current.state !== "active") return;
      for (const activity of current.vad.push(db, ctx.now())) {
        if (current.mode === "conversation") {
          current.owner.sendConversation?.({
            sessionId: current.id,
            type: "activity",
            speaking: activity.type === "speechStart",
            at: Math.round(activity.type === "speechStart" ? activity.at : activity.endedAt),
          });
        }
        if (activity.type === "speechEnd") commitUtterance(current, activity);
      }
    },
    handleActivity(current, speaking, atMs) {
      if (!current.vad || current.state !== "active") return;
      const timestamp = audioTime(current, atMs);
      for (const activity of current.vad.syncActivity(speaking, timestamp)) {
        if (current.mode === "conversation") {
          current.owner.sendConversation?.({
            sessionId: current.id,
            type: "activity",
            speaking: activity.type === "speechStart",
            at: Math.round(activity.type === "speechStart" ? activity.at : activity.endedAt),
          });
        }
        if (activity.type === "speechEnd") commitUtterance(current, activity);
      }
    },
    handleTranscript(current, text) {
      if (current.mode === "wake") {
        if (matchesWakePhrase(text)) wakeDetected(current);
        return;
      }
      current.owner.sendConversation?.({
        sessionId: current.id,
        type: "transcript",
        text: current.removeFillerWords ? cleanDictationText(text) : text,
      });
    },
  };
}
