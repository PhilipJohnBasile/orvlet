// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Unified 4-modality local vector index for LCO-Embedding-Omni-3B / 7B (row #3277,
// specs/lco-omni-embeddings.md). Async I/O only; zero network egress.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  LCO_OMNI_MODALITIES,
  LcoOmniEmbeddingError,
  assertLocalOnlyEmbeddingInput,
  lcoCosineSimilarity,
  lcoOmniModelSpec,
  resolveMatryoshkaDimension,
  truncateMatryoshkaVector,
  type DiscoveredLcoOmniCheckpoint,
  type LcoMatryoshkaDimension,
  type LcoOmniInputItem,
  type LcoOmniMetadata,
  type LcoOmniModality,
  type LcoOmniModelId,
  type LcoOmniSearchHit,
  type LcoOmniSearchOptions,
  type LcoOmniSearchResult,
} from "@orvlet/shared";
import {
  buildOfflineLcoRunnerEnv,
  configuredLcoOmniRoots,
  discoverLcoOmniCheckpoints,
  type LcoOmniDiscoveryConfig,
  type LcoOmniEmbeddingEngine,
} from "./lcoOmniDiscovery.js";
import { createLcoOmniWorkerEngine, resolveLcoOmniWorkerRuntime, type LcoOmniWorkerRuntime } from "./lcoOmniWorker.js";

export {
  buildOfflineLcoRunnerEnv,
  configuredLcoOmniRoots,
  createLcoOmniWorkerEngine,
  discoverLcoOmniCheckpoints,
  resolveLcoOmniWorkerRuntime,
  type LcoOmniDiscoveryConfig,
  type LcoOmniEmbeddingEngine,
  type LcoOmniWorkerRuntime,
};

const INDEX_FORMAT = "orvlet.lco-omni-index";
const INDEX_VERSION = 1;

const persistedRecordSchema = z.object({
  id: z.string().min(1).max(256).refine((s) => s.trim().length > 0 && !/\p{Cc}/u.test(s)),
  modality: z.enum(LCO_OMNI_MODALITIES),
  label: z.string(),
  localPath: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  contentSha256: z.string(),
  indexedAt: z.string(),
  vector: z.array(z.number().finite()).min(1),
}).strict();

const persistedIndexSchema = z.object({
  format: z.literal(INDEX_FORMAT),
  version: z.literal(INDEX_VERSION),
  modelId: z.string(),
  checkpointIdentity: z.string(),
  matryoshkaDim: z.union([z.number().int().positive(), z.literal("full")]),
  dimension: z.number().int().positive(),
  records: z.array(persistedRecordSchema),
}).strict();

export interface LcoOmniIndexedRecord {
  readonly id: string;
  readonly modality: LcoOmniModality;
  readonly label: string;
  readonly localPath?: string;
  readonly metadata?: LcoOmniMetadata;
  readonly contentSha256: string;
  readonly indexedAt: string;
  readonly vector: Float32Array;
}

interface PersistedLcoOmniIndex {
  format: typeof INDEX_FORMAT;
  version: typeof INDEX_VERSION;
  modelId: LcoOmniModelId;
  checkpointIdentity: string;
  matryoshkaDim: LcoMatryoshkaDimension;
  dimension: number;
  records: {
    id: string;
    modality: LcoOmniModality;
    label: string;
    localPath?: string;
    metadata?: LcoOmniMetadata;
    contentSha256: string;
    indexedAt: string;
    vector: number[];
  }[];
}

function hashInputItem(item: LcoOmniInputItem): string {
  const hash = createHash("sha256").update(item.modality, "utf8").update("\0");
  if (item.modality === "text") {
    hash.update(item.text, "utf8");
  } else {
    hash.update(item.mimeType, "utf8").update("\0");
    if (item.bytes) hash.update(item.bytes);
    if (item.base64) hash.update(item.base64, "utf8");
    if (item.localPath) hash.update(item.localPath, "utf8");
  }
  return hash.digest("hex");
}

export interface LocalLcoOmniIndexOptions {
  readonly engine: LcoOmniEmbeddingEngine;
  readonly matryoshkaDim?: LcoMatryoshkaDimension;
  readonly now?: () => Date;
}

/** Single-owner local unified 4-modality cosine vector index bound to one checkpoint and Matryoshka width. */
export class LocalLcoOmniVectorIndex {
  readonly modelId: LcoOmniModelId;
  readonly checkpointIdentity: string;
  readonly matryoshkaDim: LcoMatryoshkaDimension;
  readonly dimension: number;
  private readonly engine: LcoOmniEmbeddingEngine;
  private readonly now: () => Date;
  private readonly records = new Map<string, LcoOmniIndexedRecord>();

  constructor(options: LocalLcoOmniIndexOptions) {
    this.engine = options.engine;
    this.modelId = options.engine.modelId;
    this.checkpointIdentity = options.engine.checkpointIdentity;
    this.matryoshkaDim = options.matryoshkaDim ?? "full";
    this.dimension = resolveMatryoshkaDimension(options.engine.nativeDimension, this.matryoshkaDim);
    this.now = options.now ?? (() => new Date());
  }

  get size(): number {
    return this.records.size;
  }

  get compatibilityKey(): string {
    return `${this.modelId}|${this.checkpointIdentity}|${String(this.matryoshkaDim)}|${this.dimension}`;
  }

  get(id: string): LcoOmniIndexedRecord | undefined {
    return this.records.get(id);
  }

  async dispose(): Promise<void> {
    await this.engine.dispose?.();
  }

  delete(id: string): boolean {
    return this.records.delete(id);
  }

  list(): readonly LcoOmniIndexedRecord[] {
    return [...this.records.values()];
  }

  async upsert(items: readonly LcoOmniInputItem[], signal?: AbortSignal): Promise<readonly LcoOmniIndexedRecord[]> {
    if (items.length === 0) return [];
    if (signal?.aborted) throw new LcoOmniEmbeddingError("cancelled", "Embedding indexing was cancelled.");
    for (const item of items) assertLocalOnlyEmbeddingInput(item);
    const rawVectors = await this.engine.embed(items, signal);
    if (rawVectors.length !== items.length) {
      throw new LcoOmniEmbeddingError("dimension-mismatch", `Encoder returned ${rawVectors.length} vectors for ${items.length} inputs.`);
    }
    const timestamp = this.now().toISOString();
    const stored: LcoOmniIndexedRecord[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const truncated = truncateMatryoshkaVector(rawVectors[i]!, this.matryoshkaDim);
      if (truncated.length !== this.dimension) {
        throw new LcoOmniEmbeddingError("dimension-mismatch", `Expected vector dimension ${this.dimension}, received ${truncated.length}.`);
      }
      const record: LcoOmniIndexedRecord = {
        id: item.id,
        modality: item.modality,
        label: item.label?.trim() || (item.modality === "text" ? item.text.slice(0, 80) : item.id),
        ...(item.modality !== "text" && item.localPath !== undefined ? { localPath: item.localPath } : {}),
        ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
        contentSha256: hashInputItem(item),
        indexedAt: timestamp,
        vector: truncated,
      };
      this.records.set(record.id, record);
      stored.push(record);
    }
    return stored;
  }

  async searchByText(queryText: string, options: LcoOmniSearchOptions = {}, signal?: AbortSignal): Promise<LcoOmniSearchResult> {
    return this.search({ id: "__query__", modality: "text", text: queryText }, options, signal);
  }

  async search(queryItem: LcoOmniInputItem, options: LcoOmniSearchOptions = {}, signal?: AbortSignal): Promise<LcoOmniSearchResult> {
    if (signal?.aborted) throw new LcoOmniEmbeddingError("cancelled", "Embedding search was cancelled.");
    assertLocalOnlyEmbeddingInput(queryItem);
    const [rawQuery] = await this.engine.embed([queryItem], signal);
    if (!rawQuery) throw new LcoOmniEmbeddingError("invalid-input", "Encoder returned no query vector.");
    const queryVector = truncateMatryoshkaVector(rawQuery, this.matryoshkaDim);
    const allowed = options.modalities && options.modalities.length > 0 ? new Set(options.modalities) : null;
    const minScore = options.minScore ?? -Infinity;
    const counts: Record<LcoOmniModality, number> = { text: 0, image: 0, audio: 0, video: 0 };
    const hits: LcoOmniSearchHit[] = [];

    for (const record of this.records.values()) {
      counts[record.modality] += 1;
      if (allowed && !allowed.has(record.modality)) continue;
      const score = lcoCosineSimilarity(queryVector, record.vector);
      if (score < minScore) continue;
      hits.push({
        id: record.id,
        modality: record.modality,
        label: record.label,
        score,
        ...(record.localPath !== undefined ? { localPath: record.localPath } : {}),
        ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
        contentSha256: record.contentSha256,
      });
    }
    hits.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
    const topK = options.topK !== undefined ? Math.max(0, Math.floor(options.topK)) : hits.length;
    return {
      modelId: this.modelId,
      checkpointIdentity: this.checkpointIdentity,
      matryoshkaDim: this.matryoshkaDim,
      dimension: this.dimension,
      networkEgressBlocked: true,
      totalIndexed: this.records.size,
      modalityCounts: counts,
      hits: hits.slice(0, topK),
    };
  }

  async saveToDisk(filePath: string): Promise<void> {
    const payload: PersistedLcoOmniIndex = {
      format: INDEX_FORMAT,
      version: INDEX_VERSION,
      modelId: this.modelId,
      checkpointIdentity: this.checkpointIdentity,
      matryoshkaDim: this.matryoshkaDim,
      dimension: this.dimension,
      records: [...this.records.values()].map((record) => ({
        id: record.id,
        modality: record.modality,
        label: record.label,
        ...(record.localPath !== undefined ? { localPath: record.localPath } : {}),
        ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
        contentSha256: record.contentSha256,
        indexedAt: record.indexedAt,
        vector: Array.from(record.vector),
      })),
    };
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    const staging = `${filePath}.${process.pid}.${randomUUID()}.part`;
    try {
      await writeFile(staging, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
      await rename(staging, filePath);
    } catch (error) {
      await rm(staging, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async loadFromDisk(filePath: string): Promise<number> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(await readFile(filePath, "utf8"));
    } catch (error) {
      throw new LcoOmniEmbeddingError("invalid-input", `Failed to parse index file "${filePath}": ${error instanceof Error ? error.message : String(error)}`);
    }
    const validated = persistedIndexSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new LcoOmniEmbeddingError("compatibility-mismatch", `Index file "${filePath}" failed schema validation.`);
    }
    const raw = validated.data;
    if (
      raw.modelId !== this.modelId ||
      raw.checkpointIdentity !== this.checkpointIdentity ||
      raw.matryoshkaDim !== this.matryoshkaDim ||
      raw.dimension !== this.dimension
    ) {
      throw new LcoOmniEmbeddingError("compatibility-mismatch", `Index file "${filePath}" does not match compatibility key (${this.compatibilityKey}).`);
    }
    const nextRecords = new Map<string, LcoOmniIndexedRecord>();
    for (const entry of raw.records) {
      const normalized = truncateMatryoshkaVector(entry.vector, "full");
      if (normalized.length !== this.dimension || !normalized.every((v) => Number.isFinite(v))) {
        throw new LcoOmniEmbeddingError("dimension-mismatch", `Saved vector for "${entry.id}" has invalid or mismatched dimension.`);
      }
      nextRecords.set(entry.id, {
        id: entry.id,
        modality: entry.modality,
        label: entry.label,
        ...(entry.localPath !== undefined ? { localPath: entry.localPath } : {}),
        ...(entry.metadata !== undefined ? { metadata: entry.metadata as LcoOmniMetadata } : {}),
        contentSha256: entry.contentSha256,
        indexedAt: entry.indexedAt,
        vector: normalized,
      });
    }
    this.records.clear();
    for (const [id, record] of nextRecords) this.records.set(id, record);
    return this.records.size;
  }
}

export const createLocalLcoOmniVectorIndex = (options: LocalLcoOmniIndexOptions): LocalLcoOmniVectorIndex =>
  new LocalLcoOmniVectorIndex(options);

export type LcoOmniIndexOpenResult =
  | { readonly ok: true; readonly checkpoint: DiscoveredLcoOmniCheckpoint; readonly index: LocalLcoOmniVectorIndex }
  | {
      readonly ok: false;
      readonly code: "model-missing" | "missing-dependency" | "invalid-input";
      readonly message: string;
      readonly missingDependencies?: readonly string[];
    };

/** Opens a local LCO-Embedding-Omni index only when checkpoint and encoder exist. Never fakes vectors. */
export async function openLcoOmniVectorIndex(options: {
  readonly modelId: LcoOmniModelId;
  readonly discovery: LcoOmniDiscoveryConfig;
  readonly dataRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly matryoshkaDim?: LcoMatryoshkaDimension;
  readonly pythonPath?: string;
  readonly workerScriptPath?: string;
  readonly createEngine?: (checkpoint: DiscoveredLcoOmniCheckpoint) => LcoOmniEmbeddingEngine | null;
}): Promise<LcoOmniIndexOpenResult> {
  const env = options.env ?? process.env;
  const { models } = await discoverLcoOmniCheckpoints(options.discovery, options.dataRoot, env);
  const checkpoint = models.find((entry) => entry.modelId === options.modelId);
  if (!checkpoint || !checkpoint.installed || !checkpoint.modelDir) {
    return { ok: false, code: "model-missing", message: `model-missing: place ${lcoOmniModelSpec(options.modelId)?.repository ?? options.modelId} locally before indexing.` };
  }
  if (!checkpoint.dependencyReady) {
    return {
      ok: false,
      code: "missing-dependency",
      message: `missing-dependency: ${checkpoint.name} is missing local files (${checkpoint.missingDependencies.join(", ")}).`,
      missingDependencies: checkpoint.missingDependencies,
    };
  }
  let engine: LcoOmniEmbeddingEngine | null = null;
  if (options.createEngine !== undefined) {
    engine = options.createEngine(checkpoint);
  } else {
    const runtime = await resolveLcoOmniWorkerRuntime({
      dataRoot: options.dataRoot,
      env,
      pythonPath: options.pythonPath,
      workerScriptPath: options.workerScriptPath,
    });
    if (runtime) {
      engine = createLcoOmniWorkerEngine(checkpoint, runtime);
    }
  }
  if (!engine) {
    return {
      ok: false,
      code: "missing-dependency",
      message: `missing-dependency: no local LCO-Embedding-Omni runtime is configured for ${checkpoint.name}.`,
      missingDependencies: ["local LCO-Embedding-Omni encoder runtime (Python add-on or ORVLET_LCO_OMNI_PYTHON)"],
    };
  }
  return {
    ok: true,
    checkpoint,
    index: createLocalLcoOmniVectorIndex({
      engine,
      ...(options.matryoshkaDim !== undefined ? { matryoshkaDim: options.matryoshkaDim } : {}),
    }),
  };
}
