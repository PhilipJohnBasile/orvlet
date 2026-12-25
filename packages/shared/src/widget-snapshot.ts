/**
 * The snapshot the macOS widgets read (specs/macos-widgets.md, ledger row 1665). Main writes it
 * from what the windows already report for the Dock menu and the menu bar extra (task ids, short
 * titles and their section) plus provider-reported limits from local records. It never contains
 * prompts, transcripts, paths or credentials. The widget makes no network request; it only reads
 * this file from the app group container and opens `orvlet://shortcuts/open-task` links.
 */
import { z } from "zod";
import {
  taskMenuProviderLimitSchema,
  type TaskMenuProviderLimit,
  type WindowTaskMenuSummary,
} from "./desktopNativeEdges.js";
import type { ProviderRateLimitSnapshot } from "./provider-rate-limits.js";

export const WIDGET_SNAPSHOT_VERSION = 1;
export const WIDGET_SNAPSHOT_FILE = "widget-snapshot.json";
export const WIDGET_MAX_TASKS = 6;
export const WIDGET_MAX_LIMITS = 4;

export const widgetTaskSchema = z
  .object({
    taskId: z.string().min(1).max(256).regex(/^[A-Za-z0-9._:-]+$/u),
    title: z.string().min(1).max(80),
    status: z.enum(["waiting", "running", "unread", "recent"]),
    /** Where the task runs, e.g. "This Mac" or a connected host's display name. */
    host: z.string().min(1).max(60),
    link: z.string().startsWith("orvlet://shortcuts/open-task?").max(400),
  })
  .strict();

export const widgetLimitSchema = z
  .object({
    provider: z.string().min(1).max(60),
    label: z.string().min(1).max(60),
    /** 0–100, as the provider reported it; absent when only a reset time is known. */
    remainingPercent: z.number().min(0).max(100).optional(),
    /** ISO time the provider said the limit resets. */
    resetsAt: z.string().datetime().optional(),
  })
  .strict();

export const widgetSnapshotSchema = z
  .object({
    version: z.literal(WIDGET_SNAPSHOT_VERSION),
    generatedAt: z.string().datetime(),
    locked: z.boolean(),
    tasks: z.array(widgetTaskSchema).max(WIDGET_MAX_TASKS),
    limits: z.array(widgetLimitSchema).max(WIDGET_MAX_LIMITS),
  })
  .strict();
export type WidgetSnapshot = z.infer<typeof widgetSnapshotSchema>;
export type WidgetLimit = z.infer<typeof widgetLimitSchema>;

/** The same link the Open Task intent opens (`buildShortcutUrl` form encoding). */
export function widgetOpenTaskLink(taskId: string): string {
  return `orvlet://shortcuts/open-task?${new URLSearchParams({ id: taskId }).toString()}`;
}

/**
 * Builds the snapshot: waiting first, then running, unread and recent, each task once, at most
 * six. While the app is locked no task is listed (the widget then says Orvlet is locked).
 */
export function buildWidgetSnapshot(input: {
  summary: WindowTaskMenuSummary;
  host?: string;
  limits?: readonly WidgetLimit[];
  locked: boolean;
  now: Date;
}): WidgetSnapshot {
  const tasks: WidgetSnapshot["tasks"] = [];
  const seen = new Set<string>();
  if (!input.locked) {
    for (const status of ["waiting", "running", "unread", "recent"] as const) {
      for (const entry of input.summary[status]) {
        if (tasks.length >= WIDGET_MAX_TASKS || seen.has(entry.taskId)) continue;
        const parsed = widgetTaskSchema.safeParse({
          taskId: entry.taskId,
          title: entry.title.trim() || "Untitled task",
          status,
          host: input.host ?? "This Mac",
          link: widgetOpenTaskLink(entry.taskId),
        });
        if (!parsed.success) continue;
        seen.add(entry.taskId);
        tasks.push(parsed.data);
      }
    }
  }
  const limits = (input.limits ?? []).flatMap((limit) => {
    const parsed = widgetLimitSchema.safeParse(limit);
    return parsed.success ? [parsed.data] : [];
  });
  return widgetSnapshotSchema.parse({
    version: WIDGET_SNAPSHOT_VERSION,
    generatedAt: input.now.toISOString(),
    locked: input.locked,
    tasks,
    limits: limits.slice(0, WIDGET_MAX_LIMITS),
  });
}

/**
 * The widget limits a window reports from its Host's local rate-limit records (specs/macos-widgets.md,
 * "Provider limits"): per provider snapshot, the most constrained window that has a reported
 * remaining fraction (lowest remaining / limit) or, failing that, the first with a reset time.
 * Nothing is estimated: a window without `remaining`+`limit` contributes no percentage. Only
 * provider ids, window names, numbers and times; no credential reference is copied.
 */
export function providerLimitsFromRateLimits(
  snapshots: readonly ProviderRateLimitSnapshot[],
): TaskMenuProviderLimit[] {
  const out: TaskMenuProviderLimit[] = [];
  for (const snapshot of snapshots) {
    const observedAt = new Date(snapshot.observedAt);
    if (Number.isNaN(observedAt.getTime())) continue;
    const measured = snapshot.windows
      .filter((window) => window.limit !== undefined && window.limit > 0 && window.remaining !== undefined)
      .map((window) => ({ window, fraction: Math.min(1, window.remaining! / window.limit!) }))
      .sort((left, right) => left.fraction - right.fraction);
    const pick = measured[0]?.window ?? snapshot.windows.find((window) => window.resetAt);
    if (!pick) continue;
    const resetAt = pick.resetAt ? new Date(pick.resetAt) : undefined;
    const parsed = taskMenuProviderLimitSchema.safeParse({
      provider: snapshot.providerId.slice(0, 60),
      label: pick.name.slice(0, 60),
      ...(measured[0] ? { remainingPercent: Math.round(measured[0].fraction * 1000) / 10 } : {}),
      ...(resetAt && !Number.isNaN(resetAt.getTime()) ? { resetsAt: resetAt.toISOString() } : {}),
      observedAt: observedAt.toISOString(),
    });
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

/**
 * Main's merge of every window's reported limits into the widget list: the newest report per
 * provider and label, most constrained first (lowest remaining percent; reset-only limits after),
 * at most four.
 */
export function mergeWidgetLimits(reports: ReadonlyArray<readonly TaskMenuProviderLimit[] | undefined>): WidgetLimit[] {
  const newest = new Map<string, TaskMenuProviderLimit>();
  for (const report of reports) {
    for (const limit of report ?? []) {
      const key = `${limit.provider}\u0000${limit.label}`;
      const current = newest.get(key);
      if (!current || current.observedAt < limit.observedAt) newest.set(key, limit);
    }
  }
  return [...newest.values()]
    .sort(
      (left, right) =>
        (left.remainingPercent ?? 101) - (right.remainingPercent ?? 101) ||
        left.provider.localeCompare(right.provider) ||
        left.label.localeCompare(right.label),
    )
    .slice(0, WIDGET_MAX_LIMITS)
    .map(({ observedAt: _observedAt, ...limit }) => limit);
}

/** App group identifiers look like `<TEAMID>.<reverse-dns>` or `group.<reverse-dns>`. */
export function isValidWidgetAppGroup(value: string): boolean {
  return /^(?:[A-Z0-9]{10}\.|group\.)[A-Za-z0-9.-]{3,120}$/u.test(value);
}
