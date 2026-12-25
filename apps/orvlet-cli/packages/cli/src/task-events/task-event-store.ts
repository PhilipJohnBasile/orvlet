// Files of the local task event archive (specs/local-task-event-archive.md): the preference, the
// archive (one JSON line per event), the archive counters, and the file lock every append, every
// preference change and every edit takes, so no event is added after `orvlet task-events disable`
// returns. Nothing here opens a network connection.
import { createHash, randomBytes } from "node:crypto";
import { silentConfigLoggerFactory } from "../diagnostics/diagnostic-store.js";
import { constants } from "node:fs";
import { open, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { createConfig, resolvePath } from "@orvlet/adapters/config";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { z } from "zod";

export const TASK_EVENT_KINDS = ["started", "completed", "failed", "cancelled"] as const;
export type TaskEventKind = (typeof TASK_EVENT_KINDS)[number];
export const OUTCOME_KINDS = ["completed", "failed", "cancelled"] as const;
export type TaskOutcomeKind = (typeof OUTCOME_KINDS)[number];

export const DEFAULT_RETENTION_DAYS = 30;
export const MIN_RETENTION_DAYS = 1;
export const MAX_RETENTION_DAYS = 3650;
export const DEFAULT_MAX_EVENTS = 5_000;
export const MIN_MAX_EVENTS = 100;
export const MAX_MAX_EVENTS = 100_000;
/** A fact stamped further in the future than this is refused as stale (a wrong clock or a replay). */
export const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const LABEL = /^[A-Za-z0-9_.:-]{1,64}$/;
const MODEL_LABEL = /^[A-Za-z0-9_.:@+-][A-Za-z0-9_.:@+/-]{0,127}$/;
const HEX = (length: number) => new RegExp(`^[0-9a-f]{${length}}$`);
const isoTime = z.string().min(1).max(40).refine((value) => Number.isFinite(Date.parse(value)), "not a time");

export const taskEventPreferenceSchema = z
  .object({
    version: z.literal(1),
    enabled: z.boolean(),
    /** When recording last turned on (or off). Facts observed before an enable are refused as stale. */
    changedAt: isoTime,
    kinds: z.array(z.enum(TASK_EVENT_KINDS)).min(1).max(TASK_EVENT_KINDS.length),
    retentionDays: z.number().int().min(MIN_RETENTION_DAYS).max(MAX_RETENTION_DAYS),
    maxEvents: z.number().int().min(MIN_MAX_EVENTS).max(MAX_MAX_EVENTS),
    /** Random key of the task references; never exported. */
    referenceKey: z.string().regex(HEX(64)),
  })
  .strict();
export type TaskEventPreference = z.infer<typeof taskEventPreferenceSchema>;

export const taskEventSchema = z
  .object({
    v: z.literal(1),
    /** Stable per (task, turn, kind): the duplicate check. */
    id: z.string().regex(HEX(32)),
    kind: z.enum(TASK_EVENT_KINDS),
    /** When the lifecycle event was observed by the agent. */
    at: isoTime,
    /** When the archive stored it. */
    recordedAt: isoTime,
    /** Keyed digests of the task and turn identifiers (`task-…`, `turn-…`); not reversible without the key. */
    task: z.string().regex(/^task-[0-9a-f]{16}$/),
    turn: z.string().regex(/^turn-[0-9a-f]{16}$/),
    turnNumber: z.number().int().min(0).max(1_000_000),
    runner: z.enum(["agent", "external"]),
    mode: z.string().regex(LABEL).optional(),
    taskType: z.string().regex(LABEL).optional(),
    durationMs: z.number().int().min(0).max(366 * DAY_MS).optional(),
    toolCallCount: z.number().int().min(0).max(1_000_000).optional(),
    toolNames: z.array(z.string().regex(LABEL)).max(32).optional(),
    providerId: z.string().regex(MODEL_LABEL).optional(),
    modelId: z.string().regex(MODEL_LABEL).optional(),
    reasoningLevel: z.string().regex(LABEL).optional(),
    errorCategory: z.string().regex(LABEL).optional(),
  })
  .strict();
export type TaskEvent = z.infer<typeof taskEventSchema>;

export const archiveCountersSchema = z
  .object({
    version: z.literal(1),
    refusedDuplicate: z.number().int().min(0),
    refusedStale: z.number().int().min(0),
    refusedKind: z.number().int().min(0),
    removedByRetention: z.number().int().min(0),
    removedByLimit: z.number().int().min(0),
  })
  .strict();
export type ArchiveCounters = z.infer<typeof archiveCountersSchema>;

export function emptyCounters(): ArchiveCounters {
  return { version: 1, refusedDuplicate: 0, refusedStale: 0, refusedKind: 0, removedByRetention: 0, removedByLimit: 0 };
}

export interface TaskEventPaths {
  directory: string;
  preference: string;
  archive: string;
  counters: string;
}

export function taskEventPaths(directory: string): TaskEventPaths {
  return {
    directory,
    preference: join(directory, "preference.json"),
    archive: join(directory, "events.jsonl"),
    counters: join(directory, "counters.json"),
  };
}

/** `{storage}/cli/task-events`, from the same storage root as the CLI's sessions (default `~/.orvlet`). */
export function resolveTaskEventsDirectory(env: NodeJS.ProcessEnv): string {
  const storageRoot = resolvePath(createConfig({ env, skipProjectConfig: true, loggerFactory: silentConfigLoggerFactory }).config.storage.dir);
  const cliRoot = basename(storageRoot) === "cli" ? storageRoot : join(storageRoot, "cli");
  return join(cliRoot, "task-events");
}

export type TaskEventPreferenceRead =
  | { kind: "missing" }
  | { kind: "loaded"; preference: TaskEventPreference }
  | { kind: "unreadable"; reason: string };

export async function readTaskEventPreference(paths: TaskEventPaths): Promise<TaskEventPreferenceRead> {
  let text: string;
  try {
    text = await readFile(paths.preference, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "unreadable", reason: `${paths.preference} could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    return { kind: "loaded", preference: taskEventPreferenceSchema.parse(JSON.parse(text)) };
  } catch {
    return { kind: "unreadable", reason: `${paths.preference} is not a valid task event archive preference.` };
  }
}

export function newReferenceKey(): string {
  return randomBytes(32).toString("hex");
}

/** Runs `operation` holding the archive lock (the preference file's lock). */
export function withTaskEventsLock<T>(paths: TaskEventPaths, operation: () => Promise<T>): Promise<T> {
  return withFileLock(paths.preference, operation);
}

/** Writes the preference atomically (mode 0600). Call it holding the lock. */
export async function writeTaskEventPreference(paths: TaskEventPaths, preference: TaskEventPreference): Promise<void> {
  await atomicWritePrivateTextFile(paths.preference, `${JSON.stringify(taskEventPreferenceSchema.parse(preference), null, 2)}\n`);
}

export async function readArchiveCounters(paths: TaskEventPaths): Promise<ArchiveCounters> {
  try {
    return archiveCountersSchema.parse(JSON.parse(await readFile(paths.counters, "utf8")));
  } catch {
    return emptyCounters();
  }
}

async function writeArchiveCounters(paths: TaskEventPaths, counters: ArchiveCounters): Promise<void> {
  await atomicWritePrivateTextFile(paths.counters, `${JSON.stringify(archiveCountersSchema.parse(counters))}\n`);
}

export interface TaskEventArchive {
  events: TaskEvent[];
  /** Lines that were not valid events (a torn write, an edited file); they are never exported. */
  skipped: number;
}

/** Every archived event, in archive order (oldest first). Never throws for a missing file. */
export async function readTaskEvents(paths: TaskEventPaths): Promise<TaskEventArchive> {
  let text: string;
  try {
    // Never follows a planted link to read another file.
    const handle = await open(paths.archive, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { events: [], skipped: 0 };
    throw error;
  }
  const result: TaskEventArchive = { events: [], skipped: 0 };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      result.events.push(taskEventSchema.parse(JSON.parse(line)));
    } catch {
      result.skipped += 1;
    }
  }
  return result;
}

/** Replaces the archive atomically (mode 0600); an empty list deletes it. Call it holding the lock. */
export async function writeTaskEvents(paths: TaskEventPaths, events: readonly TaskEvent[]): Promise<void> {
  if (events.length === 0) {
    await rm(paths.archive, { force: true });
    return;
  }
  await atomicWritePrivateTextFile(paths.archive, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
}

/**
 * Applies retention: events older than `retentionDays` (by observed time) leave first, then the
 * oldest beyond `maxEvents`. Returns the kept events and how many each rule removed.
 */
export function applyRetention(
  events: readonly TaskEvent[],
  preference: Pick<TaskEventPreference, "retentionDays" | "maxEvents">,
  nowMs: number,
): { kept: TaskEvent[]; byRetention: number; byLimit: number } {
  const cutoff = nowMs - preference.retentionDays * DAY_MS;
  const fresh = events.filter((event) => Date.parse(event.at) >= cutoff);
  const byRetention = events.length - fresh.length;
  const byLimit = Math.max(0, fresh.length - preference.maxEvents);
  return { kept: byLimit > 0 ? fresh.slice(byLimit) : fresh, byRetention, byLimit };
}

/** What a recorder hands the archive: a lifecycle fact with the agent's own identifiers. */
export interface TaskEventFact {
  kind: TaskEventKind;
  at: number;
  sessionId: string;
  turnId: string;
  turnNumber: number;
  runner: "agent" | "external";
  mode?: string;
  taskType?: string;
  durationMs?: number;
  toolCallCount?: number;
  toolNames?: readonly string[];
  providerId?: string;
  modelId?: string;
  reasoningLevel?: string;
  errorCategory?: string;
}

function keyedDigest(key: string, ...parts: string[]): string {
  return createHash("sha256").update(key).update("\u0000").update(parts.join("\u0000")).digest("hex");
}

function label(value: string | undefined, pattern: RegExp): string | undefined {
  if (value === undefined || !pattern.test(value)) return undefined;
  // A local model given by its file path is not a label: the path stays private.
  return /(^|\/)(Users|home|private|var|tmp|Volumes)\//.test(value) ? undefined : value;
}

/** The archived form of a fact: identifiers replaced by keyed digests, labels kept only when valid. */
export function taskEventFromFact(fact: TaskEventFact, referenceKey: string, recordedAt: Date): TaskEvent {
  const toolNames = fact.toolNames?.filter((name) => LABEL.test(name)).slice(0, 32);
  const event: TaskEvent = {
    v: 1,
    id: keyedDigest(referenceKey, "event", fact.sessionId, fact.turnId, fact.kind).slice(0, 32),
    kind: fact.kind,
    at: new Date(fact.at).toISOString(),
    recordedAt: recordedAt.toISOString(),
    task: `task-${keyedDigest(referenceKey, "task", fact.sessionId).slice(0, 16)}`,
    turn: `turn-${keyedDigest(referenceKey, "turn", fact.sessionId, fact.turnId).slice(0, 16)}`,
    turnNumber: Math.max(0, Math.min(1_000_000, Math.trunc(fact.turnNumber))),
    runner: fact.runner,
  };
  const mode = label(fact.mode, LABEL);
  const taskType = label(fact.taskType, LABEL);
  const providerId = label(fact.providerId, MODEL_LABEL);
  const modelId = label(fact.modelId, MODEL_LABEL);
  const reasoningLevel = label(fact.reasoningLevel, LABEL);
  const errorCategory = label(fact.errorCategory, LABEL);
  if (mode) event.mode = mode;
  if (taskType) event.taskType = taskType;
  if (fact.kind !== "started") {
    if (typeof fact.durationMs === "number" && Number.isFinite(fact.durationMs)) {
      event.durationMs = Math.max(0, Math.min(366 * DAY_MS, Math.round(fact.durationMs)));
    }
    if (typeof fact.toolCallCount === "number") event.toolCallCount = Math.max(0, Math.min(1_000_000, Math.trunc(fact.toolCallCount)));
    if (toolNames && toolNames.length > 0) event.toolNames = toolNames;
    if (providerId) event.providerId = providerId;
    if (modelId) event.modelId = modelId;
    if (reasoningLevel) event.reasoningLevel = reasoningLevel;
    if (fact.kind === "failed" && errorCategory) event.errorCategory = errorCategory;
  }
  return taskEventSchema.parse(event);
}

export interface AppendResult {
  added: number;
  refusedDuplicate: number;
  refusedStale: number;
  refusedKind: number;
  /** True when the preference was off (nothing was read or written). */
  off: boolean;
}

/**
 * Adds facts to the archive under the lock. The preference is read under the lock, so nothing is
 * added once `disable` has returned. A fact is refused when its kind is not selected, when the
 * same (task, turn, kind) or a second outcome of the same turn is already archived (duplicate),
 * or when it was observed before recording was turned on, outside the retention period, too far in
 * the future, or before the archived start of its turn (stale).
 */
export async function appendTaskEventFacts(
  paths: TaskEventPaths,
  facts: readonly TaskEventFact[],
  now: () => Date,
): Promise<AppendResult> {
  const result: AppendResult = { added: 0, refusedDuplicate: 0, refusedStale: 0, refusedKind: 0, off: false };
  if (facts.length === 0) return result;
  // While off nothing is created, not even the folder or its lock.
  const quick = await readTaskEventPreference(paths);
  if (quick.kind !== "loaded" || !quick.preference.enabled) return { ...result, off: true };
  return withTaskEventsLock(paths, async () => {
    const read = await readTaskEventPreference(paths);
    if (read.kind !== "loaded" || !read.preference.enabled) return { ...result, off: true };
    const preference = read.preference;
    const nowDate = now();
    const nowMs = nowDate.getTime();
    const enabledAt = Date.parse(preference.changedAt);
    const archive = await readTaskEvents(paths);
    const retained = applyRetention(archive.events, preference, nowMs);
    const events = retained.kept;
    const ids = new Set(events.map((event) => event.id));
    const outcomeTurns = new Set(events.filter((event) => event.kind !== "started").map((event) => event.turn));
    const startedAt = new Map(events.filter((event) => event.kind === "started").map((event) => [event.turn, Date.parse(event.at)]));
    const cutoff = nowMs - preference.retentionDays * DAY_MS;
    for (const fact of facts) {
      if (!preference.kinds.includes(fact.kind)) {
        result.refusedKind += 1;
        continue;
      }
      let event: TaskEvent;
      try {
        event = taskEventFromFact(fact, preference.referenceKey, nowDate);
      } catch {
        result.refusedStale += 1;
        continue;
      }
      const at = Date.parse(event.at);
      const start = startedAt.get(event.turn);
      if (at < enabledAt || at < cutoff || at > nowMs + FUTURE_TOLERANCE_MS || (event.kind !== "started" && start !== undefined && at < start)) {
        result.refusedStale += 1;
        continue;
      }
      if (ids.has(event.id) || (event.kind !== "started" && outcomeTurns.has(event.turn))) {
        result.refusedDuplicate += 1;
        continue;
      }
      ids.add(event.id);
      if (event.kind === "started") startedAt.set(event.turn, at);
      else outcomeTurns.add(event.turn);
      events.push(event);
      result.added += 1;
    }
    const bounded = applyRetention(events, preference, nowMs);
    const changed = result.added > 0 || retained.byRetention + retained.byLimit + bounded.byLimit > 0 || archive.skipped > 0;
    if (changed) await writeTaskEvents(paths, bounded.kept);
    if (changed || result.refusedDuplicate + result.refusedStale + result.refusedKind > 0) {
      const counters = await readArchiveCounters(paths);
      counters.refusedDuplicate += result.refusedDuplicate;
      counters.refusedStale += result.refusedStale;
      counters.refusedKind += result.refusedKind;
      counters.removedByRetention += retained.byRetention + bounded.byRetention;
      counters.removedByLimit += retained.byLimit + bounded.byLimit;
      await writeArchiveCounters(paths, counters);
    }
    return result;
  });
}

/**
 * Applies the current retention to the stored archive while recording is on (status, show and
 * export call it, so a shortened retention is honored at once). While recording is off the archive
 * is left exactly as it is: disabling never removes anything; only `clear` and `delete` do.
 */
export async function pruneTaskEvents(paths: TaskEventPaths, now: () => Date): Promise<{ byRetention: number; byLimit: number }> {
  const read = await readTaskEventPreference(paths);
  if (read.kind !== "loaded" || !read.preference.enabled) return { byRetention: 0, byLimit: 0 };
  return withTaskEventsLock(paths, async () => {
    const current = await readTaskEventPreference(paths);
    if (current.kind !== "loaded" || !current.preference.enabled) return { byRetention: 0, byLimit: 0 };
    const archive = await readTaskEvents(paths);
    const { kept, byRetention, byLimit } = applyRetention(archive.events, current.preference, now().getTime());
    if (byRetention + byLimit === 0) return { byRetention, byLimit };
    await writeTaskEvents(paths, kept);
    const counters = await readArchiveCounters(paths);
    counters.removedByRetention += byRetention;
    counters.removedByLimit += byLimit;
    await writeArchiveCounters(paths, counters);
    return { byRetention, byLimit };
  });
}

/** Deletes the archive and its counters; the preference is unchanged. Call it holding the lock. */
export async function clearTaskEvents(paths: TaskEventPaths): Promise<void> {
  await Promise.all([rm(paths.archive, { force: true }), rm(paths.counters, { force: true }), rm(join(paths.directory, "corrections.jsonl"), { force: true })]);
}

// Corrections and deletions (row 1510): the user corrects an archived outcome or its workflow, or
// deletes events. A correction never rewrites the archived event; it is kept beside it and applied
// when the archive is analyzed or exported, so both the original and the correction stay visible.

export const CORRECTABLE_WORKFLOWS = ["code-change", "research", "command", "review", "conversation", "external-agent"] as const;

export const taskEventCorrectionSchema = z
  .object({
    v: z.literal(1),
    eventId: z.string().regex(HEX(32)),
    outcome: z.enum(OUTCOME_KINDS).optional(),
    workflow: z.enum(CORRECTABLE_WORKFLOWS).optional(),
    at: isoTime,
  })
  .strict()
  .refine((value) => value.outcome !== undefined || value.workflow !== undefined, "a correction changes something");
export type TaskEventCorrection = z.infer<typeof taskEventCorrectionSchema>;

export function correctionsPath(paths: TaskEventPaths): string {
  return join(paths.directory, "corrections.jsonl");
}

export async function readTaskEventCorrections(paths: TaskEventPaths): Promise<TaskEventCorrection[]> {
  let text: string;
  try {
    text = await readFile(correctionsPath(paths), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const corrections: TaskEventCorrection[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      corrections.push(taskEventCorrectionSchema.parse(JSON.parse(line)));
    } catch {
      // An invalid line is ignored, like an invalid archive line.
    }
  }
  return corrections;
}

async function writeCorrections(paths: TaskEventPaths, corrections: readonly TaskEventCorrection[]): Promise<void> {
  if (corrections.length === 0) {
    await rm(correctionsPath(paths), { force: true });
    return;
  }
  await atomicWritePrivateTextFile(correctionsPath(paths), `${corrections.map((value) => JSON.stringify(value)).join("\n")}\n`);
}

/** Records a correction of an archived outcome event. Holds the lock. */
export async function correctTaskEvent(
  paths: TaskEventPaths,
  correction: Omit<TaskEventCorrection, "v">,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  return withTaskEventsLock(paths, async () => {
    const { events } = await readTaskEvents(paths);
    const event = events.find((candidate) => candidate.id === correction.eventId);
    if (!event) return { ok: false, reason: `No archived event has the id ${correction.eventId}.` };
    if (event.kind === "started") return { ok: false, reason: "Only outcome events (completed, failed, cancelled) can be corrected." };
    // One correction per event: a later correction merges into the earlier one, and corrections of
    // events that retention or deletion removed are dropped, so the file stays within the archive bound.
    const ids = new Set(events.map((candidate) => candidate.id));
    const corrections = (await readTaskEventCorrections(paths)).filter((value) => ids.has(value.eventId));
    const previous = corrections.find((value) => value.eventId === correction.eventId);
    const merged = taskEventCorrectionSchema.parse({ v: 1, ...previous, ...Object.fromEntries(Object.entries(correction).filter(([, value]) => value !== undefined)) });
    await writeCorrections(paths, [...corrections.filter((value) => value.eventId !== correction.eventId), merged]);
    return { ok: true };
  });
}

/**
 * Deletes archived events selected by event id, turn reference or task reference, with their
 * corrections. Works whether archiving is on or off. Holds the lock; returns how many were deleted.
 */
export async function deleteTaskEvents(paths: TaskEventPaths, selector: string): Promise<number> {
  return withTaskEventsLock(paths, async () => {
    const { events } = await readTaskEvents(paths);
    const matches = (event: TaskEvent) => event.id === selector || event.turn === selector || event.task === selector;
    const removed = events.filter(matches);
    if (removed.length === 0) return 0;
    await writeTaskEvents(paths, events.filter((event) => !matches(event)));
    const removedIds = new Set(removed.map((event) => event.id));
    const corrections = await readTaskEventCorrections(paths);
    await writeCorrections(paths, corrections.filter((value) => !removedIds.has(value.eventId)));
    return removed.length;
  });
}
