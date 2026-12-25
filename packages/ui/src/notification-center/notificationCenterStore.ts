// The window's notification center (specs/notification-center.md): a presentation log of the task
// notifications this renderer raised. It holds only what was shown and task ids; task state stays
// with the Local Host and the sessions indexes.
import { create } from "zustand";
import type { TaskNotificationPayload } from "@orvlet/shared";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  attentionEventForNotificationStatus,
  type NotificationPreferences,
} from "@orvlet/shared/notification-preferences";

export const NOTIFICATION_CENTER_MAX_ENTRIES = 100;
export const NOTIFICATION_CENTER_DUPLICATE_WINDOW_MS = 5_000;

export type NotificationCenterKind = Extract<
  TaskNotificationPayload["status"],
  "completed" | "failed" | "permission_request" | "elicitation_request"
>;
export type NotificationCenterSource = "task" | "pullRequestWatch";

export interface NotificationCenterEntry {
  id: string;
  taskId: string;
  kind: NotificationCenterKind;
  source: NotificationCenterSource;
  title: string;
  body: string;
  createdAt: number;
  read: boolean;
  requestId?: string;
}

export interface NotificationCenterFilters {
  /** The master Task notifications switch. */
  enabled: boolean;
  levels: NotificationPreferences["levels"];
}

interface NotificationCenterState {
  entries: NotificationCenterEntry[];
  filters: NotificationCenterFilters;
  open: boolean;
  record(
    payload: TaskNotificationPayload,
    options: { source: NotificationCenterSource; now?: number },
  ): NotificationCenterEntry | null;
  setFilters(filters: NotificationCenterFilters): void;
  markRead(id: string): void;
  markAllRead(): void;
  clear(): void;
  setOpen(open: boolean): void;
  toggleOpen(): void;
}

const KINDS = new Set<string>(["completed", "failed", "permission_request", "elicitation_request"]);
let nextId = 1;

/** Whether a notification of this status is listed under the current settings. */
export function shouldRecordNotification(
  status: TaskNotificationPayload["status"],
  filters: NotificationCenterFilters,
): status is NotificationCenterKind {
  if (!filters.enabled || !KINDS.has(status)) return false;
  const event = attentionEventForNotificationStatus(status);
  return event === null || filters.levels[event] !== "never";
}

function isDuplicate(
  entries: readonly NotificationCenterEntry[],
  candidate: Pick<NotificationCenterEntry, "taskId" | "kind" | "title" | "requestId" | "createdAt">,
): boolean {
  return entries.some((entry) =>
    candidate.requestId
      ? entry.requestId === candidate.requestId && entry.kind === candidate.kind
      : entry.taskId === candidate.taskId &&
        entry.kind === candidate.kind &&
        entry.title === candidate.title &&
        Math.abs(candidate.createdAt - entry.createdAt) < NOTIFICATION_CENTER_DUPLICATE_WINDOW_MS,
  );
}

export const useNotificationCenterStore = create<NotificationCenterState>((set, get) => ({
  entries: [],
  filters: { enabled: true, levels: { ...DEFAULT_NOTIFICATION_PREFERENCES.levels } },
  open: false,
  record: (payload, options) => {
    const { filters, entries } = get();
    if (!shouldRecordNotification(payload.status, filters)) return null;
    const createdAt = options.now ?? Date.now();
    const candidate = {
      taskId: payload.taskId,
      kind: payload.status,
      title: payload.title,
      createdAt,
      ...(payload.requestId ? { requestId: payload.requestId } : {}),
    };
    if (isDuplicate(entries, candidate)) return null;
    const entry: NotificationCenterEntry = {
      ...candidate,
      id: `notification-${nextId++}`,
      source: options.source,
      body: payload.body,
      read: false,
    };
    set({ entries: [entry, ...entries].slice(0, NOTIFICATION_CENTER_MAX_ENTRIES) });
    return entry;
  },
  setFilters: (filters) => set({ filters }),
  markRead: (id) =>
    set((state) => ({
      entries: state.entries.map((entry) => (entry.id === id && !entry.read ? { ...entry, read: true } : entry)),
    })),
  markAllRead: () =>
    set((state) => ({
      entries: state.entries.map((entry) => (entry.read ? entry : { ...entry, read: true })),
    })),
  clear: () => set({ entries: [] }),
  setOpen: (open) => set({ open }),
  toggleOpen: () => set((state) => ({ open: !state.open })),
}));

export function countUnreadNotifications(entries: readonly NotificationCenterEntry[]): number {
  return entries.reduce((count, entry) => count + (entry.read ? 0 : 1), 0);
}

export function formatUnreadBadge(count: number): string {
  return count > 99 ? "99+" : String(count);
}
