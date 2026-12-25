// The memory folder's bookkeeping file (specs/agent-memory.md, "Ranking" and "Consolidation";
// specs/memory-review-corrections.md): recall usage, the last consolidation time, the consolidation
// log, the revision counter running tasks watch, and the user's exclusions. Never memory text.

import { parseMemoryExclusions, type MemoryExclusion } from "./exclusions.js";
import { isSensitiveCategory, type SensitiveCategory } from "./sensitive.js";
import type { MemoryUsage } from "./ranking.js";

export const MEMORY_STATE_FILE_NAME = ".memory-state.json";
export const CONSOLIDATION_LOG_LIMIT = 200;

export interface MemoryConsolidationLogEntry {
  at: number;
  action: "merge" | "archive-decayed" | "expire" | "forget" | "restore" | "supersede" | "delete" | "exclude" | "include" | "edit";
  names: string[];
}

/** A sensitive save the user can review (row 1765); `reviewed` once the user kept or deleted it. */
export interface SensitiveSaveNotice {
  id: string;
  name: string;
  categories: SensitiveCategory[];
  at: number;
  reviewed: boolean;
}

export const SENSITIVE_NOTICE_LIMIT = 200;

export interface MemoryState {
  version: 1;
  usage: Record<string, MemoryUsage>;
  lastConsolidatedAt?: number;
  consolidationLog: MemoryConsolidationLogEntry[];
  /** Increments on every correction, deletion, exclusion and edit; running tasks refresh on change. */
  revision: number;
  exclusions: MemoryExclusion[];
  /** The user turned on "Include sensitive topics" for this project's memory (default off). */
  includeSensitive: boolean;
  /** One notice per sensitive save, newest last; bounded. */
  sensitiveNotices: SensitiveSaveNotice[];
}

export class MemoryStateUnreadableError extends Error {
  override readonly name = "MemoryStateUnreadableError";
  constructor() {
    super(
      `${MEMORY_STATE_FILE_NAME} in the memory folder is not readable, so memory stays closed instead of showing memories the user may have excluded. Fix or remove the file.`,
    );
  }
}

function emptyState(): MemoryState {
  return { version: 1, usage: {}, consolidationLog: [], revision: 0, exclusions: [], includeSensitive: false, sensitiveNotices: [] };
}

function parseState(content: string): MemoryState | undefined {
  try {
    const parsed = JSON.parse(content) as Partial<MemoryState>;
    if (parsed.version !== 1 || typeof parsed.usage !== "object" || parsed.usage === null) return undefined;
    const usage: Record<string, MemoryUsage> = {};
    for (const [name, value] of Object.entries(parsed.usage)) {
      const candidate = value as Partial<MemoryUsage> | null;
      if (candidate && typeof candidate.recallCount === "number" && typeof candidate.lastRecalledAt === "number") {
        usage[name] = { recallCount: candidate.recallCount, lastRecalledAt: candidate.lastRecalledAt };
      }
    }
    return {
      version: 1,
      usage,
      ...(typeof parsed.lastConsolidatedAt === "number" ? { lastConsolidatedAt: parsed.lastConsolidatedAt } : {}),
      consolidationLog: Array.isArray(parsed.consolidationLog) ? parsed.consolidationLog.slice(-CONSOLIDATION_LOG_LIMIT) : [],
      revision:
        typeof parsed.revision === "number" && Number.isSafeInteger(parsed.revision) && parsed.revision >= 0 ? parsed.revision : 0,
      exclusions: parseMemoryExclusions(parsed.exclusions),
      includeSensitive: parsed.includeSensitive === true,
      sensitiveNotices: parseSensitiveNotices(parsed.sensitiveNotices),
    };
  } catch {
    return undefined;
  }
}

function parseSensitiveNotices(value: unknown): SensitiveSaveNotice[] {
  if (!Array.isArray(value)) return [];
  const notices: SensitiveSaveNotice[] = [];
  for (const entry of value.slice(-SENSITIVE_NOTICE_LIMIT)) {
    const candidate = entry as Partial<SensitiveSaveNotice> | null;
    if (!candidate || typeof candidate.id !== "string" || typeof candidate.name !== "string" || typeof candidate.at !== "number") continue;
    const categories = Array.isArray(candidate.categories) ? candidate.categories.filter(isSensitiveCategory) : [];
    if (categories.length === 0) continue;
    notices.push({ id: candidate.id, name: candidate.name, categories, at: candidate.at, reviewed: candidate.reviewed === true });
  }
  return notices;
}

/** Parses the state file; anything unreadable yields the empty state. */
export function parseMemoryState(content: string | undefined): MemoryState {
  if (content === undefined) return emptyState();
  return parseState(content) ?? emptyState();
}

/**
 * Parses the state file for views and writes: a missing file is the empty state, but a file that
 * exists and cannot be read throws, so exclusions never silently disappear (fail closed).
 */
export function parseMemoryStateStrict(content: string | undefined): MemoryState {
  if (content === undefined) return emptyState();
  const parsed = parseState(content);
  if (!parsed) throw new MemoryStateUnreadableError();
  return parsed;
}
