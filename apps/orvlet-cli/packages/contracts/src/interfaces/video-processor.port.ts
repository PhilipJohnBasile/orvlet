import type { TraceContext } from "../tracing/tracer.js";

export interface VideoInspection {
  revision: string;
  durationSeconds: number;
  hasAudio: boolean;
}

export interface VideoSection {
  startSeconds: number;
  endSeconds: number;
  video: Uint8Array;
  transcript?: { startSeconds: number; endSeconds: number; text: string; error?: string };
}

/** Bounded native media decoding; task state and model inference belong to the caller. */
export interface VideoProcessorPort {
  inspect(request: { filePath: string; trace: TraceContext }, options?: { signal?: AbortSignal }): Promise<VideoInspection>;
  readSection(request: {
    filePath: string;
    revision: string;
    startSeconds: number;
    durationSeconds: number;
    audioSeconds: number;
    trace: TraceContext;
  }, options?: { signal?: AbortSignal }): Promise<VideoSection>;
}
