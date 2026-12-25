// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Catalog, chunk-latency validation, and read-only local discovery for cache-aware streaming
// edge ASR checkpoints (row #3276, specs/omni-speech-and-streaming-asr.md). Async I/O only.

import { readdir, readFile, stat } from "node:fs/promises";
import { totalmem } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { estimateModelFit, type ModelFitEstimate, type OpenSpeechLicenseInfo } from "@orvlet/shared";

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;
const TEXT_LIMIT = 65_536;
const WEIGHT_EXTENSIONS = [".safetensors", ".nemo", ".gguf", ".bin", ".pt"] as const;

export type StreamingWeightRepresentation = "safetensors" | "nemo" | "gguf" | "bin" | "pt";

export interface StreamingAsrStepRequest<TCacheState> {
  readonly modelId: StreamingEdgeAsrModelId;
  readonly modelDir: string;
  readonly chunkLatencyMs: number;
  readonly language?: string;
  readonly sequence: number;
  readonly startSample: number;
  readonly endSample: number;
  readonly pcm16Chunk: Uint8Array;
  readonly isFinal: boolean;
  readonly cacheState: TCacheState;
}

export interface StreamingAsrStepResult<TCacheState> {
  readonly nextCacheState: TCacheState;
  readonly partialText?: string;
  readonly finalizedText?: string;
  readonly isEndpoint?: boolean;
  readonly reprocessedBytes?: number;
  readonly processedSamples?: number;
  readonly cacheFramesReused?: number;
}

export interface StreamingAsrEngineAdapter<TCacheState> {
  init(input: {
    readonly modelId: StreamingEdgeAsrModelId;
    readonly modelDir: string;
    readonly chunkLatencyMs: number;
    readonly sampleRate: typeof STREAMING_EDGE_ASR_SAMPLE_RATE;
    readonly language?: string;
  }): Promise<TCacheState>;
  step(request: StreamingAsrStepRequest<TCacheState>, signal?: AbortSignal): Promise<StreamingAsrStepResult<TCacheState>>;
  dispose?(cacheState: TCacheState): Promise<void> | void;
}

export const STREAMING_EDGE_ASR_SAMPLE_RATE = 16_000 as const;
export const STREAMING_EDGE_ASR_BYTES_PER_SAMPLE = 2 as const;
export const STREAMING_EDGE_ASR_MIN_LATENCY_MS = 80;
export const STREAMING_EDGE_ASR_MAX_LATENCY_MS = 1_120;

export const STREAMING_EDGE_ASR_MODEL_IDS = [
  "moonshine-streaming-tiny",
  "moonshine-streaming-small",
  "moonshine-streaming-medium",
  "nemotron-3.5-asr-streaming-0.6b",
] as const;
export type StreamingEdgeAsrModelId = (typeof STREAMING_EDGE_ASR_MODEL_IDS)[number];
export type StreamingEdgeAsrArchitecture = "moonshine_streaming" | "nemotron_fastconformer_cache_aware";

const MOONSHINE_LATENCIES_MS = [80, 160, 240, 320, 480, 640, 800, 960, 1_120] as const;
const NEMOTRON_LATENCIES_MS = [80, 160, 320, 560, 1_120] as const;

const MIT_STREAMING_LICENSE: OpenSpeechLicenseInfo = {
  id: "mit",
  name: "MIT (verify on-disk LICENSE for non-English weights)",
  category: "permissive",
  requiresAcceptance: false,
  link: "https://opensource.org/licenses/MIT",
  summary: "Permissive MIT license for Moonshine Streaming English weights; review on-disk LICENSE for multilingual variants.",
};

const OPENMDW_1_1_LICENSE: OpenSpeechLicenseInfo = {
  id: "openmdw-1.1",
  name: "OpenMDW-1.1",
  category: "permissive",
  requiresAcceptance: false,
  link: "https://openmdw.ai/license/1-1/",
  summary: "OpenMDW-1.1 license for NVIDIA Nemotron-3.5-ASR-Streaming-0.6B permitting local commercial and non-commercial use with attribution.",
};

export interface StreamingEdgeAsrModelSpec {
  readonly modelId: StreamingEdgeAsrModelId;
  readonly name: string;
  readonly repository: string;
  readonly folderSlugs: readonly string[];
  readonly architecture: StreamingEdgeAsrArchitecture;
  readonly defaultChunkLatencyMs: number;
  readonly supportedChunkLatenciesMs: readonly number[];
  readonly approxWeightsBytes: number;
  readonly runtimeOverheadBytes: number;
  readonly license: OpenSpeechLicenseInfo;
  readonly summary: string;
}

export const STREAMING_EDGE_ASR_MODELS: readonly StreamingEdgeAsrModelSpec[] = [
  {
    modelId: "moonshine-streaming-tiny",
    name: "Moonshine Streaming Tiny",
    repository: "moonshine-ai/moonshine-streaming-tiny",
    folderSlugs: ["moonshine-ai--moonshine-streaming-tiny", "moonshine-streaming-tiny"],
    architecture: "moonshine_streaming",
    defaultChunkLatencyMs: 80,
    supportedChunkLatenciesMs: MOONSHINE_LATENCIES_MS,
    approxWeightsBytes: 110 * MIB,
    runtimeOverheadBytes: 256 * MIB,
    license: MIT_STREAMING_LICENSE,
    summary: "Ultra-low-latency streaming edge ASR with incremental encoder caching (80ms–1120ms chunk cadence).",
  },
  {
    modelId: "moonshine-streaming-small",
    name: "Moonshine Streaming Small",
    repository: "moonshine-ai/moonshine-streaming-small",
    folderSlugs: ["moonshine-ai--moonshine-streaming-small", "moonshine-streaming-small"],
    architecture: "moonshine_streaming",
    defaultChunkLatencyMs: 80,
    supportedChunkLatenciesMs: MOONSHINE_LATENCIES_MS,
    approxWeightsBytes: 245 * MIB,
    runtimeOverheadBytes: 384 * MIB,
    license: MIT_STREAMING_LICENSE,
    summary: "Balanced cache-aware streaming edge ASR (80ms–1120ms chunk cadence) for real-time dictation.",
  },
  {
    modelId: "moonshine-streaming-medium",
    name: "Moonshine Streaming Medium",
    repository: "moonshine-ai/moonshine-streaming-medium",
    folderSlugs: ["moonshine-ai--moonshine-streaming-medium", "moonshine-streaming-medium"],
    architecture: "moonshine_streaming",
    defaultChunkLatencyMs: 160,
    supportedChunkLatenciesMs: MOONSHINE_LATENCIES_MS,
    approxWeightsBytes: 490 * MIB,
    runtimeOverheadBytes: 512 * MIB,
    license: MIT_STREAMING_LICENSE,
    summary: "Higher-accuracy Moonshine cache-aware streaming edge ASR (80ms–1120ms chunk cadence).",
  },
  {
    modelId: "nemotron-3.5-asr-streaming-0.6b",
    name: "NVIDIA Nemotron-3.5-ASR-Streaming-0.6B",
    repository: "nvidia/nemotron-3.5-asr-streaming-0.6b",
    folderSlugs: ["nvidia--nemotron-3.5-asr-streaming-0.6b", "nemotron-3.5-asr-streaming-0.6b"],
    architecture: "nemotron_fastconformer_cache_aware",
    defaultChunkLatencyMs: 160,
    supportedChunkLatenciesMs: NEMOTRON_LATENCIES_MS,
    approxWeightsBytes: Math.round(2.4 * GIB),
    runtimeOverheadBytes: Math.round(1.0 * GIB),
    license: OPENMDW_1_1_LICENSE,
    summary: "0.6B FastConformer cache-aware streaming ASR with selectable 80ms / 160ms / 320ms / 560ms / 1120ms right-context chunks.",
  },
];

export const streamingEdgeAsrModelSpec = (modelId: string): StreamingEdgeAsrModelSpec | undefined =>
  STREAMING_EDGE_ASR_MODELS.find((entry) => entry.modelId === modelId);
export const isStreamingEdgeAsrModelId = (value: string): value is StreamingEdgeAsrModelId =>
  (STREAMING_EDGE_ASR_MODEL_IDS as readonly string[]).includes(value);

export type ChunkLatencyValidation =
  | { readonly ok: true; readonly chunkLatencyMs: number; readonly chunkSamples: number; readonly chunkBytes: number }
  | { readonly ok: false; readonly code: "invalid-chunk-latency"; readonly message: string; readonly supportedLatenciesMs: readonly number[] };

/** Validates `chunkLatencyMs` against 80..1120 ms and per-model cache-aware chunk steps. Pure. */
export function validateStreamingChunkLatencyMs(modelId: StreamingEdgeAsrModelId, chunkLatencyMs: number): ChunkLatencyValidation {
  const spec = streamingEdgeAsrModelSpec(modelId)!;
  if (
    !Number.isInteger(chunkLatencyMs) ||
    chunkLatencyMs < STREAMING_EDGE_ASR_MIN_LATENCY_MS ||
    chunkLatencyMs > STREAMING_EDGE_ASR_MAX_LATENCY_MS ||
    !spec.supportedChunkLatenciesMs.includes(chunkLatencyMs)
  ) {
    return {
      ok: false,
      code: "invalid-chunk-latency",
      message: `${spec.name} requires chunkLatencyMs in [${spec.supportedChunkLatenciesMs.join(", ")}] ms (received ${String(chunkLatencyMs)}).`,
      supportedLatenciesMs: spec.supportedChunkLatenciesMs,
    };
  }
  const chunkSamples = Math.round((chunkLatencyMs / 1_000) * STREAMING_EDGE_ASR_SAMPLE_RATE);
  return { ok: true, chunkLatencyMs, chunkSamples, chunkBytes: chunkSamples * STREAMING_EDGE_ASR_BYTES_PER_SAMPLE };
}

export interface StreamingEdgeAsrDiscoveryConfig {
  readonly modelsDirectory?: string | undefined;
  readonly orvletModelsDirectory?: string | undefined;
  readonly moonshineTinyModelPath?: string | undefined;
  readonly moonshineSmallModelPath?: string | undefined;
  readonly moonshineMediumModelPath?: string | undefined;
  readonly nemotronStreamingModelPath?: string | undefined;
  readonly representation?: StreamingWeightRepresentation | undefined;
}

export interface DiscoveredStreamingEdgeAsrCheckpoint {
  readonly modelId: StreamingEdgeAsrModelId;
  readonly name: string;
  readonly repository: string;
  readonly installed: boolean;
  readonly modelDir?: string;
  readonly selectedRepresentation?: StreamingWeightRepresentation;
  readonly architecture: StreamingEdgeAsrArchitecture;
  readonly defaultChunkLatencyMs: number;
  readonly supportedChunkLatenciesMs: readonly number[];
  readonly weightsBytes: number;
  readonly weightsMeasured: boolean;
  readonly license: OpenSpeechLicenseInfo;
  readonly memoryFit: ModelFitEstimate;
  readonly dependencyReady: boolean;
  readonly missingDependencies: readonly string[];
  readonly summary: string;
}

async function isDirectory(path: string): Promise<boolean> {
  return Boolean((await stat(path).catch(() => null))?.isDirectory());
}

async function readSmallText(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path);
    return info.isFile() ? (await readFile(path)).subarray(0, TEXT_LIMIT).toString("utf8") : undefined;
  } catch {
    return undefined;
  }
}

const REPRESENTATION_ORDER: readonly StreamingWeightRepresentation[] = ["safetensors", "nemo", "gguf", "bin", "pt"];

function representationOfFile(name: string): StreamingWeightRepresentation | undefined {
  for (const rep of REPRESENTATION_ORDER) {
    if (name.endsWith(`.${rep}`)) return rep;
  }
  return undefined;
}

async function inspectStreamingDir(
  dir: string,
  spec: StreamingEdgeAsrModelSpec,
  memoryBytes: number,
  preferredRepresentation?: StreamingWeightRepresentation,
): Promise<DiscoveredStreamingEdgeAsrCheckpoint | null> {
  if (!(await isDirectory(dir))) return null;
  const names = await readdir(dir).catch(() => []);
  const resolvedFiles: { readonly name: string; readonly size: number }[] = [];
  for (const name of names) {
    const info = await stat(join(dir, name)).catch(() => null);
    if (info?.isFile()) resolvedFiles.push({ name, size: info.size });
  }
  const hasWeights = resolvedFiles.some((entry) => entry.size > 0 && WEIGHT_EXTENSIONS.some((ext) => entry.name.endsWith(ext)));
  if (!hasWeights) return null;

  const configText = await readSmallText(join(dir, "config.json"));
  if (configText !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(configText);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const cfg = parsed as Record<string, unknown>;
    const archs = Array.isArray(cfg.architectures) ? cfg.architectures.filter((x): x is string => typeof x === "string").join(" ") : "";
    const kind = `${String(cfg.model_type ?? "")} ${String(cfg.architecture ?? "")} ${archs}`.trim().toLowerCase();
    if (!kind) return null;
    if (spec.architecture === "moonshine_streaming" && !kind.includes("moonshine")) return null;
    if (spec.architecture === "nemotron_fastconformer_cache_aware" && !kind.includes("nemotron") && !kind.includes("fastconformer")) return null;
  } else {
    if (spec.architecture === "moonshine_streaming") return null;
    const hasAltMetadata = resolvedFiles.some((entry) => entry.size > 0 && (entry.name === "model_config.yaml" || entry.name.endsWith(".nemo")));
    if (!hasAltMetadata) return null;
  }

  const byRepresentation = new Map<StreamingWeightRepresentation, number>();
  for (const entry of resolvedFiles) {
    const rep = representationOfFile(entry.name);
    if (!rep) continue;
    byRepresentation.set(rep, (byRepresentation.get(rep) ?? 0) + entry.size);
  }
  const searchOrder = preferredRepresentation
    ? [preferredRepresentation, ...REPRESENTATION_ORDER.filter((rep) => rep !== preferredRepresentation)]
    : REPRESENTATION_ORDER;
  const selectedRepresentation = searchOrder.find((rep) => byRepresentation.has(rep));
  const weightsBytes = selectedRepresentation ? (byRepresentation.get(selectedRepresentation) ?? 0) : 0;

  return {
    modelId: spec.modelId,
    name: spec.name,
    repository: spec.repository,
    installed: true,
    modelDir: dir,
    ...(selectedRepresentation ? { selectedRepresentation } : {}),
    architecture: spec.architecture,
    defaultChunkLatencyMs: spec.defaultChunkLatencyMs,
    supportedChunkLatenciesMs: spec.supportedChunkLatenciesMs,
    weightsBytes,
    weightsMeasured: weightsBytes > 0,
    license: spec.license,
    memoryFit: estimateModelFit({ weightsBytes: weightsBytes > 0 ? weightsBytes : spec.approxWeightsBytes, overheadBytes: spec.runtimeOverheadBytes, totalMemoryBytes: memoryBytes }),
    dependencyReady: true,
    missingDependencies: [],
    summary: spec.summary,
  };
}

function emptyStreamingCheckpoint(spec: StreamingEdgeAsrModelSpec, memoryBytes: number): DiscoveredStreamingEdgeAsrCheckpoint {
  return {
    modelId: spec.modelId,
    name: spec.name,
    repository: spec.repository,
    installed: false,
    architecture: spec.architecture,
    defaultChunkLatencyMs: spec.defaultChunkLatencyMs,
    supportedChunkLatenciesMs: spec.supportedChunkLatenciesMs,
    weightsBytes: spec.approxWeightsBytes,
    weightsMeasured: false,
    license: spec.license,
    memoryFit: estimateModelFit({ weightsBytes: spec.approxWeightsBytes, overheadBytes: spec.runtimeOverheadBytes, weightsAssumed: true, weightsNote: "catalog size; folder not read yet", totalMemoryBytes: memoryBytes }),
    dependencyReady: false,
    missingDependencies: [`local ${spec.repository} checkpoint folder`],
    summary: spec.summary,
  };
}

export async function discoverStreamingEdgeAsrModels(
  config: StreamingEdgeAsrDiscoveryConfig,
  dataRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  memoryBytes = totalmem(),
): Promise<{ models: DiscoveredStreamingEdgeAsrCheckpoint[]; searchedDirs: string[] }> {
  const explicit: Partial<Record<StreamingEdgeAsrModelId, string>> = {
    ...(config.moonshineTinyModelPath ? { "moonshine-streaming-tiny": config.moonshineTinyModelPath } : {}),
    ...(config.moonshineSmallModelPath ? { "moonshine-streaming-small": config.moonshineSmallModelPath } : {}),
    ...(config.moonshineMediumModelPath ? { "moonshine-streaming-medium": config.moonshineMediumModelPath } : {}),
    ...(config.nemotronStreamingModelPath ? { "nemotron-3.5-asr-streaming-0.6b": config.nemotronStreamingModelPath } : {}),
  };
  const searchedDirs = [...new Set([config.modelsDirectory, env.ORVLET_SPEECH_MODELS, config.orvletModelsDirectory, join(dataRoot, "models")].map((item) => item?.trim()).filter((item): item is string => Boolean(item && isAbsolute(item))))];
  const found = new Map<StreamingEdgeAsrModelId, DiscoveredStreamingEdgeAsrCheckpoint>();
  for (const spec of STREAMING_EDGE_ASR_MODELS) {
    const dir = explicit[spec.modelId];
    if (dir) {
      const hit = await inspectStreamingDir(dir, spec, memoryBytes, config.representation);
      if (hit) found.set(spec.modelId, hit);
    }
  }
  for (const root of searchedDirs) {
    if (found.size === STREAMING_EDGE_ASR_MODELS.length || !(await isDirectory(root))) continue;
    const children = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const spec of STREAMING_EDGE_ASR_MODELS) {
      if (found.has(spec.modelId)) continue;
      for (const child of children) {
        if (!child.isDirectory() && !child.isSymbolicLink()) continue;
        if (!spec.folderSlugs.includes(basename(child.name).toLowerCase())) continue;
        const hit = await inspectStreamingDir(join(root, child.name), spec, memoryBytes, config.representation);
        if (hit) {
          found.set(spec.modelId, hit);
          break;
        }
      }
    }
  }
  return { models: STREAMING_EDGE_ASR_MODELS.map((spec) => found.get(spec.modelId) ?? emptyStreamingCheckpoint(spec, memoryBytes)), searchedDirs };
}
