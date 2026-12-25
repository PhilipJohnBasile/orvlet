// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Local zero-network starter picks built from Orvlet's verified trio roles + flagship Apple Silicon
 * Hugging Face & ModelScope families. Selecting one fills the right-pane inspector locally without
 * making any network request until the user explicitly inspects live or searches.
 */
import {
  MODEL_TRIO_ROLES,
  WISP21_PRO_APPROX_BYTES,
  WISP21_PRO_REPOSITORY,
  WISP2_DOWNLOAD_BYTES,
  WISP2_REPOSITORY,
  formatModelDisplayName,
  type OrvletEngineModelFormat,
  type OrvletEngineModelHubSource,
} from "@orvlet/shared";
import { formatBytes } from "./modelLibraryShared.js";
import {
  inferModelArchitecture,
  inferModelCapabilities,
  type ExploreCapability,
} from "./exploreModelMeta.js";

export interface CuratedExploreEntry {
  readonly id: string;
  readonly displayName: string;
  readonly source: OrvletEngineModelHubSource;
  readonly modelScopeId?: string;
  readonly format: OrvletEngineModelFormat;
  readonly quantization: string;
  readonly approxBytes: number;
  readonly parameterCount: number;
  readonly contextTokens: number;
  readonly architecture: string;
  readonly licenseName: string;
  readonly summary: string;
  readonly highlights: readonly string[];
  readonly capabilities: readonly ExploreCapability[];
  readonly roleBadge: string;
  readonly searchQuery: string;
}

export function buildCuratedExploreEntries(): readonly CuratedExploreEntry[] {
  const trioEntries: CuratedExploreEntry[] = MODEL_TRIO_ROLES.map((role) => ({
    id: role.repository,
    displayName: formatModelDisplayName(role.repository),
    source: "huggingface",
    format: role.format,
    quantization: role.quant,
    approxBytes: role.approxBytes,
    parameterCount:
      role.role === "fast" ? 32_000_000_000 : role.role === "deep" ? 180_000_000_000 : 33_000_000_000,
    contextTokens: role.role === "deep" ? 262_144 : 131_072,
    architecture: inferModelArchitecture({ id: role.repository }) ?? "transformer",
    licenseName: role.license,
    summary: role.description,
    highlights: [
      `Recommended for Orvlet's ${role.label} agent role (${role.quant}).`,
      `Estimated footprint: ${formatBytes(role.approxBytes)} · License: ${role.license}.`,
      "Click Inspect & get to fetch exact commit checksums, variants, and README from Hugging Face.",
    ],
    capabilities: inferModelCapabilities({ id: role.repository }),
    roleBadge: `${role.label} pick`,
    searchQuery: formatModelDisplayName(role.repository).split(" ")[0] ?? role.label,
  }));

  const extraCurated: CuratedExploreEntry[] = [
    {
      id: WISP21_PRO_REPOSITORY,
      displayName: "Wisp-2.1 1.5B Pro",
      source: "huggingface",
      format: "mlx",
      quantization: "8-bit",
      approxBytes: WISP21_PRO_APPROX_BYTES,
      parameterCount: 1_500_000_000,
      contextTokens: 32_768,
      architecture: "qwen2",
      licenseName: "Apache-2.0",
      summary: "Pure full-attention Qwen2.5-Coder 1.5B FIM model with a native EAGLE-3 v2 speculative drafter for editor ghost text.",
      highlights: [
        "Runs natively in Orvlet Engine via /v1/fim/completions with EAGLE-3 v2 3-tap drafting, suffix PLD, and Pure-FA LCP prefix caching.",
        "Apache-2.0 (~1.62 GiB) for Apple Silicon Macs with 8 GB+ unified memory; also works via a local Model Library folder or Wisp FIM server.",
      ],
      capabilities: ["coding"],
      roleBadge: "Editor FIM Pro",
      searchQuery: "Wisp-2.1",
    },
    {
      id: WISP2_REPOSITORY,
      displayName: "Wisp-2 0.8B",
      source: "huggingface",
      format: "mlx",
      quantization: "8-bit",
      approxBytes: WISP2_DOWNLOAD_BYTES,
      parameterCount: 800_000_000,
      contextTokens: 262_144,
      architecture: "qwen3_5",
      licenseName: "Apache-2.0",
      summary: "Local fill-in-the-middle autocomplete for the file editor.",
      highlights: ["Uses Qwen fill-in-the-middle tokens.", "Get the pinned MLX build from the Starter shelf or AI completions settings."],
      capabilities: ["coding"],
      roleBadge: "Editor FIM",
      searchQuery: "Wisp-2",
    },
    {
      id: "mlx-community/Qwen3-30B-A3B-4bit",
      modelScopeId: "Qwen/Qwen3-30B-A3B",
      displayName: "Qwen3 30B A3B",
      source: "huggingface",
      format: "mlx",
      quantization: "4-bit",
      approxBytes: 17.2 * 1024 ** 3,
      parameterCount: 30_000_000_000,
      contextTokens: 131_072,
      architecture: "qwen3",
      licenseName: "Apache-2.0",
      summary: "Sparse MoE model with 3B active parameters for fast reasoning, coding, and tool use.",
      highlights: [
        "Mixture-of-Experts (30B total / 3B active) delivers high decode speed on Apple Silicon.",
        "Supports hybrid thinking/non-thinking modes and native agentic tool calling.",
        "Available on both Hugging Face and ModelScope.",
      ],
      capabilities: ["tools", "reasoning", "coding"],
      roleBadge: "Apple Silicon MoE",
      searchQuery: "Qwen3",
    },
    {
      id: "mlx-community/gemma-3-12b-it-4bit",
      modelScopeId: "LLM-Research/gemma-3-12b-it",
      displayName: "Gemma 3 12B",
      source: "huggingface",
      format: "mlx",
      quantization: "4-bit",
      approxBytes: 7.4 * 1024 ** 3,
      parameterCount: 12_000_000_000,
      contextTokens: 131_072,
      architecture: "gemma3",
      licenseName: "Gemma License",
      summary: "Multimodal 12B vision-language model built for everyday local chat and visual analysis.",
      highlights: [
        "Native image + text understanding in a compact 7.4 GB 4-bit MLX checkpoint.",
        "128K context window suitable for long documents and screenshots.",
        "Available on both Hugging Face and ModelScope.",
      ],
      capabilities: ["vision", "tools"],
      roleBadge: "Vision & chat",
      searchQuery: "Gemma-3",
    },
    {
      id: "Qwen/Qwen3-8B-MLX-4bit",
      modelScopeId: "Qwen/Qwen3-8B-MLX-4bit",
      displayName: "Qwen3 8B",
      source: "modelscope",
      format: "mlx",
      quantization: "4-bit",
      approxBytes: 4.8 * 1024 ** 3,
      parameterCount: 8_000_000_000,
      contextTokens: 131_072,
      architecture: "qwen3",
      licenseName: "Apache-2.0",
      summary: "Compact 8B dense model on ModelScope & Hugging Face with fast reasoning and tool calling.",
      highlights: [
        "Comfortable fit even on 16 GB unified-memory Macs with generous KV cache headroom.",
        "First-class ModelScope and Hugging Face repository support with SHA-256 verification.",
        "Strong multilingual, coding, and structured JSON tool-calling performance.",
      ],
      capabilities: ["tools", "reasoning", "coding"],
      roleBadge: "ModelScope pick",
      searchQuery: "Qwen3",
    },
    {
      id: "mlx-community/DeepSeek-R1-Distill-Qwen-14B-4bit",
      modelScopeId: "deepseek-ai/DeepSeek-R1-Distill-Qwen-14B",
      displayName: "DeepSeek R1 Distill 14B",
      source: "huggingface",
      format: "mlx",
      quantization: "4-bit",
      approxBytes: 8.6 * 1024 ** 3,
      parameterCount: 14_000_000_000,
      contextTokens: 131_072,
      architecture: "deepseek",
      licenseName: "MIT",
      summary: "MIT-licensed step-by-step reasoning specialist distilled from DeepSeek-R1.",
      highlights: [
        "Excels at math, architecture planning, and multi-step debugging locally.",
        "Permissive MIT license with 8.6 GB 4-bit footprint on Apple Silicon.",
      ],
      capabilities: ["reasoning", "coding"],
      roleBadge: "Reasoning",
      searchQuery: "DeepSeek",
    },
    {
      id: "LiquidAI/LFM2-24B-A2B-MLX-4bit",
      displayName: "LFM2 24B A2B",
      source: "huggingface",
      format: "mlx",
      quantization: "4-bit",
      approxBytes: 13.4 * 1024 ** 3,
      parameterCount: 24_000_000_000,
      contextTokens: 32_768,
      architecture: "lfm2",
      licenseName: "LFM Open License v1.0",
      summary: "Hybrid sparse model from Liquid AI designed for fast on-device agentic tool calling.",
      highlights: [
        "Hybrid architecture with 2B active parameters delivers ultra-low latency on Apple Silicon.",
        "Purpose-built for structured function calling and local automation workflows.",
      ],
      capabilities: ["tools", "coding"],
      roleBadge: "Hybrid MoE",
      searchQuery: "LFM2",
    },
    {
      id: "mlx-community/Mistral-Small-3.1-24B-Instruct-2503-4bit",
      modelScopeId: "mistralai/Mistral-Small-3.1-24B-Instruct-2503",
      displayName: "Mistral Small 3.1 24B",
      source: "huggingface",
      format: "mlx",
      quantization: "4-bit",
      approxBytes: 13.8 * 1024 ** 3,
      parameterCount: 24_000_000_000,
      contextTokens: 131_072,
      architecture: "mistral3",
      licenseName: "Apache-2.0",
      summary: "Apache-2.0 multimodal 24B model with strong vision, multilingual, and tool-use accuracy.",
      highlights: [
        "Permissive Apache-2.0 license with 128K context and native image understanding.",
        "Available on both Hugging Face and ModelScope.",
      ],
      capabilities: ["vision", "tools"],
      roleBadge: "Apache-2.0",
      searchQuery: "Mistral-Small",
    },
  ];

  return [...trioEntries, ...extraCurated];
}
