// Per-task icons and per-remote-host colors (specs/sidebar-organization.md, "Task icons and host
// colors"). Presentation preferences in local storage. Task icons are keyed by task entity key;
// host colors by remote workspace identity only — a path is never a host key.
import { create } from "zustand";
import type { OrvletTaskGroupColor } from "@orvlet/services";
import type { BrowserStorageLike } from "@/lib/browserEnvironment.js";
import { getSafeLocalStorage } from "@/lib/browserEnvironment.js";

export const SIDEBAR_TASK_DECORATIONS_KEY = "orvlet-sidebar-task-decorations";
const MAX_TASK_ICONS = 2000;

/** The short list offered in the task menu. */
export const TASK_ICON_CHOICES = ["⭐", "🔥", "🐛", "🚀", "🧪", "📝", "🔒", "💡", "✅", "⚠️"] as const;

const HOST_COLORS: readonly OrvletTaskGroupColor[] = [
  "gray",
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
];

export interface TaskDecorations {
  taskIcons: Record<string, string>;
  hostColors: Record<string, OrvletTaskGroupColor>;
  /** Per-task color tag (specs/app-ui-refresh-2026-10.md §5), keyed by task entity key. */
  taskColors: Record<string, OrvletTaskGroupColor>;
}

const EMPTY_DECORATIONS: TaskDecorations = { taskIcons: {}, hostColors: {}, taskColors: {} };

const MAX_TASK_COLORS = 2000;

/** What `/color <name>` asks for: a color, clearing, or a message listing the valid names. */
export type TaskColorCommand =
  | { kind: "set"; color: OrvletTaskGroupColor }
  | { kind: "clear" }
  | { kind: "invalid"; valid: readonly OrvletTaskGroupColor[] };

/** Parses composer text; null when the text is not a `/color` command. */
export function parseTaskColorCommand(text: string): TaskColorCommand | null {
  const match = /^\/color(?:\s+(\S+))?\s*$/iu.exec(text.trim());
  if (!match) return null;
  const name = match[1]?.toLowerCase();
  if (!name || name === "none" || name === "default" || name === "clear" || name === "reset") return { kind: "clear" };
  return isHostColor(name) ? { kind: "set", color: name } : { kind: "invalid", valid: HOST_COLORS };
}

/** One short emoji-like token; anything longer or with letters/digits is rejected. */
export function normalizeTaskIcon(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 16 || /[\p{L}\p{N}\s]/u.test(trimmed)) return null;
  return trimmed;
}

/** Host color key: the trimmed remote workspace identity; local projects have none. */
export function resolveHostColorKey(workspaceIdentity: string | null | undefined): string | null {
  return workspaceIdentity?.trim() || null;
}

function isHostColor(value: unknown): value is OrvletTaskGroupColor {
  return typeof value === "string" && (HOST_COLORS as readonly string[]).includes(value);
}

export function sanitizeTaskDecorations(value: unknown): TaskDecorations {
  if (!value || typeof value !== "object") return EMPTY_DECORATIONS;
  const raw = value as { taskIcons?: unknown; hostColors?: unknown; taskColors?: unknown };
  const taskIcons: Record<string, string> = {};
  if (raw.taskIcons && typeof raw.taskIcons === "object") {
    for (const [key, icon] of Object.entries(raw.taskIcons as Record<string, unknown>).slice(
      -MAX_TASK_ICONS,
    )) {
      const normalized = normalizeTaskIcon(icon);
      if (key.includes("::") && normalized) taskIcons[key] = normalized;
    }
  }
  const hostColors: Record<string, OrvletTaskGroupColor> = {};
  if (raw.hostColors && typeof raw.hostColors === "object") {
    for (const [identity, color] of Object.entries(raw.hostColors as Record<string, unknown>)) {
      const key = resolveHostColorKey(identity);
      if (key && isHostColor(color)) hostColors[key] = color;
    }
  }
  const taskColors: Record<string, OrvletTaskGroupColor> = {};
  if (raw.taskColors && typeof raw.taskColors === "object") {
    for (const [key, color] of Object.entries(raw.taskColors as Record<string, unknown>).slice(-MAX_TASK_COLORS)) {
      if (key.includes("::") && isHostColor(color)) taskColors[key] = color;
    }
  }
  return { taskIcons, hostColors, taskColors };
}

export function readTaskDecorations(
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
): TaskDecorations {
  try {
    const raw = storage?.getItem(SIDEBAR_TASK_DECORATIONS_KEY);
    return raw ? sanitizeTaskDecorations(JSON.parse(raw)) : EMPTY_DECORATIONS;
  } catch {
    return EMPTY_DECORATIONS;
  }
}

export function persistTaskDecorations(
  decorations: TaskDecorations,
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
): void {
  try {
    storage?.setItem(SIDEBAR_TASK_DECORATIONS_KEY, JSON.stringify(sanitizeTaskDecorations(decorations)));
  } catch {
    // A preference write failure must not block sidebar interaction.
  }
}

interface TaskDecorationsState extends TaskDecorations {
  setTaskIcon: (taskEntityKey: string, icon: string | null) => void;
  /** `null` clears the tag. */
  setTaskColor: (taskEntityKey: string, color: OrvletTaskGroupColor | null) => void;
  /** Ignored without a remote identity. */
  setHostColor: (workspaceIdentity: string | null | undefined, color: OrvletTaskGroupColor | null) => void;
}

export const useTaskDecorationsStore = create<TaskDecorationsState>((set, get) => ({
  ...readTaskDecorations(),
  setTaskIcon: (taskEntityKey, icon) => {
    const taskIcons = { ...get().taskIcons };
    const normalized = normalizeTaskIcon(icon);
    if (normalized) taskIcons[taskEntityKey] = normalized;
    else delete taskIcons[taskEntityKey];
    set({ taskIcons });
    persistTaskDecorations({ taskIcons, hostColors: get().hostColors, taskColors: get().taskColors });
  },
  setTaskColor: (taskEntityKey, color) => {
    const taskColors = { ...get().taskColors };
    if (color && isHostColor(color)) taskColors[taskEntityKey] = color;
    else delete taskColors[taskEntityKey];
    set({ taskColors });
    persistTaskDecorations({ taskIcons: get().taskIcons, hostColors: get().hostColors, taskColors });
  },
  setHostColor: (workspaceIdentity, color) => {
    const key = resolveHostColorKey(workspaceIdentity);
    if (!key) return;
    const hostColors = { ...get().hostColors };
    if (color && isHostColor(color)) hostColors[key] = color;
    else delete hostColors[key];
    set({ hostColors });
    persistTaskDecorations({ taskIcons: get().taskIcons, hostColors, taskColors: get().taskColors });
  },
}));

export const HOST_COLOR_CHOICES = HOST_COLORS;
export const TASK_COLOR_CHOICES = HOST_COLORS;
