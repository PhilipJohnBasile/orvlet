// The Host's owner of artifact and review encryption (specs/encrypted-storage.md, "Artifact and review
// encryption"): the keyring in the credential store, the posture marker, the conversion with its
// progress, and the scoped ciphers it hands to the artifact store and the review comment store. The
// key never leaves this module except inside those ciphers' seal and open calls.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Emitter, type Event } from "@orvlet/rpc";
import { ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE } from "@orvlet/shared";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import type { ICredentialService } from "../credential/credential.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  ARTIFACT_ENCRYPTION_MARKER_FILE,
  ARTIFACT_KEYRING_CREDENTIAL,
  ARTIFACT_WRITE_LOCKED_MESSAGE,
  ArtifactStorageLockedError,
  DEFAULT_ARTIFACT_ENCRYPTION_MARKER,
  artifactEncryptionMarkerSchema,
  artifactFileAad,
  assertArtifactRelativePath,
  escapeArtifactPlaintext,
  generateArtifactKey,
  markerEncryptsScope,
  openStoredArtifactFile,
  parseArtifactKeyring,
  sealArtifactFile,
  sealedArtifactFileKeyId,
  serializeArtifactKeyring,
  storedArtifactFileKind,
  type ArtifactEncryptionMarker,
  type ArtifactEncryptionScope,
  type ArtifactEncryptionScopes,
  type ArtifactKeyringEntry,
  type ArtifactStorageCipher,
} from "./artifactEnvelope.js";
import {
  convergeArtifactFiles,
  countPendingArtifactFiles,
  type ArtifactConversionRoots,
} from "./artifactConverter.js";
import type { ArtifactEncryptionStatus } from "./encryptedStorage.js";

const logger = createServiceLogger("artifactEncryption");
const PROGRESS_INTERVAL_MS = 250;
const KEY_RETRY_MS = 2_000;
const MAX_PASSES = 5;

export interface ArtifactKeyOwnerOptions {
  credentials: Pick<ICredentialService, "load" | "save" | "delete">;
  /** `{dataBaseDir}/.orvlet`, resolved per call like the stores' roots. */
  dataRoot: () => string;
  /** Tests: called after each rewritten file. */
  afterUnit?: () => void | Promise<void>;
}

export interface ArtifactKeyOwner {
  getStatus(): Promise<ArtifactEncryptionStatus>;
  enable(request: { scopes: ArtifactEncryptionScopes }): Promise<ArtifactEncryptionStatus>;
  disable(): Promise<ArtifactEncryptionStatus>;
  rotate(): Promise<ArtifactEncryptionStatus>;
  resume(): Promise<ArtifactEncryptionStatus>;
  /** Loads the keyring when needed and resumes or completes an unfinished conversion. Never throws. */
  start(): Promise<void>;
  idle(): Promise<void>;
  /** The cipher of one store; it encodes and opens that store's files only. */
  cipher(scope: ArtifactEncryptionScope): ArtifactStorageCipher;
  readonly onDidChangeStatus: Event<ArtifactEncryptionStatus>;
}

function parseScopes(value: unknown): ArtifactEncryptionScopes {
  const scopes = value as Partial<ArtifactEncryptionScopes> | null | undefined;
  const parsed = { artifacts: scopes?.artifacts === true, reviewComments: scopes?.reviewComments === true };
  if (!parsed.artifacts && !parsed.reviewComments) {
    throw new Error("Choose artifact versions, review comments or both to encrypt.");
  }
  return parsed;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createArtifactKeyOwner(options: ArtifactKeyOwnerOptions): ArtifactKeyOwner {
  const markerPath = () => join(options.dataRoot(), "v2", ARTIFACT_ENCRYPTION_MARKER_FILE);
  const roots = (): ArtifactConversionRoots => ({
    artifacts: join(options.dataRoot(), "artifacts", "v1"),
    reviewComments: join(options.dataRoot(), "review-comments", "v1"),
  });
  const changes = new Emitter<ArtifactEncryptionStatus>();
  const keys = new Map<string, ArtifactKeyringEntry>();
  const missedAt = new Map<string, number>();
  let marker: ArtifactEncryptionMarker = { ...DEFAULT_ARTIFACT_ENCRYPTION_MARKER };
  let running: Promise<void> | null = null;
  let starting: Promise<void> | null = null;
  let progress = { done: 0, total: 0 };
  let lastPublished = 0;

  const status = (): ArtifactEncryptionStatus => {
    const current = marker.keyId ? keys.get(marker.keyId) : undefined;
    return {
      mode: marker.mode,
      scopes: { ...marker.scopes },
      keyAvailable: marker.mode === "plaintext" && !marker.conversion ? true : Boolean(current),
      ...(marker.keyId ? { keyId: marker.keyId } : {}),
      ...(current ? { keyCreatedAt: current.createdAt } : {}),
      conversion: marker.conversion
        ? {
            reason: marker.conversion.reason,
            running: running !== null,
            done: progress.done,
            total: progress.total,
            ...(marker.conversion.lastError ? { lastError: marker.conversion.lastError } : {}),
          }
        : null,
    };
  };
  const publish = (force = false) => {
    const now = Date.now();
    if (!force && now - lastPublished < PROGRESS_INTERVAL_MS) return;
    lastPublished = now;
    changes.fire(status());
  };

  async function readMarker(): Promise<ArtifactEncryptionMarker> {
    try {
      return artifactEncryptionMarkerSchema.parse(JSON.parse(await readFile(markerPath(), "utf8")));
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return { ...DEFAULT_ARTIFACT_ENCRYPTION_MARKER };
      throw new Error(`The artifact encryption marker is unreadable: ${markerPath()}`, { cause: error });
    }
  }

  async function writeMarker(next: ArtifactEncryptionMarker): Promise<void> {
    const path = markerPath();
    const value = { ...next, updatedAt: Date.now() };
    await withFileLock(path, () => atomicWritePrivateTextFile(path, `${JSON.stringify(value, null, 2)}\n`));
    marker = value;
  }

  /** Reads the whole keyring into memory; an unreadable credential store leaves the cache as it is. */
  async function reloadKeyring(): Promise<ArtifactKeyringEntry[]> {
    try {
      const stored = await options.credentials.load(ARTIFACT_KEYRING_CREDENTIAL);
      const entries = stored ? parseArtifactKeyring(stored) : [];
      for (const entry of entries) keys.set(entry.keyId, entry);
      return entries;
    } catch (error) {
      logger.warn(undefined, "The artifact keyring could not be read from the credential store", {
        error: errorText(error),
      });
      return [...keys.values()];
    }
  }

  async function resolveKey(keyId: string | undefined): Promise<ArtifactKeyringEntry | undefined> {
    if (!keyId) return undefined;
    const cached = keys.get(keyId);
    if (cached) return cached;
    const missed = missedAt.get(keyId);
    if (missed !== undefined && Date.now() - missed < KEY_RETRY_MS) return undefined;
    await reloadKeyring();
    const found = keys.get(keyId);
    if (found) missedAt.delete(keyId);
    else missedAt.set(keyId, Date.now());
    return found;
  }

  /** Saves the keyring and reads it back; fails closed when the credential store cannot keep it. */
  async function saveKeyring(entries: readonly ArtifactKeyringEntry[]): Promise<void> {
    await options.credentials.save(ARTIFACT_KEYRING_CREDENTIAL, serializeArtifactKeyring(entries));
    const stored = await options.credentials.load(ARTIFACT_KEYRING_CREDENTIAL);
    const readBack = stored ? parseArtifactKeyring(stored).map((entry) => entry.keyId).sort() : [];
    if (readBack.join(",") !== entries.map((entry) => entry.keyId).sort().join(",")) {
      throw new Error("The artifact encryption key could not be verified in the credential store.");
    }
    for (const entry of entries) keys.set(entry.keyId, entry);
  }

  async function converge(current: ArtifactKeyringEntry | undefined): Promise<void> {
    const target = marker;
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const result = await convergeArtifactFiles({
        roots: roots(),
        encrypts: (scope) => markerEncryptsScope(target, scope),
        ...(current ? { key: current } : {}),
        keyFor: (keyId) => keys.get(keyId),
        onProgress: (next) => {
          progress = next;
          publish();
        },
        ...(options.afterUnit ? { afterUnit: options.afterUnit } : {}),
      });
      if (result.unreadable > 0) {
        throw new Error(
          `${result.unreadable} encrypted file${result.unreadable === 1 ? "" : "s"} could not be opened (${result.firstUnreadable}). Nothing was deleted and every key was kept; restore the key and choose Resume.`,
        );
      }
      // Writers hold the task lock and read the marker inside it, so a pass that rewrote nothing
      // proves every file is in the target form.
      if (result.changed === 0 && result.removedTemporary === 0) return;
    }
    throw new Error("Artifact files kept changing during the conversion. Choose Resume to finish it.");
  }

  function runConversion(): Promise<void> {
    if (running) return running;
    running = (async () => {
      try {
        await withFileLock(
          `${markerPath()}.conversion`,
          async () => {
            marker = await readMarker();
            if (!marker.conversion) return;
            await reloadKeyring();
            const current = marker.mode === "encrypted" ? keys.get(marker.keyId ?? "") : undefined;
            if (marker.mode === "encrypted" && !current) {
              throw new Error("The artifact encryption key is not available, so the conversion cannot continue.");
            }
            progress = { done: 0, total: 0 };
            publish(true);
            await converge(current);
            if (marker.mode === "plaintext") {
              // Nothing encrypted remains: only now is the keyring deleted.
              await options.credentials.delete(ARTIFACT_KEYRING_CREDENTIAL);
              keys.clear();
              await writeMarker({ ...DEFAULT_ARTIFACT_ENCRYPTION_MARKER });
            } else {
              // Nothing references the other keys any more (a finished rotation or an older key).
              const keyring = await reloadKeyring();
              if (keyring.some((entry) => entry.keyId !== current!.keyId)) {
                await saveKeyring([current!]);
                for (const keyId of keys.keys()) if (keyId !== current!.keyId) keys.delete(keyId);
              }
              const { conversion: _finished, ...rest } = marker;
              await writeMarker(rest);
            }
          },
          { lockMaxWaitMs: 2_000 },
        );
      } catch (error) {
        const message = errorText(error);
        logger.warn(undefined, "Artifact encryption conversion stopped", { error: message });
        // Another window's Host holds the conversion: it is not a failure of this conversion.
        const busy = (error as { code?: string }).code === ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE;
        if (marker.conversion && !busy) {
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

  const assertIdle = () => {
    if (running) throw new Error("An artifact encryption change is already running.");
  };

  /**
   * Commands and conversions of every window's Host take the same conversion lock, so a command
   * never changes the marker under a running conversion. `run` returns whether to start converting.
   */
  async function command(run: () => Promise<boolean>): Promise<ArtifactEncryptionStatus> {
    assertIdle();
    let convert: boolean;
    try {
      convert = await withFileLock(`${markerPath()}.conversion`, run, { lockMaxWaitMs: 2_000 });
    } catch (error) {
      if ((error as { code?: string }).code === ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE) {
        throw new Error("Another Orvlet window is changing artifact encryption. Try again when it has finished.", {
          cause: error,
        });
      }
      throw error;
    }
    if (convert) void runConversion();
    return status();
  }

  const enable = (request: { scopes: ArtifactEncryptionScopes }) =>
    command(async () => {
      const scopes = parseScopes(request?.scopes);
      marker = await readMarker();
      if (marker.mode === "encrypted") {
        if (!(await resolveKey(marker.keyId))) {
          throw new Error("The artifact encryption key is not available, so nothing was changed.");
        }
        const same = marker.scopes.artifacts === scopes.artifacts && marker.scopes.reviewComments === scopes.reviewComments;
        if (same && !marker.conversion) return false;
        await writeMarker({ ...marker, scopes, conversion: { reason: "encrypt", startedAt: Date.now() } });
        return true;
      }
      // An unfinished decryption still holds its key: reuse it instead of creating another.
      let current = await resolveKey(marker.keyId);
      if (!current) {
        current = generateArtifactKey(Date.now());
        await saveKeyring([...(await reloadKeyring()), current]);
      }
      await writeMarker({
        schemaVersion: 1,
        mode: "encrypted",
        scopes,
        keyId: current.keyId,
        conversion: { reason: "encrypt", startedAt: Date.now() },
        updatedAt: Date.now(),
      });
      return true;
    });

  const disable = () =>
    command(async () => {
      marker = await readMarker();
      if (marker.mode === "plaintext" && !marker.conversion) return false;
      await reloadKeyring();
      if (marker.keyId && !keys.has(marker.keyId)) {
        throw new Error(
          "The artifact encryption key is not available, so these files cannot be decrypted. Nothing was changed.",
        );
      }
      // New writes are plaintext from now on; the keyring stays until nothing encrypted is left.
      await writeMarker({ ...marker, mode: "plaintext", conversion: { reason: "decrypt", startedAt: Date.now() } });
      return true;
    });

  const rotate = () =>
    command(async () => {
      marker = await readMarker();
      if (marker.mode !== "encrypted") throw new Error("Artifact encryption is off, so there is no key to rotate.");
      if (marker.conversion) throw new Error("Finish the current conversion first: choose Resume.");
      const keyring = await reloadKeyring();
      if (!keyring.some((entry) => entry.keyId === marker.keyId)) {
        throw new Error("The artifact encryption key is not available, so it cannot be rotated. Nothing was changed.");
      }
      const next = generateArtifactKey(Date.now());
      // Both keys stay in the keyring until every file is sealed with the new one.
      await saveKeyring([...keyring, next]);
      await writeMarker({ ...marker, keyId: next.keyId, conversion: { reason: "rotate", startedAt: Date.now() } });
      return true;
    });

  const resume = () =>
    command(async () => {
      marker = await readMarker();
      if (!marker.conversion) return false;
      await reloadKeyring();
      if (marker.mode === "encrypted" && !keys.has(marker.keyId ?? "")) {
        throw new Error("The artifact encryption key is not available, so the conversion cannot continue.");
      }
      const { lastError: _previous, ...conversion } = marker.conversion;
      await writeMarker({ ...marker, conversion });
      return true;
    });

  async function startOnce(): Promise<void> {
    try {
      marker = await readMarker();
      if (marker.mode === "plaintext" && !marker.conversion) return;
      await reloadKeyring();
      publish(true);
      if (marker.conversion) {
        if (!marker.conversion.lastError) await runConversion();
        return;
      }
      // Encrypted with nothing pending: seal plaintext a build without artifact encryption may have
      // written, and remove leftovers of interrupted writes.
      const current = keys.get(marker.keyId ?? "");
      if (!current) return;
      const target = marker;
      const pending = await countPendingArtifactFiles({
        roots: roots(),
        encrypts: (scope) => markerEncryptsScope(target, scope),
        key: current,
      });
      if (pending > 0) {
        await writeMarker({ ...marker, conversion: { reason: "encrypt", startedAt: Date.now() } });
        await runConversion();
      }
    } catch (error) {
      logger.warn(undefined, "Artifact encryption could not start", { error: errorText(error) });
    }
  }

  return {
    async getStatus() {
      marker = await readMarker();
      if (marker.keyId) await resolveKey(marker.keyId);
      return status();
    },
    enable,
    disable,
    rotate,
    resume,
    start() {
      // The scan and any conversion run in the background; `idle()` waits for them.
      starting ??= startOnce().finally(() => {
        starting = null;
      });
      return Promise.resolve();
    },
    async idle() {
      while (starting || running) await (starting ?? running);
    },
    cipher(scope) {
      return {
        scope,
        async encryptsNow() {
          // An unreadable marker is treated as encrypted: the pane then keeps its copy in memory.
          return readMarker().then((current) => markerEncryptsScope(current, scope), () => true);
        },
        async encode(relativePath, plaintext) {
          assertArtifactRelativePath(relativePath);
          // Read inside the writer's task lock: no process keeps its own copy of the posture.
          const current = await readMarker();
          if (!markerEncryptsScope(current, scope)) return escapeArtifactPlaintext(plaintext);
          const key = await resolveKey(current.keyId);
          if (!key) throw new ArtifactStorageLockedError(ARTIFACT_WRITE_LOCKED_MESSAGE);
          return sealArtifactFile(key, artifactFileAad(scope, relativePath), plaintext);
        },
        async decode(relativePath, stored) {
          const key =
            storedArtifactFileKind(stored) === "sealed" ? await resolveKey(sealedArtifactFileKeyId(stored)) : undefined;
          return openStoredArtifactFile(scope, relativePath, stored, (keyId) => (key?.keyId === keyId ? key : undefined));
        },
      };
    },
    onDidChangeStatus: changes.event,
  };
}
