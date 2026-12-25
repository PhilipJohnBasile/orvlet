import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { KnowledgeSearchEntry } from "./knowledgeSearch.js";
import type { KnowledgeStore, StoredKnowledgeIndex } from "./knowledgeStore.js";

interface LoadedKnowledgeIndex {
  index: StoredKnowledgeIndex;
  signature: string;
  entries?: KnowledgeSearchEntry[];
}

type CachedKnowledgeIndex = LoadedKnowledgeIndex;

/** Keeps prepared search data local to a service while noticing index files written by another Host. */
export function createKnowledgeIndexCache(store: KnowledgeStore) {
  const loaded = new Map<string, CachedKnowledgeIndex>();

  return {
    async load(id: string): Promise<LoadedKnowledgeIndex | undefined> {
      const path = join(store.directory, "indexes", `${id}.json`);
      const info = await stat(path, { bigint: true }).catch(() => undefined);
      if (!info) {
        loaded.delete(id);
        return undefined;
      }
      const signature = `${info.ino}:${info.size}:${info.mtimeNs}`;
      const cached = loaded.get(id);
      if (cached?.signature === signature) return cached;
      const index = await store.readIndex(id);
      if (!index) {
        loaded.delete(id);
        return undefined;
      }
      const entry: CachedKnowledgeIndex = { index, signature };
      loaded.set(id, entry);
      return entry;
    },
    invalidate(id: string): void {
      loaded.delete(id);
    },
  };
}
