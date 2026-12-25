// One lease owns watch handles across Local Hosts. Jobs remain owned by KnowledgeService's queue.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { acquireFileLock } from "@orvlet/shared/node";
import { ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE, type KnowledgeWatchStatus } from "@orvlet/shared";
import {
  knowledgeSourceIdentity,
  startKnowledgeSourceWatch,
  type KnowledgeSourceWatcher,
  type StartKnowledgeSourceWatch,
} from "./knowledgeSourceWatch.js";
import type { KnowledgeStore, StoredKnowledgeSource, StoredKnowledgeConfig } from "./knowledgeStore.js";
import type { KnowledgeJobStatus } from "./knowledgeModel.js";
import { createKnowledgeWatchStatusProjection, knowledgeWatchDefinition, KNOWLEDGE_WATCH_MAX_SOURCES, type KnowledgeWatchProjection } from "./knowledgeWatchStatus.js";

export { KNOWLEDGE_WATCH_MAX_SOURCES } from "./knowledgeWatchStatus.js";
const DEBOUNCE_MS = 500;
const MAX_DELAY_MS = 2_000;
const RECONCILE_MS = 2_000;
const keyOf = (id: string, path: string) => `${id}\0${path}`;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
type Entry = {
  id: string;
  source: StoredKnowledgeSource;
  status: KnowledgeWatchStatus;
  identity?: string;
  handle?: KnowledgeSourceWatcher;
  retryMissing?: boolean;
};

export function createKnowledgeWatchManager(options: {
  store: KnowledgeStore;
  now: () => number;
  dirty: (id: string) => void;
  refresh: (id: string) => void;
  changed: (id: string) => void;
  indexState: (id: string) => Promise<{ signature: string; updatedAt: number } | undefined>;
  jobStatus: (id: string) => KnowledgeJobStatus | undefined;
  /** Deterministic event/error injection in focused tests; production always uses native watches. */
  startWatch?: StartKnowledgeSourceWatch;
}) {
  const entries = new Map<string, Entry>();
  const pending = new Map<string, { first: number; timer: ReturnType<typeof setTimeout> }>();
  let disposed = false;
  let release: (() => Promise<void>) | undefined;
  let serial = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastProjectionProblem: string | undefined;
  const start = options.startWatch ?? startKnowledgeSourceWatch;
  const observed = new Map<string, KnowledgeWatchProjection>();
  const revisions = new Map<string, string>();
  const projection = createKnowledgeWatchStatusProjection({
    directory: options.store.directory, now: options.now,
    snapshot: async () => {
      const config = await options.store.readConfig();
      const result: KnowledgeWatchProjection[] = [];
      let remaining = KNOWLEDGE_WATCH_MAX_SOURCES;
      for (const collection of config.collections) {
        const sources = collection.sources.filter((source) => source.watch).slice(0, remaining);
        remaining -= sources.length;
        if (!sources.length) continue;
        const definition = knowledgeWatchDefinition(collection, config);
        const job = options.jobStatus(collection.id);
        const index = await options.indexState(collection.id);
        result.push({ id: collection.id, definition,
          sources: sources.map((source) => {
            const entry = entries.get(keyOf(collection.id, source.path));
            const status = entry && entry.source.watchRevision === source.watchRevision ? entry.status : { state: "starting" as const };
            return { path: source.path, status: { state: status.state === "other-window" ? "starting" : status.state,
              ...(status.lastEventAt === undefined ? {} : { lastEventAt: status.lastEventAt }),
              ...(status.error ? { error: status.error.slice(0, 4096) } : {}),
            } };
          }),
          ...(index ? { indexSignature: index.signature, indexUpdatedAt: index.updatedAt } : {}),
          ...(job?.watchDefinition === definition && ["queued", "indexing", "failed"].includes(job.state) ? { job: {
            state: job.state as "queued" | "indexing" | "failed", ...(job.progress ? { progress: job.progress } : {}),
            ...(job.statusAt === undefined ? {} : { statusAt: job.statusAt }),
            ...(job.error ? { error: job.error.slice(0, 4096) } : {}),
          } } : {}),
        });
      }
      return result;
    },
  });

  async function observe(config: StoredKnowledgeConfig, desired: Map<string, { id: string; source: StoredKnowledgeSource }>) {
    const receipt = await projection.read();
    const previous = new Map(observed);
    observed.clear();
    revisions.clear();
    for (const collection of config.collections) {
      const item = receipt?.collections.find((value) => value.id === collection.id);
      if (item?.definition === knowledgeWatchDefinition(collection, config)) {
        observed.set(collection.id, item);
        revisions.set(collection.id, `${receipt!.owner}:${receipt!.revision}`);
      }
    }
    let count = 0;
    const changed = new Set<string>();
    for (const [key, value] of desired) {
      const current = observed.get(value.id)?.sources.find((source) => source.path === value.source.path)?.status;
      const status: KnowledgeWatchStatus = ++count > KNOWLEDGE_WATCH_MAX_SOURCES
        ? { state: "error", error: `At most ${KNOWLEDGE_WATCH_MAX_SOURCES} knowledge sources can be watched at once. Pause another source, then retry.` }
        : { ...(current ?? { state: "error", error: "Status from the watcher in another window is unavailable; the indexed snapshot may be stale." }), remoteOwner: true };
      if (JSON.stringify(entries.get(key)?.status) !== JSON.stringify(status)) changed.add(value.id);
      entries.set(key, { ...value, status });
    }
    for (const id of new Set([...previous.keys(), ...observed.keys()]))
      if (JSON.stringify(previous.get(id)) !== JSON.stringify(observed.get(id))) changed.add(id);
    for (const id of changed) options.changed(id);
  }

  function dirty(id: string) {
    if (disposed || !release) return;
    const prior = pending.get(id);
    if (prior) clearTimeout(prior.timer);
    else options.dirty(id);
    const at = options.now();
    const first = prior?.first ?? at;
    for (const entry of entries.values())
      if (entry.id === id) {
        entry.status = {
          ...entry.status,
          ...(entry.handle ? { state: "pending" as const } : {}),
          lastEventAt: at,
        };
      }
    const delay = Math.max(0, Math.min(DEBOUNCE_MS, MAX_DELAY_MS - (at - first)));
    const timeout = setTimeout(() => {
      pending.delete(id);
      if (!disposed && release && [...entries.values()].some((entry) => entry.id === id))
        options.refresh(id);
    }, delay);
    timeout.unref();
    pending.set(id, { first, timer: timeout });
    if (!prior) options.changed(id);
  }

  function remove(key: string, entry: Entry) {
    entry.handle?.close();
    entries.delete(key);
    if (release) options.dirty(entry.id);
    const job = pending.get(entry.id);
    if (job) {
      clearTimeout(job.timer);
      pending.delete(entry.id);
    }
    if ([...entries.values()].some((other) => other.id === entry.id && other.handle))
      dirty(entry.id);
    options.changed(entry.id);
  }

  async function reconcile() {
    if (disposed) return;
    let config;
    try {
      config = await options.store.readConfig();
    } catch (error) {
      for (const entry of entries.values()) {
        entry.handle?.close();
        entry.handle = undefined;
        entry.status = { state: "error", error: errorText(error) };
        options.dirty(entry.id);
        options.changed(entry.id);
      }
      return;
    }
    if (disposed) return;
    const desired = new Map(
      config.collections.flatMap((collection) =>
        collection.sources
          .filter((source) => source.watch)
          .map(
            (source) => [keyOf(collection.id, source.path), { id: collection.id, source }] as const,
          ),
      ),
    );
    for (const [key, entry] of entries)
      if (
        !desired.has(key) ||
        desired.get(key)?.source.watchRevision !== entry.source.watchRevision
      )
        remove(key, entry);
    if (desired.size === 0) {
      const done = release;
      release = undefined;
      await projection.stop();
      observed.clear();
      revisions.clear();
      await done?.();
      return;
    }
    if (!release) {
      try {
        await mkdir(options.store.directory, { recursive: true });
        const acquired = await acquireFileLock(
          join(options.store.directory, "source-watch-owner"),
          [],
          1_000,
          2_000,
        );
        if (disposed) {
          await acquired();
          return;
        }
        release = acquired;
        observed.clear();
        revisions.clear();
        for (const entry of entries.values()) entry.status = { state: "starting" };
        await projection.start();
      } catch (error) {
        const state =
          (error as { code?: string }).code === ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE
            ? "other-window"
            : "error";
        if (state === "other-window") {
          await observe(config, desired);
          return;
        }
        observed.clear();
        revisions.clear();
        for (const [key, value] of desired) {
          const prior = entries.get(key);
          entries.set(key, {
            ...value,
            status: { state, ...(state === "error" ? { error: errorText(error) } : {}) },
          });
          if (prior?.status.state !== state) options.changed(value.id);
        }
        return;
      }
    }
    let count = 0;
    for (const [key, value] of desired) {
      if (disposed) return;
      let entry = entries.get(key);
      if (!entry) {
        entry = { ...value, status: { state: "starting" } };
        entries.set(key, entry);
      }
      if (++count > KNOWLEDGE_WATCH_MAX_SOURCES) {
        const changed = entry.status.state !== "error";
        entry.handle?.close();
        entry.handle = undefined;
        entry.status = {
          state: "error",
          error: `At most ${KNOWLEDGE_WATCH_MAX_SOURCES} knowledge sources can be watched at once. Pause another source, then retry.`,
        };
        if (changed) options.changed(value.id);
        continue;
      }
      if (entry.status.state === "error" && !entry.retryMissing) continue;
      try {
        const identity = await knowledgeSourceIdentity(value.source);
        if (disposed || entries.get(key) !== entry) return;
        if (entry.handle && entry.identity === identity) continue;
        entry.handle?.close();
        entry.identity = identity;
        entry.handle = start(
          value.source,
          () => {
            if (entries.get(key) === entry) dirty(value.id);
          },
          (error) => {
            if (disposed || entries.get(key) !== entry) return;
            entry.handle = undefined;
            entry.status = { state: "error", error: errorText(error) };
            entry.retryMissing = false;
            dirty(value.id);
            options.changed(value.id);
          },
        );
        entry.retryMissing = false;
        entry.status = { state: "watching" };
        dirty(value.id);
      } catch (error) {
        entry.handle?.close();
        entry.handle = undefined;
        const changed = entry.status.state !== "error";
        entry.retryMissing = (error as { code?: string }).code === "ENOENT";
        entry.status = {
          state: "error",
          error: entry.retryMissing
            ? "Source missing. Its indexed contents are removed by the next refresh; watching resumes when it returns."
            : errorText(error),
        };
        if (changed) {
          dirty(value.id);
          options.changed(value.id);
        }
      }
    }
  }

  function sync() {
    serial = serial.then(reconcile).then(async () => {
      await projection.flush();
      if (projection.problem() !== lastProjectionProblem) {
        lastProjectionProblem = projection.problem();
        for (const id of new Set([...entries.values()].map((entry) => entry.id))) options.changed(id);
      }
    }).catch(() => undefined);
    return serial;
  }
  function tick() {
    timer = setTimeout(() => {
      void sync().finally(() => {
        if (!disposed) tick();
      });
    }, RECONCILE_MS);
    timer.unref();
  }
  const ready = sync();
  tick();
  return {
    ready,
    sync,
    publish: projection.publish,
    flush: projection.flush,
    receiptIdentity: (id: string) => revisions.get(id),
    jobStatus(id: string, definition: string, local?: KnowledgeJobStatus): KnowledgeJobStatus | undefined {
      const item = observed.get(id);
      if (local?.state === "queued" || local?.state === "indexing" || item?.definition !== definition) return local;
      if (local?.state === "failed") {
        if (local.statusAt === undefined || local.watchReceipt === revisions.get(id)) return local;
        if (item.job?.state === "failed" && item.job.statusAt !== undefined && item.job.statusAt > local.statusAt) return item.job;
        if (item.indexSignature && item.indexUpdatedAt !== undefined && item.indexUpdatedAt > local.statusAt) return undefined;
        return local;
      }
      return item.job ?? local;
    },
    status(id: string, path: string, definition: string): KnowledgeWatchStatus {
      const value = entries.get(keyOf(id, path))?.status ?? { state: "starting" };
      if (value.remoteOwner && observed.get(id)?.definition !== definition)
        return { state: "error", remoteOwner: true, error: "Status from the watcher in another window is unavailable; the indexed snapshot may be stale." };
      return projection.problem() ? { ...value, state: "error", error: projection.problem() } : value;
    },
    retry(id: string, path: string) {
      const key = keyOf(id, path),
        entry = entries.get(key);
      if (entry) remove(key, entry);
      return sync();
    },
    completed(id: string) {
      if (pending.has(id)) return;
      for (const entry of entries.values())
        if (entry.id === id && entry.handle) entry.status = { ...entry.status, state: "watching" };
    },
    async whenIdle() {
      await serial;
      while (!disposed && pending.size > 0)
        await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS));
    },
    async dispose(afterJobs: Promise<void>) {
      disposed = true;
      clearTimeout(timer);
      for (const job of pending.values()) clearTimeout(job.timer);
      pending.clear();
      for (const entry of entries.values()) entry.handle?.close();
      entries.clear();
      await serial;
      await afterJobs;
      const done = release;
      release = undefined;
      await projection.stop();
      await done?.();
    },
  };
}
