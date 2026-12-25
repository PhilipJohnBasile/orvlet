import { registerLocalTranscriptionIpc } from "./localTranscriptionIpc.js";
import { updateSettingsWithAdmission } from "@orvlet/services/setting/settingService";
import type { ISettingService } from "@orvlet/services/setting/setting";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { release } from "node:os";
import { dirname, join } from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  powerMonitor,
  shell,
  systemPreferences,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import {
  PlatformChannels,
  resolveVoicePreferences,
  VOICE_MIC_STATE_IDLE,
  voiceInstallLanguageRequestSchema,
  voicePermissionKindSchema,
  voiceSessionRequestSchema,
  voiceStatusRequestSchema,
  type AppSettings,
  type VoiceConversationEvent,
  type VoiceEvent,
  type VoiceMicPurpose,
  type VoiceMicState,
  type VoiceWakeWordState,
} from "@orvlet/shared";
import {
  createVoiceController,
  resolveVoiceTestMode,
  type VoiceController,
  type VoiceSessionOwner,
} from "./voiceController.js";
import { createVoiceHelperClient } from "./voiceHelperClient.js";
import type { RealtimeTranscriptionRequest } from "./voiceControllerTypes.js";
import type { EngineRealtimeSession } from "./engineRealtimeTranscription.js";
import { wakeWordRecognizer } from "./voiceHearingRoute.js";
import { createWakeWordManager, type WakeWordManager } from "./voiceWakeManager.js";
import { createVoiceCameraCommands, type CameraAuthorizationStatus } from "./voiceCameraAccessV153Row1216.js";
import { grantVoiceCameraLease, revokeVoiceCameraLease } from "./voiceCameraPermissionsV153Row1216.js";
import { resolveVoiceTestCameraStatus } from "./voiceTestMode.js";
import { createVoiceAvatarCharacterStore } from "./voiceAvatarCharacterRow1629.js";
import { logger } from "../logger.js";

// ── Microphone indicator (specs/voice-conversation.md, "Microphone indicator") ──

let micState: VoiceMicState = VOICE_MIC_STATE_IDLE;
let wakeManager: WakeWordManager | null = null;
let voiceTestInput = false;

function broadcastMicState(next: VoiceMicState): void {
  if (next.live === micState.live && next.purpose === micState.purpose && next.wakeWord === micState.wakeWord) return;
  micState = next;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(PlatformChannels.VoiceMicState, micState);
  }
}

function micPurposeChanged(purpose: VoiceMicPurpose | null): void {
  broadcastMicState({ ...micState, live: purpose !== null, purpose });
  wakeManager?.micPurposeChanged(purpose);
}

function wakeStateChanged(state: VoiceWakeWordState): void {
  broadcastMicState({ ...micState, wakeWord: state });
}

/**
 * Wires voice input into Electron Main (specs/voice-input.md): resolves the helper, builds the
 * controller and exposes status, permission prompts and the dictation session to renderers.
 */

interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

const PRIVACY_SETTINGS_URLS = {
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  speechRecognition: "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition",
} as const;

export async function resolveVoiceHelperPath(): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  const path = app.isPackaged
    ? join(process.resourcesPath, "voice", "orvlet-voice")
    : join(app.getAppPath(), "resources", "voice", "orvlet-voice");
  try {
    await access(path, constants.X_OK);
    return path;
  } catch {
    return null;
  }
}

/** The running app bundle: Orvlet.app when packaged, Electron.app in development. */
function appBundlePath(): string | null {
  const contents = dirname(dirname(app.getPath("exe")));
  return contents.endsWith(".app/Contents") ? dirname(contents) : null;
}

export async function createDesktopVoice(options: {
  logger: Logger;
  readSettings(): Promise<AppSettings>;
  /** Engine transcription for `voiceDictationEngine: "orvletEngine"` (specs/voice-input.md). */
  transcribe?(audio: Uint8Array, language: string | undefined, signal: AbortSignal, whisperModelPath?: string): Promise<string>;
  /** `localWhisper` conversations (specs/voice-silero-whisper-v153-row1124.md). */
  openRealtimeTranscription?(request: RealtimeTranscriptionRequest): Promise<EngineRealtimeSession>;
  /** `senseVoice` dictation and voice profile clips (specs/local-speech-routes.md, "Desktop"). */
  transcribeSenseVoice?(audio: Uint8Array, language: string | undefined, signal: AbortSignal): Promise<string>;
  saveProfileClip?(ownerId: number, wav: Uint8Array): Promise<{ clipId: string; name: string }>;
}): Promise<VoiceController> {
  const helperPath = await resolveVoiceHelperPath();
  const testMode = await resolveVoiceTestMode({
    isPackaged: app.isPackaged,
    env: process.env,
    fileReadable: (path) =>
      access(path, constants.R_OK).then(
        () => true,
        () => false,
      ),
  });
  if (testMode.testAudioFile) options.logger.warn("[voice] test mode: dictation reads a test audio file, not the microphone");
  if (testMode.testMicrophone) options.logger.warn(`[voice] test mode: microphone reported as ${testMode.testMicrophone}`);
  if (testMode.testTranscripts) options.logger.warn("[voice] test mode: conversations use scripted transcripts, not the recognizer");
  voiceTestInput = Boolean(testMode.testAudioFile && testMode.testTranscripts);
  const bundlePath = process.platform === "darwin" ? appBundlePath() : null;
  const controller = createVoiceController({
    platform: process.platform,
    darwinMajorVersion: Number.parseInt(release().split(".")[0] ?? "0", 10) || 0,
    helperPath,
    createHelper: (hooks) =>
      createVoiceHelperClient({
        executablePath: helperPath ?? "",
        args: testMode.testAudioFile ? ["--allow-test-audio"] : [],
        logger: options.logger,
        onEvent: hooks.onEvent,
        onExit: hooks.onExit,
      }),
    readPreferences: async () => {
      try {
        const preferences = resolveVoicePreferences(await options.readSettings());
        return {
          language: preferences.language,
          punctuation: preferences.punctuation,
          engine: preferences.engine,
          vocabulary: preferences.customVocabulary,
          removeFillerWords: preferences.removeFillerWords,
          voiceProcessing: preferences.voiceProcessingEnabled,
          ...(preferences.selectedMicrophone ? { inputDevice: preferences.selectedMicrophone } : {}),
          ...(preferences.whisperModelPath ? { whisperModelPath: preferences.whisperModelPath } : {}),
          ...(preferences.vadModelPath ? { vadModelPath: preferences.vadModelPath } : {}),
        };
      } catch {
        return { language: "system", punctuation: true, engine: "onDevice" as const, removeFillerWords: true };
      }
    },
    ...(options.transcribe ? { transcribe: options.transcribe } : {}),
    ...(options.openRealtimeTranscription ? { openRealtimeTranscription: options.openRealtimeTranscription } : {}),
    ...(options.transcribeSenseVoice ? { transcribeSenseVoice: options.transcribeSenseVoice } : {}),
    ...(options.saveProfileClip ? { saveProfileClip: options.saveProfileClip } : {}),
    testAudioFile: testMode.testAudioFile,
    testMicrophone: testMode.testMicrophone,
    testTranscripts: testMode.testTranscripts,
    onMicStateChange: micPurposeChanged,
    ...(!app.isPackaged && bundlePath ? { permissionOwnerPath: bundlePath } : {}),
    logger: options.logger,
  });
  if (process.platform === "darwin" && !helperPath) {
    options.logger.info("[voice] helper not built; voice input is unavailable");
  }
  return controller;
}

const watchedOwners = new WeakSet<WebContents>();

function ownerFor(sender: WebContents, controller: VoiceController): VoiceSessionOwner {
  if (!watchedOwners.has(sender)) {
    watchedOwners.add(sender);
    const gone = (): void => {
      // The camera lease never outlives its window or document (row 1216).
      revokeVoiceCameraLease(sender.id);
      controller.ownerGone(sender.id);
    };
    sender.once("destroyed", gone);
    sender.on("render-process-gone", gone);
    sender.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) gone();
    });
  }
  return {
    id: sender.id,
    send: (event: VoiceEvent) => {
      if (!sender.isDestroyed()) sender.send(PlatformChannels.VoiceDictationEvent, event);
    },
    sendConversation: (event: VoiceConversationEvent) => {
      // Voice mode ended: Main revokes that conversation's camera lease before the renderer hears it.
      if (event.type === "ended") revokeVoiceCameraLease(sender.id, event.sessionId);
      if (!sender.isDestroyed()) sender.send(PlatformChannels.VoiceConversationEvent, event);
    },
  };
}

/**
 * The wake word (specs/voice-conversation.md): listens only while its conditions hold, and on a
 * match shows the target window and asks it to start voice mode.
 */
export function startVoiceWakeWord(options: {
  controllerPromise: Promise<VoiceController>;
  readSettings(): Promise<AppSettings>;
  /** Main and task windows: the wake word listens only while one is open. */
  appWindows(): BrowserWindow[];
  /** The focused window, else the most recently focused main window. */
  targetWindow(): BrowserWindow | null;
  logger: { info(message: string): void; warn(message: string): void };
}): void {
  void options.controllerPromise.then((controller) => {
    const manager = createWakeWordManager({
      controller,
      readEnabled: async () => resolveVoicePreferences(await options.readSettings()).wakeWord,
      readRecognizer: async () => wakeWordRecognizer(resolveVoicePreferences(await options.readSettings()).engine),
      windowCount: () => options.appWindows().length,
      testInput: voiceTestInput,
      onStateChange: wakeStateChanged,
      onDetected: () => {
        const target = options.targetWindow();
        if (!target || target.isDestroyed()) return;
        if (target.isMinimized()) target.restore();
        target.show();
        target.focus();
        target.webContents.send(PlatformChannels.VoiceWake, { at: Date.now() });
      },
      logger: options.logger,
    });
    wakeManager = manager;
    const refreshSoon = () => manager.scheduleRefresh();
    app.on("browser-window-created", (_event, win) => {
      refreshSoon();
      win.once("closed", refreshSoon);
    });
    for (const win of BrowserWindow.getAllWindows()) win.once("closed", refreshSoon);
    powerMonitor.on("lock-screen", () => manager.setScreenLocked(true));
    powerMonitor.on("unlock-screen", () => manager.setScreenLocked(false));
    powerMonitor.on("suspend", () => manager.setSuspended(true));
    powerMonitor.on("resume", () => manager.setSuspended(false));
    app.once("before-quit", () => void manager.dispose());
    void manager.refresh();
  });
}

/** A voice setting changed (Settings → Voice): the wake word re-checks its conditions. */
export function refreshVoiceWakeWord(restartCapture: boolean): void {
  void wakeManager?.refresh(restartCapture);
}

function sessionIdOf(payload: unknown): string {
  const parsed = voiceSessionRequestSchema.safeParse(payload);
  if (!parsed.success) throw new Error("Invalid voice session request.");
  return parsed.data.sessionId;
}

/** Registers the renderer handlers at once; they wait for the controller while it is created. */
export function registerVoiceIpcHandlers(
  controllerPromise: Promise<VoiceController>,
  readSettings: () => Promise<AppSettings>,
  settingsOwner?: ISettingService,
): void {
  if (settingsOwner) {
    registerLocalTranscriptionIpc(ipcMain, controllerPromise, {
      get: () => settingsOwner.get(),
      update: async (patch, admission) => {
        await updateSettingsWithAdmission(settingsOwner, patch, admission);
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send(PlatformChannels.SettingsChanged);
        }
      },
    }, () => app.getPreferredSystemLanguages());
  }
  ipcMain.handle(PlatformChannels.GetVoiceStatus, async (_event, payload: unknown) => {
    const parsed = voiceStatusRequestSchema.safeParse(payload ?? undefined);
    if (!parsed.success) throw new Error("Invalid voice status request.");
    return (await controllerPromise).getStatus(parsed.data?.language);
  });
  ipcMain.handle(PlatformChannels.ListVoiceLanguages, async () => (await controllerPromise).listLanguages());
  ipcMain.handle(PlatformChannels.RequestVoicePermission, async (_event, kind: unknown) => {
    const parsed = voicePermissionKindSchema.safeParse(kind);
    if (!parsed.success) throw new Error("Unknown voice permission.");
    return (await controllerPromise).requestPermission(parsed.data);
  });
  ipcMain.handle(PlatformChannels.OpenVoicePrivacySettings, async (_event, kind: unknown) => {
    const parsed = voicePermissionKindSchema.safeParse(kind);
    if (!parsed.success || process.platform !== "darwin") return;
    await shell.openExternal(PRIVACY_SETTINGS_URLS[parsed.data]);
  });
  ipcMain.handle(PlatformChannels.InstallVoiceLanguage, async (_event, payload: unknown) => {
    const parsed = voiceInstallLanguageRequestSchema.safeParse(payload);
    if (!parsed.success) throw new Error("Invalid voice language.");
    return (await controllerPromise).installLanguage(parsed.data.language);
  });
  ipcMain.handle(PlatformChannels.StartVoiceDictation, async (event: IpcMainInvokeEvent) => {
    const controller = await controllerPromise;
    return controller.start(ownerFor(event.sender, controller));
  });
  // A voice profile clip (specs/local-speech-routes.md, "Desktop"); stopped like a dictation.
  ipcMain.handle(PlatformChannels.StartVoiceProfileRecording, async (event: IpcMainInvokeEvent) => {
    const controller = await controllerPromise;
    return controller.startProfileRecording(ownerFor(event.sender, controller));
  });
  ipcMain.handle(PlatformChannels.StopVoiceDictation, async (event: IpcMainInvokeEvent, payload: unknown) => {
    const controller = await controllerPromise;
    return controller.stop(ownerFor(event.sender, controller), sessionIdOf(payload));
  });
  ipcMain.handle(PlatformChannels.CancelVoiceDictation, async (event: IpcMainInvokeEvent, payload: unknown) => {
    const controller = await controllerPromise;
    return controller.cancel(ownerFor(event.sender, controller), sessionIdOf(payload));
  });
  // Voice conversation mode (specs/voice-conversation.md).
  ipcMain.handle(PlatformChannels.StartVoiceConversation, async (event: IpcMainInvokeEvent) => {
    const controller = await controllerPromise;
    return controller.startConversation(ownerFor(event.sender, controller));
  });
  ipcMain.handle(PlatformChannels.StopVoiceConversation, async (event: IpcMainInvokeEvent, payload: unknown) => {
    const controller = await controllerPromise;
    return controller.cancel(ownerFor(event.sender, controller), sessionIdOf(payload));
  });
  // Camera context for voice mode (specs/voice-camera-context-v153-row-1216.md).
  const testCamera = resolveVoiceTestCameraStatus({ isPackaged: app.isPackaged, env: process.env });
  const camera = createVoiceCameraCommands({
    ownsActiveConversation: async (ownerId, sessionId) =>
      (await controllerPromise).ownsActiveConversation(ownerId, sessionId),
    getAccessStatus: (): CameraAuthorizationStatus => {
      if (testCamera) return testCamera;
      if (process.platform !== "darwin" && process.platform !== "win32") return "granted";
      return systemPreferences.getMediaAccessStatus("camera") as CameraAuthorizationStatus;
    },
    askForAccess: async () =>
      testCamera ? testCamera === "granted" : process.platform === "darwin" ? systemPreferences.askForMediaAccess("camera") : false,
    grant: grantVoiceCameraLease,
    revoke: revokeVoiceCameraLease,
  });
  ipcMain.handle(PlatformChannels.StartVoiceCamera, async (event: IpcMainInvokeEvent, payload: unknown) => {
    const controller = await controllerPromise;
    ownerFor(event.sender, controller);
    return camera.start(event.sender.id, sessionIdOf(payload));
  });
  ipcMain.handle(PlatformChannels.StopVoiceCamera, (event: IpcMainInvokeEvent, payload: unknown) =>
    camera.stop(event.sender.id, sessionIdOf(payload)),
  );
  // The user's VRM avatar character (specs/voice-avatar.md, "VRM 3D character from disk").
  const avatarCharacter = createVoiceAvatarCharacterStore({
    directory: join(app.getPath("userData"), "voice-avatar"),
    logger: { warn: (message) => logger.warn(`[voice] ${message}`) },
  });
  ipcMain.handle(PlatformChannels.GetVoiceAvatarCharacter, () => avatarCharacter.get());
  ipcMain.handle(PlatformChannels.ChooseVoiceAvatarCharacter, async (event: IpcMainInvokeEvent) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options = {
      title: "Choose a VRM character",
      properties: ["openFile" as const],
      filters: [{ name: "VRM character", extensions: ["vrm"] }],
    };
    const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    const sourcePath = picked.canceled ? undefined : picked.filePaths[0];
    if (!sourcePath) return { ok: false, problem: "cancelled", message: "No character was chosen." };
    return avatarCharacter.adopt(sourcePath);
  });
  ipcMain.handle(PlatformChannels.ReadVoiceAvatarCharacter, () => avatarCharacter.read());
  ipcMain.handle(PlatformChannels.RemoveVoiceAvatarCharacter, () => avatarCharacter.remove());
  ipcMain.handle(PlatformChannels.GetVoiceMicState, () => micState);
  // Settings → Voice: microphones and recent dictations (specs/voice-input.md).
  ipcMain.handle(PlatformChannels.ListVoiceInputDevices, async () => (await controllerPromise).listInputDevices());
  ipcMain.handle(PlatformChannels.GetVoiceRecentDictations, async () => (await controllerPromise).recentDictations());
  ipcMain.handle(PlatformChannels.ClearVoiceRecentDictations, async () => {
    (await controllerPromise).clearRecentDictations();
  });
  ipcMain.handle(PlatformChannels.GetVoicePreferences, async () => {
    try {
      return resolveVoicePreferences(await readSettings());
    } catch {
      return resolveVoicePreferences({});
    }
  });
}
