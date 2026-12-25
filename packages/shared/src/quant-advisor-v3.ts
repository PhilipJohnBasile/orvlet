// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Quantization Advisors V3 (row 3274, specs/quantization-advisors-v3.md):
// 1. Unsloth Dynamic V3.1 (UD-*) mixed-precision metadata parser & UI badging.
// 2. Apple Silicon Q4_0/Q8_0 uniform-block bandwidth-alignment hints vs irregular K-quants.
// 3. MoE Over-Quantization Crossover Warnings for <= IQ2/Q2 on large MoEs (>= 80B).
// Pure, 100% deterministic offline analysis; zero I/O and zero network requests.
import { estimateWeightsBytes, macMemoryTierGB, quantizationBitsPerWeight } from "./local-model-fit.js";
import {
  canonicalizeUdKey,
  displayUdScheme,
  parseUnslothDynamicMetadata,
  UD_TOKEN_REGEX,
  UNSLOTH_DYNAMIC_BPW,
  type UnslothDynamicMetadata,
} from "./quant-advisor-v3-unsloth.js";

export * from "./quant-advisor-v3-unsloth.js";

const GIB = 1024 ** 3;
const LARGE_MOE_MIN_PARAMS = 80_000_000_000;
const STANDARD_QUANT_REGEX = /\b(IQ[1-4]_(?:XXS|XS|S|M|NL)|Q[2-8]_K(?:_(?:XL|L|M|S))?|Q[458]_[01]|TQ[12]_0|BF16|F16|F32)\b/iu;

export interface AppleSiliconAlignmentHint {
  readonly alignment: "aligned" | "irregular-superblock";
  readonly quantization: string;
  readonly badgeLabel: string;
  readonly headline: string;
  readonly detail: string;
  readonly alignedAlternatives: readonly string[];
}

export interface MoeCrossoverWarning {
  readonly severity: "high" | "warning";
  readonly headline: string;
  readonly detail: string;
  readonly selectedQuant: string;
  readonly effectiveBpw: number;
  readonly totalParameters: number;
  readonly estimatedWeightsGb: number;
  readonly ramTierGb: number;
  readonly alternativeRange: string;
}

export interface QuantAdvisorV3Input {
  readonly repositoryId?: string | null;
  readonly variantName?: string | null;
  readonly quantization?: string | null;
  readonly architecture?: string | null;
  readonly parameterCount?: number | null;
  readonly activeParameterCount?: number | null;
  readonly isMoe?: boolean;
  readonly variantBytes?: number | null;
  readonly totalMemoryBytes?: number | null;
  readonly card?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly availableVariants?: readonly { readonly name: string; readonly quantization?: string | null }[];
  readonly isAppleSilicon?: boolean;
}

export interface QuantAdvisorV3Result {
  readonly effectiveBpw?: number;
  readonly unslothDynamic: UnslothDynamicMetadata | null;
  readonly appleSiliconAlignment: AppleSiliconAlignmentHint | null;
  readonly moeCrossoverWarning: MoeCrossoverWarning | null;
}

function extractCanonicalQuant(quantization?: string | null, variantName?: string | null): string | null {
  const haystack = [quantization ?? "", variantName ?? ""].join(" ");
  const ud = UD_TOKEN_REGEX.exec(haystack);
  if (ud?.[1]) return displayUdScheme(canonicalizeUdKey(ud[1]));
  const standard = STANDARD_QUANT_REGEX.exec(haystack);
  return standard?.[1] ? standard[1].toUpperCase() : null;
}

export function analyzeAppleSiliconQuantAlignment(input: {
  readonly quantization?: string | null;
  readonly variantName?: string | null;
  readonly availableVariants?: readonly { readonly name: string; readonly quantization?: string | null }[];
  readonly isAppleSilicon?: boolean;
}): AppleSiliconAlignmentHint | null {
  if (input.isAppleSilicon === false) return null;
  const quant = extractCanonicalQuant(input.quantization, input.variantName);
  if (!quant) return null;
  const normalized = quant.replace(/^UD-/u, "");
  const alignedAlternatives = (input.availableVariants ?? [])
    .filter((entry) => {
      const q = extractCanonicalQuant(entry.quantization, entry.name)?.replace(/^UD-/u, "");
      return q === "Q4_0" || q === "Q8_0";
    })
    .map((entry) => entry.name);

  if (normalized === "Q4_0" || normalized === "Q8_0") {
    return {
      alignment: "aligned",
      quantization: quant,
      badgeLabel: `Apple Silicon ${normalized} aligned`,
      headline: `${normalized} uses uniform 32-weight blocks aligned to Apple Silicon memory bandwidth`,
      detail:
        normalized === "Q4_0"
          ? "Uniform 32-element blocks minimize Metal dequantization overhead vs irregular K-quants, favoring decode throughput with a small quality tradeoff vs Q4_K_M / UD-Q4_K_XL."
          : "Uniform 32-element 8-bit blocks map cleanly to Apple Silicon unified-memory bandwidth with near-lossless precision.",
      alignedAlternatives: [],
    };
  }
  if (/^(?:IQ[1-4]_|Q[2-6]_K)/u.test(normalized)) {
    const altNote =
      alignedAlternatives.length > 0
        ? ` Uniform Q4_0/Q8_0 option${alignedAlternatives.length === 1 ? "" : "s"} in this repo: ${alignedAlternatives.slice(0, 2).join(", ")}.`
        : " Compare against Q4_0 or Q8_0 when prioritizing raw Apple Silicon unified-memory decode bandwidth.";
    return {
      alignment: "irregular-superblock",
      quantization: quant,
      badgeLabel: "Irregular K/IQ blocks",
      headline: `${quant} uses irregular super-blocks rather than uniform Q4_0/Q8_0 blocks`,
      detail: `Super-block K-quants and IQ lookup tables improve quality per bit but require extra Metal unpacking overhead compared to Apple Silicon-aligned Q4_0/Q8_0 blocks.${altNote}`,
      alignedAlternatives,
    };
  }
  return null;
}

function inferParametersFromName(text: string): { total?: number; active?: number; isMoe: boolean } {
  const activeMatch = /(?:^|[-_/\s])(\d+(?:\.\d+)?)B[-_]?A(\d+(?:\.\d+)?)B(?=$|[-_/\s.])/iu.exec(text);
  if (activeMatch?.[1] && activeMatch[2]) {
    return { total: Number(activeMatch[1]) * 1e9, active: Number(activeMatch[2]) * 1e9, isMoe: true };
  }
  const mixtralMatch = /(?:^|[-_/\s])(\d+)x(\d+(?:\.\d+)?)B(?=$|[-_/\s.])/iu.exec(text);
  if (mixtralMatch?.[1] && mixtralMatch[2]) {
    return { total: Number(mixtralMatch[1]) * Number(mixtralMatch[2]) * 1e9, isMoe: true };
  }
  const sizeMatch = /(?:^|[-_/\s])(\d+(?:\.\d+)?)B(?=$|[-_/\s.])/iu.exec(text);
  const hasMoeWord = /\b(?:moe|mixtral|deepseek[-_]?v[234]|deepseek[-_]?r1|hy4|qwen3\.8[-_]?flash|qwen3[-_]?coder[-_]?next|glm[-_]?4\.5|glm[-_]?5)\b/iu.test(text);
  return { total: sizeMatch?.[1] ? Number(sizeMatch[1]) * 1e9 : undefined, isMoe: hasMoeWord };
}

export function isExtremeLowBitQuant(quant: string | null | undefined, effectiveBpw?: number): boolean {
  if (!quant) return false;
  const normalized = quant.trim().toUpperCase().replace(/^UD[-_]/u, "").replace(/-/gu, "_");
  if (/^(?:IQ1_|IQ2_|Q2_K|TQ1_|TQ2_)/u.test(normalized)) return true;
  return effectiveBpw !== undefined && Number.isFinite(effectiveBpw) && effectiveBpw <= 2.75;
}

export function evaluateMoeOverQuantizationCrossover(input: {
  readonly repositoryId?: string | null;
  readonly variantName?: string | null;
  readonly architecture?: string | null;
  readonly parameterCount?: number | null;
  readonly activeParameterCount?: number | null;
  readonly isMoe?: boolean;
  readonly quantization?: string | null;
  readonly variantBytes?: number | null;
  readonly totalMemoryBytes?: number | null;
}): MoeCrossoverWarning | null {
  const quant = extractCanonicalQuant(input.quantization, input.variantName);
  if (!quant) return null;
  const udKey = canonicalizeUdKey(quant);
  const effectiveBpw = UNSLOTH_DYNAMIC_BPW[udKey] ?? quantizationBitsPerWeight(quant.replace(/^UD-/u, "")) ?? undefined;
  if (!isExtremeLowBitQuant(quant, effectiveBpw)) return null;

  const nameHint = inferParametersFromName([input.repositoryId ?? "", input.variantName ?? "", input.architecture ?? ""].join(" "));
  const archIsMoe = Boolean(input.architecture && /moe|mixtral|deepseek_v[234]|bailingmoe|hy4|glm.*moe/iu.test(input.architecture));
  const totalParameters = input.parameterCount && input.parameterCount > 0 ? input.parameterCount : nameHint.total;
  const isMoe =
    input.isMoe === true ||
    archIsMoe ||
    nameHint.isMoe ||
    Boolean(input.activeParameterCount && totalParameters && input.activeParameterCount < totalParameters);

  if (!isMoe || !totalParameters || totalParameters < LARGE_MOE_MIN_PARAMS) return null;

  const bpw = effectiveBpw ?? 2.3;
  const estimatedBytes =
    input.variantBytes && input.variantBytes > 0
      ? input.variantBytes
      : (estimateWeightsBytes(totalParameters, bpw) ?? Math.round((totalParameters * bpw) / 8));
  const estimatedWeightsGb = Number((estimatedBytes / GIB).toFixed(1));
  const detectedTier = macMemoryTierGB(input.totalMemoryBytes ?? undefined);
  const ramTierGb = detectedTier ?? (estimatedWeightsGb <= 24 ? 32 : estimatedWeightsGb <= 48 ? 64 : estimatedWeightsGb <= 96 ? 128 : 192);
  const severity: "high" | "warning" = /^(?:UD-)?(?:IQ1_|TQ1_)/u.test(quant) || bpw < 2.0 ? "high" : "warning";
  const paramsLabel = `${Math.round(totalParameters / 1e9)}B`;
  const alternativeRange = ramTierGb >= 64 && estimatedWeightsGb >= 36 ? "27B–35B (or 70B) at 4-bit" : "27B–35B at 4-bit";

  return {
    severity,
    headline: "Over-quantization crossover warning",
    detail:
      `Quantizing a ${paramsLabel} MoE down to ${quant} (~${bpw.toFixed(2)} bpw, ~${estimatedWeightsGb} GB weights) often degrades expert routing, coding, and tool-call accuracy more than running a mid-sized ${alternativeRange} model (~16–22 GB weights) in the same ${ramTierGb} GB RAM tier. Rule-based heuristic, not a checkpoint benchmark.`,
    selectedQuant: quant,
    effectiveBpw: bpw,
    totalParameters,
    estimatedWeightsGb,
    ramTierGb,
    alternativeRange,
  };
}

export function adviseQuantizationV3(input: QuantAdvisorV3Input): QuantAdvisorV3Result {
  const unslothDynamic = parseUnslothDynamicMetadata(input);
  const appleSiliconAlignment = analyzeAppleSiliconQuantAlignment(input);
  const moeCrossoverWarning = evaluateMoeOverQuantizationCrossover(input);
  const quant = extractCanonicalQuant(input.quantization, input.variantName);
  const effectiveBpw =
    unslothDynamic?.effectiveBpw ?? (quant ? quantizationBitsPerWeight(quant.replace(/^UD-/u, "")) : undefined);
  return {
    ...(effectiveBpw !== undefined ? { effectiveBpw } : {}),
    unslothDynamic,
    appleSiliconAlignment,
    moeCrossoverWarning,
  };
}
