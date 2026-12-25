// Endpoint registration owns routing. Paths and display labels never identify a remote Host.
import { useMemo } from "react";
import type { IHerdPaneService } from "@orvlet/services";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { agentManagerHostLabel } from "./useAgentManagerData.js";

export interface AgentManagerTerminalEndpoint {
  key: string;
  label: string;
  remote: boolean;
  service: IHerdPaneService | null;
}

export function useAgentManagerTerminalEndpoints(): AgentManagerTerminalEndpoint[] {
  const baseServices = useOptionalBaseWorkspaceServices();
  const tabs = useOptionalTabStore((state) => state.tabs);
  const sessions = useRemoteWorkspaceSessionStore((state) => state.sessionsById);
  return useMemo(() => {
    const endpoints: AgentManagerTerminalEndpoint[] = [];
    if (baseServices?.herdPaneService) {
      endpoints.push({
        key: "local",
        label: "Terminal agents",
        remote: false,
        service: baseServices.herdPaneService,
      });
    }
    const seen = new Set<string>();
    for (const tab of tabs) {
      if (!isWorkspaceTab(tab)) continue;
      const sessionId = tab.remoteSessionId?.trim();
      if (!sessionId && !tab.workspaceIdentity?.trim() && !tab.remoteTarget && !tab.remoteHistoryId)
        continue;
      // Session closure clears the ID but retains remote identity/metadata on the tab.
      // Those disconnected sections carry no service and cannot resolve by path.
      const key = sessionId
        ? `remote:${sessionId}`
        : `disconnected:${tab.workspaceIdentity?.trim() || tab.remoteHistoryId || tab.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const session = sessionId ? sessions[sessionId] : undefined;
      endpoints.push({
        key,
        label: agentManagerHostLabel(tab.remoteTarget ?? session?.target) ?? "Remote host",
        remote: true,
        service: session?.services.herdPaneService ?? null,
      });
    }
    return endpoints;
  }, [baseServices?.herdPaneService, tabs, sessions]);
}
