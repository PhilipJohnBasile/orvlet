// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The plan card rendered as ConversationTimeline's headerSlot, extracted
// verbatim. Pure render helper: no hooks, all state stays in SessionPane.
import type { ReactNode } from "react";
import type { OrvletTaskChangeSummary } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { sendSteerTextToTask } from "@/lib/diffCommentSteer.js";
import { ConversationPlanCard } from "@/v4/ConversationPlanCard.js";
import { PlanStepper } from "@/v4/PlanStepper.js";
import { UserPlanItems } from "@/v4/UserPlanItems.js";
import type { WorkspaceConnectionAgentService } from "@/v4/workspaceConnectionRegistry.js";

export interface SessionPanePlanHeaderSlotProps {
  readonly isDraft: boolean;
  readonly sessionId: string | null;
  readonly snapshot: ConversationSnapshot | null | undefined;
  readonly selectionSideChat: boolean;
  readonly hasSplitOrPaneHeader: boolean;
  readonly branchPullRequestMenu: ReactNode;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly remoteSessionId?: string | null;
  readonly readOnly: boolean;
  readonly activeTaskChangeSummary?: OrvletTaskChangeSummary | null;
  readonly orvletAgentService: WorkspaceConnectionAgentService;
}

export function SessionPanePlanHeaderSlot(props: SessionPanePlanHeaderSlotProps) {
  const { isDraft, sessionId, snapshot, selectionSideChat, hasSplitOrPaneHeader, branchPullRequestMenu } = props;
  if (isDraft || !sessionId || !snapshot || selectionSideChat) return null;
  const scope = {
    workspacePath: props.workspacePath,
    ...(props.workspaceIdentity ? { workspaceIdentity: props.workspaceIdentity } : {}),
    ...(props.remoteSessionId ? { remoteSessionId: props.remoteSessionId } : {}),
  };
  const send = (label: string) => (text: string) =>
    sendSteerTextToTask({ agentService: props.orvletAgentService, scope, taskId: sessionId, text, label });
  return (
    <ConversationPlanCard
      workspaceKey={props.workspaceIdentity?.trim() || props.workspacePath}
      taskId={sessionId}
      agentItemCount={snapshot.plan?.items?.length ?? 0}
      readOnly={props.readOnly}
      inlineAction={!hasSplitOrPaneHeader ? branchPullRequestMenu : undefined}
    >
      <PlanStepper
        workspacePath={props.workspacePath}
        workspaceIdentity={props.workspaceIdentity ?? undefined}
        taskId={sessionId}
        items={(snapshot.plan?.items ?? []).map((item) => ({
          id: item.id,
          content: item.content ?? "",
          status: item.status === "inProgress" ? "in_progress" : item.status,
        }))}
        changedPaths={(props.activeTaskChangeSummary?.files ?? []).map((file) => file.path)}
        readOnly={props.readOnly}
        send={send("plan-fix")}
      />
      <UserPlanItems
        workspaceKey={props.workspaceIdentity?.trim() || props.workspacePath}
        taskId={sessionId}
        agentTitles={(snapshot.plan?.items ?? []).map((item) => item.content ?? "")}
        agentIdle={snapshot.control.phase !== "running" && snapshot.control.phase !== "prewarming"}
        questionPending={snapshot.pendingInteractions.length > 0}
        readOnly={props.readOnly}
        send={send("user-plan-item")}
      />
    </ConversationPlanCard>
  );
}
