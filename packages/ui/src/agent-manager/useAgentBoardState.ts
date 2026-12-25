// Board state of the Agent Manager (specs/agent-manager.md "Board"): the remembered layout, the
// project and host filters, and the board columns derived from the entries, the window's pull
// request watch mirror and the local Host's attempt sets. Owns no task, watch or attempt state.
import { useCallback, useMemo, useState } from "react";
import { resolvePullRequestWatchWorkspaceKey, type PullRequestWatchView } from "@orvlet/shared";
import {
  AGENT_BOARD_RECENT_MS,
  agentBoardPullRequestFacts,
  agentManagerScopeOptions,
  buildAgentBoard,
  filterAgentManagerGroupsByScope,
  isAgentBoardPullRequestOpen,
  readAgentManagerLayout,
  writeAgentManagerLayout,
  type AgentBoardAttempt,
  type AgentManagerLayout,
} from "@/agent-manager/agentBoardModel.js";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import type { AgentManagerFormat } from "@/agent-manager/agentManagerText.js";
import { useAgentManagerData } from "@/agent-manager/useAgentManagerData.js";
import { useAttemptSets } from "@/attempts/useAttemptSets.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { usePullRequestWatchStore } from "@/pull-request-watch/pullRequestWatchStore.js";

function layoutStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function useAgentBoardState(projects: readonly AgentManagerProjectInput[], format: AgentManagerFormat) {
  const [layout, setLayoutState] = useState<AgentManagerLayout>(() =>
    readAgentManagerLayout(layoutStorage()),
  );
  const setLayout = useCallback((next: AgentManagerLayout) => {
    setLayoutState(next);
    writeAgentManagerLayout(layoutStorage(), next);
  }, []);
  const board = layout === "board";
  // Pull request watches of the Local Host, by workspace key and task id (remote tasks have none).
  const watches = usePullRequestWatchStore((state) => state.watches);
  const watchByTask = useMemo(() => {
    const map = new Map<string, PullRequestWatchView>();
    for (const view of Object.values(watches)) map.set(`${view.workspaceKey}\u0000${view.taskId}`, view);
    return map;
  }, [watches]);
  const findWatch = useCallback(
    (scope: { workspacePath: string; workspaceIdentity?: string; taskId: string }) =>
      watchByTask.get(`${resolvePullRequestWatchWorkspaceKey(scope)}\u0000${scope.taskId}`) ?? null,
    [watchByTask],
  );
  const keepSettled = useCallback(
    (scope: { workspacePath: string; workspaceIdentity?: string; endpointKey?: string; taskId: string }) => {
      if (scope.endpointKey) return false;
      const view = findWatch(scope);
      return view ? isAgentBoardPullRequestOpen(agentBoardPullRequestFacts(view)) : false;
    },
    [findWatch],
  );
  const { groups: allGroups, now } = useAgentManagerData(
    projects,
    board ? { recentMs: AGENT_BOARD_RECENT_MS, keepSettled } : {},
  );
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const [hostFilter, setHostFilter] = useState<string | null>(null);
  const scopeOptions = useMemo(
    () => agentManagerScopeOptions(allGroups, format("agentManager.scope.localHost")),
    [allGroups, format],
  );
  const groups = useMemo(
    () => filterAgentManagerGroupsByScope(allGroups, { projectKey: projectFilter, hostKey: hostFilter }),
    [allGroups, hostFilter, projectFilter],
  );
  const attemptService = useBaseWorkspaceServices().attemptService ?? null;
  const attemptSets = useAttemptSets(board ? attemptService : null);
  const attemptByTask = useMemo(() => {
    const map = new Map<string, AgentBoardAttempt>();
    for (const set of attemptSets) {
      for (const attempt of set.attempts) {
        if (!attempt.taskId || !attempt.worktreePath) continue;
        map.set(`${attempt.worktreePath}\u0000${attempt.taskId}`, {
          setId: set.setId,
          setTitle: set.title,
          index: attempt.index,
          count: set.attempts.length,
        });
      }
    }
    return map;
  }, [attemptSets]);
  const boardColumns = useMemo(
    () =>
      board
        ? buildAgentBoard({
            groups,
            lookupPullRequest: (entry) => findWatch(entry),
            lookupAttempt: (entry) => attemptByTask.get(`${entry.workspacePath}\u0000${entry.taskId}`) ?? null,
          })
        : [],
    [attemptByTask, board, findWatch, groups],
  );
  return {
    layout,
    setLayout,
    board,
    allGroups,
    groups,
    now,
    scopeOptions,
    projectFilter,
    setProjectFilter,
    hostFilter,
    setHostFilter,
    boardColumns,
    findWatch,
  };
}
