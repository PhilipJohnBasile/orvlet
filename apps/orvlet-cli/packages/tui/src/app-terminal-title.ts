import { basename } from "node:path";
import type { TuiTerminalTitleItem } from "@orvlet/contracts";
import { useEffect } from "react";
import type { TuiOptions } from "./types.js";

interface TerminalTitleState {
  workspaceDirectory?: string;
  model: string;
  busy: boolean;
  approvalsWaiting: number;
  /** The waiting request is a question for the user rather than a tool approval. */
  inputWaiting?: boolean;
}

/** Only explicit, non-conversation fields may contribute to a terminal title. */
export function formatTuiTerminalTitle(
  items: readonly TuiTerminalTitleItem[],
  state: TerminalTitleState,
): string | undefined {
  // A turn waiting for the user always asks for attention, even with no title fields chosen
  // (specs/tui-v537-cli-refresh.md, "Action-required title"); the title is restored afterwards.
  if (items.length === 0) {
    return state.approvalsWaiting > 0
      ? `Orvlet · ${state.inputWaiting ? "Input needed" : "Approval needed"}`
      : undefined;
  }
  const labels: Record<TuiTerminalTitleItem, string> = {
    workspace: state.workspaceDirectory
      ? basename(state.workspaceDirectory) || "Workspace"
      : "Workspace",
    model: state.model,
    status:
      state.approvalsWaiting > 0
        ? state.inputWaiting
          ? "Input needed"
          : "Approval needed"
        : state.busy ? "Working" : "Ready",
  };
  return ["Orvlet", ...items.map((item) => labels[item]).filter(Boolean)].join(" · ");
}

export function useTuiTerminalTitle(
  setTerminalTitle: TuiOptions["setTerminalTitle"],
  items: readonly TuiTerminalTitleItem[],
  state: TerminalTitleState,
): void {
  const title = formatTuiTerminalTitle(items, state);
  useEffect(() => {
    setTerminalTitle?.(title);
  }, [setTerminalTitle, title]);
  useEffect(() => () => setTerminalTitle?.(undefined), [setTerminalTitle]);
}
