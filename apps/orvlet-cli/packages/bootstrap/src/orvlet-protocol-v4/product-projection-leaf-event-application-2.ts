import type { CanonicalConversationFact } from "./event-normalizer.js";
import { isFirstTokenStreamPayload } from "./product-projection-leaf-activity-helpers.js";
import { ProductProjectionEventApplication1Methods } from "./product-projection-leaf-event-application-1.js";
import { SessionEventType, type TurnFileChangesCapturedPayload } from "@orvlet/contracts";
import { isOrvletModelRetryRecoveryProgressPayload } from "@orvlet/shared";
import type { ConversationDelta } from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionEventApplication2Methods extends ProductProjectionEventApplication1Methods {

  protected override reduce(fact: CanonicalConversationFact): ConversationDelta[] {
    const event = fact.event;
    switch (event.type) {
      case SessionEventType.SessionCreated:
        return this.onSessionCreated(event);
      case SessionEventType.SessionResumed:
        return this.onSessionResumed(event);
      case SessionEventType.SessionTitleUpdated:
        return this.onSessionTitleUpdated(event);
      case SessionEventType.TurnStarted:
        if (fact.semanticKind !== "userIntent") return [];
        return [
          // A new turn supersedes an interrupted one (specs/interrupted-turns.md).
          ...(this.snapshot.interruption
            ? [{ op: "state.updated" as const, patch: { interruption: null } }]
            : []),
          ...this.onTurnStarted(fact),
          // model-only to maintain turn (manual /compact, goal continuation)No qualification
          // carrying SessionStart The summary; pending Keep to the next user-visible actual turn.
          ...(this.currentTurnStartedModelOnly
            ? []
            : this.flushPendingSessionHookInvocations(fact.productTurnId)),
        ];
      case SessionEventType.ModelStreaming: {
        if (fact.semanticKind !== "assistantSegment") return [];
        const shouldClearApiRetry =
          this.acceptsActiveModelEvent(event) &&
          isOrvletModelRetryRecoveryProgressPayload(
            event.payload as unknown as Record<string, unknown>,
          );
        const shouldClearModelWait =
          this.acceptsActiveModelEvent(event) && isFirstTokenStreamPayload(fact.stream);
        const streamingDeltas = this.onModelStreaming(fact);
        return shouldClearApiRetry || shouldClearModelWait
          ? [
              ...streamingDeltas,
              ...this.setModelActivity({
                ...(shouldClearApiRetry ? { apiRetry: null } : {}),
                ...(shouldClearModelWait ? { modelWait: null } : {}),
              }),
            ]
          : streamingDeltas;
      }
      case SessionEventType.ModelRequest:
        return this.onModelRequest(event);
      case SessionEventType.ModelNetworkStatus:
        return this.onModelNetworkStatus(event);
      case SessionEventType.StreamRecoveryStarted:
        return this.onStreamRecoveryStarted(event);
      case SessionEventType.StreamRecoveryTailDiscarded:
        return this.onStreamRecoveryTailDiscarded(event);
      case SessionEventType.StreamRecoveryRetryStarted:
        return this.onStreamRecoveryRetryStarted(event);
      case SessionEventType.ModelSelected:
        return this.onModelSelected(event);
      case SessionEventType.ModelFallback:
        return this.onModelFallback(event);
      case SessionEventType.TaskBudgetStopped:
        return this.onTaskBudgetStopped(event);
      case SessionEventType.TaskRoutingChanged:
        return this.onTaskRoutingChanged(event);
      case SessionEventType.ModelRouted:
        return this.onModelRouted(event);
      case SessionEventType.ModelRefused:
        return this.onModelRefused(event);
      case SessionEventType.ReviewLoopResult:
        return this.onReviewLoopResult(event);
      case SessionEventType.VideoAnalysisProgress:
        return this.onVideoAnalysisProgress(event);
      case SessionEventType.ModelImagesOffloaded:
        return this.onModelImagesOffloaded(event);
      case SessionEventType.UnattendedFullAccessAttenuated:
        return this.onUnattendedFullAccessAttenuated(event);
      case SessionEventType.ExternalAgentResumeFallback:
        return this.onExternalAgentResumeFallback(event);
      case SessionEventType.ExternalAgentFolderTrust:
        return this.onExternalAgentFolderTrust(event);
      case SessionEventType.ContextReloaded:
        return this.onContextReloaded(event);
      case SessionEventType.WorkingFolderReported:
        return this.onWorkingFolderReported(event);
      case SessionEventType.DecisionReported:
        return this.onDecisionReported(event);
      case SessionEventType.StreamRuleFired:
        return this.onStreamRuleFired(event);
      case SessionEventType.MemoryChanged:
        return this.onMemoryChanged(event);
      case SessionEventType.MemoryChangeUndone:
        return this.onMemoryChangeUndone(event);
      case SessionEventType.MemoryRecalled:
        return this.onMemoryRecalled(event);
      case SessionEventType.ModelComplete:
        return this.onModelComplete(event);
      case SessionEventType.TurnFileChangesCaptured: {
        // Only the existing turn's change card belongs to this receipt. Replaying ModelComplete
        // would count cost twice and could clear the next request's activity.
        if (!event.turnId) return [];
        const id = this.turnHeaderRowIdByTurnId.get(this.turnIdOf(event));
        const header = id === undefined ? undefined : this.findRow(id);
        if (header?.kind !== "turnHeader" || (header.fileChanges && header.fileChanges.state !== "active")) return [];
        const summary = (event.payload as TurnFileChangesCapturedPayload)?.fileChanges;
        if (!summary?.shell || !summary.files || !Array.isArray(summary.items)) return [];
        const shellFiles = summary.items.filter(item => item.origin === "shell").length;
        return [{ op: "row.upserted", row: { ...header, fileChanges: {
          additions: summary.additions, deletions: summary.deletions, files: summary.files,
          state: "active", shell: summary.shell.status, ...(shellFiles ? { shellFiles } : {}),
        } } }];
      }
      case SessionEventType.ToolCallScheduled:
        return this.onToolCallScheduled(event);
      case SessionEventType.ToolCallStarted:
      case SessionEventType.ToolCallProgress:
        return this.onToolCallActivity(event);
      case SessionEventType.ToolCallResult:
        return this.onToolCallResult(event);
      case SessionEventType.ToolCallError:
        return this.onToolCallError(event);
      case SessionEventType.PermissionRequested:
        return this.onPermissionRequested(event);
      case SessionEventType.PermissionResolved:
        return this.onPermissionResolved(event);
      case SessionEventType.DeniedActionRetryAdmitted:
        return this.onDeniedActionRetryAdmitted(event);
      case SessionEventType.PermissionDenied:
        return this.onPermissionDenied(event);
      case SessionEventType.UserInputAutoResolutionUpdated:
        return this.onUserInputAutoResolutionUpdated(event);
      case SessionEventType.PermissionReviewerUpdated:
        return this.onPermissionReviewerUpdated(event);
      case SessionEventType.WorkspaceHookReviewRequested:
        return this.onWorkspaceHookReviewRequested(event);
      case SessionEventType.WorkspaceHookReviewSettled:
        return this.onWorkspaceHookReviewSettled(event);
      case SessionEventType.WorkspaceHookReviewSuperseded:
        return this.onWorkspaceHookReviewSuperseded(event);
      case SessionEventType.WorkspaceHookAdmissionUpdated:
        return this.onWorkspaceHookAdmissionUpdated(event);
      case SessionEventType.TurnInterruptionChanged:
        return this.onTurnInterruptionChanged(event);
      case SessionEventType.TranscriptSaveChanged:
        return this.onTranscriptSaveChanged(event);
      case SessionEventType.AdvisorModelChanged:
        return this.onAdvisorModelChanged(event);
      case SessionEventType.TurnBriefChanged:
        return this.onTurnBriefChanged(event);
      case SessionEventType.AgentProfileDefaultsChanged:
        return this.onAgentProfileDefaultsChanged(event);
      case SessionEventType.TaskMemoryChanged:
        return this.onTaskMemoryChanged(event);
      case SessionEventType.FastModeChanged:
        return this.onFastModeChanged(event);
      case SessionEventType.TaskServiceTierChanged:
        return this.onTaskServiceTierChanged(event);
      case SessionEventType.HookRunStarted:
      case SessionEventType.HookRunProgress:
      case SessionEventType.HookRunCompleted:
      case SessionEventType.HookRunFailed:
      case SessionEventType.HookRunBlocked:
        return this.onHookRunLifecycle(event);
      case SessionEventType.TurnSteerQueued:
        return this.onTurnSteerQueued(event);
      case SessionEventType.TurnSteerDeliveryChanged:
        return this.onTurnSteerDeliveryChanged(event);
      case SessionEventType.TurnSteerDispatchChanged:
        return this.onTurnSteerDispatchChanged(event);
      case SessionEventType.TurnSteerDrained:
        return this.onTurnSteerDrained(event);
      case SessionEventType.TurnSteerDiscarded:
        return this.onTurnSteerDiscarded(event);
      case SessionEventType.SessionInputPromoted:
        return this.onSessionInputPromoted(event);
      case SessionEventType.TurnSteerReordered:
        return this.onTurnSteerReordered(event);
      case SessionEventType.QueueAutoDrainChanged:
        return this.onQueueAutoDrainChanged(event);
      case SessionEventType.FollowupModeChanged:
        return this.onFollowupModeChanged(event);
      case SessionEventType.TaskMcpServersChanged:
        return this.onTaskMcpServersChanged(event);
      case SessionEventType.ExternalAgentChanged:
        return this.onExternalAgentChanged(event);
      case SessionEventType.ExternalAgentCommandsChanged:
        return this.onExternalAgentCommandsChanged(event);
      case SessionEventType.AiChanged:
        return this.onAiChanged(event);
      case SessionEventType.SessionModeChanged:
        return this.onSessionModeChanged(event);
      case SessionEventType.TurnStopRequested:
        return this.onTurnStopRequested(event);
      case SessionEventType.TurnComplete:
        return this.onTurnComplete(event);
      case SessionEventType.TurnError:
        return this.onTurnError(event);
      case SessionEventType.CompactStarted:
      case SessionEventType.CompactCompleted:
      case SessionEventType.CompactFailed:
        return this.onCompactLifecycle(event);
      case SessionEventType.TargetChanged:
        return this.onTargetChanged(event);
      case SessionEventType.TargetCompletionVerification:
        return this.onTargetVerification(event);
      case SessionEventType.SessionForked:
        return this.onSessionForked(event);
      case SessionEventType.RewindTriggered:
        return this.onRewindTriggered(event);
      case SessionEventType.BackgroundTaskStarted:
      case SessionEventType.BackgroundTaskUpdated:
      case SessionEventType.BackgroundTaskCompleted:
        return this.onBackgroundTaskLifecycle(event);
      case SessionEventType.DynamicWorkflowRunProgress:
        return this.onDynamicWorkflowRunProgress(event);
      case SessionEventType.SubagentSpawned:
        return this.onSubagentSpawned(event);
      case SessionEventType.SubagentMessage:
        return this.onSubagentMessage(event);
      case SessionEventType.SubagentStopped:
        return this.onSubagentStopped(event);
      default:
        return [];
    }
  }
}
