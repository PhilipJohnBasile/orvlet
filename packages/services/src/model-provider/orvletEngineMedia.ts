/* eslint-disable max-lines -- One engine media client: embeddings and speech share endpoint resolution and answer validation. */
/**
 * Embeddings and speech from this instance's Orvlet Engine, for other Orvlet features
 * (specs/orvlet-engine.md, "Embeddings" and "Voice"). The engine's loopback endpoint and token are
 * resolved for every call (a restarted engine has a new port and token), every answer is validated,
 * and a host without an engine (remote, web) fails closed.
 *
 * Main uses it with its supervisor's endpoint; a desktop Host uses it with its `OrvletEnginePort`.
 */
import { z } from "zod";
import { createSpeechCalls, type OrvletEngineSpeechCalls } from "./orvletEngineSpeech.js";
import { createSpeakerCalls, type OrvletEngineSpeakerCalls } from "./orvletEngineSpeakers.js";
import { createPromptEnhanceCalls, type OrvletEnginePromptEnhanceCalls } from "./orvletEnginePromptEnhance.js";
import { createFileMentionCalls, type OrvletEngineFileMentionCalls } from "./orvletEngineFileMentions.js";
import { timedTranscriptionRequest, type OrvletEngineTimedTranscriptionRequest, type OrvletEngineTimedTranscriptionResponse } from "./orvletEngineTimedTranscription.js";
import { ENGINE_IMAGE_MAX_PROMPT_CHARS, engineImageGuidanceSchema, engineImageLoRAsSchema } from "@orvlet/shared/engine-images";
import { ENGINE_SCENE3D_ID_PATTERN, ENGINE_SCENE3D_MAX_PROMPT_CHARS } from "@orvlet/shared/engine-scenes3d";
import { engineImageControlBody } from "./orvletEngineImageControl.js";
import { readEngineImageAnswer } from "./orvletEngineImageAnswer.js";
import {
  alignTranscriptRequest,
  type OrvletEngineTranscriptAlignmentRequest,
  type OrvletEngineTranscriptAlignmentResponse,
} from "./orvletEngineTranscriptAlignment.js";
import {
  OrvletEngineTensorIPCErrorV153,
  orvletEngineTensorIPCAvailableV153,
  requestOrvletEngineEmbeddingTensorV153,
} from "./orvletEngineTensorIPC.v153.js";
import type {
  OrvletEngineEmbeddings,
  OrvletEngineGeneratedImage,
  OrvletEngineImageProgressEvent,
  OrvletEngineImageRequest,
  OrvletEngineImageResult,
  OrvletEngineTranscript,
  OrvletEngineTranscriptionRequest,
} from "./orvletEngineMediaTypes.js";
export type {
  OrvletEngineEmbeddings,
  OrvletEngineGeneratedImage,
  OrvletEngineImageProgressEvent,
  OrvletEngineImageRequest,
  OrvletEngineImageResult,
  OrvletEngineSpeechRequest,
  OrvletEngineTranscript,
  OrvletEngineTranscriptionRequest,
} from "./orvletEngineMediaTypes.js";
export type {
  OrvletEngineAlignedWord,
  OrvletEngineTranscriptAlignment,
  OrvletEngineTranscriptAlignmentRequest,
  OrvletEngineTranscriptAlignmentResponse,
} from "./orvletEngineTranscriptAlignment.js";
export type {
  OrvletEngineTimedTranscriptionRequest,
  OrvletEngineTimedTranscriptionResponse,
  OrvletEngineTimedTranscript,
  OrvletEngineTimedWord,
} from "./orvletEngineTimedTranscription.js";
export type { OrvletEnginePromptEnhanceCalls, OrvletEnginePromptEnhanceRequest } from "./orvletEnginePromptEnhance.js";
export type { OrvletEngineFileMentionCalls, OrvletEngineFileMentionRequest } from "./orvletEngineFileMentions.js";
export type { OrvletEngineSpeakerCalls, OrvletEngineSpeakerRecording, OrvletEngineSpeakerTranscriptionRequest } from "./orvletEngineSpeakers.js";
import {
  ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES,
  ORVLET_ENGINE_TRANSCRIPTION_MODEL,
  isOrvletEngineBaseUrl,
  orvletEngineVoiceSchema,
  type OrvletEngineEndpoint,
  type OrvletEngineVoice,
} from "@orvlet/shared/orvlet-engine";

/** Media calls; speech lives in orvletEngineSpeech.ts, speakers and voiceprints in orvletEngineSpeakers.ts. */
export interface OrvletEngineMediaService extends OrvletEngineSpeechCalls, OrvletEngineSpeakerCalls, OrvletEnginePromptEnhanceCalls, OrvletEngineFileMentionCalls {
  /** The image model the engine serves (the setting, when it is on this Mac), or null. Starts the engine. */
  imageModel(options?: { signal?: AbortSignal }): Promise<string | null>;
  /** Generates images with the chosen image model (specs/orvlet-engine-images.md). */
  generateImage(request: OrvletEngineImageRequest): Promise<OrvletEngineImageResult>;
  /** Chat models the engine lists with the `3d_generation` capability. Starts the engine. */
  scene3dModels(options?: { signal?: AbortSignal }): Promise<string[]>;
  /**
   * A primitive-scene GLB from a local chat model (`POST /v1/3d/generations`, `response_format: url`;
   * specs/orvlet-engine-row567-3d-generation.md). The engine writes the file into its scenes3d folder.
   */
  generateScene3d(request: OrvletEngineScene3dRequest): Promise<OrvletEngineScene3dResult>;
  /** The embedding model the engine serves (the setting), or null when none is chosen. Starts the engine. */
  embeddingModel(): Promise<string | null>;
  /** Encodes 1–64 texts (64 KiB combined) with the chosen encoder. */
  embed(texts: readonly string[], options?: { signal?: AbortSignal }): Promise<OrvletEngineEmbeddings>;
  /**
   * Text and image vectors from the chosen CLIP image-text model, in its shared space
   * (`POST /v1/multimodal/embeddings`, specs/mlx-multimodal-embeddings-v153-row-1044.md).
   */
  multimodalEmbed(
    model: string,
    inputs: ReadonlyArray<{ type: "text"; text: string } | { type: "image"; mimeType: string; bytes: Uint8Array }>,
    options?: { signal?: AbortSignal },
  ): Promise<{ vectors: number[][]; identity: string }>;
  transcribe(request: OrvletEngineTranscriptionRequest): Promise<OrvletEngineTranscript>;
  alignTranscript(request: OrvletEngineTranscriptAlignmentRequest): Promise<OrvletEngineTranscriptAlignmentResponse>;
  /**
   * Transcribes with per-word timings, an SRT or WebVTT file, and optional speaker labels
   * (specs/transcription-timings-subtitles-row2647.md).
   */
  transcribeTimed(request: OrvletEngineTimedTranscriptionRequest): Promise<OrvletEngineTimedTranscriptionResponse>;
  listVoices(options?: { signal?: AbortSignal }): Promise<readonly OrvletEngineVoice[]>;
  getPersonalVoiceAuthorization(options?: { signal?: AbortSignal }): Promise<"notDetermined" | "denied" | "unsupported" | "authorized">;
  authorizePersonalVoice(options?: { signal?: AbortSignal }): Promise<"notDetermined" | "denied" | "unsupported" | "authorized">;
}

export interface OrvletEngineScene3dRequest {
  model: string;
  prompt: string;
  signal?: AbortSignal;
}

export interface OrvletEngineScene3dResult {
  model: string;
  created: number;
  /** The engine-chosen file name inside its scenes3d folder. */
  fileName: string;
  seconds: number | null;
}

/** Thrown for an answer the engine refused or that does not match the protocol. */
export class OrvletEngineMediaError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** The engine's error code (`unavailable_capability`, `model_not_found`, …) or `output_mismatch`. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "OrvletEngineMediaError";
  }
}

const ENGINE_UNAVAILABLE = "The Orvlet Engine runs only in the Orvlet desktop app on this Mac.";
/** Loading an encoder or transcribing ten minutes of audio can take a while. */
const REQUEST_TIMEOUT_MS = 5 * 60_000;

const modelsSchema = z.object({
  data: z.array(
    z
      .object({ id: z.string().min(1).max(2048), capabilities: z.array(z.string().max(64)).max(16).optional() })
      .passthrough(),
  ),
});
const embeddingsSchema = z.object({
  model: z.string().min(1).max(2048),
  data: z
    .array(
      z.object({
        index: z.number().int().nonnegative(),
        embedding: z.array(z.number().finite()).min(1).max(8192),
      }),
    )
    .min(1)
    .max(64),
  usage: z.object({ prompt_tokens: z.number().int().nonnegative() }).passthrough(),
  orvlet: z
    .object({ embedding_identity: z.string().min(1).max(2048).regex(/^\P{Cc}+$/u).optional() })
    .passthrough()
    .optional(),
});
const transcriptSchema = z.object({
  text: z.string().max(1_000_000),
  duration: z.number().finite().nonnegative(),
  language: z.string().max(64),
});
/** A model load plus a constrained scene layout; the engine bounds the scene to 24 objects. */
const SCENE3D_TIMEOUT_MS = 10 * 60_000;
const scene3dAnswerSchema = z
  .object({
    created: z.number().int().nonnegative(),
    model: z.string().min(1).max(2048),
    format: z.literal("glb"),
    data: z.array(z.object({ url: z.string().max(4096).optional(), path: z.string().min(1).max(4096) }).passthrough()).length(1),
    timings: z.object({ generation_seconds: z.number().finite().nonnegative().optional() }).passthrough().optional(),
  })
  .passthrough();
const voicesSchema = z.object({ data: z.array(orvletEngineVoiceSchema).max(2_000) });
const personalVoiceAuthSchema = z.object({
  authorization: z.enum(["notDetermined", "denied", "unsupported", "authorized"]),
});
/** A model load plus four images of 50 steps at 2048×2048 can take many minutes. */
const IMAGE_TIMEOUT_MS = 30 * 60_000;
const imageProgressSchema = z
  .object({
    phase: z.enum(["encoding", "denoising", "decoding"]),
    step: z.number().int().nonnegative(),
    steps: z.number().int().nonnegative(),
    image_index: z.number().int().positive(),
    images: z.number().int().positive(),
  })
  .passthrough();
const imageStreamErrorSchema = z
  .object({
    error: z
      .object({ message: z.string().max(8192), status: z.number().int().optional(), code: z.string().max(128).optional().catch(undefined) })
      .passthrough(),
  })
  .passthrough();

/** Splits a server-sent event stream into `{event, data}` frames. */
async function* serverSentEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let event = "message";
        const data: string[] = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (data.length > 0) yield { event, data: data.join("\n") };
        boundary = buffer.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

const multimodalEmbeddingsSchema = z
  .object({
    model: z.string().max(512),
    data: z
      .array(
        z
          .object({ id: z.string().max(64), embedding: z.array(z.number().finite()).min(1).max(8192), identity: z.string().max(2048).optional() })
          .passthrough(),
      )
      .max(64),
  })
  .passthrough();

const errorSchema = z
  .object({ error: z.object({ message: z.string().max(8192), code: z.string().max(128).optional().catch(undefined) }).passthrough() })
  .passthrough();

export function createOrvletEngineMediaService(options: {
  /** The engine's endpoint and token (starts it when needed); absent on hosts without an engine. */
  endpoint?: () => Promise<OrvletEngineEndpoint>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /**
   * Embed over the engine's shared-memory tensor ring when the current engine has one
   * (specs/orvlet-engine-tensor-ipc-row-1191.md); `/v1/embeddings` otherwise.
   */
  tensorTransport?: boolean;
  /** The directory that holds tensor ring directories (tests); `/tmp` by default. */
  tensorRingRoot?: string;
}): OrvletEngineMediaService {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  const call = async (
    path: string,
    init: { method?: string; body?: string | FormData; contentType?: string; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<Response> => {
    if (!options.endpoint) throw new OrvletEngineMediaError(ENGINE_UNAVAILABLE);
    const endpoint = await options.endpoint();
    // The Host only ever hands out this Mac's loopback; anything else is refused before sending.
    if (!isOrvletEngineBaseUrl(endpoint.baseUrl)) throw new OrvletEngineMediaError("The Orvlet Engine endpoint is not a loopback address.");
    const timeout = AbortSignal.timeout(init.timeoutMs ?? timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const response = await fetchImpl(`${endpoint.baseUrl}${path}`, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        ...(init.contentType ? { "Content-Type": init.contentType } : {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal,
      redirect: "error",
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let message = `The Orvlet Engine answered ${response.status}.`;
      let code: string | undefined;
      try {
        const parsed = errorSchema.safeParse(JSON.parse(text));
        if (parsed.success) {
          message = parsed.data.error.message;
          code = parsed.data.error.code;
        }
      } catch {
        // Not JSON: keep the status message.
      }
      throw new OrvletEngineMediaError(message, response.status, code);
    }
    return response;
  };

  const json = async <T>(response: Response, schema: z.ZodType<T>, what: string): Promise<T> => {
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw new OrvletEngineMediaError(`The Orvlet Engine returned ${what} Orvlet cannot read.`);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new OrvletEngineMediaError(`The Orvlet Engine returned ${what} Orvlet cannot read.`);
    return parsed.data;
  };

  const embeddingModel = async (signal?: AbortSignal): Promise<string | null> => {
    const models = await json(await call("/models", signal ? { signal } : {}), modelsSchema, "a model list");
    return models.data.find((model) => model.capabilities?.includes("embeddings"))?.id ?? null;
  };

  const toImageResult = (value: unknown, request: OrvletEngineImageRequest): OrvletEngineImageResult =>
    readEngineImageAnswer(value, request, (message, code) => new OrvletEngineMediaError(message, undefined, code));

  return {
    async imageModel(modelOptions) {
      const models = await json(await call("/models", modelOptions?.signal ? { signal: modelOptions.signal } : {}), modelsSchema, "a model list");
      return models.data.find((model) => model.capabilities?.includes("images"))?.id ?? null;
    },
    async generateImage(request) {
      const prompt = request.prompt.trim();
      if (!prompt || [...prompt].length > ENGINE_IMAGE_MAX_PROMPT_CHARS) {
        throw new OrvletEngineMediaError(`An image prompt takes 1–${ENGINE_IMAGE_MAX_PROMPT_CHARS} characters.`);
      }
      const guidance = engineImageGuidanceSchema.optional().safeParse(request.guidanceScale);
      const loras = engineImageLoRAsSchema.optional().safeParse(request.loras);
      if (!guidance.success || !loras.success)
        throw new OrvletEngineMediaError("Invalid guidance or local image LoRA selection.");
      const control = engineImageControlBody(request.control, request.sourcePng !== undefined);
      if (control === "invalid")
        throw new OrvletEngineMediaError("Invalid ControlNet condition (a control image cannot be combined with an edit).");
      const stream = request.onProgress !== undefined;
      const response = await call("/images/generations", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({
          prompt,
          response_format: request.responseFormat,
          ...(request.size ? { size: request.size } : {}),
          ...(request.steps !== undefined ? { steps: request.steps } : {}),
          ...(request.seed !== undefined ? { seed: request.seed } : {}),
          ...(guidance.data !== undefined ? { guidance_scale: guidance.data } : {}),
          ...(loras.data !== undefined ? { loras: loras.data } : {}),
          ...(request.computePrecision === "float16_attention_ffn" ? { compute_precision: request.computePrecision } : {}),
          ...(request.computePrecision === "float16_attention_ffn" && request.comparePrecision ? { compare_precision: true } : {}),
          ...(request.count !== undefined ? { n: request.count } : {}),
          ...(request.sourcePng !== undefined ? { image: request.sourcePng } : {}),
          ...(request.maskPng !== undefined ? { mask: request.maskPng } : {}),
          ...(request.strength !== undefined ? { strength: request.strength } : {}),
          ...(control ? { control } : {}),
          ...(request.references?.length
            ? { references: request.references.map((reference) => ({ image: reference.png, ...(reference.weight !== undefined ? { weight: reference.weight } : {}) })) }
            : {}),
          ...(stream ? { stream: true } : {}),
        }),
        timeoutMs: IMAGE_TIMEOUT_MS,
        ...(request.signal ? { signal: request.signal } : {}),
      });
      if (!stream) return toImageResult(await json(response, z.unknown(), "an image answer"), request);
      if (!response.body) throw new OrvletEngineMediaError("The Orvlet Engine closed the image stream.");
      for await (const frame of serverSentEvents(response.body)) {
        let payload: unknown;
        try {
          payload = JSON.parse(frame.data);
        } catch {
          throw new OrvletEngineMediaError("The Orvlet Engine sent an image event Orvlet cannot read.");
        }
        if (frame.event === "image_generation.loading") {
          const model = z.object({ model: z.string().max(2048) }).passthrough().safeParse(payload);
          request.onProgress?.({ phase: "loading", step: 0, steps: 0, image: 1, images: 1, ...(model.success ? { model: model.data.model } : {}) });
        } else if (frame.event === "image_generation.progress") {
          const progress = imageProgressSchema.safeParse(payload);
          if (progress.success) {
            request.onProgress?.({
              phase: progress.data.phase,
              step: progress.data.step,
              steps: progress.data.steps,
              image: progress.data.image_index,
              images: progress.data.images,
            });
          }
        } else if (frame.event === "image_generation.completed") {
          return toImageResult(payload, request);
        } else if (frame.event === "error") {
          const failure = imageStreamErrorSchema.safeParse(payload);
          throw new OrvletEngineMediaError(
            failure.success ? failure.data.error.message : "The Orvlet Engine could not generate the image.",
            failure.success ? failure.data.error.status : undefined,
            failure.success ? failure.data.error.code : undefined,
          );
        }
      }
      throw new OrvletEngineMediaError("The Orvlet Engine closed the image stream before the image was ready.");
    },
    async scene3dModels(modelOptions) {
      const models = await json(await call("/models", modelOptions?.signal ? { signal: modelOptions.signal } : {}), modelsSchema, "a model list");
      return models.data.filter((model) => model.capabilities?.includes("3d_generation")).map((model) => model.id);
    },
    async generateScene3d(request) {
      const model = request.model.trim();
      const prompt = request.prompt.trim();
      if (!model || model.length > 256) throw new OrvletEngineMediaError("Choose a local chat model for the 3D scene.");
      if (!prompt || [...prompt].length > ENGINE_SCENE3D_MAX_PROMPT_CHARS) {
        throw new OrvletEngineMediaError(`A 3D scene prompt takes 1–${ENGINE_SCENE3D_MAX_PROMPT_CHARS} characters.`);
      }
      const response = await call("/3d/generations", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ model, prompt, response_format: "url" }),
        timeoutMs: SCENE3D_TIMEOUT_MS,
        ...(request.signal ? { signal: request.signal } : {}),
      });
      const answer = await json(response, scene3dAnswerSchema, "a 3D scene answer");
      // Only the engine-chosen name is kept; Main resolves it inside the folder it knows.
      const fileName = answer.data[0]!.path.split("/").pop() ?? "";
      if (!ENGINE_SCENE3D_ID_PATTERN.test(fileName)) {
        throw new OrvletEngineMediaError("The Orvlet Engine saved the scene under a name Orvlet does not recognize.", undefined, "output_mismatch");
      }
      return { model: answer.model, created: answer.created, fileName, seconds: answer.timings?.generation_seconds ?? null };
    },
    embeddingModel: () => embeddingModel(),
    async multimodalEmbed(model, inputs, embedOptions) {
      if (inputs.length === 0 || inputs.length > 64) throw new OrvletEngineMediaError("Embed 1–64 inputs at a time.");
      const body = {
        model,
        input: inputs.map((input, index) =>
          input.type === "text"
            ? { id: `i${index}`, type: "text", content: input.text }
            : { id: `i${index}`, type: "image", content: `data:${input.mimeType};base64,${Buffer.from(input.bytes).toString("base64")}` },
        ),
      };
      const answer = await json(
        await call("/multimodal/embeddings", { method: "POST", body: JSON.stringify(body), contentType: "application/json", ...(embedOptions?.signal ? { signal: embedOptions.signal } : {}) }),
        multimodalEmbeddingsSchema,
        "multimodal embeddings",
      );
      if (answer.model !== model || answer.data.length !== inputs.length) {
        throw new OrvletEngineMediaError("The Orvlet Engine answered with embeddings that do not match the request.", undefined, "output_mismatch");
      }
      const byId = new Map(answer.data.map((item) => [item.id, item]));
      const vectors = inputs.map((_input, index) => byId.get(`i${index}`)?.embedding);
      if (vectors.some((vector) => !vector) || new Set(vectors.map((vector) => vector!.length)).size !== 1) {
        throw new OrvletEngineMediaError("The Orvlet Engine answered with embeddings that do not match the request.", undefined, "output_mismatch");
      }
      return { vectors: vectors as number[][], identity: answer.data[0]?.identity ?? model };
    },
    async embed(texts, embedOptions) {
      if (texts.length === 0 || texts.length > 64) throw new OrvletEngineMediaError("Embed 1–64 texts at a time.");
      const model = await embeddingModel(embedOptions?.signal);
      if (!model) {
        throw new OrvletEngineMediaError(
          "No embedding model is chosen, or it is no longer on this Mac. Choose one in Settings → Model library → Use for embeddings.",
        );
      }
      if (options.tensorTransport && options.endpoint) {
        const endpoint = await options.endpoint();
        const ringOptions = { timeoutMs, ...(options.tensorRingRoot ? { root: options.tensorRingRoot } : {}) };
        // Only an engine without a ring uses HTTP; a ring request that fails is not retried.
        if (isOrvletEngineBaseUrl(endpoint.baseUrl) && (await orvletEngineTensorIPCAvailableV153(endpoint, ringOptions))) {
          try {
            return await requestOrvletEngineEmbeddingTensorV153(
              endpoint,
              { model, texts, ...(embedOptions?.signal ? { signal: embedOptions.signal } : {}) },
              ringOptions,
            );
          } catch (error) {
            if (error instanceof OrvletEngineTensorIPCErrorV153) throw new OrvletEngineMediaError(error.message);
            throw error;
          }
        }
      }
      const response = await call("/embeddings", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ model, input: texts, encoding_format: "float" }),
        ...(embedOptions?.signal ? { signal: embedOptions.signal } : {}),
      });
      const result = await json(response, embeddingsSchema, "embeddings");
      const ordered = [...result.data].sort((a, b) => a.index - b.index);
      const dimensions = ordered[0]?.embedding.length ?? 0;
      if (
        ordered.length !== texts.length ||
        ordered.some((entry, index) => entry.index !== index || entry.embedding.length !== dimensions)
      ) {
        throw new OrvletEngineMediaError("The Orvlet Engine returned embeddings that do not match the request.");
      }
      return {
        model: result.model,
        vectors: ordered.map((entry) => Float32Array.from(entry.embedding)),
        dimensions,
        promptTokens: result.usage.prompt_tokens,
        ...(result.orvlet?.embedding_identity ? { identity: result.orvlet.embedding_identity } : {}),
      };
    },
    async transcribe(request) {
      if (request.audio.byteLength === 0 || request.audio.byteLength > ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES) {
        throw new OrvletEngineMediaError("Transcription accepts audio files up to 25 MiB.");
      }
      const form = new FormData();
      form.append("model", request.whisperModelPath ?? ORVLET_ENGINE_TRANSCRIPTION_MODEL);
      form.append("response_format", "verbose_json");
      if (request.language) form.append("language", request.language);
      // A copy into a plain ArrayBuffer: Blob parts must not be views of a shared buffer.
      form.append("file", new Blob([request.audio.slice()]), request.fileName);
      const response = await call("/audio/transcriptions", {
        method: "POST",
        body: form,
        ...(request.signal ? { signal: request.signal } : {}),
      });
      const result = await json(response, transcriptSchema, "a transcript");
      return { text: result.text, durationSeconds: result.duration, language: result.language };
    },
    transcribeTimed: (request) => timedTranscriptionRequest(request, call, (message) => new OrvletEngineMediaError(message)),
    alignTranscript: (request) => alignTranscriptRequest(
      request,
      call,
      (message) => new OrvletEngineMediaError(message),
    ),
    async listVoices(listOptions) {
      const response = await call("/audio/voices", listOptions?.signal ? { signal: listOptions.signal } : {});
      return (await json(response, voicesSchema, "a voice list")).data;
    },
    async getPersonalVoiceAuthorization(authOptions) {
      const response = await call("/audio/personal-voice/status", authOptions?.signal ? { signal: authOptions.signal } : {});
      return (await json(response, personalVoiceAuthSchema, "personal voice authorization status")).authorization;
    },
    async authorizePersonalVoice(authOptions) {
      const response = await call("/audio/personal-voice/authorize", {
        method: "POST",
        ...(authOptions?.signal ? { signal: authOptions.signal } : {}),
      });
      return (await json(response, personalVoiceAuthSchema, "personal voice authorization")).authorization;
    },
    ...createSpeechCalls(call, (message) => new OrvletEngineMediaError(message)),
    ...createSpeakerCalls(call, (message) => new OrvletEngineMediaError(message)),
    ...createPromptEnhanceCalls(call, (message) => new OrvletEngineMediaError(message)),
    ...createFileMentionCalls(call, (message) => new OrvletEngineMediaError(message)),
  };
}
