// Storage maintenance (specs/storage-maintenance.md, row 3174): report each local SQLite database's size
// and reclaimable bytes, and compact one through a temporary copy. Local only, node:sqlite and node:fs.
// A database that another process has open, a change during the copy, too little free space or a copy that
// fails its integrity check is refused and the original is left untouched.
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, renameSync, rmSync, statSync, statfsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// The desktop bundler rewrites import("node:sqlite") to import("sqlite"), which fails in Electron; resolve it at run time (no import.meta: the preparation process is CommonJS).
type DatabaseSync = DatabaseSyncType;
const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

export interface StorageDatabaseInfo {
  path: string;
  name: string;
  sizeBytes: number;
  walBytes: number;
  pageSize: number;
  freePages: number;
  reclaimableBytes: number;
  error?: string;
}

export type CompactionOutcome =
  | { status: "nothing-to-reclaim" | "would-compact" | "compacted" | "refused" | "failed"; path: string; message: string; beforeBytes: number; afterBytes?: number; reclaimedBytes?: number };

const DB_EXTENSIONS = /\.(sqlite|sqlite3|db)$/iu;
const MAX_DEPTH = 3;
/** Free space kept on top of the copy itself. */
const FREE_SPACE_MARGIN_BYTES = 64 * 1024 * 1024;
const SKIP_DIRECTORIES = new Set(["node_modules", ".git", "models", "worktrees", "attachments"]);

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Databases under a data root, never following symbolic links and never touching backups (`*.bak`, `*.pre-compact-*`). */
export function findDatabases(dataRoot: string): string[] {
  const found: string[] = [];
  const walk = (directory: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH && !SKIP_DIRECTORIES.has(entry.name)) walk(full, depth + 1);
      } else if (entry.isFile() && DB_EXTENSIONS.test(entry.name)) {
        found.push(full);
      }
    }
  };
  walk(dataRoot, 0);
  return found.sort();
}

export function inspectDatabase(path: string): StorageDatabaseInfo {
  const info: StorageDatabaseInfo = {
    path, name: basename(path), sizeBytes: fileSize(path), walBytes: fileSize(`${path}-wal`),
    pageSize: 0, freePages: 0, reclaimableBytes: 0,
  };
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    info.pageSize = Number((db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
    info.freePages = Number((db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count);
    info.reclaimableBytes = info.pageSize * info.freePages;
  } catch (error) {
    info.error = error instanceof Error ? error.message : String(error);
  } finally {
    db?.close();
  }
  return info;
}

export function reportStorage(dataRoot: string): StorageDatabaseInfo[] {
  return findDatabases(dataRoot).map(inspectDatabase);
}

export interface CompactOptions {
  dryRun?: boolean;
  /** Free bytes on the volume; read from the file system when absent (tests inject it). */
  freeBytes?: () => number;
  now?: () => number;
  /** Platform override for tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
}

function volumeFreeBytes(path: string): number {
  const stats = statfsSync(dirname(path));
  return Number(stats.bavail) * Number(stats.bsize);
}

function dataVersion(db: DatabaseSync): number {
  return Number((db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version);
}

export interface DatabaseHolder { pid: string; command?: string }

/**
 * Processes that hold the database, its -wal or its -shm open (lsof on POSIX, any process including this one).
 * On Windows, OS mandatory file locking enforces exclusion at rename time, so `lsof` is skipped.
 * `error` is set when lsof could not run on POSIX, so holders cannot be ruled out.
 */
export function openHolders(path: string, platform: NodeJS.Platform = process.platform): { holders: DatabaseHolder[]; error?: string } {
  if (platform === "win32") return { holders: [] };
  const result = spawnSync("lsof", ["-F", "pc", "--", path, `${path}-wal`, `${path}-shm`], { encoding: "utf8", timeout: 5000 });
  if (result.error) return { holders: [], error: result.error.message };
  if (result.status !== 0 && result.status !== 1) return { holders: [], error: `lsof exited with ${result.status}` };
  const holders: DatabaseHolder[] = [];
  for (const line of String(result.stdout ?? "").split("\n")) {
    if (line.startsWith("p")) holders.push({ pid: line.slice(1) });
    else if (line.startsWith("c") && holders.length > 0 && holders[holders.length - 1]!.command === undefined) holders[holders.length - 1]!.command = line.slice(1);
  }
  const seen = new Set<string>();
  return { holders: holders.filter((holder) => !seen.has(holder.pid) && seen.add(holder.pid)) };
}

/** Compacts one database through a temporary copy next to it; see the module comment for the refusals. */
export function compactDatabase(path: string, options: CompactOptions = {}): CompactionOutcome {
  const platform = options.platform ?? process.platform;
  const held = openHolders(path, platform);
  if (held.error) {
    return { status: "refused", path, message: `Could not check whether another process has the database open (${held.error}). Nothing was changed.`, beforeBytes: fileSize(path) };
  }
  if (held.holders.length > 0) {
    const names = held.holders.map((holder) => (holder.command ? `${holder.command} (process ${holder.pid})` : `process ${holder.pid}`)).join(", ");
    return { status: "refused", path, message: `The database is open in ${names}. Quit it (for example Orvlet) and run \`orvlet doctor --storage --fix\`.`, beforeBytes: fileSize(path) };
  }
  const before = inspectDatabase(path);
  if (before.error) return { status: "failed", path, message: `Could not read the database: ${before.error}`, beforeBytes: before.sizeBytes };
  if (before.reclaimableBytes === 0) {
    return { status: "nothing-to-reclaim", path, message: "No free pages to reclaim.", beforeBytes: before.sizeBytes };
  }
  const needed = before.sizeBytes + before.walBytes + FREE_SPACE_MARGIN_BYTES;
  const free = (options.freeBytes ?? (() => volumeFreeBytes(path)))();
  if (free < needed) {
    return { status: "refused", path, message: `Not enough free space: ${needed} bytes are needed for the copy, ${free} are free.`, beforeBytes: before.sizeBytes };
  }
  if (options.dryRun) {
    return { status: "would-compact", path, message: `Would reclaim about ${before.reclaimableBytes} bytes through a temporary copy.`, beforeBytes: before.sizeBytes, reclaimedBytes: before.reclaimableBytes };
  }
  const stamp = (options.now ?? Date.now)();
  const temporary = `${path}.compact-${stamp}.tmp`;
  const rollback = `${path}.pre-compact-${stamp}`;
  let db: DatabaseSync | undefined;
  let swapped = false;
  try {
    db = new DatabaseSync(path);
    db.exec("PRAGMA busy_timeout = 0");
    const versionBefore = dataVersion(db);
    db.prepare("VACUUM INTO ?").run(temporary);
    try {
      db.exec("BEGIN EXCLUSIVE");
    } catch {
      return { status: "refused", path, message: "The database is open in another process. Quit Orvlet and try again.", beforeBytes: before.sizeBytes };
    }
    if (dataVersion(db) !== versionBefore) {
      db.exec("ROLLBACK");
      return { status: "refused", path, message: "The database changed while it was being copied. Nothing was replaced; try again.", beforeBytes: before.sizeBytes };
    }
    const copy = new DatabaseSync(temporary, { readOnly: true });
    try {
      const integrity = (copy.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
      if (integrity !== "ok") throw new Error(`the copy failed its integrity check (${integrity})`);
    } finally {
      copy.close();
    }
    db.exec("ROLLBACK");
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Not a WAL database.
    }
    const sidecars = ["-wal", "-shm"];
    if (platform === "win32") {
      // Windows mandatory locking rejects renaming a file while this process still holds it open.
      const preClose = statSync(path);
      db.close();
      db = undefined;
      try {
        renameSync(path, rollback);
        swapped = true;
        for (const suffix of sidecars) if (existsSync(`${path}${suffix}`)) renameSync(`${path}${suffix}`, `${rollback}${suffix}`);
      } catch (renameErr) {
        const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
        if (code === "EBUSY" || code === "EPERM") {
          if (swapped && existsSync(rollback)) {
            try {
              renameSync(rollback, path);
              for (const suffix of sidecars) if (existsSync(`${rollback}${suffix}`)) renameSync(`${rollback}${suffix}`, `${path}${suffix}`);
              swapped = false;
            } catch {
              // Leave rollback intact for recovery.
            }
          }
          return { status: "refused", path, message: "The database is open in another process. Quit Orvlet and try again.", beforeBytes: before.sizeBytes };
        }
        throw renameErr;
      }
      const postClose = statSync(rollback);
      if (postClose.size !== preClose.size || postClose.mtimeMs !== preClose.mtimeMs) {
        renameSync(rollback, path);
        for (const suffix of sidecars) if (existsSync(`${rollback}${suffix}`)) renameSync(`${rollback}${suffix}`, `${path}${suffix}`);
        swapped = false;
        return { status: "refused", path, message: "The database changed while it was being copied. Nothing was replaced; try again.", beforeBytes: before.sizeBytes };
      }
      renameSync(temporary, path);
    } else {
      renameSync(path, rollback);
      swapped = true;
      for (const suffix of sidecars) if (existsSync(`${path}${suffix}`)) renameSync(`${path}${suffix}`, `${rollback}${suffix}`);
      renameSync(temporary, path);
      db.close();
      db = undefined;
    }
    const verify = inspectDatabase(path);
    if (verify.error) throw new Error(`the compacted database does not open: ${verify.error}`);
    // The rollback copy was made by this run; it is removed only after the new database opened.
    rmSync(rollback, { force: true });
    for (const suffix of sidecars) rmSync(`${rollback}${suffix}`, { force: true });
    return {
      status: "compacted", path, message: `Compacted from ${before.sizeBytes} to ${verify.sizeBytes} bytes.`,
      beforeBytes: before.sizeBytes, afterBytes: verify.sizeBytes, reclaimedBytes: Math.max(0, before.sizeBytes - verify.sizeBytes),
    };
  } catch (error) {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
    db = undefined;
    if (swapped && existsSync(rollback)) {
      // Roll back: put the original and its sidecars back.
      try {
        rmSync(path, { force: true });
        renameSync(rollback, path);
        for (const suffix of ["-wal", "-shm"]) if (existsSync(`${rollback}${suffix}`)) renameSync(`${rollback}${suffix}`, `${path}${suffix}`);
      } catch {
        // Leave the rollback file in place; the message names it.
      }
    }
    return { status: "failed", path, message: `Compaction failed and the original was kept: ${error instanceof Error ? error.message : String(error)}`, beforeBytes: before.sizeBytes };
  } finally {
    db?.close();
    rmSync(temporary, { force: true });
  }
}

export function formatStorageReport(infos: readonly StorageDatabaseInfo[], dataRoot: string): string[] {
  const lines = [`Local databases under ${dataRoot}:`];
  if (infos.length === 0) lines.push("  none found");
  for (const info of infos) {
    const detail = info.error ? `unreadable (${info.error})` : `${info.sizeBytes} bytes, ${info.reclaimableBytes} reclaimable${info.walBytes ? `, ${info.walBytes} in the write-ahead log` : ""}`;
    lines.push(`  ${info.path.slice(dataRoot.length + 1) || info.name}: ${detail}`);
  }
  return lines;
}
