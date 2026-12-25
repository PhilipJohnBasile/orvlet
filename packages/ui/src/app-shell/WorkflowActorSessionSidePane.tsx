import { memo, useEffect, useMemo } from "react";
import { HourglassIcon } from "lucide-react";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { WorkflowActorSessionSidePaneTab } from "@/lib/workspaceSidePane.js";
import { workflowActorStartState } from "@/app-shell/workflowRunPanel.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import { SessionPane } from "@/v4/SessionPane.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

interface WorkflowActorSessionSidePaneProps {
  tab: WorkflowActorSessionSidePaneTab;
  focused: boolean;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
}

/**
 * Unstarted state. It is the landing spot for the pill/tab on the card that has not yet started.
 *
 * The text only says "not yet" and tells the user it will appear on its own—which is true (the entry reads real-time projections)—and also keeps users from going to a
 * non-existent retry. State is not conveyed by color separately: the icon + title + text all say the same thing.
 */
function WorkflowActorNotStarted() {
  const { intl } = useOrvletIntl();
  return (
    <div
      className="flex h-full flex-col items-center justify-center px-6 text-center"
      data-testid="workflow-actor-not-started"
    >
      <HourglassIcon className="size-8 text-foreground-subtlest" />
      <p className="mt-3 text-ui-base font-medium text-foreground">
        {intl.formatMessage({ id: "chat.toolCall.workflow.run.actor.notStarted.title" })}
      </p>
      <p className="mt-1 text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "chat.toolCall.workflow.run.actor.notStarted.body" })}
      </p>
    </div>
  );
}

/**
 * The entry point only reads SessionPane.
 *
 * The entry is the **parent session**'s `workflowRuns` projection (see `WorkflowRunSidePane`): the running state is the parent session
 * authoritative projection, not this panel's local cache). The lease is a reference count; the parent session is usually subscribed by the main panel,
 * so this read does not add any additional connection.
 *
 * `notStarted` when **the entire tree's SessionPane is not mounted**—not rendered hidden. Subscription happens in
 * SessionPane's internal `layer.acquire(actorSessionId)`. Only a failure makes it a failed subscription;
 * nothing stops or errors; just wait for a manual retry of the projection store.
 */
const WorkflowActorSessionContent = memo(function WorkflowActorSessionContent({
  tab,
  focused,
  onOpenBrowserUrl,
  onOpenCodeViewer,
  onOpenFileLink,
}: WorkflowActorSessionSidePaneProps) {
  const { layer } = useV4Conversation();

  // The parent session lease is handled through **render-phase synchronization** (`useMemo`, same as `ReadyV4PaneConversationProvider`),
  // not `WorkflowRunSidePane`'s `useEffect` + `setLease`. The difference matters: the effect version **first**
  // renders when there is no projection, the entry is only judged `unknown`, so SessionPane attaches to a session copy that does not yet exist and fails.
  // and the failure store will retain status:"error" in SessionDataLayer's keep-warm for a full 30 seconds,
  // When the entry releases its acquire, it is reused directly (refCount++, no new connection)—that is the dead panel that needs repair.
  // The details page can tolerate a late arrival (its first paint is just blank), but this entry cannot.
  const lease = useMemo(() => layer.acquire(tab.parentSessionId), [layer, tab.parentSessionId]);
  useEffect(() => () => lease.release(), [lease]);

  const snapshot = useConversationProjection(lease).snapshot;
  const gate = useMemo(
    () =>
      workflowActorStartState(snapshot?.workflowRuns?.runs, {
        runId: tab.runId,
        siteId: tab.siteId,
        ordinal: tab.ordinal,
        ...(tab.actorSessionId === undefined ? {} : { actorSessionId: tab.actorSessionId }),
      }),
    [snapshot?.workflowRuns, tab.actorSessionId, tab.ordinal, tab.runId, tab.siteId],
  );

  // `unknown` and `started`: the former is a run being evicted / the normal state after cold recovery; the direct subscription is
  // The transcript exists only when it fails with error + manual retry; the panel remains as it is. No session id for
  // Opening of unstarted pills tab) only occupied — the door read in real
  // time, actor take the session and come up and heal.
  if (gate.state === "notStarted" || gate.sessionId === undefined) {
    return <WorkflowActorNotStarted />;
  }

  return (
    <SessionPane
      paneId={tab.id}
      sessionId={gate.sessionId}
      readOnly
      allowWorkspaceFileRewind
      focused={focused}
      workspacePath={tab.workspacePath}
      workspaceIdentity={tab.workspaceIdentity}
      remoteSessionId={tab.remoteSessionId}
      onOpenBrowserUrl={onOpenBrowserUrl}
      onOpenCodeViewer={onOpenCodeViewer}
      onOpenFileLink={onOpenFileLink}
    />
  );
});

/**
 * Workflow subagent actor instance transcript side pane.
 *
 * Patterned after `SubagentSessionSidePane`: pane scope + embedded read-only `SessionPane`.
 * Uses a gate to verify session existence before subscribing, allowing real-time streaming,
 * cold recovery, and completed run inspection.
 *
 * Differs from subagent panel intentionally:
 * - Omits `onOpenSubagentSession`: subagents within workflows do not spawn nested subagents.
 * - Omits `rootSessionId`: actor sessions are independent sessions managed by the workflow runner.
 */
export const WorkflowActorSessionSidePane = memo(function WorkflowActorSessionSidePane({
  tab,
  focused,
  onOpenBrowserUrl,
  onOpenCodeViewer,
  onOpenFileLink,
}: WorkflowActorSessionSidePaneProps) {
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
      <WorkflowActorSessionContent
        tab={tab}
        focused={focused}
        onOpenBrowserUrl={onOpenBrowserUrl}
        onOpenCodeViewer={onOpenCodeViewer}
        onOpenFileLink={onOpenFileLink}
      />
    </V4PaneConversationProvider>
  );
});
