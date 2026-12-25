import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { BrowserWindow, dialog, ipcMain, type WebContents } from "electron";
import {
  PlatformChannels,
  localSpeechDictationRoute,
  localSpeechIpcRequestSchema,
  localSpeechRequestIdSchema,
  voiceProfileCreateRequestSchema,
  voiceProfileIdSchema,
  designedVoiceIdSchema,
  designedVoiceRenameRequestSchema,
  designedVoiceSaveRequestSchema,
  voiceDesignRequestSchema,
  voicePreviewIdSchema,
  voicePreviewSampleRequestSchema,
  type VoiceDesignResult,
  type AppSettings,
  type LocalSpeechRequest,
  type LocalSpeechResult,
  type LocalSpeechTranscribeRoute,
  type VoiceProfileClip,
} from "@orvlet/shared";
import {
  applyDeliveryControls,
  createLocalSpeechService,
  resolveSpeechOutputGuardSettings,
  type LocalSpeechConfig,
  type LocalSpeechService,
} from "@orvlet/services/node";

/**
 * Main's side of the local speech routes (specs/local-speech-routes.md, "Desktop"): Read aloud and
 * voice mode with Kokoro or a consented voice profile, SenseVoice dictation, and the profile list.
 * Every route is `orvlet speech`; the Python and model folders come from settings, never from a
 * renderer, and a clip is only ever a file the user chose in the system picker or a recording the
 * voice controller just made for that window.
 */

const CLIP_LIFETIME_MS = 30 * 60_000;

interface HeldClip {
  path: string;
  name: string;
  source: "file" | "recording";
  ownerId: number;
  /** Recordings live in a private temporary folder that is removed with the clip. */
  tempDir: string | null;
  expires: number;
}

export interface DesktopLocalSpeech {
  service: LocalSpeechService;
  transcribeSenseVoice(
    audio: Uint8Array,
    language: string | undefined,
    signal: AbortSignal,
    route?: LocalSpeechTranscribeRoute,
  ): Promise<string>;
  saveProfileClip(ownerId: number, wav: Uint8Array): Promise<{ clipId: string; name: string }>;
  register(): void;
  dispose(): Promise<void>;
}

export function localSpeechConfig(settings: Partial<AppSettings>): LocalSpeechConfig {
  return {
    python: settings.localSpeechPython,
    kokoroModelPath: settings.localSpeechKokoroModelPath,
    senseVoiceModelPath: settings.localSpeechSenseVoiceModelPath,
    graniteSpeech5ModelPath: settings.localSpeechGraniteSpeech5ModelPath,
    phonon2ModelPath: settings.localSpeechPhonon2ModelPath,
    ming3AsrModelPath: settings.localSpeechMing3AsrModelPath,
    cloneModelPath: settings.localSpeechCloneModelPath,
    voiceDesignModelPath: settings.localSpeechVoiceDesignModelPath,
    maya2ModelPath: settings.localSpeechMaya2ModelPath,
    modelsDirectory: settings.localSpeechModelsDirectory,
    orvletModelsDirectory: settings.orvletModelsDirectory,
    voxcpm2ModelPath: settings.localSpeechVoxcpm2ModelPath,
    indexTtsModelPath: settings.localSpeechIndexTtsModelPath,
    indexTts2ModelPath: settings.localSpeechIndexTts2ModelPath,
    zonos2ModelPath: settings.localSpeechZonos2ModelPath,
    fishS2ProModelPath: settings.localSpeechFishS2ProModelPath,
    ...(settings.speechOutputGuardsEnabled
      ? {
          outputGuards: {
            ...(settings.speechOutputSilenceDbfs !== undefined ? { silenceDbfs: settings.speechOutputSilenceDbfs } : {}),
            ...(settings.speechOutputSilenceMs !== undefined ? { silenceMs: settings.speechOutputSilenceMs } : {}),
            ...(settings.speechOutputShortReplyRatio !== undefined ? { shortReplyRatio: settings.speechOutputShortReplyRatio } : {}),
            ...(settings.speechOutputPitchJumpSemitones !== undefined ? { pitchJumpSemitones: settings.speechOutputPitchJumpSemitones } : {}),
            ...(settings.speechOutputMaxRedraws !== undefined ? { maxRedraws: settings.speechOutputMaxRedraws } : {}),
            ...(settings.speechOutputRedrawBudgetMs !== undefined ? { redrawBudgetMs: settings.speechOutputRedrawBudgetMs } : {}),
            ...(settings.speechOutputAllowedControls !== undefined ? { allowedControls: settings.speechOutputAllowedControls } : {}),
          },
        }
      : {}),
  };
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
}

/**
 * Unpackaged test mode only (`ORVLET_LOCAL_SPEECH_TEST_KEEP_DIR`, an absolute folder): every rendered
 * WAV is also written there with its text, so an acceptance run can keep and check the real speech
 * (with Chromium muted) instead of playing it on speakers. A packaged app ignores it.
 */
export function localSpeechKeepDir(input: { isPackaged: boolean; env: NodeJS.ProcessEnv }): string | null {
  const dir = input.env.ORVLET_LOCAL_SPEECH_TEST_KEEP_DIR?.trim();
  return !input.isPackaged && dir && isAbsolute(dir) ? dir : null;
}

export function createDesktopLocalSpeech(options: {
  readSettings(): Promise<Partial<AppSettings>>;
  service?: LocalSpeechService;
  keepDir?: string | null;
  /** Route, length and outcome only: never the spoken text or a transcript. */
  logger?: { info(message: string): void; warn(message: string): void };
}): DesktopLocalSpeech {
  const log = options.logger ?? { info() {}, warn() {} };
  const service = options.service ?? createLocalSpeechService();
  let kept = 0;
  /**
   * Unpackaged acceptance dump only (`ORVLET_LOCAL_SPEECH_TEST_KEEP_DIR`): the WAV of every accepted
   * take and the guard's measurement of every take, including a stopped one, with the thresholds that
   * were in force and the exact text the delivery-control allowlist sent to the model. It never
   * leaves the test folder the owner named; a packaged app ignores the variable.
   */
  const keep = async (request: LocalSpeechRequest, result: LocalSpeechResult, config: LocalSpeechConfig) => {
    if (!options.keepDir) return;
    if (!result.ok && !result.guard) return;
    kept += 1;
    const route = result.ok ? result.route : request.route;
    const base = join(options.keepDir, `${String(kept).padStart(3, "0")}-${route}`);
    const guardSettings = config.outputGuards ? resolveSpeechOutputGuardSettings(config.outputGuards) : null;
    await mkdir(options.keepDir, { recursive: true });
    if (result.ok) await writeFile(`${base}.wav`, result.audio);
    await writeFile(
      `${base}.json`,
      JSON.stringify({
        at: new Date().toISOString(),
        request,
        route,
        ok: result.ok,
        ...(result.ok ? {} : { code: result.code ?? null, message: result.message }),
        ...(result.ok ? { seconds: result.seconds, sampleRate: result.sampleRate, espeakFallback: result.espeakFallback ?? null } : {}),
        guard: result.guard ?? null,
        guardSettings,
        ...(result.guard
          ? { spokenText: applyDeliveryControls(request.text, result.guard.allowedControls).spokenText }
          : {}),
      }),
    );
  };
  const clips = new Map<string, HeldClip>();
  const config = async () => localSpeechConfig(await options.readSettings());

  const dropClip = async (clipId: string) => {
    const clip = clips.get(clipId);
    clips.delete(clipId);
    if (clip?.tempDir) await rm(clip.tempDir, { recursive: true, force: true });
  };
  const prune = async () => {
    const now = Date.now();
    for (const [clipId, clip] of clips) if (clip.expires < now) await dropClip(clipId);
  };
  const hold = (clip: Omit<HeldClip, "expires">): string => {
    const clipId = randomUUID();
    clips.set(clipId, { ...clip, expires: Date.now() + CLIP_LIFETIME_MS });
    return clipId;
  };

  const register = () => {
    const running = new Map<string, { controller: AbortController; sender: WebContents }>();
    ipcMain.handle(PlatformChannels.SynthesizeLocalSpeech, async (event, payload: unknown): Promise<LocalSpeechResult> => {
      const parsed = localSpeechIpcRequestSchema.safeParse(payload);
      if (!parsed.success) return { ok: false, message: "The window sent an invalid speech request." };
      const { request, requestId } = parsed.data;
      if (running.has(requestId)) return { ok: false, message: "That speech rendering is already running." };
      const controller = new AbortController();
      const sender = event.sender;
      const entry = { controller, sender };
      running.set(requestId, entry);
      const destroyed = () => controller.abort();
      sender.once("destroyed", destroyed);
      try {
        const started = Date.now();
        const settings = await config();
        const result = await service.synthesize(settings, request, controller.signal);
        if (result.ok) {
          log.info(
            `[local-speech] ${result.route} rendered ${result.seconds.toFixed(2)} s in ${Date.now() - started} ms${
              result.guard ? ` (${result.guard.redraws} redraw(s), ${result.guard.attempts.map((attempt) => attempt.reason).join(" → ")})` : ""
            }${
              result.espeakFallback === false ? " (espeak-ng fallback unavailable: unknown words skipped)" : ""
            }`,
          );
        } else if (!result.cancelled) {
          log.warn(
            `[local-speech] ${request.route} failed: ${result.code ?? "error"}${
              result.guard ? ` (${result.guard.attempts.map((attempt) => `${attempt.reason}${attempt.bound ? `/${attempt.bound}` : ""}`).join(" → ")})` : ""
            }`,
          );
        }
        await keep(request, result, settings).catch(() => undefined);
        return result;
      } catch (error) {
        return { ok: false, message: message(error) };
      } finally {
        if (running.get(requestId) === entry) running.delete(requestId);
        if (!sender.isDestroyed()) sender.removeListener("destroyed", destroyed);
      }
    });
    ipcMain.handle(PlatformChannels.CancelLocalSpeech, (event, payload: unknown): void => {
      const parsed = localSpeechRequestIdSchema.safeParse(payload);
      if (!parsed.success) return;
      const entry = running.get(parsed.data);
      // Only the window that started a rendering can cancel it.
      if (entry?.sender === event.sender) entry.controller.abort();
    });
    // Designed voices (row 1636): a design is one CLI run in the same cancellable map as speech.
    ipcMain.handle(PlatformChannels.DesignVoice, async (event, payload: unknown): Promise<VoiceDesignResult> => {
      const parsed = localSpeechRequestIdSchema.safeParse((payload as { requestId?: unknown } | null)?.requestId);
      const request = voiceDesignRequestSchema.safeParse((payload as { request?: unknown } | null)?.request);
      if (!parsed.success || !request.success) return { ok: false, message: "Describe the voice in one line of at most 500 characters and choose 1 to 4 samples." };
      const requestId = parsed.data;
      if (running.has(requestId)) return { ok: false, message: "That voice design is already running." };
      const controller = new AbortController();
      const sender = event.sender;
      const entry = { controller, sender };
      running.set(requestId, entry);
      const destroyed = () => controller.abort();
      sender.once("destroyed", destroyed);
      try {
        const started = Date.now();
        const result = await service.designVoice(await config(), request.data, controller.signal);
        // Never the description: only the outcome, sample count and timing.
        log.info(`[local-speech] voice design ${result.ok ? `made ${result.preview.samples.length} sample(s)` : result.cancelled ? "cancelled" : `failed: ${result.code ?? "error"}`} in ${Date.now() - started} ms`);
        return result;
      } catch (error) {
        return { ok: false, message: message(error) };
      } finally {
        if (running.get(requestId) === entry) running.delete(requestId);
        if (!sender.isDestroyed()) sender.removeListener("destroyed", destroyed);
      }
    });
    ipcMain.handle(PlatformChannels.ListVoicePreviews, () => service.listVoicePreviews());
    ipcMain.handle(PlatformChannels.ReadVoicePreviewSample, async (_event, payload: unknown) => {
      const parsed = voicePreviewSampleRequestSchema.safeParse(payload);
      return parsed.success ? service.previewSampleAudio(parsed.data) : { ok: false, message: "Unknown voice preview." };
    });
    ipcMain.handle(PlatformChannels.DiscardVoicePreview, async (_event, payload: unknown) => {
      const parsed = voicePreviewIdSchema.safeParse(payload);
      return parsed.success ? service.discardVoicePreview(parsed.data) : { ok: false, message: "Unknown voice preview." };
    });
    ipcMain.handle(PlatformChannels.SaveDesignedVoice, async (_event, payload: unknown) => {
      const parsed = designedVoiceSaveRequestSchema.safeParse(payload);
      if (!parsed.success) return { ok: false, message: "Choose a preview sample and give the voice a name of at most 80 characters." };
      const result = await service.saveDesignedVoice(parsed.data);
      log.info(`[local-speech] designed voice ${result.ok ? `${result.voice.id} kept` : "not kept"}`);
      return result;
    });
    ipcMain.handle(PlatformChannels.ListDesignedVoices, () => service.listDesignedVoices());
    ipcMain.handle(PlatformChannels.RenameDesignedVoice, async (_event, payload: unknown) => {
      const parsed = designedVoiceRenameRequestSchema.safeParse(payload);
      return parsed.success ? service.renameDesignedVoice(parsed.data) : { ok: false, message: "A name is one line of at most 80 characters." };
    });
    ipcMain.handle(PlatformChannels.DeleteDesignedVoice, async (_event, payload: unknown) => {
      const parsed = designedVoiceIdSchema.safeParse(payload);
      if (!parsed.success) return { ok: false, message: "Unknown designed voice." };
      const result = await service.deleteDesignedVoice(parsed.data);
      log.info(`[local-speech] designed voice ${parsed.data} ${result.ok ? "deleted" : "not deleted"}`);
      return result;
    });
    ipcMain.handle(PlatformChannels.ListKokoroVoices, async () => service.listKokoroVoices(await config()));
    ipcMain.handle(PlatformChannels.DiscoverOpenSpeechModels, async () => service.discoverOpenSpeechModels(await config()));
    ipcMain.handle(PlatformChannels.ListVoiceProfiles, () => service.listProfiles());
    ipcMain.handle(PlatformChannels.DeleteVoiceProfile, async (_event, payload: unknown) => {
      const parsed = voiceProfileIdSchema.safeParse(payload);
      if (!parsed.success) return { ok: false, message: "Unknown voice profile." };
      const result = await service.deleteProfile(parsed.data);
      log.info(`[local-speech] voice profile ${parsed.data} ${result.ok ? "deleted" : "not deleted"}`);
      return result;
    });
    ipcMain.handle(PlatformChannels.ChooseVoiceProfileClip, async (event): Promise<VoiceProfileClip | null> => {
      await prune();
      const window = BrowserWindow.fromWebContents(event.sender);
      const chosen = await (window
        ? dialog.showOpenDialog(window, { properties: ["openFile"], filters: [{ name: "WAV audio", extensions: ["wav"] }] })
        : dialog.showOpenDialog({ properties: ["openFile"], filters: [{ name: "WAV audio", extensions: ["wav"] }] }));
      const path = chosen.canceled ? undefined : chosen.filePaths[0];
      if (!path) return null;
      const name = basename(path);
      return { clipId: hold({ path, name, source: "file", ownerId: event.sender.id, tempDir: null }), name, source: "file" };
    });
    ipcMain.handle(PlatformChannels.CreateVoiceProfile, async (event, payload: unknown) => {
      const parsed = voiceProfileCreateRequestSchema.safeParse(payload);
      if (!parsed.success) return { ok: false, message: "A voice profile needs a name, the exact words spoken, a clip and the consent statement." };
      await prune();
      const clip = clips.get(parsed.data.clipId);
      if (!clip || clip.ownerId !== event.sender.id) return { ok: false, message: "Choose or record the clip again." };
      const result = await service.createProfile({
        name: parsed.data.name,
        transcript: parsed.data.transcript,
        referencePath: clip.path,
        source: clip.source,
      });
      log.info(`[local-speech] voice profile ${result.ok ? `${result.profile.id} created from a ${clip.source}` : "not created"}`);
      // The CLI copied the clip into the profile; a recording's temporary file is removed either way.
      if (result.ok || clip.source === "recording") await dropClip(parsed.data.clipId);
      return result;
    });
  };

  return {
    service,
    async transcribeSenseVoice(audio, language, signal, route) {
      const started = Date.now();
      const rawSettings = await options.readSettings();
      const chosenRoute: LocalSpeechTranscribeRoute =
        route ?? localSpeechDictationRoute(rawSettings.voiceDictationEngine) ?? "sensevoice";
      const text = await service.transcribe(localSpeechConfig(rawSettings), audio, language, signal, chosenRoute);
      log.info(`[local-speech] ${chosenRoute} dictation transcribed ${audio.byteLength} bytes in ${Date.now() - started} ms (${text.length} characters)`);
      return text;
    },
    async saveProfileClip(ownerId, wav) {
      await prune();
      const tempDir = await mkdtemp(join(tmpdir(), "orvlet-voice-clip-"));
      await chmod(tempDir, 0o700);
      const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
      const name = `recording-${stamp}.wav`;
      const path = join(tempDir, name);
      await writeFile(path, wav, { mode: 0o600 });
      log.info(`[local-speech] voice profile recording kept (${wav.byteLength} bytes)`);
      return { clipId: hold({ path, name, source: "recording", ownerId, tempDir }), name };
    },
    register,
    async dispose() {
      for (const clipId of clips.keys()) await dropClip(clipId);
    },
  };
}
