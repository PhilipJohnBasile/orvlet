import type { CanonicalAssistantSegmentFact, CanonicalUserIntentFact } from "./event-normalizer.js";
import { ProductProjectionHelpersMethodContract } from "./product-projection-leaf-method-contract-helpers.js";
import type { SessionEvent } from "@orvlet/contracts";
import type { ConversationDelta } from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionEventsMethodContract extends ProductProjectionHelpersMethodContract {
  protected abstract onSessionResumed(event: SessionEvent): ConversationDelta[];

  protected abstract onHookRunLifecycle(event: SessionEvent): ConversationDelta[];

  protected abstract onRewindTriggered(event: SessionEvent): ConversationDelta[];

  protected abstract onSessionCreated(event: SessionEvent): ConversationDelta[];

  protected abstract onSessionTitleUpdated(event: SessionEvent): ConversationDelta[];

  protected abstract onTurnStarted(fact: CanonicalUserIntentFact): ConversationDelta[];

  protected abstract onTurnComplete(event: SessionEvent): ConversationDelta[];

  protected abstract onTurnError(event: SessionEvent): ConversationDelta[];

  protected abstract onModelNetworkStatus(event: SessionEvent): ConversationDelta[];

  protected abstract onStreamRecoveryStarted(event: SessionEvent): ConversationDelta[];

  protected abstract onStreamRecoveryTailDiscarded(event: SessionEvent): ConversationDelta[];

  protected abstract onStreamRecoveryRetryStarted(event: SessionEvent): ConversationDelta[];

  protected abstract onModelRequest(event: SessionEvent): ConversationDelta[];

  protected abstract onModelStreaming(fact: CanonicalAssistantSegmentFact): ConversationDelta[];

  protected abstract onAssistantFeedbackUpdated(event: SessionEvent): ConversationDelta[];

  protected abstract onAssistantDisplayUpdated(event: SessionEvent): ConversationDelta[];

  protected abstract onAssistantMessageEdited(event: SessionEvent): ConversationDelta[];

  protected abstract onToolCallScheduled(event: SessionEvent): ConversationDelta[];

  protected abstract onToolCallActivity(event: SessionEvent): ConversationDelta[];

  protected abstract onToolCallResult(event: SessionEvent): ConversationDelta[];

  protected abstract onToolCallError(event: SessionEvent): ConversationDelta[];

  protected abstract onPermissionRequested(event: SessionEvent): ConversationDelta[];

  protected abstract onPermissionResolved(event: SessionEvent): ConversationDelta[];

  protected abstract onPermissionReviewerUpdated(event: SessionEvent): ConversationDelta[];

  protected abstract onPermissionDenied(event: SessionEvent): ConversationDelta[];

  protected abstract onWorkspaceHookReviewRequested(event: SessionEvent): ConversationDelta[];

  protected abstract onWorkspaceHookReviewSettled(event: SessionEvent): ConversationDelta[];

  protected abstract onWorkspaceHookReviewSuperseded(event: SessionEvent): ConversationDelta[];

  protected abstract onWorkspaceHookAdmissionUpdated(event: SessionEvent): ConversationDelta[];

  protected abstract onTurnInterruptionChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onTranscriptSaveChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onTurnBriefChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onTaskMemoryChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onAgentProfileDefaultsChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onAdvisorModelChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onUserInputAutoResolutionUpdated(event: SessionEvent): ConversationDelta[];

  protected abstract onTurnSteerQueued(event: SessionEvent): ConversationDelta[];

  protected abstract onTurnSteerDispatchChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onTurnSteerDeliveryChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onTurnSteerDrained(event: SessionEvent): ConversationDelta[];

  protected abstract onTurnSteerDiscarded(event: SessionEvent): ConversationDelta[];

  protected abstract onTurnStopRequested(event: SessionEvent): ConversationDelta[];

  protected abstract onSessionInputPromoted(event: SessionEvent): ConversationDelta[];

  protected abstract onTurnSteerReordered(event: SessionEvent): ConversationDelta[];

  protected abstract onQueueAutoDrainChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onExternalAgentChanged(event: SessionEvent): ConversationDelta[];
  protected abstract onExternalAgentCommandsChanged(event: SessionEvent): ConversationDelta[];
  protected abstract onAiChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onTaskMcpServersChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onFollowupModeChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onSessionModeChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onSubagentSpawned(event: SessionEvent): ConversationDelta[];

  protected abstract onSubagentMessage(event: SessionEvent): ConversationDelta[];

  protected abstract onSubagentStopped(event: SessionEvent): ConversationDelta[];

  protected abstract onBackgroundTaskLifecycle(event: SessionEvent): ConversationDelta[];

  protected abstract onDynamicWorkflowRunProgress(event: SessionEvent): ConversationDelta[];

  protected abstract onModelFallback(event: SessionEvent): ConversationDelta[];

  protected abstract onTaskBudgetStopped(event: SessionEvent): ConversationDelta[];

  protected abstract onTaskRoutingChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onFastModeChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onTaskServiceTierChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onModelRouted(event: SessionEvent): ConversationDelta[];

  protected abstract onModelRefused(event: SessionEvent): ConversationDelta[];

  protected abstract onReviewLoopResult(event: SessionEvent): ConversationDelta[];

  protected abstract onVideoAnalysisProgress(event: SessionEvent): ConversationDelta[];
  protected abstract onModelImagesOffloaded(event: SessionEvent): ConversationDelta[];
  protected abstract onUnattendedFullAccessAttenuated(event: SessionEvent): ConversationDelta[];
  protected abstract onExternalAgentResumeFallback(event: SessionEvent): ConversationDelta[];
  protected abstract onExternalAgentFolderTrust(event: SessionEvent): ConversationDelta[];

  protected abstract onWorkingFolderReported(event: SessionEvent): ConversationDelta[];

  protected abstract onDecisionReported(event: SessionEvent): ConversationDelta[];

  protected abstract onContextReloaded(event: SessionEvent): ConversationDelta[];

  protected abstract onStreamRuleFired(event: SessionEvent): ConversationDelta[];

  protected abstract onMemoryChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onMemoryChangeUndone(event: SessionEvent): ConversationDelta[];

  protected abstract onDeniedActionRetryAdmitted(event: SessionEvent): ConversationDelta[];

  protected abstract onMemoryRecalled(event: SessionEvent): ConversationDelta[];

  protected abstract onModelSelected(event: SessionEvent): ConversationDelta[];

  protected abstract onModelComplete(event: SessionEvent): ConversationDelta[];

  protected abstract onCompactLifecycle(event: SessionEvent): ConversationDelta[];

  protected abstract onTargetChanged(event: SessionEvent): ConversationDelta[];

  protected abstract onTargetVerification(event: SessionEvent): ConversationDelta[];

  protected abstract onSessionForked(event: SessionEvent): ConversationDelta[];
}
