// Main-owned encrypted model vault lifecycle (specs/encrypted-model-vaults.md).
// The vault helper authenticates the person, opens the Secure Enclave-wrapped passphrase and drives
// diskutil itself; Main only sees vault IDs, paths and attachment facts, never a passphrase.
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { MODEL_LIBRARY_FOLDER_LIMIT, type ModelLibraryFolder } from "@orvlet/shared";
import { EncryptedModelVaultError } from "./encryptedModelVaultErrors.js";

export { EncryptedModelVaultError } from "./encryptedModelVaultErrors.js";

export type EncryptedModelVaultState = "locked" | "mounted" | "unavailable";

export interface EncryptedModelVaultView {
  readonly id: string;
  readonly imagePath: string;
  readonly state: EncryptedModelVaultState;
  readonly mountPath?: string;
  readonly detail?: string;
}

interface VaultRecord {
  readonly id: string;
  readonly imagePath: string;
  readonly mountPath: string;
  readonly envelopePath: string;
  readonly pendingEnvelopePath: string;
  readonly folderId: string;
  readonly createdAt: string;
}

export interface AttachedImage {
  readonly device: string;
  readonly mountPath: string;
}

export interface VaultHelperAvailability {
  readonly secureEnclave: boolean;
  /** `touchID`, `opticID`, `password` or `none`. */
  readonly authentication: string;
}

/** The native vault helper (packages/desktop/native/model-vault); every call is one helper process. */
export interface VaultHelperPort {
  availability(): Promise<VaultHelperAvailability>;
  create(request: {
    readonly vaultId: string;
    readonly imagePath: string;
    readonly envelopePath: string;
    readonly mountPoint: string;
    readonly volumeName: string;
  }): Promise<AttachedImage>;
  unlock(request: {
    readonly vaultId: string;
    readonly imagePath: string;
    readonly envelopePath: string;
    readonly pendingEnvelopePath: string;
    readonly mountPoint: string;
  }): Promise<AttachedImage>;
  rotate?(request: {
    readonly vaultId: string;
    readonly imagePath: string;
    readonly envelopePath: string;
    readonly pendingEnvelopePath: string;
  }): Promise<void>;
  /** Ejects every attachment of the image; resolves with how many were ejected. */
  detach(imagePath: string): Promise<number>;
}

export const VAULT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export const VAULT_VOLUME_NAME = "Orvlet Private Models";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseManifest(value: unknown, mountRoot: string, keyDirectory: string): VaultRecord[] {
  if (!isObject(value) || value.schemaVersion !== 1 || !Array.isArray(value.vaults)) {
    throw new EncryptedModelVaultError("metadata_unavailable");
  }
  const seenIds = new Set<string>();
  const seenImages = new Set<string>();
  const records: VaultRecord[] = [];
  for (const item of value.vaults) {
    if (
      !isObject(item) ||
      typeof item.id !== "string" ||
      !VAULT_ID_PATTERN.test(item.id) ||
      typeof item.imagePath !== "string" ||
      !isAbsolute(item.imagePath) ||
      !item.imagePath.endsWith(".sparsebundle") ||
      typeof item.createdAt !== "string" ||
      !Number.isFinite(Date.parse(item.createdAt))
    ) {
      throw new EncryptedModelVaultError("metadata_unavailable");
    }
    const imagePath = resolve(item.imagePath);
    if (seenIds.has(item.id) || seenImages.has(imagePath)) {
      throw new EncryptedModelVaultError("metadata_unavailable");
    }
    seenIds.add(item.id);
    seenImages.add(imagePath);
    records.push(recordFor(item.id, imagePath, item.createdAt, mountRoot, keyDirectory));
  }
  return records;
}

function recordFor(id: string, imagePath: string, createdAt: string, mountRoot: string, keyDirectory: string): VaultRecord {
  return {
    id,
    imagePath,
    mountPath: join(mountRoot, id),
    envelopePath: join(keyDirectory, `${id}.envelope.json`),
    pendingEnvelopePath: join(keyDirectory, `${id}.pending.json`),
    folderId: `vault-${id}`,
    createdAt,
  };
}

export function createEncryptedModelVaults(options: {
  /** `vaults.json`; the wrapped-key envelopes live beside it. */
  readonly metadataPath: string;
  readonly mountRoot: string;
  readonly helper: VaultHelperPort;
  /** Called after a vault is mounted or ejected so the engine rescans its library folders. */
  readonly onFoldersChanged?: () => Promise<unknown>;
  readonly platform?: NodeJS.Platform;
}) {
  const metadataPath = resolve(options.metadataPath);
  const keyDirectory = dirname(metadataPath);
  let mountRoot = resolve(options.mountRoot);
  const mounted = new Map<string, AttachedImage>();
  let records: VaultRecord[] | undefined;
  let closing = false;
  let tail: Promise<void> = Promise.resolve();

  const exclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };

  const load = async () => {
    if (records) return;
    await mkdir(mountRoot, { recursive: true, mode: 0o700 }).catch(() => {
      throw new EncryptedModelVaultError("metadata_unavailable");
    });
    mountRoot = await realpath(mountRoot).catch(() => {
      throw new EncryptedModelVaultError("metadata_unavailable");
    });
    try {
      const contents = await readFile(metadataPath, "utf8");
      records = parseManifest(JSON.parse(contents) as unknown, mountRoot, keyDirectory);
    } catch (error) {
      if (isObject(error) && error.code === "ENOENT") {
        records = [];
      } else if (error instanceof EncryptedModelVaultError) {
        throw error;
      } else {
        throw new EncryptedModelVaultError("metadata_unavailable");
      }
    }
  };

  const save = async (next: readonly VaultRecord[]) => {
    await mkdir(keyDirectory, { recursive: true, mode: 0o700 }).catch(() => {
      throw new EncryptedModelVaultError("metadata_unavailable");
    });
    const tempPath = `${metadataPath}.${randomUUID()}.tmp`;
    const file = await open(tempPath, "wx", 0o600).catch(() => {
      throw new EncryptedModelVaultError("metadata_unavailable");
    });
    const vaults = next.map(({ id, imagePath, createdAt }) => ({ id, imagePath, createdAt }));
    try {
      await file.writeFile(`${JSON.stringify({ schemaVersion: 1, vaults }, null, 2)}\n`, "utf8");
      await file.sync();
    } catch {
      await file.close().catch(() => undefined);
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw new EncryptedModelVaultError("metadata_unavailable");
    }
    await file.close().catch(() => undefined);
    await rename(tempPath, metadataPath).catch(async () => {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw new EncryptedModelVaultError("metadata_unavailable");
    });
    records = [...next];
  };

  const ensureOpen = () => {
    if (closing) throw new EncryptedModelVaultError("closing");
    if ((options.platform ?? process.platform) !== "darwin") {
      throw new EncryptedModelVaultError("unsupported_platform");
    }
  };

  const view = async (record: VaultRecord): Promise<EncryptedModelVaultView> => {
    const attachment = mounted.get(record.id);
    if (attachment) return { id: record.id, imagePath: record.imagePath, state: "mounted", mountPath: attachment.mountPath };
    try {
      await stat(record.imagePath);
      return { id: record.id, imagePath: record.imagePath, state: "locked" };
    } catch {
      return { id: record.id, imagePath: record.imagePath, state: "unavailable", detail: "The disk image could not be found." };
    }
  };

  const folders = (): ModelLibraryFolder[] =>
    (records ?? [])
      .filter((record) => mounted.has(record.id))
      .map((record) => ({ id: record.folderId, path: record.mountPath }));

  const foldersChanged = async () => {
    await options.onFoldersChanged?.().catch(() => undefined);
  };

  const helperError = (error: unknown, fallback: string) =>
    error instanceof EncryptedModelVaultError ? error : new EncryptedModelVaultError(fallback);

  /** Stop engine access, then eject; a failure keeps the vault mounted and reported. */
  const detachRecord = async (record: VaultRecord) => {
    try {
      await options.helper.detach(record.imagePath);
    } catch {
      throw new EncryptedModelVaultError("image_detach_failed");
    }
    mounted.delete(record.id);
  };

  return {
    async list(): Promise<EncryptedModelVaultView[]> {
      return exclusive(async () => {
        await load();
        return Promise.all((records ?? []).map(view));
      });
    },
    async create(parentDirectory: string): Promise<EncryptedModelVaultView> {
      const created = await exclusive(async () => {
        ensureOpen();
        await load();
        if (
          !isAbsolute(parentDirectory) ||
          parentDirectory !== parentDirectory.trim() ||
          Buffer.byteLength(parentDirectory) > 4096 ||
          Array.from(parentDirectory).some((character) => {
            const code = character.codePointAt(0) ?? 0;
            return code < 32 || code === 127;
          })
        ) {
          throw new EncryptedModelVaultError("invalid_request");
        }
        const parent = await realpath(parentDirectory).catch(() => {
          throw new EncryptedModelVaultError("invalid_request");
        });
        const parentStat = await stat(parent).catch(() => null);
        if (!parentStat?.isDirectory()) throw new EncryptedModelVaultError("invalid_request");
        await mkdir(keyDirectory, { recursive: true, mode: 0o700 }).catch(() => {
          throw new EncryptedModelVaultError("metadata_unavailable");
        });
        const id = randomUUID().toLowerCase();
        const record = recordFor(id, join(parent, `Orvlet Private Models ${id}.sparsebundle`), new Date().toISOString(), mountRoot, keyDirectory);
        // The helper authenticates first and removes everything it made if a later step fails.
        let attached: AttachedImage;
        try {
          attached = await options.helper.create({
            vaultId: id,
            imagePath: record.imagePath,
            envelopePath: record.envelopePath,
            mountPoint: record.mountPath,
            volumeName: VAULT_VOLUME_NAME,
          });
        } catch (error) {
          // The helper removes what it made when it fails. If it succeeded but its answer was refused,
          // the new image is still attached: eject and remove this run's new files only.
          if ((await stat(record.imagePath).catch(() => null)) !== null) {
            await options.helper.detach(record.imagePath).catch(() => undefined);
            await rm(record.imagePath, { recursive: true, force: true }).catch(() => undefined);
            await rm(record.envelopePath, { force: true }).catch(() => undefined);
          }
          throw helperError(error, "image_create_failed");
        }
        try {
          await save([...(records ?? []), record]);
        } catch (error) {
          // Unregistered vaults are not kept: undo the image and its key envelope.
          await options.helper.detach(record.imagePath).catch(() => undefined);
          await rm(record.imagePath, { recursive: true, force: true }).catch(() => undefined);
          await rm(record.envelopePath, { force: true }).catch(() => undefined);
          throw error;
        }
        mounted.set(id, attached);
        return view(record);
      });
      await foldersChanged();
      return created;
    },
    async unlock(id: string): Promise<EncryptedModelVaultView> {
      const result = await exclusive(async () => {
        ensureOpen();
        await load();
        if (!VAULT_ID_PATTERN.test(id)) throw new EncryptedModelVaultError("invalid_request");
        const record = records?.find((item) => item.id === id);
        if (!record) throw new EncryptedModelVaultError("not_found");
        if (mounted.has(id)) return { view: await view(record), changed: false };
        try {
          await stat(record.imagePath);
        } catch {
          throw new EncryptedModelVaultError("image_missing");
        }
        // An attachment left by a crashed run is ejected first; this run never scans it.
        await options.helper.detach(record.imagePath).catch(() => {
          throw new EncryptedModelVaultError("image_detach_failed");
        });
        let attached: AttachedImage;
        try {
          attached = await options.helper.unlock({
            vaultId: id,
            imagePath: record.imagePath,
            envelopePath: record.envelopePath,
            pendingEnvelopePath: record.pendingEnvelopePath,
            mountPoint: record.mountPath,
          });
        } catch (error) {
          throw helperError(error, "image_attach_failed");
        }
        mounted.set(id, attached);
        return { view: await view(record), changed: true };
      });
      if (result.changed) await foldersChanged();
      return result.view;
    },
    /** Stops the engine (so no vault file stays open) and ejects the vault. */
    async lock(id: string, stopEngine: () => Promise<unknown>): Promise<EncryptedModelVaultView> {
      const result = await exclusive(async () => {
        ensureOpen();
        await load();
        if (!VAULT_ID_PATTERN.test(id)) throw new EncryptedModelVaultError("invalid_request");
        const record = records?.find((item) => item.id === id);
        if (!record) throw new EncryptedModelVaultError("not_found");
        if (!mounted.has(id)) return { view: await view(record), changed: false };
        try {
          await stopEngine();
        } catch {
          throw new EncryptedModelVaultError("shutdown_engine_failed");
        }
        await detachRecord(record);
        return { view: await view(record), changed: true };
      });
      if (result.changed) await foldersChanged();
      return result.view;
    },
    async rotate(id: string): Promise<EncryptedModelVaultView> {
      return exclusive(async () => {
        ensureOpen();
        await load();
        if (!VAULT_ID_PATTERN.test(id)) throw new EncryptedModelVaultError("invalid_request");
        const record = records?.find((item) => item.id === id);
        if (!record) throw new EncryptedModelVaultError("not_found");
        if (mounted.has(id)) throw new EncryptedModelVaultError("image_still_attached");
        if (!options.helper.rotate) throw new EncryptedModelVaultError("helper_unavailable");
        if ((await view(record)).state === "unavailable") throw new EncryptedModelVaultError("image_missing");
        await options.helper.detach(record.imagePath).catch(() => {
          throw new EncryptedModelVaultError("image_still_attached");
        });
        try {
          await options.helper.rotate({
            vaultId: id,
            imagePath: record.imagePath,
            envelopePath: record.envelopePath,
            pendingEnvelopePath: record.pendingEnvelopePath,
          });
        } catch (error) {
          if (error instanceof EncryptedModelVaultError && ["io_failed", "operation_failed"].includes(error.code)) {
            throw new EncryptedModelVaultError("rotation_unconfirmed");
          }
          throw helperError(error, "rotation_unconfirmed");
        }
        return view(record);
      });
    },
    async folders(): Promise<ModelLibraryFolder[]> {
      return exclusive(async () => {
        await load();
        return folders();
      });
    },
    isMounted(): boolean {
      return mounted.size > 0;
    },
    /** On quit: stop engine access, then eject every mounted vault. */
    async shutdown(stopEngine: () => Promise<unknown>): Promise<void> {
      closing = true;
      await exclusive(async () => {
        if (mounted.size === 0) return;
        try {
          await stopEngine();
        } catch {
          throw new EncryptedModelVaultError("shutdown_engine_failed");
        }
        let failed = false;
        for (const record of records ?? []) {
          if (!mounted.has(record.id)) continue;
          await detachRecord(record).catch(() => {
            failed = true;
          });
        }
        if (failed) throw new EncryptedModelVaultError("image_detach_failed");
      });
    },
  };
}

/** Saved library folders first, then unlocked vaults, within the engine's folder limit. */
export function withVaultFolders(saved: readonly ModelLibraryFolder[], vaults: readonly ModelLibraryFolder[]): ModelLibraryFolder[] {
  return [...saved, ...vaults].slice(0, MODEL_LIBRARY_FOLDER_LIMIT);
}

export type EncryptedModelVaultManager = ReturnType<typeof createEncryptedModelVaults>;
