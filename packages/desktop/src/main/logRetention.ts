import { readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export const LOG_RETENTION_DAYS = 14;

// Daily files and their size-rotated copies (`2026-10-26.log.1`).
const LOG_FILE_NAME_RE = /^(\d{4})-(\d{2})-(\d{2})\.log(?:\.\d+)?$/;

function getStartOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function parseLogDateFromFileName(fileName: string): Date | null {
  const match = LOG_FILE_NAME_RE.exec(fileName);
  if (!match) {
    return null;
  }

  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const parsed = new Date(year, month - 1, day);

  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return null;
  }

  return parsed;
}

function getLogRetentionCutoffDate(now: Date, retentionDays: number = LOG_RETENTION_DAYS): Date {
  const cutoff = getStartOfLocalDay(now);
  cutoff.setDate(cutoff.getDate() - Math.max(retentionDays - 1, 0));
  return cutoff;
}

function shouldDeleteExpiredLogFile(
  fileName: string,
  now: Date,
  retentionDays: number = LOG_RETENTION_DAYS,
): boolean {
  const fileDate = parseLogDateFromFileName(fileName);
  if (!fileDate) {
    return false;
  }

  return fileDate < getLogRetentionCutoffDate(now, retentionDays);
}

interface LogRetentionCleanupResult {
  deletedFiles: string[];
  failedFiles: string[];
}

export function cleanupExpiredLogFiles(
  logDir: string,
  options?: {
    now?: Date;
    retentionDays?: number;
  },
): LogRetentionCleanupResult {
  const now = options?.now ?? new Date();
  const retentionDays = options?.retentionDays ?? LOG_RETENTION_DAYS;

  try {
    const deletedFiles: string[] = [];
    const failedFiles: string[] = [];
    const entries = readdirSync(logDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }

      if (!shouldDeleteExpiredLogFile(entry.name, now, retentionDays)) {
        continue;
      }

      const filePath = join(logDir, entry.name);
      try {
        // The main logs are currently only divided by day, there is no retention period, the old documents will be unlimited accumulated.
        // Clean up at the start 14 The logs before the day, first with the minimum cost to control the disk growth.
        unlinkSync(filePath);
        deletedFiles.push(entry.name);
      } catch {
        failedFiles.push(entry.name);
      }
    }

    return { deletedFiles, failedFiles };
  } catch {
    return { deletedFiles: [], failedFiles: [] };
  }
}
