/** Public media request and response types for the local Orvlet Engine service. */
import type {
  EngineImageComputePrecision,
  EngineImageComputePrecisionUsed,
  EngineImageControlType,
} from "@orvlet/shared/engine-images";

export interface OrvletEngineEmbeddings {
  /** The encoder's id, as `/v1/models` names it. */
  readonly model: string;
  /**
   * One L2-normalized vector per input, in input order. Host-owned Float32 values: over the tensor
   * ring (specs/orvlet-engine-tensor-ipc-row-1191.md) the rows of one answer are views of one buffer.
   */
  readonly vectors: readonly Float32Array[];
  readonly dimensions: number;
  readonly promptTokens: number;
  /**
   * The engine's compatibility identity of these vectors: encoder file contents, preprocessing and
   * the exact built runtime revisions (specs/orvlet-engine-embedding-runtime-identity.md). Absent
   * from an engine that does not report it.
   */
  readonly identity?: string;
}

export interface OrvletEngineTranscriptionRequest {
  /** The audio file's bytes (WAV, MP3, M4A, AIFF, FLAC or CAF), at most 25 MiB. */
  readonly audio: Uint8Array;
  /** A file name whose extension names the format, for example `dictation.wav`. */
  readonly fileName: string;
  /** A BCP-47 tag; absent means the Mac's current locale. */
  readonly language?: string;
  /**
   * The absolute folder of a user-chosen CTranslate2 Whisper checkpoint
   * (specs/voice-silero-whisper-v153-row1124.md); absent means Apple's on-device recognizer.
   */
  readonly whisperModelPath?: string;
  readonly signal?: AbortSignal;
}

export interface OrvletEngineTranscript {
  readonly text: string;
  readonly durationSeconds: number;
  readonly language: string;
}

export interface OrvletEngineSpeechRequest {
  readonly text: string;
  /** An Apple voice identifier from `listVoices`, or a neural voice id when `model` is the neural model. */
  readonly voice: string;
  /** Absent means Apple speech; the neural model is `qwen3-tts-1.7b` (specs/neural-voice-synthesis.md). */
  readonly model?: "apple-speech" | "qwen3-tts-1.7b";
  /** Neural model only: an explicit style choice. */
  readonly emotion?: "neutral" | "calm" | "friendly" | "excited" | "serious";
  /** 0.25–2, relative to the voice's default rate. */
  readonly speed?: number;
  /** -12–12 semitones (specs/neural-voice-synthesis.md). */
  readonly pitch?: number;
  readonly signal?: AbortSignal;
}

export interface OrvletEngineImageProgressEvent {
  readonly phase: "loading" | "encoding" | "denoising" | "decoding";
  readonly step: number;
  readonly steps: number;
  readonly image: number;
  readonly images: number;
  readonly model?: string;
}

export interface OrvletEngineGeneratedImage {
  readonly seed: number;
  /** The PNG (b64_json). */
  readonly png?: Uint8Array;
  /** The file in the engine's images folder (url). */
  readonly path?: string;
}

export interface OrvletEngineImageResult {
  readonly model: string;
  readonly images: readonly OrvletEngineGeneratedImage[];
  readonly width: number;
  readonly height: number;
  readonly steps: number;
  readonly seconds: number;
  readonly loadSeconds?: number;
  /** The ControlNet that conditioned the images, as the engine reports it. */
  readonly control?: { readonly model: string; readonly type: "canny" | "lineart" | "depth" | "pose"; readonly scale: number };
  /** Float16 attention and feed-forward run metadata, when the request turned the option on. */
  readonly computePrecision?: EngineImageComputePrecisionUsed;
}

/** One image request (specs/orvlet-engine-images.md, "API"). */
export interface OrvletEngineImageRequest {
  readonly prompt: string;
  /** `WIDTHxHEIGHT`; absent means the model family's native size. */
  readonly size?: string;
  readonly steps?: number;
  readonly seed?: number;
  /** Explicit Images panel controls, never inferred from agent input. */
  readonly guidanceScale?: number;
  readonly loras?: readonly { readonly path: string; readonly scale: number }[];
  /** Opt-in float16 attention and feed-forward compute (specs/image-fp16-compute-row2631.md). */
  readonly computePrecision?: EngineImageComputePrecision;
  /** Also generate the first image at the default precision and report speed and pixel difference. */
  readonly comparePrecision?: boolean;
  /** 1–4 images. */
  readonly count?: number;
  /** Base64 PNG source for local image-to-image editing. */
  readonly sourcePng?: string;
  /** Base64 PNG mask for a local masked edit; requires `sourcePng`. */
  readonly maskPng?: string;
  /** Image-to-image strength in the range supported by the selected local model. */
  readonly strength?: number;
  /**
   * A ControlNet condition (specs/orvlet-engine-controlnet-row1282-v153.md): a base64 PNG the user
   * chose or a Read-approved tool path supplied; without `model` the engine picks the one compatible
   * local ControlNet for `type`.
   */
  readonly control?: {
    readonly png: string;
    readonly type: EngineImageControlType;
    readonly model?: string;
    readonly scale?: number;
  };
  /**
   * Reference images for conditioning (row 2691, specs/hdr-image-conversion.md): base64 PNGs whose
   * VAE latents are blended into the starting latent, with a weight per reference (default 1).
   */
  readonly references?: readonly { readonly png: string; readonly weight?: number }[];
  /** `b64_json` returns the PNG; `url` has the engine save it in its own images folder. */
  readonly responseFormat: "b64_json" | "url";
  readonly signal?: AbortSignal;
  /** Streamed progress (loading, encoding, each denoising step, decoding). */
  readonly onProgress?: (progress: OrvletEngineImageProgressEvent) => void;
}
