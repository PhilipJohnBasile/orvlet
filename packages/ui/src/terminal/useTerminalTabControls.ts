// Row 2561 (specs/terminal-workbench.md, "Tab shortcuts and reordering"): the panel's tab shortcuts and drag reorder.
import { useCallback, type Dispatch, type KeyboardEvent, type SetStateAction } from "react";
import type { TerminalImportedKeyAction } from "@orvlet/shared";
import {
  reorderTerminalSessions,
  terminalTabShortcutFor,
  terminalTabShortcutTarget,
  type TerminalPanelState,
} from "@/terminal/terminalPanelState.js";

export function useTerminalTabControls(params: {
  workspaceKey: string;
  setPanelState: Dispatch<SetStateAction<TerminalPanelState>>;
  sessionIds: readonly string[];
  activeSessionId: string | undefined;
  onOpen: () => void;
  onClose: (sessionId: string) => void;
  onActivate: (sessionId: string) => void;
  /** Row 2387: tab bindings imported from another terminal, by action. */
  importedKeybindings?: Partial<Record<TerminalImportedKeyAction, string>>;
}) {
  const { workspaceKey, setPanelState, sessionIds, activeSessionId, onOpen, onClose, onActivate, importedKeybindings } = params;
  const handleReorderSessions = useCallback(
    (movedId: string, targetId: string) =>
      setPanelState((current) => reorderTerminalSessions(current, workspaceKey, movedId, targetId)),
    [setPanelState, workspaceKey],
  );
  // The panel captures these keys before the focused terminal's shell sees them.
  const handleTabShortcut = (event: KeyboardEvent<HTMLElement>) => {
    const shortcut = terminalTabShortcutFor(event, importedKeybindings);
    if (!shortcut) return;
    event.preventDefault();
    event.stopPropagation();
    if (shortcut.kind === "open") return onOpen();
    if (shortcut.kind === "close") return void (activeSessionId && onClose(activeSessionId));
    const target = terminalTabShortcutTarget(sessionIds, activeSessionId ?? "", shortcut);
    if (target) onActivate(target);
  };
  return { handleReorderSessions, handleTabShortcut };
}
