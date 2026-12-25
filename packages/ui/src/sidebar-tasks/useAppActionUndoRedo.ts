// Cmd+Z / Cmd+Shift+Z for app-level actions (specs/app-ui-refresh-2026-10.md §4): registers the
// `undoAppAction` and `redoAppAction` window commands. Mounted once by the window's sidebar.
import { useCallback } from "react";
import { toast } from "@/components/ui/toast.js";
import { useAppKeyboard } from "@/hooks/useAppKeyboard.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { appActionHistory, type AppActionOutcome } from "@/sidebar-tasks/appActionHistory.js";

export function useAppActionUndoRedo(): { undo: () => Promise<void>; redo: () => Promise<void> } {
  const { intl } = useOrvletIntl();
  const report = useCallback(
    (outcome: AppActionOutcome, direction: "undo" | "redo") => {
      if (outcome.status === "empty") {
        toast(intl.formatMessage({ id: direction === "undo" ? "appActions.nothingToUndo" : "appActions.nothingToRedo" }));
      } else if (outcome.status === "failed") {
        logger.warn("[AppActions] Action could not be changed", {
          kind: outcome.entry.kind,
          direction,
          message: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
        });
        toast(intl.formatMessage({ id: direction === "undo" ? "taskList.undoFailed" : "appActions.redoFailed" }));
      } else {
        toast(
          intl.formatMessage(
            { id: direction === "undo" ? "appActions.undone" : "appActions.redone" },
            { action: outcome.entry.label },
          ),
        );
      }
    },
    [intl],
  );
  const undo = useCallback(async () => report(await appActionHistory.undo(), "undo"), [report]);
  const redo = useCallback(async () => report(await appActionHistory.redo(), "redo"), [report]);
  useAppKeyboard({ undoAppAction: () => void undo(), redoAppAction: () => void redo() });
  return { undo, redo };
}
