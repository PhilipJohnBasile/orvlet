// Files of the local diagnostic recording (specs/local-diagnostic-recording.md): the preference, two
// bounded JSON-lines segments, and the file lock every append and every preference change takes, so
// no entry is appended after `orvlet diagnostics disable` returns.
import { constants } from "node:fs";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { createConfig, resolvePath } from "@orvlet/adapters/config";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { z } from "zod";
import { diagnosticEntrySchema, type DiagnosticEntry } from "./diagnostic-entry.js";

export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
export const MIN_MAX_BYTES = 256 * 1024;
export const MAX_MAX_BYTES = 32 * 1024 * 1024;
const SEGMENT_NAMES = ["recording-a.jsonl", "recording-b.jsonl"] as const;
const PRIVATE_FILE_MODE = 0o600;

export const diagnosticPreferenceSchema = z
  .object({
    version: z.literal(1),
    enabled: z.boolean(),
    changedAt: z.string().min(1).max(64),
    maxBytes: z.number().int().min(MIN_MAX_BYTES).max(MAX_MAX_BYTES),
  })
  .strict();
export type DiagnosticPreference = z.infer<typeof diagnosticPreferenceSchema>;

export interface DiagnosticPaths {
  directory: string;
  preference: string;
  segments: readonly [string, string];
}

export function diagnosticPaths(directory: string): DiagnosticPaths {
  return {
    directory,
    preference: join(directory, "preference.json"),
    segments: [join(directory, SEGMENT_NAMES[0]), join(directory, SEGMENT_NAMES[1])],
  };
}

/**
 * The directory is resolved through the user's config (its storage dir), but this internal read
 * never narrates: the process logger forwards to the recorder this resolution serves, so a config
 * warning here would re-enter the recorder while it is still resolving (and under --restricted the
 * config is not the user's to narrate at all). Ordinary config loads report the same diagnostics.
 */
export const silentConfigLoggerFactory = {
  createLogger: () => silentLogger,
  withContext: () => silentLogger,
  setLevel: () => {},
};
const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};

/** `{storage}/cli/diagnostics`, from the same storage root as the CLI's sessions (default `~/.orvlet`). */
export function resolveDiagnosticsDirectory(env: NodeJS.ProcessEnv): string {
  const storageRoot = resolvePath(createConfig({ env, skipProjectConfig: true, loggerFactory: silentConfigLoggerFactory }).config.storage.dir);
  // The same rule as the CLI storage root (`getCliStorageRoot` in bootstrap).
  const cliRoot = basename(storageRoot) === "cli" ? storageRoot : join(storageRoot, "cli");
  return join(cliRoot, "diagnostics");
}

export type PreferenceRead =
  | { kind: "missing" }
  | { kind: "loaded"; preference: DiagnosticPreference }
  | { kind: "unreadable"; reason: string };

export async function readDiagnosticPreference(paths: DiagnosticPaths): Promise<PreferenceRead> {
  let text: string;
  try {
    text = await readFile(paths.preference, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "unreadable", reason: `${paths.preference} could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    return { kind: "loaded", preference: diagnosticPreferenceSchema.parse(JSON.parse(text)) };
  } catch {
    return { kind: "unreadable", reason: `${paths.preference} is not a valid diagnostics preference.` };
  }
}

/** Runs `operation` holding the diagnostics lock (the preference file's lock). */
export function withDiagnosticsLock<T>(paths: DiagnosticPaths, operation: () => Promise<T>): Promise<T> {
  return withFileLock(paths.preference, operation);
}

/** Writes the preference atomically (mode 0600). Call it holding the diagnostics lock. */
export async function writeDiagnosticPreference(paths: DiagnosticPaths, preference: DiagnosticPreference): Promise<void> {
  await atomicWritePrivateTextFile(paths.preference, `${JSON.stringify(diagnosticPreferenceSchema.parse(preference), null, 2)}\n`);
}

async function segmentInfo(path: string): Promise<{ path: string; size: number; mtimeMs: number } | null> {
  try {
    const info = await stat(path);
    return info.isFile() ? { path, size: info.size, mtimeMs: info.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** The segments that exist, oldest first. */
async function existingSegments(paths: DiagnosticPaths) {
  const found = (await Promise.all(paths.segments.map(segmentInfo))).filter((info) => info !== null);
  return found.sort((left, right) => left.mtimeMs - right.mtimeMs);
}

/** Opens without following a symbolic link, so a planted link is never written through. */
async function writeToSegment(path: string, data: string, truncate: boolean): Promise<void> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | (truncate ? constants.O_TRUNC : constants.O_APPEND);
  const handle = await open(path, flags, PRIVATE_FILE_MODE);
  try {
    if (data) await handle.write(data);
  } finally {
    await handle.close();
  }
}

/**
 * Appends lines (one JSON entry each) without exceeding `maxBytes` in total. The active segment takes
 * lines until it would pass half of `maxBytes`; then the other segment is emptied and becomes active,
 * so the oldest entries leave first. Returns how many lines were written. Call it holding the lock.
 */
export async function appendDiagnosticLines(paths: DiagnosticPaths, lines: readonly string[], maxBytes: number): Promise<number> {
  const half = Math.max(1, Math.floor(maxBytes / 2));
  const kept: string[] = [];
  let incoming = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const size = Buffer.byteLength(lines[index]!, "utf8") + 1;
    if (incoming + size > half) break;
    kept.unshift(lines[index]!);
    incoming += size;
  }
  if (kept.length === 0) return 0;
  const data = `${kept.join("\n")}\n`;
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  const segments = await existingSegments(paths);
  const active = segments.at(-1) ?? null;
  const appendToActive = active !== null && active.size + incoming <= half;
  // Rotate: the other segment (or the first one when none exists) starts empty with these lines.
  const target = appendToActive ? active.path : active ? paths.segments.find((path) => path !== active.path)! : paths.segments[0];
  // A smaller bound applies at once: the segment that stays behind keeps only its newest lines that fit.
  // It is trimmed before the target is written, so the target keeps the newest modification time.
  for (const segment of segments) {
    if (segment.path !== target && segment.size > half) await trimSegment(segment.path, half);
  }
  await writeToSegment(target, data, !appendToActive);
  return kept.length;
}

/** Keeps a segment's newest whole lines within `limit` bytes, or deletes it when none fit. */
async function trimSegment(path: string, limit: number): Promise<void> {
  const lines = (await readFile(path, "utf8")).split("\n").filter((line) => line.length > 0);
  const kept: string[] = [];
  let size = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const lineSize = Buffer.byteLength(lines[index]!, "utf8") + 1;
    if (size + lineSize > limit) break;
    kept.unshift(lines[index]!);
    size += lineSize;
  }
  if (kept.length === 0) await rm(path, { force: true });
  else await writeToSegment(path, `${kept.join("\n")}\n`, true);
}

export interface DiagnosticRecording {
  entries: DiagnosticEntry[];
  /** Lines that were not valid entries (a torn write, an edited file); they are never exported. */
  skipped: number;
  bytes: number;
}

/** Every recorded entry, oldest first. */
export async function readDiagnosticEntries(paths: DiagnosticPaths): Promise<DiagnosticRecording> {
  const result: DiagnosticRecording = { entries: [], skipped: 0, bytes: 0 };
  for (const segment of await existingSegments(paths)) {
    const text = await readFile(segment.path, "utf8");
    result.bytes += Buffer.byteLength(text, "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        result.entries.push(diagnosticEntrySchema.parse(JSON.parse(line)));
      } catch {
        result.skipped += 1;
      }
    }
  }
  return result;
}

/** Deletes both segments; the preference is unchanged. Call it holding the lock. */
export async function clearDiagnosticEntries(paths: DiagnosticPaths): Promise<void> {
  await Promise.all(paths.segments.map((path) => rm(path, { force: true })));
}
