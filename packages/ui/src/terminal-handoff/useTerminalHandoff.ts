// The Local Host's terminal handoffs, kept in sync with its change events (specs/terminal-handoff.md).
// The renderer keeps no handoff state of its own: this is a read-through of the Host's list.
import { useEffect, useMemo, useState } from "react";
import type { ITerminalHandoffService } from "@orvlet/services";
import type { TerminalHandoffEntry } from "@orvlet/shared/terminal-handoff";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { terminalHandoffKey } from "@/terminal-handoff/terminalHandoffRequests.js";

/** The handoff service of the Local Host, or null for remote tasks and hosts without it. */
export function useTerminalHandoffService(target: {
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
}): ITerminalHandoffService | null {
  const services = useOptionalBaseWorkspaceServices();
  const local = isLocalAuthoringTarget({
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    remoteSessionId: target.remoteSessionId ?? null,
  });
  return local ? (services?.terminalHandoffService ?? null) : null;
}

export function useTerminalHandoffEntries(service: ITerminalHandoffService | null): TerminalHandoffEntry[] {
  const [entries, setEntries] = useState<TerminalHandoffEntry[]>([]);
  useEffect(() => {
    setEntries([]);
    if (!service) return;
    let disposed = false;
    let live = false;
    const subscription = service.onDidChange((next) => {
      live = true;
      if (!disposed) setEntries(next);
    });
    void service
      .list()
      .then((initial) => {
        if (!disposed && !live) setEntries(initial);
      })
      .catch((error: unknown) => logger.warn("[terminal-handoff] could not list handoffs", error));
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [service]);
  return entries;
}

/** The handoff of one task, or null while the desktop drives it. */
export function useTerminalHandoffEntry(
  service: ITerminalHandoffService | null,
  target: { workspacePath: string; workspaceIdentity?: string } | null,
  taskId: string | null | undefined,
): TerminalHandoffEntry | null {
  const entries = useTerminalHandoffEntries(service);
  const key = target && taskId ? terminalHandoffKey(target, taskId) : null;
  return useMemo(
    () => (key ? (entries.find((entry) => terminalHandoffKey(entry, entry.taskId) === key) ?? null) : null),
    [entries, key],
  );
}
