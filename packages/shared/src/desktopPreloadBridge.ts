import type { LocalTranscriptionBridge } from "./local-transcription.js";
import type { IPlatformService } from "./platform.js";
import type { CompanionQuickChatRequest, CompanionQuickChatResult } from "./companion-pet.js";
import type { EngineSpeechRequest, EngineSpeechResult } from "./voiceInput.js";
import type { LocalSpeechRequest, LocalSpeechResult, VoiceDesignRequest, VoiceDesignResult } from "./localSpeech.js";

type MacDesktopMethods =
  | "triggerHapticFeedback"
  | "previewLocalFile"
  | "shareLocalFile"
  | "setKeepAwake"
  | "setDesktopZoomLevel"
  | "setWindowTitle"
  | "setRepresentedFilename"
  | "printDocument"
  | "getLocalQuickLookThumbnail"
  | "onSpotlightOpenContent"
  | "getSystemTelemetry"
  | "onMemoryPressure"
  | "onFilesDropped";

/** Existing contextBridge operations; renderer-only helpers stay in IPlatformService. */
export type DesktopPreloadBridge = Required<Omit<
  IPlatformService,
  | "localTranscription"
  | "writeClipboardText"
  | "canSelectFilePath"
  | "createLocalMediaPreviewUrl"
  | "openFeedback"
  | "isLocalDevelopmentRuntime"
  | "synthesizeEngineSpeech"
  | "synthesizeLocalSpeech"
  | "designVoice"
  | MacDesktopMethods
>> & Pick<IPlatformService, MacDesktopMethods> & LocalTranscriptionBridge & {
  /** Overlay-only task reply entry point; unavailable through the ordinary platform service. */
  sendCompanionPetMessage(request: CompanionQuickChatRequest): Promise<CompanionQuickChatResult>;
  log(level: "info" | "warn" | "error", args: unknown[]): void;
  /**
   * An AbortSignal cannot cross contextBridge: the renderer names each render with a request id and
   * cancels it with `cancelEngineSpeech` (IPlatformService.synthesizeEngineSpeech wraps both).
   */
  synthesizeEngineSpeech(request: EngineSpeechRequest, requestId: string): Promise<EngineSpeechResult>;
  cancelEngineSpeech(requestId: string): Promise<void>;
  /** The same pattern for the local speech routes (specs/local-speech-routes.md, "Desktop"). */
  synthesizeLocalSpeech(request: LocalSpeechRequest, requestId: string): Promise<LocalSpeechResult>;
  cancelLocalSpeech(requestId: string): Promise<void>;
  /** Designed voices (row 1636): a design is cancelled with `cancelLocalSpeech(requestId)`. */
  designVoice(request: VoiceDesignRequest, requestId: string): Promise<VoiceDesignResult>;
};
