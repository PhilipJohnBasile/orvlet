/* oxlint-disable eslint(max-lines) -- one side pane wiring environment, context, connectors, outputs, changes, servers and background work. */
// Session info side pane tab (specs/session-info-panel.md). A read-mostly projection of one task:
// environment, context accounting, connectors, outputs, changes, servers and background work. It
// reads the task's conversation projection through a session lease and services through hooks;
// stops and compaction send the existing commands. It owns no task state.
import { SessionInfoPullRequestsBody, SessionInfoRelationshipsBody, resolveTaskRelationships } from "@/session-info/SessionInfoLinksBodies.js";
import { useOptionalSettingsSnapshot, useOptionalSettingsUpdate } from "@/hooks/useSettingService.js";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { patchAppearancePreferences } from "@/lib/patchAppearancePreferences.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCwIcon, Settings2Icon } from "lucide-react";
import type { TaskOutput } from "@orvlet/services";
import type { GitRepositorySummary } from "@orvlet/shared";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { Button } from "@/components/ui/button.js";
import { outputOpenTarget } from "@/deliverables/taskOutputsView.js";
import { useProjectEnvironment } from "@/environments/useProjectEnvironment.js";
import { CreatePullRequestDialog } from "@/GitPanePullRequest.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useWorkspaceHomePath } from "@/hooks/useWorkspaceHomePath.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { setPendingSettingsSectionIntent, type SettingsSectionId } from "@/lib/settingsNavigation.js";
import type { OpenBackgroundTasksSideTabRequest, SessionInfoSidePaneTab } from "@/lib/workspaceSidePane.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { useTaskContextData } from "@/task-context/useTaskContextData.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import { buildBackgroundTasksModel } from "@/app-shell/backgroundTasksModel.js";
import { SessionInfoSection } from "./SessionInfoSection.js";
import { ContextSectionBody } from "./SessionInfoContextSection.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { SessionInfoConnectorsBody, useSessionConnectors } from "./SessionInfoConnectors.js";
import { SessionInfoEnvironmentRows } from "./SessionInfoEnvironmentRows.js";
import { BackgroundTasksList, OutputsList } from "./SessionInfoLists.js";
import { ChangesSummary, SessionInfoChangesBody, SessionInfoServersBody } from "./SessionInfoWorkBodies.js";
import { EMPTY, SmallButton, useNow } from "./sessionInfoControls.js";
import { buildSessionContextView, formatPercent, taskToolCountsByServer } from "./sessionInfoModel.js";
import { useSessionInfoCompact, useSessionInfoStops } from "./useSessionInfoCommands.js";

export interface SessionInfoSidePaneProps {
  tab: SessionInfoSidePaneTab;
  visible: boolean;
  /** The panel's Git summary for this workspace (branch row, Create PR). */
  gitSummary?: GitRepositorySummary | null;
  /** Header label of the workspace's remote target, when it is remote. */
  remoteHostLabel?: string;
  onOpenCodeViewer: (source: CodeViewerSource) => void;
  onOpenBrowserUrl: (url: string) => void;
  onOpenReviewTab?: () => void;
  onOpenBackgroundTasks?: (request: OpenBackgroundTasksSideTabRequest) => void;
}

export const SESSION_INFO_SECTION_IDS = [
  "environment",
  "context",
  "connectors",
  "outputs",
  "changes",
  "pullRequests",
  "servers",
  "background",
  "relationships",
] as const;
export type SessionInfoSectionId = (typeof SESSION_INFO_SECTION_IDS)[number];

const COLLAPSED_STORAGE_KEY = "orvlet.sessionInfo.collapsedSections";

function readCollapsed(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : []);
  } catch {
    return new Set();
  }
}

function writeCollapsed(collapsed: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify([...collapsed]));
  } catch {
    // View memory only; a blocked storage keeps the default layout.
  }
}

export const SessionInfoSidePane = memo(function SessionInfoSidePane(props: SessionInfoSidePaneProps) {
  const { tab } = props;
  const scope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    }),
    [tab.remoteSessionId, tab.workspaceIdentity, tab.workspacePath],
  );
  return (
    <V4PaneConversationProvider scope={scope}>
      <SessionInfoPaneContents {...props} />
    </V4PaneConversationProvider>
  );
});

export const SessionInfoPaneContents = memo(function SessionInfoContents({
  tab,
  visible,
  gitSummary,
  remoteHostLabel,
  onOpenCodeViewer,
  onOpenBrowserUrl,
  onOpenReviewTab,
  onOpenBackgroundTasks,
}: SessionInfoSidePaneProps) {
  const { intl } = useOrvletIntl();
  const { layer, sendCommand } = useV4Conversation();
  const [lease, setLease] = useState<SessionLease | null>(null);
  useEffect(() => {
    const nextLease = layer.acquire(tab.rootSessionId);
    setLease(nextLease);
    return () => nextLease.release();
  }, [layer, tab.rootSessionId]);
  const snapshot = useConversationProjection(lease).snapshot;

  const [collapsed, setCollapsed] = useState<Set<string>>(() => readCollapsed());
  const toggleSection = useCallback((id: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      writeCollapsed(next);
      return next;
    });
  }, []);
  const isOpen = (id: SessionInfoSectionId) => !collapsed.has(id);
  // Row 3196: the user can hide rows from a row's context menu or from Settings > Appearance.
  const updateSettings = useOptionalSettingsUpdate();
  const appearance = useOptionalSettingsSnapshot()?.appearancePreferences;
  const hiddenRows = useMemo(() => new Set(appearance?.sessionInfoHiddenRows ?? []), [appearance?.sessionInfoHiddenRows]);
  const hideRow = useCallback(
    (id: string) => {
      patchAppearancePreferences(
        normalizeAppearancePreferences(appearance ?? {}),
        { sessionInfoHiddenRows: [...hiddenRows, id] },
        updateSettings,
      );
    },
    [appearance, hiddenRows, updateSettings],
  );

  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const openSettings = useCallback(
    (section: SettingsSectionId) => {
      setPendingSettingsSectionIntent(section);
      openSettingsTab?.();
    },
    [openSettingsTab],
  );
  const homePath = useWorkspaceHomePath({
    workspacePath: tab.workspacePath,
    workspaceIdentity: tab.workspaceIdentity ?? null,
    remoteSessionId: tab.remoteSessionId ?? null,
  });

  // Context
  const contextView = useMemo(() => buildSessionContextView(snapshot?.usage?.contextWindow), [snapshot?.usage?.contextWindow]);
  const compacting = snapshot?.control?.activeWorks?.some((work) => work.kind === "compact") ?? false;
  const compactAllowed = snapshot?.availability?.compact ? snapshot.availability.compact.allowed : true;
  const compact = useSessionInfoCompact({ sendCommand, sessionId: tab.rootSessionId, inputRouting: snapshot?.inputRouting });

  // Connectors
  const [connectorRefresh, setConnectorRefresh] = useState(0);
  const connectors = useSessionConnectors({
    tab,
    enabled: visible && isOpen("connectors"),
    refreshKey: connectorRefresh,
    disabledServers: snapshot?.config?.disabledMcpServers,
  });
  const taskToolCounts = useMemo(() => taskToolCountsByServer(contextView), [contextView]);
  const services = useOptionalServices();
  const connectorHandlers = useMemo(
    () =>
      services?.mcpSyncService
        ? {
            onToggle: async (server: string, enabled: boolean) => {
              const ack = await sendCommand(
                createCommandEnvelope({
                  type: "setTaskMcpServerEnabled",
                  payload: { server, enabled },
                  sessionId: tab.rootSessionId,
                }),
              );
              if (ack.status !== "accepted" && ack.status !== "noop" && ack.status !== "duplicate") {
                throw new Error(`Could not change the connector: ${ack.reasonCode ?? ack.status}`);
              }
            },
            onReconnect: async () => {
              await services.mcpSyncService.listWorkspaceMcpServerStatuses({
                workspacePath: tab.workspacePath,
                ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
                mode: "connect",
              });
              setConnectorRefresh((value) => value + 1);
            },
            onOpenSettings: () => openSettings("mcp"),
          }
        : undefined,
    [openSettings, sendCommand, services, tab.rootSessionId, tab.workspaceIdentity, tab.workspacePath],
  );

  // Outputs and changes
  const taskContext = useTaskContextData(
    {
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
      sessionId: tab.rootSessionId,
    },
    visible && (isOpen("outputs") || isOpen("changes")),
  );
  const [outputsExpanded, setOutputsExpanded] = useState(false);
  const opener = useArtifactOpener();
  const confirm = useConfirmDialog();
  const openOutput = useCallback(
    async (output: TaskOutput) => {
      const target = outputOpenTarget(output, tab.workspacePath);
      if (!target) return;
      if (target.type !== "link" && target.outsideWorkspace) {
        const approved = await confirm({
          title: "Open a file outside this project?",
          description: `This output points to ${target.path}, which is not inside this project.`,
          confirmLabel: "Open",
        });
        if (!approved) return;
      }
      if (target.type === "artifact" && opener?.available) {
        opener.open({ kind: "file", path: target.path, title: target.title }, { taskId: tab.rootSessionId });
      } else if (target.type === "link") {
        onOpenBrowserUrl(target.url);
      } else {
        onOpenCodeViewer({ type: "file", title: target.title, path: target.path });
      }
    },
    [confirm, onOpenBrowserUrl, onOpenCodeViewer, opener, tab.rootSessionId, tab.workspacePath],
  );
  const [prDialogOpen, setPrDialogOpen] = useState(false);
  // Row 3196: pull requests and related tasks come from the task list the sidebar already holds.
  const taskMetas = useTaskQueryCacheStore((state) => state.taskMetaByEntityKey);
  const thisTask = taskMetas[buildTaskEntityKey({ taskId: tab.rootSessionId, workspacePath: tab.workspacePath, ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}) })] as OrvletTaskMeta | undefined;
  const taskPullRequests = thisTask?.pullRequests ?? [];
  const relationships = useMemo(
    () =>
      resolveTaskRelationships(
        thisTask,
        Object.values(taskMetas).filter((entry) => entry.workspacePath === tab.workspacePath) as OrvletTaskMeta[],
      ),
    [tab.workspacePath, taskMetas, thisTask],
  );

  // Servers and background tasks
  const environment = useProjectEnvironment({
    workspacePath: tab.remoteSessionId ? null : tab.workspacePath,
    workspaceIdentity: tab.workspaceIdentity ?? null,
  });
  const runningServers = useMemo(
    () => environment.runs.filter((run) => run.kind === "server" && run.status === "running"),
    [environment.runs],
  );
  const { stopState, stopWork, stopServer } = useSessionInfoStops({ sendCommand, sessionId: tab.rootSessionId, environment });
  const backgroundModel = useMemo(
    () =>
      buildBackgroundTasksModel({
        backgroundWorks: snapshot?.backgroundWorks ?? EMPTY,
        runningSubagents: snapshot?.subagents?.running ?? EMPTY,
        workflowRuns: snapshot?.workflowRuns?.runs ?? EMPTY,
        retainedCommands: EMPTY,
        retainedAgents: EMPTY,
        // Environment servers are listed under Servers.
        environmentRuns: EMPTY,
        pullRequest: null,
        ...(snapshot?.config?.model ? { sessionModel: snapshot.config.model } : {}),
      }),
    [snapshot?.backgroundWorks, snapshot?.config?.model, snapshot?.subagents, snapshot?.workflowRuns],
  );
  const runningTasks = backgroundModel.running.filter(
    (item) => item.status === "running" || item.status === "watching" || item.status === "paused",
  );
  const [tasksExpanded, setTasksExpanded] = useState(false);
  const now = useNow(visible && isOpen("background") && runningTasks.some((item) => item.status === "running"));
  const outputs = taskContext.outputs;

  return (
    <div data-testid="session-info-pane" className="flex size-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2.5">
        <h2 className="min-w-0 flex-1 truncate text-ui-base font-semibold text-foreground">
          {intl.formatMessage({ id: "sidePane.sessionInfo" })}
        </h2>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <SessionInfoSection
          id="environment"
          hidden={hiddenRows.has("environment")}
          onHide={hideRow}
          title="Environment"
          expanded={isOpen("environment")}
          onToggle={toggleSection}
          actions={
            <SmallButton label="Environment settings" testId="session-info-environment-settings" onClick={() => openSettings("environments")}>
              <Settings2Icon />
            </SmallButton>
          }
        >
          <SessionInfoEnvironmentRows
            tab={tab}
            {...(gitSummary !== undefined ? { gitSummary } : {})}
            {...(remoteHostLabel ? { remoteHostLabel } : {})}
            homePath={homePath}
          />
        </SessionInfoSection>

        <SessionInfoSection
          id="context"
          hidden={hiddenRows.has("context")}
          onHide={hideRow}
          title="Context"
          expanded={isOpen("context")}
          onToggle={toggleSection}
          summary={contextView ? `${formatPercent(contextView.usedPercent)} used` : undefined}
        >
          <ContextSectionBody
            view={contextView}
            compactDisabled={!contextView || compacting || compact.pending || !compactAllowed}
            compacting={compacting || compact.pending}
            homePath={homePath}
            onCompact={compact.compactNow}
          />
        </SessionInfoSection>

        <SessionInfoSection
          id="connectors"
          hidden={hiddenRows.has("connectors")}
          onHide={hideRow}
          title="Connectors"
          expanded={isOpen("connectors")}
          onToggle={toggleSection}
          summary={connectors.statuses ? String(connectors.rows.length) : undefined}
          actions={
            <>
              <SmallButton label="Refresh connectors" testId="session-info-connectors-refresh" onClick={() => setConnectorRefresh((value) => value + 1)}>
                <RefreshCwIcon />
              </SmallButton>
              <SmallButton label="MCP settings" testId="session-info-connectors-settings" onClick={() => openSettings("mcp")}>
                <Settings2Icon />
              </SmallButton>
            </>
          }
        >
          <SessionInfoConnectorsBody
            connectors={connectors}
            taskToolCounts={taskToolCounts}
            handlers={connectorHandlers}
          />
        </SessionInfoSection>

        <SessionInfoSection
          id="outputs"
          hidden={hiddenRows.has("outputs")}
          onHide={hideRow}
          title="Outputs"
          expanded={isOpen("outputs")}
          onToggle={toggleSection}
          summary={outputs.status === "ready" ? String(outputs.value.length) : undefined}
        >
          {outputs.status === "ready" ? (
            outputs.value.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle">No outputs yet.</p>
            ) : (
              <OutputsList
                outputs={outputs.value}
                expanded={outputsExpanded}
                onToggleExpanded={() => setOutputsExpanded((value) => !value)}
                onOpen={(output) => void openOutput(output)}
              />
            )
          ) : (
            <p className="text-ui-sm text-foreground-subtle">
              {outputs.status === "loading" ? "Loading…" : outputs.status === "error" ? "Could not read the outputs." : "Outputs are unavailable here."}
            </p>
          )}
        </SessionInfoSection>

        <SessionInfoSection
          id="changes"
          hidden={hiddenRows.has("changes")}
          onHide={hideRow}
          title="Changes"
          expanded={isOpen("changes")}
          onToggle={toggleSection}
          summary={<ChangesSummary changes={taskContext.changes} />}
        >
          <SessionInfoChangesBody
            changes={taskContext.changes}
            isRepository={Boolean(gitSummary?.isRepository)}
            {...(onOpenReviewTab ? { onOpenReviewTab } : {})}
            onCreatePullRequest={() => setPrDialogOpen(true)}
          />
        </SessionInfoSection>

        <SessionInfoSection
          id="pullRequests"
          hidden={hiddenRows.has("pullRequests")}
          onHide={hideRow}
          title="Pull requests"
          expanded={isOpen("pullRequests")}
          onToggle={toggleSection}
          summary={taskPullRequests.length > 0 ? String(taskPullRequests.length) : undefined}
        >
          <SessionInfoPullRequestsBody links={taskPullRequests} onOpenUrl={onOpenBrowserUrl} />
        </SessionInfoSection>

        <SessionInfoSection
          id="servers"
          hidden={hiddenRows.has("servers")}
          onHide={hideRow}
          title="Servers"
          expanded={isOpen("servers")}
          onToggle={toggleSection}
          summary={runningServers.length > 0 ? String(runningServers.length) : undefined}
        >
          <SessionInfoServersBody
            remote={Boolean(tab.remoteSessionId)}
            runs={runningServers}
            stopState={stopState}
            onOpenUrl={onOpenBrowserUrl}
            onStop={stopServer}
          />
        </SessionInfoSection>

        <SessionInfoSection
          id="background"
          hidden={hiddenRows.has("background")}
          onHide={hideRow}
          title="Background tasks"
          expanded={isOpen("background")}
          onToggle={toggleSection}
          summary={runningTasks.length > 0 ? `${runningTasks.length} running` : undefined}
          actions={
            onOpenBackgroundTasks ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-foreground-subtle"
                data-testid="session-info-open-background-tasks"
                onClick={() =>
                  onOpenBackgroundTasks({
                    workspacePath: tab.workspacePath,
                    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
                    ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
                    rootSessionId: tab.rootSessionId,
                  })
                }
              >
                Open
              </Button>
            ) : undefined
          }
        >
          <BackgroundTasksList
            items={runningTasks}
            finishedCount={backgroundModel.finished.length}
            now={now}
            expanded={tasksExpanded}
            stopState={stopState}
            onToggleExpanded={() => setTasksExpanded((value) => !value)}
            onStop={stopWork}
          />
        </SessionInfoSection>

        <SessionInfoSection
          id="relationships"
          hidden={hiddenRows.has("relationships")}
          onHide={hideRow}
          title="Relationships"
          expanded={isOpen("relationships")}
          onToggle={toggleSection}
          summary={relationships.children.length + (relationships.parent ? 1 : 0) + (relationships.forkedFrom ? 1 : 0) || undefined}
        >
          <SessionInfoRelationshipsBody
            relationships={relationships}
            onOpenTask={(taskId) => requestOpenTaskForApproval({ taskId, workspacePath: tab.workspacePath, ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}) })}
          />
        </SessionInfoSection>
      </div>
      <CreatePullRequestDialog
        open={prDialogOpen}
        onOpenChange={setPrDialogOpen}
        workspacePath={tab.workspacePath}
        {...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {})}
        branchName={gitSummary?.branchName ?? null}
        onCreated={() => undefined}
      />
    </div>
  );
});
