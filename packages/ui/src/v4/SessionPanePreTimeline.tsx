// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The incoming-messages, read-only error, terminal-handoff / subscription-error
// and hydrating blocks rendered before the timeline, extracted verbatim.
// Pure render helper: no hooks, all state stays in SessionPane.
import type { ReactNode } from "react";
import type { ITerminalHandoffService } from "@orvlet/services";
import type { TerminalHandoffEntry } from "@orvlet/shared/terminal-handoff";
import type {
  ConversationSnapshot,
  SessionErrorInfo,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { useServices } from "@/hooks/useServices.js";
import type { AutoReconnectState } from "@/v4/autoReconnect.js";
import { HydratingContent } from "@/components/ui/hydrating-content.js";
import { AgentRuntimeStartBlockedBanner } from "@/v4/AgentRuntimeStartBlockedBanner.js";
import { SessionSubscriptionErrorPanel } from "@/v4/SessionSubscriptionErrorPanel.js";
import { TaskIncomingMessagesPanel } from "@/v4/TaskIncomingMessagesPanel.js";
import { TerminalHandoffPanel } from "@/terminal-handoff/TerminalHandoffPanel.js";

export interface SessionPanePreTimelineProps {
  readonly sessionId: string | null;
  readonly sessionLeaseReady: boolean;
  readonly timelineSnapshot: ConversationSnapshot | null;
  readonly temporarySession: boolean;
  readonly orvletTaskService: ReturnType<typeof useServices>["orvletTaskService"];
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly remoteSessionId?: string | null;
  readonly readOnly: boolean;
  readonly controlLastError: SessionErrorInfo | null;
  readonly terminalHandoff: TerminalHandoffEntry | null;
  readonly terminalHandoffService: ITerminalHandoffService | null;
  readonly errored: boolean;
  readonly autoReconnect: AutoReconnectState;
  readonly stateLastError: string | null;
  readonly intl: IntlInstance;
  readonly handleManualReconnect: () => void;
  readonly handleRetrySubscribe: () => void;
  readonly connecting: boolean;
  readonly children: ReactNode;
}

export function SessionPanePreTimeline(props: SessionPanePreTimelineProps) {
  const { sessionId, timelineSnapshot } = props;
  return (
    <>
      {sessionId && props.sessionLeaseReady && timelineSnapshot && !props.temporarySession ? (
        <TaskIncomingMessagesPanel
          key={sessionId}
          orvletTaskService={props.orvletTaskService}
          workspacePath={props.workspacePath}
          workspaceIdentity={props.workspaceIdentity}
          remoteSessionId={props.remoteSessionId}
          taskId={sessionId}
          readOnly={props.readOnly}
        />
      ) : null}
      {props.readOnly && props.controlLastError ? (
        <div
          role="alert"
          data-testid="v4-subagent-readonly-error"
          className="mx-4 mt-3 rounded-lg border border-border bg-surface-hover px-3 py-2 text-ui-base text-destructive"
        >
          {props.controlLastError.message}
        </div>
      ) : null}

      {props.terminalHandoff && props.terminalHandoffService ? (
        <TerminalHandoffPanel entry={props.terminalHandoff} service={props.terminalHandoffService} />
      ) : (props.errored && sessionId !== null) || (sessionId !== null && props.autoReconnect.phase === "exhausted") ? (
        <SessionSubscriptionErrorPanel
          error={props.stateLastError ?? props.intl.formatMessage({ id: "chat.error.connectionLost" })}
          sessionId={sessionId}
          workspacePath={props.workspacePath}
          onReconnect={props.handleManualReconnect}
          autoReconnect={props.autoReconnect}
          // The composer dock (and its start-blocked banner) is not shown for a task that could
          // not load; when the agent runtime is stopped after repeated startup failures the error
          // says "Choose Try again", so Try again is offered here too
          // (specs/process-lifecycle.md, "Restart backoff and crash-loop stop").
          notice={
            props.readOnly ? undefined : (
              <AgentRuntimeStartBlockedBanner
                workspacePath={props.workspacePath}
                workspaceIdentity={props.workspaceIdentity}
              />
            )
          }
        />
      ) : props.connecting && sessionId !== null && timelineSnapshot === null ? (
        // The transcript is still hydrating: the content skeleton alone, and Retry only after a stall (specs/loading-skeleton.md).
        <HydratingContent hydrating onRetry={props.handleRetrySubscribe}>
          {null}
        </HydratingContent>
      ) : (
        props.children
      )}
    </>
  );
}
