// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The top-chrome cluster rendered above the conversation layout (drop overlay,
// worktree setup status, dialog cluster and external-agent options), extracted
// verbatim. Pure render helper: no hooks, all state stays in SessionPane.
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";
import { SessionPaneDropOverlay } from "./SessionPaneDropOverlay.js";
import { WorktreeSetupStatus } from "@/git-action-menu/WorktreeSetupStatus.js";
import { SessionPaneDialogs, type SessionPaneDialogsProps } from "./SessionPaneDialogs.js";
import { SessionPaneExternalAgentOptions, type SessionPaneExternalAgentOptionsProps } from "./SessionPaneExternalAgentOptions.js";

export interface SessionPaneTopChromeProps
  extends Omit<SessionPaneDialogsProps, "dispatchCommand">,
    Omit<SessionPaneExternalAgentOptionsProps, "dispatchCommand"> {
  readonly controller: ConversationDropTargetController | null | undefined;
  readonly onWorktreeReady: () => void;
  readonly dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
    baseRevision?: number,
  ) => Promise<CommandAck>;
}

export function SessionPaneTopChrome(props: SessionPaneTopChromeProps) {
  return (
    <>
      <SessionPaneDropOverlay controller={props.controller} intl={props.intl} />
      <WorktreeSetupStatus
        workspacePath={props.workspacePath}
        workspaceIdentity={props.workspaceIdentity}
        readOnly={props.readOnly}
        onReady={props.onWorktreeReady}
      />
      <SessionPaneDialogs
        conversationExportDialog={props.conversationExportDialog}
        taskOutputsDialog={props.taskOutputsDialog}
        readOnlyShareDialog={props.readOnlyShareDialog}
        publishConversationDialog={props.publishConversationDialog}
        copyPickerDialog={props.copyPickerDialog}
        checkpointTreeDialog={props.checkpointTreeDialog}
        editFromHereDialog={props.editFromHereDialog}
        branchDiffTarget={props.branchDiffTarget}
        setBranchDiffTarget={props.setBranchDiffTarget}
        temporaryDraft={props.temporaryDraft}
        temporarySession={props.temporarySession}
        intl={props.intl}
        workspacePath={props.workspacePath}
        workspaceIdentity={props.workspaceIdentity}
        workspaceKey={props.workspaceKey}
        sessionId={props.sessionId}
        remoteSessionId={props.remoteSessionId}
        contextDialogOpen={props.contextDialogOpen}
        setContextDialogOpen={props.setContextDialogOpen}
        usageContextWindow={props.usageContextWindow}
        phoneControlDialog={props.phoneControlDialog}
        doctorDialogOpen={props.doctorDialogOpen}
        setDoctorDialogOpen={props.setDoctorDialogOpen}
        presetCommandsDialog={props.presetCommandsDialog}
        promptTemplateCommandsDialog={props.promptTemplateCommandsDialog}
        costDialogOpen={props.costDialogOpen}
        setCostDialogOpen={props.setCostDialogOpen}
        cumulativeUsage={props.cumulativeUsage}
        dispatchCommand={props.dispatchCommand}
        setAiSuggestionHidden={props.setAiSuggestionHidden}
        resumeDialogOpen={props.resumeDialogOpen}
        setResumeDialogOpen={props.setResumeDialogOpen}
        onSessionCreated={props.onSessionCreated}
        sessionInfoDialogOpen={props.sessionInfoDialogOpen}
        setSessionInfoDialogOpen={props.setSessionInfoDialogOpen}
      />
      <SessionPaneExternalAgentOptions
        readOnly={props.readOnly}
        sessionAi={props.sessionAi}
        sessionId={props.sessionId}
        snapshot={props.snapshot}
        taskOptionsServerTask={props.taskOptionsServerTask}
        externalTaskOptions={props.externalTaskOptions}
        requestRestart={props.requestRestart}
        draftExternalAgentChoice={props.draftExternalAgentChoice}
        agentCatalog={props.agentCatalog}
        dedicatedTaskOptionsAgent={props.dedicatedTaskOptionsAgent}
        workspaceKey={props.workspaceKey}
        remoteSessionId={props.remoteSessionId}
        dispatchCommand={props.dispatchCommand}
        handleDraftSessionCreated={props.handleDraftSessionCreated}
        openSettingsTab={props.openSettingsTab}
      />
    </>
  );
}
