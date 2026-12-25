import { defaultFetchArtifact } from "./accelerationArtifact.js";
/**
 * Electron Main single-owner lifecycle manager for model acceleration components
 * (specs/acceleration-component-provenance-row3250.md).
 */
import {
  ACCELERATION_COMPONENT_CATALOG,
  accelerationComponentChannelRequestSchema,
  accelerationComponentConsentRequestSchema,
  accelerationComponentIdRequestSchema,
  accelerationComponentInstallRequestSchema,
  accelerationComponentSelectRequestSchema,
  evaluateAccelerationCompatibility,
  type AccelerationComponentBuild,
  type AccelerationComponentCatalogEntry,
  type AccelerationComponentChannel,
  type AccelerationComponentConsentEntry,
  type AccelerationComponentId,
  type AccelerationComponentRecord,
  type AccelerationComponentsStatus,
  type AccelerationTargetModelSummary,
} from "@orvlet/shared/acceleration-components";
import type {
  AccelerationComponentManager,
  AccelerationComponentManagerDependencies,
} from "./accelerationComponentContract.js";
import {
  buildComponentInstallPreview,
  buildComponentStatusView,
  consentReceiptFor,
  inspectComponentHealthOnDisk,
  removeComponentBuildOnDisk,
  resolveComponentRelease,
  stageVerifiedComponentBuild,
  verifyBuildOnDisk,
  type ComponentRuntimeState,
} from "./accelerationComponentOperations.js";
import { createAccelerationComponentStore } from "./accelerationComponentStore.js";

export function createAccelerationComponentManager(
  dependencies: AccelerationComponentManagerDependencies,
): AccelerationComponentManager {
  const store = createAccelerationComponentStore(dependencies.root);
  const catalog = dependencies.catalog ?? ACCELERATION_COMPONENT_CATALOG;
  const hostPlatform = dependencies.platform ?? process.platform;
  const hostArch = dependencies.arch ?? process.arch;
  const fetchArtifact = dependencies.fetchArtifact ?? defaultFetchArtifact;
  const log = dependencies.logger;

  const states = new Map<AccelerationComponentId, ComponentRuntimeState>(catalog.map((entry) => [entry.id, {}]));
  let consents: Record<string, AccelerationComponentConsentEntry> = {};
  let channels: Record<string, AccelerationComponentChannel> = {};
  let loaded = false;
  let disposed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const activeAbort = new AbortController();
  let cachedModels: readonly AccelerationTargetModelSummary[] | undefined;
  let cachedLoadedModelId: string | undefined;

  const serialize = <T>(op: () => Promise<T>): Promise<T> => {
    const next = queue.then(op, op);
    queue = next.catch(() => undefined);
    return next;
  };
  const entryFor = (id: AccelerationComponentId): AccelerationComponentCatalogEntry => {
    const entry = catalog.find((item) => item.id === id);
    if (!entry) throw new Error(`Unknown acceleration component ${id}.`);
    return entry;
  };
  const channelOf = (id: AccelerationComponentId): AccelerationComponentChannel => channels[id] ?? "stable";
  const consentFor = (entry: AccelerationComponentCatalogEntry) => {
    const saved = consents[entry.id];
    return saved && saved.acceptanceKey === entry.companionTerms?.acceptanceKey ? saved : undefined;
  };

  const loadRecord = async (id: AccelerationComponentId) => {
    const state = states.get(id)!;
    const read = await store.readRecord(id);
    if (read.kind === "ok") {
      const entry = entryFor(id);
      if (entry.releases.length === 0 && (read.record.current || read.record.previous)) {
        delete state.record;
        state.damaged = true;
        state.message = "This legacy package has no reviewed release identity. Its files were left in place.";
        return;
      }
      state.record = read.record;
      state.damaged = false;
    } else if (read.kind === "missing") {
      delete state.record;
      state.damaged = false;
    } else {
      delete state.record;
      state.damaged = true;
      state.message = read.reason;
    }
  };

  const ensureLoaded = async () => {
    if (loaded) return;
    consents = await store.readConsents();
    channels = await store.readChannels();
    for (const entry of catalog) await loadRecord(entry.id);
    loaded = true;
  };

  const refreshModels = async () => {
    if (dependencies.installedModels) cachedModels = await dependencies.installedModels().catch(() => undefined);
    if (dependencies.loadedModelId) cachedLoadedModelId = await dependencies.loadedModelId().catch(() => undefined);
  };

  const snapshot = (): AccelerationComponentsStatus => ({
    updatedAt: new Date().toISOString(),
    components: catalog.map((entry) =>
      buildComponentStatusView({
        entry,
        state: states.get(entry.id)!,
        channel: channelOf(entry.id),
        consent: consentFor(entry),
        hostPlatform,
        hostArch,
        installedModels: cachedModels,
        loadedModelId: cachedLoadedModelId,
        selectionAvailable: dependencies.applySelection !== undefined,
      }),
    ),
  });

  const emit = () => {
    try {
      dependencies.onStatus?.(snapshot());
    } catch (error) {
      log.warn(`[acceleration-components] status listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const previewFor = async (
    entry: AccelerationComponentCatalogEntry,
    revision: string | undefined,
    channelOverride: AccelerationComponentChannel | undefined,
    inlineConsentKey: string | undefined,
  ) => {
    await loadRecord(entry.id);
    const { release, channel } = resolveComponentRelease(entry, channelOf, revision, channelOverride);
    const preview = buildComponentInstallPreview({
      store,
      entry,
      state: states.get(entry.id)!,
      release,
      channel,
      consent: consentFor(entry),
      inlineConsentKey,
      hostPlatform,
      hostArch,
      offline: dependencies.isOffline?.() === true,
      freeBytes: await dependencies.freeBytes?.(store.root),
    });
    return { preview, release, channel };
  };

  return {
    async start() {
      await serialize(async () => {
        await ensureLoaded();
      });
    },
    status: () => serialize(async () => { await ensureLoaded(); await refreshModels(); return snapshot(); }),
    recordConsent(raw) {
      return serialize(async () => {
        if (disposed) throw new Error("Orvlet is quitting; consent was not updated.");
        await ensureLoaded();
        const parsed = accelerationComponentConsentRequestSchema.parse(raw);
        const entry = entryFor(parsed.componentId);
        if (parsed.acceptanceKey !== entry.companionTerms?.acceptanceKey) {
          throw new Error("Companion terms changed or the acceptance key does not match the current terms receipt.");
        }
        consents = await store.writeConsent(entry.id, parsed.accepted ? consentReceiptFor(entry) : null);
        emit();
        return snapshot();
      });
    },
    setChannel(raw) {
      return serialize(async () => {
        if (disposed) throw new Error("Orvlet is quitting; channel was not changed.");
        await ensureLoaded();
        const parsed = accelerationComponentChannelRequestSchema.parse(raw);
        entryFor(parsed.componentId);
        channels = await store.writeChannel(parsed.componentId, parsed.channel);
        emit();
        return snapshot();
      });
    },
    preview(raw) {
      return serialize(async () => {
        await ensureLoaded();
        const parsed = accelerationComponentInstallRequestSchema.parse(raw);
        const entry = entryFor(parsed.componentId);
        return (await previewFor(entry, parsed.revision, parsed.channel, parsed.acceptConsentKey)).preview;
      });
    },
    install(raw) {
      return serialize(async () => {
        if (disposed) throw new Error("Orvlet is quitting; nothing was installed.");
        await ensureLoaded();
        await refreshModels();
        const parsed = accelerationComponentInstallRequestSchema.parse(raw);
        const entry = entryFor(parsed.componentId);
        const state = states.get(entry.id)!;
        const { preview, release, channel } = await previewFor(entry, parsed.revision, parsed.channel, parsed.acceptConsentKey);
        if (preview.blockers.length > 0) throw new Error(preview.blockers[0]);
        if (entry.companionTerms?.requiresConsent && parsed.acceptConsentKey === entry.companionTerms.acceptanceKey) {
          consents = await store.writeConsent(entry.id, consentReceiptFor(entry));
        }
        const old = state.record;
        if (preview.kind === "swap" && old?.previous && old.current) {
          const prevCheck = await verifyBuildOnDisk(store, entry, old.previous);
          if (!prevCheck.ok) throw new Error(`Cannot switch to retained build: ${prevCheck.reason}`);
          const swapped: AccelerationComponentRecord = {
            version: 1, componentId: entry.id, current: old.previous, previous: old.current,
            updatedAt: new Date().toISOString(),
          };
          await store.writeRecord(swapped);
          state.record = swapped; delete state.message; delete state.health;
          emit();
          return snapshot();
        }
        try {
          const build = await stageVerifiedComponentBuild({
            store, entry, release, channel, fetchArtifact, signal: activeAbort.signal,
            commit: async (current) => {
              const nextRecord: AccelerationComponentRecord = {
                version: 1, componentId: entry.id, current,
                ...(old?.current ? { previous: old.current } : {}),
                updatedAt: new Date().toISOString(),
              };
              await store.writeRecord(nextRecord);
              state.record = nextRecord;
            },
          });
          delete state.message;
          state.health = {
            componentId: entry.id, state: "healthy", checkedAt: new Date().toISOString(),
            revision: build.revision, sha256Verified: true, detail: `Installed ${build.version} with verified SHA-256.`,
          };
          log.info(`[acceleration-components] installed ${entry.id} ${build.version} (${build.revision})`);
          emit();
          return snapshot();
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          state.message = reason;
          log.warn(`[acceleration-components] install ${entry.id} failed: ${reason}`);
          emit();
          throw new Error(reason);
        }
      });
    },
    select(raw) {
      return serialize(async () => {
        if (disposed) throw new Error("Orvlet is quitting; selection was not changed.");
        await ensureLoaded(); await refreshModels();
        const parsed = accelerationComponentSelectRequestSchema.parse(raw);
        const entry = entryFor(parsed.componentId);
        const state = states.get(entry.id)!;
        await loadRecord(entry.id);
        if (state.damaged) throw new Error(`${entry.name}'s install record is damaged.`);
        if (state.record?.removalPending) throw new Error(`Finish removing ${entry.name} before changing selection.`);
        if (parsed.selected) {
          const host = `${hostPlatform}-${hostArch}`;
          if (!entry.platforms.includes(host)) throw new Error(`${entry.name} is not supported on ${host}.`);
          if (entry.storage !== "builtin" && entry.storage !== "embedded") {
            if (!state.record?.current) throw new Error(`Install ${entry.name} before selecting it.`);
            const verified = await verifyBuildOnDisk(store, entry, state.record.current);
            if (!verified.ok) throw new Error(`Cannot select ${entry.name}: ${verified.reason}`);
          }
          if (parsed.targetModelId) {
            const compat = evaluateAccelerationCompatibility(entry, {
              platform: hostPlatform, arch: hostArch, installedModels: cachedModels, loadedModelId: parsed.targetModelId,
            });
            if (entry.storage !== "builtin" && !compat.matchingModelIds.includes(parsed.targetModelId)) {
              throw new Error(`${entry.name} is not declared compatible with target model ${parsed.targetModelId}.`);
            }
          }
        }
        if (!dependencies.applySelection) throw new Error("Use Orvlet Engine load options to change the runtime selection.");
        await dependencies.applySelection(entry.id, parsed.targetModelId, parsed.selected);
        const nextRecord: AccelerationComponentRecord = {
          version: 1, componentId: entry.id,
          ...(state.record?.current ? { current: state.record.current } : {}),
          ...(state.record?.previous ? { previous: state.record.previous } : {}),
          selected: parsed.selected,
          ...(parsed.selected && parsed.targetModelId ? { targetModelId: parsed.targetModelId } : {}),
          updatedAt: new Date().toISOString(),
        };
        await store.writeRecord(nextRecord);
        state.record = nextRecord; delete state.message;
        emit();
        return snapshot();
      });
    },
    rollback(raw) {
      return serialize(async () => {
        if (disposed) throw new Error("Orvlet is quitting; rollback did not run.");
        await ensureLoaded();
        const parsed = accelerationComponentIdRequestSchema.parse(raw);
        const entry = entryFor(parsed.componentId);
        const state = states.get(entry.id)!;
        await loadRecord(entry.id);
        const record = state.record;
        if (state.damaged || record?.removalPending) throw new Error(`Finish recovery for ${entry.name} before rolling back.`);
        if (!record?.current || !record.previous) throw new Error(`There is no previous ${entry.name} build to roll back to.`);
        const verified = await verifyBuildOnDisk(store, entry, record.previous);
        if (!verified.ok) throw new Error(`Rollback refused: ${verified.reason}`);
        const nextRecord: AccelerationComponentRecord = {
          version: 1, componentId: entry.id, current: record.previous, previous: record.current,
          updatedAt: new Date().toISOString(),
        };
        await store.writeRecord(nextRecord);
        state.record = nextRecord; delete state.message;
        state.health = {
          componentId: entry.id, state: "healthy", checkedAt: new Date().toISOString(),
          revision: nextRecord.current!.revision, sha256Verified: true,
          detail: `Rolled back to ${nextRecord.current!.version} (SHA-256 verified).`,
        };
        emit();
        return snapshot();
      });
    },
    remove(raw) {
      return serialize(async () => {
        if (disposed) throw new Error("Orvlet is quitting; removal did not run.");
        await ensureLoaded();
        const parsed = accelerationComponentIdRequestSchema.parse(raw);
        const entry = entryFor(parsed.componentId);
        if (entry.storage === "builtin" || entry.storage === "embedded") {
          throw new Error(`${entry.name} is ${entry.storage} and cannot be removed separately from its owner.`);
        }
        const state = states.get(entry.id)!;
        await loadRecord(entry.id);
        if (state.damaged) throw new Error("Removal refused: the component install record is damaged and was left in place.");
        const record = state.record;
        if (!record?.current && !record?.previous) return snapshot();
        const builds = [record.current, record.previous].filter((item): item is AccelerationComponentBuild => item !== undefined);
        const retry = record.removalPending === true;
        for (const build of builds) {
          const check = await verifyBuildOnDisk(store, entry, build, retry);
          if (!check.ok) throw new Error(`Removal refused: ${check.reason}`);
        }
        const pending: AccelerationComponentRecord = {
          ...record, removalPending: true, selected: false, updatedAt: new Date().toISOString(),
        };
        await store.writeRecord(pending);
        state.record = pending;
        emit();
        if (dependencies.afterRemovalPendingWritten) await dependencies.afterRemovalPendingWritten();
        for (const build of builds) await removeComponentBuildOnDisk(store, entry, build);
        const cleaned: AccelerationComponentRecord = {
          version: 1, componentId: entry.id, selected: false, updatedAt: new Date().toISOString(),
        };
        await store.writeRecord(cleaned);
        state.record = cleaned; delete state.message; delete state.health;
        emit();
        return snapshot();
      });
    },
    inspectHealth(raw) {
      return serialize(async () => {
        if (disposed) throw new Error("Orvlet is quitting; health check did not run.");
        await ensureLoaded();
        const parsed = accelerationComponentIdRequestSchema.parse(raw);
        const entry = entryFor(parsed.componentId);
        const state = states.get(entry.id)!;
        await loadRecord(entry.id);
        const health = await inspectComponentHealthOnDisk(store, entry, state);
        state.health = health;
        emit();
        return health;
      });
    },
    async dispose() {
      disposed = true;
      activeAbort.abort();
      await queue;
    },
  };
}
