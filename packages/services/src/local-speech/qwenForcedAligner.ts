// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Native Qwen/Qwen3-ForcedAligner-0.6B checkpoint discovery and word-timestamp alignment runner
// (row #3275, specs/omni-speech-and-streaming-asr.md). Never falls back to Apple Speech.

import type { QwenForcedAlignerRunner, QwenForcedAlignerRunnerOutput } from "./omniSpeechRunnerTypes.js";
export type { QwenForcedAlignerRunner, QwenForcedAlignerRunnerInput, QwenForcedAlignerRunnerOutput } from "./omniSpeechRunnerTypes.js";
import { buildOfflineSpeechWorkerEnv, createOmniSpeechRunner, MissingSpeechDependency } from "./omniSpeechWorker.js";
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { totalmem } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { APACHE_2_SPEECH_LICENSE, estimateModelFit, type ModelFitEstimate, type OpenSpeechLicenseInfo } from "@orvlet/shared";
import {
  QWEN3_ASR_LANGUAGE_HINT_MAP,
  QWEN_FORCED_ALIGNER_ID,
  buildQwenAsrTranscriptionContract,
  formatAlignmentJson,
  formatAlignmentOutput,
  formatAlignmentSrt,
  formatAlignmentTsv,
  formatAlignmentVtt,
  tokenizeSuppliedTranscriptWords,
  validateAsrLanguageHint,
  type AlignedWordSegment,
  type AlignmentFormatResult,
  type QwenAsrTranscriptionContract,
  type QwenForcedAlignmentData,
  type ValidatedLanguageHint,
} from "./qwenForcedAlignerFormats.js";

export {
  QWEN3_ASR_LANGUAGE_HINT_MAP,
  QWEN_FORCED_ALIGNER_ID,
  buildQwenAsrTranscriptionContract,
  formatAlignmentJson,
  formatAlignmentOutput,
  formatAlignmentSrt,
  formatAlignmentTsv,
  formatAlignmentVtt,
  tokenizeSuppliedTranscriptWords,
  validateAsrLanguageHint,
  type AlignedWordSegment,
  type AlignmentFormatResult,
  type QwenAsrTranscriptionContract,
  type QwenForcedAlignmentData,
  type ValidatedLanguageHint,
};

const GIB = 1024 * 1024 * 1024;
const TEXT_LIMIT = 65_536;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 65_536;
const MAX_TRANSCRIPT_WORDS = 2_048;
const MAX_AUDIO_DURATION_SECONDS = 600;
const WEIGHT_EXTENSIONS = [".safetensors", ".bin"] as const;

export interface QwenForcedAlignerSpec {
  readonly id: typeof QWEN_FORCED_ALIGNER_ID;
  readonly name: string;
  readonly repository: string;
  readonly folderSlugs: readonly string[];
  readonly architecture: "qwen3_forced_aligner";
  readonly approxWeightsBytes: number;
  readonly runtimeOverheadBytes: number;
  readonly license: OpenSpeechLicenseInfo;
  readonly summary: string;
}

export const QWEN_FORCED_ALIGNER_SPEC: QwenForcedAlignerSpec = {
  id: QWEN_FORCED_ALIGNER_ID,
  name: "Qwen3-ForcedAligner-0.6B",
  repository: "Qwen/Qwen3-ForcedAligner-0.6B",
  folderSlugs: ["qwen--qwen3-forcedaligner-0.6b", "qwen3-forcedaligner-0.6b", "mlx-community--qwen3-forcedaligner-0.6b"],
  architecture: "qwen3_forced_aligner",
  approxWeightsBytes: Math.round(1.2 * GIB),
  runtimeOverheadBytes: Math.round(1.0 * GIB),
  license: APACHE_2_SPEECH_LICENSE,
  summary: "Multilingual 0.6B forced aligner producing native word-level timestamps in JSON, SRT, VTT, and TSV without Apple Speech fallback.",
};

export interface QwenForcedAlignerDiscoveryConfig {
  readonly modelsDirectory?: string | undefined;
  readonly orvletModelsDirectory?: string | undefined;
  readonly qwenForcedAlignerModelPath?: string | undefined;
}

export interface DiscoveredQwenForcedAlignerCheckpoint {
  readonly id: typeof QWEN_FORCED_ALIGNER_ID;
  readonly name: string;
  readonly repository: string;
  readonly installed: boolean;
  readonly modelDir?: string;
  readonly architecture: "qwen3_forced_aligner";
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

export function detectQwenForcedAlignerConfigJson(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const cfg = raw as Record<string, unknown>;
  const hasSupportedLanguages =
    Array.isArray(cfg.support_languages) &&
    cfg.support_languages.length > 0 &&
    cfg.support_languages.every((item) => typeof item === "string" && item.trim().length > 0);
  if (!hasSupportedLanguages) return false;
  const combined = `${String(cfg.model_type ?? "")} ${Array.isArray(cfg.architectures) ? cfg.architectures.join(" ") : ""}`.toLowerCase();
  if (cfg.model_type === "qwen3_asr") {
    const thinker = cfg.thinker_config;
    if (!thinker || typeof thinker !== "object" || !("model_type" in thinker)) return false;
    return thinker.model_type === "qwen3_forced_aligner" && cfg.timestamp_token_id === 151705 && cfg.timestamp_segment_time === 80;
  }
  return combined.includes("forced_aligner") || combined.includes("forcedaligner") || combined.includes("qwen3_aligner");
}

async function inspectAlignerDir(dir: string, memoryBytes: number): Promise<DiscoveredQwenForcedAlignerCheckpoint | null> {
  if (!(await isDirectory(dir))) return null;
  const configText = await readSmallText(join(dir, "config.json"));
  if (configText === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(configText);
  } catch {
    return null;
  }
  if (!detectQwenForcedAlignerConfigJson(parsed)) return null;
  const names = await readdir(dir).catch(() => []);
  const present = new Set<string>();
  let weightsBytes = 0;
  for (const name of names) {
    const info = await stat(join(dir, name)).catch(() => null);
    if (!info?.isFile() || !info.size) continue;
    present.add(name);
    weightsBytes += info.size;
  }
  if (!present.has("vocab.json") || !present.has("merges.txt")) return null;
  if (![...present].some((name) => WEIGHT_EXTENSIONS.some((ext) => name.endsWith(ext)))) return null;
  return {
    id: QWEN_FORCED_ALIGNER_ID,
    name: QWEN_FORCED_ALIGNER_SPEC.name,
    repository: QWEN_FORCED_ALIGNER_SPEC.repository,
    installed: true,
    modelDir: dir,
    architecture: QWEN_FORCED_ALIGNER_SPEC.architecture,
    weightsBytes,
    weightsMeasured: weightsBytes > 0,
    license: QWEN_FORCED_ALIGNER_SPEC.license,
    memoryFit: estimateModelFit({ weightsBytes: weightsBytes > 0 ? weightsBytes : QWEN_FORCED_ALIGNER_SPEC.approxWeightsBytes, overheadBytes: QWEN_FORCED_ALIGNER_SPEC.runtimeOverheadBytes, totalMemoryBytes: memoryBytes }),
    dependencyReady: true,
    missingDependencies: [],
    summary: QWEN_FORCED_ALIGNER_SPEC.summary,
  };
}

export async function discoverQwenForcedAligner(
  config: QwenForcedAlignerDiscoveryConfig,
  dataRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  memoryBytes = totalmem(),
): Promise<{ checkpoint: DiscoveredQwenForcedAlignerCheckpoint; searchedDirs: string[] }> {
  const searchedDirs = [...new Set([config.modelsDirectory, env.ORVLET_SPEECH_MODELS, config.orvletModelsDirectory, join(dataRoot, "models")].map((item) => item?.trim()).filter((item): item is string => Boolean(item && isAbsolute(item))))];
  if (config.qwenForcedAlignerModelPath?.trim()) {
    const hit = await inspectAlignerDir(config.qwenForcedAlignerModelPath.trim(), memoryBytes);
    if (hit) return { checkpoint: hit, searchedDirs };
  }
  for (const root of searchedDirs) {
    if (!(await isDirectory(root))) continue;
    for (const child of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!child.isDirectory() && !child.isSymbolicLink()) continue;
      if (!QWEN_FORCED_ALIGNER_SPEC.folderSlugs.includes(basename(child.name).toLowerCase())) continue;
      const hit = await inspectAlignerDir(join(root, child.name), memoryBytes);
      if (hit) return { checkpoint: hit, searchedDirs };
    }
  }
  return {
    checkpoint: {
      id: QWEN_FORCED_ALIGNER_ID,
      name: QWEN_FORCED_ALIGNER_SPEC.name,
      repository: QWEN_FORCED_ALIGNER_SPEC.repository,
      installed: false,
      architecture: QWEN_FORCED_ALIGNER_SPEC.architecture,
      weightsBytes: QWEN_FORCED_ALIGNER_SPEC.approxWeightsBytes,
      weightsMeasured: false,
      license: QWEN_FORCED_ALIGNER_SPEC.license,
      memoryFit: estimateModelFit({ weightsBytes: QWEN_FORCED_ALIGNER_SPEC.approxWeightsBytes, overheadBytes: QWEN_FORCED_ALIGNER_SPEC.runtimeOverheadBytes, weightsAssumed: true, weightsNote: "catalog size; folder not read yet", totalMemoryBytes: memoryBytes }),
      dependencyReady: false,
      missingDependencies: ["local Qwen/Qwen3-ForcedAligner-0.6B checkpoint folder"],
      summary: QWEN_FORCED_ALIGNER_SPEC.summary,
    },
    searchedDirs,
  };
}

export type QwenForcedAlignResult =
  | { readonly ok: true; readonly alignment: QwenForcedAlignmentData }
  | { readonly ok: false; readonly code: "model-missing" | "missing-dependency" | "invalid-input" | "invalid-language-hint" | "alignment-invalid" | "cancelled"; readonly message: string; readonly fallbackUsed: false };

/** Runs native Qwen3-ForcedAligner-0.6B word alignment without any Apple Speech fallback. */
export async function alignTranscriptWithQwenForcedAligner(options: {
  readonly discovery: QwenForcedAlignerDiscoveryConfig;
  readonly dataRoot: string;
  readonly audio: Uint8Array;
  readonly transcript: string;
  readonly language?: string | undefined;
  readonly runner?: QwenForcedAlignerRunner | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<QwenForcedAlignResult> {
  if (options.signal?.aborted) return { ok: false, code: "cancelled", message: "Forced alignment was cancelled.", fallbackUsed: false };
  if (options.audio.byteLength === 0 || options.audio.byteLength > MAX_AUDIO_BYTES) {
    return { ok: false, code: "invalid-input", message: "Forced alignment requires audio of 1 byte to 25 MiB.", fallbackUsed: false };
  }
  const words = tokenizeSuppliedTranscriptWords(options.transcript);
  if (!options.transcript.trim() || Buffer.byteLength(options.transcript, "utf8") > MAX_TRANSCRIPT_BYTES || words.length === 0 || words.length > MAX_TRANSCRIPT_WORDS) {
    return { ok: false, code: "invalid-input", message: "Forced alignment requires 1–2,048 supplied words within 65,536 UTF-8 bytes.", fallbackUsed: false };
  }
  const langCheck = validateAsrLanguageHint(options.language);
  if (!langCheck.ok) return { ...langCheck, fallbackUsed: false };

  if (langCheck.hint && !["Chinese", "Cantonese", "English", "German", "Spanish", "French", "Italian", "Portuguese", "Russian", "Korean", "Japanese"].includes(langCheck.hint.qwenLanguageName ?? "")) {
    return { ok: false, code: "invalid-language-hint", message: "Unsupported forced alignment language.", fallbackUsed: false };
  }
  const { checkpoint } = await discoverQwenForcedAligner(options.discovery, options.dataRoot, options.env ?? process.env);
  if (!checkpoint.installed || !checkpoint.modelDir) {
    return { ok: false, code: "model-missing", message: "model-missing: place Qwen/Qwen3-ForcedAligner-0.6B locally (Apple Speech fallback is disabled).", fallbackUsed: false };
  }
  const runner = options.runner === undefined ? createOmniSpeechRunner(options.dataRoot) : options.runner;
  if (!runner) {
    return { ok: false, code: "missing-dependency", message: "missing-dependency: Qwen3-ForcedAligner-0.6B local runtime is not configured (Apple Speech fallback is disabled).", fallbackUsed: false };
  }
  let raw: QwenForcedAlignerRunnerOutput;
  try {
    raw = await runner.align(
      {
        modelDir: checkpoint.modelDir,
        audio: options.audio,
        transcript: options.transcript,
        words,
        ...(langCheck.hint ? { languageHint: langCheck.hint } : {}),
        offlineEnv: buildOfflineSpeechWorkerEnv(options.env ?? process.env),
      },
      options.signal,
    );
  } catch (error) {
    if (error instanceof MissingSpeechDependency) return { ok: false, code: "missing-dependency", message: error.message, fallbackUsed: false };
    return options.signal?.aborted
      ? { ok: false, code: "cancelled", message: "Forced alignment was cancelled.", fallbackUsed: false }
      : { ok: false, code: "alignment-invalid", message: error instanceof Error ? error.message : String(error), fallbackUsed: false };
  }

  if (!Number.isFinite(raw.durationSeconds) || raw.durationSeconds <= 0 || raw.durationSeconds > MAX_AUDIO_DURATION_SECONDS) {
    return { ok: false, code: "alignment-invalid", message: "Aligner returned an out-of-range audio duration.", fallbackUsed: false };
  }
  if (raw.words.length !== words.length) {
    return { ok: false, code: "alignment-invalid", message: "Aligned words must preserve every supplied word in exact order.", fallbackUsed: false };
  }
  let prevStart = -Infinity;
  let prevEnd = -Infinity;
  const validatedWords: AlignedWordSegment[] = [];
  const unmatched: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const entry = raw.words[i]!;
    if (entry.text !== words[i]) return { ok: false, code: "alignment-invalid", message: `Aligned word ${i + 1} changed supplied text.`, fallbackUsed: false };
    const { startSeconds: start, endSeconds: end } = entry;
    if ((start === null) !== (end === null)) return { ok: false, code: "alignment-invalid", message: `Word "${entry.text}" has incomplete timing pair.`, fallbackUsed: false };
    if (start !== null && end !== null) {
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > raw.durationSeconds || start < prevStart || end < prevEnd) {
        return { ok: false, code: "alignment-invalid", message: `Word "${entry.text}" has non-monotonic or out-of-bounds timings.`, fallbackUsed: false };
      }
      prevStart = start;
      prevEnd = end;
    } else {
      unmatched.push(entry.text);
    }
    validatedWords.push({ index: i + 1, text: entry.text, startSeconds: start, endSeconds: end, ...(entry.confidence !== undefined ? { confidence: entry.confidence } : {}) });
  }
  return {
    ok: true,
    alignment: {
      model: checkpoint.modelDir,
      backend: QWEN_FORCED_ALIGNER_ID,
      fallbackUsed: false,
      text: options.transcript,
      durationSeconds: raw.durationSeconds,
      language: raw.detectedLanguage || langCheck.hint?.bcp47 || "und",
      ...(langCheck.hint ? { languageHint: langCheck.hint.bcp47 } : {}),
      audioSha256: createHash("sha256").update(options.audio).digest("hex"),
      words: validatedWords,
      mismatches: { unmatchedTranscriptWords: unmatched, extraRecognizedWords: [...(raw.extraRecognizedWords ?? [])] },
    },
  };
}
