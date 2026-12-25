// Encryption of the task index's content columns (specs/encrypted-storage.md). The Host holds the
// key in memory; each value is opened by what it is, and a write is sealed while the index's guard
// (`task_storage_setting`) says `encrypted`, bound to the column and the task id. In plaintext mode a
// value that could be mistaken for an envelope is escaped.
import type { DatabaseSync } from "node:sqlite";
import {
  EncryptedStorageLockedError,
  escapeStoragePlaintext,
  openStoredValue,
  sealStorageValue,
  storageAad,
  type StorageGuardMode,
  type StorageKey,
} from "@orvlet/shared/storage-encryption";

export type TaskSealedColumn = "meta_json" | "sealed_text" | "title";

export interface TaskStorageGuard {
  mode: StorageGuardMode;
  titles: StorageGuardMode;
  keyId?: string;
}

const keyring = new Map<string, StorageKey>();
const guardCache = new WeakMap<DatabaseSync, { version: number; guard: TaskStorageGuard }>();

export function registerHostStorageKey(key: StorageKey): void {
  keyring.set(key.keyId, key);
}

export function forgetHostStorageKey(keyId: string): void {
  keyring.delete(keyId);
}

export function hostStorageKey(keyId: string): StorageKey | undefined {
  return keyring.get(keyId);
}

function hasGuardTable(db: DatabaseSync): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_storage_setting'")
      .get(),
  );
}

export function readTaskStorageGuard(db: DatabaseSync): TaskStorageGuard {
  const version = Number(
    (db.prepare("PRAGMA data_version").get() as { data_version?: number })?.data_version ?? 0,
  );
  const cached = guardCache.get(db);
  if (cached && cached.version === version) return cached.guard;
  const values = new Map<string, string>();
  if (hasGuardTable(db)) {
    for (const row of db.prepare("SELECT key, value FROM task_storage_setting").all() as {
      key: string;
      value: string;
    }[]) {
      values.set(row.key, row.value);
    }
  }
  const guard: TaskStorageGuard = {
    mode: values.get("mode") === "encrypted" ? "encrypted" : "plaintext",
    titles: values.get("titles") === "encrypted" ? "encrypted" : "plaintext",
    ...(values.get("key_id") ? { keyId: values.get("key_id")! } : {}),
  };
  guardCache.set(db, { version, guard });
  return guard;
}

export function invalidateTaskStorageGuard(db: DatabaseSync): void {
  guardCache.delete(db);
}

export function writeTaskStorageGuard(
  db: DatabaseSync,
  guard: { mode: StorageGuardMode; titles: StorageGuardMode; keyId?: string | null },
): void {
  const now = Date.now();
  const upsert = db.prepare(
    `INSERT INTO task_storage_setting (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  upsert.run("mode", guard.mode, now);
  upsert.run("titles", guard.titles, now);
  if (guard.keyId) upsert.run("key_id", guard.keyId, now);
  else if (guard.keyId === null)
    db.prepare("DELETE FROM task_storage_setting WHERE key = 'key_id'").run();
  invalidateTaskStorageGuard(db);
}

function currentKey(guard: TaskStorageGuard): StorageKey {
  const key = guard.keyId ? keyring.get(guard.keyId) : undefined;
  if (!key) throw new EncryptedStorageLockedError();
  return key;
}

/** Whether the column is sealed now; the search text is sealed exactly when content is. */
export function isTaskColumnSealed(guard: TaskStorageGuard, column: TaskSealedColumn): boolean {
  return column === "title" ? guard.titles === "encrypted" : guard.mode === "encrypted";
}

/** Additional data of a task index value: the column and the task id (specs/encrypted-storage.md). */
export function taskValueAad(column: TaskSealedColumn, taskId: string): string {
  return storageAad("tasks", column, [taskId]);
}

export function sealTaskValue(
  db: DatabaseSync,
  taskId: string,
  column: TaskSealedColumn,
  value: string,
): string {
  const guard = readTaskStorageGuard(db);
  if (!isTaskColumnSealed(guard, column) || (column === "title" && value === "")) {
    return escapeStoragePlaintext(value);
  }
  return sealStorageValue(currentKey(guard), taskValueAad(column, taskId), value);
}

export function openTaskValue(taskId: string, column: TaskSealedColumn, value: string): string;
export function openTaskValue(
  taskId: string,
  column: TaskSealedColumn,
  value: string | null | undefined,
): string | null;
export function openTaskValue(
  taskId: string,
  column: TaskSealedColumn,
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  return openStoredValue(value, taskValueAad(column, taskId), (keyId) => keyring.get(keyId));
}

/** Search vectors are sealed when their source transcript or title is encrypted. */
export function sealSessionEmbeddingValue(
  db: DatabaseSync,
  workspaceKey: string,
  taskId: string,
  encoderIdentity: string,
  value: string,
): string {
  const guard = readTaskStorageGuard(db);
  if (guard.mode !== "encrypted" && guard.titles !== "encrypted")
    return escapeStoragePlaintext(value);
  const aad = storageAad("task_session_embeddings", "payload", [
    workspaceKey,
    taskId,
    encoderIdentity,
  ]);
  return sealStorageValue(currentKey(guard), aad, value);
}

/** Opens a vector only for the exact project, task and encoder that wrote it. */
export function openSessionEmbeddingValue(
  workspaceKey: string,
  taskId: string,
  encoderIdentity: string,
  value: string | Uint8Array,
): string {
  const stored = typeof value === "string" ? value : Buffer.from(value).toString("utf8");
  const aad = storageAad("task_session_embeddings", "payload", [
    workspaceKey,
    taskId,
    encoderIdentity,
  ]);
  return openStoredValue(stored, aad, (keyId) => keyring.get(keyId));
}

let keyGate: Promise<unknown> = Promise.resolve();

/** Task index writes wait for the Host to load the key at startup (specs/encrypted-storage.md). */
export function setHostStorageKeyGate(gate: Promise<unknown>): void {
  keyGate = gate.catch(() => undefined);
}

export function hostStorageKeyGate(): Promise<unknown> {
  return keyGate;
}
