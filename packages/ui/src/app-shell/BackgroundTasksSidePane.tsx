/* oxlint-disable eslint(max-lines) -- the pane wires the row list, filter, meaning search, summaries and actions for one tab. */
// Background tasks side pane tab (specs/background-tasks.md). Reads the task's conversation
// projection through a session lease, the project's environment runs and the task's pull request
// watch; stops go through the existing stop commands. It owns no task state.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIcon } from "lucide-react";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { setPendingSettingsSectionIntent, type SettingsSectionId } from "@/lib/settingsNavigation.js";
import { openEnvironmentRunOutput } from "@/environments/EnvironmentRunOutputDialog.js";
import { useProjectEnvironment } from "@/environments/useProjectEnvironment.js";
import { describePullRequestWatch } from "@/pull-request-watch/PullRequestWatchBadge.js";
import { useTaskPullRequestWatch } from "@/pull-request-watch/pullRequestWatchStore.js";
import type {
  BackgroundTasksSidePaneTab,
  OpenBackgroundBashSideTabRequest,
  OpenScopedSubagentSideTabRequest,
  OpenScopedWorkflowRunSideTabRequest,
} from "@/lib/workspaceSidePane.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import { BackgroundTasksFilterBar, BackgroundTasksNoMatch, useBackgroundTaskRestart } from "@/app-shell/BackgroundTasksFilterBar.js";
import { backgroundTaskAskRestartable, backgroundTaskRestartRequestText, backgroundTaskRestartable } from "@/app-shell/backgroundTasksFilter.js";
import {
  buildBackgroundTasksModel,
  filterBackgroundTaskItems,
  filterBackgroundTaskItemsBySession,
  rememberBackgroundAgents,
  rememberBackgroundCommands,
  type BackgroundTaskItem,
  type RetainedBackgroundAgent,
  type RetainedBackgroundCommand,
} from "@/app-shell/backgroundTasksModel.js";
import { useBackgroundSessionSearch } from "@/hooks/useBackgroundSessionSearch.js";
import { AgentUsageProbe, useBackgroundAgentUsage } from "@/app-shell/BackgroundAgentUsageProbe.js";
import { BackgroundTaskRow, type BackgroundTaskRowActions } from "@/app-shell/BackgroundTaskRow.js";
import { SessionInfoConnectorsBody, useSessionConnectors } from "@/session-info/SessionInfoConnectors.js";
import { buildSessionContextView, taskToolCountsByServer } from "@/session-info/sessionInfoModel.js";

export interface BackgroundTasksSidePaneProps {
  tab: BackgroundTasksSidePaneTab;
  visible: boolean;
  onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
  onOpenSubagentSession: (request: OpenScopedSubagentSideTabRequest) => void;
  onOpenWorkflowRun?: (request: OpenScopedWorkflowRunSideTabRequest) => void;
  onOpenBrowserUrl: (url: string) => void;
  onOpenTerminalAt?: (cwd: string) => void;
}

export const BackgroundTasksSidePane = memo(function BackgroundTasksSidePane(
  props: BackgroundTasksSidePaneProps,
) {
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
      <BackgroundTasksContents {...props} />
    </V4PaneConversationProvider>
  );
});

const EMPTY: readonly never[] = [];

function useNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

function describeRejectedAck(ack: CommandAck): string {
  return ack.message?.trim() || ack.reasonCode || ack.status;
}

const BackgroundTasksContents = memo(function BackgroundTasksContents({
  tab,
  visible,
  onOpenBackgroundBash,
  onOpenSubagentSession,
  onOpenWorkflowRun,
  onOpenBrowserUrl,
  onOpenTerminalAt,
}: BackgroundTasksSidePaneProps) {
  const { intl } = useOrvletIntl();
  const platform = usePlatform();
  const { layer, sendCommand } = useV4Conversation();
  const [lease, setLease] = useState<SessionLease | null>(null);
  useEffect(() => {
    const nextLease = layer.acquire(tab.rootSessionId);
    setLease(nextLease);
    return () => nextLease.release();
  }, [layer, tab.rootSessionId]);
  const snapshot = useConversationProjection(lease).snapshot;
  const backgroundWorks = snapshot?.backgroundWorks ?? EMPTY;
  const environment = useProjectEnvironment({
    workspacePath: tab.remoteSessionId ? null : tab.workspacePath,
    workspaceIdentity: tab.workspaceIdentity ?? null,
  });
  const watch = useTaskPullRequestWatch({
    workspacePath: tab.workspacePath,
    workspaceIdentity: tab.workspaceIdentity ?? null,
    taskId: tab.rootSessionId,
  });

  // Row 2069: the chat's MCP servers live in this background-work panel too, with the same per-chat
  // toggle, reconnect and sign-in/edit actions as Session info.
  const services = useOptionalServices();
  const [connectorRefresh, setConnectorRefresh] = useState(0);
  const connectors = useSessionConnectors({
    tab,
    enabled: visible,
    refreshKey: connectorRefresh,
    disabledServers: snapshot?.config?.disabledMcpServers,
  });
  const contextView = useMemo(() => buildSessionContextView(snapshot?.usage?.contextWindow), [snapshot?.usage?.contextWindow]);
  const taskToolCounts = useMemo(() => taskToolCountsByServer(contextView), [contextView]);
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const openSettings = useCallback(
    (section: SettingsSectionId) => {
      setPendingSettingsSectionIntent(section);
      openSettingsTab?.();
    },
    [openSettingsTab],
  );
  const connectorHandlers = useMemo(() => {
    const mcp = services?.mcpSyncService;
    if (!mcp) return undefined;
    return {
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
        await mcp.listWorkspaceMcpServerStatuses({
          workspacePath: tab.workspacePath,
          ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
          mode: "connect",
        });
        setConnectorRefresh((value) => value + 1);
      },
      onOpenSettings: () => openSettings("mcp"),
    };
  }, [openSettings, sendCommand, services, tab.rootSessionId, tab.workspaceIdentity, tab.workspacePath]);

  // View memory only: commands seen running stay listed after the runtime drops their summary.
  const [retained, setRetained] = useState<RetainedBackgroundCommand[]>([]);
  const [retainedAgents, setRetainedAgents] = useState<RetainedBackgroundAgent[]>([]);
  useEffect(() => setRetained([]), [tab.rootSessionId]);
  useEffect(() => setRetainedAgents([]), [tab.rootSessionId]);
  useEffect(() => {
    setRetained((current) => rememberBackgroundCommands(current, backgroundWorks));
  }, [backgroundWorks]);
  useEffect(() => {
    setRetainedAgents((current) => rememberBackgroundAgents(current, backgroundWorks));
  }, [backgroundWorks]);
  const [clearedKeys, setClearedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [filterText, setFilterText] = useState("");
  const [meaningText, setMeaningText] = useState("");
  const [meaningSessionIds, setMeaningSessionIds] = useState<ReadonlySet<string> | null>(null);
  const meaning = useBackgroundSessionSearch();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [finalStatus, setFinalStatus] = useState<Record<string, string | null>>({});
  const [stopState, setStopState] = useState<Record<string, { pending: boolean; error?: string }>>({});

  const { agentUsage, agentSessionIds, handleAgentUsage } = useBackgroundAgentUsage(backgroundWorks, snapshot?.subagents);

  const pullRequest = useMemo(() => {
    if (!watch) return null;
    const described = describePullRequestWatch(watch);
    const finished = watch.paused?.reason === "merged" || watch.paused?.reason === "closed";
    return { number: watch.number, url: watch.url, label: described.label, finished, paused: described.paused };
  }, [watch]);
  const model = useMemo(
    () =>
      buildBackgroundTasksModel({
        backgroundWorks,
        runningSubagents: snapshot?.subagents?.running ?? EMPTY,
        workflowRuns: snapshot?.workflowRuns?.runs ?? EMPTY,
        retainedCommands: retained,
        retainedAgents,
        environmentRuns: environment.runs,
        pullRequest,
        clearedKeys,
        agentUsage,
        ...(snapshot?.config?.model ? { sessionModel: snapshot.config.model } : {}),
      }),
    [
      agentUsage,
      backgroundWorks,
      clearedKeys,
      environment.runs,
      pullRequest,
      retained,
      retainedAgents,
      snapshot?.config?.model,
      snapshot?.subagents,
      snapshot?.workflowRuns,
    ],
  );
  const hasRunning = model.running.some((item) => item.status === "running");
  const hasRunningAgents = model.running.some((item) => item.status === "running" && item.agents?.length);
  const now = useNow(visible && (hasRunning || hasRunningAgents));

  // Focus request from a tool card or the composer: expand that command and bring it into view.
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!tab.focusWorkId) return;
    const key = `command:${tab.focusWorkId}`;
    setExpanded((current) => new Set(current).add(key));
    const frame = requestAnimationFrame(() => {
      const row = listRef.current?.querySelector<HTMLElement>(
        `[data-background-task-key="${CSS.escape(key)}"] > button`,
      );
      row?.scrollIntoView({ block: "nearest" });
      row?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [tab.focusRequest, tab.focusWorkId]);

  const toggle = useCallback((key: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const handleFinalStatus = useCallback((key: string, status: string | null) => {
    setFinalStatus((current) => (current[key] === status ? current : { ...current, [key]: status }));
  }, []);

  const stop = useCallback(
    (item: BackgroundTaskItem) => {
      const target = item.stop;
      if (!target) return;
      setStopState((current) => ({ ...current, [item.key]: { pending: true } }));
      const done = (error?: string) =>
        setStopState((current) => ({ ...current, [item.key]: { pending: false, ...(error ? { error } : {}) } }));
      if (target.kind === "environment") {
        void environment
          .perform(intl.formatMessage({ id: "backgroundTasks.stopEnvironment" }, { name: item.title }), (service) =>
            service.cancelRun({ runId: target.runId }),
          )
          // A refusal is already reported by `perform` (toast and the environment panel).
          .then(() => done());
        return;
      }
      // The same command the conversation's cards send; CommandInbox admission and routing are unchanged.
      void sendCommand(
        createCommandEnvelope({
          type: "cancelBackgroundWork",
          payload: { workId: target.workId },
          sessionId: tab.rootSessionId,
        }),
      )
        .then((ack) => {
          if (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate") {
            done();
            return;
          }
          logger.warn("[background-tasks] Stop was rejected", { status: ack.status, reasonCode: ack.reasonCode });
          done(describeRejectedAck(ack));
        })
        .catch((cause: unknown) => {
          const message = cause instanceof Error ? cause.message : String(cause);
          logger.warn("[background-tasks] Stop failed", { error: message });
          done(message);
        });
    },
    [environment, intl, sendCommand, tab.rootSessionId],
  );

  const restart = useBackgroundTaskRestart(environment, intl);
  // Shell, agent and workflow rows: ask the task's agent in a normal follow-up (tool approvals unchanged).
  const askRestart = useCallback(
    (item: BackgroundTaskItem) => {
      const text = backgroundTaskRestartRequestText(item);
      if (!text) return;
      void sendCommand(createCommandEnvelope({ type: "sendText", sessionId: tab.rootSessionId, payload: { text } }))
        .then((ack) => {
          if (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate") return;
          logger.warn("[background-tasks] Restart request was rejected", { status: ack.status, reasonCode: ack.reasonCode });
          toast(describeRejectedAck(ack), { variant: "warning" });
        })
        .catch((cause: unknown) => {
          const message = cause instanceof Error ? cause.message : String(cause);
          logger.warn("[background-tasks] Restart request failed", { error: message });
          toast(message, { variant: "warning" });
        });
    },
    [sendCommand, tab.rootSessionId],
  );
  const remove = useCallback((item: BackgroundTaskItem) => {
    setClearedKeys((current) => new Set(current).add(item.key));
  }, []);

  const searchByMeaning = useCallback(async () => {
    const query = meaningText.trim();
    if (!query) return;
    const sessions = [...model.running, ...model.finished]
      .filter((item) => item.kind === "agent" && item.agent)
      .map((item) => ({ sessionId: item.agent!.childSessionId, title: item.title }));
    const result = await meaning.search({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      query,
      sessions,
      limit: 50,
    });
    if (!result?.available) {
      setMeaningSessionIds(null);
      return;
    }
    setMeaningSessionIds(new Set(result.matches.map((match) => match.sessionId)));
  }, [meaning, meaningText, model.finished, model.running, tab.workspaceIdentity, tab.workspacePath]);

  const summarizeLocally = useCallback(
    (item: BackgroundTaskItem) => {
      if (!item.agent) return;
      void meaning.summarize({
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        sessionId: item.agent.childSessionId,
      });
    },
    [meaning, tab.workspaceIdentity, tab.workspacePath],
  );

  const copyCommand = useCallback(
    (item: BackgroundTaskItem) => {
      if (!item.command) return;
      void navigator.clipboard
        .writeText(item.command)
        .then(() => toast(intl.formatMessage({ id: "backgroundTasks.copied" }), { variant: "info" }))
        .catch((cause: unknown) => {
          logger.warn("[background-tasks] Copy failed", { error: cause instanceof Error ? cause.message : String(cause) });
          toast(intl.formatMessage({ id: "backgroundTasks.copyFailed" }), { variant: "warning" });
        });
    },
    [intl],
  );

  const actionsFor = useCallback(
    (item: BackgroundTaskItem): BackgroundTaskRowActions => {
      const actions: BackgroundTaskRowActions = {};
      if (item.stop) actions.onStop = stop;
      if (item.command) actions.onCopyCommand = copyCommand;
      if (backgroundTaskRestartable(item) && environment.ref) actions.onRestart = restart;
      else if (backgroundTaskAskRestartable(item)) actions.onRestart = askRestart;
      if (item.status !== "running" && item.status !== "watching" && item.kind !== "pull-request") actions.onRemove = remove;
      if (item.kind === "command" && item.workId && onOpenBackgroundBash) {
        const workId = item.workId;
        actions.onOpenOutput = () =>
          onOpenBackgroundBash({
            workspacePath: tab.workspacePath,
            ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
            ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
            rootSessionId: tab.rootSessionId,
            sessionId: tab.rootSessionId,
            workId,
            title: item.title,
          });
      }
      if (item.kind === "agent" && item.agent) {
        const agent = item.agent;
        actions.onSummarizeLocally = summarizeLocally;
        actions.onOpenOutput = () =>
          onOpenSubagentSession({
            workspacePath: tab.workspacePath,
            ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
            ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
            rootSessionId: tab.rootSessionId,
            parentSessionId: tab.rootSessionId,
            childSessionId: agent.childSessionId,
            subagentType: agent.subagentType,
            title: item.title,
          });
      }
      if (item.kind === "workflow" && item.workflow?.toolCallId && onOpenWorkflowRun) {
        const workflow = item.workflow;
        const toolCallId = workflow.toolCallId!;
        actions.onOpenOutput = () =>
          onOpenWorkflowRun({
            workspacePath: tab.workspacePath,
            ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
            ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
            parentSessionId: tab.rootSessionId,
            toolCallId,
            runId: workflow.runId,
            ...(workflow.workflowName ? { workflowName: workflow.workflowName } : {}),
          });
      }
      if (item.kind === "environment" && item.environment) {
        const runId = item.environment.runId;
        actions.onOpenOutput = () => openEnvironmentRunOutput(runId, item.title);
        const url = item.environment.url;
        if (url && item.status === "running") actions.onOpenInBrowser = () => onOpenBrowserUrl(url);
        const cwd = item.environment.cwd;
        if (onOpenTerminalAt) actions.onOpenInTerminal = () => onOpenTerminalAt(cwd);
      }
      if (item.kind === "command" && onOpenTerminalAt && !tab.remoteSessionId) {
        actions.onOpenInTerminal = () => onOpenTerminalAt(tab.workspacePath);
      }
      if (item.kind === "pull-request" && item.pullRequest) {
        const url = item.pullRequest.url;
        actions.onOpenOutput = () => platform.openExternal(url);
      }
      return actions;
    },
    [askRestart, copyCommand, environment.ref, remove, restart, onOpenBackgroundBash, onOpenBrowserUrl, onOpenSubagentSession, onOpenTerminalAt, onOpenWorkflowRun, platform, stop, tab, summarizeLocally],
  );

  const outputTarget = useMemo(
    () => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
      sessionId: tab.rootSessionId,
    }),
    [tab.remoteSessionId, tab.rootSessionId, tab.workspaceIdentity, tab.workspacePath],
  );

  const clearFinished = useCallback(() => {
    setClearedKeys((current) => new Set([...current, ...model.finished.map((item) => item.key)]));
    const hasEnvironmentFinished = model.finished.some((item) => item.kind === "environment");
    if (hasEnvironmentFinished && environment.ref) {
      const ref = environment.ref;
      void environment.perform(intl.formatMessage({ id: "backgroundTasks.clearFinished" }), (service) =>
        service.clearFinishedRuns(ref),
      );
    }
  }, [environment, intl, model.finished]);

  const renderSection = (titleId: string, items: readonly BackgroundTaskItem[]) =>
    items.length === 0 ? null : (
      <section aria-label={intl.formatMessage({ id: titleId })} className="flex flex-col">
        <h3 className="px-2 pb-1 pt-2 text-ui-sm font-medium text-foreground-subtlest">
          {intl.formatMessage({ id: titleId })} · {items.length}
        </h3>
        <ul className="flex flex-col">
          {items.map((item) => (
            <BackgroundTaskRow
              key={item.key}
              item={item}
              now={now}
              expanded={expanded.has(item.key)}
              visible={visible}
              onToggle={toggle}
              actions={actionsFor(item)}
              stopState={stopState[item.key]}
              finalStatus={finalStatus[item.key] ?? null}
              onFinalStatus={handleFinalStatus}
              outputTarget={outputTarget}
              environmentService={environment.service}
              {...(item.agent && meaning.summaries[item.agent.childSessionId] ? { localSummary: meaning.summaries[item.agent.childSessionId]! } : {})}
            />
          ))}
        </ul>
      </section>
    );

  const isEmpty = model.running.length === 0 && model.finished.length === 0;
  const shownRunning = useMemo(
    () => filterBackgroundTaskItemsBySession(filterBackgroundTaskItems(model.running, filterText), meaningSessionIds),
    [filterText, meaningSessionIds, model.running],
  );
  const shownFinished = useMemo(
    () => filterBackgroundTaskItemsBySession(filterBackgroundTaskItems(model.finished, filterText), meaningSessionIds),
    [filterText, meaningSessionIds, model.finished],
  );
  const noMatches = !isEmpty && shownRunning.length === 0 && shownFinished.length === 0;
  const meaningStatus = meaning.searching
    ? intl.formatMessage({ id: "backgroundTasks.meaning.searching" })
    : meaning.result
      ? meaning.result.available
        ? intl.formatMessage({ id: "backgroundTasks.meaning.results" }, { count: String(meaning.result.matches.length) })
        : (meaning.result.errorMessage ?? intl.formatMessage({ id: "backgroundTasks.meaning.unavailable" }))
      : undefined;
  return (
    <div data-testid="background-tasks-pane" className="flex size-full min-h-0 flex-col bg-background">
      {agentSessionIds.map((childSessionId) => (
        <AgentUsageProbe key={childSessionId} childSessionId={childSessionId} onUsage={handleAgentUsage} />
      ))}
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2.5">
        <h2 className="min-w-0 flex-1 truncate text-ui-base font-semibold text-foreground">
          {intl.formatMessage({ id: "backgroundTasks.title" })}
        </h2>
        {hasRunning ? (
          <span className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage(
              { id: "backgroundTasks.runningCount" },
              { count: String(model.running.filter((item) => item.status === "running").length) },
            )}
          </span>
        ) : null}
        {model.finished.length > 0 ? (
          <Button type="button" variant="ghost" size="xs" data-testid="background-tasks-clear" onClick={clearFinished}>
            {intl.formatMessage({ id: "backgroundTasks.clearFinished" })}
          </Button>
        ) : null}
      </div>
      <div data-testid="background-tasks-connectors" className="flex shrink-0 flex-col gap-1 border-b border-border px-4 py-2">
        <div className="flex items-center gap-2">
          <h3 className="min-w-0 flex-1 text-ui-sm font-medium text-foreground-subtlest">MCP servers</h3>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="background-tasks-connectors-refresh"
            onClick={() => setConnectorRefresh((value) => value + 1)}
          >
            Refresh
          </Button>
        </div>
        <SessionInfoConnectorsBody connectors={connectors} taskToolCounts={taskToolCounts} handlers={connectorHandlers} />
      </div>
      {isEmpty ? null : (
        <BackgroundTasksFilterBar
          value={filterText}
          onChange={setFilterText}
          meaningValue={meaningText}
          onMeaningChange={(next) => {
            setMeaningText(next);
            if (!next.trim()) {
              setMeaningSessionIds(null);
              meaning.clearSearch();
            }
          }}
          onSearchByMeaning={() => void searchByMeaning()}
          searching={meaning.searching}
          {...(meaningStatus ? { meaningStatus } : {})}
        />
      )}
      {environment.error ? (
        <div role="alert" className="flex shrink-0 items-center gap-2 px-4 py-2 text-ui-sm text-destructive">
          <span className="min-w-0 flex-1">
            {intl.formatMessage({ id: "backgroundTasks.environmentFailed" }, { error: environment.error })}
          </span>
          <Button type="button" variant="ghost" size="xs" onClick={() => void environment.refresh()}>
            {intl.formatMessage({ id: "backgroundTasks.retry" })}
          </Button>
        </div>
      ) : null}
      {isEmpty ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <ActivityIcon aria-hidden className="size-5 text-foreground-subtlest" />
          <p className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "backgroundTasks.empty.title" })}
          </p>
          <p className="max-w-80 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "backgroundTasks.empty.description" })}
          </p>
        </div>
      ) : (
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {noMatches ? <BackgroundTasksNoMatch /> : null}
          {renderSection("backgroundTasks.section.running", shownRunning)}
          {renderSection("backgroundTasks.section.finished", shownFinished)}
        </div>
      )}
    </div>
  );
});
