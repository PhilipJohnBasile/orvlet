// Earlier tasks a turn drew on (row 1873, specs/past-task-citations.md): the tasks a turn read with
// ReadSessionContext, found with SearchSessions or recalled memory that came from. Pure: reads the
// turn's tool call rows; the current task is never cited.
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";

export type PastTaskCitationKind = "read" | "found" | "memory";

export interface PastTaskCitation {
  taskId: string;
  title?: string;
  kinds: PastTaskCitationKind[];
}

const SESSION_ID = /^sess_[A-Za-z0-9._-]+$/u;
const RECALLED_TASK = /<recalled_memory\b[^>]*?\btask="([^"]+)"/gu;
const MAX_CITATIONS = 24;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
      return asRecord(JSON.parse(trimmed) as unknown);
    } catch {
      return undefined;
    }
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The earlier tasks the turn's rows drew on, in the order they were first used. */
export function collectPastTaskCitations(rows: readonly ConversationRow[], currentTaskId?: string | null): PastTaskCitation[] {
  const byTask = new Map<string, PastTaskCitation>();
  const add = (taskId: unknown, kind: PastTaskCitationKind, title?: unknown): void => {
    if (typeof taskId !== "string" || !SESSION_ID.test(taskId) || taskId === currentTaskId) return;
    if (!byTask.has(taskId) && byTask.size >= MAX_CITATIONS) return;
    const entry = byTask.get(taskId) ?? { taskId, kinds: [] };
    if (!entry.kinds.includes(kind)) entry.kinds.push(kind);
    if (!entry.title && typeof title === "string" && title.trim()) entry.title = title.trim();
    byTask.set(taskId, entry);
  };
  for (const row of rows) {
    // Memories recalled into the turn automatically name the task that wrote each one.
    if (row.kind === "timelineMarker" && row.marker.type === "memoryRecalled") {
      for (const taskId of row.marker.sourceTasks ?? []) add(taskId, "memory");
      continue;
    }
    if (row.kind !== "toolCall" || row.status === "error" || row.status === "cancelled") continue;
    const output = row.output?.text;
    switch (row.toolName) {
      case "SearchSessions": {
        const results = asRecord(output)?.results;
        if (Array.isArray(results)) {
          for (const result of results) {
            const record = asRecord(result);
            if (record) add(record.sessionId, "found", record.title);
          }
        }
        break;
      }
      case "ReadSessionContext": {
        const input = asRecord(row.input);
        const parsed = asRecord(output);
        if (parsed?.status === "success" || (typeof output === "string" && !parsed && output.trim())) {
          add(input?.sessionId ?? parsed?.sessionId, "read", parsed?.title);
        }
        break;
      }
      case "MemoryRecall": {
        if (typeof output === "string") {
          for (const match of output.matchAll(RECALLED_TASK)) add(match[1], "memory");
        }
        break;
      }
      default:
        break;
    }
  }
  return [...byTask.values()];
}
