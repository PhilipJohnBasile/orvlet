// Persisted session phase for cold-start summaries (specs/dots.md, "Terminal status after a
// relaunch"). Stored summaries carry no conversation snapshot; without this file every session was
// listed as completedSuccess after a relaunch, so stopped and failed tasks showed "Finished".
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const PHASE_DIR = "session-phases";
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const PERSISTED_SESSION_PHASES = [
  "running",
  "completedSuccess",
  "completedInterrupted",
  "error",
] as const;
export type PersistedSessionPhase = (typeof PERSISTED_SESSION_PHASES)[number];
export type StoredSummaryPhase = Exclude<PersistedSessionPhase, "running">;

export function isPersistedSessionPhase(value: unknown): value is PersistedSessionPhase {
  return (PERSISTED_SESSION_PHASES as readonly unknown[]).includes(value);
}

function phasePath(root: string, sessionId: string): string | null {
  return SAFE_SESSION_ID.test(sessionId) ? join(root, PHASE_DIR, `${sessionId}.json`) : null;
}

export async function writeStoredSessionPhase(
  root: string,
  sessionId: string,
  phase: PersistedSessionPhase,
): Promise<void> {
  const path = phasePath(root, sessionId);
  if (!path) return;
  await mkdir(join(root, PHASE_DIR), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ version: 1, phase })}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export async function readStoredSessionPhase(
  root: string,
  sessionId: string,
): Promise<PersistedSessionPhase | null> {
  const path = phasePath(root, sessionId);
  if (!path) return null;
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as { version?: unknown; phase?: unknown };
    return parsed.version === 1 && isPersistedSessionPhase(parsed.phase) ? parsed.phase : null;
  } catch {
    return null;
  }
}

/** A stored `running` means the owning agent ended during the turn: the task stopped. */
export function storedSummaryPhase(phase: PersistedSessionPhase | null): StoredSummaryPhase {
  if (phase === null) return "completedSuccess";
  return phase === "running" ? "completedInterrupted" : phase;
}

export async function withStoredSessionPhases<T extends { sessionId: string }>(
  root: string,
  summaries: readonly T[],
): Promise<Array<Omit<T, "phase"> & { phase: StoredSummaryPhase }>> {
  return Promise.all(
    summaries.map(async (summary) => ({
      ...summary,
      phase: storedSummaryPhase(await readStoredSessionPhase(root, summary.sessionId)),
    })),
  );
}

/**
 * Writes a session's phase when it changes. One instance per agent process; writes for one session
 * are serialized so an older phase never lands after a newer one.
 */
export function createSessionPhaseRecorder(
  root: string,
  onError: (error: unknown) => void,
): { record(sessionId: string, phase: string): void } {
  const last = new Map<string, PersistedSessionPhase>();
  const chains = new Map<string, Promise<void>>();
  const enqueue = (sessionId: string, work: () => Promise<void>) => {
    const next = (chains.get(sessionId) ?? Promise.resolve()).then(work).catch(onError);
    chains.set(sessionId, next);
    return next;
  };
  return {
    record(sessionId, phase) {
      if (!isPersistedSessionPhase(phase) || last.get(sessionId) === phase) return;
      last.set(sessionId, phase);
      void enqueue(sessionId, () => writeStoredSessionPhase(root, sessionId, phase));
    },
  };
}
