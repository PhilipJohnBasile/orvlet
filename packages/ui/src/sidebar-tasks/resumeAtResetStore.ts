// Resume at reset (row 3181, specs/resume-at-reset.md): the window's local continuations and the
// default-on setting. A continuation is keyed by workspace identity and task id, survives a restart in
// local storage, and is removed when the user stops, sends, archives, settles or cancels it.
import { create } from "zustand";
import type { BrowserStorageLike } from "@/lib/browserEnvironment.js";
import { getSafeLocalStorage } from "@/lib/browserEnvironment.js";
import {
  RESUME_AT_RESET_MAX_PENDING,
  addScheduledResume,
  cancelScheduledResume,
  dueScheduledResumes,
  type ScheduledResume,
} from "@orvlet/shared/resume-at-reset";

export const RESUME_AT_RESET_STORAGE_KEY = "orvlet-resume-at-reset";
export const RESUME_AT_RESET_MAX_ATTEMPTS = 3;

export interface ResumeAtResetSettings {
  /** On by default: a limit stop with a reported reset time is scheduled without a click. */
  resumeAtResetDefault: boolean;
}

export interface ResumeAtResetData {
  continuations: ScheduledResume[];
  settings: ResumeAtResetSettings;
}

const DEFAULT_SETTINGS: ResumeAtResetSettings = { resumeAtResetDefault: true };

export function resumeWorkspaceKey(workspacePath: string, workspaceIdentity?: string | null): string {
  return workspaceIdentity?.trim() || workspacePath;
}

function finiteTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function sanitizeResumeAtReset(value: unknown): ResumeAtResetData {
  const empty: ResumeAtResetData = { continuations: [], settings: DEFAULT_SETTINGS };
  if (!value || typeof value !== "object") return empty;
  const raw = value as { continuations?: unknown; settings?: unknown };
  const continuations: ScheduledResume[] = [];
  if (Array.isArray(raw.continuations)) {
    for (const item of raw.continuations.slice(-RESUME_AT_RESET_MAX_PENDING)) {
      if (!item || typeof item !== "object") continue;
      const source = item as Record<string, unknown>;
      const workspaceKey = text(source.workspaceKey);
      const taskId = text(source.taskId);
      const resumeAt = finiteTime(source.resumeAt);
      const createdAt = finiteTime(source.createdAt);
      if (workspaceKey && taskId && resumeAt && createdAt) {
        const workspacePath = text(source.workspacePath);
        const workspaceIdentity = text(source.workspaceIdentity);
        continuations.push({
          workspaceKey,
          taskId,
          resumeAt,
          createdAt,
          ...(workspacePath ? { workspacePath } : {}),
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        });
      }
    }
  }
  const settings = raw.settings && typeof raw.settings === "object" ? (raw.settings as Record<string, unknown>) : {};
  return {
    continuations,
    settings: { resumeAtResetDefault: settings.resumeAtResetDefault !== false },
  };
}

export function readResumeAtReset(storage: BrowserStorageLike | null = getSafeLocalStorage()): ResumeAtResetData {
  try {
    const raw = storage?.getItem(RESUME_AT_RESET_STORAGE_KEY);
    return sanitizeResumeAtReset(raw ? JSON.parse(raw) : null);
  } catch {
    return sanitizeResumeAtReset(null);
  }
}

export function persistResumeAtReset(data: ResumeAtResetData, storage: BrowserStorageLike | null = getSafeLocalStorage()): void {
  try {
    storage?.setItem(RESUME_AT_RESET_STORAGE_KEY, JSON.stringify(sanitizeResumeAtReset(data)));
  } catch {
    // A preference write failure must not block the conversation.
  }
}

interface ResumeAtResetState extends ResumeAtResetData {
  schedule: (entry: ScheduledResume) => void;
  cancel: (workspaceKey: string, taskId: string) => void;
  setResumeAtResetDefault: (enabled: boolean) => void;
  /** Removes and returns continuations due now; continuations more than a day overdue are dropped. */
  takeDue: (now: number) => ScheduledResume[];
  /** Puts a due continuation back when the send failed, keeping its original resume time. */
  retryLater: (entry: ScheduledResume) => void;
}

function commit(set: (partial: Partial<ResumeAtResetState>) => void, get: () => ResumeAtResetState, continuations: ScheduledResume[], settings = get().settings) {
  set({ continuations, settings });
  persistResumeAtReset({ continuations, settings });
}

export const useResumeAtResetStore = create<ResumeAtResetState>((set, get) => ({
  ...readResumeAtReset(),
  schedule: (entry) => commit(set, get, addScheduledResume(get().continuations, entry)),
  cancel: (workspaceKey, taskId) => commit(set, get, cancelScheduledResume(get().continuations, { workspaceKey, taskId }, "cancel")),
  setResumeAtResetDefault: (enabled) => commit(set, get, get().continuations, { ...get().settings, resumeAtResetDefault: enabled }),
  takeDue: (now) => {
    const result = dueScheduledResumes(get().continuations, now);
    if (result.due.length > 0 || result.dropped.length > 0) commit(set, get, [...result.waiting]);
    return result.due;
  },
  retryLater: (entry) => commit(set, get, addScheduledResume(get().continuations, entry)),
}));
