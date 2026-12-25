// Transcription for `orvlet paper dictate` (specs/latex-paper-workspace.md, "Voice editing"): a
// recorded audio file goes to the Whisper checkpoint the user chose, through a private Orvlet Engine
// that listens only on 127.0.0.1 (the same launcher as the CLI's voice input). No microphone is
// opened, nothing is downloaded and the audio and transcript never leave the Mac.
import { lstat, readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";
import { resolveVoicePreferences } from "@orvlet/shared";
import { PaperDictationError } from "@orvlet/shared/latex-paper-dictation";
import { ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES } from "@orvlet/shared/orvlet-engine";
import { z } from "zod";
import { readDesktopSettings, resolveDesktopHome } from "./engine-daemon/command.js";
import { createPrivateVoiceEngine } from "./voice/cli-voice-engine.js";
import { PaperStoreError } from "./paper-store.js";

/** The recording formats the engine's transcription upload accepts. */
export const DICTATION_AUDIO_EXTENSIONS = new Set([".wav", ".mp3", ".m4a", ".aiff", ".aif", ".flac", ".caf"]);
const TRANSCRIPTION_TIMEOUT_MS = 5 * 60_000;
const ENGINE_READY_TIMEOUT_MS = 60_000;

export interface PaperTranscriptionRequest {
  audioPath: string;
  whisperPath: string;
  language?: string;
  env: NodeJS.ProcessEnv;
}

export type PaperTranscriber = (request: PaperTranscriptionRequest) => Promise<{ text: string }>;

const transcriptSchema = z.object({ text: z.string() }).passthrough();

/** `--whisper`, else the Whisper checkpoint chosen in Orvlet's Settings → Voice. */
export function resolveDictationWhisperPath(explicit: string | undefined, env: NodeJS.ProcessEnv): string {
  const chosen = explicit?.trim() || resolveVoicePreferences(readDesktopSettings(resolveDesktopHome(env))).whisperModelPath;
  if (!chosen) throw new PaperStoreError("Pass --whisper <checkpoint folder>, or choose a Whisper checkpoint in Orvlet's Settings → Voice.");
  if (!isAbsolute(chosen)) throw new PaperStoreError("The Whisper checkpoint folder must be an absolute path.");
  return chosen;
}

/** Checks the recording before the engine starts: a regular audio file within the upload limit. */
export async function checkDictationAudio(audioPath: string): Promise<void> {
  if (!DICTATION_AUDIO_EXTENSIONS.has(extname(audioPath).toLowerCase())) {
    throw new PaperStoreError("The recording must be a WAV, MP3, M4A, AIFF, FLAC or CAF file.");
  }
  let info;
  try {
    info = await lstat(audioPath);
  } catch {
    throw new PaperStoreError(`The recording ${audioPath} does not exist.`);
  }
  if (!info.isFile()) throw new PaperStoreError(`The recording ${audioPath} is not a regular file.`);
  if (info.size === 0) throw new PaperStoreError(`The recording ${audioPath} is empty.`);
  if (info.size > ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES) throw new PaperStoreError("The recording is larger than the 25 MiB transcription limit.");
}

/**
 * Any transcriber failure that is not already a user-facing paper error (a refused connection, a
 * timeout, an engine that died) becomes one: exit 1 with a short message, never a raw stack.
 */
export function transcriptionFailure(error: unknown): Error {
  if (error instanceof PaperStoreError || error instanceof PaperDictationError) return error;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return new PaperStoreError("Transcription timed out. Nothing was written.");
  }
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause instanceof Error && error.cause.message ? ` (${error.cause.message})` : "";
  return new PaperStoreError(`Transcription failed: ${message.replace(/\.$/u, "")}${cause}. Nothing was written.`);
}

/** Transcribes one recording with the user's Whisper checkpoint in a private Orvlet Engine. */
export const transcribeWithPrivateEngine: PaperTranscriber = async (request) => {
  try {
    if (!(await stat(request.whisperPath)).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new PaperStoreError(`The Whisper checkpoint folder ${request.whisperPath} does not exist.`);
  }
  const audio = await readFile(request.audioPath);
  const engine = createPrivateVoiceEngine({ env: request.env, idleMs: 0, readyTimeoutMs: ENGINE_READY_TIMEOUT_MS });
  try {
    let endpoint;
    try {
      endpoint = await engine.acquire();
    } catch (error) {
      throw new PaperStoreError(error instanceof Error ? error.message : String(error));
    }
    const form = new FormData();
    form.set("model", request.whisperPath);
    form.set("response_format", "json");
    if (request.language) form.set("language", request.language);
    form.set("file", new Blob([audio]), basename(request.audioPath));
    const response = await fetch(`${endpoint.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${endpoint.token}` },
      body: form,
      signal: AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS),
    });
    const body = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      const message = (parsed as { error?: { message?: unknown } } | undefined)?.error?.message;
      throw new PaperStoreError(`Transcription failed (${response.status}): ${typeof message === "string" ? message : "the engine refused the recording"}.`);
    }
    const transcript = transcriptSchema.safeParse(parsed);
    if (!transcript.success) throw new PaperStoreError("The Orvlet Engine answered the transcription in an unexpected way.");
    return { text: transcript.data.text };
  } finally {
    await engine.dispose();
  }
};
