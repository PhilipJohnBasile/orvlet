// Private projection of the elected watch owner; it never admits index jobs.
import { createHash, randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";
import { z } from "zod";
import type { StoredKnowledgeCollection, StoredKnowledgeConfig } from "./knowledgeStore.js";

export const KNOWLEDGE_WATCH_MAX_SOURCES = 64;
export const KNOWLEDGE_WATCH_STATUS_FILE = "watch-status-v1.json";
const MAX_BYTES = 1024 * 1024;
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sourceStatus = z.strictObject({
  state: z.enum(["starting", "watching", "pending", "error"]),
  lastEventAt: integer.optional(),
  error: z.string().max(4096).optional(),
});
const collectionStatus = z.strictObject({
  id: z.string().regex(/^kc_[A-Za-z0-9-]{8,64}$/u),
  definition: z.string().regex(/^[0-9a-f]{64}$/u),
  sources: z.array(z.strictObject({ path: z.string().min(1).max(4096), status: sourceStatus })).max(64),
  indexSignature: z.string().max(256).optional(),
  indexUpdatedAt: integer.optional(),
  job: z.strictObject({
    state: z.enum(["queued", "indexing", "failed"]),
    statusAt: integer.optional(),
    progress: z.strictObject({ processedFiles: integer, totalFiles: integer }).optional(),
    error: z.string().max(4096).optional(),
  }).optional(),
});
const receiptSchema = z.strictObject({
  version: z.literal(1),
  owner: z.string().uuid(),
  pid: integer.refine((value) => value > 0),
  revision: integer,
  heartbeat: integer,
  collections: z.array(collectionStatus).max(64),
}).refine((value) => value.collections.reduce((total, item) => total + item.sources.length, 0) <= 64)
  .refine((value) => new Set(value.collections.map((item) => item.id)).size === value.collections.length)
  .refine((value) => value.collections.every((item) => new Set(item.sources.map((source) => source.path)).size === item.sources.length));

export type KnowledgeWatchProjection = z.infer<typeof collectionStatus>;
export type KnowledgeWatchReceipt = z.infer<typeof receiptSchema>;

export function knowledgeWatchDefinition(collection: StoredKnowledgeCollection, config: Pick<StoredKnowledgeConfig, "embedding">): string {
  return createHash("sha256").update(JSON.stringify([collection, config.embedding ?? null])).digest("hex");
}

async function readReceipt(path: string): Promise<KnowledgeWatchReceipt | undefined> {
  const file = await open(path, "r").catch(() => undefined);
  if (!file) return undefined;
  try {
    // Bound the read itself, including a file that grows after stat.
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const result = await file.read(buffer, size, buffer.length - size, size);
      if (!result.bytesRead) break;
      size += result.bytesRead;
    }
    if (size > MAX_BYTES) return undefined;
    return receiptSchema.safeParse(JSON.parse(buffer.subarray(0, size).toString("utf8"))).data;
  } catch { return undefined; }
  finally { await file.close().catch(() => undefined); }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export function createKnowledgeWatchStatusProjection(options: {
  directory: string;
  now: () => number;
  snapshot: () => Promise<KnowledgeWatchProjection[]>;
}) {
  const path = join(options.directory, KNOWLEDGE_WATCH_STATUS_FILE);
  let owner: string | undefined;
  let revision = 0, body = "", dirty = false;
  let writing: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let problem: string | undefined;
  let lastRead: { owner: string; revision: number; heartbeat: number } | undefined;

  async function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (!owner) return;
    dirty = true;
    if (writing) return writing;
    const epoch = owner;
    writing = (async () => {
      while (dirty && owner === epoch) {
        dirty = false;
        try {
          const collections = await options.snapshot();
          if (owner !== epoch) return;
          const nextBody = JSON.stringify(collections);
          if (nextBody !== body) {
            if (revision === Number.MAX_SAFE_INTEGER) throw new Error("Watch status revision exhausted.");
            revision++;
          }
          const receipt = receiptSchema.parse({ version: 1, owner: epoch, pid: process.pid, revision, heartbeat: options.now(), collections });
          const encoded = JSON.stringify(receipt);
          if (Buffer.byteLength(encoded) > MAX_BYTES) throw new Error("Watch status exceeded its size limit.");
          await atomicWritePrivateTextFile(path, encoded);
          body = nextBody;
          problem = undefined;
        } catch {
          problem = "Cross-window watch status could not be saved. Other windows cannot confirm freshness.";
        }
      }
    })().finally(() => { writing = undefined; });
    return writing;
  }

  return {
    async start() {
      owner = randomUUID(); revision = 0; body = "";
      await flush();
    },
    publish() {
      if (!owner || timer) return;
      timer = setTimeout(() => { void flush(); }, 50);
      timer.unref();
    },
    flush,
    problem: () => problem,
    async read(): Promise<KnowledgeWatchReceipt | undefined> {
      const receipt = await readReceipt(path);
      if (!receipt || options.now() - receipt.heartbeat > 10_000 || receipt.heartbeat > options.now() + 2_000 || !alive(receipt.pid)) return undefined;
      if (lastRead?.owner === receipt.owner && (receipt.revision < lastRead.revision || receipt.heartbeat < lastRead.heartbeat)) return undefined;
      lastRead = receipt;
      return receipt;
    },
    async stop() {
      const previous = owner;
      owner = undefined; dirty = false; clearTimeout(timer); timer = undefined;
      await writing;
      if (previous && (await readReceipt(path))?.owner === previous) await rm(path, { force: true }).catch(() => undefined);
      problem = undefined;
    },
  };
}
