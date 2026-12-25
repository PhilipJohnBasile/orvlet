/**
 * Phone dictation (row 3157, specs/remote-control.md, "Dictation from the phone"): a paired phone sends a
 * short WAV recording; the Mac transcribes it with the speech model the user chose in Settings → Voice and
 * answers with text. The recording lives only in memory for the request: nothing is written to disk, and it
 * is dropped as soon as the text is returned or the request fails. Nothing is sent to any task automatically.
 */
import { isLocalSpeechDictationEngine, resolveVoicePreferences } from "@orvlet/shared";

/** 5 minutes of 16 kHz mono 16-bit PCM plus the WAV header, with headroom. */
export const DICTATION_MAX_BYTES = 10_000_000;
export const DICTATION_MAX_SECONDS = 300;
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 6;
const MAX_TEXT_CHARS = 20_000;

export interface RemoteDictationDeps {
  readSettings(): Promise<Parameters<typeof resolveVoicePreferences>[0]>;
  /** The Orvlet Engine's transcriber (Whisper checkpoint when a path is given); absent when unavailable. */
  transcribe?(audio: Uint8Array, language: string | undefined, signal: AbortSignal, whisperModelPath?: string): Promise<string>;
  /** The local SenseVoice route of `orvlet speech`; absent when unavailable. */
  transcribeSenseVoice?(audio: Uint8Array, language: string | undefined, signal: AbortSignal): Promise<string>;
  now(): number;
}

export type RemoteDictationStatus = { available: true; maxSeconds: number } | { available: false; message: string };
export type RemoteDictationResult =
  | { ok: true; text: string }
  | { ok: false; status: 400 | 409 | 413 | 429 | 502; message: string };

/** True for a RIFF/WAVE container; the only format the phone page sends. */
export function looksLikeWav(bytes: Uint8Array): boolean {
  return (
    bytes.length > 44 &&
    String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!) === "RIFF" &&
    String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!) === "WAVE"
  );
}

export function createRemoteDictation(deps: RemoteDictationDeps) {
  const recent = new Map<string, number[]>();

  async function plan(): Promise<
    | { ok: true; run(audio: Uint8Array, language: string | undefined, signal: AbortSignal): Promise<string>; language: string | undefined }
    | { ok: false; message: string }
  > {
    let preferences: ReturnType<typeof resolveVoicePreferences>;
    try {
      preferences = resolveVoicePreferences(await deps.readSettings());
    } catch {
      return { ok: false, message: "The Mac could not read its voice settings." };
    }
    const language = preferences.language === "system" ? undefined : preferences.language;
    if (isLocalSpeechDictationEngine(preferences.engine)) {
      const run = deps.transcribeSenseVoice;
      if (!run) return { ok: false, message: "Local speech is not available on this Mac." };
      return { ok: true, language, run: (audio, lang, signal) => run(audio, lang, signal) };
    }
    if (preferences.engine === "orvletEngine" || preferences.engine === "localWhisper") {
      const run = deps.transcribe;
      if (!run) return { ok: false, message: "The Orvlet Engine is not available on this Mac." };
      if (preferences.engine === "localWhisper" && !preferences.whisperModelPath) {
        return { ok: false, message: "No local speech model is installed. On your Mac, choose a Whisper checkpoint in Settings → Voice." };
      }
      const model = preferences.engine === "localWhisper" ? preferences.whisperModelPath : undefined;
      return { ok: true, language, run: (audio, lang, signal) => run(audio, lang, signal, model || undefined) };
    }
    return {
      ok: false,
      message: "No local speech model is chosen. On your Mac, choose the Orvlet Engine, Whisper, SenseVoice, Granite-Speech 5.0, Gradium Phonon 2 or Ming 3.0 ASR in Settings → Voice.",
    };
  }

  return {
    async status(): Promise<RemoteDictationStatus> {
      const chosen = await plan();
      return chosen.ok ? { available: true, maxSeconds: DICTATION_MAX_SECONDS } : { available: false, message: chosen.message };
    },
    async transcribe(deviceId: string, audio: Uint8Array, signal: AbortSignal): Promise<RemoteDictationResult> {
      if (audio.length > DICTATION_MAX_BYTES) return { ok: false, status: 413, message: "That recording is longer than 5 minutes." };
      if (!looksLikeWav(audio)) return { ok: false, status: 400, message: "Send a WAV recording." };
      const now = deps.now();
      const times = (recent.get(deviceId) ?? []).filter((at) => now - at < WINDOW_MS);
      if (times.length >= MAX_PER_WINDOW) return { ok: false, status: 429, message: "Too many recordings. Wait a minute and try again." };
      const chosen = await plan();
      if (!chosen.ok) return { ok: false, status: 409, message: chosen.message };
      times.push(now);
      recent.set(deviceId, times);
      try {
        const text = (await chosen.run(audio, chosen.language, signal)).trim().slice(0, MAX_TEXT_CHARS);
        return { ok: true, text };
      } catch (error) {
        // The reason helps the owner fix the speech setup; it carries no audio and no credential.
        const reason = error instanceof Error ? error.message.replace(/\s+/gu, " ").slice(0, 160) : "";
        return { ok: false, status: 502, message: `The Mac could not transcribe that recording.${reason ? ` (${reason})` : ""}` };
      }
    },
  };
}

export type RemoteDictation = ReturnType<typeof createRemoteDictation>;
