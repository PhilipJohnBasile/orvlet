// Group by project, environment or provider, and collapsed groups (specs/agent-manager.md,
// "Group by", row 3076). Window-local state of the Agent Manager view.
import { useCallback, useMemo, useState } from "react";
import {
  loadAgentManagerGroupBy,
  regroupAgentManagerGroups,
  saveAgentManagerGroupBy,
  visibleAgentManagerEntries,
  type AgentManagerGroupBy,
} from "@/agent-manager/agentManagerGrouping.js";
import {
  filterAgentManagerGroups,
  type AgentManagerEntry,
  type AgentManagerFilter,
  type AgentManagerGroup,
} from "@/agent-manager/agentManagerModel.js";
import type { AgentManagerFormat } from "@/agent-manager/agentManagerText.js";

function safeStorage(kind: "session" | "local"): Storage | null {
  try {
    return (kind === "session" ? globalThis.sessionStorage : globalThis.localStorage) ?? null;
  } catch {
    return null;
  }
}

export function useAgentManagerGrouping(
  groups: readonly AgentManagerGroup[],
  filter: AgentManagerFilter,
  format: AgentManagerFormat,
): {
  groupBy: AgentManagerGroupBy;
  setGroupBy: (next: AgentManagerGroupBy) => void;
  collapsedKeys: ReadonlySet<string>;
  toggleGroup: (key: string) => void;
  visibleGroups: AgentManagerGroup[];
  /** The entries keyboard navigation visits: those of groups that are not collapsed. */
  visibleEntries: AgentManagerEntry[];
} {
  const [groupBy, setGroupByState] = useState<AgentManagerGroupBy>(() =>
    loadAgentManagerGroupBy(safeStorage("session"), safeStorage("local")),
  );
  const setGroupBy = useCallback((next: AgentManagerGroupBy) => {
    setGroupByState(next);
    saveAgentManagerGroupBy(safeStorage("session"), safeStorage("local"), next);
  }, []);
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const toggleGroup = useCallback((key: string) => {
    setCollapsedKeys((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  const labels = useMemo(
    () => ({
      thisMac: format("agentManager.group.thisMac"),
      remoteHost: format("agentManager.group.remoteHost"),
      noProvider: format("agentManager.group.noProvider"),
    }),
    [format],
  );
  const visibleGroups = useMemo(
    () => regroupAgentManagerGroups(filterAgentManagerGroups(groups, filter), groupBy, labels),
    [filter, groups, groupBy, labels],
  );
  const visibleEntries = useMemo(() => visibleAgentManagerEntries(visibleGroups, collapsedKeys), [collapsedKeys, visibleGroups]);
  return { groupBy, setGroupBy, collapsedKeys, toggleGroup, visibleGroups, visibleEntries };
}
