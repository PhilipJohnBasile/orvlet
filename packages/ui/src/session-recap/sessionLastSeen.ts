// Per-task "last seen" times (specs/session-recap.md): the last moment a task's conversation was on
// screen in a focused, visible window. One module-level owner backed by localStorage.
const STORAGE_KEY = "orvlet.taskLastSeen.v1";
export const TASK_LAST_SEEN_MAX_ENTRIES = 200;

export interface LastSeenStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const memory = new Map<string, number>();

export function taskLastSeenKey(workspaceKey: string, taskId: string): string {
  return `${workspaceKey}\u0000${taskId}`;
}

export function browserLastSeenStorage(): LastSeenStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function readAll(storage: LastSeenStorage | null): Record<string, number> {
  if (!storage) return {};
  try {
    const parsed = JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const entries = Object.entries(parsed as Record<string, unknown>).filter(
      (entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]),
    );
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

export function readTaskLastSeen(storage: LastSeenStorage | null, workspaceKey: string, taskId: string): number | null {
  const key = taskLastSeenKey(workspaceKey, taskId);
  return memory.get(key) ?? readAll(storage)[key] ?? null;
}

export function writeTaskLastSeen(storage: LastSeenStorage | null, workspaceKey: string, taskId: string, at: number): void {
  const key = taskLastSeenKey(workspaceKey, taskId);
  memory.set(key, at);
  if (!storage) return;
  try {
    const all = readAll(storage);
    all[key] = at;
    const kept = Object.entries(all)
      .sort((left, right) => right[1] - left[1])
      .slice(0, TASK_LAST_SEEN_MAX_ENTRIES);
    storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // The in-memory value stands when storage refuses the write.
  }
}

/** Test seam: forget this window's in-memory values. */
export function resetTaskLastSeenMemoryForTest(): void {
  memory.clear();
}
