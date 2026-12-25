import { ipcMain, type WebContents } from "electron";
import {
  PlatformChannels,
  engineSpeechIpcRequestSchema,
  engineSpeechRequestIdSchema,
  neuralSpeechInstallRequestSchema,
  type EngineSpeechResult,
  type EngineVoicesResult,
  type NeuralSpeechResult,
  type NeuralSpeechStatus,
  type PersonalVoiceAuthorizationResult,
} from "@orvlet/shared";
import { createOrvletEngineMediaService, type OrvletEngineMediaService } from "@orvlet/services/node";
import type { OrvletEngineSupervisor } from "./orvletEngine.js";
import {
  connectEngineRealtimeTranscription,
  type EngineRealtimeSession,
} from "./voice/engineRealtimeTranscription.js";
import type { RealtimeTranscriptionRequest } from "./voice/voiceControllerTypes.js";

/**
 * Main's use of the Orvlet Engine's speech routes (specs/orvlet-engine.md, "Voice"): engine-mode
 * dictation (specs/voice-input.md, "Transcription engine") and Read aloud with an engine voice
 * (specs/task-quick-actions.md §7). The endpoint and token are resolved for every call; the token
 * never reaches a renderer.
 */
export function createMainOrvletEngineMedia(supervisor: () => OrvletEngineSupervisor | null): OrvletEngineMediaService {
  return createOrvletEngineMediaService({
    endpoint: async () => {
      const engine = supervisor();
      if (!engine) throw new Error("The Orvlet Engine is not available in this build.");
      return engine.endpoint();
    },
  });
}

/**
 * Dictation's transcriber: the WAV recording and its language in, the text out. A Whisper
 * checkpoint path selects local Whisper (specs/voice-silero-whisper-v153-row1124.md).
 */
export function createEngineDictationTranscriber(media: OrvletEngineMediaService) {
  return async (
    audio: Uint8Array,
    language: string | undefined,
    signal: AbortSignal,
    whisperModelPath?: string,
  ): Promise<string> => {
    const result = await media.transcribe({
      audio,
      fileName: "dictation.wav",
      ...(language ? { language } : {}),
      ...(whisperModelPath ? { whisperModelPath } : {}),
      signal,
    });
    return result.text;
  };
}

/**
 * `localWhisper` conversations: one realtime transcription socket per voice session on the
 * engine's loopback endpoint (specs/voice-silero-whisper-v153-row1124.md). The endpoint and token
 * are resolved here, in Main, for every session.
 */
export function createEngineRealtimeTranscriptionOpener(supervisor: () => OrvletEngineSupervisor | null) {
  return async (request: RealtimeTranscriptionRequest): Promise<EngineRealtimeSession> => {
    const engine = supervisor();
    if (!engine) throw new Error("The Orvlet Engine is not available in this build.");
    const endpoint = await engine.endpoint();
    return connectEngineRealtimeTranscription({ ...request, endpoint });
  };
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
}

export function registerOrvletEngineVoiceIpcHandlers(media: OrvletEngineMediaService): void {
  const running = new Map<string, { controller: AbortController; sender: WebContents }>();
  ipcMain.handle(PlatformChannels.ListEngineVoices, async (): Promise<EngineVoicesResult> => {
    try {
      return { ok: true, voices: [...(await media.listVoices())] };
    } catch (error) {
      return { ok: false, message: message(error) };
    }
  });
  ipcMain.handle(PlatformChannels.GetPersonalVoiceAuthorization, async (): Promise<PersonalVoiceAuthorizationResult> => {
    try {
      return { ok: true, authorization: await media.getPersonalVoiceAuthorization() };
    } catch (error) {
      return { ok: false, message: message(error) };
    }
  });
  ipcMain.handle(PlatformChannels.AuthorizePersonalVoice, async (): Promise<PersonalVoiceAuthorizationResult> => {
    try {
      return { ok: true, authorization: await media.authorizePersonalVoice() };
    } catch (error) {
      return { ok: false, message: message(error) };
    }
  });
  ipcMain.handle(PlatformChannels.SynthesizeEngineSpeech, async (event, payload: unknown): Promise<EngineSpeechResult> => {
    const parsed = engineSpeechIpcRequestSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, message: "Read aloud sent an invalid speech request." };
    const { requestId, ...request } = parsed.data;
    if (running.has(requestId)) return { ok: false, message: "That speech rendering is already running." };
    const controller = new AbortController();
    const sender = event.sender;
    const entry = { controller, sender };
    running.set(requestId, entry);
    const destroyed = () => controller.abort();
    sender.once("destroyed", destroyed);
    try {
      const audio = await media.synthesize({ ...request, signal: controller.signal });
      if (controller.signal.aborted) return { ok: false, message: "Speech rendering was cancelled.", cancelled: true };
      return { ok: true, audio };
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, message: "Speech rendering was cancelled.", cancelled: true };
      return { ok: false, message: message(error) };
    } finally {
      if (running.get(requestId) === entry) running.delete(requestId);
      if (!sender.isDestroyed()) sender.removeListener("destroyed", destroyed);
    }
  });
  // The neural speech model (specs/neural-voice-synthesis.md). Only the user's Download action in
  // Settings → Voice reaches InstallNeuralSpeech; nothing here downloads on its own or retries.
  const neural = (operation: () => Promise<NeuralSpeechStatus>) => async (): Promise<NeuralSpeechResult> => {
    try {
      return { ok: true, status: await operation() };
    } catch (error) {
      return { ok: false, message: message(error) };
    }
  };
  ipcMain.handle(PlatformChannels.GetNeuralSpeechStatus, neural(() => media.neuralSpeechStatus()));
  // The acceptance arrives only with the renderer's Download action and is validated here; Main
  // never invents one, so an install without it is refused by the engine's licence gate.
  ipcMain.handle(PlatformChannels.InstallNeuralSpeech, async (_event, payload: unknown): Promise<NeuralSpeechResult> => {
    const parsed = neuralSpeechInstallRequestSchema.safeParse(payload ?? {});
    if (!parsed.success) return { ok: false, message: "The neural speech download was sent an invalid request." };
    return neural(() => media.installNeuralSpeech(parsed.data.acceptLicense))();
  });
  ipcMain.handle(PlatformChannels.CancelNeuralSpeechInstall, neural(() => media.cancelNeuralSpeechInstall()));
  ipcMain.handle(PlatformChannels.RemoveNeuralSpeech, neural(() => media.removeNeuralSpeech()));
  ipcMain.handle(PlatformChannels.CancelEngineSpeech, (event, payload: unknown): void => {
    const parsed = engineSpeechRequestIdSchema.safeParse(payload);
    if (!parsed.success) return;
    const entry = running.get(parsed.data);
    // Only the window that started synthesis can cancel it.
    if (entry?.sender === event.sender) entry.controller.abort();
  });
}
