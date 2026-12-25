import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  ModelConfigRules,
  ProviderConfigMap,
  type PersonalProviderConfigRepository,
  type ProviderConfigLayerSnapshot,
  type ProviderConfigLayerUpdate,
} from "@orvlet/provider";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  decodeProviderConfigFile,
  encodeProviderConfigFile,
} from "./provider-config-file-codec.js";
import {
  hasProviderCredentialInputs,
  protectProviderCredentials,
  removedAccountCredentialRefs,
  ProviderCredentialStorageError,
  type ProviderCredentialStore,
} from "./provider-credentials.js";

export interface NodePersonalProviderConfigRepositoryOptions {
  readonly filePath: string;
  readonly credentialStore?: ProviderCredentialStore;
  readonly importLegacy?: () => Promise<ProviderConfigLayerUpdate | null>;
  readonly onRecovery?: (event: PersonalProviderConfigRecoveryEvent) => void;
  readonly onPollingError?: (error: unknown) => void;
  readonly pollingIntervalMs?: number | false;
}

export interface PersonalProviderConfigRecoveryEvent {
  readonly error: unknown;
}

export class NodePersonalProviderConfigRepository implements PersonalProviderConfigRepository {
  readonly #filePath: string;
  readonly #credentialStore?: ProviderCredentialStore;
  readonly #importLegacy?: () => Promise<ProviderConfigLayerUpdate | null>;
  readonly #onRecovery?: (event: PersonalProviderConfigRecoveryEvent) => void;
  readonly #onPollingError?: (error: unknown) => void;
  readonly #pollingIntervalMs: number | false;
  readonly #listeners = new Set<(reason: string) => void>();
  #pollingTimer: ReturnType<typeof setTimeout> | null = null;
  #pollingInFlight = false;
  #writeGeneration = 0;
  #pollingErrorActive = false;
  #observedRevision: string | null = null;
  #disposed = false;

  constructor(options: NodePersonalProviderConfigRepositoryOptions) {
    if (!options.filePath.trim())
      throw new Error("Personal Provider Config filePath must not be empty");
    this.#filePath = options.filePath;
    this.#credentialStore = options.credentialStore;
    this.#importLegacy = options.importLegacy;
    this.#onRecovery = options.onRecovery;
    this.#onPollingError = options.onPollingError;
    this.#pollingIntervalMs = options.pollingIntervalMs ?? 1_000;
    if (this.#pollingIntervalMs !== false && this.#pollingIntervalMs <= 0) {
      throw new Error("Personal Provider Config pollingIntervalMs must be greater than 0");
    }
  }

  async read(): Promise<ProviderConfigLayerSnapshot> {
    this.#assertNotDisposed();
    try {
      const snapshot = await this.#readCurrent();
      this.#observedRevision ??= snapshot.revision;
      return snapshot;
    } catch (error) {
      // A locked/missing credential store is actionable and must not hide all providers.
      if (error instanceof ProviderCredentialStorageError) throw error;
      const snapshot = this.#recoverInvalidFile(error);
      this.#observedRevision ??= snapshot.revision;
      return snapshot;
    } finally {
      this.#ensurePolling();
    }
  }

  async update(
    transform: (current: ProviderConfigLayerSnapshot) => ProviderConfigLayerUpdate,
  ): Promise<ProviderConfigLayerSnapshot> {
    this.#assertNotDisposed();
    try {
      const snapshot = await withFileLock(this.#filePath, async () => {
        const current = await this.#readLocked();
        const next = transform(current);
        const update = Object.freeze({
          providers: next.providers,
          models: next.models,
          providerOrder: next.providerOrder,
          defaultModelSelection: next.defaultModelSelection,
          modelRoleDefaults: next.modelRoleDefaults,
          predictiveRouting: next.predictiveRouting,
          predictiveOutcomeHistory: next.predictiveOutcomeHistory,
        });
        const committed = await this.#writeLocked(update, current);
        const snapshot = snapshotFromUpdate(committed);
        // Atomic writes may produce multiple file system events; first record the content version once writing is complete,
        // When polling reads the same version, the failure notification is not published again.
        this.#observedRevision = snapshot.revision;
        return snapshot;
      });
      this.#emit("updated");
      return snapshot;
    } finally {
      this.#ensurePolling();
    }
  }

  onDidChange(listener: (reason: string) => void): () => void {
    this.#assertNotDisposed();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#pollingTimer) clearTimeout(this.#pollingTimer);
    this.#pollingTimer = null;
    this.#listeners.clear();
  }

  async #readCurrent(): Promise<ProviderConfigLayerSnapshot> {
    // Many processes only read; slow I/O gradually extends the query until it holds a lock.
    // The official document is replaced atomically by a temporary document in the directory, so a pure reader can directly observe the complete committed document.
    const file = await readJsonFileIfExists(this.#filePath);
    if (file === null && !this.#importLegacy) return snapshotFromUpdate(emptyUpdate());
    if (file !== null) {
      const update = decodeProviderConfigFile(file.value);
      if (
        !hasProviderCredentialInputs(update) &&
        JSON.stringify(file.value) === JSON.stringify(encodeProviderConfigFile(update))
      ) {
        return snapshotFromUpdate(update);
      }
    }
    // Import and normalization will still write to disk; after acquiring the lock it must read again, so it is not overwritten by the old content from before the writer took the lock.
    return withFileLock(this.#filePath, () => this.#readLocked());
  }

  async #readLocked(): Promise<ProviderConfigLayerSnapshot> {
    const file = await readJsonFileIfExists(this.#filePath);
    if (file === null) {
      const imported = await this.#importLegacy?.();
      const update = imported ?? emptyUpdate();
      if (imported) return snapshotFromUpdate(await this.#writeLocked(update));
      return snapshotFromUpdate(update);
    }

    const update = decodeProviderConfigFile(file.value);
    const encoded = encodeProviderConfigFile(update);
    if (
      hasProviderCredentialInputs(update) ||
      JSON.stringify(file.value) !== JSON.stringify(encoded)
    ) {
      return snapshotFromUpdate(await this.#writeLocked(update));
    }
    return snapshotFromUpdate(update);
  }

  async #writeLocked(
    update: ProviderConfigLayerUpdate,
    previous?: ProviderConfigLayerUpdate,
  ): Promise<ProviderConfigLayerUpdate> {
    // The same entry point writes rules using the default choice; first rigorously validate the entire result, and only fail once a source/bad value is found.
    // Recompute the version using the same canonical form as when reading, to avoid the "write succeeded" version reading back differently because of an external key order.
    const validated = decodeProviderConfigFile(encodeProviderConfigFile(update));
    const canonical = await protectProviderCredentials(validated, this.#credentialStore, previous);
    const encoded = encodeProviderConfigFile(canonical);
    try {
      await atomicWritePrivateTextFile(this.#filePath, JSON.stringify(encoded, null, 2));
    } catch (error) {
      if (hasProviderCredentialInputs(validated)) {
        throw new ProviderCredentialStorageError(
          "The provider configuration could not be committed. The previous configuration and credential records are preserved.",
        );
      }
      throw error;
    }
    this.#writeGeneration += 1;
    // Removed accounts' records go only after the file without them is committed; a failed deletion
    // leaves an unreferenced record and never fails the write (specs/provider-account-switcher.md).
    for (const ref of removedAccountCredentialRefs(previous, canonical)) {
      await this.#credentialStore?.delete(ref).catch(() => undefined);
    }
    return canonical;
  }

  async #readPollingSnapshot(): Promise<ProviderConfigLayerSnapshot> {
    const file = await readJsonFileIfExists(this.#filePath);
    if (file === null) return snapshotFromUpdate(emptyUpdate());
    const update = decodeProviderConfigFile(file.value);
    // Polling must not publish a snapshot with externally introduced plaintext values.
    if (hasProviderCredentialInputs(update)) return this.#readCurrent();
    return snapshotFromUpdate(update);
  }

  #recoverInvalidFile(error: unknown): ProviderConfigLayerSnapshot {
    // The official file must be kept as-is when invalid and must not be overwritten as empty after backup; this process is only empty in memory
    // Overlay downloading; waiting for the user to repair the original file.
    this.#reportRecovery({ error });
    return snapshotFromUpdate(emptyUpdate());
  }

  #reportRecovery(event: PersonalProviderConfigRecoveryEvent): void {
    try {
      this.#onRecovery?.(Object.freeze(event));
    } catch {
      // Observation rollbacks are not configuration facts and must not block recovery.
    }
  }

  #ensurePolling(): void {
    // Timers of in-flight reads are cleared; cleared reads/updates must never enter the second round.
    if (
      this.#pollingIntervalMs === false ||
      this.#pollingTimer ||
      this.#pollingInFlight ||
      this.#disposed
    )
      return;
    this.#pollingTimer = setTimeout(() => {
      this.#pollingTimer = null;
      void this.#pollOnce();
    }, this.#pollingIntervalMs);
    this.#pollingTimer.unref?.();
  }

  async #pollOnce(): Promise<void> {
    this.#pollingInFlight = true;
    const writeGeneration = this.#writeGeneration;
    try {
      const snapshot = await this.#readPollingSnapshot();
      // After releasing the read lock, an old query may finish after this process has written back; discard it to avoid a backward version and duplicate notifications.
      if (writeGeneration !== this.#writeGeneration) return;
      this.#pollingErrorActive = false;
      if (this.#disposed || snapshot.revision === this.#observedRevision) return;
      this.#observedRevision = snapshot.revision;
      this.#emit("poll-changed");
    } catch (error) {
      // A successful save also makes the old query fail, and the old read failure must not be released after the new version.
      if (this.#disposed || writeGeneration !== this.#writeGeneration) return;
      if (!this.#pollingErrorActive) {
        this.#pollingErrorActive = true;
        try {
          this.#onPollingError?.(error);
        } catch {
          // Observation rollbacks must not block the next round of self-healing.
        }
        this.#emit("poll-error");
      }
    } finally {
      this.#pollingInFlight = false;
      this.#ensurePolling();
    }
  }

  #emit(reason: string): void {
    if (this.#disposed) return;
    for (const listener of this.#listeners) listener(reason);
  }

  #assertNotDisposed(): void {
    if (this.#disposed) throw new Error("NodePersonalProviderConfigRepository already dispose");
  }
}

export function createNodePersonalProviderConfigRepository(
  options: NodePersonalProviderConfigRepositoryOptions,
): NodePersonalProviderConfigRepository {
  return new NodePersonalProviderConfigRepository(options);
}

async function readJsonFileIfExists(filePath: string): Promise<{ readonly value: unknown } | null> {
  try {
    const text = await readFile(filePath, "utf8");
    return { value: JSON.parse(text) as unknown };
  } catch (error) {
    if (isFileNotFound(error)) return null;
    throw error;
  }
}

function isFileNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function emptyUpdate(): ProviderConfigLayerUpdate {
  return Object.freeze({
    providers: ProviderConfigMap.empty(),
    models: ModelConfigRules.empty(),
    providerOrder: [],
  });
}

function snapshotFromUpdate(update: ProviderConfigLayerUpdate): ProviderConfigLayerSnapshot {
  const content = JSON.stringify(encodeProviderConfigFile(update));
  return Object.freeze({
    revision: createHash("sha256").update(content).digest("hex"),
    providers: update.providers,
    models: update.models,
    // The snapshot must match the disk content corresponding to revision; otherwise padding the number group lets undeclared files change erroneously at CAS time.
    providerOrder: update.providerOrder,
    defaultModelSelection: update.defaultModelSelection,
    modelRoleDefaults: update.modelRoleDefaults,
    predictiveRouting: update.predictiveRouting,
    predictiveOutcomeHistory: update.predictiveOutcomeHistory,
  });
}
