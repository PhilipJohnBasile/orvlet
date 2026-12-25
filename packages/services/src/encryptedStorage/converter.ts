// In-place conversion between plaintext and encrypted storage (specs/encrypted-storage.md,
// "Turning encryption on", "Interruption and resume"). Every row and file is converted on its own
// and is complete in one form or the other, so an interrupted conversion loses nothing and simply
// continues where it stopped. Rows are updated only if they still hold the value that was read.
import type { DatabaseSync } from "node:sqlite";
import { open, readdir, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  SESSION_STORE_SEALED_COLUMNS,
  STORAGE_GUARD_SCOPE,
  STORAGE_PLAINTEXT_ESCAPE,
  escapeStoragePlaintext,
  isSealedStorageFile,
  openStorageFile,
  openStorageValue,
  sealStorageFile,
  sealStorageValue,
  storageAad,
  storedValueKind,
  type StorageKey,
} from "@orvlet/shared/storage-encryption";
import { taskValueAad, writeTaskStorageGuard } from "#src/encryptedStorage/taskIndexCipher.js";

export type ConversionDirection = "encrypt" | "decrypt";

export interface ConversionProgress {
  step: string;
  done: number;
  total: number;
}

export interface ConversionOptions {
  direction: ConversionDirection;
  key: StorageKey;
  encryptTitles: boolean;
  batchSize?: number;
  onProgress?: (progress: ConversionProgress) => void;
  /** Called after each committed batch or converted file (tests use it to interrupt). */
  afterUnit?: () => void;
}

const DEFAULT_BATCH = 200;

// ── guards ──

export function writeSessionStoreGuard(
  db: DatabaseSync,
  guard: { mode: "plaintext" | "encrypted"; titles: "plaintext" | "encrypted"; keyId: string | null },
): void {
  const now = Date.now();
  const upsert = db.prepare(
    `insert into local_setting (scope, scope_id, namespace, key, value, schema_version, time_created, time_updated)
     values (?, ?, ?, ?, ?, 1, ?, ?)
     on conflict(scope, scope_id, namespace, key) do update set value = excluded.value, time_updated = excluded.time_updated`,
  );
  const { scope, scopeId, namespace } = STORAGE_GUARD_SCOPE;
  upsert.run(scope, scopeId, namespace, "mode", guard.mode, now, now);
  upsert.run(scope, scopeId, namespace, "titles", guard.titles, now, now);
  if (guard.keyId) upsert.run(scope, scopeId, namespace, "key_id", guard.keyId, now, now);
  else {
    db.prepare("delete from local_setting where scope = ? and scope_id = ? and namespace = ? and key = 'key_id'").run(
      scope,
      scopeId,
      namespace,
    );
  }
}

export { writeTaskStorageGuard };

// ── rows ──

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(table));
}

/**
 * Rows still to convert. Decrypting takes format 2 envelopes; encrypting takes every value that is
 * not an envelope of any format (escaped plaintext included). Format 1 values (`orvenc1:`, written
 * by unreleased development builds) are left as they are in both directions: they cannot be read
 * (specs/encrypted-storage.md, "Formats").
 */
function pendingPredicate(column: string, direction: ConversionDirection, title: boolean): string {
  if (direction === "decrypt") return `${column} like 'orvenc2:%'`;
  return title
    ? `${column} <> '' and ${column} not like 'orvenc%'`
    : `${column} is not null and ${column} not like 'orvenc%'`;
}

/** The plaintext of a value that is not an envelope (escaped plaintext loses its prefix). */
function plaintextOf(value: string): string {
  return storedValueKind(value) === "escaped" ? value.slice(STORAGE_PLAINTEXT_ESCAPE.length) : value;
}

/** Counts the session store's rows that still need converting (for progress). */
export function countSessionStorePending(db: DatabaseSync, options: Pick<ConversionOptions, "direction" | "encryptTitles">): number {
  let total = 0;
  for (const { table, column, titles } of SESSION_STORE_SEALED_COLUMNS) {
    if (!tableExists(db, table) || (titles && options.direction === "encrypt" && !options.encryptTitles)) continue;
    const row = db
      .prepare(`select count(1) as n from ${table} where ${pendingPredicate(column, options.direction, Boolean(titles))}`)
      .get() as { n: number };
    total += Number(row.n);
  }
  return total;
}

/** Converts the session store's content columns; returns the number of rows changed. */
export function convertSessionStoreRows(db: DatabaseSync, options: ConversionOptions, progress: { done: number; total: number }): number {
  let changed = 0;
  const batch = options.batchSize ?? DEFAULT_BATCH;
  for (const { table, column, rowKey, titles } of SESSION_STORE_SEALED_COLUMNS) {
    if (!tableExists(db, table)) continue;
    if (titles && options.direction === "encrypt" && !options.encryptTitles) continue;
    const keyColumns = rowKey.map((name, index) => `${name} as k${index}`).join(", ");
    const select = db.prepare(
      `select rowid as rid, ${keyColumns}, ${column} as value from ${table}
       where rowid > ? and ${pendingPredicate(column, options.direction, Boolean(titles))}
       order by rowid limit ?`,
    );
    const update = db.prepare(`update ${table} set ${column} = ? where rowid = ? and ${column} = ?`);
    let cursor = -1;
    for (;;) {
      const rows = select.all(cursor, batch) as ({ rid: number; value: string } & Record<string, string | number>)[];
      if (rows.length === 0) break;
      db.exec("begin immediate");
      try {
        for (const row of rows) {
          // Bound to the row (specs/encrypted-storage.md, "Formats").
          const aad = storageAad(table, column, rowKey.map((_name, index) => row[`k${index}`]!));
          const next =
            options.direction === "encrypt"
              ? sealStorageValue(options.key, aad, plaintextOf(row.value))
              : escapeStoragePlaintext(openStorageValue(options.key, aad, row.value));
          changed += Number(update.run(next, row.rid, row.value).changes);
        }
        db.exec("commit");
      } catch (error) {
        if (db.isTransaction) db.exec("rollback");
        throw error;
      }
      cursor = rows.at(-1)!.rid;
      progress.done += rows.length;
      options.onProgress?.({ step: `${table}.${column}`, done: progress.done, total: progress.total });
      options.afterUnit?.();
    }
  }
  return changed;
}

// ── task index ──

interface TaskRow {
  rid: number;
  task_id: string;
  title: string;
  searchable_text: string;
  sealed_text: string | null;
  meta_json: string;
}

/** Task rows still to convert; rows holding a format 1 value are left as they are (see above). */
function taskRowPending(direction: ConversionDirection, encryptTitles: boolean): string {
  const noLegacy =
    "meta_json not like 'orvenc1:%' and (sealed_text is null or sealed_text not like 'orvenc1:%') and title not like 'orvenc1:%'";
  if (direction === "decrypt") {
    return `(sealed_text like 'orvenc2:%' or meta_json like 'orvenc2:%' or title like 'orvenc2:%') and ${noLegacy}`;
  }
  return `(searchable_text <> '' or meta_json not like 'orvenc%'${
    encryptTitles ? " or (title <> '' and title not like 'orvenc%')" : ""
  }) and ${noLegacy}`;
}

export function countTaskIndexPending(db: DatabaseSync, options: Pick<ConversionOptions, "direction" | "encryptTitles">): number {
  if (!tableExists(db, "tasks")) return 0;
  const row = db
    .prepare(`select count(1) as n from tasks where ${taskRowPending(options.direction, options.encryptTitles)}`)
    .get() as { n: number };
  return Number(row.n);
}

/** Converts the task index rows; each row changes in one statement so its guard is never violated. */
export function convertTaskIndexRows(db: DatabaseSync, options: ConversionOptions, progress: { done: number; total: number }): number {
  if (!tableExists(db, "tasks")) return 0;
  let changed = 0;
  const batch = options.batchSize ?? DEFAULT_BATCH;
  const select = db.prepare(
    `select rowid as rid, task_id, title, searchable_text, sealed_text, meta_json from tasks
     where rowid > ? and ${taskRowPending(options.direction, options.encryptTitles)}
     order by rowid limit ?`,
  );
  const update = db.prepare(
    `update tasks set title = ?, searchable_text = ?, sealed_text = ?, meta_json = ?
     where rowid = ? and title = ? and searchable_text = ? and sealed_text is ? and meta_json = ?`,
  );
  type Column = "title" | "meta_json" | "sealed_text";
  const seal = (row: TaskRow, column: Column, value: string) =>
    sealStorageValue(options.key, taskValueAad(column, row.task_id), value);
  /** The plaintext of any value of this row that is not a format 1 envelope (excluded above). */
  const plain = (row: TaskRow, column: Column, value: string) =>
    storedValueKind(value) === "sealed"
      ? openStorageValue(options.key, taskValueAad(column, row.task_id), value)
      : plaintextOf(value);
  let cursor = -1;
  for (;;) {
    const rows = select.all(cursor, batch) as unknown as TaskRow[];
    if (rows.length === 0) break;
    db.exec("begin immediate");
    try {
      for (const row of rows) {
        let next: [string, string, string | null, string];
        if (options.direction === "encrypt") {
          const text = row.sealed_text ? plain(row, "sealed_text", row.sealed_text) : row.searchable_text;
          const titleSealed = storedValueKind(row.title) === "sealed";
          next = [
            options.encryptTitles && row.title && !titleSealed ? seal(row, "title", plaintextOf(row.title)) : row.title,
            "",
            text ? seal(row, "sealed_text", text) : null,
            storedValueKind(row.meta_json) === "sealed"
              ? row.meta_json
              : seal(row, "meta_json", plaintextOf(row.meta_json)),
          ];
        } else {
          next = [
            escapeStoragePlaintext(plain(row, "title", row.title)),
            // The search text is an indexed plaintext column, never opened through the cipher.
            row.sealed_text ? plain(row, "sealed_text", row.sealed_text) : row.searchable_text,
            null,
            escapeStoragePlaintext(plain(row, "meta_json", row.meta_json)),
          ];
        }
        changed += Number(
          update.run(...next, row.rid, row.title, row.searchable_text, row.sealed_text, row.meta_json).changes,
        );
      }
      db.exec("commit");
    } catch (error) {
      if (db.isTransaction) db.exec("rollback");
      throw error;
    }
    cursor = rows.at(-1)!.rid;
    progress.done += rows.length;
    options.onProgress?.({ step: "tasks", done: progress.done, total: progress.total });
    options.afterUnit?.();
  }
  return changed;
}

/**
 * After encrypting: the search index is rebuilt so no plaintext term remains in it, the WAL is
 * truncated and, when nobody else holds the database, it is vacuumed so freed pages holding old
 * plaintext are dropped. Returns whether VACUUM ran.
 */
export function compactAfterConversion(db: DatabaseSync, options: { rebuildTaskSearch?: boolean }): boolean {
  if (options.rebuildTaskSearch && tableExists(db, "tasks_search_fts")) {
    db.exec("insert into tasks_search_fts(tasks_search_fts) values('rebuild')");
    db.exec("insert into tasks_search_fts(tasks_search_fts) values('optimize')");
  }
  try {
    db.exec("pragma wal_checkpoint(TRUNCATE)");
  } catch {
    // A busy checkpoint is retried by SQLite later; nothing is lost.
  }
  try {
    db.exec("vacuum");
    if (options.rebuildTaskSearch && tableExists(db, "tasks_search_fts")) {
      // specs/session-search.md: a VACUUM of this database is followed by a rebuild.
      db.exec("insert into tasks_search_fts(tasks_search_fts) values('rebuild')");
    }
    db.exec("pragma wal_checkpoint(TRUNCATE)");
    return true;
  } catch {
    return false;
  }
}

// ── files ──

async function listFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (dir: string) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && !entry.name.includes(".orvenc-tmp-")) files.push(path);
    }
  };
  await walk(root);
  return files.sort();
}

async function writeFileAtomically(path: string, bytes: Buffer): Promise<void> {
  const temporary = `${path}.orvenc-tmp-${process.pid}`;
  const handle = await open(temporary, "w", (await stat(path)).mode & 0o777);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
}

/** Converts the files under `root` (artifacts); each file is replaced atomically. */
export async function convertFiles(
  root: string,
  options: ConversionOptions,
  progress: { done: number; total: number },
  skip?: (path: string) => boolean,
): Promise<number> {
  let changed = 0;
  for (const path of await listFiles(root)) {
    if (skip?.(path)) continue;
    const bytes = await readFile(path);
    const sealed = isSealedStorageFile(bytes);
    if ((options.direction === "encrypt") === sealed) continue;
    const next = options.direction === "encrypt" ? sealStorageFile(options.key, bytes) : openStorageFile(options.key, bytes);
    await writeFileAtomically(path, next);
    changed += 1;
    progress.done += 1;
    options.onProgress?.({ step: "files", done: progress.done, total: progress.total });
    options.afterUnit?.();
  }
  return changed;
}

export async function countPendingFiles(
  root: string,
  direction: ConversionDirection,
  skip?: (path: string) => boolean,
): Promise<number> {
  let count = 0;
  for (const path of await listFiles(root)) {
    if (skip?.(path)) continue;
    const handle = await open(path, "r");
    try {
      const head = Buffer.alloc(64);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      const sealed = isSealedStorageFile(head.subarray(0, bytesRead));
      if ((direction === "encrypt") !== sealed) count += 1;
    } finally {
      await handle.close();
    }
  }
  return count;
}

/** Removes leftovers of an interrupted atomic write. */
export async function removeTemporaryFiles(root: string): Promise<void> {
  const walk = async (dir: string) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.includes(".orvenc-tmp-")) await unlink(path).catch(() => undefined);
    }
  };
  await walk(root);
}

/** Deletes derived media caches (recreated from the encrypted originals when needed). */
export async function clearMediaCaches(roots: readonly string[]): Promise<void> {
  for (const root of roots) await rm(root, { recursive: true, force: true });
}
