// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The bottom-dock wrapper (bridge dialog gate around the dock content) and the
// branch pull-request menu, extracted verbatim. Pure render helper: no hooks,
// all state stays in SessionPane.
import type { ReactNode } from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { GitRepositorySummary } from "@orvlet/shared";
import { PullRequestStatusMenu } from "@/v4/PullRequestStatusMenu.js";

export interface SessionPaneBottomDockProps {
  readonly selectionSideChat?: boolean;
  readonly rootSessionId?: string;
  readonly sessionId: string | null;
  readonly snapshot: ConversationSnapshot | null;
  readonly readOnly: boolean;
  readonly bridgeDialog: ReactNode;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly conversationBottomDockContent: ReactNode;
  readonly isDraft: boolean;
  readonly temporarySession: boolean;
  readonly remoteSessionId?: string | null;
  readonly gitSummary?: GitRepositorySummary | null;
}

export function SessionPaneBottomDock(props: SessionPaneBottomDockProps) {
  const { sessionId, snapshot } = props;
  const conversationBottomDock =
    props.selectionSideChat && props.rootSessionId && sessionId ? (
      <>
        {props.conversationBottomDockContent}
      </>
    ) : sessionId && snapshot && !props.readOnly ? (
      <>
        {props.bridgeDialog}
        {props.conversationBottomDockContent}
      </>
    ) : (
      props.conversationBottomDockContent
    );

  const branchPullRequestMenu =
    !props.isDraft && !props.readOnly && !props.remoteSessionId && !props.temporarySession && props.gitSummary?.isRepository ? (
      <PullRequestStatusMenu
        workspacePath={props.workspacePath}
        {...(props.workspaceIdentity ? { workspaceIdentity: props.workspaceIdentity } : {})}
        gitSummary={props.gitSummary}
      />
    ) : null;

  return { conversationBottomDock, branchPullRequestMenu };
}
