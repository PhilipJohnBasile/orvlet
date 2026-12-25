// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure domain mirror of `AppleSiliconHardwareProfile.swift` (`specs/apple-silicon-hardware-acceleration-m5max.md`).
 * Zero Node, filesystem, or process I/O. Deterministic across M1-M# and 16 GiB -> 512+ GiB UMA.
 */

export const APPLE_SILICON_GIB = 1024 ** 3;

export const ORVLET_ENGINE_HARDWARE_ENV_KEYS = {
  metalIO: "ORVLET_ENGINE_METAL_IO",
  residencyRefreshMs: "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS",
  prefillChunkSize: "ORVLET_ENGINE_PREFILL_CHUNK_SIZE",
  specMaxDraftTokens: "ORVLET_ENGINE_SPEC_MAX_DRAFT_TOKENS",
  keepCacheInRAM: "ORVLET_ENGINE_KEEP_CACHE_IN_RAM",
  aneOffload: "ORVLET_ENGINE_ANE_OFFLOAD",
  wiredLimitBytes: "ORVLET_ENGINE_WIRED_LIMIT_BYTES",
} as const;

export type AppleSiliconChipGenerationKind = "m1" | "m2" | "m3" | "m4" | "m5" | "mNext" | "unknown";
export type AppleSiliconChipGenerationId = "m1" | "m2" | "m3" | "m4" | "m5" | `m${number}` | "unknown";
export type AppleSiliconChipTier = "base" | "pro" | "max" | "ultra" | "unknown";
export type AppleSiliconMemoryTier = "gb16" | "gb24" | "gb32-36" | "gb48-64" | "gb96" | "gb128" | "gb192-plus";
export type PrimaryGPUBackend = "metal4-nax" | "metal4" | "metal3" | "cpu";
export type ANEComputeUnit = "cpuAndNeuralEngine" | "disabled";
export type CPUMatrixUnit = "sme2" | "sme" | "amx" | "none";
export type AppleSiliconQoSClass = "userInteractive" | "utility";

export interface ParsedAppleSiliconChipGeneration {
  readonly kind: AppleSiliconChipGenerationKind;
  readonly identifier: AppleSiliconChipGenerationId;
  readonly displayName: string;
  readonly generationNumber: number | null;
  readonly isAppleSilicon: boolean;
  readonly isApple9OrNewer: boolean;
  readonly isApple10OrNewer: boolean;
}

export interface AppleSiliconAcceleratorRouting {
  readonly primaryLLMBackend: PrimaryGPUBackend;
  readonly aneComputeUnit: ANEComputeUnit;
  readonly aneOffloadEnabled: boolean;
  readonly cpuMatrixUnit: CPUMatrixUnit;
  readonly accelerateCPUEnabled: boolean;
  readonly videoToolboxDecodeEnabled: boolean;
  readonly proResHardwareDecodeSupported: boolean;
  readonly interactiveStreamQoS: AppleSiliconQoSClass;
  readonly backgroundIndexingQoS: AppleSiliconQoSClass;
}

export interface AppleSiliconHardwareProfile {
  readonly brandString: string;
  readonly generation: ParsedAppleSiliconChipGeneration;
  readonly tier: AppleSiliconChipTier;
  readonly memoryTier: AppleSiliconMemoryTier;
  readonly physicalMemoryBytes: number;
  readonly safeWorkingSetCeilingBytes: number;
  readonly reservedSystemBytes: number;
  readonly primaryModelSlotBytes: number;
  readonly pinnedSidecarSlotBytes: number;
  readonly warmPrefixCacheBytes: number;
  readonly metalScratchReserveBytes: number;
  readonly supportsApple10: boolean;
  readonly supportsMetal4: boolean;
  readonly supportsApple10NAX: boolean;
  readonly supportsMoE8EFastPath: boolean;
  readonly requiresFrozenQ4SharedExpertForMoE8E: boolean;
  readonly preferMetalIOByDefault: boolean;
  readonly keepCacheInRAM: boolean;
  readonly prefillChunkSize: number;
  readonly speculativeDraftDefaultTokens: number;
  readonly speculativeDraftMaxTokens: number;
  readonly residencyRefreshIntervalMs: number;
  readonly gpuCoreCount: number | null;
  readonly pCoreCount: number | null;
  readonly eCoreCount: number | null;
  readonly isM5Max128GBFlagship: boolean;
  readonly routing: AppleSiliconAcceleratorRouting;
  readonly summaryDescription: string;
}

export interface AppleSiliconHardwareProfileInput {
  readonly brandString: string;
  readonly physicalMemoryBytes: number;
  readonly recommendedWorkingSetBytes?: number | null;
  readonly supportsApple10?: boolean;
  readonly supportsMetal4?: boolean;
  readonly osMajor?: number;
  readonly gpuCoreCount?: number | null;
  readonly pCoreCount?: number | null;
  readonly eCoreCount?: number | null;
}

const UNKNOWN_GENERATION: ParsedAppleSiliconChipGeneration = {
  kind: "unknown",
  identifier: "unknown",
  displayName: "Unknown",
  generationNumber: null,
  isAppleSilicon: false,
  isApple9OrNewer: false,
  isApple10OrNewer: false,
};

function makeGeneration(genNum: number): ParsedAppleSiliconChipGeneration {
  const kind: AppleSiliconChipGenerationKind =
    genNum === 1 ? "m1" : genNum === 2 ? "m2" : genNum === 3 ? "m3" : genNum === 4 ? "m4" : genNum === 5 ? "m5" : "mNext";
  return {
    kind,
    identifier: `m${genNum}`,
    displayName: `M${genNum}`,
    generationNumber: genNum,
    isAppleSilicon: true,
    isApple9OrNewer: genNum >= 3,
    isApple10OrNewer: genNum >= 5,
  };
}

export function parseAppleSiliconBrandString(brandString: string): {
  readonly generation: ParsedAppleSiliconChipGeneration;
  readonly tier: AppleSiliconChipTier;
} {
  let cleaned = brandString.trim();
  const parenStart = cleaned.indexOf("(");
  if (parenStart >= 0 && cleaned.endsWith(")")) cleaned = cleaned.slice(0, parenStart).trim();
  const words = cleaned.split(/\s+/u).filter(Boolean);
  const firstWord = words[0];
  if (!firstWord) return { generation: UNKNOWN_GENERATION, tier: "unknown" };

  const hasApplePrefix = firstWord.toLowerCase() === "apple";
  if (hasApplePrefix && words.length < 2) return { generation: UNKNOWN_GENERATION, tier: "unknown" };
  if (!hasApplePrefix && words.length > 2) return { generation: UNKNOWN_GENERATION, tier: "unknown" };
  const chipWord = hasApplePrefix ? words[1] : firstWord;
  const restWords = hasApplePrefix ? words.slice(2) : words.slice(1);
  if (!chipWord || !/^[Mm][1-9]\d?$/u.test(chipWord)) return { generation: UNKNOWN_GENERATION, tier: "unknown" };

  const genNum = Number(chipWord.slice(1));
  if (!Number.isInteger(genNum) || genNum < 1 || genNum > 99) return { generation: UNKNOWN_GENERATION, tier: "unknown" };
  const generation = makeGeneration(genNum);
  if (restWords.length === 0) return { generation, tier: "base" };
  if (restWords.length === 1) {
    const rawTier = restWords[0]!.toLowerCase();
    if (rawTier === "base" || rawTier === "pro" || rawTier === "max" || rawTier === "ultra") {
      return { generation, tier: rawTier };
    }
  }
  return hasApplePrefix ? { generation, tier: "unknown" } : { generation: UNKNOWN_GENERATION, tier: "unknown" };
}

export function classifyAppleSiliconMemoryTier(physicalMemoryBytes: number): AppleSiliconMemoryTier {
  const bytes = Math.max(0, Math.floor(physicalMemoryBytes));
  if (bytes <= 20 * APPLE_SILICON_GIB) return "gb16";
  if (bytes <= 28 * APPLE_SILICON_GIB) return "gb24";
  if (bytes <= 42 * APPLE_SILICON_GIB) return "gb32-36";
  if (bytes <= 80 * APPLE_SILICON_GIB) return "gb48-64";
  if (bytes <= 112 * APPLE_SILICON_GIB) return "gb96";
  if (bytes <= 160 * APPLE_SILICON_GIB) return "gb128";
  return "gb192-plus";
}

function resolveNominalSlots(memoryTier: AppleSiliconMemoryTier, safeCeiling: number): readonly [number, number, number] {
  const G = APPLE_SILICON_GIB;
  switch (memoryTier) {
    case "gb16":
      return [0, 0, 1 * G];
    case "gb24":
      return [2 * G, 2 * G, 1 * G];
    case "gb32-36":
      return [3 * G, safeCeiling >= 27 * G ? 4 * G : 3 * G, 2 * G];
    case "gb48-64":
      return [4 * G, safeCeiling >= 44 * G ? 8 * G : 4 * G, 2 * G];
    case "gb96":
      return [4 * G, 12 * G, 4 * G];
    case "gb128":
      return [4 * G, 16 * G, 4 * G];
    case "gb192-plus":
      return [4 * G, safeCeiling >= 180 * G ? 32 * G : 24 * G, safeCeiling >= 180 * G ? 8 * G : 4 * G];
  }
}

function resolveSpeculativeDraftCaps(
  generation: ParsedAppleSiliconChipGeneration,
  tier: AppleSiliconChipTier,
  memoryTier: AppleSiliconMemoryTier,
): { readonly defaultTokens: number; readonly maxTokens: number } {
  if (!generation.isAppleSilicon) return { defaultTokens: 0, maxTokens: 0 };
  const isMaxOrUltra = tier === "max" || tier === "ultra";
  if (generation.isApple10OrNewer) {
    if (memoryTier === "gb16") return { defaultTokens: 4, maxTokens: 8 };
    return isMaxOrUltra && memoryTier !== "gb24" && memoryTier !== "gb32-36"
      ? { defaultTokens: 6, maxTokens: 12 }
      : { defaultTokens: 5, maxTokens: 10 };
  }
  if (generation.isApple9OrNewer) {
    if (memoryTier === "gb16") return { defaultTokens: 4, maxTokens: 6 };
    return isMaxOrUltra ? { defaultTokens: 5, maxTokens: 8 } : { defaultTokens: 4, maxTokens: 8 };
  }
  return isMaxOrUltra && memoryTier !== "gb16" && memoryTier !== "gb24"
    ? { defaultTokens: 4, maxTokens: 8 }
    : { defaultTokens: 4, maxTokens: 6 };
}

export function resolveAppleSiliconHardwareProfile(input: AppleSiliconHardwareProfileInput): AppleSiliconHardwareProfile {
  const normalizedBrand = input.brandString.trim();
  const physicalMemoryBytes = Math.max(0, Math.floor(Number.isFinite(input.physicalMemoryBytes) ? input.physicalMemoryBytes : 0));
  const { generation, tier } = parseAppleSiliconBrandString(normalizedBrand);
  const memoryTier = classifyAppleSiliconMemoryTier(physicalMemoryBytes);
  const isApple = generation.isAppleSilicon;

  const nominalCeiling = Math.floor(physicalMemoryBytes / 4) * 3 + Math.floor(((physicalMemoryBytes % 4) * 3) / 4);
  const recWS = input.recommendedWorkingSetBytes;
  const safeCeiling =
    typeof recWS === "number" && Number.isFinite(recWS) && recWS > 0
      ? Math.min(nominalCeiling, Math.floor(recWS))
      : nominalCeiling;
  const reservedSystem = Math.max(0, physicalMemoryBytes - safeCeiling);

  const [targetSidecar, targetCache, targetScratch] = resolveNominalSlots(memoryTier, safeCeiling);
  const fixedNonPrimary = targetSidecar + targetCache + targetScratch;
  const fitsNominal = isApple && safeCeiling >= fixedNonPrimary + APPLE_SILICON_GIB;
  const scratchReserve = fitsNominal ? targetScratch : Math.min(APPLE_SILICON_GIB, Math.floor(safeCeiling / 8));
  const sidecarSlot = fitsNominal ? targetSidecar : 0;
  const prefixCache = fitsNominal ? targetCache : 0;
  const primarySlot = fitsNominal ? safeCeiling - fixedNonPrimary : Math.max(0, safeCeiling - scratchReserve);

  const inferredApple10 = input.supportsApple10 ?? generation.isApple10OrNewer;
  const inferredMetal4 =
    input.supportsMetal4 ?? (generation.isApple9OrNewer && (input.osMajor === undefined || input.osMajor >= 26));
  const effectiveApple10 = isApple && generation.isApple10OrNewer && inferredApple10;
  const effectiveMetal4 = isApple && generation.isApple9OrNewer && inferredMetal4;
  const apple10NAX = effectiveApple10 && effectiveMetal4;
  const preferMetalIO = isApple && generation.isApple9OrNewer;
  const keepCacheInRAM = isApple && prefixCache > 0;
  const prefillChunkSize = isApple && physicalMemoryBytes >= 28 * APPLE_SILICON_GIB ? 1024 : 512;
  const draftCaps = resolveSpeculativeDraftCaps(generation, tier, memoryTier);

  const primaryLLMBackend: PrimaryGPUBackend = !isApple
    ? "cpu"
    : apple10NAX
      ? "metal4-nax"
      : effectiveMetal4
        ? "metal4"
        : "metal3";
  const cpuMatrixUnit: CPUMatrixUnit = !isApple
    ? "none"
    : generation.isApple10OrNewer
      ? "sme2"
      : generation.kind === "m4"
        ? "sme"
        : "amx";
  const routing: AppleSiliconAcceleratorRouting = {
    primaryLLMBackend,
    aneComputeUnit: isApple ? "cpuAndNeuralEngine" : "disabled",
    aneOffloadEnabled: isApple,
    cpuMatrixUnit,
    accelerateCPUEnabled: isApple,
    videoToolboxDecodeEnabled: isApple,
    proResHardwareDecodeSupported: isApple && (generation.kind !== "m1" || tier === "pro" || tier === "max" || tier === "ultra"),
    interactiveStreamQoS: "userInteractive",
    backgroundIndexingQoS: "utility",
  };

  const isM5Max128GBFlagship = generation.kind === "m5" && tier === "max" && memoryTier === "gb128";
  const totalGiB = Math.floor(physicalMemoryBytes / APPLE_SILICON_GIB);
  const label = isM5Max128GBFlagship ? `${normalizedBrand} (128 GB Flagship UMA)` : `${normalizedBrand} (${totalGiB} GB UMA)`;
  const summaryDescription = !isApple
    ? `${normalizedBrand || "Unknown CPU"} (${totalGiB} GB): CPU fallback profile.`
    : `${label}: ${Math.floor(safeCeiling / APPLE_SILICON_GIB)} GB Metal ceiling (${Math.floor(primarySlot / APPLE_SILICON_GIB)} GB primary, ${Math.floor(sidecarSlot / APPLE_SILICON_GIB)} GB FIM sidecar, ${Math.floor(prefixCache / APPLE_SILICON_GIB)} GB RAM prefix cache); GPU=${routing.primaryLLMBackend}, MetalIO=${preferMetalIO ? "on" : "off"}, ANE=${routing.aneComputeUnit}, CPU=${routing.cpuMatrixUnit}.`;

  return {
    brandString: normalizedBrand,
    generation,
    tier,
    memoryTier,
    physicalMemoryBytes,
    safeWorkingSetCeilingBytes: safeCeiling,
    reservedSystemBytes: reservedSystem,
    primaryModelSlotBytes: primarySlot,
    pinnedSidecarSlotBytes: sidecarSlot,
    warmPrefixCacheBytes: prefixCache,
    metalScratchReserveBytes: scratchReserve,
    supportsApple10: effectiveApple10,
    supportsMetal4: effectiveMetal4,
    supportsApple10NAX: apple10NAX,
    supportsMoE8EFastPath: apple10NAX,
    requiresFrozenQ4SharedExpertForMoE8E: isApple && generation.isApple10OrNewer,
    preferMetalIOByDefault: preferMetalIO,
    keepCacheInRAM,
    prefillChunkSize,
    speculativeDraftDefaultTokens: draftCaps.defaultTokens,
    speculativeDraftMaxTokens: draftCaps.maxTokens,
    residencyRefreshIntervalMs: 1000,
    gpuCoreCount: typeof input.gpuCoreCount === "number" && input.gpuCoreCount > 0 ? Math.floor(input.gpuCoreCount) : null,
    pCoreCount: typeof input.pCoreCount === "number" && input.pCoreCount >= 0 ? Math.floor(input.pCoreCount) : null,
    eCoreCount: typeof input.eCoreCount === "number" && input.eCoreCount >= 0 ? Math.floor(input.eCoreCount) : null,
    isM5Max128GBFlagship,
    routing,
    summaryDescription,
  };
}

export function resolvePreferMetalIO(
  environment: Readonly<Record<string, string | undefined>>,
  defaultPreferMetalIO: boolean,
): boolean {
  const raw = environment[ORVLET_ENGINE_HARDWARE_ENV_KEYS.metalIO]?.trim();
  if (!raw) return defaultPreferMetalIO;
  return raw === "1";
}

export function clampSpeculativeDraftTokens(profile: AppleSiliconHardwareProfile, requested?: number | null): number {
  if (requested === undefined || requested === null) return profile.speculativeDraftDefaultTokens;
  if (!Number.isFinite(requested) || requested <= 0) return 0;
  return Math.min(Math.floor(requested), profile.speculativeDraftMaxTokens);
}

export function isMoE8EFastPathPreserved(
  profile: AppleSiliconHardwareProfile,
  routedBits: number,
  sharedExpertBits: number,
): boolean {
  return profile.supportsMoE8EFastPath && routedBits === 4 && sharedExpertBits === 4;
}

export function buildOrvletEngineHardwareEnv(
  profile: AppleSiliconHardwareProfile,
  existingEnv: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const defaults: Record<string, string> = {
    [ORVLET_ENGINE_HARDWARE_ENV_KEYS.metalIO]: profile.preferMetalIOByDefault ? "1" : "0",
    [ORVLET_ENGINE_HARDWARE_ENV_KEYS.residencyRefreshMs]: String(profile.residencyRefreshIntervalMs),
    [ORVLET_ENGINE_HARDWARE_ENV_KEYS.prefillChunkSize]: String(profile.prefillChunkSize),
    [ORVLET_ENGINE_HARDWARE_ENV_KEYS.specMaxDraftTokens]: String(profile.speculativeDraftMaxTokens),
    [ORVLET_ENGINE_HARDWARE_ENV_KEYS.keepCacheInRAM]: profile.keepCacheInRAM ? "1" : "0",
    [ORVLET_ENGINE_HARDWARE_ENV_KEYS.aneOffload]: profile.routing.aneOffloadEnabled ? "1" : "0",
    [ORVLET_ENGINE_HARDWARE_ENV_KEYS.wiredLimitBytes]: String(profile.safeWorkingSetCeilingBytes),
  };
  for (const key of Object.keys(defaults)) {
    const override = existingEnv[key]?.trim();
    if (override) defaults[key] = override;
  }
  return defaults;
}
