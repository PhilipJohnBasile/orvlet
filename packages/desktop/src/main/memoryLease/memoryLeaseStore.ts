// Local persistence of the unified-memory lease broker (specs/unified-memory-lease-broker.md,
// "Restart, failure and visibility"): enrollments, settings and the leases to re-attach after a
// Main restart in `state.json`, and the redacted event log in `events.jsonl` with gap-free sequence
// numbers. Everything stays under Orvlet's local state; nothing is uploaded. All I/O is async.
import { appendFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  DEFAULT_MEMORY_LEASE_SETTINGS,
  memoryLeaseEnrollmentSchema,
  memoryLeaseEventSchema,
  memoryLeasePrioritySchema,
  memoryLeaseSettingsSchema,
  type MemoryLeaseEnrollment,
  type MemoryLeaseEvent,
  type MemoryLeaseSettings,
} from "@orvlet/shared/memory-lease-broker";

const EVENT_LOG_ROTATE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT = 256;

export const persistedLeaseSchema = z.strictObject({
  id: z.string().uuid(),
  engineId: z.string().max(64),
  model: z.string().max(2048),
  priority: memoryLeasePrioritySchema,
  sizeBytes: z.number().int().nonnegative(),
  sizeSource: z.enum(["measured", "engine-claim", "estimate", "requested"]),
  grantedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative().optional(),
  label: z.string().max(80).optional(),
  process: z.strictObject({ pid: z.number().int().positive(), startTime: z.string().max(64), name: z.string().max(128).optional() }).optional(),
  holdProcess: z.strictObject({ pid: z.number().int().positive(), startTime: z.string().max(64) }).optional(),
});
export type PersistedLease = z.infer<typeof persistedLeaseSchema>;

const stateFileSchema = z.strictObject({
  version: z.literal(1),
  settings: memoryLeaseSettingsSchema,
  enrollments: z.array(memoryLeaseEnrollmentSchema).max(32),
  leases: z.array(persistedLeaseSchema).max(64),
});
export type MemoryLeaseStateFile = z.infer<typeof stateFileSchema>;

export interface MemoryLeaseStore {
  load(): Promise<{ settings: MemoryLeaseSettings; enrollments: MemoryLeaseEnrollment[]; leases: PersistedLease[] }>;
  save(state: { settings: MemoryLeaseSettings; enrollments: readonly MemoryLeaseEnrollment[]; leases: readonly PersistedLease[] }): Promise<void>;
}

export interface MemoryLeaseEventLog {
  /** Assigns the next sequence number, writes the line and returns the event. Never throws. */
  append(event: Omit<MemoryLeaseEvent, "seq" | "at"> & { at?: number }): Promise<MemoryLeaseEvent>;
  recent(): readonly MemoryLeaseEvent[];
}

export function createMemoryLeaseStore(directory: string): MemoryLeaseStore {
  const file = join(directory, "state.json");
  let writing: Promise<void> = Promise.resolve();
  return {
    async load() {
      try {
        const parsed = stateFileSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
        if (parsed.success) {
          return {
            settings: { ...DEFAULT_MEMORY_LEASE_SETTINGS, ...parsed.data.settings },
            enrollments: parsed.data.enrollments,
            leases: parsed.data.leases,
          };
        }
      } catch {
        /* No state yet, or unreadable: start empty (the file is rewritten on the next change). */
      }
      return { settings: { ...DEFAULT_MEMORY_LEASE_SETTINGS }, enrollments: [], leases: [] };
    },
    save(state) {
      const body: MemoryLeaseStateFile = {
        version: 1,
        settings: state.settings,
        enrollments: [...state.enrollments],
        leases: [...state.leases],
      };
      // Writes are serialized and atomic (temporary file, then rename).
      writing = writing.then(async () => {
        await mkdir(directory, { recursive: true });
        const temporary = `${file}.${process.pid}.tmp`;
        await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
        await rename(temporary, file);
      }).catch(() => undefined);
      return writing;
    },
  };
}

/** Redaction: short plain strings only; anything that looks like a credential or a URL query is cut. */
export function redactLeaseText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const cleaned = value
    .replace(/(bearer|token|key|password|secret)[=: ]+\S+/giu, "$1=[redacted]")
    .replace(/\?\S*/gu, "")
    .replace(/[\r\n\t]+/gu, " ");
  return cleaned.length > MAX_TEXT ? `${cleaned.slice(0, MAX_TEXT - 1)}…` : cleaned;
}

export async function readLastSequence(file: string): Promise<number> {
  try {
    const text = await readFile(file, "utf8");
    const lines = text.trimEnd().split("\n");
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        const seq = (JSON.parse(lines[index]!) as { seq?: unknown }).seq;
        if (typeof seq === "number" && Number.isInteger(seq)) return seq;
      } catch {
        /* A torn last line: look at the one before. */
      }
    }
  } catch {
    /* No log yet. */
  }
  return 0;
}

export async function createMemoryLeaseEventLog(directory: string, options: { now?: () => number; keep?: number } = {}): Promise<MemoryLeaseEventLog> {
  const file = join(directory, "events.jsonl");
  const rotated = join(directory, "events.1.jsonl");
  const now = options.now ?? Date.now;
  const keep = options.keep ?? 100;
  // The sequence continues across restarts and rotation, so it stays gap-free.
  let seq = Math.max(await readLastSequence(file), await readLastSequence(rotated));
  const recent: MemoryLeaseEvent[] = await readFile(file, "utf8").then(
    (text) =>
      text
        .trimEnd()
        .split("\n")
        .slice(-keep)
        .flatMap((line) => {
          try {
            const parsed = memoryLeaseEventSchema.safeParse(JSON.parse(line));
            return parsed.success ? [parsed.data] : [];
          } catch {
            return [];
          }
        }),
    () => [],
  );
  let writing: Promise<void> = Promise.resolve();
  return {
    async append(input) {
      seq += 1;
      const candidate = {
        ...input,
        seq,
        at: input.at ?? now(),
        ...(input.reason !== undefined ? { reason: redactLeaseText(input.reason) } : {}),
        ...(input.model !== undefined ? { model: redactLeaseText(input.model) } : {}),
        ...(input.processName !== undefined ? { processName: input.processName.slice(0, 128) } : {}),
      };
      const parsed = memoryLeaseEventSchema.safeParse(candidate);
      const event: MemoryLeaseEvent = parsed.success ? parsed.data : { seq, at: candidate.at, type: input.type, reason: "event could not be recorded in full" };
      recent.push(event);
      if (recent.length > keep) recent.splice(0, recent.length - keep);
      writing = writing.then(async () => {
        await mkdir(directory, { recursive: true });
        const size = await stat(file).then((info) => info.size, () => 0);
        if (size > EVENT_LOG_ROTATE_BYTES) await rename(file, rotated).catch(() => undefined);
        await appendFile(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
      }).catch(() => undefined);
      await writing;
      return event;
    },
    recent: () => recent,
  };
}
