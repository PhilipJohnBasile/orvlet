// Mac sources of knowledge search: Notes, Mail and Calendar on this Mac, read through the bundled
// Apple data helper with the user's existing connector grants (specs/knowledge-mac-sources.md).
// The knowledge service owns enrolment, the per-source snapshot index and refresh jobs. Revoking a
// source (or turning its connector off) deletes its index, and a refresh or search that started
// before the revocation can never publish or return its passages.
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  KNOWLEDGE_MAC_SOURCE_KINDS,
  type KnowledgeMacSourceKind,
  type KnowledgeMacSourcesListing,
  type KnowledgeMacSourceView,
} from "@orvlet/shared";
import { AppleDataToolError, createAppleDataMcpClient, type AppleDataMcpClient } from "../apple-connectors/appleDataMcpClient.js";
import type { KnowledgeSearchEntry } from "./knowledgeSearch.js";
import {
  buildMacSourceItems,
  enrolmentSchema,
  fetchMacSourceItems,
  macSourceIndexSchema as indexSchema,
  macSourceSearchEntries,
  MAC_SOURCE_LABELS,
  type StoredMacSourceEnrolment,
  type StoredMacSourceIndex,
} from "./knowledgeMacSourceItems.js";

export * from "./knowledgeMacSourceItems.js";

const REFRESH_TIMEOUT_MS = 5 * 60_000;
const EMPTY_ENROLMENT: StoredMacSourceEnrolment = { schemaVersion: 1, generation: 0, sources: [] };

export interface MacSourcesAccess {
  /** The connectors on in Settings → Connectors and the helper path, or undefined where Mac sources cannot work. */
  resolve(): Promise<{ connectors: readonly string[]; helperPath: string } | undefined>;
  /** Tests replace the helper process. */
  createClient?: (helperPath: string, kind: KnowledgeMacSourceKind) => AppleDataMcpClient;
}

interface RefreshStatus {
  state: "queued" | "refreshing" | "failed";
  error?: string;
}

export interface MacSearchSnapshot {
  kinds: KnowledgeMacSourceKind[];
  entries: Map<KnowledgeMacSourceKind, KnowledgeSearchEntry[]>;
  /** Kinds still enrolled under the same generation with their connector on. */
  stillSearchable(): Promise<Set<KnowledgeMacSourceKind>>;
}

export function createKnowledgeMacSources(options: {
  directory: string;
  access: MacSourcesAccess | undefined;
  now: () => number;
  changed: () => void;
}) {
  const enrolmentPath = join(options.directory, "mac-sources-v1.json");
  const indexPath = (kind: KnowledgeMacSourceKind) => join(options.directory, "mac-sources", `${kind}.json`);
  const statuses = new Map<KnowledgeMacSourceKind, RefreshStatus>();
  const running = new Map<KnowledgeMacSourceKind, { controller: AbortController; done: Promise<void> }>();
  const cache = new Map<KnowledgeMacSourceKind, { generation: number; refreshedAt: number; entries: KnowledgeSearchEntry[] }>();
  let disposed = false;

  async function readEnrolment(): Promise<StoredMacSourceEnrolment> {
    let content: string;
    try {
      content = await readFile(enrolmentPath, "utf8");
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ENOENT") return structuredClone(EMPTY_ENROLMENT);
      throw new Error(`The Mac sources file ${enrolmentPath} could not be read.`);
    }
    let json: unknown;
    try {
      json = JSON.parse(content);
    } catch {
      json = undefined;
    }
    const parsed = enrolmentSchema.safeParse(json);
    if (!parsed.success) throw new Error(`The Mac sources file ${enrolmentPath} is not valid. Remove it to start again.`);
    return parsed.data;
  }

  async function updateEnrolment<T>(change: (current: StoredMacSourceEnrolment) => T): Promise<T> {
    return withFileLock(enrolmentPath, async () => {
      const current = await readEnrolment();
      const result = change(current);
      await atomicWritePrivateTextFile(enrolmentPath, `${JSON.stringify(enrolmentSchema.parse(current), null, 2)}\n`);
      return result;
    });
  }

  async function readIndex(kind: KnowledgeMacSourceKind): Promise<StoredMacSourceIndex | undefined> {
    try {
      const parsed = indexSchema.safeParse(JSON.parse(await readFile(indexPath(kind), "utf8")));
      return parsed.success && parsed.data.kind === kind ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  async function deleteIndex(kind: KnowledgeMacSourceKind): Promise<void> {
    cache.delete(kind);
    await rm(indexPath(kind), { force: true });
  }

  async function resolveAccess() {
    return options.access ? await options.access.resolve().catch(() => undefined) : undefined;
  }

  /**
   * Enrolled kinds whose connector is on. An enrolled kind whose connector was turned off has its
   * index deleted here, before anything is listed or searched.
   */
  async function effective(): Promise<{ enrolment: StoredMacSourceEnrolment; active: Set<KnowledgeMacSourceKind>; connectors: Set<string>; helperPath?: string }> {
    const [enrolment, access] = await Promise.all([readEnrolment(), resolveAccess()]);
    const connectors = new Set(access?.connectors ?? []);
    const active = new Set<KnowledgeMacSourceKind>();
    for (const source of enrolment.sources) {
      if (connectors.has(source.kind)) active.add(source.kind);
      else {
        running.get(source.kind)?.controller.abort(new Error("The connector was turned off."));
        await deleteIndex(source.kind);
      }
    }
    return { enrolment, active, connectors, ...(access ? { helperPath: access.helperPath } : {}) };
  }

  function stopRefresh(kind: KnowledgeMacSourceKind, reason: string) {
    running.get(kind)?.controller.abort(new Error(reason));
  }

  async function runRefresh(kind: KnowledgeMacSourceKind, generation: number, helperPath: string, controller: AbortController): Promise<void> {
    const timer = setTimeout(() => controller.abort(new Error("The refresh took longer than 5 minutes.")), REFRESH_TIMEOUT_MS);
    timer.unref?.();
    const client = (options.access?.createClient ?? ((path, sourceKind) => createAppleDataMcpClient({ helperPath: path, connectors: [sourceKind], label: MAC_SOURCE_LABELS[sourceKind].label, clientName: "orvlet-knowledge-mac-sources" })))(helperPath, kind);
    statuses.set(kind, { state: "refreshing" });
    options.changed();
    try {
      const fetched = await fetchMacSourceItems(kind, client, options.now(), controller.signal);
      if (controller.signal.aborted) throw controller.signal.reason;
      const index: StoredMacSourceIndex = { schemaVersion: 1, kind, generation, refreshedAt: options.now(), items: buildMacSourceItems(fetched.items), skipped: fetched.skipped };
      // Publish only while the same enrolment generation stands and the connector is still on.
      const published = await withFileLock(enrolmentPath, async () => {
        const [enrolment, access] = await Promise.all([readEnrolment(), resolveAccess()]);
        const current = enrolment.sources.find((source) => source.kind === kind);
        if (!current || current.generation !== generation || !access?.connectors.includes(kind) || controller.signal.aborted || disposed) return false;
        await atomicWritePrivateTextFile(indexPath(kind), `${JSON.stringify(indexSchema.parse(index))}\n`);
        return true;
      });
      cache.delete(kind);
      // A discarded result (revoked, connector off or a newer refresh) leaves nothing behind.
      statuses.delete(kind);
      void published;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A refusal from the helper (permission revoked in macOS) removes what was indexed before.
      if (error instanceof AppleDataToolError) await deleteIndex(kind).catch(() => undefined);
      statuses.set(kind, { state: "failed", error: message });
    } finally {
      clearTimeout(timer);
      client.close();
      options.changed();
    }
  }

  function schedule(kind: KnowledgeMacSourceKind, generation: number, helperPath: string) {
    stopRefresh(kind, "A newer refresh started.");
    const previous = running.get(kind)?.done ?? Promise.resolve();
    statuses.set(kind, { state: "queued" });
    const controller = new AbortController();
    const done = previous.then(async () => {
      if (controller.signal.aborted || disposed) return;
      await runRefresh(kind, generation, helperPath, controller);
    });
    running.set(kind, { controller, done });
    void done.finally(() => {
      if (running.get(kind)?.done === done) running.delete(kind);
    });
  }

  async function view(kind: KnowledgeMacSourceKind, state: Awaited<ReturnType<typeof effective>>): Promise<KnowledgeMacSourceView> {
    const label = MAC_SOURCE_LABELS[kind];
    const enrolled = state.enrolment.sources.find((source) => source.kind === kind);
    const connectorEnabled = state.connectors.has(kind);
    const status = statuses.get(kind);
    const index = enrolled && connectorEnabled ? await readIndex(kind) : undefined;
    const usable = index && index.generation === enrolled?.generation ? index : undefined;
    return {
      kind,
      label: label.label,
      scope: label.scope,
      connectorEnabled,
      enrolled: Boolean(enrolled),
      ...(enrolled ? { enrolledAt: enrolled.enrolledAt } : {}),
      state: !enrolled ? "not-enrolled" : !connectorEnabled ? "connector-off" : (status?.state ?? (usable ? "ready" : "needs-refresh")),
      items: usable?.items.length ?? 0,
      ...(usable ? { refreshedAt: usable.refreshedAt } : {}),
      ...(status?.error ? { error: status.error } : {}),
    };
  }

  function unavailable(remote: boolean): string | undefined {
    if (remote) return "Mac sources can be searched only from projects on this Mac.";
    if (!options.access) return "Mac sources are available in the Orvlet desktop app on macOS.";
    return undefined;
  }

  return {
    async list(remote: boolean): Promise<KnowledgeMacSourcesListing> {
      const reason = unavailable(remote);
      const state = await effective();
      if (!state.helperPath && !reason) {
        return {
          available: false,
          unavailableReason: "The Apple data helper is not available in this build, or no connector is on in Settings → Connectors.",
          sources: await Promise.all(KNOWLEDGE_MAC_SOURCE_KINDS.map((kind) => view(kind, state))),
        };
      }
      return {
        available: !reason,
        ...(reason ? { unavailableReason: reason } : {}),
        sources: reason ? [] : await Promise.all(KNOWLEDGE_MAC_SOURCE_KINDS.map((kind) => view(kind, state))),
      };
    },

    async enroll(kind: KnowledgeMacSourceKind): Promise<void> {
      const access = await resolveAccess();
      if (!access) throw new Error("Mac sources need the Orvlet desktop app on macOS with the Apple data helper.");
      if (!access.connectors.includes(kind)) {
        throw new Error(`Turn on ${MAC_SOURCE_LABELS[kind].label} in Settings → Connectors first; Orvlet reads it with that connector's permission.`);
      }
      const generation = await updateEnrolment((current) => {
        const existing = current.sources.find((source) => source.kind === kind);
        if (existing) return existing.generation;
        current.generation += 1;
        current.sources.push({ kind, enrolledAt: options.now(), generation: current.generation });
        return current.generation;
      });
      schedule(kind, generation, access.helperPath);
      options.changed();
    },

    async refresh(kind: KnowledgeMacSourceKind): Promise<void> {
      const state = await effective();
      const enrolled = state.enrolment.sources.find((source) => source.kind === kind);
      if (!enrolled) throw new Error(`${MAC_SOURCE_LABELS[kind].label} is not enrolled.`);
      if (!state.active.has(kind) || !state.helperPath) {
        throw new Error(`Turn on ${MAC_SOURCE_LABELS[kind].label} in Settings → Connectors to refresh it.`);
      }
      schedule(kind, enrolled.generation, state.helperPath);
      options.changed();
    },

    async revoke(kind: KnowledgeMacSourceKind): Promise<void> {
      stopRefresh(kind, "The source was removed.");
      await updateEnrolment((current) => {
        current.generation += 1;
        current.sources = current.sources.filter((source) => source.kind !== kind);
      });
      statuses.delete(kind);
      await deleteIndex(kind);
      options.changed();
    },

    /** Entries of every enrolled source with its connector on and a current index. */
    async searchSnapshot(): Promise<MacSearchSnapshot> {
      const state = await effective();
      const entries = new Map<KnowledgeMacSourceKind, KnowledgeSearchEntry[]>();
      const generations = new Map<KnowledgeMacSourceKind, number>();
      for (const source of state.enrolment.sources) {
        if (!state.active.has(source.kind)) continue;
        const index = await readIndex(source.kind);
        if (!index || index.generation !== source.generation) continue;
        const cached = cache.get(source.kind);
        const prepared = cached && cached.generation === index.generation && cached.refreshedAt === index.refreshedAt ? cached.entries : macSourceSearchEntries(index);
        cache.set(source.kind, { generation: index.generation, refreshedAt: index.refreshedAt, entries: prepared });
        entries.set(source.kind, prepared);
        generations.set(source.kind, source.generation);
      }
      return {
        kinds: [...entries.keys()],
        entries,
        async stillSearchable() {
          const now = await effective();
          return new Set(
            [...generations.entries()]
              .filter(([kind, generation]) => now.active.has(kind) && now.enrolment.sources.some((source) => source.kind === kind && source.generation === generation))
              .map(([kind]) => kind),
          );
        },
      };
    },

    async whenIdle(): Promise<void> {
      while (running.size > 0) await Promise.allSettled([...running.values()].map((entry) => entry.done));
    },

    dispose(): void {
      disposed = true;
      for (const kind of running.keys()) stopRefresh(kind, "Orvlet is shutting down.");
    },
  };
}

export type KnowledgeMacSources = ReturnType<typeof createKnowledgeMacSources>;
