// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Open local speech models (row 2991, specs/local-speech-routes.md): VoxCPM2, IndexTTS, IndexTTS2,
// Zonos 2 and Fish Audio S2 Pro. Pure metadata, config/license inspection and memory-fit estimation;
// filesystem traversal lives in the CLI and Node service layers. Zero network calls.

import { estimateModelFit, type ModelFitEstimate } from "./local-model-fit.js";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

export const OPEN_SPEECH_ROUTE_IDS = ["voxcpm2", "indextts", "indextts2", "zonos2", "fish-s2-pro"] as const;
export type OpenSpeechRouteId = (typeof OPEN_SPEECH_ROUTE_IDS)[number];

export const ZERO_SHOT_OPEN_SPEECH_ROUTE_IDS = ["voxcpm2", "zonos2", "fish-s2-pro"] as const;
export type ZeroShotOpenSpeechRouteId = (typeof ZERO_SHOT_OPEN_SPEECH_ROUTE_IDS)[number];

export const OPEN_SPEECH_ASR_ROUTE_IDS = ["granite-speech5", "phonon2", "ming3-asr"] as const;
export type OpenSpeechAsrRouteId = (typeof OPEN_SPEECH_ASR_ROUTE_IDS)[number];

export type OpenSpeechArchitecture = "voxcpm2" | "indextts" | "indextts2" | "zonos2" | "fish_qwen3_omni";
export type OpenSpeechAsrArchitecture = "granite_speech" | "phonon" | "ming3_asr";

export interface OpenSpeechLicenseInfo {
  readonly id: string;
  readonly name: string;
  readonly category: "permissive" | "restrictive";
  readonly requiresAcceptance: boolean;
  readonly link: string;
  readonly summary: string;
}

export interface OpenSpeechModelSpec {
  readonly routeId: OpenSpeechRouteId;
  readonly name: string;
  readonly repository: string;
  readonly upstreamRepository: string;
  readonly folderSlugs: readonly string[];
  readonly architecture: OpenSpeechArchitecture;
  readonly sampleRate: number;
  readonly approxWeightsBytes: number;
  readonly runtimeOverheadBytes: number;
  readonly referenceRequired: boolean;
  readonly supportsZeroShot: boolean;
  readonly supportsDeterministic: boolean;
  readonly determinismNote: string;
  readonly requiredFiles: readonly string[];
  readonly pythonNeeds: string;
  readonly companionCheckpoints?: readonly string[];
  readonly license: OpenSpeechLicenseInfo;
  readonly summary: string;
}

export const APACHE_2_SPEECH_LICENSE: OpenSpeechLicenseInfo = {
  id: "apache-2.0", name: "Apache-2.0", category: "permissive", requiresAcceptance: false,
  link: "https://www.apache.org/licenses/LICENSE-2.0",
  summary: "Permissive open-source license allowing local use, modification and redistribution with notices.",
};

export const BILIBILI_INDEXTTS2_LICENSE: OpenSpeechLicenseInfo = {
  id: "bilibili-model-use-license", name: "bilibili Model Use License Agreement (read LICENSE.txt before use)",
  category: "restrictive", requiresAcceptance: true,
  link: "https://huggingface.co/IndexTeam/IndexTTS-2/blob/main/LICENSE.txt",
  summary: "Restrictive custom model license (not OSI open source): requires a separate written license above 100M MAU or RMB 1B annual revenue, prohibits using outputs to improve commercial third-party AI models, and requires retaining LICENSE.txt notices.",
};

export const FISH_AUDIO_RESEARCH_LICENSE: OpenSpeechLicenseInfo = {
  id: "fish-audio-research", name: "Fish Audio Research License (read before use)",
  category: "restrictive", requiresAcceptance: true,
  link: "https://huggingface.co/fishaudio/s2-pro/blob/main/LICENSE",
  summary: "Research and non-commercial use only; commercial use requires a separate license from Fish Audio.",
};

export const CC_BY_4_SPEECH_LICENSE: OpenSpeechLicenseInfo = {
  id: "cc-by-4.0", name: "CC-BY-4.0", category: "permissive", requiresAcceptance: false,
  link: "https://creativecommons.org/licenses/by/4.0/",
  summary: "Permissive Creative Commons Attribution 4.0 license allowing local use, modification and redistribution with attribution.",
};

export interface OpenSpeechAsrModelSpec {
  readonly routeId: OpenSpeechAsrRouteId; readonly name: string; readonly repository: string;
  readonly upstreamRepository: string; readonly folderSlugs: readonly string[];
  readonly architecture: OpenSpeechAsrArchitecture; readonly sampleRate: number;
  readonly approxWeightsBytes: number; readonly runtimeOverheadBytes: number;
  readonly requiredFiles: readonly string[]; readonly pythonNeeds: string;
  readonly license: OpenSpeechLicenseInfo; readonly summary: string; readonly benchmarkSummary: string;
}

export const OPEN_SPEECH_ASR_MODELS: readonly OpenSpeechAsrModelSpec[] = [
  {
    routeId: "granite-speech5", name: "Granite-Speech 5.0 470M TurboCTC",
    repository: "ibm-granite/granite-speech-5.0-470m-turboctc", upstreamRepository: "ibm-granite/granite-speech-5.0-470m-turboctc",
    folderSlugs: ["ibm-granite--granite-speech-5.0-470m-turboctc", "granite-speech-5.0-470m-turboctc", "granite-speech5"],
    architecture: "granite_speech", sampleRate: 16_000, approxWeightsBytes: 950 * MIB, runtimeOverheadBytes: 1 * GIB,
    requiredFiles: ["config.json", "model.safetensors", "tokenizer.json"], pythonNeeds: "mlx-audio and transformers",
    license: APACHE_2_SPEECH_LICENSE, summary: "470M TurboCTC English and multilingual speech recognition checkpoint.",
    benchmarkSummary: "Measured on M5 Max (24 kHz clip): 1.2 s load, 0.46 s transcribe, exact transcript match.",
  },
  {
    routeId: "phonon2", name: "Gradium Phonon 2",
    repository: "mlx-community/Phonon-2", upstreamRepository: "gradium-ai/Phonon-2",
    folderSlugs: ["mlx-community--phonon-2", "phonon-2", "phonon2"],
    architecture: "phonon", sampleRate: 24_000, approxWeightsBytes: 1_100 * MIB, runtimeOverheadBytes: Math.round(1.2 * GIB),
    requiredFiles: ["config.json", "model.safetensors", "tokenizer.json"], pythonNeeds: "mlx-audio and transformers",
    license: CC_BY_4_SPEECH_LICENSE, summary: "Multilingual 24 kHz speech recognition checkpoint (en, fr, de, es, it, pt).",
    benchmarkSummary: "Measured on M5 Max (24 kHz clip): 1.1 s load, 0.49 s transcribe, exact transcript match.",
  },
  {
    routeId: "ming3-asr", name: "Ming 3.0 ASR tiny (4-bit)",
    repository: "mlx-community/Ming-3.0-asr-tiny-4bit", upstreamRepository: "inclusionAI/Ming-3.0-asr-tiny",
    folderSlugs: ["mlx-community--ming-3.0-asr-tiny-4bit", "ming-3.0-asr-tiny-4bit", "ming3-asr"],
    architecture: "ming3_asr", sampleRate: 16_000, approxWeightsBytes: 5_800 * MIB, runtimeOverheadBytes: 2 * GIB,
    requiredFiles: ["config.json", "model.safetensors", "tokenizer.json"], pythonNeeds: "mlx-audio and transformers",
    license: APACHE_2_SPEECH_LICENSE, summary: "Multilingual 4-bit MLX speech recognition checkpoint (en, zh, ja, ko, yue).",
    benchmarkSummary: "Registered MLX ASR route with pre-download license disclosure and offline folder verification.",
  },
];

export interface DiscoveredOpenSpeechAsrCheckpoint {
  readonly routeId: OpenSpeechAsrRouteId; readonly name: string; readonly repository: string;
  readonly installed: boolean; readonly modelDir?: string; readonly architecture: OpenSpeechAsrArchitecture;
  readonly sampleRate: number; readonly weightsBytes: number; readonly weightsMeasured: boolean;
  readonly license: OpenSpeechLicenseInfo; readonly memoryFit: ModelFitEstimate;
  readonly summary: string; readonly benchmarkSummary: string;
}

export function openSpeechAsrModelSpec(routeId: string): OpenSpeechAsrModelSpec | undefined {
  return OPEN_SPEECH_ASR_MODELS.find((entry) => entry.routeId === routeId);
}

export function isOpenSpeechAsrRouteId(value: string): value is OpenSpeechAsrRouteId {
  return (OPEN_SPEECH_ASR_ROUTE_IDS as readonly string[]).includes(value);
}

export type DetectedOpenSpeechAsrConfig =
  | {
      readonly ok: true;
      readonly routeId: OpenSpeechAsrRouteId;
      readonly architecture: OpenSpeechAsrArchitecture;
      readonly sampleRate: number;
    }
  | {
      readonly ok: false;
      readonly reason: "empty" | "unsupported";
    };

/** Inspects a parsed `config.json` object for an open ASR architecture (`granite_speech`, `phonon`, `ming3_asr`). Pure. */
export function detectOpenSpeechAsrConfigJson(raw: unknown): DetectedOpenSpeechAsrConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "empty" };
  const cfg = raw as Record<string, unknown>;
  const archs = Array.isArray(cfg.architectures) ? cfg.architectures.filter((x): x is string => typeof x === "string").join(" ") : "";
  const combined = `${String(cfg.model_type ?? "")} ${String(cfg.architecture ?? "")} ${archs}`.trim().toLowerCase();
  if (!combined) return { ok: false, reason: "empty" };
  const rate = typeof cfg.sample_rate === "number" && cfg.sample_rate > 0 ? cfg.sample_rate : undefined;
  if (combined.includes("granite_speech") || combined.includes("granitespeech") || combined.includes("granite")) {
    return { ok: true, routeId: "granite-speech5", architecture: "granite_speech", sampleRate: rate ?? 16_000 };
  }
  if (combined.includes("phonon")) {
    return { ok: true, routeId: "phonon2", architecture: "phonon", sampleRate: rate ?? 24_000 };
  }
  if (combined.includes("ming3") || combined.includes("ming_3") || combined.includes("ming-3") || combined.includes("bailing")) {
    return { ok: true, routeId: "ming3-asr", architecture: "ming3_asr", sampleRate: rate ?? 16_000 };
  }
  return { ok: false, reason: "unsupported" };
}

export const OPEN_SPEECH_MODELS: readonly OpenSpeechModelSpec[] = [
  {
    routeId: "voxcpm2",
    name: "VoxCPM2 (4-bit)",
    repository: "mlx-community/VoxCPM2-4bit",
    upstreamRepository: "openbmb/VoxCPM2",
    folderSlugs: ["mlx-community--voxcpm2-4bit", "voxcpm2-4bit", "mlx-community--voxcpm2", "voxcpm2"],
    architecture: "voxcpm2",
    sampleRate: 48_000,
    approxWeightsBytes: 2_300_000_000,
    runtimeOverheadBytes: Math.round(1.5 * GIB),
    referenceRequired: false,
    supportsZeroShot: true,
    supportsDeterministic: true,
    determinismNote: "Supports --temperature 0 (zero-noise Euler CFM ODE) and --seed <n> (mlx.core.random.seed).",
    requiredFiles: ["config.json", "model.safetensors", "tokenizer.json"],
    pythonNeeds: "mlx-audio and transformers",
    license: APACHE_2_SPEECH_LICENSE,
    summary: "2B multilingual flow-matching TTS (30 languages, 48 kHz AudioVAE, 4-bit LM layers).",
  },
  {
    routeId: "indextts",
    name: "IndexTTS",
    repository: "mlx-community/IndexTTS",
    upstreamRepository: "IndexTeam/Index-TTS",
    folderSlugs: ["mlx-community--indextts", "indextts", "index-tts"],
    architecture: "indextts",
    sampleRate: 24_000,
    approxWeightsBytes: 954 * MIB,
    runtimeOverheadBytes: 1 * GIB,
    referenceRequired: true,
    supportsZeroShot: false,
    supportsDeterministic: true,
    determinismNote: "Supports --temperature 0 (greedy argmax mel sampler) and --seed <n>.",
    requiredFiles: ["config.json", "model.safetensors", "tokenizer.model"],
    pythonNeeds: "mlx-audio and sentencepiece",
    license: APACHE_2_SPEECH_LICENSE,
    summary: "Autoregressive mel-code TTS conditioned on a consented voice profile or designed voice (24 kHz BigVGAN).",
  },
  {
    routeId: "indextts2",
    name: "IndexTTS2",
    repository: "mlx-community/index-tts2-mlx",
    upstreamRepository: "IndexTeam/IndexTTS-2",
    folderSlugs: ["mlx-community--index-tts2-mlx", "index-tts2-mlx", "indextts2"],
    architecture: "indextts2",
    sampleRate: 22_050,
    approxWeightsBytes: 7_950_000_000,
    runtimeOverheadBytes: Math.round(2.5 * GIB),
    referenceRequired: true,
    supportsZeroShot: false,
    supportsDeterministic: true,
    determinismNote: "Supports --temperature 0 and --seed <n> when an IndexTTS2 MLX runtime is installed.",
    requiredFiles: ["config.yaml", "gpt.safetensors", "s2mel.safetensors", "bpe.model", "bigvgan/model.safetensors"],
    pythonNeeds: "an IndexTTS2 MLX runtime (mlx-indextts or mlx-audio with indextts2 support), PyYAML and sentencepiece",
    license: BILIBILI_INDEXTTS2_LICENSE,
    summary: "Emotion- and duration-controlled autoregressive + S2Mel DiT reference-conditioned TTS (22.05 kHz BigVGAN v2).",
  },
  {
    routeId: "zonos2",
    name: "Zonos 2",
    repository: "mlx-community/Zyphra-ZONOS2",
    upstreamRepository: "Zyphra/ZONOS2",
    folderSlugs: ["mlx-community--zyphra-zonos2", "zyphra-zonos2", "zonos2"],
    architecture: "zonos2",
    sampleRate: 44_100,
    approxWeightsBytes: 15_330_000_000,
    runtimeOverheadBytes: Math.round(5.5 * GIB),
    referenceRequired: false,
    supportsZeroShot: true,
    supportsDeterministic: true,
    determinismNote: "Supports --temperature 0 (greedy argmax across all 9 codebooks) and --seed <n> (mlx.core.random.key).",
    requiredFiles: ["config.json"],
    pythonNeeds: "mlx-audio and the local Descript Audio Codec 44 kHz checkpoint (mlx-community/descript-audio-codec-44khz)",
    companionCheckpoints: ["mlx-community/descript-audio-codec-44khz"],
    license: {
      ...APACHE_2_SPEECH_LICENSE,
      summary: "Apache-2.0 as declared on the mlx-community/Zyphra-ZONOS2 card; verify upstream Zyphra/ZONOS2 terms before redistribution.",
    },
    summary: "28-layer Sonic MoE multi-codebook TTS with 44.1 kHz DAC decode and bundled Qwen3 speaker encoder.",
  },
  {
    routeId: "fish-s2-pro",
    name: "Fish Audio S2 Pro (8-bit)",
    repository: "mlx-community/fish-audio-s2-pro-8bit",
    upstreamRepository: "fishaudio/s2-pro",
    folderSlugs: ["mlx-community--fish-audio-s2-pro-8bit", "fish-audio-s2-pro-8bit", "fish-s2-pro"],
    architecture: "fish_qwen3_omni",
    sampleRate: 44_100,
    approxWeightsBytes: 6_730_000_000,
    runtimeOverheadBytes: Math.round(4.8 * GIB),
    referenceRequired: false,
    supportsZeroShot: true,
    supportsDeterministic: true,
    determinismNote: "Supports --temperature 0 (greedy Dual-AR argmax with seeded RAS fallback) and --seed <n>.",
    requiredFiles: ["config.json", "model.safetensors", "codec.safetensors", "tokenizer.json"],
    pythonNeeds: "mlx-audio and transformers",
    license: FISH_AUDIO_RESEARCH_LICENSE,
    summary: "5B Dual-Autoregressive TTS (80+ languages, inline [tag] prosody control, 8-bit affine quantized, 44.1 kHz FishS1DAC).",
  },
];

export function openSpeechModelSpec(routeId: string): OpenSpeechModelSpec | undefined {
  return OPEN_SPEECH_MODELS.find((entry) => entry.routeId === routeId);
}

export function isOpenSpeechRouteId(value: string): value is OpenSpeechRouteId {
  return (OPEN_SPEECH_ROUTE_IDS as readonly string[]).includes(value);
}

export function isZeroShotOpenSpeechRouteId(value: string): value is ZeroShotOpenSpeechRouteId {
  return (ZERO_SHOT_OPEN_SPEECH_ROUTE_IDS as readonly string[]).includes(value);
}

export type DetectedSpeechConfig =
  | {
      readonly ok: true;
      readonly routeId: OpenSpeechRouteId;
      readonly architecture: OpenSpeechArchitecture;
      readonly sampleRate: number;
      readonly quantizationBits?: number;
      readonly dacModelId?: string;
    }
  | {
      readonly ok: false;
      readonly reason: "empty" | "unsupported";
      readonly rawModelType?: string;
    };

/** Inspects a parsed `config.json` object for an open speech architecture. Pure. */
export function detectOpenSpeechConfigJson(raw: unknown): DetectedSpeechConfig {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "empty" };
  const cfg = raw as Record<string, unknown>;
  const modelType = typeof cfg.model_type === "string" ? cfg.model_type.trim() : "";
  const arch = typeof cfg.architecture === "string" ? cfg.architecture.trim() : "";
  const kind = modelType || arch;
  if (!kind) return { ok: false, reason: "empty" };

  const quant = cfg.quantization as { bits?: unknown } | undefined;
  const quantBits = typeof quant?.bits === "number" ? quant.bits : undefined;

  if (kind === "voxcpm2") {
    const vae = cfg.audio_vae_config as { out_sample_rate?: unknown; sample_rate?: unknown } | undefined;
    const sampleRate = typeof vae?.out_sample_rate === "number" ? vae.out_sample_rate : 48_000;
    return { ok: true, routeId: "voxcpm2", architecture: "voxcpm2", sampleRate, ...(quantBits !== undefined ? { quantizationBits: quantBits } : {}) };
  }
  if (kind === "indextts") {
    const dataset = cfg.dataset as { sample_rate?: unknown } | undefined;
    const bigvgan = cfg.bigvgan as { sampling_rate?: unknown } | undefined;
    const sampleRate = typeof dataset?.sample_rate === "number" ? dataset.sample_rate : typeof bigvgan?.sampling_rate === "number" ? bigvgan.sampling_rate : 24_000;
    return { ok: true, routeId: "indextts", architecture: "indextts", sampleRate };
  }
  if (kind === "zonos2") {
    const sampleRate = typeof cfg.sample_rate === "number" ? cfg.sample_rate : 44_100;
    const dacModelId = typeof cfg.dac_model_id === "string" ? cfg.dac_model_id : "mlx-community/descript-audio-codec-44khz";
    return { ok: true, routeId: "zonos2", architecture: "zonos2", sampleRate, dacModelId, ...(quantBits !== undefined ? { quantizationBits: quantBits } : {}) };
  }
  if (kind === "fish_qwen3_omni") {
    return { ok: true, routeId: "fish-s2-pro", architecture: "fish_qwen3_omni", sampleRate: 44_100, ...(quantBits !== undefined ? { quantizationBits: quantBits } : {}) };
  }
  return { ok: false, reason: "unsupported", rawModelType: kind };
}

/** Inspects a raw `config.yaml` string for an IndexTTS2 checkpoint (`version: 2.0` + `s2mel:` + `gpt:`). Pure. */
export function detectOpenSpeechConfigYaml(yamlText: string): DetectedSpeechConfig {
  const hasS2Mel = /^\s*s2mel\s*:/mu.test(yamlText);
  const hasGpt = /^\s*gpt\s*:/mu.test(yamlText);
  const hasVocoder = /^\s*vocoder\s*:/mu.test(yamlText);
  if (!hasS2Mel || !hasGpt) return { ok: false, reason: "unsupported", rawModelType: "yaml-unknown" };
  const srMatch = /^\s*sr\s*:\s*(\d+)/mu.exec(yamlText) ?? /^\s*sample_rate\s*:\s*(\d+)/mu.exec(yamlText);
  const sampleRate = srMatch ? Number(srMatch[1]) : hasVocoder ? 22_050 : 24_000;
  return { ok: true, routeId: "indextts2", architecture: "indextts2", sampleRate };
}

/** Attributes the honest license from on-disk `LICENSE*` and `README.md` without weakening known restrictions. Pure. */
export function resolveOpenSpeechLicense(
  spec: { readonly license: OpenSpeechLicenseInfo },
  texts: { licenseText?: string; readmeText?: string },
): OpenSpeechLicenseInfo {
  const licenseRaw = texts.licenseText ?? "";
  const readmeRaw = texts.readmeText ?? "";
  if (/bilibili Model Use License Agreement/iu.test(licenseRaw)) {
    return BILIBILI_INDEXTTS2_LICENSE;
  }
  if (/Fish Audio Research License|fish-audio-research/iu.test(licenseRaw) || /license_name:\s*fish-audio-research/iu.test(readmeRaw)) {
    return FISH_AUDIO_RESEARCH_LICENSE;
  }
  if (/Attribution 4\.0|\bCC-BY-4\.0\b/iu.test(licenseRaw) || /\bcc-by-4\.0\b/iu.test(readmeRaw)) {
    return CC_BY_4_SPEECH_LICENSE;
  }
  if (/Apache License\s*,?\s*Version 2\.0/iu.test(licenseRaw) || /\bapache-2\.0\b/iu.test(readmeRaw)) {
    return APACHE_2_SPEECH_LICENSE;
  }
  return spec.license;
}

export function estimateOpenSpeechFit(
  spec: OpenSpeechModelSpec,
  weightsBytes: number | undefined,
  totalMemoryBytes: number | undefined,
): ModelFitEstimate {
  return estimateModelFit({
    weightsBytes: weightsBytes && weightsBytes > 0 ? weightsBytes : spec.approxWeightsBytes,
    overheadBytes: spec.runtimeOverheadBytes,
    ...(weightsBytes && weightsBytes > 0 ? {} : { weightsAssumed: true, weightsNote: "catalog size; folder not read yet" }),
    ...(totalMemoryBytes !== undefined ? { totalMemoryBytes } : {}),
  });
}

export interface DiscoveredOpenSpeechCheckpoint {
  readonly routeId: OpenSpeechRouteId;
  readonly name: string;
  readonly repository: string;
  readonly installed: boolean;
  readonly modelDir?: string;
  readonly architecture: OpenSpeechArchitecture;
  readonly detectedArchitecture?: OpenSpeechArchitecture;
  readonly quantizationBits?: number;
  readonly sampleRate: number;
  readonly weightsBytes: number;
  readonly weightsMeasured: boolean;
  readonly referenceRequired: boolean;
  readonly supportsZeroShot: boolean;
  readonly supportsDeterministic: boolean;
  readonly determinismNote: string;
  readonly license: OpenSpeechLicenseInfo;
  readonly memoryFit: ModelFitEstimate;
  readonly dependencyReady: boolean;
  readonly missingDependencies: readonly string[];
  readonly summary: string;
}

/** Deterministic priority selection across discovered local checkpoints; never selects missing, broken or too-large models. Pure. */
export function selectAutoOpenSpeechCheckpoint(
  checkpoints: readonly DiscoveredOpenSpeechCheckpoint[],
  options: { readonly hasReferenceVoice: boolean },
): DiscoveredOpenSpeechCheckpoint | undefined {
  const order: readonly OpenSpeechRouteId[] = options.hasReferenceVoice
    ? ["indextts", "indextts2", "voxcpm2", "zonos2", "fish-s2-pro"]
    : ["voxcpm2", "zonos2", "fish-s2-pro"];
  for (const routeId of order) {
    const candidate = checkpoints.find((entry) => entry.routeId === routeId);
    if (!candidate || !candidate.installed || !candidate.modelDir) continue;
    if (!candidate.dependencyReady) continue;
    if (candidate.referenceRequired && !options.hasReferenceVoice) continue;
    if (candidate.memoryFit.level === "too-large") continue;
    return candidate;
  }
  return undefined;
}
