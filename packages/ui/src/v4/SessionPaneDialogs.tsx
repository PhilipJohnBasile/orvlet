// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The dialog cluster rendered at the top of SessionPane's return, extracted
// verbatim. Pure render helper: no hooks, all state stays in SessionPane.
import type { ReactNode } from "react";
import type { CommandAck, CommandType, SessionUsageState } from "@orvlet/shared/orvlet-protocol-v4";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { IntlShape } from "@/ModelTrajectoryPaneParts.js";
import { confirmLeavingTemporaryChat } from "@/app-shell/temporaryChatLifecycle.js";
import { ContextUsageDialog } from "@/session-diagnostics/ContextUsageDialog.js";
import { DoctorDialog } from "@/session-diagnostics/DoctorDialog.js";
import { ResumeSessionDialog } from "@/session-resume/ResumeSessionDialog.js";
import { SessionInfoDialog } from "@/task-cost/SessionInfoDialog.js";
import { TaskCostDialog } from "@/task-cost/TaskCostDialog.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { useTemporaryChatStore } from "@/store/temporaryChatStore.js";
import { BranchDiffDialog, type BranchDiffTarget } from "@/v4/BranchDiffDialog.js";
import { TemporaryChatBanner } from "@/v4/TemporaryChatBanner.js";

export interface SessionPaneDialogsProps {
  readonly conversationExportDialog: ReactNode;
  readonly taskOutputsDialog: ReactNode;
  readonly readOnlyShareDialog: ReactNode;
  readonly publishConversationDialog: ReactNode;
  readonly copyPickerDialog: ReactNode;
  readonly checkpointTreeDialog: ReactNode;
  readonly editFromHereDialog: ReactNode;
  readonly branchDiffTarget: BranchDiffTarget | null;
  readonly setBranchDiffTarget: (target: BranchDiffTarget | null) => void;
  readonly temporaryDraft: boolean;
  readonly temporarySession: boolean;
  readonly intl: IntlShape;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly workspaceKey: string;
  readonly sessionId: string | null;
  readonly remoteSessionId?: string | null;
  readonly contextDialogOpen: boolean;
  readonly setContextDialogOpen: (open: boolean) => void;
  readonly usageContextWindow: SessionUsageState["contextWindow"] | undefined;
  readonly phoneControlDialog: ReactNode;
  readonly doctorDialogOpen: boolean;
  readonly setDoctorDialogOpen: (open: boolean) => void;
  readonly presetCommandsDialog: ReactNode;
  readonly promptTemplateCommandsDialog: ReactNode;
  readonly costDialogOpen: boolean;
  readonly setCostDialogOpen: (open: boolean) => void;
  readonly cumulativeUsage: unknown;
  readonly dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
    baseRevision?: number,
  ) => Promise<CommandAck>;
  readonly setAiSuggestionHidden: (hidden: boolean) => void;
  readonly resumeDialogOpen: boolean;
  readonly setResumeDialogOpen: (open: boolean) => void;
  readonly onSessionCreated?: (taskId: string) => void;
  readonly sessionInfoDialogOpen: boolean;
  readonly setSessionInfoDialogOpen: (open: boolean) => void;
}

export function SessionPaneDialogs(props: SessionPaneDialogsProps) {
  const { sessionId, workspacePath, workspaceIdentity, remoteSessionId } = props;
  return (
    <>
      {props.conversationExportDialog}
      {props.taskOutputsDialog}
      {props.readOnlyShareDialog}
      {props.publishConversationDialog}
      {props.copyPickerDialog}
      {props.checkpointTreeDialog}
      {props.editFromHereDialog}
      <BranchDiffDialog
        target={props.branchDiffTarget}
        onOpenChange={(open) => (open ? undefined : props.setBranchDiffTarget(null))}
      />
      {props.temporaryDraft || props.temporarySession ? (
        <TemporaryChatBanner
          onDiscard={() =>
            confirmLeavingTemporaryChat(
              props.intl,
              { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
              () => {
                useOrvletSessionStore
                  .getState()
                  .startDraft(workspacePath, undefined, workspaceIdentity);
                useTemporaryChatStore.getState().clearTemporaryDraft(props.workspaceKey);
              },
            )
          }
        />
      ) : null}
      <ContextUsageDialog
        requestTarget={
          sessionId
            ? {
                taskId: sessionId,
                workspacePath,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
                ...(remoteSessionId ? { remoteSessionId } : {}),
              }
            : undefined
        }
        open={props.contextDialogOpen}
        onOpenChange={props.setContextDialogOpen}
        usage={props.usageContextWindow}
      />
      {props.phoneControlDialog}
      <DoctorDialog
        open={props.doctorDialogOpen}
        onOpenChange={props.setDoctorDialogOpen}
        workspacePath={workspacePath}
        {...(workspaceIdentity ? { workspaceIdentity } : {})}
      />
      {props.presetCommandsDialog}
      {props.promptTemplateCommandsDialog}
      <TaskCostDialog
        open={props.costDialogOpen}
        onOpenChange={props.setCostDialogOpen}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        taskId={sessionId}
        refreshKey={props.cumulativeUsage}
        onSetSuggestions={async (enabled) => {
          if (!sessionId) return;
          const ack = await props.dispatchCommand("setTaskAiSuggestions", { enabled }, sessionId);
          if (ack.status !== "accepted" && ack.status !== "noop" && ack.status !== "duplicate") throw new Error(ack.reasonCode ?? ack.status);
          props.setAiSuggestionHidden(!enabled);
        }}
        onSetBudget={async (limits) => {
          if (!sessionId) return;
          const ack = await props.dispatchCommand("setTaskBudget", { budget: limits }, sessionId);
          if (ack.status !== "accepted" && ack.status !== "noop" && ack.status !== "duplicate") {
            throw new Error(ack.reasonCode ?? ack.status);
          }
        }}
      />
      <ResumeSessionDialog
        open={props.resumeDialogOpen}
        onOpenChange={props.setResumeDialogOpen}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        remoteSessionId={remoteSessionId}
        currentTaskId={sessionId}
        onResume={(taskId) => {
          props.setResumeDialogOpen(false);
          if (taskId !== sessionId) props.onSessionCreated?.(taskId);
        }}
      />
      <SessionInfoDialog
        open={props.sessionInfoDialogOpen}
        onOpenChange={props.setSessionInfoDialogOpen}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        taskId={sessionId}
        contextWindow={props.usageContextWindow ?? null}
        refreshKey={props.cumulativeUsage}
        remote={Boolean(remoteSessionId) || isRemoteWorkspaceIdentity(workspaceIdentity ?? "")}
        temporary={props.temporarySession}
      />
    </>
  );
}
