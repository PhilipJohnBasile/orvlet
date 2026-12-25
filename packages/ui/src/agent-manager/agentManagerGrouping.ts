// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Group the Agent Manager list (the Needs attention view) by project, environment or provider
// (specs/agent-manager.md, "Group by", row 3076). Pure: regroups what `buildAgentManagerGroups`
// returned. A project is still identified by `workspaceIdentity?.trim() || workspacePath` plus its
// endpoint, so the same path on two hosts is never merged.
import {
  AGENT_MANAGER_LOCAL_HOST,
  AGENT_MANAGER_STATUS_ORDER,
  type AgentManagerEntry,
  type AgentManagerGroup,
} from "@/agent-manager/agentManagerModel.js";

export type AgentManagerGroupBy = "project" | "environment" | "provider";
export const AGENT_MANAGER_GROUP_BY: readonly AgentManagerGroupBy[] = ["project", "environment", "provider"];

export function parseAgentManagerGroupBy(raw: unknown): AgentManagerGroupBy {
  return raw === "environment" || raw === "provider" ? raw : "project";
}

const NO_PROVIDER_KEY = "__no-provider__";

function sortEntries(entries: AgentManagerEntry[]): AgentManagerEntry[] {
  return entries.sort(
    (left, right) =>
      AGENT_MANAGER_STATUS_ORDER[left.status] - AGENT_MANAGER_STATUS_ORDER[right.status] ||
      right.lastActivityAt - left.lastActivityAt ||
      left.taskId.localeCompare(right.taskId),
  );
}

export interface AgentManagerGroupLabels {
  thisMac: string;
  remoteHost: string;
  noProvider: string;
}

/**
 * The groups for a "Group by" choice. `project` returns the input as it is. The others collect every
 * entry once, give each a header (a host or a provider) and carry the entry's project name so the
 * row can show it, since the header no longer does.
 */
export function regroupAgentManagerGroups(
  groups: readonly AgentManagerGroup[],
  groupBy: AgentManagerGroupBy,
  labels: AgentManagerGroupLabels,
): AgentManagerGroup[] {
  if (groupBy === "project") return [...groups];
  const collected = new Map<string, { group: AgentManagerGroup; order: number }>();
  let order = 0;
  for (const source of groups) {
    for (const entry of source.entries) {
      const withProject: AgentManagerEntry = { ...entry, projectLabel: source.label };
      let key: string;
      let label: string;
      let isRemote = false;
      let hostKey = source.hostKey;
      if (groupBy === "environment") {
        key = `environment\u0000${source.hostKey}`;
        isRemote = source.hostKey !== AGENT_MANAGER_LOCAL_HOST;
        label = isRemote ? (source.hostLabel?.trim() || labels.remoteHost) : labels.thisMac;
      } else {
        const providerId = entry.providerId?.trim();
        key = `provider\u0000${providerId || NO_PROVIDER_KEY}`;
        label = providerId ? (entry.providerLabel?.trim() || providerId) : labels.noProvider;
        hostKey = "";
      }
      let target = collected.get(key);
      if (!target) {
        target = {
          group: { key, hostKey, label, isRemote, isNoProject: false, entries: [] },
          order: order++,
        };
        collected.set(key, target);
      }
      target.group.entries.push(withProject);
    }
  }
  return [...collected.values()]
    .sort((left, right) => {
      const leftNone = left.group.key.endsWith(NO_PROVIDER_KEY) ? 1 : 0;
      const rightNone = right.group.key.endsWith(NO_PROVIDER_KEY) ? 1 : 0;
      return leftNone - rightNone || left.order - right.order;
    })
    .map(({ group }) => ({ ...group, entries: sortEntries(group.entries) }));
}

/** The entries keyboard navigation visits: those of groups that are not collapsed. */
export function visibleAgentManagerEntries(
  groups: readonly AgentManagerGroup[],
  collapsedKeys: ReadonlySet<string>,
): AgentManagerEntry[] {
  return groups.filter((group) => !collapsedKeys.has(group.key)).flatMap((group) => group.entries);
}

const STORAGE_KEY = "orvlet-agent-manager-group-by";

type Store = Pick<Storage, "getItem" | "setItem">;

/** This window's choice (session storage, so it is per window), else the last one chosen in any window. */
export function loadAgentManagerGroupBy(session: Store | null, local: Store | null): AgentManagerGroupBy {
  for (const store of [session, local]) {
    try {
      const raw = store?.getItem(STORAGE_KEY);
      if (raw) return parseAgentManagerGroupBy(raw);
    } catch {
      // Storage can be blocked; the default applies.
    }
  }
  return "project";
}

export function saveAgentManagerGroupBy(session: Store | null, local: Store | null, value: AgentManagerGroupBy): void {
  for (const store of [session, local]) {
    try {
      store?.setItem(STORAGE_KEY, value);
    } catch {
      // Storage can be blocked; the choice is then not remembered.
    }
  }
}
