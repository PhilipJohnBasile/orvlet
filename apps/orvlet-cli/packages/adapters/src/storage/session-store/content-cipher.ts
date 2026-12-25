// Encryption of the session store's content columns (specs/encrypted-storage.md). Each value is
// opened by what it is (detection first); a write is sealed while the database's guard says
// `encrypted`, bound to its table, column and row; in plaintext mode a value that could be mistaken
// for an envelope is escaped. Keys live in this process's memory only, fetched from the owning Host
// on demand.
import type { DatabaseSync } from "node:sqlite";
import {
  EncryptedStorageLockedError,
  STORAGE_GUARD_SCOPE,
  escapeStoragePlaintext,
  isSealedStorageFile,
  openStorageFile,
  openStoredValue,
  sealStorageValue,
  sealedStorageFileKeyId,
  storageAad,
  type StorageGuardMode,
  type StorageKey,
} from "@orvlet/shared/storage-encryption";

export type SealedTable = "message" | "part" | "session_entry" | "input_history" | "session_input" | "todo" | "session";

export interface StorageGuard {
  mode: StorageGuardMode;
  titles: StorageGuardMode;
  keyId?: string;
}

type StorageKeyProvider = (keyId: string) => Promise<StorageKey | undefined>;

const keyring = new Map<string, StorageKey>();
let keyProvider: StorageKeyProvider | undefined;
const pendingKeys = new Map<string, Promise<void>>();
const guardCache = new WeakMap<DatabaseSync, { version: number; guard: StorageGuard }>();

/** Makes a key available to this process (the Host handed it over, or a test). */
export function registerStorageKey(key: StorageKey): void {
  keyring.set(key.keyId, key);
}

export function forgetStorageKeys(): void {
  keyring.clear();
}

/** Where to ask for a key this process does not hold yet (the owning Host). */
export function setStorageKeyProvider(provider: StorageKeyProvider | undefined): void {
  keyProvider = provider;
}

function dataVersion(db: DatabaseSync): number {
  const row = db.prepare("pragma data_version").get() as { data_version?: number } | undefined;
  return Number(row?.data_version ?? 0);
}

/** The database's guard, re-read whenever another connection committed a change. */
export function readStorageGuard(db: DatabaseSync): StorageGuard {
  const version = dataVersion(db);
  const cached = guardCache.get(db);
  if (cached && cached.version === version) return cached.guard;
  const rows = db
    .prepare(
      "select key, value from local_setting where scope = ? and scope_id = ? and namespace = ?",
    )
    .all(STORAGE_GUARD_SCOPE.scope, STORAGE_GUARD_SCOPE.scopeId, STORAGE_GUARD_SCOPE.namespace) as {
    key: string;
    value: string;
  }[];
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const guard: StorageGuard = {
    mode: values.get("mode") === "encrypted" ? "encrypted" : "plaintext",
    titles: values.get("titles") === "encrypted" ? "encrypted" : "plaintext",
    ...(values.get("key_id") ? { keyId: values.get("key_id")! } : {}),
  };
  guardCache.set(db, { version, guard });
  return guard;
}

/** Our own guard write must not be served from the cache of the same connection. */
export function invalidateStorageGuard(db: DatabaseSync): void {
  guardCache.delete(db);
}

/**
 * Loads the guard's key into memory when it is needed and not held yet. Never throws: a missing
 * key makes the next sealed read or write fail with EncryptedStorageLockedError instead.
 */
export async function ensureStorageKey(db: DatabaseSync): Promise<void> {
  const guard = readStorageGuard(db);
  if (!guard.keyId || keyring.has(guard.keyId)) return;
  await loadStorageKey(guard.keyId);
}

async function loadStorageKey(keyId: string): Promise<void> {
  if (keyring.has(keyId) || !keyProvider) return;
  let pending = pendingKeys.get(keyId);
  if (!pending) {
    pending = keyProvider(keyId)
      .then((key) => {
        if (key && key.keyId === keyId) registerStorageKey(key);
      })
      .catch(() => undefined)
      .finally(() => pendingKeys.delete(keyId));
    pendingKeys.set(keyId, pending);
  }
  await pending;
}

function currentKey(guard: StorageGuard): StorageKey {
  const key = guard.keyId ? keyring.get(guard.keyId) : undefined;
  if (!key) throw new EncryptedStorageLockedError();
  return key;
}

/**
 * The identity of the row a value belongs to, bound into its additional data: the primary key, or
 * `[session_id, position]` for a todo (specs/encrypted-storage.md, "Formats").
 */
export type SealedRowKey = readonly (string | number)[];

/**
 * Seals a content value when the guard says `encrypted`; otherwise returns its plaintext form
 * (escaped when it could be mistaken for an envelope).
 */
export function sealContent(db: DatabaseSync, table: SealedTable, column: string, rowKey: SealedRowKey, value: string): string;
export function sealContent(db: DatabaseSync, table: SealedTable, column: string, rowKey: SealedRowKey, value: string | null): string | null;
export function sealContent(
  db: DatabaseSync,
  table: SealedTable,
  column: string,
  rowKey: SealedRowKey,
  value: string | null,
): string | null {
  if (value === null) return null;
  const guard = readStorageGuard(db);
  const sealed = table === "session" && column === "title" ? guard.titles === "encrypted" : guard.mode === "encrypted";
  if (!sealed) return escapeStoragePlaintext(value);
  return sealStorageValue(currentKey(guard), storageAad(table, column, rowKey), value);
}

/** Opens a stored value: plaintext as it is (unescaped), a sealed value with its key or not at all. */
export function openContent(table: SealedTable, column: string, rowKey: SealedRowKey, value: string): string;
export function openContent(table: SealedTable, column: string, rowKey: SealedRowKey, value: string | null): string | null;
export function openContent(table: SealedTable, column: string, rowKey: SealedRowKey, value: string | null): string | null {
  if (value === null) return null;
  return openStoredValue(value, storageAad(table, column, rowKey), (keyId) => keyring.get(keyId));
}

/**
 * The key new artifact files are sealed with, or undefined in plaintext mode. Throws
 * EncryptedStorageLockedError when the store is encrypted and the key is not available.
 */
export async function sealingKeyFor(db: DatabaseSync): Promise<StorageKey | undefined> {
  await ensureStorageKey(db);
  const guard = readStorageGuard(db);
  return guard.mode === "encrypted" ? currentKey(guard) : undefined;
}

/** Opens an artifact file's bytes: plaintext as they are, sealed with their key or not at all. */
export function openSealedFileBytes(bytes: Buffer): Buffer {
  if (!isSealedStorageFile(bytes)) return bytes;
  const keyId = sealedStorageFileKeyId(bytes);
  const key = keyId ? keyring.get(keyId) : undefined;
  if (!key) throw new EncryptedStorageLockedError();
  return openStorageFile(key, bytes);
}

/** Artifact owner range reads use the same process keyring and key-provider admission. */
export async function storageKeyForArtifactRange(keyId: string): Promise<StorageKey | undefined> {
  await loadStorageKey(keyId);
  return keyring.get(keyId);
}
