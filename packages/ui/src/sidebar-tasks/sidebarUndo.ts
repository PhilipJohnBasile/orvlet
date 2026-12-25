// Undo toasts for sidebar actions (specs/sidebar-organization.md, "Undo"). Undo always calls an
// existing inverse service operation; this module only guarantees "at most once, within the window".
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import { appActionHistory } from "@/sidebar-tasks/appActionHistory.js";

export const SIDEBAR_UNDO_WINDOW_MS = 8000;

export interface UndoController {
  /** Runs the inverse once while the window is open; later calls return false. */
  undo: () => Promise<boolean>;
  expire: () => void;
  isActive: () => boolean;
}

export function createUndoController(
  inverse: () => Promise<void>,
  options: { windowMs?: number; now?: () => number } = {},
): UndoController {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.windowMs ?? SIDEBAR_UNDO_WINDOW_MS);
  let state: "active" | "running" | "done" = "active";
  const isActive = () => state === "active" && now() <= deadline;
  return {
    isActive,
    expire: () => {
      if (state === "active") state = "done";
    },
    undo: async () => {
      if (!isActive()) return false;
      state = "running";
      try {
        await inverse();
        return true;
      } finally {
        state = "done";
      }
    },
  };
}

/** The newest undo of a kind replaces the previous one (the older toast's Undo does nothing). */
const activeControllersByKind = new Map<string, UndoController>();

export function showSidebarUndoToast(params: {
  kind: string;
  message: string;
  undoLabel: string;
  undoFailedMessage: string;
  inverse: () => Promise<void>;
  /** Re-applies the action for Redo (Cmd+Shift+Z); omit when it cannot be repeated safely. */
  redo?: () => Promise<void>;
  windowMs?: number;
}): UndoController {
  const windowMs = params.windowMs ?? SIDEBAR_UNDO_WINDOW_MS;
  // The history entry runs the inverse; the controller only guarantees the toast's "once, within the
  // window" rule, so it wraps the history call instead of the raw inverse.
  const entry = appActionHistory.record({
    kind: params.kind,
    label: params.message,
    undo: params.inverse,
    ...(params.redo ? { redo: params.redo } : {}),
  });
  const controller = createUndoController(
    async () => {
      const outcome = await appActionHistory.undo(entry.id);
      if (outcome.status === "failed") throw outcome.error;
    },
    { windowMs },
  );
  activeControllersByKind.get(params.kind)?.expire();
  activeControllersByKind.set(params.kind, controller);
  toast(params.message, {
    durationMs: windowMs,
    // Only the notice variants render an action button.
    variant: "info",
    actionLabel: params.undoLabel,
    dedupeKey: `sidebar-undo:${params.kind}`,
    onAction: () => {
      void controller.undo().catch((error: unknown) => {
        logger.warn("[SidebarUndo] Undo failed", {
          kind: params.kind,
          message: error instanceof Error ? error.message : String(error),
        });
        toast(params.undoFailedMessage);
      });
    },
  });
  return controller;
}
