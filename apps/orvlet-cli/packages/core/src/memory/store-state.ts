// Reading and updating `.memory-state.json` for the file memory store (specs/agent-memory.md and
// specs/memory-review-corrections.md). An unreadable state fails closed; updates of one folder run
// one at a time in this process and are written with the file's revision, re-read and applied
// again when another process changed it in between (the check and the write are not atomic across
// processes, the same limit as the memory files).

import { join } from "node:path";
import { isFileSystemPortError, type FileSystemPort, type FileSystemRevision } from "@orvlet/contracts";

import { MEMORY_STATE_FILE_NAME, parseMemoryStateStrict, type MemoryState } from "./state.js";

const STATE_WRITE_ATTEMPTS = 3;

/** The part of the store this module uses; the store passes itself. */
export interface MemoryStateIO {
  readonly rootDir: string;
  readonly fileSystemPort: FileSystemPort;
  readOptional(path: string): Promise<{ content: string; revision?: FileSystemRevision } | undefined>;
}

export async function readMemoryState(io: MemoryStateIO): Promise<MemoryState> {
  const loaded = await io.readOptional(join(io.rootDir, MEMORY_STATE_FILE_NAME));
  return parseMemoryStateStrict(loaded?.content);
}

const queues = new Map<string, Promise<void>>();

async function serialized(rootDir: string, run: () => Promise<void>): Promise<void> {
  const previous = queues.get(rootDir) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(run);
  const settled = current.catch(() => undefined);
  queues.set(rootDir, settled);
  try {
    await current;
  } finally {
    if (queues.get(rootDir) === settled) queues.delete(rootDir);
  }
}

export async function updateMemoryState(io: MemoryStateIO, mutate: (state: MemoryState) => void, signal?: AbortSignal): Promise<void> {
  const path = join(io.rootDir, MEMORY_STATE_FILE_NAME);
  await serialized(io.rootDir, async () => {
    for (let attempt = 1; ; attempt += 1) {
      const loaded = await io.readOptional(path);
      const state = parseMemoryStateStrict(loaded?.content);
      mutate(state);
      try {
        await io.fileSystemPort.writeTextFile(
          {
            path,
            content: `${JSON.stringify(state, null, 2)}\n`,
            ...(loaded?.revision ? { expectedRevision: loaded.revision } : {}),
            createParents: true,
            atomic: true,
          },
          { signal },
        );
        return;
      } catch (error) {
        if (attempt >= STATE_WRITE_ATTEMPTS || !isFileSystemPortError(error) || error.code !== "stale_write") throw error;
      }
    }
  });
}
