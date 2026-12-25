/**
 * Pure discovery helpers for Model library → Browse:
 * - Parse pasted Hugging Face / ModelScope URLs or `owner/repo` IDs
 * - Quick-discover chips (Trending, Most downloaded, Qwen3, Gemma 3, Llama 3, DeepSeek, Coding, Vision, Embeddings, Small)
 */
import type { OrvletEngineModelHubSource } from "@orvlet/shared";
import type { SizeFilter } from "./modelLibraryShared.js";

export type BrowseTaskFilter = "any" | "text-generation" | "image-text-to-text" | "feature-extraction";
export type BrowseSortOrder = "downloads" | "likes" | "trendingScore" | "lastModified";

export interface ParsedHubInput {
  query: string;
  source?: OrvletEngineModelHubSource;
  directRepo?: string;
}

const REPO_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/**
 * Normalises a search input that may be a free-text query, an `owner/repo` identifier, or a pasted
 * Hugging Face / ModelScope URL. Never performs network requests.
 */
export function parseHubQueryInput(raw: string): ParsedHubInput {
  const trimmed = raw.trim();
  if (!trimmed) return { query: "" };

  // Hugging Face URLs: https://huggingface.co/owner/repo(/tree/...)
  const hfMatch = trimmed.match(/^https?:\/\/(?:www\.)?(?:huggingface\.co|hf-mirror\.com)\/([^/?#]+\/[^/?#]+)/iu);
  if (hfMatch?.[1]) {
    const repo = hfMatch[1].replace(/\.git$/iu, "");
    if (REPO_ID_PATTERN.test(repo)) {
      return { query: repo, source: "huggingface", directRepo: repo };
    }
  }

  // ModelScope URLs: https://modelscope.cn/models/owner/repo(/summary...)
  const msMatch = trimmed.match(/^https?:\/\/(?:www\.)?modelscope\.cn\/models\/([^/?#]+\/[^/?#]+)/iu);
  if (msMatch?.[1]) {
    const repo = msMatch[1].replace(/\.git$/iu, "");
    if (REPO_ID_PATTERN.test(repo)) {
      return { query: repo, source: "modelscope", directRepo: repo };
    }
  }

  if (REPO_ID_PATTERN.test(trimmed)) {
    return { query: trimmed, directRepo: trimmed };
  }

  return { query: trimmed };
}

export interface BrowseQuickSearchPreset {
  id: string;
  label: string;
  query: string;
  task: BrowseTaskFilter;
  sort: BrowseSortOrder;
  size: SizeFilter;
}

export const BROWSE_QUICK_SEARCHES: readonly BrowseQuickSearchPreset[] = [
  { id: "trending", label: "Trending", query: "", task: "text-generation", sort: "trendingScore", size: "any" },
  { id: "popular", label: "Popular", query: "", task: "text-generation", sort: "downloads", size: "any" },
  { id: "qwen3", label: "Qwen3", query: "Qwen3", task: "text-generation", sort: "downloads", size: "any" },
  { id: "gemma3", label: "Gemma 3", query: "Gemma-3", task: "text-generation", sort: "downloads", size: "any" },
  { id: "llama3", label: "Llama 3", query: "Llama-3", task: "text-generation", sort: "downloads", size: "any" },
  { id: "deepseek", label: "DeepSeek", query: "DeepSeek", task: "text-generation", sort: "downloads", size: "any" },
  { id: "coding", label: "Coding", query: "Coder", task: "text-generation", sort: "downloads", size: "any" },
  { id: "vision", label: "Vision", query: "", task: "image-text-to-text", sort: "downloads", size: "any" },
  { id: "embeddings", label: "Embeddings", query: "", task: "feature-extraction", sort: "downloads", size: "any" },
  { id: "small", label: "Small <2 GB", query: "", task: "text-generation", sort: "downloads", size: "2" },
];
