// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Read-only local checkpoint discovery and metadata for k2-fsa/OmniVoice (row #3275,
// specs/omni-speech-and-streaming-asr.md). Async I/O only; zero network egress.

import { readdir, readFile, stat } from "node:fs/promises";
import { totalmem } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { estimateModelFit, type ModelFitEstimate, type OpenSpeechLicenseInfo } from "@orvlet/shared";

const GIB = 1024 * 1024 * 1024;
const TEXT_LIMIT = 65_536;
const CHILD_DIRS = ["codec", "tokenizer", "audio_tokenizer", "vocoder"] as const;

export const OMNI_VOICE_ROUTE_ID = "omnivoice" as const;

export interface OmniVoiceModelSpec {
  readonly routeId: typeof OMNI_VOICE_ROUTE_ID;
  readonly name: string;
  readonly repository: string;
  readonly folderSlugs: readonly string[];
  readonly architecture: "omnivoice_diffusion_lm";
  readonly languagesCount: number;
  readonly sampleRate: number;
  readonly approxWeightsBytes: number;
  readonly runtimeOverheadBytes: number;
  readonly requiredFiles: readonly string[];
  readonly supportsZeroShot: true;
  readonly supportsVoiceDesign: true;
  readonly supportsReferenceCloning: true;
  readonly supportsDeterministic: true;
  readonly license: OpenSpeechLicenseInfo;
  readonly summary: string;
}

export const OMNI_VOICE_SPEC: OmniVoiceModelSpec = {
  routeId: OMNI_VOICE_ROUTE_ID,
  name: "OmniVoice (Diffusion-LM)",
  repository: "k2-fsa/OmniVoice",
  folderSlugs: ["k2-fsa--omnivoice", "omnivoice", "k2-fsa-omnivoice", "mlx-community--omnivoice"],
  architecture: "omnivoice_diffusion_lm",
  languagesCount: 600,
  sampleRate: 24_000,
  approxWeightsBytes: Math.round(1.25 * GIB),
  runtimeOverheadBytes: Math.round(1.5 * GIB),
  requiredFiles: ["config.json", "model.safetensors", "audio_tokenizer/model.safetensors"],
  supportsZeroShot: true,
  supportsVoiceDesign: true,
  supportsReferenceCloning: true,
  supportsDeterministic: true,
  license: {
    id: "cc-by-nc", name: "CC-BY-NC pretrained weights / Apache-2.0 code", category: "restrictive",
    requiresAcceptance: true, link: "https://huggingface.co/k2-fsa/OmniVoice#license",
    summary: "The pretrained weights require attribution and non-commercial use. The code uses Apache-2.0.",
  },
  summary: "600+ language Diffusion-LM TTS supporting zero-shot speech, voice design, and #1271 consented voice cloning.",
};

export interface OmniVoiceDiscoveryConfig {
  readonly modelsDirectory?: string | undefined;
  readonly orvletModelsDirectory?: string | undefined;
  readonly omniVoiceModelPath?: string | undefined;
}

export interface DiscoveredOmniVoiceCheckpoint {
  readonly routeId: typeof OMNI_VOICE_ROUTE_ID;
  readonly name: string;
  readonly repository: string;
  readonly installed: boolean;
  readonly modelDir?: string;
  readonly architecture: "omnivoice_diffusion_lm";
  readonly languagesCount: number;
  readonly sampleRate: number;
  readonly weightsBytes: number;
  readonly weightsMeasured: boolean;
  readonly supportsZeroShot: true;
  readonly supportsVoiceDesign: true;
  readonly supportsReferenceCloning: true;
  readonly supportsDeterministic: true;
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

async function sumCheckpointBytes(dir: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(dir).catch(() => [])) {
    const full = join(dir, name);
    const info = await stat(full).catch(() => null);
    if (info?.isFile()) total += info.size;
    else if (info?.isDirectory() && (CHILD_DIRS as readonly string[]).includes(name)) {
      for (const subName of await readdir(full).catch(() => [])) {
        const subInfo = await stat(join(full, subName)).catch(() => null);
        if (subInfo?.isFile()) total += subInfo.size;
      }
    }
  }
  return total;
}

export function detectOmniVoiceConfigJson(raw: unknown): { ok: true; sampleRate: number } | { ok: false; reason: "empty" | "unsupported" } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "empty" };
  const cfg = raw as Record<string, unknown>;
  const combined = `${String(cfg.model_type ?? "")} ${String(cfg.architecture ?? "")} ${Array.isArray(cfg.architectures) ? cfg.architectures.join(" ") : ""}`.toLowerCase().trim();
  if (!combined) return { ok: false, reason: "empty" };
  if (!combined.includes("omnivoice") && !combined.includes("omni_voice")) return { ok: false, reason: "unsupported" };
  const sampleRate = typeof cfg.sample_rate === "number" && cfg.sample_rate > 0 ? cfg.sample_rate : OMNI_VOICE_SPEC.sampleRate;
  return { ok: true, sampleRate };
}

async function inspectOmniVoiceDir(dir: string, memoryBytes: number): Promise<DiscoveredOmniVoiceCheckpoint | null> {
  if (!(await isDirectory(dir))) return null;
  const configText = await readSmallText(join(dir, "config.json"));
  if (configText === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(configText);
  } catch {
    return null;
  }
  const detected = detectOmniVoiceConfigJson(parsed);
  if (!detected.ok) return null;
  for (const file of OMNI_VOICE_SPEC.requiredFiles) {
    const info = await stat(join(dir, file)).catch(() => null);
    if (!info?.isFile() || !info.size) return null;
  }
  const weightsBytes = await sumCheckpointBytes(dir);
  return {
    routeId: OMNI_VOICE_ROUTE_ID,
    name: OMNI_VOICE_SPEC.name,
    repository: OMNI_VOICE_SPEC.repository,
    installed: true,
    modelDir: dir,
    architecture: OMNI_VOICE_SPEC.architecture,
    languagesCount: OMNI_VOICE_SPEC.languagesCount,
    sampleRate: detected.ok ? detected.sampleRate : OMNI_VOICE_SPEC.sampleRate,
    weightsBytes,
    weightsMeasured: weightsBytes > 0,
    supportsZeroShot: true,
    supportsVoiceDesign: true,
    supportsReferenceCloning: true,
    supportsDeterministic: true,
    license: OMNI_VOICE_SPEC.license,
    memoryFit: estimateModelFit({ weightsBytes: weightsBytes > 0 ? weightsBytes : OMNI_VOICE_SPEC.approxWeightsBytes, overheadBytes: OMNI_VOICE_SPEC.runtimeOverheadBytes, totalMemoryBytes: memoryBytes }),
    dependencyReady: true,
    missingDependencies: [],
    summary: OMNI_VOICE_SPEC.summary,
  };
}

export async function discoverOmniVoiceCheckpoint(
  config: OmniVoiceDiscoveryConfig,
  dataRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  memoryBytes = totalmem(),
): Promise<{ checkpoint: DiscoveredOmniVoiceCheckpoint; searchedDirs: string[] }> {
  const searchedDirs = [...new Set([config.modelsDirectory, env.ORVLET_SPEECH_MODELS, config.orvletModelsDirectory, join(dataRoot, "models")].map((item) => item?.trim()).filter((item): item is string => Boolean(item && isAbsolute(item))))];
  if (config.omniVoiceModelPath?.trim()) {
    const hit = await inspectOmniVoiceDir(config.omniVoiceModelPath.trim(), memoryBytes);
    if (hit) return { checkpoint: hit, searchedDirs };
  }
  for (const root of searchedDirs) {
    if (!(await isDirectory(root))) continue;
    for (const child of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!child.isDirectory() && !child.isSymbolicLink()) continue;
      if (!OMNI_VOICE_SPEC.folderSlugs.includes(basename(child.name).toLowerCase())) continue;
      const hit = await inspectOmniVoiceDir(join(root, child.name), memoryBytes);
      if (hit) return { checkpoint: hit, searchedDirs };
    }
  }
  return {
    checkpoint: {
      routeId: OMNI_VOICE_ROUTE_ID,
      name: OMNI_VOICE_SPEC.name,
      repository: OMNI_VOICE_SPEC.repository,
      installed: false,
      architecture: OMNI_VOICE_SPEC.architecture,
      languagesCount: OMNI_VOICE_SPEC.languagesCount,
      sampleRate: OMNI_VOICE_SPEC.sampleRate,
      weightsBytes: OMNI_VOICE_SPEC.approxWeightsBytes,
      weightsMeasured: false,
      supportsZeroShot: true,
      supportsVoiceDesign: true,
      supportsReferenceCloning: true,
      supportsDeterministic: true,
      license: OMNI_VOICE_SPEC.license,
      memoryFit: estimateModelFit({ weightsBytes: OMNI_VOICE_SPEC.approxWeightsBytes, overheadBytes: OMNI_VOICE_SPEC.runtimeOverheadBytes, weightsAssumed: true, weightsNote: "catalog size; folder not read yet", totalMemoryBytes: memoryBytes }),
      dependencyReady: false,
      missingDependencies: ["local k2-fsa/OmniVoice checkpoint folder"],
      summary: OMNI_VOICE_SPEC.summary,
    },
    searchedDirs,
  };
}
