/**
 * Hooks of the terminal workbench UI (specs/terminal-workbench.md): the registry entry of a
 * terminal session, re-rendering on block changes, and this window's command history.
 */
import { useSyncExternalStore } from "react";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { CommandHistoryEntry } from "@orvlet/shared/terminal-command-prediction";
import type { ITerminalWorkbenchService } from "@orvlet/services";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { TerminalBlockTracker } from "@/terminal/terminalBlockTracker.js";
import { terminalInstanceRegistry, useTerminalInstances, type TerminalInstanceEntry } from "@/terminal/terminalInstanceRegistry.js";

export function useTerminalEntry(sessionId: string): TerminalInstanceEntry | undefined {
  return useTerminalInstances().find((entry) => entry.sessionId === sessionId);
}

const trackerVersions = new WeakMap<TerminalBlockTracker, number>();
const noTrackerSubscribe = () => () => undefined;

/** A number that changes whenever the tracker's blocks change (for re-rendering). */
export function useTrackerVersion(tracker: TerminalBlockTracker | undefined): number {
  return useSyncExternalStore(
    tracker
      ? (listener) => {
          const subscription = tracker.onDidChange(() => {
            trackerVersions.set(tracker, (trackerVersions.get(tracker) ?? 0) + 1);
            listener();
          });
          return () => subscription.dispose();
        }
      : noTrackerSubscribe,
    () => (tracker ? (trackerVersions.get(tracker) ?? 0) : -1),
  );
}

/**
 * The commands of this window's terminals that the shell itself reported (verified), oldest
 * first. Commands read from the screen may have been drawn by a program, so predictions,
 * completions and assist context never use them.
 */
export function readWindowCommandHistory(): CommandHistoryEntry[] {
  const history: CommandHistoryEntry[] = [];
  for (const entry of terminalInstanceRegistry.list()) {
    for (const block of entry.tracker.blocks()) {
      if (block.command && block.commandVerified) history.push({ command: block.command, at: block.startedAt });
    }
  }
  return history.sort((a, b) => a.at - b.at);
}

/** The Local Host workbench service, or null when this window's Host has none. */
export function useTerminalWorkbenchService(): ITerminalWorkbenchService | null {
  return useOptionalBaseWorkspaceServices()?.terminalWorkbenchService ?? null;
}

/** Project files (workflows, `--help`) and assist work only for local projects. */
export function isLocalTerminalWorkspace(workspaceKey: string | undefined): boolean {
  return !workspaceKey || !isRemoteWorkspaceIdentity(workspaceKey);
}
