// Reads the Agent Manager's inputs from what the window already holds (specs/agent-manager.md):
// the live sessions indexes, the task list cache, the sidebar's projects and worktree branches.
// It subscribes read-only and owns no task state.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  buildAgentManagerGroups,
  isLiveAgentManagerStatus,
  type AgentManagerGroup,
  type AgentManagerProjectInput,
  type AgentManagerTaskFacts,
  type BuildAgentManagerGroupsInput,
} from "@/agent-manager/agentManagerModel.js";
import { arrangeProjectTabsWithWorktrees } from "@/git-action-menu/worktreeProjectModel.js";
import { useWorktreeProjectStore } from "@/git-action-menu/worktreeProjectStore.js";
import { buildTaskEntityKey, type CachedTaskListResult } from "@/lib/taskQueryCache.js";
import { partitionWorkspaceTabsByPurpose } from "@/lib/workspacePurpose.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab, type WorkspaceTabState } from "@/store/tabStore.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useProjectDisplayNames } from "@/hooks/useProjectDisplayNames.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";
import { getWindowControllerTaskListRegistry } from "@/v4/windowControllerTaskListRegistry.js";

const LIVE_TICK_MS = 1_000;
const subscribeToNothing = () => () => {};
const zeroRevision = () => 0;
const IDLE_TICK_MS = 30_000;

/** Coalesces bursts of sessions-index changes into one render per animation frame. */
function useLiveIndexVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let frame: number | null = null;
    const bump = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        setVersion((current) => current + 1);
      });
    };
    const unsubscribe = observeAllSessionsIndexes(bump);
    return () => {
      unsubscribe();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, []);
  return version;
}

function collectMembership(results: Record<string, CachedTaskListResult>) {
  const listed = new Set<string>();
  const archived = new Set<string>();
  for (const result of Object.values(results)) {
    if (result.descriptor.search) continue;
    const target = result.descriptor.kind === "archived" ? archived : listed;
    for (const key of result.taskKeys) target.add(key);
  }
  return { listed, archived };
}

/** The remote host's name as the user configured it; no credentials are read. */
export function agentManagerHostLabel(target: WorkspaceTabState["remoteTarget"]): string | undefined {
  if (!target) return undefined;
  switch (target.kind) {
    case "ssh":
      return target.sshConfigAlias?.trim() || target.host;
    case "wsl":
      return target.distro?.trim() ? `WSL ${target.distro.trim()}` : "WSL";
    case "docker":
      return target.container;
  }
}

function hostLabelOf(tab: WorkspaceTabState): { hostLabel?: string } {
  const label = tab.remoteSessionId ? agentManagerHostLabel(tab.remoteTarget) : undefined;
  return label ? { hostLabel: label } : {};
}

export function useAgentManagerProjects(noProjectLabel: string): AgentManagerProjectInput[] {
  const tabs = useTabStore((state) => state.tabs);
  const worktreeInfoByPath = useWorktreeProjectStore((state) => state.infoByPath);
  const { resolve: resolveProjectName } = useProjectDisplayNames();
  return useMemo(() => {
    const { conversationWorkspaceTabs, projectWorkspaceTabs } = partitionWorkspaceTabsByPurpose(
      tabs.filter(isWorkspaceTab),
    );
    const projects: AgentManagerProjectInput[] = arrangeProjectTabsWithWorktrees(
      projectWorkspaceTabs,
      worktreeInfoByPath,
    ).map(({ tab, worktree }) => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity?.trim() ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { endpointKey: tab.remoteSessionId } : {}),
      ...hostLabelOf(tab),
      label: worktree?.label ?? resolveProjectName(tab, tab.label),
      isNoProject: false,
      ...(worktree ? { branch: worktree.info.branch } : {}),
    }));
    for (const tab of conversationWorkspaceTabs) {
      projects.push({
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity?.trim() ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        ...(tab.remoteSessionId ? { endpointKey: tab.remoteSessionId } : {}),
        ...hostLabelOf(tab),
        label: noProjectLabel,
        isNoProject: true,
      });
    }
    return projects;
  }, [noProjectLabel, resolveProjectName, tabs, worktreeInfoByPath]);
}

export interface AgentManagerDataOptions {
  recentMs?: number;
  keepSettled?: BuildAgentManagerGroupsInput["keepSettled"];
}

export function useAgentManagerData(
  projects: readonly AgentManagerProjectInput[],
  options: AgentManagerDataOptions = {},
): {
  groups: AgentManagerGroup[];
  now: number;
} {
  const indexVersion = useLiveIndexVersion();
  const taskMetaByEntityKey = useTaskQueryCacheStore((state) => state.taskMetaByEntityKey);
  const resultsByQueryKey = useTaskQueryCacheStore((state) => state.resultsByQueryKey);
  const [now, setNow] = useState(() => Date.now());
  const membership = useMemo(() => collectMembership(resultsByQueryKey), [resultsByQueryKey]);
  // Provider display names of this window's Local Host, so models read as in the composer. Remote
  // projects have their own Host; their models show the short model name without a provider.
  const baseServices = useBaseWorkspaceServices();
  const localModelSelection = useModelSelectionServiceView(baseServices.modelSelectionService).state;
  // Tasks of workspaces without an open shell (No project) are not in the task list cache; the
  // window controller's tasks index knows them (the same source the sidebar's No project list reads).
  const controllerRegistry = useMemo(
    () =>
      baseServices.windowControllerService
        ? getWindowControllerTaskListRegistry(baseServices.windowControllerService)
        : null,
    [baseServices.windowControllerService],
  );
  const controllerRevision = useSyncExternalStore(
    controllerRegistry?.subscribe ?? subscribeToNothing,
    controllerRegistry?.getRevision ?? zeroRevision,
    controllerRegistry?.getRevision ?? zeroRevision,
  );
  const localProviderNames = useMemo(() => {
    const names = new Map<string, string>();
    if (localModelSelection.status !== "ready") return names;
    for (const provider of localModelSelection.view.providers) {
      const name = provider.providerName?.trim();
      if (name) names.set(provider.providerId, name);
    }
    return names;
  }, [localModelSelection]);

  const groups = useMemo(() => {
    void indexVersion;
    void controllerRevision;
    return buildAgentManagerGroups({
      projects,
      indexes: listLiveSessionsIndexes(),
      now,
      ...(options.recentMs !== undefined ? { recentMs: options.recentMs } : {}),
      ...(options.keepSettled ? { keepSettled: options.keepSettled } : {}),
      providerName: (providerId, project) =>
        project.endpointKey ? undefined : localProviderNames.get(providerId),
      lookupTask: (scope): AgentManagerTaskFacts => {
        const key = buildTaskEntityKey(scope);
        const cached = taskMetaByEntityKey[key];
        // A cached task outside the loaded page of its list (for example one sorted down after
        // Mark as completed) is still known to the window controller's tasks index.
        const inCachedList = membership.listed.has(key) || membership.archived.has(key);
        const row = cached && inCachedList ? undefined : controllerRegistry?.findTask(scope);
        const meta = cached ?? row?.meta;
        return {
          ...(meta?.title ? { title: meta.title } : {}),
          ...(meta?.model ? { model: meta.model } : {}),
          ...(meta?.changeSummary ? { changeSummary: meta.changeSummary } : {}),
          ...(meta?.cronAutomationId ? { cronAutomationId: meta.cronAutomationId } : {}),
          ...(typeof meta?.completedAt === "number" ? { completedAt: meta.completedAt } : {}),
          listed: membership.listed.has(key) || (row !== undefined && !row.membership.archived),
          archived: membership.archived.has(key) || row?.membership.archived === true,
        };
      },
    });
  }, [
    controllerRegistry,
    controllerRevision,
    indexVersion,
    localProviderNames,
    membership,
    now,
    options.keepSettled,
    options.recentMs,
    projects,
    taskMetaByEntityKey,
  ]);

  const hasLive = groups.some((group) =>
    group.entries.some((entry) => isLiveAgentManagerStatus(entry.status)),
  );
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), hasLive ? LIVE_TICK_MS : IDLE_TICK_MS);
    return () => clearInterval(timer);
  }, [hasLive]);

  return { groups, now };
}
