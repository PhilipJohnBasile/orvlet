// Host-owned storage of knowledge collections (specs/knowledge-collections.md, "Storage").
// The collections file is never overwritten when it is unreadable; index files are disposable and
// a missing or invalid one simply means "not indexed yet".
import { mkdir, readFile, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { acquireFileLock, atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  KNOWLEDGE_DESCRIPTION_MAX_CHARS,
  KNOWLEDGE_MAX_SOURCES,
  KNOWLEDGE_NAME_MAX_CHARS,
  ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE,
} from "@orvlet/shared";
import { z } from "zod";
import { getAppConfigDir } from "#src/paths.js";

const sourceSchema = z.strictObject({
  path: z.string().min(1),
  kind: z.enum(["folder", "file"]),
  watch: z.boolean().optional(),
  watchRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  watchEmbeddingIdentity: z.string().min(1).max(4096).optional(),
});

const collectionSchema = z.strictObject({
  id: z.string().regex(/^kc_[A-Za-z0-9-]{8,64}$/u),
  name: z.string().min(1).max(KNOWLEDGE_NAME_MAX_CHARS),
  description: z.string().max(KNOWLEDGE_DESCRIPTION_MAX_CHARS),
  scope: z.enum(["workspace", "global"]),
  workspaceKey: z.string().min(1).optional(),
  exposeAsScopedMcp: z.boolean().optional(),
  sources: z.array(sourceSchema).max(KNOWLEDGE_MAX_SOURCES),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const configSchema = z.strictObject({
  schemaVersion: z.literal(1),
  // OpenAI-compatible endpoint, or the Orvlet Engine (its encoder is the Model library setting).
  embedding: z
    .union([
      z.strictObject({ provider: z.literal("orvlet-engine") }),
      z.strictObject({ baseUrl: z.string().min(1), model: z.string().min(1) }),
    ])
    .optional(),
  collections: z.array(collectionSchema),
});

const chunkSchema = z.strictObject({
  text: z.string(),
  startLine: z.number().int().nonnegative(),
  endLine: z.number().int().nonnegative(),
  page: z.number().int().positive().optional(),
  pageNumber: z.number().int().positive().optional(),
  slideNumber: z.number().int().positive().optional(),
  charStart: z.number().int().nonnegative().optional(),
  charEnd: z.number().int().nonnegative().optional(),
  byteStart: z.number().int().nonnegative().optional(),
  byteEnd: z.number().int().nonnegative().optional(),
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  heading: z.string().optional(),
  /** Base64 of little-endian float32 values. */
  vector: z.string().optional(),
  vectorIdentity: z.string().optional(),
});

const fileSchema = z.strictObject({
  path: z.string().min(1),
  size: z.number().nonnegative(),
  mtimeMs: z.number(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  kind: z.enum(["text", "pdf", "office", "image", "zim"]),
  pageCount: z.number().int().nonnegative().optional(),
  ocrPages: z.number().int().nonnegative().optional(),
  chunks: z.array(chunkSchema),
});

const indexSchema = z.strictObject({
  schemaVersion: z.literal(1),
  chunkingVersion: z.number().int(),
  collectionId: z.string(),
  indexedAt: z.number(),
  files: z.array(fileSchema),
  skipped: z.array(z.strictObject({ path: z.string(), reason: z.string() })),
  limitReached: z.boolean().optional(),
  embeddingError: z.string().optional(),
  sourceRefreshes: z.array(z.strictObject({ path: z.string().min(1), at: z.number().nonnegative() })).max(KNOWLEDGE_MAX_SOURCES).optional(),
});

export type StoredKnowledgeSource = z.infer<typeof sourceSchema>;
export type StoredKnowledgeCollection = z.infer<typeof collectionSchema>;
export type StoredKnowledgeConfig = z.infer<typeof configSchema>;
export type StoredKnowledgeChunk = z.infer<typeof chunkSchema>;
export type StoredKnowledgeFile = z.infer<typeof fileSchema>;
export type StoredKnowledgeIndex = z.infer<typeof indexSchema>;

export class KnowledgeStoreError extends Error {}

export interface KnowledgeStore {
  readonly directory: string;
  /** Throws KnowledgeStoreError when the collections file exists but cannot be used. */
  readConfig(): Promise<StoredKnowledgeConfig>;
  /** Reads, changes and writes the collections file under the shared file lock. */
  updateConfig<T>(change: (config: StoredKnowledgeConfig) => T): Promise<T>;
  readIndex(collectionId: string): Promise<StoredKnowledgeIndex | undefined>;
  writeIndex(index: StoredKnowledgeIndex): Promise<void>;
  withIndexLock<T>(id: string, operation: () => Promise<T>, signal: AbortSignal): Promise<T>;
  publishIndex(index: StoredKnowledgeIndex, collection: StoredKnowledgeCollection, current: () => boolean, expected?: Pick<StoredKnowledgeConfig, "embedding">): Promise<boolean>;
  deleteIndex(collectionId: string): Promise<void>;
}

export function getDefaultKnowledgeDirectory(): string {
  return join(getAppConfigDir(), "knowledge");
}

const EMPTY_CONFIG: StoredKnowledgeConfig = { schemaVersion: 1, collections: [] };

export function createKnowledgeStore(directory: string = getDefaultKnowledgeDirectory()): KnowledgeStore {
  const configPath = join(directory, "collections-v1.json");
  const indexPath = (collectionId: string): string => {
    if (!/^kc_[A-Za-z0-9-]{8,64}$/u.test(collectionId)) {
      throw new KnowledgeStoreError("Invalid knowledge collection id.");
    }
    return join(directory, "indexes", `${collectionId}.json`);
  };

  async function readConfig(): Promise<StoredKnowledgeConfig> {
    let content: string;
    try {
      content = await readFile(configPath, "utf8");
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ENOENT") return structuredClone(EMPTY_CONFIG);
      throw new KnowledgeStoreError(
        `The knowledge collections file ${configPath} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      return configSchema.parse(JSON.parse(content));
    } catch {
      throw new KnowledgeStoreError(
        `The knowledge collections file ${configPath} is not valid. Fix or remove it to change collections.`,
      );
    }
  }

  return {
    directory,
    readConfig,
    async updateConfig(change) {
      return withFileLock(configPath, async () => {
        const config = await readConfig();
        const result = change(config);
        await atomicWritePrivateTextFile(configPath, `${JSON.stringify(configSchema.parse(config), null, 2)}\n`);
        return result;
      });
    },
    async readIndex(collectionId) {
      let content: string;
      try {
        content = await readFile(indexPath(collectionId), "utf8");
      } catch {
        return undefined;
      }
      try {
        const parsed = indexSchema.safeParse(JSON.parse(content));
        return parsed.success && parsed.data.collectionId === collectionId ? parsed.data : undefined;
      } catch {
        return undefined;
      }
    },
    async writeIndex(index) {
      await atomicWritePrivateTextFile(indexPath(index.collectionId), JSON.stringify(index));
    },
    async withIndexLock(id, operation, signal) {
      const lockPath = `${indexPath(id)}.job`;
      await mkdir(dirname(lockPath), { recursive: true });
      const until = Date.now() + 120_000;
      let release: (() => Promise<void>) | undefined;
      while (!release) {
        signal.throwIfAborted();
        try { release = await acquireFileLock(lockPath, [], 1_000, 2_000); }
        catch (error) {
          if ((error as { code?: string }).code !== ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE || Date.now() >= until) throw error;
          await sleep(100, undefined, { signal });
        }
      }
      try { signal.throwIfAborted(); return await operation(); }
      finally { await release(); }
    },
    async publishIndex(index, collection, current, expected) {
      return withFileLock(configPath, async () => {
        const config = await readConfig();
        const latest = config.collections.find((entry) => entry.id === collection.id);
        if (expected && JSON.stringify(config.embedding) !== JSON.stringify(expected.embedding)) return false;
        if (!current() || JSON.stringify(latest) !== JSON.stringify(collection)) return false;
        await atomicWritePrivateTextFile(indexPath(index.collectionId), JSON.stringify(index));
        return true;
      });
    },
    async deleteIndex(collectionId) {
      await rm(indexPath(collectionId), { force: true });
    },
  };
}

export function encodeVector(vector: Float32Array): string {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString("base64");
}

export function decodeVector(encoded: string): Float32Array | undefined {
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) return undefined;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}
