// Dock menu and menu bar extra templates (specs/native-desktop-edges.md, sections 5 and 6).
// Pure: every side effect is an injected callback, so templates are unit tested without Electron.
import type { MenuItemConstructorOptions } from "electron";
import {
  ENGINE_MONITOR_LABEL,
  LOAD_MODEL_LABEL,
  LOCAL_MODELS_SETTINGS_LABEL,
  PAUSE_ALL_DOWNLOADS_LABEL,
  RECENT_LOG_LABEL,
  type EngineMenuSection,
} from "./desktopEngineMenu.js";
import {
  desktopMenuMessageIds,
  type DesktopMenuMessageId,
  type TaskMenuEntry,
  type WindowTaskMenuSummary,
} from "@orvlet/shared";

type Item = MenuItemConstructorOptions;
type Label = (id: DesktopMenuMessageId) => string;

const separator: Item = { type: "separator" };

function joinGroups(groups: Item[][]): Item[] {
  const nonEmpty = groups.filter((group) => group.length > 0);
  return nonEmpty.flatMap((group, index) => (index === 0 ? group : [separator, ...group]));
}

export interface TaskMenuTarget extends TaskMenuEntry {
  windowId: number;
}

export interface MergedTaskMenuSummary {
  waiting: TaskMenuTarget[];
  running: TaskMenuTarget[];
  unread: TaskMenuTarget[];
  recent: TaskMenuTarget[];
}

export const TASK_MENU_SECTION_LIMIT = 5;

/**
 * Merges the per-window summaries in window order. A task appears once per section; `seen`
 * sections are consulted so a task is shown only in its highest-priority section.
 */
export function mergeWindowTaskMenuSummaries(
  windows: ReadonlyArray<{ windowId: number; summary: WindowTaskMenuSummary }>,
): MergedTaskMenuSummary {
  const merged: MergedTaskMenuSummary = { waiting: [], running: [], unread: [], recent: [] };
  for (const section of ["waiting", "running", "unread", "recent"] as const) {
    const seen = new Set<string>();
    for (const { windowId, summary } of windows) {
      for (const entry of summary[section]) {
        if (seen.has(entry.taskId)) continue;
        seen.add(entry.taskId);
        merged[section].push({ ...entry, windowId });
      }
    }
  }
  return merged;
}

function takeUnique(
  entries: readonly TaskMenuTarget[],
  exclude: Set<string>,
  limit: number,
): TaskMenuTarget[] {
  const picked: TaskMenuTarget[] = [];
  for (const entry of entries) {
    if (picked.length >= limit) break;
    if (exclude.has(entry.taskId)) continue;
    exclude.add(entry.taskId);
    picked.push(entry);
  }
  return picked;
}

function taskSection(
  title: string,
  entries: readonly TaskMenuTarget[],
  openTask: (target: TaskMenuTarget) => void,
): Item[] {
  if (entries.length === 0) return [];
  return [
    { label: title, enabled: false },
    ...entries.map((entry): Item => ({ label: entry.title, click: () => openTask(entry) })),
  ];
}

function waitingTaskSection(
  baseTitle: string,
  entries: readonly TaskMenuTarget[],
  totalCount: number,
  openTask: (target: TaskMenuTarget) => void,
  openApp?: () => void,
): Item[] {
  if (entries.length === 0) return [];
  const overflow = Math.max(0, totalCount - entries.length);
  return [
    { label: `${baseTitle} (${totalCount})`, enabled: false },
    // Clicking a waiting task focuses its window and opens that exact task so the user reviews and
    // approves safely; native menus never bypass or auto-approve tool permissions.
    ...entries.map((entry): Item => ({ label: entry.title, click: () => openTask(entry) })),
    ...(overflow > 0 && openApp
      ? [{ label: `+${overflow} more waiting in Orvlet…`, click: openApp }]
      : []),
  ];
}

/** The menu bar extra's and Dock menu's Quick Entry item (specs/native-desktop-edges.md). */
export const QUICK_ENTRY_MENU_LABEL = "Quick Entry…";
export const START_MEETING_TRANSCRIPT_LABEL = "Start meeting transcript…";
export const STOP_MEETING_TRANSCRIPT_LABEL = "Stop meeting transcript";

/** Dock menu (section 6): New Task (+ Quick Entry…), waiting (with count), recent tasks, and resident engine unload. */
export function buildDockMenuTemplate(input: {
  label: Label;
  summary: MergedTaskMenuSummary;
  newTask: () => void;
  openTask: (target: TaskMenuTarget) => void;
  openApp?: () => void;
  /** Shows the Quick Entry panel; present only while Quick Entry is on. */
  quickEntry?: () => void;
  /** Local Orvlet Engine quick unload; shown only when a model is resident in memory. */
  engine?: Pick<EngineMenuSection, "available" | "modelLoaded" | "status" | "unload">;
}): Item[] {
  const used = new Set<string>();
  const waiting = takeUnique(input.summary.waiting, used, TASK_MENU_SECTION_LIMIT);
  const recent = takeUnique(input.summary.recent, used, TASK_MENU_SECTION_LIMIT);
  const engineItems: Item[] =
    input.engine?.available && input.engine.modelLoaded
      ? [
          { label: input.engine.status, enabled: false },
          { label: input.label(desktopMenuMessageIds.menuBarEngineUnload), click: input.engine.unload },
        ]
      : [];
  return joinGroups([
    [
      { label: input.label(desktopMenuMessageIds.taskMenuNewTask), click: input.newTask },
      ...(input.quickEntry ? [{ label: QUICK_ENTRY_MENU_LABEL, click: input.quickEntry }] : []),
    ],
    waitingTaskSection(
      input.label(desktopMenuMessageIds.taskMenuWaiting),
      waiting,
      input.summary.waiting.length,
      input.openTask,
      input.openApp,
    ),
    taskSection(input.label(desktopMenuMessageIds.taskMenuRecent), recent, input.openTask),
    engineItems,
  ]);
}

/** Menu bar extra (section 5): waiting, running, unread; the engine; then New Task, Open Orvlet, Quit. */
export function buildMenuBarTemplate(input: {
  label: Label;
  summary: MergedTaskMenuSummary;
  newTask: () => void;
  openApp: () => void;
  quit: () => void;
  openTask: (target: TaskMenuTarget) => void;
  engine?: EngineMenuSection;
  /** Shows the Quick Entry panel; present only while Quick Entry is on. */
  quickEntry?: () => void;
  meetingTranscript?: { active: boolean; start: () => void; stop: () => void };
}): Item[] {
  const used = new Set<string>();
  const waiting = takeUnique(input.summary.waiting, used, TASK_MENU_SECTION_LIMIT);
  const running = takeUnique(input.summary.running, used, TASK_MENU_SECTION_LIMIT);
  const unread = takeUnique(input.summary.unread, used, TASK_MENU_SECTION_LIMIT);
  const tasks = joinGroups([
    waitingTaskSection(
      input.label(desktopMenuMessageIds.taskMenuWaiting),
      waiting,
      input.summary.waiting.length,
      input.openTask,
      input.openApp,
    ),
    taskSection(input.label(desktopMenuMessageIds.taskMenuRunning), running, input.openTask),
    taskSection(input.label(desktopMenuMessageIds.taskMenuUnread), unread, input.openTask),
  ]);
  const engine = input.engine;
  const engineItems: Item[] = engine
    ? [
        { label: engine.status, enabled: false },
        ...(engine.downloads ?? []).map((line) => ({ label: line, enabled: false })),
        ...(engine.pauseDownloads && (engine.downloads?.length ?? 0) > 0
          ? [{ label: PAUSE_ALL_DOWNLOADS_LABEL, click: engine.pauseDownloads }]
          : []),
        ...(engine.available && engine.modelLoaded
          ? [{ label: input.label(desktopMenuMessageIds.menuBarEngineUnload), click: engine.unload }]
          : []),
        ...(engine.available
          ? [
              engine.running
                ? { label: input.label(desktopMenuMessageIds.menuBarEngineStop), click: engine.stop }
                : { label: input.label(desktopMenuMessageIds.menuBarEngineStart), click: engine.start },
            ]
          : []),
        ...(engine.running && engine.memoryLine ? [{ label: engine.memoryLine, enabled: false }] : []),
        ...(engine.running && engine.load && (engine.models?.length ?? 0) > 0
          ? [
              {
                label: LOAD_MODEL_LABEL,
                submenu: (engine.models ?? []).map((model) => ({
                  label: model.label,
                  type: "checkbox" as const,
                  checked: model.loaded,
                  // Choosing the loaded model again does nothing.
                  ...(model.loaded ? {} : { click: () => engine.load?.(model.id) }),
                })),
              },
            ]
          : []),
        ...(engine.running && (engine.logLines?.length ?? 0) > 0
          ? [{ label: RECENT_LOG_LABEL, submenu: (engine.logLines ?? []).map((line) => ({ label: line, enabled: false })) }]
          : []),
        ...(engine.available && engine.openMonitor ? [{ label: ENGINE_MONITOR_LABEL, click: engine.openMonitor }] : []),
        ...(engine.available && engine.openSettings ? [{ label: LOCAL_MODELS_SETTINGS_LABEL, click: engine.openSettings }] : []),
      ]
    : [];
  return joinGroups([
    tasks.length > 0
      ? tasks
      : [{ label: input.label(desktopMenuMessageIds.taskMenuNoActiveTasks), enabled: false }],
    engineItems,
    input.meetingTranscript
      ? [{
          label: input.meetingTranscript.active ? STOP_MEETING_TRANSCRIPT_LABEL : START_MEETING_TRANSCRIPT_LABEL,
          click: input.meetingTranscript.active ? input.meetingTranscript.stop : input.meetingTranscript.start,
        }]
      : [],
    [
      { label: input.label(desktopMenuMessageIds.taskMenuNewTask), click: input.newTask },
      ...(input.quickEntry ? [{ label: QUICK_ENTRY_MENU_LABEL, click: input.quickEntry }] : []),
      { label: input.label(desktopMenuMessageIds.menuBarOpenOrvlet), click: input.openApp },
    ],
    [{ label: input.label(desktopMenuMessageIds.menuBarQuit), click: input.quit }],
  ]);
}

/**
 * Text shown next to the menu bar icon: tasks waiting for the user, and the Orvlet Engine's
 * generation rate while a request generates ("2 · 42 tok/s"). Empty when neither applies.
 */
export function menuBarTitleFor(summary: MergedTaskMenuSummary, engineRate?: string): string {
  const waiting = summary.waiting.length > 0 ? String(summary.waiting.length) : "";
  if (!engineRate || engineRate === "…") return waiting;
  return waiting ? `${waiting} · ${engineRate}` : engineRate;
}
