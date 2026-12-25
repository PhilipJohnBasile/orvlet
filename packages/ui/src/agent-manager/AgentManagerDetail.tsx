// Detail panel of the selected Agent Manager entry (specs/agent-manager.md). A running or waiting
// entry takes the task's shared conversation lease (the same one a split pane uses) to read its
// pending request and stop target; a settled entry takes none.
import { useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { X } from "lucide-react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { middleTruncatePath } from "@/lib/formatPath.js";
import type { PermissionShortcutAction } from "@/lib/permissionShortcuts.js";
import {
  formatAgentManagerDuration,
  formatAgentManagerTokens,
  isLiveAgentManagerStatus,
  type AgentManagerEntry,
} from "@/agent-manager/agentManagerModel.js";
import { findAgentManagerPendingRequest } from "@/agent-manager/agentManagerCommands.js";
import { AgentManagerStopControl } from "./AgentManagerStopControl.js";
import { AgentManagerStatusIcon } from "@/agent-manager/AgentManagerList.js";
import { AgentManagerRequestPanel } from "@/agent-manager/AgentManagerRequestPanel.js";
import {
  agentManagerElapsedText,
  agentManagerModelText,
  agentManagerStatusLabel,
  agentManagerStepText,
  agentManagerTitle,
} from "@/agent-manager/agentManagerText.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { useTaskLifecycleActions } from "@/sidebar-tasks/useTaskLifecycleActions.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { agentManagerFallbackTaskMeta } from "@/agent-manager/agentManagerTaskMeta.js";

/** Mark as completed / not completed for a settled task (specs/task-quick-actions.md §3). */
function AgentManagerCompletedButton({ entry }: { entry: AgentManagerEntry }) {
  const task = useTaskQueryCacheStore(
    (state) =>
      state.taskMetaByEntityKey[
        buildTaskEntityKey({
          taskId: entry.taskId,
          workspacePath: entry.workspacePath,
          ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
        })
      ],
  );
  // A task outside the task list cache (No project, a project whose list is not loaded) is still
  // addressed through its own workspace.
  const fallback = useMemo(() => agentManagerFallbackTaskMeta(entry), [entry]);
  const lifecycle = useTaskLifecycleActions(task ?? fallback, {
    remoteSessionId: entry.remoteSessionId ?? null,
  });
  const { intl } = useOrvletIntl();
  if (!lifecycle || (entry.status === "done" && !lifecycle.isCompleted)) return null;
  return (
    <Button
      size="default"
      variant="outline"
      data-testid="agent-manager-toggle-completed"
      onClick={lifecycle.onToggleCompleted}
    >
      {intl.formatMessage({
        id: lifecycle.isCompleted ? "taskQuickActions.markNotCompleted" : "taskQuickActions.markCompleted",
      })}
    </Button>
  );
}

export interface AgentManagerDetailActions {
  stop: (() => void) | null;
  approval: ((action: PermissionShortcutAction) => boolean) | null;
}

interface DetailProps {
  entry: AgentManagerEntry;
  projectLabel: string;
  automationTitle?: string;
  now: number;
  actionsRef: MutableRefObject<AgentManagerDetailActions>;
  onOpen: (entry: AgentManagerEntry) => void;
  onArchive: (entry: AgentManagerEntry) => void;
  onClose?: () => void;
  shortcuts: { open: string; stop: string; archive: string; approve: string; deny: string };
  /** Layout-specific actions (the Board's Merge…), shown after the common ones. */
  extraActions?: ReactNode;
}

function Field({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? "col-span-2 flex min-w-0 flex-col" : "flex min-w-0 flex-col"}>
      <dt className="text-ui-sm text-foreground-subtle">{label}</dt>
      <dd className={wide ? "min-w-0 text-ui-base text-foreground" : "min-w-0 truncate text-ui-base text-foreground"}>{children}</dd>
    </div>
  );
}

/** Snapshot of the task through the shared conversation lease; released on unmount. */
function useLeasedSnapshot(sessionId: string): ConversationSnapshot | null {
  const { layer } = useV4Conversation();
  const [snapshot, setSnapshot] = useState<ConversationSnapshot | null>(null);
  useEffect(() => {
    const lease = layer.acquire(sessionId);
    const update = () => setSnapshot(lease.store.getState().snapshot);
    update();
    const unsubscribe = lease.store.subscribe(update);
    return () => {
      unsubscribe();
      lease.release();
    };
  }, [layer, sessionId]);
  return snapshot?.sessionId === sessionId ? snapshot : null;
}

function LiveControls({ entry, actionsRef, onOpen, shortcuts }: DetailProps) {
  const { intl } = useOrvletIntl();
  const { sendCommand } = useV4Conversation();
  const snapshot = useLeasedSnapshot(entry.taskId);
  const approvalRef = useRef<((action: PermissionShortcutAction) => boolean) | null>(null);
  const canStop = snapshot?.control.canStop === true && snapshot.control.stopState !== "stopping";
  const request = findAgentManagerPendingRequest(snapshot);
  const stopRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    actionsRef.current = {
      stop: canStop ? () => stopRef.current?.() : null,
      approval: (action) => approvalRef.current?.(action) ?? false,
    };
    return () => {
      actionsRef.current = { stop: null, approval: null };
    };
  }, [actionsRef, canStop]);

  return (
    <>
      {request ? (
        <AgentManagerRequestPanel
          sessionId={entry.taskId}
          request={request}
          sendCommand={sendCommand}
          onOpen={() => onOpen(entry)}
          approvalRef={approvalRef}
          approveShortcut={shortcuts.approve}
          denyShortcut={shortcuts.deny}
        />
      ) : entry.status === "approval" || entry.status === "question" ? (
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({
            id: snapshot ? "agentManager.request.unavailable" : "agentManager.request.loading",
          })}
        </p>
      ) : null}
      {snapshot?.control.canStop ? (
        <AgentManagerStopControl
          key={JSON.stringify([
            snapshot.sessionId,
            snapshot.logEpoch,
            snapshot.control.activeWorks.find((work) => work.foregroundExecutionId)?.foregroundExecutionId
              ?? snapshot.control.activeWorks[0]?.startedAt,
          ])}
          snapshot={snapshot}
          shortcut={shortcuts.stop}
          sendCommand={sendCommand}
          stopRef={stopRef}
        />
      ) : null}
    </>
  );
}

export function AgentManagerDetail(props: DetailProps) {
  const { entry, projectLabel, automationTitle, now, onOpen, onArchive, onClose, shortcuts, actionsRef } = props;
  const { intl } = useOrvletIntl();
  const format = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const live = isLiveAgentManagerStatus(entry.status);
  useEffect(() => {
    if (!live) actionsRef.current = { stop: null, approval: null };
  }, [actionsRef, live]);
  const step = agentManagerStepText(format, entry);
  const settled = !live;
  const minuteNow = Math.floor(now / 60_000) * 60_000;
  const displayNow = live || now - entry.since < 120_000 ? now : minuteNow;
  const settledRelative = `${formatAgentManagerDuration(displayNow - entry.since)} ago`;
  const shortWorkspace = entry.workspacePath ? entry.workspacePath.replace(/^\/Users\/[^/]+/u, "~") : null;
  const statusColorClass =
    entry.status === "done"
      ? "font-medium text-success"
      : entry.status === "failed"
        ? "font-medium text-destructive"
        : entry.status === "running"
          ? "font-medium text-brand"
          : entry.status === "approval" || entry.status === "question"
            ? "font-medium text-interaction-confirmation-foreground"
            : undefined;
  return (
    <section
      aria-label={intl.formatMessage({ id: "agentManager.detail.label" })}
      data-testid="agent-manager-detail"
      className="flex min-w-0 flex-col gap-4"
    >
      <header className="flex min-w-0 items-start gap-2">
        <span className="pt-1">
          <AgentManagerStatusIcon status={entry.status} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-ui-lg font-medium break-words text-foreground">{agentManagerTitle(format, entry)}</h2>
          <p className="text-ui-sm text-foreground-subtle">
            <span className={statusColorClass}>{agentManagerStatusLabel(format, entry.status)}</span> · {projectLabel}
          </p>
        </div>
        {onClose ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="shrink-0 text-foreground/75 hover:text-foreground"
            aria-label={intl.formatMessage({ id: "common.close" })}
            data-testid="agent-manager-detail-close"
            onClick={onClose}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        ) : null}
      </header>
      <div className="flex flex-wrap gap-2">
        <Button size="default" title={shortcuts.open} data-testid="agent-manager-open" onClick={() => onOpen(entry)}>
          {intl.formatMessage({ id: "agentManager.action.open" })}
        </Button>
        <Button
          size="default"
          variant="outline"
          title={shortcuts.archive}
          data-testid="agent-manager-archive"
          onClick={() => onArchive(entry)}
        >
          {intl.formatMessage({ id: "agentManager.action.archive" })}
        </Button>
        {settled ? <AgentManagerCompletedButton entry={entry} /> : null}
      </div>
      {props.extraActions}
      {live ? (
        <V4PaneConversationProvider
          scope={{
            workspacePath: entry.workspacePath,
            ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
            ...(entry.remoteSessionId ? { remoteSessionId: entry.remoteSessionId } : {}),
          }}
        >
          <LiveControls key={entry.key} {...props} />
        </V4PaneConversationProvider>
      ) : null}
      <dl className="grid grid-cols-2 gap-3 border-t border-border/75 pt-4">
        {entry.model ? (
          <Field label={format("agentManager.detail.model")} wide>
            {(() => {
              const display = agentManagerModelText(entry) ?? entry.model;
              const sepIndex = display.indexOf(" · ");
              if (sepIndex > 0) {
                return (
                  <span className="break-words text-ui-base" title={entry.model}>
                    <span className="font-sans text-foreground-subtle">{display.slice(0, sepIndex)} · </span>
                    <span className="font-mono text-foreground">{display.slice(sepIndex + 3)}</span>
                  </span>
                );
              }
              return <span className="break-words font-mono text-ui-base text-foreground" title={entry.model}>{display}</span>;
            })()}
          </Field>
        ) : null}
        <Field label={format(settled ? "agentManager.detail.finished" : "agentManager.detail.elapsed")}>
          <span className="tabular-nums">{settled ? settledRelative : agentManagerElapsedText(format, entry, now)}</span>
        </Field>
        {shortWorkspace ? (
          <Field label="Folder" wide>
            <span className="block truncate font-mono text-ui-base text-foreground" title={entry.workspacePath}>
              {middleTruncatePath(shortWorkspace, 44)}
            </span>
          </Field>
        ) : null}
        {step ? <Field label={format("agentManager.detail.step")}>{step}</Field> : null}
        {entry.tokens ? (
          <Field label={format("agentManager.detail.tokens")} wide>
            {format("agentManager.meta.tokensDetail", {
              input: formatAgentManagerTokens(entry.tokens.input),
              output: formatAgentManagerTokens(entry.tokens.output),
            })}
          </Field>
        ) : null}
        {entry.changedFiles ? (
          <Field label={format("agentManager.detail.files")}>{entry.changedFiles}</Field>
        ) : null}
        {entry.branch ? (
          <Field label={format("agentManager.detail.branch")}>
            <span className="font-mono">{entry.branch}</span>
          </Field>
        ) : null}
        {entry.automationId ? (
          <Field label={format("agentManager.detail.automation")}>
            {automationTitle ?? format("agentManager.meta.scheduled")}
          </Field>
        ) : null}
      </dl>
      {entry.subagents.length > 0 || entry.subagentsEnded > 0 ? (
        <div className="flex flex-col gap-1">
          <h3 className="text-ui-sm font-medium text-foreground-subtle">{format("agentManager.detail.subagents")}</h3>
          <ul className="flex flex-col gap-1">
            {entry.subagents.map((subagent) => (
              <li key={subagent.childSessionId} className="flex min-w-0 gap-2 text-ui-base">
                <span className="shrink-0 font-medium text-foreground">{subagent.subagentType}</span>
                <span className="min-w-0 truncate text-foreground-subtle">{subagent.title}</span>
                <span className="shrink-0 text-ui-sm text-foreground-subtlest">
                  {format(`agentManager.subagent.status.${subagent.status}`)}
                  {subagent.startedAt ? ` · ${formatAgentManagerDuration(now - subagent.startedAt)}` : ""}
                </span>
              </li>
            ))}
          </ul>
          {entry.subagentsEnded > 0 ? (
            <p className="text-ui-sm text-foreground-subtlest">
              {format("agentManager.detail.subagentsEnded", { count: entry.subagentsEnded })}
            </p>
          ) : null}
        </div>
      ) : null}
      {entry.workflowRuns.length > 0 ? (
        <div className="flex flex-col gap-1">
          <h3 className="text-ui-sm font-medium text-foreground-subtle">{format("agentManager.detail.workflows")}</h3>
          <ul className="flex flex-col gap-1">
            {entry.workflowRuns.map((run) => (
              <li key={run.runId} className="flex min-w-0 flex-wrap gap-x-2 text-ui-base">
                <span className="font-medium text-foreground">{run.name ?? format("agentManager.workflow.untitled")}</span>
                <span className="text-foreground-subtle">{format(`agentManager.workflow.status.${run.status}`)}</span>
                {run.currentPhase ? <span className="text-foreground-subtle">{run.currentPhase}</span> : null}
                {run.status === "running" ? (
                  <span className="text-ui-sm text-foreground-subtlest">
                    {format("agentManager.workflow.agentsWorking", { count: run.agentsWorking })}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
