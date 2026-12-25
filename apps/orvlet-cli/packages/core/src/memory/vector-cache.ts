// `.memory-vectors.json`, the memory vector cache shared by MemoryRecall and automatic recall
// (specs/agent-memory.md, "Hybrid ranking with embeddings"; specs/memory-auto-recall.md,
// "Concurrent tasks"). Reads are plain. Every change is a read-modify-write that runs one at a time
// per folder in this process and is written atomically with the revision it read; a write that
// finds the file changed by another process (stale revision, or a file created meanwhile) reads it
// again and applies the change again, so writers merge instead of overwriting each other.

import { join } from "node:path";
import { isFileSystemPortError, type FileSystemPort, type FileSystemRevision } from "@orvlet/contracts";

import { MEMORY_STATE_FILE_NAME, parseMemoryStateStrict } from "./state.js";

export const MEMORY_VECTOR_FILE_NAME = ".memory-vectors.json";
const WRITE_ATTEMPTS = 3;
const RETRYABLE_WRITE_CODES = new Set(["stale_write", "already_exists", "EEXIST"]);

export interface MemoryVectorEntry {
  hash: string;
  vector: number[];
}

export interface MemoryVectorFile {
  version: 1;
  /** The encoder identity every vector in this file belongs to. */
  identity: string;
  entries: Record<string, MemoryVectorEntry>;
  /** Automatic recall's calibration reference sentences under this identity (hash of their texts). */
  reference?: { hash: string; vectors: number[][] };
}

function parseVectorFile(content: string): MemoryVectorFile | null {
  try {
    const parsed = JSON.parse(content) as MemoryVectorFile;
    if (parsed?.version !== 1 || typeof parsed.identity !== "string" || !parsed.entries || typeof parsed.entries !== "object") return null;
    const reference = parsed.reference;
    if (reference !== undefined && (typeof reference?.hash !== "string" || !Array.isArray(reference.vectors))) {
      return { version: 1, identity: parsed.identity, entries: parsed.entries };
    }
    return parsed;
  } catch {
    return null;
  }
}

function errorCode(error: unknown): string | undefined {
  if (isFileSystemPortError(error)) return error.code;
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

async function readWithRevision(
  fileSystem: FileSystemPort,
  path: string,
): Promise<{ file: MemoryVectorFile | null; exists: boolean; revision?: FileSystemRevision }> {
  try {
    const read = await fileSystem.readTextFile({ path });
    return { file: parseVectorFile(read.content), exists: true, ...(read.revision ? { revision: read.revision } : {}) };
  } catch (error) {
    const code = errorCode(error);
    if (code === "not_found" || code === "ENOENT") return { file: null, exists: false };
    throw error;
  }
}

/** The cache as it is now; null when missing, unreadable or of another format. */
export async function readMemoryVectorFile(fileSystem: FileSystemPort, memoryRoot: string): Promise<MemoryVectorFile | null> {
  try {
    return (await readWithRevision(fileSystem, join(memoryRoot, MEMORY_VECTOR_FILE_NAME))).file;
  } catch {
    return null;
  }
}

const queues = new Map<string, Promise<void>>();

async function serialized(key: string, run: () => Promise<void>): Promise<void> {
  const previous = queues.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(run);
  const settled = current.catch(() => undefined);
  queues.set(key, settled);
  try {
    await current;
  } finally {
    if (queues.get(key) === settled) queues.delete(key);
  }
}

/**
 * Applies `mutate` to the cache as it is at write time. `mutate` gets a copy of the current file
 * (null when there is none) and returns the file to write, or null to write nothing; it may run
 * more than once when another process changed the file in between.
 */
export async function updateMemoryVectorFile(
  fileSystem: FileSystemPort,
  memoryRoot: string,
  mutate: (current: MemoryVectorFile | null) => Promise<MemoryVectorFile | null> | MemoryVectorFile | null,
): Promise<void> {
  const path = join(memoryRoot, MEMORY_VECTOR_FILE_NAME);
  const conditional = fileSystem.supportsConditionalMutations === true;
  await serialized(memoryRoot, async () => {
    for (let attempt = 1; ; attempt += 1) {
      const loaded = await readWithRevision(fileSystem, path);
      const next = await mutate(loaded.file ? (structuredClone(loaded.file) as MemoryVectorFile) : null);
      if (!next) return;
      const guard = !conditional ? {} : loaded.revision ? { expectedRevision: loaded.revision } : loaded.exists ? {} : { exclusive: true };
      try {
        await fileSystem.writeTextFile({ path, content: JSON.stringify(next), atomic: true, ...guard });
        return;
      } catch (error) {
        const code = errorCode(error);
        if (attempt >= WRITE_ATTEMPTS || !code || !RETRYABLE_WRITE_CODES.has(code)) throw error;
      }
    }
  });
}

/**
 * Names of memories permanently deleted at or after `sinceMs` (their `deleted` exclusion in
 * `.memory-state.json`, specs/memory-review-corrections.md). An unreadable state throws, so a caller
 * that cannot tell writes nothing.
 */
export async function memoriesDeletedSince(fileSystem: FileSystemPort, memoryRoot: string, sinceMs: number): Promise<Set<string>> {
  let content: string | undefined;
  try {
    content = (await fileSystem.readTextFile({ path: join(memoryRoot, MEMORY_STATE_FILE_NAME) })).content;
  } catch (error) {
    const code = errorCode(error);
    if (code !== "not_found" && code !== "ENOENT") throw error;
  }
  const state = parseMemoryStateStrict(content);
  return new Set(
    state.exclusions.flatMap((exclusion) => (exclusion.kind === "deleted" && exclusion.createdAt >= sinceMs ? [exclusion.name] : [])),
  );
}
