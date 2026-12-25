import { memo, useCallback, useMemo, type CSSProperties } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  WorkspaceSidebarItem,
  type SortableBindings,
  type WorkspaceSidebarProjectMove,
  type WorkspaceSidebarWorktree,
} from "./WorkspaceSidebarItem.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import type { RemoteConnectionLogEntry } from "@/hooks/useRemoteConnectionLogs.js";
import type { OrvletTaskMeta } from "@orvlet/shared";
import type { WorktreeAgentOverlap } from "@/workspace-grouped-tasks/worktreeAgents.js";

export type { SortableBindings };

const EMPTY_AGENT_OVERLAPS: readonly WorktreeAgentOverlap[] = [];

// The vertical drag container constraints were mentioned above in lib (drag within the sidebar group needs to be reused and cannot be placed in this module).
export { restrictVerticalDragWithinContainer } from "@/lib/restrictVerticalDragWithinContainer.js";

export const SortableWorkspaceSidebarItem = memo(function SortableWorkspaceSidebarItem({
  tab,
  isActiveWorkspace,
  isExpanded,
  activateTab,
  closeTab,
  toggleWorkspaceExpanded,
  onSelectTask,
  onStartDraftInWorkspace,
  taskItems,
  taskListLoading,
  taskListHasMore,
  taskListHasUnread = false,
  taskListLiveWorkflowCount = 0,
  runningAgentCount = 0,
  agentOverlaps = EMPTY_AGENT_OVERLAPS,
  workspaceKey,
  onShowMoreWorkspaceTasks,
  reconnectingRemoteWorkspaceKeys,
  remoteWorkspaceErrorByWorkspaceKey,
  reconnectingRemoteWorkspaceLogsByWorkspaceKey,
  onReconnectRemoteWorkspace,
  onOpenFileTree,
  worktree = null,
  projectMove,
}: {
  tab: WorkspaceTabState;
  isActiveWorkspace: boolean;
  isExpanded: boolean;
  activateTab: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  toggleWorkspaceExpanded: (workspacePath: string) => void;
  onSelectTask: (
    targetWorkspacePath: string,
    taskId: string,
    targetWorkspaceIdentity?: string,
  ) => void;
  onStartDraftInWorkspace: (targetWorkspacePath: string, targetWorkspaceIdentity?: string) => void;
  taskItems: OrvletTaskMeta[];
  taskListLoading: boolean;
  taskListHasMore: boolean;
  taskListHasUnread?: boolean;
  taskListLiveWorkflowCount?: number;
  /** Agents working in this worktree now (row 2563). */
  runningAgentCount?: number;
  /** Files two working agents changed in this worktree (row 2563). */
  agentOverlaps?: readonly WorktreeAgentOverlap[];
  workspaceKey: string;
  onShowMoreWorkspaceTasks: (workspaceKey: string) => void;
  reconnectingRemoteWorkspaceKeys: string[];
  remoteWorkspaceErrorByWorkspaceKey: Record<string, string>;
  reconnectingRemoteWorkspaceLogsByWorkspaceKey: Record<string, RemoteConnectionLogEntry[]>;
  onReconnectRemoteWorkspace: (workspaceKey: string) => Promise<void>;
  onOpenFileTree: (target: {
    workspacePath: string;
    workspaceName: string;
    workspaceIdentity?: string;
    workspaceRemoteSessionId?: string;
  }) => void;
  /** Set for a worktree project (specs/worktrees.md). */
  worktree?: WorkspaceSidebarWorktree | null;
  /** Move up / Move down menu actions (row 2242); absent for worktree rows. */
  projectMove?: WorkspaceSidebarProjectMove;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: tab.id,
  });
  // Workflow task events cause the parent sidebar to update at high frequency; dnd-kit, even when the value has not changed,
  // They may also pass a new transform object here; primitive values are stable props, avoiding memoization across levels.
  const transformString = useMemo(() => {
    if (!transform) {
      return undefined;
    }

    return CSS.Transform.toString({
      ...transform,
      // When dnd-kit does not use DragOverlay, it computes from the current over node's rect
      // The active node gets scaleX/scaleY attached. The workspace is a variable-height container
      // Once the item heights change at drag start/stop, the active item is temporarily squashed or stretched
      // This looks like "tracking content height variation"; here the sidebar tracking shakes back by 1,
      // Only retain the positional transform; do not let the real node follow the target height jitter.
      scaleX: 1,
      scaleY: 1,
    });
  }, [transform?.x, transform?.y]);

  const style = useMemo<CSSProperties>(
    () => ({
      transform: transformString,
      transition,
      zIndex: isDragging ? 10 : undefined,
      // The actual workspace node is temporarily hidden at drag start, and the visual content is
      // taken over by DragOverlay; continuing to show the real node would produce two item headers and interfere with drop-point detection.
      opacity: isDragging ? 0 : 1,
    }),
    [isDragging, transition, transformString],
  );
  const sortableBindings = useMemo<SortableBindings>(
    () => ({ attributes, listeners }),
    [attributes, listeners],
  );
  const handleShowMoreTasks = useCallback(() => {
    onShowMoreWorkspaceTasks(workspaceKey);
  }, [onShowMoreWorkspaceTasks, workspaceKey]);

  return (
    <WorkspaceSidebarItem
      tab={tab}
      isActiveWorkspace={isActiveWorkspace}
      isExpanded={isExpanded}
      activateTab={activateTab}
      closeTab={closeTab}
      toggleWorkspaceExpanded={toggleWorkspaceExpanded}
      onSelectTask={onSelectTask}
      onStartDraftInWorkspace={onStartDraftInWorkspace}
      taskItems={taskItems}
      taskListLoading={taskListLoading}
      taskListHasMore={taskListHasMore}
      taskListHasUnread={taskListHasUnread}
      taskListLiveWorkflowCount={taskListLiveWorkflowCount}
      runningAgentCount={runningAgentCount}
      agentOverlaps={agentOverlaps}
      onShowMoreTasks={handleShowMoreTasks}
      reconnectingRemoteWorkspaceKeys={reconnectingRemoteWorkspaceKeys}
      remoteWorkspaceErrorByWorkspaceKey={remoteWorkspaceErrorByWorkspaceKey}
      reconnectingRemoteWorkspaceLogsByWorkspaceKey={reconnectingRemoteWorkspaceLogsByWorkspaceKey}
      onReconnectRemoteWorkspace={onReconnectRemoteWorkspace}
      onOpenFileTree={onOpenFileTree}
      worktree={worktree}
      projectMove={projectMove}
      itemRef={setNodeRef}
      itemStyle={style}
      sortableBindings={sortableBindings}
      isDragging={isDragging}
    />
  );
});
SortableWorkspaceSidebarItem.displayName = "SortableWorkspaceSidebarItem";
