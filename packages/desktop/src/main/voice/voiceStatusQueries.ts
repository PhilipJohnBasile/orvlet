/**
 * Voice status, languages, permission prompts and language installs (specs/voice-input.md). They ask
 * the helper and never touch the session; the voice controller exposes them unchanged.
 */
import {
  voiceHelperInputDevicesResultSchema,
  voiceHelperInstallResultSchema,
  voiceHelperLanguagesResultSchema,
  voiceHelperStatusResultSchema,
  type VoiceStatus,
} from "@orvlet/shared";
import {
  failure,
  INSTALL_TIMEOUT_MS,
  PROMPT_TIMEOUT_MS,
  type VoiceController,
  type VoiceControllerOptions,
} from "./voiceControllerTypes.js";
import type { VoiceHelperClient } from "./voiceHelperClient.js";

export function createVoiceStatusQueries(ctx: {
  options: VoiceControllerOptions;
  unsupportedReason(): VoiceStatus["unsupportedReason"];
  getHelper(): VoiceHelperClient;
  scheduleIdleShutdown(): void;
}): Pick<VoiceController, "getStatus" | "listLanguages" | "requestPermission" | "installLanguage" | "listInputDevices"> {
  const { options } = ctx;
  const baseStatus = (): VoiceStatus => ({
    supported: ctx.unsupportedReason() === undefined,
    ...(ctx.unsupportedReason() ? { unsupportedReason: ctx.unsupportedReason() } : {}),
    microphone: null,
    speechRecognition: null,
    inputSource: options.testAudioFile ? "testAudio" : "microphone",
    ...(options.permissionOwnerPath ? { permissionOwnerPath: options.permissionOwnerPath } : {}),
  });

  async function getStatus(language?: string): Promise<VoiceStatus> {
    const status = baseStatus();
    if (!status.supported) return status;
    try {
      const requested = language ?? (await options.readPreferences()).language;
      const result = voiceHelperStatusResultSchema.parse(await ctx.getHelper().request("status", { language: requested }));
      ctx.scheduleIdleShutdown();
      return {
        ...status,
        engine: result.engine,
        microphone: options.testMicrophone ?? result.microphone,
        speechRecognition: result.speechRecognition,
        language: result.language,
        punctuationSupported: result.punctuationSupported,
      };
    } catch (error) {
      options.logger.warn(`[voice] status failed: ${error instanceof Error ? error.message : String(error)}`);
      return { ...status, error: "The voice status could not be read." };
    }
  }

  return {
    getStatus,
    async listLanguages() {
      if (ctx.unsupportedReason()) return [];
      try {
        const result = voiceHelperLanguagesResultSchema.parse(await ctx.getHelper().request("languages", {}));
        ctx.scheduleIdleShutdown();
        return result.languages;
      } catch (error) {
        options.logger.warn(`[voice] languages failed: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      }
    },
    async requestPermission(kind) {
      // Test mode never shows a macOS prompt.
      if (ctx.unsupportedReason() || options.testAudioFile || options.testMicrophone) return getStatus();
      try {
        await ctx.getHelper().request("requestPermission", { kind }, { timeoutMs: PROMPT_TIMEOUT_MS });
      } catch (error) {
        options.logger.warn(`[voice] permission request failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return getStatus();
    },
    async listInputDevices() {
      if (ctx.unsupportedReason()) return { ok: false, message: "Voice input is not available here." };
      // Test mode feeds a file; the Mac's microphones are never listed or opened then.
      // A simulated microphone state (ORVLET_VOICE_TEST_MICROPHONE) never lists real devices either.
      if (options.testAudioFile || options.testMicrophone) {
        return { ok: false, message: "Microphones are not listed in voice test mode." };
      }
      try {
        const result = voiceHelperInputDevicesResultSchema.parse(await ctx.getHelper().request("inputDevices", {}));
        ctx.scheduleIdleShutdown();
        return { ok: true, devices: result.devices };
      } catch (error) {
        options.logger.warn(`[voice] input devices failed: ${error instanceof Error ? error.message : String(error)}`);
        return { ok: false, message: "The microphones could not be listed." };
      }
    },
    async installLanguage(language) {
      if (ctx.unsupportedReason()) return { ok: false, code: "not_supported", message: "Voice input is not available here." };
      try {
        voiceHelperInstallResultSchema.parse(
          await ctx.getHelper().request("installLanguage", { language }, { timeoutMs: INSTALL_TIMEOUT_MS }),
        );
        return { ok: true };
      } catch (error) {
        return failure(error);
      }
    },
  };
}
