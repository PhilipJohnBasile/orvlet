// Agent status for terminal tabs (specs/herd.md): which coding agent runs in each tab's terminal and
// its state, from the Local Host's herd service, keyed by tab session id.
import { useEffect, useMemo, useState } from "react";
import type { IHerdPaneService, IServiceAccessor, OrvletPaneView } from "@orvlet/services";
import { logger } from "@/logger.js";
import { useTerminalInstances } from "@/terminal/terminalInstanceRegistry.js";

export function useTerminalAgentStatus(
  services: IServiceAccessor | null | undefined,
  activeSessionId?: string | readonly string[],
  isVisible = true,
  options: { allPanes?: boolean; acknowledge?: boolean } = {},
): ReadonlyMap<string, OrvletPaneView> {
  const paneService = isVisible ? (services?.herdPaneService ?? null) : null;
  const [paneSnapshot, setPaneSnapshot] = useState<{
    service: IHerdPaneService | null;
    panes: OrvletPaneView[];
  }>({ service: null, panes: [] });
  const panes = paneSnapshot.service === paneService ? paneSnapshot.panes : [];
  useEffect(() => {
    if (!paneService) {
      setPaneSnapshot({ service: null, panes: [] });
      return;
    }
    let disposed = false;
    const subscription = paneService.onDidChangeOrvletPanes((next) => {
      if (!disposed) setPaneSnapshot({ service: paneService, panes: next });
    });
    void paneService
      .watchOrvletPanes()
      .then((initial) => {
        if (!disposed) setPaneSnapshot({ service: paneService, panes: initial });
      })
      .catch((error: unknown) => logger.warn("[herd] could not follow terminal panes", error));
    return () => {
      disposed = true;
      subscription.dispose();
      void paneService.unwatchOrvletPanes().catch(() => undefined);
    };
  }, [paneService]);
  const instances = useTerminalInstances();
  const bySession = useMemo(() => {
    const byTerminal = new Map(
      panes.filter((pane) => options.allPanes === true || pane.agent !== null).map((pane) => [pane.terminalId, pane]),
    );
    const bySession = new Map<string, OrvletPaneView>();
    for (const entry of instances) {
      if (entry.services.herdPaneService !== paneService) continue;
      const pane = entry.terminalId ? byTerminal.get(entry.terminalId) : undefined;
      if (pane) bySession.set(entry.sessionId, pane);
    }
    return bySession;
  }, [instances, options.allPanes, paneService, panes]);
  const activeSessionIdsKey = JSON.stringify(
    Array.from(
      new Set(typeof activeSessionId === "string" ? [activeSessionId] : (activeSessionId ?? [])),
    ).sort(),
  );
  const activeDoneTerminalIdsKey = useMemo(() => {
    const activeSessionIds = JSON.parse(activeSessionIdsKey) as string[];
    return JSON.stringify(
      Array.from(
        new Set(
          activeSessionIds
            .map((sessionId) => bySession.get(sessionId))
            .filter((pane): pane is OrvletPaneView => pane?.status === "done")
            .map((pane) => pane.terminalId),
        ),
      ).sort(),
    );
  }, [activeSessionIdsKey, bySession]);
  // Only visible terminal tabs acknowledge their finished turns. A split side pane can show two.
  useEffect(() => {
    if (!paneService || options.acknowledge === false) return;
    const terminalIds = JSON.parse(activeDoneTerminalIdsKey) as string[];
    (globalThis as { __herdAckDebug?: unknown }).__herdAckDebug = {
      at: Date.now(),
      terminalIds,
      activeSessionIds: JSON.parse(activeSessionIdsKey),
      sessions: [...bySession.entries()].map(([sessionId, pane]) => ({ sessionId, terminalId: pane.terminalId, status: pane.status })),
    };
    for (const terminalId of terminalIds) {
      void paneService
        .acknowledgeOrvletPane({ terminalId })
        .catch((error: unknown) =>
          logger.warn("[herd] could not acknowledge the terminal agent", error),
        );
    }
  }, [activeDoneTerminalIdsKey, options.acknowledge, paneService]);
  return bySession;
}
