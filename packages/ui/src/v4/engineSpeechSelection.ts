// Which Orvlet Engine voice Read aloud and voice mode speak with (specs/neural-voice-synthesis.md,
// "Settings and migration"). One function so both callers send the same source, voice and controls.
import {
  DEFAULT_MAYA2_LANGUAGE,
  DEFAULT_MAYA2_VOICE,
  ORVLET_ENGINE_NEURAL_SPEECH_MODEL,
  type AppSettings,
  type EngineSpeechRequest,
  type EngineSpeechResult,
  type IPlatformService,
  type NeuralSpeechEmotion,
  type NeuralSpeechVoiceId,
} from "@orvlet/shared";

export const DEFAULT_NEURAL_SPEECH_VOICE: NeuralSpeechVoiceId = "ryan";

export interface EngineSpeechSelection {
  readonly voice: string;
  readonly model?: typeof ORVLET_ENGINE_NEURAL_SPEECH_MODEL;
  readonly emotion?: NeuralSpeechEmotion;
  readonly pitch?: number;
}

type SpeechSettings = Pick<
  AppSettings,
  | "readAloudEngineVoice"
  | "readAloudEnginePitch"
  | "readAloudVoiceSource"
  | "readAloudNeuralVoice"
  | "readAloudNeuralEmotion"
  | "readAloudKokoroVoice"
  | "readAloudMaya2Voice"
  | "readAloudMaya2Language"
  | "readAloudVoiceProfileId"
  | "readAloudDesignedVoiceId"
>;

/**
 * The neural voice when the user chose it (even before its model is installed: speaking then fails
 * with the engine's message instead of switching voices), else the chosen Apple engine voice, else
 * null for the window's system voice.
 */
export function engineSpeechSelection(settings: Partial<SpeechSettings> | null | undefined): EngineSpeechSelection | null {
  // Kokoro, Maya 2 Native, open MLX speech routes, voice profiles and designed voices are not engine voices (see `speechRenderer`).
  if (
    settings?.readAloudVoiceSource === "kokoro" ||
    settings?.readAloudVoiceSource === "maya2" ||
    settings?.readAloudVoiceSource === "voiceProfile" ||
    settings?.readAloudVoiceSource === "designedVoice" ||
    settings?.readAloudVoiceSource === "voxcpm2" ||
    settings?.readAloudVoiceSource === "zonos2" ||
    settings?.readAloudVoiceSource === "fish-s2-pro"
  ) {
    return null;
  }
  const pitch = settings?.readAloudEnginePitch;
  const pitched = pitch ? { pitch } : {};
  if (settings?.readAloudVoiceSource === "neural") {
    const emotion = settings.readAloudNeuralEmotion;
    return {
      model: ORVLET_ENGINE_NEURAL_SPEECH_MODEL,
      voice: settings.readAloudNeuralVoice ?? DEFAULT_NEURAL_SPEECH_VOICE,
      ...(emotion && emotion !== "neutral" ? { emotion } : {}),
      ...pitched,
    };
  }
  const voice = settings?.readAloudEngineVoice?.trim();
  return voice ? { voice, ...pitched } : null;
}

/** One render request for the selection. */
export function engineSpeechRequest(selection: EngineSpeechSelection, text: string, speed: number | undefined): EngineSpeechRequest {
  return {
    text,
    voice: selection.voice,
    ...(speed !== undefined ? { speed } : {}),
    ...(selection.pitch ? { pitch: selection.pitch } : {}),
    ...(selection.model ? { model: selection.model } : {}),
    ...(selection.emotion ? { emotion: selection.emotion } : {}),
  };
}

/** What speaks Read aloud and voice-mode replies when it is not the window's system voice. */
export type SpeechRendererRoute =
  | "engineVoice"
  | "neuralVoice"
  | "kokoro"
  | "maya2"
  | "voiceProfile"
  | "designedVoice"
  | "voxcpm2"
  | "zonos2"
  | "fish-s2-pro";

export interface SpeechRenderer {
  readonly route: SpeechRendererRoute;
  render(text: string, speed: number | undefined, signal?: AbortSignal): Promise<EngineSpeechResult>;
}

/**
 * The one renderer Read aloud and voice mode both use: an Orvlet Engine voice, Kokoro, Maya 2 Native,
 * a consented voice profile or a designed voice (row 1636) through `orvlet speech` (specs/local-speech-routes.md, "Desktop"), or null for the
 * window's system voice. A chosen local route is kept even when it fails, so the failure is shown
 * instead of silently switching voices.
 */
export function speechRenderer(
  platform: Pick<IPlatformService, "synthesizeEngineSpeech" | "synthesizeLocalSpeech"> | null | undefined,
  settings: Partial<SpeechSettings> | null | undefined,
  hooks: {
    /** Kokoro reported `espeakFallback: false`: unknown words are skipped (called once per renderer). */
    onEspeakFallbackMissing?(): void;
  } = {},
): SpeechRenderer | null {
  const source = settings?.readAloudVoiceSource;
  const local = platform?.synthesizeLocalSpeech;
  if (
    (source === "kokoro" ||
      source === "maya2" ||
      source === "voiceProfile" ||
      source === "designedVoice" ||
      source === "voxcpm2" ||
      source === "zonos2" ||
      source === "fish-s2-pro") &&
    local
  ) {
    if (source === "voiceProfile" && !settings?.readAloudVoiceProfileId) return null;
    if (source === "designedVoice" && !settings?.readAloudDesignedVoiceId) return null;
    const profileId = settings?.readAloudVoiceProfileId ?? "";
    const designedVoiceId = settings?.readAloudDesignedVoiceId ?? "";
    const voice = settings?.readAloudKokoroVoice;
    const maya2Voice = settings?.readAloudMaya2Voice ?? DEFAULT_MAYA2_VOICE;
    const maya2Language = settings?.readAloudMaya2Language ?? DEFAULT_MAYA2_LANGUAGE;
    let espeakReported = false;
    return {
      route: source,
      async render(text, speed, signal) {
        const clamped = speed === undefined ? undefined : Math.min(2, Math.max(0.5, speed));
        const result = await local(
          source === "kokoro"
            ? { route: "kokoro", text, ...(voice ? { voice } : {}), ...(clamped !== undefined ? { speed: clamped } : {}) }
            : source === "maya2"
              ? { route: "maya2", text, voice: maya2Voice, language: maya2Language }
              : source === "voxcpm2" || source === "zonos2" || source === "fish-s2-pro"
                ? { route: source, text }
                : source === "designedVoice"
                  ? { route: "designedVoice", text, voiceId: designedVoiceId }
                  : { route: "voiceProfile", text, profileId },
          signal ? { signal } : {},
        );
        if (result.ok && result.espeakFallback === false && !espeakReported) {
          espeakReported = true;
          hooks.onEspeakFallbackMissing?.();
        }
        return result.ok ? { ok: true, audio: result.audio } : { ok: false, message: result.message, ...(result.cancelled ? { cancelled: true } : {}) };
      },
    };
  }
  const selection = engineSpeechSelection(settings);
  const synthesize = platform?.synthesizeEngineSpeech;
  if (!selection || !synthesize) return null;
  return {
    // The neural voice is also rendered by the engine; the route line names it (specs/voice-conversation.md).
    route: selection.model === ORVLET_ENGINE_NEURAL_SPEECH_MODEL ? "neuralVoice" : "engineVoice",
    render: (text, speed, signal) => synthesize(engineSpeechRequest(selection, text, speed), signal ? { signal } : {}),
  };
}

/** What the user is told when Kokoro skipped words because espeak-ng is unusable in that Python. */
export const KOKORO_ESPEAK_NOTICE =
  "Kokoro is skipping words outside its dictionary: espeak-ng is not usable in the chosen Python.";
