// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure mapping from the public model/release APIs to the model-watch intake schema (ledger row 2302;
// specs/model-watch-digest-row-2302.md). The network fetch lives in scripts/model-watch-fetch.mts;
// everything here is deterministic and covered by tests/model-watch-fetch-row2302.test.ts.

import type { ModelWatchEntry, ModelWatchLicence } from "./model-watch-digest.js";

const GIB = 1024 ** 3;

export interface HuggingFaceModel {
  id: string;
  author?: string;
  pipeline_tag?: string;
  tags?: string[];
  createdAt?: string;
  lastModified?: string;
  gated?: boolean | string;
  private?: boolean;
  cardData?: Record<string, unknown>;
  safetensors?: { total?: number };
}

export interface HuggingFaceTreeEntry {
  type?: string;
  path: string;
  size?: number;
}

export interface GitHubRepository {
  name: string;
  full_name: string;
  owner?: { login?: string };
  license?: { spdx_id?: string };
}

export interface GitHubRelease {
  tag_name?: string;
  name?: string;
  body?: string;
  draft?: boolean;
  published_at?: string;
  html_url?: string;
  assets?: { name?: string; size?: number }[];
}

/** SPDX-ish licence ids the digest can name without guessing; anything else stays unknown. */
const LICENCES = new Map<string, Omit<ModelWatchLicence, "id">>([
  ["mit", { name: "MIT", category: "permissive", summary: "The MIT licence permits use, change and redistribution with the copyright notice." }],
  ["apache-2.0", { name: "Apache License 2.0", category: "permissive", summary: "Apache-2.0 permits use, change and redistribution with notices and a patent grant." }],
  ["bsd-3-clause", { name: "BSD 3-Clause", category: "permissive", summary: "BSD-3-Clause permits use and redistribution with the notice and no endorsement claim." }],
  ["bsd-2-clause", { name: "BSD 2-Clause", category: "permissive", summary: "BSD-2-Clause permits use and redistribution with the copyright notice." }],
  ["isc", { name: "ISC", category: "permissive", summary: "The ISC licence permits use and redistribution with the copyright notice." }],
  ["unlicense", { name: "The Unlicense", category: "permissive", summary: "The Unlicense places the work in the public domain." }],
  ["cc0-1.0", { name: "CC0 1.0", category: "permissive", summary: "CC0 waives copyright to the extent the law allows." }],
  ["cc-by-4.0", { name: "CC BY 4.0", category: "permissive", summary: "CC BY 4.0 permits use with attribution." }],
  ["cc-by-sa-4.0", { name: "CC BY-SA 4.0", category: "copyleft", summary: "CC BY-SA 4.0 requires attribution and share-alike terms." }],
  ["gpl-3.0", { name: "GNU GPL 3.0", category: "copyleft", summary: "GPL-3.0 requires derivative works to keep the same licence." }],
  ["gpl-2.0", { name: "GNU GPL 2.0", category: "copyleft", summary: "GPL-2.0 requires derivative works to keep the same licence." }],
  ["agpl-3.0", { name: "GNU AGPL 3.0", category: "copyleft", summary: "AGPL-3.0 extends GPL terms to network use." }],
  ["lgpl-3.0", { name: "GNU LGPL 3.0", category: "copyleft", summary: "LGPL-3.0 allows linking with separate terms but keeps the library copyleft." }],
  ["mpl-2.0", { name: "Mozilla Public License 2.0", category: "copyleft", summary: "MPL-2.0 keeps modified files under MPL-2.0." }],
  ["llama3", { name: "Llama 3 Community License", category: "restrictive", summary: "The Llama 3 licence adds acceptable-use, naming and 700M-user terms." }],
  ["llama3.1", { name: "Llama 3.1 Community License", category: "restrictive", summary: "The Llama 3.1 licence adds acceptable-use, naming and 700M-user terms." }],
  ["llama3.2", { name: "Llama 3.2 Community License", category: "restrictive", summary: "The Llama 3.2 licence adds acceptable-use, naming and 700M-user terms." }],
  ["llama4", { name: "Llama 4 Community License", category: "restrictive", summary: "The Llama 4 licence adds acceptable-use, naming and monthly-user terms." }],
  ["gemma", { name: "Gemma Terms of Use", category: "restrictive", summary: "The Gemma terms add use restrictions and a redistribution notice." }],
  ["cc-by-nc-4.0", { name: "CC BY-NC 4.0", category: "restrictive", summary: "CC BY-NC 4.0 forbids commercial use." }],
]);

/** Maps a declared licence id to the digest's licence, or unknown. */
export function licenceFor(id: string | undefined): ModelWatchLicence {
  const key = String(id ?? "").trim().toLowerCase();
  const known = LICENCES.get(key);
  if (known) return { id: key, ...known };
  if (!key) {
    return { id: "unknown", name: "Not stated in the source", category: "unknown",
      summary: "The source states no licence; the digest records that rather than guessing." };
  }
  return { id: key.slice(0, 64), name: `Unrecognised: ${key}`.slice(0, 120), category: "unknown",
    summary: "The source names a licence this watch does not classify; it is recorded as unrecognised." };
}

/** The licence id a Hugging Face model declares, from cardData or its licence: tag. */
export function declaredLicenceId(model: HuggingFaceModel): string | undefined {
  const card = model.cardData ?? {};
  const first = (value: unknown) => (Array.isArray(value) ? value[0] : value);
  const fromCard = first(card.license) ?? first(card.licence) ?? first(card.license_name);
  if (typeof fromCard === "string" && fromCard.trim()) return fromCard.trim();
  const tag = (model.tags ?? []).find((value) => typeof value === "string" && value.startsWith("license:"));
  return tag ? tag.slice("license:".length) : undefined;
}

const CODING = /(^|[-_/])(code|coder|coding|dev|swe|program|python|rust|typescript|sql)([-_/]|$)/iu;

/** Whether a Hugging Face model is an open coding model this watch should consider. */
export function isCodingModel(model: HuggingFaceModel): boolean {
  if (model.pipeline_tag && model.pipeline_tag !== "text-generation") return false;
  if (model.gated === true || model.private === true) return false;
  const text = [model.id, ...(model.tags ?? [])].filter(Boolean).join(" ");
  return CODING.test(text) || /code|coder|program/iu.test(JSON.stringify(model.cardData?.tags ?? ""));
}

function isoDay(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? undefined : date.toISOString().slice(0, 10);
}

/** Recent enough for the day's intake; exported so the script and tests share one window rule. */
export function isRecent(value: string | undefined, days: number, now = Date.now()): boolean {
  if (!value) return false;
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return false;
  return now - date.valueOf() <= days * 86_400_000;
}

export function slug(value: string): string {
  return String(value).toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 64);
}

/** Sums the safetensors payload of a repository tree; falls back to its smallest large GGUF. */
export function sizeFromTree(tree: HuggingFaceTreeEntry[] | undefined):
  { sizeBytes: number; kind: "download"; basis: string } | undefined {
  const files = (tree ?? []).filter((entry): entry is HuggingFaceTreeEntry & { type: "file"; size: number } =>
    entry.type === "file" && typeof entry.size === "number");
  const safetensors = files.filter((entry) => entry.path.endsWith(".safetensors"));
  if (safetensors.length > 0) {
    return { sizeBytes: safetensors.reduce((sum, entry) => sum + entry.size, 0), kind: "download", basis: "safetensors shards" };
  }
  const gguf = files.filter((entry) => entry.path.toLowerCase().endsWith(".gguf") && entry.size > 1024 ** 3)
    .sort((left, right) => left.size - right.size);
  const smallest = gguf[0];
  if (smallest) {
    return { sizeBytes: smallest.size, kind: "download", basis: `smallest GGUF (${smallest.path})` };
  }
  return undefined;
}

/** Published benchmarks from the model card's model-index, values only, never inferred. */
export function benchmarksFromCard(cardData: Record<string, unknown> | undefined) {
  const index = cardData?.["model-index"] ?? cardData?.modelIndex;
  if (!Array.isArray(index)) return [];
  const out = [];
  for (const model of index) {
    const results = Array.isArray(model?.results) ? model.results : [];
    for (const result of results) {
      const metrics = Array.isArray(result?.metrics) ? result.metrics : [];
      for (const metric of metrics) {
        if (typeof metric?.value !== "number" || !Number.isFinite(metric.value)) continue;
        out.push({
          name: String(result?.task?.type ?? metric?.name ?? "benchmark").slice(0, 120),
          score: metric.value,
          unit: String(metric?.type ?? "score").slice(0, 40),
          source: `Hugging Face model card: ${String(result?.dataset?.name ?? "dataset not named")}`.slice(0, 400),
        });
        if (out.length >= 8) return out;
      }
    }
  }
  return out;
}

function summaryFor(model: HuggingFaceModel, licence: ModelWatchLicence, size: ReturnType<typeof sizeFromTree>): string {
  const tags = (model.tags ?? []).filter((tag) => typeof tag === "string" && !tag.startsWith("license:")).slice(0, 6);
  const parts = [
    `${model.author ?? model.id.split("/")[0]} published this model on Hugging Face`,
    model.pipeline_tag ? `for ${model.pipeline_tag}` : undefined,
    tags.length > 0 ? `tagged ${tags.join(", ")}` : undefined,
    `declared licence: ${licence.name}`,
    size ? `download ${(size.sizeBytes / GIB).toFixed(1)} GB (${size.basis})` : "size not listed in the repository tree",
  ].filter(Boolean);
  return `${parts.join("; ")}.`.slice(0, 600);
}

/** One intake entry for a Hugging Face model. */
export function modelEntry(model: HuggingFaceModel, tree: HuggingFaceTreeEntry[] | undefined, observedOn: string): ModelWatchEntry {
  const licence = licenceFor(declaredLicenceId(model));
  const size = sizeFromTree(tree);
  const id = slug(model.id.replace("/", "-"));
  return {
    id: id || `model-${observedOn}`,
    kind: "model",
    name: String(model.id).slice(0, 160),
    vendor: String(model.author ?? model.id.split("/")[0]).slice(0, 120),
    ...(isoDay(model.createdAt) ? { releasedOn: isoDay(model.createdAt)! } : {}),
    observedOn,
    summary: summaryFor(model, licence, size),
    source: `https://huggingface.co/${model.id}`.slice(0, 600),
    repository: `https://huggingface.co/${model.id}`.slice(0, 2048),
    licence,
    format: "safetensors",
    ...(size ? { sizeBytes: size.sizeBytes, sizeKind: size.kind } : {}),
    benchmarks: benchmarksFromCard(model.cardData),
  };
}

/** One intake entry for a GitHub release. */
export function runtimeEntry(release: GitHubRelease, repository: GitHubRepository, licenceId: string | undefined,
  observedOn: string): ModelWatchEntry {
  const tag = String(release.tag_name ?? release.name ?? "release");
  const assets = (release.assets ?? []).filter((asset) => typeof asset.size === "number" && asset.size > 0);
  const sizeBytes = assets.reduce((sum, asset) => sum + asset.size!, 0);
  const body = String(release.body ?? "").split("\n").find((line) => line.trim()) ?? "";
  const licence = licenceFor(licenceId);
  return {
    id: slug(`${repository.name}-${tag}`) || slug(`${repository.name}-release`),
    kind: "runtime",
    name: `${repository.name} ${tag}`.slice(0, 160),
    vendor: String(repository.owner?.login ?? "unknown").slice(0, 120),
    ...(isoDay(release.published_at) ? { releasedOn: isoDay(release.published_at)! } : {}),
    observedOn,
    summary: `${repository.full_name} published ${tag}${body ? `: ${body.replace(/[#*_`]/gu, "").trim()}` : ""}`.slice(0, 600),
    source: String(release.html_url ?? `https://github.com/${repository.full_name}/releases`).slice(0, 600),
    repository: `https://github.com/${repository.full_name}`.slice(0, 2048),
    licence,
    ...(sizeBytes > 0 ? { sizeBytes, sizeKind: "download" as const } : {}),
    benchmarks: [],
  };
}
