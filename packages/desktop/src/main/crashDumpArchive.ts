import { access, copyFile, mkdir, readdir, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type CrashDumpV8OomSummary,
  readCrashDumpAnnotationsFromFile,
  summarizeCrashDumpAnnotations,
} from "./crashDumpAnnotations.js";

/**
 * Local crash dump archive: copies finished Crashpad dumps from the live directory to the archive
 * and prunes it. Every step is asynchronous file I/O on this machine; nothing is uploaded.
 */

const CRASH_DUMP_STABLE_AFTER_MS = 1_000;
const CRASH_ARCHIVE_MAX_FILES = 5;
const CRASH_ARCHIVE_MAX_TOTAL_BYTES = 100 * 1024 * 1024;

export interface CrashCaptureLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface CrashCapturePaths {
  rootDir: string;
  stagingDir: string;
  archiveDir: string;
}

interface CrashArchiveRetentionPolicy {
  maxFiles: number;
  maxTotalBytes: number;
}

interface CrashArchiveCleanupResult {
  deletedFiles: string[];
  failedFiles: string[];
}

interface ArchivedCrashDumpRecord {
  dumpPath: string;
  archivedDumpPath: string;
  /** The dump is null when there is no V8 OOM note (for example, a GPU / native crash). */
  v8OomSummary: CrashDumpV8OomSummary | null;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function resolveCrashReporterSourceDirs(stagingDir: string): string[] {
  return [join(stagingDir, "completed"), join(stagingDir, "pending")];
}

async function isStableCrashDump(path: string, nowMs: number): Promise<boolean> {
  try {
    const stats = await stat(path);
    return nowMs - stats.mtimeMs >= CRASH_DUMP_STABLE_AFTER_MS;
  } catch {
    return false;
  }
}

async function persistArchivedCrashDump(
  dumpPath: string,
  archiveDir: string,
  archivedAt: Date,
): Promise<ArchivedCrashDumpRecord | null> {
  const fileName = basename(dumpPath);
  const archivedDumpPath = join(archiveDir, fileName);
  if (await pathExists(archivedDumpPath)) {
    return null;
  }

  const sourceStats = await stat(dumpPath);
  await copyFile(dumpPath, archivedDumpPath);
  // A copy gets the copy time as its mtime; keep the original dump time so pruning removes the
  // oldest crash first, never a new one.
  await utimes(archivedDumpPath, sourceStats.atime, sourceStats.mtime);
  // Each dump carries its own Crashpad annotations, which tell a JS heap limit from an exhausted JIT
  // code space. Reading them only adds evidence and never blocks the archive.
  const annotations = await readCrashDumpAnnotationsFromFile(archivedDumpPath, sourceStats.size);
  const v8OomSummary = summarizeCrashDumpAnnotations(annotations);
  await writeFile(
    join(archiveDir, `${fileName}.json`),
    JSON.stringify(
      {
        archivedAt: archivedAt.toISOString(),
        originalPath: dumpPath,
        ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
        ...(v8OomSummary ? { v8OomSummary } : {}),
      },
      null,
      2,
    ),
    "utf-8",
  );
  return { dumpPath, archivedDumpPath, v8OomSummary };
}

async function pruneCrashDumpArchive(
  archiveDir: string,
  policy: CrashArchiveRetentionPolicy,
): Promise<CrashArchiveCleanupResult> {
  // Pruning touches only the archive, never the live directory Crashpad writes into.
  const deletedFiles: string[] = [];
  const failedFiles: string[] = [];
  const dumps: Array<{ entry: string; path: string; mtimeMs: number; size: number }> = [];
  const dumpEntries = new Set<string>();
  const metadataFiles: Array<{ dumpEntry: string; path: string }> = [];

  try {
    for (const entry of await readdir(archiveDir, { withFileTypes: true })) {
      if (!entry.isFile()) {
        continue;
      }

      if (entry.name.endsWith(".dmp.json")) {
        metadataFiles.push({
          dumpEntry: entry.name.slice(0, -".json".length),
          path: join(archiveDir, entry.name),
        });
        continue;
      }

      if (!entry.name.endsWith(".dmp")) {
        continue;
      }

      dumpEntries.add(entry.name);
      const path = join(archiveDir, entry.name);
      try {
        const stats = await stat(path);
        dumps.push({ entry: entry.name, path, mtimeMs: stats.mtimeMs, size: stats.size });
      } catch {
        failedFiles.push(path);
      }
    }
  } catch {
    return { deletedFiles, failedFiles: [archiveDir] };
  }

  dumps.sort(
    (left, right) => right.mtimeMs - left.mtimeMs || left.entry.localeCompare(right.entry),
  );

  const maxFiles = Math.max(1, policy.maxFiles);
  const maxTotalBytes = Math.max(0, policy.maxTotalBytes);
  let keptCount = dumps.length;
  let keptBytes = dumps.reduce((total, dump) => total + dump.size, 0);
  const dumpsToDelete: typeof dumps = [];

  while (keptCount > 1 && (keptCount > maxFiles || keptBytes > maxTotalBytes)) {
    const dump = dumps[keptCount - 1];
    if (!dump) break;
    dumpsToDelete.push(dump);
    keptCount -= 1;
    keptBytes -= dump.size;
  }

  for (const dump of dumpsToDelete) {
    // The local archive has a size limit so old dumps do not pile up forever.
    try {
      await unlink(dump.path);
      deletedFiles.push(dump.path);
    } catch {
      failedFiles.push(dump.path);
      continue;
    }

    const metadataPath = `${dump.path}.json`;
    if (await pathExists(metadataPath)) {
      try {
        await unlink(metadataPath);
        deletedFiles.push(metadataPath);
      } catch {
        failedFiles.push(metadataPath);
      }
    }
  }

  for (const metadata of metadataFiles) {
    if (dumpEntries.has(metadata.dumpEntry)) {
      continue;
    }

    // A metadata file whose dump is gone (an earlier removal half failed) is removed on the next
    // pass, without touching any other JSON file.
    try {
      await unlink(metadata.path);
      deletedFiles.push(metadata.path);
    } catch {
      failedFiles.push(metadata.path);
    }
  }

  return { deletedFiles, failedFiles };
}

export interface CrashArchiveResult {
  archivedFiles: string[];
  archivedDumps: ArchivedCrashDumpRecord[];
  skippedFiles: string[];
  deletedArchiveFiles: string[];
  failedArchiveFiles: string[];
}

/** Copies finished local dumps to the archive and prunes it; asynchronous, never uploads. */
export async function archiveCrashDumps(
  paths: CrashCapturePaths,
  options?: {
    now?: Date;
    retention?: CrashArchiveRetentionPolicy;
  },
): Promise<CrashArchiveResult> {
  await mkdir(paths.archiveDir, { recursive: true });

  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const archivedFiles: string[] = [];
  const archivedDumps: ArchivedCrashDumpRecord[] = [];
  const skippedFiles: string[] = [];

  for (const dir of resolveCrashReporterSourceDirs(paths.stagingDir)) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.endsWith(".dmp")) {
        continue;
      }

      const dumpPath = join(dir, entry);
      if (!(await isStableCrashDump(dumpPath, nowMs))) {
        skippedFiles.push(dumpPath);
        continue;
      }

      try {
        const record = await persistArchivedCrashDump(dumpPath, paths.archiveDir, now);
        if (record) {
          archivedFiles.push(dumpPath);
          archivedDumps.push(record);
        }
      } catch {
        skippedFiles.push(dumpPath);
      }
    }
  }

  const cleanupResult = await pruneCrashDumpArchive(
    paths.archiveDir,
    options?.retention ?? {
      maxFiles: CRASH_ARCHIVE_MAX_FILES,
      maxTotalBytes: CRASH_ARCHIVE_MAX_TOTAL_BYTES,
    },
  );

  return {
    archivedFiles,
    archivedDumps,
    skippedFiles,
    deletedArchiveFiles: cleanupResult.deletedFiles,
    failedArchiveFiles: cleanupResult.failedFiles,
  };
}


function logCrashArchiveCleanup(
  logger: CrashCaptureLogger,
  result: { deletedArchiveFiles: string[]; failedArchiveFiles: string[] },
  source: string,
): void {
  if (result.deletedArchiveFiles.length > 0) {
    logger.info(
      `[crash-capture] pruned ${result.deletedArchiveFiles.length} archive file(s) source=${source}`,
    );
  }
  if (result.failedArchiveFiles.length > 0) {
    logger.warn(
      `[crash-capture] failed to prune ${result.failedArchiveFiles.length} archive file(s) source=${source}`,
      result.failedArchiveFiles,
    );
  }
}

function logArchivedCrashDumpSummaries(
  logger: CrashCaptureLogger,
  result: { archivedDumps: ArchivedCrashDumpRecord[] },
  source: string,
): void {
  for (const record of result.archivedDumps) {
    const dump = basename(record.archivedDumpPath);
    if (record.v8OomSummary) {
      // code_space_exhausted: the 256 MB JIT code area filled up; js_heap_exhausted: the normal JS
      // heap limit was reached. The numbers are in the archived .dmp.json next to the dump.
      logger.warn(
        `[crash-capture] v8 oom annotations source=${source} dump=${dump}`,
        record.v8OomSummary,
      );
    } else {
      logger.info(`[crash-capture] archived dump has no v8 oom annotations dump=${dump}`);
    }
  }
}

export async function runCrashArchive(
  logger: CrashCaptureLogger,
  paths: CrashCapturePaths,
  source: string,
): Promise<void> {
  try {
    const result = await archiveCrashDumps(paths);
    if (result.archivedFiles.length > 0) {
      logger.info(`[crash-capture] archived ${result.archivedFiles.length} local dump(s) source=${source}`);
    }
    logArchivedCrashDumpSummaries(logger, result, source);
    logCrashArchiveCleanup(logger, result, source);
  } catch (error) {
    logger.warn(`[crash-capture] archiving local dumps failed source=${source}:`, error);
  }
}
