import { useCallback, useState } from "react";
import type { IServiceAccessor } from "@orvlet/services";
import { TerminalSession } from "@/terminal/LazyTerminalSession.js";
import { FloatingTerminalBox } from "@/terminal/FloatingTerminalBox.js";
import { TerminalPanelToolbar } from "@/terminal/TerminalPanelToolbar.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useTerminalAgentStatus } from "@/terminal/useTerminalAgentStatus.js";

export function SidePaneTerminalPane({
  services,
  sessionId,
  workspaceKey,
  cwd,
  handoffId,
  initialInput,
  onInitialInputConsumed,
  isVisible,
  onOpenBrowserUrl,
}: {
  services: IServiceAccessor;
  /**
   * to preserve: sessionId reuses tab.id (stable across workspaces) as the TerminalSession's persistentKey.
   * Let xterm+PTY instances be managed by the module-level sidePaneTerminalSessionRegistry,
   * Components are only detached, never disposed; hanging the key restores them, and scrollback is preserved across workspaces.
   */
  sessionId: string;
  /**
   * Workspace identity isolation key (= workspaceIdentity?.trim() || workspacePath).
   * Writes registry entry.workspaceKey; the workspace tab is recycled into this volume when the PTY is closed.
   */
  workspaceKey?: string;
  cwd?: string;
  /** Terminal handoff: the terminal runs the Orvlet TUI of that handoff (specs/terminal-handoff.md). */
  handoffId?: string;
  /** A command line typed at the new shell's prompt, never executed (row 3197). */
  initialInput?: string;
  /** Clears the tab's stored prefill after the PTY accepted it. */
  onInitialInputConsumed?: (sessionId: string) => void;
  isVisible: boolean;
  onOpenBrowserUrl: (url: string) => void;
}) {
  const { settings } = useSettings();
  const agent = useTerminalAgentStatus(services, sessionId, isVisible).get(sessionId);
  const handleShellLabelChange = useCallback(() => {
    // Note: the external tab in the side pane already carries the terminal title; here you only need the single-title shell example.
    // No longer display or synchronize the second-level terminal tab, avoiding a rubber-band tab effect.
  }, []);

  const [floating, setFloating] = useState(false);

  return (
    <section className="@container/terminal flex h-full min-h-0 flex-col gap-2 overflow-hidden bg-background p-3">
      <TerminalPanelToolbar activeSessionId={sessionId} recordingAvailable={false} floating={floating} onToggleFloat={() => setFloating((value) => !value)} agent={agent ?? null} />
      <FloatingTerminalBox floating={floating} title="Terminal" onDock={() => setFloating(false)} className="min-h-0 flex-1">
        <TerminalSession
          sessionId={sessionId}
          persistentKey={sessionId}
          workspaceKey={workspaceKey}
          services={services}
          cwd={cwd}
          {...(handoffId ? { handoffId } : {})}
          {...(initialInput ? { initialInput } : {})}
          {...(onInitialInputConsumed ? { onInitialInputConsumed } : {})}
          isVisible={isVisible}
          predictiveEchoEnabled={settings?.terminalPredictiveEcho !== false}
          onShellLabelChange={handleShellLabelChange}
          onOpenBrowserUrl={onOpenBrowserUrl}
        />
      </FloatingTerminalBox>
    </section>
  );
}
