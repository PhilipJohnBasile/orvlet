// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Sub-100ms cache-aware streaming edge ASR session (row #3276, specs/omni-speech-and-streaming-asr.md):
// Stateful single-owner incremental 16 kHz mono PCM16 feeder guaranteeing serialized operations,
// post-acknowledge cursor advancement, and real backend telemetry.

import {
  STREAMING_EDGE_ASR_BYTES_PER_SAMPLE,
  STREAMING_EDGE_ASR_MAX_LATENCY_MS,
  STREAMING_EDGE_ASR_MIN_LATENCY_MS,
  STREAMING_EDGE_ASR_MODELS,
  STREAMING_EDGE_ASR_MODEL_IDS,
  STREAMING_EDGE_ASR_SAMPLE_RATE,
  discoverStreamingEdgeAsrModels,
  isStreamingEdgeAsrModelId,
  streamingEdgeAsrModelSpec,
  validateStreamingChunkLatencyMs,
  type ChunkLatencyValidation,
  type DiscoveredStreamingEdgeAsrCheckpoint,
  type StreamingAsrEngineAdapter,
  type StreamingAsrStepRequest,
  type StreamingAsrStepResult,
  type StreamingEdgeAsrArchitecture,
  type StreamingEdgeAsrDiscoveryConfig,
  type StreamingEdgeAsrModelId,
  type StreamingEdgeAsrModelSpec,
  type StreamingWeightRepresentation,
} from "./streamingEdgeAsrCatalog.js";
import {
  buildOfflineStreamingAsrEnv,
  createStreamingEdgeAsrWorkerEngine,
  resolveStreamingAsrWorkerRuntime,
  type StreamingAsrWorkerCacheState,
  type StreamingAsrWorkerRuntime,
} from "./streamingEdgeAsrWorker.js";

export {
  STREAMING_EDGE_ASR_BYTES_PER_SAMPLE,
  STREAMING_EDGE_ASR_MAX_LATENCY_MS,
  STREAMING_EDGE_ASR_MIN_LATENCY_MS,
  STREAMING_EDGE_ASR_MODELS,
  STREAMING_EDGE_ASR_MODEL_IDS,
  STREAMING_EDGE_ASR_SAMPLE_RATE,
  buildOfflineStreamingAsrEnv,
  createStreamingEdgeAsrWorkerEngine,
  discoverStreamingEdgeAsrModels,
  isStreamingEdgeAsrModelId,
  resolveStreamingAsrWorkerRuntime,
  streamingEdgeAsrModelSpec,
  validateStreamingChunkLatencyMs,
  type ChunkLatencyValidation,
  type DiscoveredStreamingEdgeAsrCheckpoint,
  type StreamingAsrWorkerCacheState,
  type StreamingAsrWorkerRuntime,
  type StreamingEdgeAsrArchitecture,
  type StreamingEdgeAsrDiscoveryConfig,
  type StreamingEdgeAsrModelId,
  type StreamingEdgeAsrModelSpec,
  type StreamingWeightRepresentation,
};

export interface StreamingAsrDispatchedSpan {
  readonly sequence: number;
  readonly startSample: number;
  readonly endSample: number;
  readonly startByte: number;
  readonly endByte: number;
  readonly byteLength: number;
  readonly isFinal: boolean;
}

export type { StreamingAsrEngineAdapter, StreamingAsrStepRequest, StreamingAsrStepResult };

export type StreamingAsrEvent =
  | {
      readonly type: "partial";
      readonly sequence: number;
      readonly text: string;
      readonly audioEndMs: number;
      readonly emittedAtMs: number;
      readonly timeToFirstPartialMs: number;
    }
  | { readonly type: "final"; readonly text: string; readonly audioEndMs: number; readonly emittedAtMs: number }
  | { readonly type: "closed"; readonly reason: "finalized" | "cancelled" | "failed" };

export interface StreamingEdgeAsrTelemetry {
  readonly modelId: StreamingEdgeAsrModelId;
  readonly chunkLatencyMs: number;
  readonly chunkSamples: number;
  readonly chunkBytes: number;
  readonly chunkCount: number;
  readonly totalSubmittedBytes: number;
  readonly cacheCursorSamples: number;
  readonly cacheCursorBytes: number;
  readonly totalAudioMs: number;
  readonly reprocessedBytes: number;
  readonly processedSamples: number;
  readonly cacheFramesReused: number;
  readonly firstAudioFedAtMs: number | null;
  readonly firstPartialAtMs: number | null;
  readonly timeToFirstPartialMs: number | null;
  readonly dispatchedSpans: readonly StreamingAsrDispatchedSpan[];
}

export interface StreamingEdgeAsrSession {
  feedPcm16(pcm16Bytes: Uint8Array): Promise<readonly StreamingAsrEvent[]>;
  flushAndFinalize(): Promise<{ readonly text: string; readonly partials: readonly string[]; readonly telemetry: StreamingEdgeAsrTelemetry }>;
  cancel(): Promise<void>;
  telemetry(): StreamingEdgeAsrTelemetry;
}

export type CreateStreamingEdgeAsrResult =
  | { readonly ok: true; readonly checkpoint: DiscoveredStreamingEdgeAsrCheckpoint; readonly session: StreamingEdgeAsrSession }
  | {
      readonly ok: false;
      readonly code: "model-missing" | "missing-dependency" | "invalid-chunk-latency" | "cancelled";
      readonly message: string;
      readonly supportedLatenciesMs?: readonly number[];
    };

/** Creates a stateful incremental cache-aware streaming ASR session (16 kHz mono PCM16). */
export async function createStreamingEdgeAsrSession<TCacheState = StreamingAsrWorkerCacheState>(options: {
  readonly modelId: StreamingEdgeAsrModelId;
  readonly chunkLatencyMs?: number;
  readonly language?: string;
  readonly discovery: StreamingEdgeAsrDiscoveryConfig;
  readonly dataRoot: string;
  readonly engine?: StreamingAsrEngineAdapter<TCacheState> | null;
  readonly pythonPath?: string;
  readonly workerScriptPath?: string;
  readonly onEvent?: (event: StreamingAsrEvent) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly nowMs?: () => number;
}): Promise<CreateStreamingEdgeAsrResult> {
  if (options.signal?.aborted) return { ok: false, code: "cancelled", message: "Streaming ASR session was cancelled." };
  const spec = streamingEdgeAsrModelSpec(options.modelId)!;
  const latency = validateStreamingChunkLatencyMs(options.modelId, options.chunkLatencyMs ?? spec.defaultChunkLatencyMs);
  if (!latency.ok) return latency;

  const env = options.env ?? process.env;
  const { models } = await discoverStreamingEdgeAsrModels(options.discovery, options.dataRoot, env);
  const checkpoint = models.find((entry) => entry.modelId === options.modelId);
  if (!checkpoint || !checkpoint.installed || !checkpoint.modelDir) {
    return { ok: false, code: "model-missing", message: `model-missing: place ${spec.repository} locally before streaming.` };
  }

  let engine: StreamingAsrEngineAdapter<TCacheState> | null = options.engine ?? null;
  let usingDefaultWorker = false;
  if (options.engine === undefined) {
    const runtime = await resolveStreamingAsrWorkerRuntime({
      dataRoot: options.dataRoot,
      env,
      pythonPath: options.pythonPath,
      workerScriptPath: options.workerScriptPath,
    });
    if (runtime) {
      engine = createStreamingEdgeAsrWorkerEngine(runtime) as unknown as StreamingAsrEngineAdapter<TCacheState>;
      usingDefaultWorker = true;
    }
  }
  if (!engine) {
    return {
      ok: false,
      code: "missing-dependency",
      message: `missing-dependency: no local cache-aware streaming ASR runtime is configured for ${spec.name}.`,
    };
  }

  const modelDir = checkpoint.modelDir;
  const nowMs = options.nowMs ?? (() => performance.now());
  let cacheState: TCacheState;
  try {
    cacheState = await engine.init({
      modelId: options.modelId,
      modelDir,
      chunkLatencyMs: latency.chunkLatencyMs,
      sampleRate: STREAMING_EDGE_ASR_SAMPLE_RATE,
      ...(options.language ? { language: options.language } : {}),
    });
  } catch (error) {
    if (options.signal?.aborted) {
      return { ok: false, code: "cancelled", message: "Streaming ASR session was cancelled." };
    }
    if (usingDefaultWorker) {
      return {
        ok: false,
        code: "missing-dependency",
        message: `missing-dependency: local streaming ASR worker failed to initialize for ${spec.name}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    throw error;
  }

  const abortController = new AbortController();
  const onParentAbort = () => abortController.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onParentAbort, { once: true });

  let pending = new Uint8Array(0);
  let cacheCursorSamples = 0;
  let totalSubmittedBytes = 0;
  let sequence = 0;
  let reprocessedBytes = 0;
  let processedSamples = 0;
  let cacheFramesReused = 0;
  let firstAudioFedAtMs: number | null = null;
  let firstPartialAtMs: number | null = null;
  let latestText = "";
  let closed = false;
  let failedError: Error | null = null;
  let disposed = false;
  let opChain: Promise<void> = Promise.resolve();
  const partials: string[] = [];
  const dispatchedSpans: StreamingAsrDispatchedSpan[] = [];

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = opChain.then(fn, fn);
    opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const disposeOnce = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    options.signal?.removeEventListener("abort", onParentAbort);
    await Promise.resolve(engine.dispose?.(cacheState)).catch(() => undefined);
  };

  const emit = (event: StreamingAsrEvent, bucket: StreamingAsrEvent[]): void => {
    bucket.push(event);
    options.onEvent?.(event);
  };

  const dispatchSlice = async (slice: Uint8Array, isFinal: boolean, bucket: StreamingAsrEvent[]): Promise<void> => {
    const nextSequence = sequence + 1;
    const startSample = cacheCursorSamples;
    const sampleCount = slice.byteLength / STREAMING_EDGE_ASR_BYTES_PER_SAMPLE;
    const endSample = startSample + sampleCount;

    let stepResult: StreamingAsrStepResult<TCacheState>;
    try {
      stepResult = await engine.step(
        {
          modelId: options.modelId,
          modelDir,
          chunkLatencyMs: latency.chunkLatencyMs,
          ...(options.language ? { language: options.language } : {}),
          sequence: nextSequence,
          startSample,
          endSample,
          pcm16Chunk: slice,
          isFinal,
          cacheState,
        },
        abortController.signal,
      );
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      failedError = err;
      closed = true;
      await disposeOnce();
      options.onEvent?.({ type: "closed", reason: abortController.signal.aborted ? "cancelled" : "failed" });
      throw err;
    }

    if (abortController.signal.aborted || closed) {
      throw new Error("Streaming ASR session is closed.");
    }

    // Commit cursor, span, and telemetry ONLY after engine.step(...) succeeds.
    sequence = nextSequence;
    cacheCursorSamples = endSample;
    cacheState = stepResult.nextCacheState;
    reprocessedBytes += Math.max(0, stepResult.reprocessedBytes ?? 0);
    processedSamples += Math.max(0, stepResult.processedSamples ?? sampleCount);
    cacheFramesReused += Math.max(0, stepResult.cacheFramesReused ?? 0);
    dispatchedSpans.push({
      sequence: nextSequence,
      startSample,
      endSample,
      startByte: startSample * STREAMING_EDGE_ASR_BYTES_PER_SAMPLE,
      endByte: endSample * STREAMING_EDGE_ASR_BYTES_PER_SAMPLE,
      byteLength: slice.byteLength,
      isFinal,
    });

    const emittedAtMs = nowMs();
    const audioEndMs = Number(((endSample / STREAMING_EDGE_ASR_SAMPLE_RATE) * 1_000).toFixed(2));
    if (stepResult.partialText && stepResult.partialText.trim().length > 0) {
      if (firstPartialAtMs === null) firstPartialAtMs = emittedAtMs;
      latestText = stepResult.partialText;
      partials.push(stepResult.partialText);
      emit(
        {
          type: "partial",
          sequence: nextSequence,
          text: stepResult.partialText,
          audioEndMs,
          emittedAtMs,
          timeToFirstPartialMs: Number((firstPartialAtMs - (firstAudioFedAtMs ?? emittedAtMs)).toFixed(3)),
        },
        bucket,
      );
    }
    if (stepResult.finalizedText !== undefined) latestText = stepResult.finalizedText;
  };

  const snapshotTelemetry = (): StreamingEdgeAsrTelemetry => ({
    modelId: options.modelId,
    chunkLatencyMs: latency.chunkLatencyMs,
    chunkSamples: latency.chunkSamples,
    chunkBytes: latency.chunkBytes,
    chunkCount: dispatchedSpans.length,
    totalSubmittedBytes,
    cacheCursorSamples,
    cacheCursorBytes: cacheCursorSamples * STREAMING_EDGE_ASR_BYTES_PER_SAMPLE,
    totalAudioMs: Number(((cacheCursorSamples / STREAMING_EDGE_ASR_SAMPLE_RATE) * 1_000).toFixed(2)),
    reprocessedBytes,
    processedSamples,
    cacheFramesReused,
    firstAudioFedAtMs,
    firstPartialAtMs,
    timeToFirstPartialMs:
      firstAudioFedAtMs !== null && firstPartialAtMs !== null ? Number((firstPartialAtMs - firstAudioFedAtMs).toFixed(3)) : null,
    dispatchedSpans: [...dispatchedSpans],
  });

  const session: StreamingEdgeAsrSession = {
    feedPcm16(pcm16Bytes) {
      if (pcm16Bytes.byteLength === 0 || pcm16Bytes.byteLength % STREAMING_EDGE_ASR_BYTES_PER_SAMPLE !== 0) {
        return Promise.reject(new Error("invalid-pcm-frame: PCM16 frames must be non-empty with an even byte length."));
      }
      const copy = new Uint8Array(pcm16Bytes);
      return runSerialized(async () => {
        if (failedError) throw failedError;
        if (closed || abortController.signal.aborted) throw new Error("Streaming ASR session is closed.");
        if (firstAudioFedAtMs === null) firstAudioFedAtMs = nowMs();

        const merged = new Uint8Array(pending.byteLength + copy.byteLength);
        merged.set(pending, 0);
        merged.set(copy, pending.byteLength);

        const events: StreamingAsrEvent[] = [];
        let offset = 0;
        let committedBytes = 0;
        while (offset + latency.chunkBytes <= merged.byteLength) {
          const chunk = merged.slice(offset, offset + latency.chunkBytes);
          await dispatchSlice(chunk, false, events);
          const newlyCommitted = Math.max(0, offset + latency.chunkBytes - pending.byteLength);
          if (newlyCommitted > committedBytes) committedBytes = newlyCommitted;
          offset += latency.chunkBytes;
          pending = merged.slice(offset);
        }
        if (offset === 0) {
          pending = merged;
        }
        totalSubmittedBytes += copy.byteLength;
        return events;
      });
    },

    flushAndFinalize() {
      return runSerialized(async () => {
        if (failedError) throw failedError;
        if (closed || abortController.signal.aborted) throw new Error("Streaming ASR session is already closed.");
        const events: StreamingAsrEvent[] = [];
        const tail = pending;
        await dispatchSlice(tail, true, events);
        pending = new Uint8Array(0);
        closed = true;
        const emittedAtMs = nowMs();
        emit({ type: "final", text: latestText, audioEndMs: snapshotTelemetry().totalAudioMs, emittedAtMs }, events);
        emit({ type: "closed", reason: "finalized" }, events);
        await disposeOnce();
        return { text: latestText, partials: [...partials], telemetry: snapshotTelemetry() };
      });
    },

    cancel() {
      abortController.abort(new Error("Streaming ASR session was cancelled."));
      return runSerialized(async () => {
        if (closed) {
          await disposeOnce();
          return;
        }
        closed = true;
        pending = new Uint8Array(0);
        options.onEvent?.({ type: "closed", reason: "cancelled" });
        await disposeOnce();
      });
    },

    telemetry: snapshotTelemetry,
  };

  return { ok: true, checkpoint, session };
}
