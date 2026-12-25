/**
 * Companion pet overlay (specs/companion-pet-overlay.md): a small always-on-top window whose pet
 * shows what Orvlet's agents are doing across all main windows. Pure: the reports windows send,
 * how Main combines them, and what the overlay shows.
 */
import { z } from "zod";

export const COMPANION_PETS = ["orb", "cat", "robot", "custom"] as const;
export type CompanionPet = (typeof COMPANION_PETS)[number];

export function isCompanionPet(value: unknown): value is CompanionPet {
  return typeof value === "string" && (COMPANION_PETS as readonly string[]).includes(value);
}

export const COMPANION_PET_LABELS: Record<CompanionPet, string> = {
  orb: "Orb",
  cat: "Cat",
  robot: "Robot",
  custom: "Custom image",
};

export type CompanionMood = "idle" | "working" | "waiting" | "error";

/** A failed task keeps the pet in the error mood for this long after its last activity. */
export const COMPANION_FAILED_WINDOW_MS = 15 * 60 * 1000;
export const COMPANION_CUSTOM_MAX_BYTES = 5 * 1024 * 1024;
const TITLE_MAX = 120;
const REPLY_MAX = 200;
export const COMPANION_QUICK_CHAT_MAX_CHARS = 4_000;
/** A reply is shown in the bubble for this long after the task's last activity. */
export const COMPANION_REPLY_WINDOW_MS = 30 * 60 * 1000;

export const companionFocusSchema = z.strictObject({
  taskId: z.string().min(1).max(200),
  workspacePath: z.string().min(1).max(4096),
  workspaceIdentity: z.string().max(4096).optional(),
  title: z.string().max(TITLE_MAX),
  status: z.enum(["needs-you", "running"]),
});
export type CompanionFocus = z.infer<typeof companionFocusSchema>;

/** The latest reply of the most recently active task (quick chat bubble). */
export const companionReplySchema = z.strictObject({
  taskId: z.string().min(1).max(200),
  title: z.string().max(TITLE_MAX),
  text: z.string().max(REPLY_MAX),
  at: z.number().int().min(0),
});
export type CompanionReply = z.infer<typeof companionReplySchema>;

/** Overlay → Main: a message for the task whose recent reply is currently displayed. */
export const companionQuickChatRequestSchema = z.strictObject({
  taskId: z.string().min(1).max(200),
  replyAt: z.number().int().min(0),
  text: z.string().trim().min(1).max(COMPANION_QUICK_CHAT_MAX_CHARS),
});
export type CompanionQuickChatRequest = z.infer<typeof companionQuickChatRequestSchema>;

/** Main → overlay: accepted by the task, opened for manual follow-up, or refused. */
export const companionQuickChatResultSchema = z.enum([
  "sent",
  "task-opened",
  "no-reply",
  "stale",
  "failed",
]);
export type CompanionQuickChatResult = z.infer<typeof companionQuickChatResultSchema>;

/** What one main window reports: its task counts and the task the pet should open. */
export const companionReportSchema = z.strictObject({
  running: z.number().int().min(0).max(10_000),
  needsYou: z.number().int().min(0).max(10_000),
  failed: z.number().int().min(0).max(10_000),
  focus: companionFocusSchema.optional(),
  reply: companionReplySchema.optional(),
  at: z.number().int().min(0),
});
export type CompanionReport = z.infer<typeof companionReportSchema>;

export interface CompanionTaskLike {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  title: string;
  status: "approval" | "question" | "running" | "failed" | "stopped" | "done";
  lastActivityAt: number;
  lastReply?: string;
}

/** A window's report from its task list. Pure. */
export function buildCompanionReport(tasks: readonly CompanionTaskLike[], now: number): CompanionReport {
  let running = 0;
  let needsYou = 0;
  let failed = 0;
  let focus: CompanionFocus | undefined;
  let focusAt = -1;
  let focusRank = 0;
  let reply: CompanionReply | undefined;
  for (const task of tasks) {
    const text = task.lastReply?.trim();
    if (text && now - task.lastActivityAt <= COMPANION_REPLY_WINDOW_MS && (!reply || task.lastActivityAt > reply.at)) {
      reply = { taskId: task.taskId, title: task.title.slice(0, TITLE_MAX), text: text.slice(0, REPLY_MAX), at: task.lastActivityAt };
    }
    const rank = task.status === "approval" || task.status === "question" ? 2 : task.status === "running" ? 1 : 0;
    if (rank === 2) needsYou += 1;
    else if (rank === 1) running += 1;
    else if (task.status === "failed" && now - task.lastActivityAt <= COMPANION_FAILED_WINDOW_MS) failed += 1;
    if (rank > 0 && (rank > focusRank || (rank === focusRank && task.lastActivityAt > focusAt))) {
      focusRank = rank;
      focusAt = task.lastActivityAt;
      focus = {
        taskId: task.taskId,
        workspacePath: task.workspacePath,
        ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
        title: task.title.slice(0, TITLE_MAX),
        status: rank === 2 ? "needs-you" : "running",
      };
    }
  }
  return { running, needsYou, failed, ...(focus ? { focus } : {}), ...(reply ? { reply } : {}), at: now };
}

export interface CompanionSummary {
  mood: CompanionMood;
  running: number;
  needsYou: number;
  failed: number;
  focus?: CompanionFocus;
  /** The window that reported `focus`. */
  focusWindowId?: number;
  /** The newest reply of any window, and the window that reported it. */
  reply?: CompanionReply;
  replyWindowId?: number;
}

/** Combines the latest report of every main window. Needs-you wins over running. Pure. */
export function combineCompanionReports(reports: ReadonlyMap<number, CompanionReport>): CompanionSummary {
  let running = 0;
  let needsYou = 0;
  let failed = 0;
  let focus: CompanionFocus | undefined;
  let focusWindowId: number | undefined;
  let reply: CompanionReply | undefined;
  let replyWindowId: number | undefined;
  for (const [windowId, report] of reports) {
    if (report.reply && (!reply || report.reply.at > reply.at)) {
      reply = report.reply;
      replyWindowId = windowId;
    }
    running += report.running;
    needsYou += report.needsYou;
    failed += report.failed;
    if (!report.focus) continue;
    const better =
      !focus ||
      (report.focus.status === "needs-you" && focus.status !== "needs-you");
    if (better) {
      focus = report.focus;
      focusWindowId = windowId;
    }
  }
  const mood: CompanionMood = needsYou > 0 ? "waiting" : running > 0 ? "working" : failed > 0 ? "error" : "idle";
  return {
    mood,
    running,
    needsYou,
    failed,
    ...(focus ? { focus } : {}),
    ...(focusWindowId !== undefined ? { focusWindowId } : {}),
    ...(reply ? { reply } : {}),
    ...(replyWindowId !== undefined ? { replyWindowId } : {}),
  };
}

/** The sentence under the pet. Pure. */
export function describeCompanion(summary: CompanionSummary): string {
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  if (summary.mood === "waiting") {
    return summary.focus ? `Needs you: ${summary.focus.title || "a task"}` : `${plural(summary.needsYou, "task")} need you`;
  }
  if (summary.mood === "working") {
    return summary.running === 1 && summary.focus
      ? `Working: ${summary.focus.title || "a task"}`
      : `${plural(summary.running, "task")} running`;
  }
  if (summary.mood === "error") return `${plural(summary.failed, "task")} failed recently`;
  return "All quiet";
}

export const companionPetStateSchema = z.strictObject({
  pet: z.enum(COMPANION_PETS),
  mood: z.enum(["idle", "working", "waiting", "error"]),
  label: z.string(),
  canOpen: z.boolean(),
  /** PNG data URL of the custom pet, only for `custom`. */
  customImage: z.string().optional(),
  /** The quick chat bubble: the latest reply and its task title. */
  reply: z.strictObject({ title: z.string(), text: z.string() }).optional(),
  replyTaskId: z.string().min(1).max(200).optional(),
  replyAt: z.number().int().min(0).optional(),
});
export type CompanionPetState = z.infer<typeof companionPetStateSchema>;
