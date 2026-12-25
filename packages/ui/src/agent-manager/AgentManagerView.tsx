// Agent Manager (specs/agent-manager.md): every agent run of the window's projects and hosts, with
// open, stop, answer and archive, keyboard-first. Reads existing state; owns only its selection and
// filter.
import { useExperimentalWorkspaceTools } from "@/hooks/useSettingService.js";
import { useAgentManagerGrouping } from "@/agent-manager/useAgentManagerGrouping.js";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { BotIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Empty } from "@/components/ui/empty.js";
import { PAGE_PROSE_CLASS, PageShell } from "@/components/ui/page-shell.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";
import { useSidebarTaskActions } from "@/sidebar-tasks/useSidebarTaskActions.js";
import {
  AGENT_MANAGER_FILTERS,
  agentManagerProjectKey,
  countAgentManagerFilters,
  resolveAgentManagerSelection,
  type AgentManagerEntry,
  type AgentManagerFilter,
} from "@/agent-manager/agentManagerModel.js";
import { agentManagerStatusLabel, agentManagerSummaryText } from "@/agent-manager/agentManagerText.js";
import {
  addAgentManagerApprovalShortcutListener,
  addAgentManagerFocusListener,
} from "@/agent-manager/agentManagerEvents.js";
import { AgentManagerDetail, type AgentManagerDetailActions } from "@/agent-manager/AgentManagerDetail.js";
import { AgentManagerList, agentManagerOptionId } from "@/agent-manager/AgentManagerList.js";
import { AgentManagerAttempts } from "@/agent-manager/AgentManagerAttempts.js";
import { AgentManagerTerminalAgents } from "@/agent-manager/AgentManagerTerminalAgents.js";
import { AgentManagerTeamBoard } from "@/agent-manager/AgentManagerTeamBoard.js";
import { AgentManagerMachineQueue } from "@/agent-manager/AgentManagerMachineQueue.js";
import { AgentManagerWorkLedger } from "@/agent-manager/AgentManagerWorkLedger.js";
import { teamBoardProjects } from "@/agent-manager/teamBoardModel.js";
import { AgentManagerTeamRooms } from "@/agent-manager/AgentManagerTeamRooms.js";
import { teamRoomTaskKey } from "@/agent-manager/teamRoomsModel.js";
import { AgentManagerBoard } from "@/agent-manager/AgentManagerBoard.js";
import { AgentBoardMergeAction } from "@/agent-manager/AgentBoardMergeAction.js";
import { moveAgentBoardSelection, type AgentBoardMove } from "@/agent-manager/agentBoardModel.js";
import { useAgentBoardState } from "@/agent-manager/useAgentBoardState.js";
import { agentManagerTaskMeta } from "@/agent-manager/agentManagerTaskMeta.js";
import { AgentManagerScopeControls } from "@/agent-manager/AgentManagerScopeControls.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { announce } from "@/lib/liveAnnouncer.js";
import { logger } from "@/logger.js";
import { setTaskTargetCompleted } from "@/sidebar-tasks/taskMutations.js";
import { AgentManagerScheduled, useAgentManagerAutomations } from "@/agent-manager/AgentManagerScheduled.js";
import { AgentTopologyGraphView } from "@/agent-manager/AgentTopologyGraphView.js";
import { useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";

export interface AgentManagerViewProps {
  workspacePath: string;
  workspaceIdentity?: string;
  onOpenTask: (
    workspacePath: string,
    taskId: string,
    workspaceIdentity?: string,
    remoteSessionId?: string,
  ) => void;
  onNewTask?: () => void;
  onOpenAutomation: (automationId: string) => void;
  onClose: () => void;
}

export function AgentManagerView({
  workspacePath,
  workspaceIdentity,
  onOpenTask,
  onNewTask,
  onOpenAutomation,
  onClose,
}: AgentManagerViewProps) {
  const { intl } = useOrvletIntl();
  const format = useCallback(
    (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values),
    [intl],
  );
  const projects = useAgentManagerProjects(format("workspaceSidebar.conversationsSection"));
  const {
    layout,
    setLayout,
    board,
    groups,
    now,
    scopeOptions,
    projectFilter,
    setProjectFilter,
    hostFilter,
    setHostFilter,
    boardColumns,
    findWatch,
  } = useAgentBoardState(projects, format);
  const automations = useAgentManagerAutomations(workspacePath, workspaceIdentity);
  const { archiveTargets } = useSidebarTaskActions();
  const [filter, setFilter] = useState<AgentManagerFilter>("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detailDismissed, setDetailDismissed] = useState(false);
  const selectedIndexRef = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<AgentManagerDetailActions>({ stop: null, approval: null });

  const counts = useMemo(() => countAgentManagerFilters(groups), [groups]);
  // Group by project, environment or provider (row 3076); collapsed groups leave keyboard navigation.
  const { groupBy, setGroupBy, collapsedKeys, toggleGroup, visibleGroups, visibleEntries } = useAgentManagerGrouping(groups, filter, format);
  const entries = useMemo(
    () =>
      board
        ? boardColumns.flatMap((column) => column.cards.map((card) => card.entry))
        : visibleEntries,
    [board, boardColumns, visibleEntries],
  );
  const orderedKeys = useMemo(() => entries.map((entry) => entry.key), [entries]);
  const effectiveKey = resolveAgentManagerSelection(orderedKeys, selectedKey, selectedIndexRef.current);
  const selected = entries.find((entry) => entry.key === effectiveKey) ?? null;
  useEffect(() => {
    if (effectiveKey !== selectedKey) setSelectedKey(effectiveKey);
    const index = effectiveKey ? orderedKeys.indexOf(effectiveKey) : -1;
    if (index >= 0) selectedIndexRef.current = index;
  }, [effectiveKey, orderedKeys, selectedKey]);

  const projectLabelByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) {
      map.set(agentManagerProjectKey(project), project.label);
      if (!project.endpointKey) map.set(project.workspaceIdentity?.trim() || project.workspacePath, project.label);
    }
    return map;
  }, [projects]);
  const experimentalTools = useExperimentalWorkspaceTools();
  const localTeamBoardProjects = useMemo(() => teamBoardProjects(projects), [projects]);
  const taskStatusByTaskKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of groups) {
      for (const entry of group.entries) {
        if (entry.remoteSessionId) continue;
        map.set(teamRoomTaskKey(entry, entry.taskId), agentManagerStatusLabel(format, entry.status));
      }
    }
    return map;
  }, [format, groups]);
  const automationTitleById = useMemo(
    () => new Map(automations.map((automation) => [automation.automationId, automation.title])),
    [automations],
  );

  const effectiveKeyRef = useRef(effectiveKey);
  effectiveKeyRef.current = effectiveKey;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  /** The list, or on the Board the selected card (its single Tab stop). */
  const focusCurrent = useCallback((options?: FocusOptions) => {
    if (layoutRef.current === "board") {
      const key = effectiveKeyRef.current;
      const card = key ? document.getElementById(agentManagerOptionId(key)) : null;
      const target = card ?? boardRef.current?.querySelector<HTMLElement>("[role='option']") ?? listRef.current;
      target?.focus(options);
      return;
    }
    listRef.current?.focus(options);
  }, []);
  useEffect(() => {
    focusCurrent({ preventScroll: true });
    return addAgentManagerFocusListener(() => focusCurrent());
  }, [focusCurrent]);
  useEffect(
    () => addAgentManagerApprovalShortcutListener((action) => actionsRef.current.approval?.(action) ?? false),
    [],
  );
  useEffect(() => {
    if (!selected || board) return;
    document.getElementById(listRef.current?.getAttribute("aria-activedescendant") ?? "")?.scrollIntoView({
      block: "nearest",
    });
  }, [board, selected]);

  const openEntry = useCallback(
    (entry: AgentManagerEntry) =>
      onOpenTask(entry.workspacePath, entry.taskId, entry.workspaceIdentity, entry.remoteSessionId),
    [onOpenTask],
  );
  const archiveEntry = useCallback(
    (entry: AgentManagerEntry) => {
      void archiveTargets([
        { task: agentManagerTaskMeta(entry), ...(entry.remoteSessionId ? { remoteSessionId: entry.remoteSessionId } : {}) },
      ]).then(() => focusCurrent({ preventScroll: true }));
    },
    [archiveTargets, focusCurrent],
  );
  const baseServices = useBaseWorkspaceServices();
  const markCompleted = useCallback(
    (entry: AgentManagerEntry) => {
      void setTaskTargetCompleted(
        {
          task: agentManagerTaskMeta(entry),
          ...(entry.remoteSessionId ? { remoteSessionId: entry.remoteSessionId } : {}),
        },
        true,
        baseServices,
      )
        .then(() => announce(format("agentManager.board.markedCompleted", { title: entry.title || format("agentManager.untitled") })))
        .catch((error: unknown) => {
          logger.warn("[agent-manager] mark as completed failed", error);
          toast(format("agentManager.board.completeFailed"));
        });
    },
    [baseServices, format],
  );
  const selectFromPointer = useCallback((key: string) => {
    setSelectedKey(key);
    setDetailDismissed(false);
  }, []);

  const apple = isAppleKeyboardPlatform();
  const shortcuts = {
    open: "↩",
    stop: apple ? "⌘." : "Ctrl+.",
    archive: apple ? "⌘⌫" : "Ctrl+Backspace",
    approve: useShortcutCommandLabel("approvePendingRequest"),
    deny: useShortcutCommandLabel("denyPendingRequest"),
  };

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const primary = apple ? event.metaKey : event.ctrlKey;
    const index = effectiveKey ? orderedKeys.indexOf(effectiveKey) : -1;
    const move = (next: number) => {
      const key = orderedKeys[Math.min(Math.max(next, 0), orderedKeys.length - 1)];
      if (key) setSelectedKey(key);
    };
    const BOARD_MOVES: Record<string, AgentBoardMove> = {
      ArrowDown: "down", ArrowUp: "up", ArrowLeft: "left", ArrowRight: "right", Home: "home", End: "end",
    };
    const boardMove: AgentBoardMove | null = !board || primary || event.altKey ? null : (BOARD_MOVES[event.key] ?? null);
    if (boardMove) {
      const key = moveAgentBoardSelection(boardColumns, effectiveKey, boardMove);
      if (key) setSelectedKey(key);
    } else if (event.key === "ArrowDown" && !primary) move(index + 1);
    else if (event.key === "ArrowUp" && !primary) move(index - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(orderedKeys.length - 1);
    else if (event.key === "Enter" && selected) openEntry(selected);
    else if (event.key === "." && primary) actionsRef.current.stop?.();
    else if (event.key === "Backspace" && primary && selected) archiveEntry(selected);
    else if (event.key === "Escape") onClose();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const summary = agentManagerSummaryText(format, counts);
  const selectedColumn = board && selected
    ? boardColumns.find((column) => column.cards.some((card) => card.entry.key === selected.key))?.id
    : undefined;
  const selectedWatch = selected && !selected.remoteSessionId ? findWatch(selected) : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row" data-testid="agent-manager">
      <PageShell width="full" className="min-h-0 flex-1 gap-4">
        <div className="flex shrink-0 flex-col gap-3 border-b border-border/75 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p aria-live="polite" className={`${PAGE_PROSE_CLASS} text-ui-sm text-foreground-subtle`}>
              {summary}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                value={layout}
                onValueChange={(value) => setLayout(value as "list" | "board" | "graph")}
                label={format("agentManager.layout.label")}
                options={[
                  { value: "list", label: format("agentManager.layout.list"), testId: "agent-manager-layout-list" },
                  { value: "board", label: format("agentManager.layout.board"), testId: "agent-manager-layout-board" },
                  { value: "graph", label: "Graph", testId: "agent-manager-layout-graph" },
                ]}
              />
              <AgentManagerScopeControls
                format={format}
                options={scopeOptions}
                projectFilter={projectFilter}
                hostFilter={hostFilter}
                onProjectFilter={setProjectFilter}
                onHostFilter={setHostFilter}
                {...(board ? {} : { groupBy, onGroupBy: setGroupBy })}
              />
            </div>
          </div>
          {board ? null : (
            <div className="flex shrink-0 flex-col gap-1.5">
              <h2 className="text-ui-lg font-medium text-foreground">Recent and active runs</h2>
              <div role="group" aria-label={format("agentManager.filterLabel")} className="flex flex-wrap gap-1">
                {AGENT_MANAGER_FILTERS.map((candidate) => (
                  <button
                    key={candidate}
                    type="button"
                    aria-pressed={filter === candidate}
                    data-testid={`agent-manager-filter-${candidate}`}
                    onClick={() => setFilter(candidate)}
                    className={cn(
                      "h-7 rounded-lg border px-2.5 text-ui-sm transition-colors",
                      filter === candidate
                        ? "border-border-hover bg-selected font-semibold text-foreground dark:bg-card-selected"
                        : "border-transparent text-foreground-subtle hover:bg-hover hover:text-foreground",
                    )}
                  >
                    {format("agentManager.filter.withCount", { label: format(`agentManager.filter.${candidate}`), count: counts[candidate] })}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        {board ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <AgentManagerBoard
              columns={boardColumns}
              selectedKey={effectiveKey}
              format={format}
              now={now}
              boardRef={boardRef}
              onSelect={selectFromPointer}
              onOpen={openEntry}
              onKeyDown={handleListKeyDown}
              onMarkCompleted={markCompleted}
            />
          </div>
        ) : layout === "graph" ? (
          <AgentTopologyGraphView
            groups={visibleGroups}
            selectedKey={effectiveKey}
            onSelect={selectFromPointer}
            onOpen={openEntry}
          />
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto [scrollbar-gutter:stable]">
            {entries.length > 0 || visibleGroups.length > 0 ? (
              <AgentManagerList
                groups={visibleGroups}
                groupBy={groupBy}
                collapsedKeys={collapsedKeys}
                onToggleGroup={toggleGroup}
                selectedKey={effectiveKey}
                format={format}
                now={now}
                listRef={listRef}
                onSelect={(key) => {
                  setSelectedKey(key);
                  setDetailDismissed(false);
                  listRef.current?.focus({ preventScroll: true });
                }}
                onOpen={openEntry}
                onKeyDown={handleListKeyDown}
              />
            ) : (
              <div ref={listRef} tabIndex={-1} role="status" onKeyDown={handleListKeyDown} className="rounded-xl py-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                <Empty
                  className="items-start px-2 py-1 text-left"
                  icon={<BotIcon aria-hidden="true" />}
                  title={format(groups.length > 0 && !board ? "agentManager.empty.filtered" : board ? "agentManager.empty.board" : "agentManager.empty.all")}
                  description="Start a new task to watch its progress, approvals, and subagents here."
                  action={onNewTask ? <Button type="button" size="default" data-testid="agent-manager-empty-new-task" onClick={onNewTask}>New task</Button> : undefined}
                />
              </div>
            )}
            <AgentManagerAttempts projectLabelByKey={projectLabelByKey} />
            <AgentManagerTerminalAgents />
            <AgentManagerTeamBoard projects={localTeamBoardProjects} />
            <AgentManagerMachineQueue />
            <AgentManagerWorkLedger projects={localTeamBoardProjects} />
            {experimentalTools && <AgentManagerTeamRooms projects={localTeamBoardProjects} taskStatusByTaskKey={taskStatusByTaskKey} onOpenTask={onOpenTask} />}
            <AgentManagerScheduled automations={automations} projectLabelByKey={projectLabelByKey} onOpenAutomation={onOpenAutomation} />
          </div>
        )}
      </PageShell>
      {/* The inspector exists only for a selected run (no empty column). */}
      {selected && !detailDismissed ? (
        <aside className="min-h-0 shrink-0 overflow-y-auto border-t border-border p-4 md:w-80 md:border-t-0 md:border-l md:p-5 lg:w-96">
          <AgentManagerDetail
            key={selected.key}
            entry={selected}
            projectLabel={projectLabelByKey.get(selected.projectKey) ?? selected.workspacePath}
            {...(selected.automationId && automationTitleById.get(selected.automationId)
              ? { automationTitle: automationTitleById.get(selected.automationId) }
              : {})}
            now={now}
            actionsRef={actionsRef}
            onOpen={openEntry}
            onArchive={archiveEntry}
            onClose={() => setDetailDismissed(true)}
            shortcuts={shortcuts}
            {...(selectedWatch && board && selectedColumn === "ready"
              ? { extraActions: <AgentBoardMergeAction view={selectedWatch} format={format} /> }
              : {})}
          />
        </aside>
      ) : null}
    </div>
  );
}
