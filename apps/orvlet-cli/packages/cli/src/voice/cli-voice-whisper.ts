// One local Whisper dictation in the terminal CLI (specs/cli-voice.md, "Transcription engine"): the
// voice helper records and streams 16 kHz PCM, the private Orvlet Engine's Silero VAD finds the
// utterances and its Whisper checkpoint transcribes them. The dictation ends after a pause; a
// cancel, a helper failure (a lost microphone included) or an engine failure yields no text.
import { voiceHelperStatusResultSchema, type VoiceHelperEvent } from "@orvlet/shared";
import type { VoiceHelperClient } from "@orvlet/shared/node/voice-helper-client";
import type {
  connectEngineRealtimeTranscription,
  EngineRealtimeEvent,
  EngineRealtimeSession,
} from "@orvlet/shared/node/engine-realtime-transcription";
import type { PrivateVoiceEngine, VoiceEngineEndpoint } from "./cli-voice-engine.js";

export const VOICE_CANCELLED = "Voice input was cancelled.";
const REALTIME_FINALIZE_TIMEOUT_MS = 30_000;

export type LocalWhisperOutcome = { text: string } | { message: string };

/**
 * Checks the microphone permission (the helper only records, so Speech Recognition access is not
 * needed), starts or reuses the private engine and runs one dictation; the engine is released after.
 */
export async function runLocalWhisperDictation(
  input: Omit<LocalWhisperDictation, "endpoint"> & { engine: PrivateVoiceEngine; permissionMessage(): string },
): Promise<LocalWhisperOutcome> {
  const status = voiceHelperStatusResultSchema.safeParse(
    await input.client.request("status", { language: "system" }),
  );
  if (!status.success) return { message: "The voice helper answered in an unexpected way." };
  if (status.data.microphone !== "granted" && status.data.microphone !== "notRequired") {
    return { message: input.permissionMessage() };
  }
  if (input.signal.aborted) return { message: VOICE_CANCELLED };
  const endpoint = await input.engine.acquire();
  try {
    return await dictateWithLocalWhisper({ ...input, endpoint });
  } finally {
    input.engine.release();
  }
}

export interface LocalWhisperDictation {
  client: VoiceHelperClient;
  session: string;
  signal: AbortSignal;
  endpoint: VoiceEngineEndpoint;
  whisperModelPath: string;
  vadModelPath: string;
  pauseMs: number;
  maxMs: number;
  onPartial(text: string): void;
  /** Routes this session's helper events here (the CLI voice module owns the helper process). */
  setHelperEventHandler(handler: (event: VoiceHelperEvent) => void): void;
  connect: typeof connectEngineRealtimeTranscription;
}

function joined(parts: readonly string[]): string {
  return parts.map((part) => part.trim()).filter(Boolean).join(" ");
}

export async function dictateWithLocalWhisper(input: LocalWhisperDictation): Promise<LocalWhisperOutcome> {
  const completed: string[] = [];
  let current = "";
  let inSpeech = false;
  let lastActivity = 0;
  let failure: string | undefined;
  let wake: () => void = () => {};
  const changed = () => wake();

  const realtimeAbort = new AbortController();
  const onAbort = () => realtimeAbort.abort();
  input.signal.addEventListener("abort", onAbort, { once: true });
  let realtime: EngineRealtimeSession | undefined;
  let helperStarted = false;

  const report = () => input.onPartial(joined([...completed, current]));
  const onRealtime = (event: EngineRealtimeEvent): void => {
    if (failure || input.signal.aborted) return;
    lastActivity = Date.now();
    if (event.type === "speechStarted") inSpeech = true;
    else if (event.type === "transcriptDelta") {
      current += event.delta;
      report();
    } else if (event.type === "transcriptCompleted") {
      if (event.text.trim()) completed.push(event.text.trim());
      current = "";
      inSpeech = false;
      report();
    } else if (event.type === "error") {
      failure = event.message || "Local Whisper transcription failed.";
    }
    changed();
  };

  input.setHelperEventHandler((event) => {
    if (event.session !== input.session || failure || input.signal.aborted) return;
    if (event.event === "audio") {
      try {
        realtime?.appendPcm16(new Uint8Array(Buffer.from(event.pcm, "base64")));
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
    } else if (event.event === "ended") {
      // A streaming conversation only ends by itself when it fails (a lost microphone included).
      failure = event.reason === "error"
        ? event.error?.message || "Voice input failed."
        : event.reason === "cancelled" || event.reason === "superseded"
          ? VOICE_CANCELLED
          : "Voice input stopped unexpectedly.";
    }
    changed();
  });

  try {
    try {
      realtime = await input.connect({
        endpoint: input.endpoint,
        whisperModelPath: input.whisperModelPath,
        vadModelPath: input.vadModelPath,
        signal: realtimeAbort.signal,
        onEvent: onRealtime,
        finalizeTimeoutMs: REALTIME_FINALIZE_TIMEOUT_MS,
      });
    } catch (error) {
      if (input.signal.aborted) return { message: VOICE_CANCELLED };
      return { message: error instanceof Error ? error.message : String(error) };
    }
    if (input.signal.aborted) return { message: VOICE_CANCELLED };
    await input.client.request("start", {
      session: input.session,
      language: "system",
      punctuation: true,
      mode: "conversation",
      recognize: false,
      stream: true,
    });
    helperStarted = true;
    const startedAt = Date.now();
    type Outcome = "done" | "limit" | "cancel" | "failed";
    const outcome = await new Promise<Outcome>((resolve) => {
      let timer: ReturnType<typeof setInterval> | undefined;
      const finish = (value: Outcome) => {
        clearInterval(timer);
        wake = () => {};
        input.signal.removeEventListener("abort", check);
        resolve(value);
      };
      // The end of the dictation: a pause after the last utterance, the time limit, a cancel or a failure.
      function check(): void {
        if (input.signal.aborted) return finish("cancel");
        if (failure) return finish("failed");
        const now = Date.now();
        if (completed.length > 0 && !inSpeech && now - lastActivity >= input.pauseMs) return finish("done");
        if (now - startedAt >= input.maxMs) return finish("limit");
      }
      timer = setInterval(check, 100);
      wake = check;
      input.signal.addEventListener("abort", check, { once: true });
      check();
    });
    if (outcome === "cancel") return { message: VOICE_CANCELLED };
    if (outcome === "failed") return { message: failure ?? "Voice input failed." };
    // The time limit while still speaking: the utterance being spoken is finished first.
    if (outcome === "limit" && inSpeech && realtime) {
      await realtime.stop().catch(() => undefined);
      if (failure) return { message: failure };
    }
    const text = joined(completed);
    return text ? { text } : { message: "Nothing was heard." };
  } finally {
    input.signal.removeEventListener("abort", onAbort);
    input.setHelperEventHandler(() => {});
    if (helperStarted) await input.client.request("cancel", { session: input.session }).catch(() => undefined);
    realtime?.cancel();
  }
}
