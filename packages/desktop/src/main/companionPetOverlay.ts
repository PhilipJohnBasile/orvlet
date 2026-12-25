// Companion pet overlay (specs/companion-pet-overlay.md, specs/macos-electron-runtime-optimization.md):
// retired extra transparent BrowserWindow into a zero-window, zero-RAM no-op controller while
// preserving the exported controller API, report aggregation, BLE buddy summaries, and quick-chat checks.
import { join } from "node:path";
import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";
import {
  combineCompanionReports,
  COMPANION_REPLY_WINDOW_MS,
  companionQuickChatRequestSchema,
  companionReportSchema,
  describeCompanion,
  isCompanionPet,
  type CompanionPet,
  type CompanionPetState,
  type CompanionQuickChatResult,
  type CompanionReply,
  type CompanionReport,
  type CompanionSummary,
} from "@orvlet/shared/companion-pet";

export const COMPANION_OVERLAY_WIDTH = 240;
export const COMPANION_OVERLAY_HEIGHT = 330;
const MARGIN = 24;

export interface CompanionPetSettings {
  enabled: boolean;
  pet: CompanionPet;
}

export interface CompanionPetOverlayDeps {
  createWindow: (options: BrowserWindowConstructorOptions) => BrowserWindow;
  workArea: () => { x: number; y: number; width: number; height: number };
  loadPage: (win: BrowserWindow) => void;
  preloadPath: string;
  restrictNavigation: (win: BrowserWindow) => void;
  /** PNG data URL of the stored custom pet, or null. */
  readCustomImage: () => Promise<string | null>;
  openTask: (focus: NonNullable<CompanionSummary["focus"]>, windowId: number | undefined) => void;
  showOrvlet: () => void;
  /** The combined state changed (the hardware buddy shows it too, specs/ble-hardware-buddy.md). */
  onSummaryChange?: (summary: CompanionSummary) => void;
  /** Routes overlay text to the Local Host window that reported the displayed reply. */
  sendQuickChat?: (
    reply: CompanionReply,
    windowId: number,
    text: string,
  ) => Promise<CompanionQuickChatResult>;
  now?: () => number;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
}

/** Bottom-right corner of the work area. Pure. */
export function companionOverlayBounds(workArea: { x: number; y: number; width: number; height: number }) {
  return {
    x: Math.round(workArea.x + workArea.width - COMPANION_OVERLAY_WIDTH - MARGIN),
    y: Math.round(workArea.y + workArea.height - COMPANION_OVERLAY_HEIGHT - MARGIN),
    width: COMPANION_OVERLAY_WIDTH,
    height: COMPANION_OVERLAY_HEIGHT,
  };
}

export function createCompanionPetOverlay(deps: CompanionPetOverlayDeps) {
  let settings: CompanionPetSettings = { enabled: false, pet: "orb" };
  const reports = new Map<number, CompanionReport>();

  function summary(): CompanionSummary {
    return combineCompanionReports(reports);
  }

  function state(): CompanionPetState {
    const current = summary();
    const pet: CompanionPet = settings.pet === "custom" ? "orb" : settings.pet;
    return {
      pet,
      mood: current.mood,
      label: describeCompanion(current),
      canOpen: Boolean(current.focus),
      ...(current.reply
        ? {
            reply: { title: current.reply.title, text: current.reply.text },
            replyTaskId: current.reply.taskId,
            replyAt: current.reply.at,
          }
        : {}),
    };
  }

  function push(): void {
    deps.onSummaryChange?.(summary());
  }

  return {
    async applySettings(next: { enabled?: boolean; pet?: unknown }): Promise<void> {
      settings = {
        enabled: next.enabled ?? settings.enabled,
        pet: isCompanionPet(next.pet) ? next.pet : settings.pet,
      };
      push();
    },
    /** A main window's report; invalid payloads are ignored. */
    report(windowId: number, payload: unknown): void {
      const parsed = companionReportSchema.safeParse(payload);
      if (!parsed.success) {
        deps.logger.warn("[companion-pet] invalid report ignored");
        return;
      }
      reports.set(windowId, parsed.data);
      push();
    },
    windowClosed(windowId: number): void {
      if (reports.delete(windowId)) push();
    },
    /** The pet was clicked: open the task it points at, or show Orvlet. */
    activate(): void {
      const current = summary();
      if (current.focus) deps.openTask(current.focus, current.focusWindowId);
      else deps.showOrvlet();
    },
    /** The reply bubble was clicked: open the task that replied. */
    openReply(): void {
      const current = summary();
      if (!current.reply) return;
      deps.openTask(
        { taskId: current.reply.taskId, workspacePath: "", title: current.reply.title, status: "running" },
        current.replyWindowId,
      );
    },
    async sendQuickChat(payload: unknown): Promise<CompanionQuickChatResult> {
      const parsed = companionQuickChatRequestSchema.safeParse(payload);
      if (!parsed.success) return "failed";
      const current = summary();
      const reply = current.reply;
      const age = reply ? (deps.now?.() ?? Date.now()) - reply.at : Number.POSITIVE_INFINITY;
      if (!reply || age < 0 || age > COMPANION_REPLY_WINDOW_MS) return "no-reply";
      if (reply.taskId !== parsed.data.taskId) return "stale";
      if (reply.at !== parsed.data.replyAt) return "stale";
      if (current.replyWindowId === undefined) return "task-opened";
      if (!deps.sendQuickChat) return "failed";
      try {
        return await deps.sendQuickChat(reply, current.replyWindowId, parsed.data.text);
      } catch {
        deps.logger.warn("[companion-pet] quick chat routing failed");
        return "failed";
      }
    },
    isOverlay(_webContentsId: number): boolean {
      return false;
    },
    state,
    dispose(): void {
      reports.clear();
    },
  };
}

export function companionPetPagePath(mainDirectory: string): string {
  return join(mainDirectory, "../renderer/companion-pet.html");
}
