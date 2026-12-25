// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure metadata, capability, architecture, relative-age, offload-fit, and curated showcase helpers
 * for the Master-Detail Model Library Explore experience (Hugging Face + ModelScope). No I/O.
 */
import type {
  ModelFitEstimate,
  OrvletEngineModelDetails,
  OrvletEngineModelHubSource,
  OrvletEngineSearchResult,
} from "@orvlet/shared";
import { formatBytes } from "./modelLibraryShared.js";

export type ExploreCapability = "vision" | "tools" | "reasoning" | "coding" | "embedding" | "audio";

export interface OffloadStatus {
  readonly label: string;
  readonly tone: "emerald" | "amber" | "rose" | "neutral";
  readonly detail?: string;
}

const VERIFIED_PUBLISHERS = new Set([
  "qwen",
  "mlx-community",
  "google",
  "meta-llama",
  "deepseek-ai",
  "mistralai",
  "microsoft",
  "unsloth",
  "bartowski",
  "lmstudio-community",
  "liquidai",
  "minimaxai",
  "zai-org",
  "thudm",
  "nvidia",
  "allenai",
  "huggingfacetb",
  "openbmb",
  "baai",
  "01-ai",
  "internlm",
  "modelscope",
  "llm-research",
  "recursivesi",
  "nanbeige",
  "moonshotai",
  "stepfun-ai",
  "ibm-granite",
  "cohereforai",
]);

const ARCHITECTURE_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\bqwen[-_.]?3\.8\b/iu, label: "qwen3.8" },
  { pattern: /\bqwen[-_.]?3\.6\b/iu, label: "qwen3.6" },
  { pattern: /\bqwen[-_.]?3\.5\b/iu, label: "qwen3.5" },
  { pattern: /\bqwen[-_.]?3\b/iu, label: "qwen3" },
  { pattern: /\bqwen[-_.]?2\.5\b/iu, label: "qwen2.5" },
  { pattern: /\bqwen\b/iu, label: "qwen" },
  { pattern: /\bgemma[-_.]?4\b/iu, label: "gemma4" },
  { pattern: /\bgemma[-_.]?3\b/iu, label: "gemma3" },
  { pattern: /\bgemma[-_.]?2\b/iu, label: "gemma2" },
  { pattern: /\bllama[-_.]?4\b/iu, label: "llama4" },
  { pattern: /\bllama[-_.]?3\b/iu, label: "llama3" },
  { pattern: /\bdeepseek[-_.]?r1\b/iu, label: "deepseek_v3" },
  { pattern: /\bdeepseek[-_.]?v3\b/iu, label: "deepseek_v3" },
  { pattern: /\bdeepseek\b/iu, label: "deepseek" },
  { pattern: /\bmistral|mixtral|devstral|ministral\b/iu, label: "mistral" },
  { pattern: /\blfm[-_.]?2\b/iu, label: "lfm2" },
  { pattern: /\bglm[-_.]?4\b/iu, label: "glm4" },
  { pattern: /\bphi[-_.]?4\b/iu, label: "phi4" },
  { pattern: /\bphi[-_.]?3\b/iu, label: "phi3" },
  { pattern: /\bminimax\b/iu, label: "minimax" },
  { pattern: /\bsmollm\b/iu, label: "smollm" },
  { pattern: /\bgranite\b/iu, label: "granite" },
  { pattern: /\bnanbeige\b/iu, label: "nanbeige" },
  { pattern: /\bflint\b/iu, label: "flint" },
  { pattern: /\bbge\b/iu, label: "bert" },
  { pattern: /\bwhisper\b/iu, label: "whisper" },
];

export function isVerifiedPublisher(author: string | null | undefined, repoId?: string): boolean {
  const candidate = (author?.trim() || repoId?.split("/")[0] || "").toLowerCase();
  return Boolean(candidate && VERIFIED_PUBLISHERS.has(candidate));
}

export function hubModelWebUrl(id: string, source: OrvletEngineModelHubSource = "huggingface"): string {
  const cleanId = id.trim().replace(/^\/+/u, "");
  return source === "modelscope"
    ? `https://modelscope.cn/models/${cleanId}`
    : `https://huggingface.co/${cleanId}`;
}

export function formatExactCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "0";
  return Math.max(0, Math.round(value)).toLocaleString("en-US");
}

export function formatRelativeAge(isoDate: string | null | undefined, nowMs: number = Date.now()): string | null {
  if (!isoDate) return null;
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return null;
  const diffSeconds = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSeconds < 3600) return "Just now";
  const hours = Math.floor(diffSeconds / 3600);
  if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  const days = Math.floor(diffSeconds / 86_400);
  if (days === 1) return "1 day ago";
  if (days < 365) return `${days} days ago`;
  const years = Math.floor(days / 365);
  return years === 1 ? "1 year ago" : `${years} years ago`;
}

export function formatParameterScale(parameterCount: number | null | undefined, repoId: string): string | null {
  if (parameterCount && Number.isFinite(parameterCount) && parameterCount > 0) {
    if (parameterCount >= 1_000_000_000) {
      const billions = parameterCount / 1_000_000_000;
      const formatted = billions >= 10 ? Math.round(billions).toString() : billions.toFixed(1).replace(/\.0$/u, "");
      return `${formatted}B`;
    }
    if (parameterCount >= 1_000_000) {
      return `${Math.round(parameterCount / 1_000_000)}M`;
    }
  }
  const moeMatch = repoId.match(/(?:^|[-_/])(\d+(?:\.\d+)?[BM])[-_](A\d+(?:\.\d+)?[BM])(?=$|[-_/])/iu);
  if (moeMatch?.[1] && moeMatch[2]) {
    return `${moeMatch[1].toUpperCase()} ${moeMatch[2].toUpperCase()}`;
  }
  const effectiveMatch = repoId.match(/(?:^|[-_/])(E\d+(?:\.\d+)?B)(?=$|[-_/])/iu);
  if (effectiveMatch?.[1]) {
    return effectiveMatch[1].toUpperCase();
  }
  const sizeMatch = repoId.match(/(?:^|[-_/])(\d+(?:\.\d+)?[BM])(?=$|[-_/])/iu);
  if (sizeMatch?.[1]) {
    return sizeMatch[1].toUpperCase();
  }
  return null;
}

export function inferModelArchitecture(input: {
  id: string;
  architecture?: string | null;
  tags?: readonly string[];
}): string | null {
  if (input.architecture?.trim()) {
    return input.architecture.trim().toLowerCase().replace(/forcausallm$|forconditionalgeneration$/iu, "");
  }
  const haystack = [input.id, ...(input.tags ?? [])].join(" ");
  for (const candidate of ARCHITECTURE_PATTERNS) {
    if (candidate.pattern.test(haystack)) return candidate.label;
  }
  return null;
}

export function inferModelCapabilities(input: {
  id: string;
  pipelineTag?: string | null;
  tags?: readonly string[];
  capabilities?: readonly string[];
}): ExploreCapability[] {
  const set = new Set<ExploreCapability>();
  const rawCaps = (input.capabilities ?? []).map((entry) => entry.toLowerCase());
  const tags = (input.tags ?? []).map((entry) => entry.toLowerCase());
  const pipeline = (input.pipelineTag ?? "").toLowerCase();
  const idLower = input.id.toLowerCase();

  if (
    rawCaps.includes("vision") ||
    pipeline === "image-text-to-text" ||
    tags.some((tag) => tag.includes("vision") || tag.includes("multimodal") || tag.includes("vlm") || tag.includes("image-text")) ||
    /(?:^|[-_/])(vl|vlm|vision|pixtral|llava|gemma-?4|gemma-?3|qwen3\.?[568]|qwen2\.5-vl)(?=$|[-_/])/iu.test(idLower)
  ) {
    set.add("vision");
  }
  if (
    rawCaps.includes("tools") ||
    tags.some((tag) => tag.includes("tool") || tag.includes("function-calling") || tag.includes("agent")) ||
    /(?:qwen3|qwen2\.5|gemma-?4|llama-?3\.[123]|mistral|devstral|deepseek-v3|glm-?4|nanbeige|flint|lfm2)/iu.test(idLower)
  ) {
    set.add("tools");
  }
  if (
    rawCaps.includes("reasoning") ||
    tags.some((tag) => tag.includes("reasoning") || tag.includes("thinking") || tag.includes("cot")) ||
    /(?:thinking|reason|r1\b|qwq|qwen3|gemma-?4|deepseek-r1|o1|o3|nanbeige)/iu.test(idLower)
  ) {
    set.add("reasoning");
  }
  if (
    tags.some((tag) => tag.includes("code") || tag.includes("coding")) ||
    /(?:coder|codestral|devstral|starcoder|codegemma|flint)/iu.test(idLower)
  ) {
    set.add("coding");
  }
  if (
    rawCaps.includes("embedding") ||
    pipeline === "feature-extraction" ||
    pipeline === "sentence-similarity" ||
    tags.some((tag) => tag.includes("embedding") || tag.includes("sentence-transformers")) ||
    /(?:embed|bge-|e5-|gte-|nomic-embed)/iu.test(idLower)
  ) {
    set.add("embedding");
  }
  if (
    pipeline.includes("audio") ||
    pipeline.includes("speech") ||
    /(?:whisper|parakeet|kokoro|audio|speech)/iu.test(idLower)
  ) {
    set.add("audio");
  }
  return [...set];
}

/**
 * Extracts a clean 1-2 sentence summary from a live Hugging Face / ModelScope README card.
 */
export function extractReadmeSummary(card: string | null | undefined): string | null {
  if (!card) return null;
  const withoutFrontmatter = card.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/u, "");
  const lines = withoutFrontmatter.split(/\r?\n/u);
  const paragraphLines: string[] = [];
  let inCodeFence = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    if (!line) {
      if (paragraphLines.length > 0) break;
      continue;
    }
    if (
      line.startsWith("#") ||
      line.startsWith("!") ||
      line.startsWith("[![") ||
      line.startsWith("<") ||
      line.startsWith("|") ||
      line.startsWith("---") ||
      line.startsWith("===") ||
      line.startsWith(">") ||
      /^[-*+]\s+/u.test(line)
    ) {
      if (paragraphLines.length > 0) break;
      continue;
    }
    paragraphLines.push(line);
    if (paragraphLines.join(" ").length >= 220) break;
  }

  if (paragraphLines.length === 0) return null;
  const cleaned = paragraphLines
    .join(" ")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/\*([^*]+)\*/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length < 18) return null;
  return cleaned.length > 260 ? `${cleaned.slice(0, 257).trimEnd()}…` : cleaned;
}

export function synthesizeSearchSummary(result: OrvletEngineSearchResult, details?: OrvletEngineModelDetails | null): string {
  const direct = details?.description?.trim() || result.description?.trim();
  if (direct) return direct;
  const fromCard = extractReadmeSummary(details?.card);
  if (fromCard) return fromCard;

  const caps = inferModelCapabilities({
    id: result.id,
    pipelineTag: details?.pipelineTag ?? result.pipelineTag,
    tags: result.tags,
    capabilities: details?.capabilities ?? result.capabilities,
  });
  const params = formatParameterScale(details?.parameterCount ?? result.parameterCount, result.id);
  const quant = details?.quantization ?? result.quantization;
  const format = result.format === "gguf" ? "GGUF" : "MLX";
  const capText = caps.length > 0
    ? caps
        .slice(0, 3)
        .map((cap) => (cap === "tools" ? "tool calling" : cap === "vision" ? "vision" : cap))
        .join(", ")
    : "local chat & generation";
  const prefix = [params, format, quant].filter(Boolean).join(" ");
  return `${prefix ? `${prefix} model` : "Local model"} for ${capText}.`;
}

export function offloadFitSummary(
  estimate: ModelFitEstimate,
  memoryTotalBytes: number | undefined,
): OffloadStatus {
  const required = estimate.requiredBytes;
  const totalLabel = memoryTotalBytes ? formatBytes(memoryTotalBytes) : undefined;
  if (estimate.level === "fits") {
    return {
      label: "Full GPU offload",
      tone: "emerald",
      ...(required !== undefined && totalLabel
        ? { detail: `${formatBytes(required)} est. on ${totalLabel} unified memory` }
        : {}),
    };
  }
  if (estimate.level === "tight") {
    return {
      label: "Tight unified memory fit",
      tone: "amber",
      ...(required !== undefined && totalLabel
        ? { detail: `${formatBytes(required)} est. — reduce context for extra headroom` }
        : {}),
    };
  }
  if (estimate.level === "too-large") {
    return {
      label: "Exceeds this Mac's memory",
      tone: "rose",
      ...(required !== undefined && totalLabel
        ? { detail: `${formatBytes(required)} est. exceeds ${totalLabel} unified memory` }
        : {}),
    };
  }
  return {
    label: "Inspect live card for exact fit",
    tone: "neutral",
    detail: "Reads config & variant sizes before downloading",
  };
}
