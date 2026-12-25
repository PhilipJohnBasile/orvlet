// Local Host implementation of knowledge collections (specs/knowledge-collections.md). This service
// is the single owner of collections, index files and index jobs; the renderer and the agent only
// send requests and read results.
import { embedTextsForAgent, type KnowledgeAgentEmbedding } from "./knowledgeAgentEmbeddings.js";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Emitter } from "@orvlet/rpc";
import {
  KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY,
  KNOWLEDGE_MAX_SOURCES,
  type KnowledgeCollectionsChange,
  type KnowledgeCollectionView,
  type KnowledgeListing,
  type KnowledgeSearchResponse,
  type KnowledgeWorkspaceRef,
} from "@orvlet/shared";
import type { IKnowledgeService } from "./knowledge.js";
import { runKnowledgeLinkImport } from "./knowledgeLinkImportRequest.js";
import type { OrvletEnginePower } from "@orvlet/shared/orvlet-engine";
import { codeMapEmbeddingAccess, createKnowledgeEmbeddingChoice, type CodeMapEmbeddingAccess } from "./knowledgeEmbeddingChoice.js";
import {
  isEngineEmbeddingSetting,
  type KnowledgeEmbeddingConfig,
  type KnowledgeEmbeddingProvider,
  type KnowledgeEngineEmbeddingAccess,
} from "./knowledgeEmbeddings.js";
import { compareRecipesForRequest } from "./knowledgeWorkbenchCollection.js";
import { readKnowledgeDocumentForAgent, type KnowledgeDocumentAgentReader } from "./knowledgeDocumentRead.js";
import { createKnowledgeJobQueue } from "./knowledgeJobQueue.js";
import { createKnowledgeIndexRunner } from "./knowledgeIndexRunner.js";
import { createKnowledgeWatchManager } from "./knowledgeWatchManager.js";
import { knowledgeWatchDefinition } from "./knowledgeWatchStatus.js";
import { saveKnowledgeWatchConsent } from "./knowledgeWatchConsent.js";
import type { StartKnowledgeSourceWatch } from "./knowledgeSourceWatch.js";
import { createKnowledgeIndexCache } from "./knowledgeIndexCache.js";
import { createKnowledgeRetrievalStore, localRetrievalKey as localKey, projectEmbeddingSetting } from "./knowledgeRetrieval.js";
import { inspectKnowledgeIndex, verifyKnowledgeCollectionCitations } from "./knowledgeInspection.js";
import { createKnowledgeMacSources, type MacSourcesAccess } from "./knowledgeMacSources.js";
import { createMacSourceRequests, macContributions, runKnowledgeSearch } from "./knowledgeMacSourceSearch.js";
import {
  buildKnowledgeCollectionView,
  composeKnowledgeContribution,
  hasKnowledgeNameConflict,
  isKnowledgeCollectionVisible,
  KNOWLEDGE_LOCAL_ONLY,
  KnowledgeRequestError,
  resolveKnowledgeSourcePaths,
  resolveKnowledgeWorkspace,
  validateKnowledgeDescription,
  validateKnowledgeName,
  type KnowledgeJobStatus,
  type ResolvedKnowledgeWorkspace,
} from "./knowledgeModel.js";
import { resolveDefaultKnowledgePdfExtractor, type KnowledgePdfExtractor } from "./knowledgePdf.js";
import { prepareKnowledgeSearchEntries } from "./knowledgeSearch.js";
import { createKnowledgeStore, getDefaultKnowledgeDirectory, KnowledgeStoreError, type KnowledgeStore, type StoredKnowledgeCollection, type StoredKnowledgeConfig } from "./knowledgeStore.js";

export { KnowledgeRequestError } from "./knowledgeModel.js";
export { createKnowledgeWorkspaceInstructionContributor } from "./knowledgeContributor.js";

const MISSING = "This knowledge collection no longer exists.";

export interface KnowledgeCredentialAccess {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface CreateKnowledgeServiceOptions {
  store?: KnowledgeStore;
  credentials: KnowledgeCredentialAccess;
  /** The Host's network transport (proxy and certificate settings). */
  fetch: typeof fetch;
  /** Defaults to the bundled helper named by ORVLET_PDF_TEXT_HELPER_PATH. */
  resolvePdfExtractor?: () => Promise<KnowledgePdfExtractor | undefined>;
  /** Tests replace the OpenAI-compatible provider. */
  createEmbedder?: (config: KnowledgeEmbeddingConfig, apiKey: string | null) => KnowledgeEmbeddingProvider;
  /** This Host's Orvlet Engine (desktop Local Host only); absent hosts cannot choose it. */
  orvletEngine?: KnowledgeEngineEmbeddingAccess;
  now?: () => number;
  /** Event/error injection for focused tests; the production default is native filesystem watching. */
  startSourceWatch?: StartKnowledgeSourceWatch;
  /** Main-owned native policy snapshots; absence means no observed power pause. */
  subscribePowerPolicy?: (listener: (policy: OrvletEnginePower | undefined) => void) => () => void;
  /** Notes, Mail and Calendar through the Apple data helper (desktop Local Host on macOS only). */
  macSources?: MacSourcesAccess;
  /** Where imported links are saved, one folder per collection; defaults to `links` beside the collections file. */
  linksDirectory?: string;
}

export type KnowledgeServiceImpl = IKnowledgeService & KnowledgeDocumentAgentReader & KnowledgeAgentEmbedding & {
  /** Text for the workspace instructions hook; undefined when nothing indexed is visible. */
  composeForAgent(ref: KnowledgeWorkspaceRef): Promise<string | undefined>;
  /** KnowledgeSearch from an agent runtime of `workspace` (its own binding, never the model's choice). */
  searchForAgent(request: {
    workspace: KnowledgeWorkspaceRef;
    query: string;
    collection?: string;
    limit: number;
  }): Promise<KnowledgeSearchResponse>;
  /**
   * The embeddings provider chosen in Settings → Knowledge, for the code map (specs/code-map.md,
   * "Hybrid code search"). `identity` never loads a key or starts the engine.
   */
  embeddingsForCodeMap(): CodeMapEmbeddingAccess;
  /** Resolves once no index job is queued or running (tests and shutdown). */
  whenIdle(): Promise<void>;
  disposeAll(): void;
};

export function createKnowledgeService(options: CreateKnowledgeServiceOptions): KnowledgeServiceImpl {
  const store = options.store ?? createKnowledgeStore();
  const now = options.now ?? Date.now;
  const changes = new Emitter<KnowledgeCollectionsChange>();
  const statuses = new Map<string, KnowledgeJobStatus>();
  const indexCache = createKnowledgeIndexCache(store);
  let disposed = false;
  let watchShutdown: Promise<void> | undefined;
  let publishWatchStatus = () => {};
  let watchReceipt = (_id: string): string | undefined => undefined;

  const resolvePdfExtractor = options.resolvePdfExtractor ?? resolveDefaultKnowledgePdfExtractor;
  // Mac sources (specs/knowledge-mac-sources.md): enrolment, snapshot indexes and refreshes.
  const macSources = createKnowledgeMacSources({ directory: store.directory, access: options.macSources, now, changed: () => disposed || changes.fire({ kind: "mac-sources" }) });
  const embedding = createKnowledgeEmbeddingChoice({ ...options, engineIdentityDirectory: store.directory });
  const retrieval = createKnowledgeRetrievalStore(store.directory);

  const fire = (change: KnowledgeCollectionsChange): void => {
    const status = change.collectionId ? statuses.get(change.collectionId) : undefined;
    if (status?.state === "failed" && status.watchReceipt === undefined) status.watchReceipt = watchReceipt(change.collectionId!) ?? null;
    if (!disposed) { changes.fire(change); publishWatchStatus(); }
  };

  const jobs = createKnowledgeJobQueue({
    run: createKnowledgeIndexRunner({ store, now, statuses, fire,
      generationOf: (id) => jobs.generationOf(id),
      invalidate: (id) => indexCache.invalidate(id),
      completed: (id) => watches.completed(id),
      resolvePdfExtractor,
      currentEmbedder: (config) => embedding.current(config.embedding),
      embeddingIdentity: (config) => embedding.identity(config.embedding),
      projectEmbedder: async (config, collection) => embedding.current(await projectSetting(config, collection.workspaceKey)),
    }),
    onQueued: (id) => {
      const previous = statuses.get(id);
      statuses.set(id, { state: "queued", ...(previous?.progress ? { progress: previous.progress } : {}) });
      fire({ collectionId: id, kind: "progress" });
    },
  });
  const unsubscribePowerPolicy = options.subscribePowerPolicy?.((policy) => {
    jobs.setPowerPaused(policy?.backgroundPaused === true);
  });
  const watches = createKnowledgeWatchManager({ store, now,
    dirty: (id) => { jobs.cancel(id); statuses.delete(id); },
    refresh: (id) => jobs.schedule(id, "watch"),
    changed: (id) => fire({ collectionId: id, kind: "updated" }),
    indexState: async (id) => { const value = await indexCache.load(id); return value ? { signature: value.signature, updatedAt: value.index.indexedAt } : undefined; },
    jobStatus: (id) => statuses.get(id),
    ...(options.startSourceWatch ? { startWatch: options.startSourceWatch } : {}),
  });
  publishWatchStatus = watches.publish;
  watchReceipt = watches.receiptIdentity;

  async function guarded<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof KnowledgeStoreError) throw new KnowledgeRequestError(error.message);
      throw error;
    }
  }

  const readConfig = () => guarded(() => store.readConfig());
  const updateConfig = <T>(change: (config: StoredKnowledgeConfig) => T) => guarded(() => store.updateConfig(change));

  const loadIndex = (id: string) => indexCache.load(id);

  const projectSetting = (config: StoredKnowledgeConfig, key: string | null | undefined) => projectEmbeddingSetting(config.embedding, key, retrieval);
  const embeddingView = async (config: StoredKnowledgeConfig) => {
    const value = await embedding.view(config.embedding);
    const identity = !value.problem ? await embedding.identity(config.embedding) : undefined;
    return { ...value, ...(identity ? { identity } : {}) };
  };

  async function view(collection: StoredKnowledgeCollection, config: StoredKnowledgeConfig): Promise<KnowledgeCollectionView> {
    const definition = knowledgeWatchDefinition(collection, config);
    const localStatus = statuses.get(collection.id);
    const status = watches.jobStatus(collection.id, definition, localStatus);
    if (localStatus?.state === "failed" && status !== localStatus) statuses.delete(collection.id);
    const sources = await Promise.all(
      collection.sources.map(async (source) => ({ ...source, exists: Boolean(await stat(source.path).catch(() => null)),
        ...(source.watch ? { watchStatus: watches.status(collection.id, source.path, definition) } : {}),
      })),
    );
    return buildKnowledgeCollectionView({
      collection,
      sources,
      index: (await loadIndex(collection.id))?.index,
      status,
      embeddingIdentity: await embedding.identity(await projectSetting(config, collection.workspaceKey)),
    });
  }

  async function viewById(id: string): Promise<KnowledgeCollectionView> {
    const config = await readConfig();
    const collection = config.collections.find((candidate) => candidate.id === id);
    if (!collection) throw new KnowledgeRequestError(MISSING);
    return view(collection, config);
  }

  /** Collections visible from any of `workspaces` (global ones always; none of a remote workspace). */
  async function visibleCollections(workspaces: ResolvedKnowledgeWorkspace | null | readonly ResolvedKnowledgeWorkspace[]) {
    const config = await store.readConfig();
    const from = Array.isArray(workspaces) ? workspaces : [workspaces as ResolvedKnowledgeWorkspace | null];
    const candidates = from.length > 0 ? from : [null];
    return {
      config,
      collections: config.collections.filter((collection) =>
        candidates.some((workspace) => isKnowledgeCollectionVisible(collection, workspace)),
      ),
    };
  }

  const runSearch = (
    workspace: ResolvedKnowledgeWorkspace | null | readonly ResolvedKnowledgeWorkspace[],
    request: { query: string; collection?: string; limit?: number },
    includeMacSources = false,
  ): Promise<KnowledgeSearchResponse> =>
    runKnowledgeSearch({
      visible: (target) => guarded(() => visibleCollections(target)),
      retrieval: (key) => retrieval.get(key),
      loadEntries: async (id) => {
        const entry = await loadIndex(id);
        if (!entry) return undefined;
        entry.entries ??= prepareKnowledgeSearchEntries(entry.index);
        return entry.entries;
      },
      embedder: async (config, key) => embedding.current(await projectSetting(config, key)),
      macSnapshot: () => macSources.searchSnapshot(),
    }, workspace, request, includeMacSources);

  async function changeSources(id: string, change: (collection: StoredKnowledgeCollection) => void) {
    await updateConfig((current) => {
      const collection = current.collections.find((candidate) => candidate.id === id);
      if (!collection) throw new KnowledgeRequestError(MISSING);
      change(collection);
      collection.updatedAt = now();
    });
    // Revoke old watcher admissions before scheduling the replacement index.
    await watches.sync();
    jobs.cancel(id);
    jobs.schedule(id);
    return viewById(id);
  }

  async function addSourcePaths(id: string, paths: string[]) {
    const additions = await resolveKnowledgeSourcePaths(paths);
    return changeSources(id, (collection) => {
      for (const addition of additions) {
        if (collection.sources.some((source) => source.path === addition.path)) continue;
        if (collection.sources.length >= KNOWLEDGE_MAX_SOURCES) throw new KnowledgeRequestError(`A knowledge collection can have at most ${KNOWLEDGE_MAX_SOURCES} sources.`);
        collection.sources.push(addition);
      }
    });
  }

  return {
    onDidChangeCollections: changes.event,

    compareRecipes: (request) => guarded(() => compareRecipesForRequest(request, { readConfig: () => store.readConfig(), loadIndex }, MISSING)),
    inspect: (request) => guarded(() => inspectKnowledgeIndex({ readConfig, loadIndex }, request)),
    verifyCitations: (request) => guarded(() => verifyKnowledgeCollectionCitations({ readConfig, loadIndex }, request, MISSING)),

    async listCollections(request) {
      await watches.ready;
      const workspace = resolveKnowledgeWorkspace(request?.workspace);
      const base = { workspaceKey: workspace?.key ?? null, ...(workspace?.remote ? { remoteWorkspace: true } : {}) };
      let config: StoredKnowledgeConfig;
      try {
        config = await store.readConfig();
      } catch (error) {
        if (!(error instanceof KnowledgeStoreError)) throw error;
        return { ...base, collections: [], embedding: { configured: false, hasApiKey: false }, storeError: error.message } satisfies KnowledgeListing;
      }
      const visible = config.collections.filter((collection) => isKnowledgeCollectionVisible(collection, workspace));
      return {
        ...base,
        collections: await Promise.all(visible.map((collection) => view(collection, config))),
        embedding: await embeddingView(config),
      } satisfies KnowledgeListing;
    },

    async createCollection(request) {
      const name = validateKnowledgeName(request.name);
      const description = validateKnowledgeDescription(request.description);
      const scope = request.scope === "global" ? "global" : "workspace";
      const workspace = resolveKnowledgeWorkspace(request.workspace);
      if (scope === "workspace") {
        if (!workspace) throw new KnowledgeRequestError("Open a project to create a collection for it, or choose All projects.");
        if (workspace.remote) throw new KnowledgeRequestError(KNOWLEDGE_LOCAL_ONLY);
      }
      const timestamp = now();
      const collection: StoredKnowledgeCollection = {
        id: `kc_${randomUUID()}`,
        name,
        description,
        scope,
        ...(scope === "workspace" && workspace ? { workspaceKey: workspace.key } : {}), ...(request.exposeAsScopedMcp ? { exposeAsScopedMcp: true } : {}),
        sources: [],
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const config = await updateConfig((current) => {
        if (hasKnowledgeNameConflict(current.collections, collection)) {
          throw new KnowledgeRequestError(`A knowledge collection named "${name}" already exists.`);
        }
        current.collections.push(collection);
        return current;
      });
      fire({ collectionId: collection.id, kind: "created" });
      return view(collection, config);
    },

    async updateCollection(request) {
      const config = await updateConfig((current) => {
        const collection = current.collections.find((candidate) => candidate.id === request.id);
        if (!collection) throw new KnowledgeRequestError(MISSING);
        if (request.name !== undefined) collection.name = validateKnowledgeName(request.name);
        if (request.description !== undefined) collection.description = validateKnowledgeDescription(request.description);
        if (request.exposeAsScopedMcp !== undefined) { if (request.exposeAsScopedMcp) collection.exposeAsScopedMcp = true; else delete collection.exposeAsScopedMcp; }
        if (hasKnowledgeNameConflict(current.collections, collection)) {
          throw new KnowledgeRequestError(`A knowledge collection named "${collection.name}" already exists.`);
        }
        collection.updatedAt = now();
        return current;
      });
      fire({ collectionId: request.id, kind: "updated" });
      return view(config.collections.find((candidate) => candidate.id === request.id)!, config);
    },

    async deleteCollection(request) {
      jobs.cancel(request.id);
      await updateConfig((current) => {
        current.collections = current.collections.filter((candidate) => candidate.id !== request.id);
      });
      await watches.sync();
      indexCache.invalidate(request.id);
      statuses.delete(request.id);
      await store.deleteIndex(request.id);
      fire({ collectionId: request.id, kind: "deleted" });
    },

    addSources: (request) => addSourcePaths(request.id, request.paths),

    importLinks: (request) => runKnowledgeLinkImport(request, { fetchImpl: options.fetch, linksRoot: options.linksDirectory ?? join(getDefaultKnowledgeDirectory(), "links"), addSourcePath: (path) => addSourcePaths(request.id, [path]), view: () => viewById(request.id) }),

    async removeSource(request) {
      return changeSources(request.id, (collection) => {
        collection.sources = collection.sources.filter((source) => source.path !== request.path);
      });
    },

    async setSourceWatch(request) {
      const input = await guarded(() => saveKnowledgeWatchConsent(request, store, (config) => embedding.identity(config.embedding), now));
      jobs.cancel(input.id);
      statuses.delete(input.id);
      await watches.retry(input.id, input.path);
      fire({ collectionId: input.id, kind: "updated" });
      return viewById(input.id);
    },

    async reindex(request) {
      const config = await readConfig();
      if (!config.collections.some((candidate) => candidate.id === request.id)) throw new KnowledgeRequestError(MISSING);
      jobs.schedule(request.id);
      return viewById(request.id);
    },

    async search(request) {
      const workspace = resolveKnowledgeWorkspace(request.workspace);
      return runSearch(workspace?.remote ? null : workspace, request, !workspace?.remote);
    },

    ...createMacSourceRequests(macSources),

    getRetrievalSettings: async (request) => retrieval.get(localKey(request?.workspace)),
    setRetrievalSettings: async (request) => {
      const key = localKey(request?.workspace);
      if (!key) throw new KnowledgeRequestError(KNOWLEDGE_LOCAL_ONLY);
      return retrieval.set(key, request.settings);
    },

    async setEmbeddingConfig(request) {
      const choice = embedding.parse(request?.config);
      const config = await updateConfig((current) => {
        if (choice) current.embedding = choice;
        else delete current.embedding;
        return current;
      });
      fire({ kind: "embedding" });
      // New vectors are needed for chunks without one of this identity.
      if (choice) for (const collection of config.collections) jobs.schedule(collection.id);
      return embeddingView(config);
    },

    async setEmbeddingApiKey(request) {
      const apiKey = typeof request.apiKey === "string" ? request.apiKey.trim() : null;
      if (apiKey) await options.credentials.save(KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY, apiKey);
      else await options.credentials.delete(KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY);
      const config = await readConfig();
      fire({ kind: "embedding" });
      if (apiKey && config.embedding && !isEngineEmbeddingSetting(config.embedding)) {
        for (const collection of config.collections) {
          if ((await loadIndex(collection.id))?.index.embeddingError) jobs.schedule(collection.id);
        }
      }
      return embeddingView(config);
    },

    async searchForMcpBridge(request) {
      // The agent tool's resolution for each workspace; remote identities and invalid refs drop out,
      // so a remote project never matches a local collection by path.
      const workspaces = (Array.isArray(request?.workspaces) ? request.workspaces : [])
        .slice(0, 64)
        .map((ref) => resolveKnowledgeWorkspace(ref))
        .filter((workspace): workspace is ResolvedKnowledgeWorkspace => workspace !== null && !workspace.remote);
      return runSearch(workspaces, { query: request.query, ...(request.limit !== undefined ? { limit: request.limit } : {}) });
    },

    embedForAgent: async (request) => readConfig().then((config) => embedTextsForAgent(config.embedding, () => embedding.current(config.embedding), request)),
    async searchForAgent(request) {
      const workspace = resolveKnowledgeWorkspace(request.workspace);
      if (!workspace || workspace.remote) throw new KnowledgeRequestError(KNOWLEDGE_LOCAL_ONLY);
      return runSearch(workspace, request, true);
    },

    readDocumentForAgent: (request) => readKnowledgeDocumentForAgent(request, { visible: (ws) => guarded(() => visibleCollections(ws)), loadIndex }),
    async composeForAgent(ref) {
      const workspace = resolveKnowledgeWorkspace(ref);
      if (!workspace || workspace.remote) return undefined;
      const { collections } = await visibleCollections(workspace).catch(() => ({ collections: [] }));
      const indexed: Pick<StoredKnowledgeCollection, "name" | "description">[] = [];
      for (const collection of collections) {
        const entry = await loadIndex(collection.id);
        if (entry?.index.files.some((file) => file.chunks.length > 0)) indexed.push(collection);
      }
      // Enrolled Mac sources are searched with the collections; the model learns their names only.
      indexed.push(...(await macContributions(macSources)));
      return composeKnowledgeContribution(indexed);
    },

    embeddingsForCodeMap: () => codeMapEmbeddingAccess(() => store.readConfig(), embedding),

    async whenIdle() { await watches.whenIdle(); await jobs.whenIdle(); await watches.flush(); await macSources.whenIdle(); await watchShutdown; },

    disposeAll() {
      disposed = true;
      macSources.dispose();
      unsubscribePowerPolicy?.();
      jobs.dispose("Orvlet is shutting down.");
      watchShutdown = watches.dispose(jobs.whenIdle());
      changes.dispose();
    },
  };
}
