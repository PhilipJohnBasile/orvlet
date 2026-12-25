/**
 * The Orvlet Engine's speech rendering (`/v1/audio/speech`, Apple or neural voices) and the neural
 * speech model's routes (specs/neural-voice-synthesis.md, "Engine API"): its state, the user's
 * Download action, cancellation and removal. Every answer is validated.
 */
import {
  ORVLET_ENGINE_NEURAL_SPEECH_MODEL,
  ORVLET_ENGINE_SPEECH_MAX_CHARS,
  ORVLET_ENGINE_SPEECH_MODEL,
  neuralSpeechStatusSchema,
  toNeuralSpeechStatus,
  type NeuralSpeechStatus,
} from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineSpeechRequest } from "./orvletEngineMediaTypes.js";

type SpeechCall = (
  path: string,
  init: { method?: string; body?: string; contentType?: string; signal?: AbortSignal; timeoutMs?: number },
) => Promise<Response>;

/** State changes answer at once; the download itself runs in the engine. */
const NEURAL_SPEECH_CONTROL_TIMEOUT_MS = 30_000;
/** Ten minutes of 24 kHz mono 16-bit audio plus the WAV header. */
const MAX_SPEECH_BYTES = 24_000 * 2 * 600 + 44;

export interface OrvletEngineSpeechCalls {
  /** Renders speech as a 24 kHz mono 16-bit WAV file. */
  synthesize(request: OrvletEngineSpeechRequest): Promise<Uint8Array>;
  /** The neural speech model's state. Starts the engine. */
  neuralSpeechStatus(options?: { signal?: AbortSignal }): Promise<NeuralSpeechStatus>;
  /**
   * Starts the neural speech model download: only for the user's Download action, which carries the
   * licence acceptance (`acceptLicense`, the stated licence's acceptance key when it needs one).
   */
  installNeuralSpeech(acceptLicense?: string): Promise<NeuralSpeechStatus>;
  cancelNeuralSpeechInstall(): Promise<NeuralSpeechStatus>;
  removeNeuralSpeech(): Promise<NeuralSpeechStatus>;
}

export function createSpeechCalls(call: SpeechCall, fail: (message: string) => Error): OrvletEngineSpeechCalls {
  const read = async (response: Response): Promise<NeuralSpeechStatus> => {
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw fail("The Orvlet Engine returned a neural speech state Orvlet cannot read.");
    }
    const parsed = neuralSpeechStatusSchema.safeParse(value);
    if (!parsed.success) throw fail("The Orvlet Engine returned a neural speech state Orvlet cannot read.");
    return toNeuralSpeechStatus(parsed.data);
  };
  const send = async (path: string, method: string, signal?: AbortSignal, body?: string) =>
    read(
      await call(path, {
        method,
        timeoutMs: NEURAL_SPEECH_CONTROL_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
        ...(body !== undefined ? { body, contentType: "application/json" } : {}),
      }),
    );
  return {
    async synthesize(request) {
      const text = request.text.trim();
      if (!text || [...text].length > ORVLET_ENGINE_SPEECH_MAX_CHARS) {
        throw fail(`Speech takes 1–${ORVLET_ENGINE_SPEECH_MAX_CHARS} characters at a time.`);
      }
      const neural = request.model === ORVLET_ENGINE_NEURAL_SPEECH_MODEL;
      // The Apple path never carries emotion; the engine would refuse it anyway.
      if (!neural && request.emotion !== undefined && request.emotion !== "neutral") {
        throw fail("Emotion needs the neural voice.");
      }
      const response = await call("/audio/speech", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({
          model: neural ? ORVLET_ENGINE_NEURAL_SPEECH_MODEL : ORVLET_ENGINE_SPEECH_MODEL,
          input: text,
          voice: request.voice,
          response_format: "wav",
          ...(neural && request.emotion !== undefined ? { emotion: request.emotion } : {}),
          ...(request.speed !== undefined ? { speed: request.speed } : {}),
          ...(request.pitch ? { pitch: request.pitch } : {}),
        }),
        ...(request.signal ? { signal: request.signal } : {}),
      });
      const audio = new Uint8Array(await response.arrayBuffer());
      const header = new TextDecoder().decode(audio.subarray(0, 4));
      if (audio.byteLength < 44 || audio.byteLength > MAX_SPEECH_BYTES || header !== "RIFF") {
        throw fail("The Orvlet Engine returned audio Orvlet cannot play.");
      }
      return audio;
    },
    neuralSpeechStatus: (options) => send("/audio/neural-speech", "GET", options?.signal),
    installNeuralSpeech: (acceptLicense) =>
      send("/audio/neural-speech/install", "POST", undefined, acceptLicense ? JSON.stringify({ acceptLicense }) : undefined),
    cancelNeuralSpeechInstall: () => send("/audio/neural-speech/cancel", "POST"),
    removeNeuralSpeech: () => send("/audio/neural-speech", "DELETE"),
  };
}
