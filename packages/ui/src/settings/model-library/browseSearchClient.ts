// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Hub search & direct-repository helpers for Model library → Browse (Hugging Face + ModelScope).
 */
import type {
  OrvletEngineModelFormat,
  OrvletEngineModelHubSource,
  OrvletEngineSearchResult,
} from "@orvlet/shared";
import { describe } from "@/settings/local-models/localModelsShared.js";
import type { BrowseHubSelection } from "./BrowseSearchHeader.js";
import type { BrowseSortOrder, BrowseTaskFilter } from "./browseDiscovery.js";

export function detailsCacheKey(
  source: OrvletEngineModelHubSource,
  format: OrvletEngineModelFormat,
  id: string,
): string {
  return `${source}:${format}:${id}`;
}

export function sortMergedResults(
  entries: OrvletEngineSearchResult[],
  sort: BrowseSortOrder,
): OrvletEngineSearchResult[] {
  return [...entries].sort((left, right) => {
    if (sort === "likes") return right.likes - left.likes || right.downloads - left.downloads;
    if (sort === "lastModified") {
      const l = left.lastModified ? Date.parse(left.lastModified) : 0;
      const r = right.lastModified ? Date.parse(right.lastModified) : 0;
      return r - l || right.downloads - left.downloads;
    }
    return right.downloads - left.downloads || right.likes - left.likes;
  });
}

export function buildSyntheticDirectRepoResult(
  id: string,
  source: OrvletEngineModelHubSource,
  format: OrvletEngineModelFormat,
): OrvletEngineSearchResult {
  const [repoAuthor = ""] = id.split("/");
  return {
    id,
    author: repoAuthor,
    source,
    format,
    downloads: 0,
    likes: 0,
    gated: "false",
    tags: [],
    license: {
      spdx: null,
      name: "Inspect model card",
      category: "unknown",
      requiresAcceptance: false,
      summary: "Open the model card to inspect its license and files.",
    },
  };
}

export interface SearchModelsClient {
  searchOrvletEngineModels(query: {
    source: OrvletEngineModelHubSource;
    query: string;
    format: OrvletEngineModelFormat;
    author?: string;
    task?: string;
    sort: BrowseSortOrder;
  }): Promise<readonly OrvletEngineSearchResult[]>;
}

export async function executeHubSearch(
  client: SearchModelsClient,
  params: {
    source: BrowseHubSelection;
    query: string;
    format: OrvletEngineModelFormat;
    author: string;
    task: BrowseTaskFilter;
    sort: BrowseSortOrder;
  },
): Promise<{ results: readonly OrvletEngineSearchResult[]; warning: string | null }> {
  const baseQuery = {
    query: params.query,
    format: params.format,
    ...(params.author.trim() ? { author: params.author.trim() } : {}),
    ...(params.task !== "any" ? { task: params.task } : {}),
    sort: params.sort,
  };
  if (params.source !== "both") {
    const results = await client.searchOrvletEngineModels({ source: params.source, ...baseQuery });
    return { results, warning: null };
  }
  const [hfSettled, msSettled] = await Promise.allSettled([
    client.searchOrvletEngineModels({ source: "huggingface", ...baseQuery }),
    client.searchOrvletEngineModels({ source: "modelscope", ...baseQuery }),
  ]);
  const merged: OrvletEngineSearchResult[] = [];
  const errors: string[] = [];
  if (hfSettled.status === "fulfilled") {
    merged.push(...hfSettled.value.map((entry) => ({ ...entry, source: entry.source ?? "huggingface" })));
  } else {
    errors.push(`Hugging Face: ${describe(hfSettled.reason)}`);
  }
  if (msSettled.status === "fulfilled") {
    merged.push(...msSettled.value.map((entry) => ({ ...entry, source: entry.source ?? "modelscope" })));
  } else {
    errors.push(`ModelScope: ${describe(msSettled.reason)}`);
  }
  if (merged.length === 0 && errors.length > 0) {
    throw new Error(errors.join(" · "));
  }
  return {
    results: sortMergedResults(merged, params.sort),
    warning: errors.length > 0 ? errors.join(" · ") : null,
  };
}
