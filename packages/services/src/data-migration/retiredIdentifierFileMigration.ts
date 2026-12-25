/**
 * One-time, idempotent rewrite of retired (pre-rename) identifiers in the JSON files under the data root.
 * Owned by the window's local Host, which runs it before local storage is prepared and before any service
 * reads these files. See specs/orvlet-identity.md, "One-time data migration".
 */
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { withFileLock } from "@orvlet/shared/node";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { getOrvletDataRootDir } from "#src/paths.js";
import {
  countRetiredIdentifierRewrites,
  rewriteRetiredIdentifiers,
  type RetiredIdentifierFileKind,
  type RetiredIdentifierRewriteCounts,
} from "#src/data-migration/retiredIdentifierRewrite.js";
import { applyJsonRewriteToText, UnsupportedJsonEditError } from "#src/data-migration/losslessJsonEdit.js";

/** Suffix of the one backup copy kept for every file the migration changes. */
export const RETIRED_IDENTIFIER_BACKUP_SUFFIX = ".pre-zcode-cleanup.bak";

const FIXED_TARGETS: ReadonlyArray<readonly [string, RetiredIdentifierFileKind]> = [
  ["v2/config.json", "legacy-provider-config"],
  ["v2/setting.json", "app-settings"],
  ["cli/config.json", "cli-config"],
  ["cli/plugins/installed_plugins.json", "installed-plugins"],
  ["cli/plugins/known_marketplaces.json", "known-marketplaces"],
];
const TASK_SNAPSHOT_DIR = "v2/sessions";
/**
 * Written (relative to the data root) after a run that left nothing to retry, so later starts skip the scan
 * of every task snapshot. A run with a transient failure (for example a busy file lock) writes no marker and
 * is retried on the next start. Removing the marker makes the next start scan again.
 */
export const RETIRED_IDENTIFIER_MIGRATION_MARKER = "v2/retired-identifier-files-migrated.json";
const SYMLINK_REASON = "symbolic link left unchanged";
const INVALID_JSON_REASON = "not valid JSON";
/** Skips that a later run cannot resolve by itself; they do not prevent the completion marker. */
const PERMANENT_SKIP_REASONS: ReadonlySet<string> = new Set([SYMLINK_REASON, INVALID_JSON_REASON]);

export interface RetiredIdentifierFileChange {
  /** Path relative to the data root. */
  path: string;
  backupPath: string;
  counts: RetiredIdentifierRewriteCounts;
}

export interface RetiredIdentifierMigrationReport {
  changed: RetiredIdentifierFileChange[];
  /** Files that exist but were left untouched (not valid JSON, symbolic links, or an error). */
  skipped: Array<{ path: string; reason: string }>;
  /** True when a completion marker from an earlier run made this run skip every file. */
  alreadyCompleted?: boolean;
}

interface MigrationLogger {
  info: (message: string) => void;
  warn: (message: string) => void;
}

const serviceLogger = createServiceLogger("retired-identifier-migration");
const defaultLogger: MigrationLogger = {
  info: (message) => serviceLogger.info(undefined, message),
  warn: (message) => serviceLogger.warn(undefined, message),
};

export async function migrateRetiredIdentifierFiles(
  options: { dataRootDir?: string; logger?: MigrationLogger } = {},
): Promise<RetiredIdentifierMigrationReport> {
  const dataRootDir = options.dataRootDir ?? getOrvletDataRootDir();
  const logger = options.logger ?? defaultLogger;
  const report: RetiredIdentifierMigrationReport = { changed: [], skipped: [] };
  const markerPath = join(dataRootDir, RETIRED_IDENTIFIER_MIGRATION_MARKER);
  if (await pathExists(markerPath)) return { ...report, alreadyCompleted: true };
  const targets: Array<readonly [string, RetiredIdentifierFileKind]> = FIXED_TARGETS.map(
    ([path, kind]) => [join(dataRootDir, path), kind] as const,
  );
  try {
    const listing = await listJsonFiles(join(dataRootDir, TASK_SNAPSHOT_DIR));
    for (const path of listing.files) targets.push([path, "task-snapshot"]);
    for (const path of listing.symlinks) {
      const displayPath = relative(dataRootDir, path);
      report.skipped.push({ path: displayPath, reason: SYMLINK_REASON });
      logger.warn(`left ${displayPath} unchanged: ${SYMLINK_REASON}`);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    report.skipped.push({ path: TASK_SNAPSHOT_DIR, reason });
    logger.warn(`left ${TASK_SNAPSHOT_DIR} unchanged: ${reason}`);
  }
  for (const [filePath, kind] of targets) {
    const displayPath = relative(dataRootDir, filePath);
    try {
      const change = await migrateFile(filePath, kind);
      if (change === "absent" || change === "unchanged") continue;
      if (change.kind === "skipped") {
        report.skipped.push({ path: displayPath, reason: change.reason });
        logger.warn(`left ${displayPath} unchanged: ${change.reason}`);
        continue;
      }
      report.changed.push({
        path: displayPath,
        backupPath: relative(dataRootDir, change.backupPath),
        counts: change.counts,
      });
      logger.info(`rewrote ${displayPath} ${formatCounts(change.counts)}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      report.skipped.push({ path: displayPath, reason });
      logger.warn(`left ${displayPath} unchanged: ${reason}`);
    }
  }
  if (report.skipped.every((skip) => PERMANENT_SKIP_REASONS.has(skip.reason))) {
    await writeCompletionMarker(markerPath, report).catch((error: unknown) => {
      logger.warn(`completion marker not written: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  return report;
}

async function writeCompletionMarker(
  markerPath: string,
  report: RetiredIdentifierMigrationReport,
): Promise<void> {
  await mkdir(dirname(markerPath), { recursive: true });
  const content = `${JSON.stringify(
    {
      version: 1,
      completedAt: new Date().toISOString(),
      changed: report.changed.length,
      leftUnchanged: report.skipped,
    },
    null,
    2,
  )}\n`;
  // Exclusive create: a marker is never replaced.
  await writeFile(markerPath, content, { encoding: "utf8", flag: "wx" }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

type FileOutcome =
  | "absent"
  | "unchanged"
  | { kind: "skipped"; reason: string }
  | { kind: "changed"; backupPath: string; counts: RetiredIdentifierRewriteCounts };

async function migrateFile(filePath: string, kind: RetiredIdentifierFileKind): Promise<FileOutcome> {
  const entry = await fileEntryType(filePath);
  // A symbolic link is never replaced by a regular file: it is reported and left as it is.
  if (entry === "symlink") return { kind: "skipped", reason: SYMLINK_REASON };
  if (entry !== "file") return "absent";
  return withFileLock(filePath, async (): Promise<FileOutcome> => {
    let original: string;
    try {
      original = await readFile(filePath, "utf8");
    } catch (error) {
      if (isNotFound(error)) return "absent";
      throw error;
    }
    let document: unknown;
    try {
      document = JSON.parse(original);
    } catch {
      return { kind: "skipped", reason: INVALID_JSON_REASON };
    }
    const { value, counts } = rewriteRetiredIdentifiers(document, kind);
    if (countRetiredIdentifierRewrites(counts) === 0) return "unchanged";
    // Only the changed keys and strings are edited in the original text; numbers, formatting and
    // every other byte stay as they were.
    let edited: string;
    try {
      edited = applyJsonRewriteToText(original, document, value);
    } catch (error) {
      if (error instanceof UnsupportedJsonEditError) {
        return { kind: "skipped", reason: `cannot be edited without reformatting (${error.message})` };
      }
      throw error;
    }
    if ((await fileEntryType(filePath)) !== "file") return { kind: "skipped", reason: SYMLINK_REASON };
    const backupPath = `${filePath}${RETIRED_IDENTIFIER_BACKUP_SUFFIX}`;
    await copyBackupOnce(filePath, backupPath);
    await replaceFile(filePath, edited);
    return { kind: "changed", backupPath, counts };
  });
}

/** The first backup is the pre-migration original; a later run never overwrites it. */
async function copyBackupOnce(filePath: string, backupPath: string): Promise<void> {
  try {
    await copyFile(filePath, backupPath, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

async function replaceFile(filePath: string, content: string): Promise<void> {
  const { mode } = await stat(filePath);
  const tempPath = join(
    dirname(filePath),
    `.${basename(filePath)}.${process.pid}.${Date.now()}.retired-identifier.tmp`,
  );
  try {
    await writeFile(tempPath, content, { encoding: "utf8", mode: mode & 0o777 });
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function listJsonFiles(directory: string): Promise<{ files: string[]; symlinks: string[] }> {
  const result = { files: [] as string[], symlinks: [] as string[] };
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return result;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    // `<file>.lock` directories belong to the file lock and hold owner records, not user data.
    if (entry.isDirectory() && !entry.name.endsWith(".lock")) {
      const nested = await listJsonFiles(path);
      result.files.push(...nested.files);
      result.symlinks.push(...nested.symlinks);
    } else if (entry.isFile() && entry.name.endsWith(".json")) result.files.push(path);
    // Symbolic links (to files or directories) are not followed or replaced; they are reported.
    else if (entry.isSymbolicLink()) result.symlinks.push(path);
  }
  return result;
}

async function fileEntryType(path: string): Promise<"file" | "symlink" | "other" | "absent"> {
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) return "symlink";
    return entry.isFile() ? "file" : "other";
  } catch (error) {
    if (isNotFound(error)) return "absent";
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function formatCounts(counts: RetiredIdentifierRewriteCounts): string {
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([name, count]) => `${name}=${count}`)
    .join(" ");
}
