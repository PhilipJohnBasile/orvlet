// The Local Host's encrypted-storage owner (specs/encrypted-storage.md, "Ownership"): the posture
// marker, the key in the credential store and the conversion with its progress. One conversion runs
// at a time across windows (a lock file next to the marker).
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Emitter } from "@orvlet/rpc";
import { atomicWritePrivateTextFile, withFileLock, registerTaskStoreConnectionAdmission } from "@orvlet/shared/node";
import {
  DEFAULT_STORAGE_ENCRYPTION_MARKER,
  STORAGE_ENCRYPTION_MARKER_FILE,
  STORAGE_KEY_CREDENTIAL,
  generateStorageKey,
  parseStorageKey,
  serializeStorageKey,
  storageEncryptionMarkerSchema,
  type StorageEncryptionMarker,
  type StorageKey,
} from "@orvlet/shared/storage-encryption";
import type { ICredentialService } from "../credential/credential.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  clearMediaCaches,
  compactAfterConversion,
  convertFiles,
  convertSessionStoreRows,
  convertTaskIndexRows,
  countPendingFiles,
  countSessionStorePending,
  countTaskIndexPending,
  removeTemporaryFiles,
  writeSessionStoreGuard,
  writeTaskStorageGuard,
  type ConversionOptions,
} from "./converter.js";
import type { EncryptedStorageStatus, IEncryptedStorageService } from "./encryptedStorage.js";
import { forgetHostStorageKey, hostStorageKey, registerHostStorageKey } from "./taskIndexCipher.js";
import type { ArtifactEncryptionScope, ArtifactStorageCipher } from "./artifactEnvelope.js";
import { createArtifactKeyOwner } from "./artifactKeyOwner.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
type Database = InstanceType<typeof DatabaseSync>;

const logger = createServiceLogger("encryptedStorage");
const PROGRESS_INTERVAL_MS = 250;
const QUIET_PERIOD_MS = 1_000;
const MAX_SWEEPS = 5;

export interface EncryptedStoragePaths {
  /** `{dataBaseDir}/.orvlet` */
  dataRoot: string;
  tasksIndexPath: string;
}

export interface EncryptedStorageServiceOptions {
  credentials: Pick<ICredentialService, "load" | "save" | "delete">;
  paths: EncryptedStoragePaths;
  /** Tests: called after each converted batch or file. */
  afterUnit?: () => void;
  /** Tests: the quiet period before the final sweep. */
  quietPeriodMs?: number;
  /** Tests: rows per transaction. */
  batchSize?: number;
  /**
   * The data root of the artifact and review stores, resolved per call like their own roots
   * (defaults to `paths.dataRoot`).
   */
  resolveDataRoot?: () => string;
  /** Tests: called after each artifact or review file the artifact conversion rewrites. */
  afterArtifactUnit?: () => void | Promise<void>;
}

export interface EncryptedStorageHostService extends IEncryptedStorageService {
  /** Loads the key when the store is encrypted and resumes an unfinished conversion. */
  start(): Promise<void>;
  /** Waits for a running conversion (tests and shutdown). */
  idle(): Promise<void>;
  /** The key for the Host's own agents, only for the current key id. */
  keyForAgent(keyId: string): Promise<StorageKey | undefined>;
  /** The cipher of the artifact store or the review comment store (never exposed over RPC). */
  artifactCipher(scope: ArtifactEncryptionScope): ArtifactStorageCipher;
}

/**
 * What the renderer and remote clients may call: status and commands only. The Host's agent key
 * hand-off, start/idle and the store ciphers are not reachable over RPC.
 */
export function createRendererEncryptedStorageService(service: IEncryptedStorageService): IEncryptedStorageService {
  return {
    getStatus: () => service.getStatus(),
    enable: (request) => service.enable(request),
    disable: () => service.disable(),
    resume: () => service.resume(),
    onDidChangeStatus: service.onDidChangeStatus,
    getArtifactStatus: () => service.getArtifactStatus(),
    enableArtifactEncryption: (request) => service.enableArtifactEncryption(request),
    disableArtifactEncryption: () => service.disableArtifactEncryption(),
    rotateArtifactKey: () => service.rotateArtifactKey(),
    resumeArtifactConversion: () => service.resumeArtifactConversion(),
    onDidChangeArtifactStatus: service.onDidChangeArtifactStatus,
  };
}

export function createEncryptedStorageService(options: EncryptedStorageServiceOptions): EncryptedStorageHostService {
  const markerPath = join(options.paths.dataRoot, "v2", STORAGE_ENCRYPTION_MARKER_FILE);
  const sessionDbPath = join(options.paths.dataRoot, "cli", "db", "db.sqlite");
  const artifactsRoot = join(options.paths.dataRoot, "cli", "artifacts");
  const mediaCaches = ["image-cache", "pdf-cache", "video-cache"].map((name) =>
    join(options.paths.dataRoot, "cli", name),
  );
  const changes = new Emitter<EncryptedStorageStatus>();
  // Artifact and review encryption: a separate key and marker under the same owner.
  const artifacts = createArtifactKeyOwner({
    credentials: options.credentials,
    dataRoot: options.resolveDataRoot ?? (() => options.paths.dataRoot),
    ...(options.afterArtifactUnit ? { afterUnit: options.afterArtifactUnit } : {}),
  });
  let marker: StorageEncryptionMarker = { ...DEFAULT_STORAGE_ENCRYPTION_MARKER };
  let key: StorageKey | undefined;
  let running: Promise<void> | null = null;
  let progress = { done: 0, total: 0, step: "" };
  let lastPublished = 0;

  const status = (): EncryptedStorageStatus => ({
    mode: marker.mode,
    encryptTitles: marker.encryptTitles,
    keyAvailable: marker.mode === "plaintext" && !marker.conversion ? true : Boolean(key && key.keyId === marker.keyId),
    conversion: marker.conversion
      ? {
          direction: marker.conversion.direction,
          running: running !== null,
          done: progress.done,
          total: progress.total,
          step: progress.step,
          ...(marker.conversion.lastError ? { lastError: marker.conversion.lastError } : {}),
        }
      : null,
  });
  const publish = (force = false) => {
    const now = Date.now();
    if (!force && now - lastPublished < PROGRESS_INTERVAL_MS) return;
    lastPublished = now;
    changes.fire(status());
  };

  async function readMarker(): Promise<StorageEncryptionMarker> {
    try {
      return storageEncryptionMarkerSchema.parse(JSON.parse(await readFile(markerPath, "utf8")));
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return { ...DEFAULT_STORAGE_ENCRYPTION_MARKER };
      throw new Error(`The encrypted storage marker is unreadable: ${markerPath}`, { cause: error });
    }
  }

  async function writeMarker(next: StorageEncryptionMarker): Promise<void> {
    await withFileLock(markerPath, () =>
      atomicWritePrivateTextFile(markerPath, `${JSON.stringify({ ...next, updatedAt: Date.now() }, null, 2)}\n`),
    );
    marker = next;
  }

  async function loadKey(keyId: string | undefined): Promise<StorageKey | undefined> {
    if (!keyId) return undefined;
    const cached = hostStorageKey(keyId);
    if (cached) return cached;
    try {
      const stored = await options.credentials.load(STORAGE_KEY_CREDENTIAL);
      if (!stored) return undefined;
      const parsed = parseStorageKey(stored);
      if (parsed.keyId !== keyId) return undefined;
      registerHostStorageKey(parsed);
      return parsed;
    } catch (error) {
      logger.warn(undefined, "The storage key could not be read from the credential store", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  const taskAdmission = new WeakMap<Database, { release(): void }>();

  function openDatabase(path: string): Database | undefined {
    if (!existsSync(path)) return undefined;
    const db = new DatabaseSync(path, { timeout: 15_000 });
    // Overwritten plaintext is zeroed in the pages this connection rewrites.
    db.exec("pragma secure_delete = on");
    if (path === sessionDbPath) taskAdmission.set(db, registerTaskStoreConnectionAdmission(db));
    return db;
  }

  function closeSessionDatabase(db: Database | undefined): void {
    if (!db) return;
    try { taskAdmission.get(db)?.release(); }
    finally { taskAdmission.delete(db); db.close(); }
  }

  function setGuards(guard: { mode: "plaintext" | "encrypted"; titles: "plaintext" | "encrypted"; keyId: string | null }): void {
    const session = openDatabase(sessionDbPath);
    try {
      if (session) writeSessionStoreGuard(session, guard);
    } finally {
      closeSessionDatabase(session);
    }
    const tasks = openDatabase(options.paths.tasksIndexPath);
    try {
      if (tasks) writeTaskStorageGuard(tasks, guard);
    } finally {
      tasks?.close();
    }
  }

  async function convert(direction: "encrypt" | "decrypt"): Promise<void> {
    if (!key) throw new Error("The encryption key is not available, so the conversion cannot continue.");
    const conversion: ConversionOptions = {
      direction,
      key,
      encryptTitles: marker.encryptTitles,
      onProgress: (next) => {
        progress = { ...progress, ...next };
        publish();
      },
      ...(options.afterUnit ? { afterUnit: options.afterUnit } : {}),
      ...(options.batchSize ? { batchSize: options.batchSize } : {}),
    };
    const session = openDatabase(sessionDbPath);
    const tasks = openDatabase(options.paths.tasksIndexPath);
    try {
      await removeTemporaryFiles(artifactsRoot);
      const counter = { done: 0, total: 0 };
      counter.total =
        (session ? countSessionStorePending(session, conversion) : 0) +
        (tasks ? countTaskIndexPending(tasks, conversion) : 0) +
        (await countPendingFiles(artifactsRoot, direction));
      progress = { done: 0, total: counter.total, step: "" };
      publish(true);
      const guardsSetAt = Date.now();
      for (let sweep = 0; sweep < MAX_SWEEPS; sweep += 1) {
        const startedAt = Date.now();
        let changed = 0;
        if (session) changed += convertSessionStoreRows(session, conversion, counter);
        if (tasks) changed += convertTaskIndexRows(tasks, conversion, counter);
        changed += await convertFiles(artifactsRoot, conversion, counter);
        // Done when a sweep that began after the quiet period found nothing left (a writer with a
        // stale view is rejected by the guards, never stored as plaintext).
        if (changed === 0 && startedAt - guardsSetAt >= (options.quietPeriodMs ?? QUIET_PERIOD_MS)) break;
        if (changed === 0) {
          await new Promise((resolve) => setTimeout(resolve, options.quietPeriodMs ?? QUIET_PERIOD_MS));
        }
      }
      if (direction === "encrypt") await clearMediaCaches(mediaCaches);
      progress = { ...progress, step: "compact" };
      publish(true);
      if (session) compactAfterConversion(session, {});
      if (tasks) compactAfterConversion(tasks, { rebuildTaskSearch: true });
    } finally {
      closeSessionDatabase(session);
      tasks?.close();
    }
  }

  function runConversion(direction: "encrypt" | "decrypt"): Promise<void> {
    if (running) return running;
    running = (async () => {
      try {
        await withFileLock(
          `${markerPath}.conversion`,
          async () => {
            // Re-asserted on every run, so a conversion interrupted before its guards were written
            // still protects new writes when it resumes.
            setGuards(
              direction === "encrypt"
                ? { mode: "encrypted", titles: marker.encryptTitles ? "encrypted" : "plaintext", keyId: key?.keyId ?? null }
                : { mode: "plaintext", titles: "plaintext", keyId: key?.keyId ?? null },
            );
            await convert(direction);
            if (direction === "decrypt") {
              setGuards({ mode: "plaintext", titles: "plaintext", keyId: null });
              const previousKeyId = marker.keyId;
              await options.credentials.delete(STORAGE_KEY_CREDENTIAL);
              if (previousKeyId) forgetHostStorageKey(previousKeyId);
              key = undefined;
              await writeMarker({ schemaVersion: 1, mode: "plaintext", encryptTitles: false, updatedAt: Date.now() });
            } else {
              const { conversion: _done, ...rest } = marker;
              await writeMarker(rest);
            }
          },
          { lockMaxWaitMs: 2_000 },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(undefined, "Encrypted storage conversion stopped", { direction, error: message });
        if (marker.conversion) {
          await writeMarker({ ...marker, conversion: { ...marker.conversion, lastError: message.slice(0, 2_000) } }).catch(
            () => undefined,
          );
        }
      } finally {
        running = null;
        publish(true);
      }
    })();
    publish(true);
    return running;
  }

  async function enable(request: { encryptTitles: boolean }): Promise<EncryptedStorageStatus> {
    if (running) throw new Error("A storage conversion is already running.");
    marker = await readMarker();
    if (marker.mode === "encrypted" && !marker.conversion) return status();
    let next = marker.mode === "encrypted" ? await loadKey(marker.keyId) : undefined;
    if (!next) {
      next = generateStorageKey();
      // Fails closed when OS-backed encryption is unavailable; the read-back proves the Keychain works.
      await options.credentials.save(STORAGE_KEY_CREDENTIAL, serializeStorageKey(next));
      const stored = await options.credentials.load(STORAGE_KEY_CREDENTIAL);
      if (!stored || parseStorageKey(stored).keyId !== next.keyId) {
        throw new Error("The encryption key could not be verified in the credential store.");
      }
      registerHostStorageKey(next);
    }
    key = next;
    await writeMarker({
      schemaVersion: 1,
      mode: "encrypted",
      encryptTitles: request.encryptTitles,
      keyId: next.keyId,
      conversion: { direction: "encrypt", startedAt: Date.now() },
      updatedAt: Date.now(),
    });
    setGuards({ mode: "encrypted", titles: request.encryptTitles ? "encrypted" : "plaintext", keyId: next.keyId });
    void runConversion("encrypt");
    return status();
  }

  async function disable(): Promise<EncryptedStorageStatus> {
    if (running) throw new Error("A storage conversion is already running.");
    marker = await readMarker();
    if (marker.mode === "plaintext" && !marker.conversion) return status();
    key = await loadKey(marker.keyId);
    if (!key) {
      throw new Error(
        "The encryption key is not available, so your tasks cannot be decrypted. Nothing was changed.",
      );
    }
    await writeMarker({
      ...marker,
      mode: "plaintext",
      encryptTitles: false,
      conversion: { direction: "decrypt", startedAt: Date.now() },
    });
    // New writes are plaintext from now on; the key id stays until nothing encrypted is left.
    setGuards({ mode: "plaintext", titles: "plaintext", keyId: key.keyId });
    void runConversion("decrypt");
    return status();
  }

  return {
    async getStatus() {
      marker = await readMarker();
      return status();
    },
    enable,
    disable,
    async resume() {
      marker = await readMarker();
      if (!marker.conversion || running) return status();
      key = await loadKey(marker.keyId);
      if (!key) throw new Error("The encryption key is not available, so the conversion cannot continue.");
      const { lastError: _previous, ...conversion } = marker.conversion;
      await writeMarker({ ...marker, conversion });
      void runConversion(conversion.direction);
      return status();
    },
    async start() {
      await artifacts.start();
      try {
        marker = await readMarker();
      } catch (error) {
        logger.warn(undefined, "Encrypted storage marker could not be read", {
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (marker.mode === "plaintext" && !marker.conversion) return;
      key = await loadKey(marker.keyId);
      publish(true);
      if (marker.conversion && key && !marker.conversion.lastError) {
        void runConversion(marker.conversion.direction);
      }
    },
    idle: async () => {
      while (running) await running;
      await artifacts.idle();
    },
    async keyForAgent(keyId) {
      if (!keyId || keyId !== marker.keyId) {
        marker = await readMarker().catch(() => marker);
      }
      if (keyId !== marker.keyId) return undefined;
      return key && key.keyId === keyId ? key : await loadKey(keyId);
    },
    onDidChangeStatus: changes.event,
    getArtifactStatus: () => artifacts.getStatus(),
    enableArtifactEncryption: (request) => artifacts.enable(request),
    disableArtifactEncryption: () => artifacts.disable(),
    rotateArtifactKey: () => artifacts.rotate(),
    resumeArtifactConversion: () => artifacts.resume(),
    onDidChangeArtifactStatus: artifacts.onDidChangeStatus,
    artifactCipher: (scope) => artifacts.cipher(scope),
  };
}
