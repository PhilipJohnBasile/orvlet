import { getWorkerAssignmentAnchor, getWorkerParentBranch, deliverWorkerCompletion } from "./worker-task-completion.js";
import { configureExternalAgentOptions } from "./external-agent-options.js";
import { grantPermissionFullAccess } from "../permission-full-access.js";
import { reviewApprovalRequest } from "../approval-review.js";
import { switchExternalAgent } from "./switch-external-agent.js";
import { compactExternalAgent, dismissExternalAgentCompaction } from "./external-agent-compact.js";
import { restartExternalAgent } from "./external-agent-restart.js";
import { installAgentRuntimeResilienceMethods } from "./resilience-install.js";
import { reviewChanges } from "../change-review.js";
import { runRoomTurn } from "../room-turn.js";
import {
  getSessionShellSelection,
  initializeSessionShellEnvironmentIfNeeded,
  updateConfig,
  setAutoCompactThresholdPercent,
  setAutoCompactStrategy,
  setAttachmentTokenBudget,
  setContextHandoffMaxChars,
  setExecutionState,
  getMode,
  getPlanEnabled,
  getSessionModelSelection,
  setSessionModelSelection,
  getProjectId,
  setWorkingDirectory,
  ensureSessionPersistedForExternalActivity,
  getActiveTurnInfo,
  getTools,
  invalidateToolCache,
  getToolRegistry,
  getToolExecutor,
  subscribeEvents,
  getSessionEventStore,
  notifyExternalChildSessionEvent,
  createChildClientPorts,
  getContextBuilder,
  getPendingPermissionRequests,
  getProjection,
  getSessionId,
} from "./config.js";
import { admitSessionModelMemory } from "./local-model-memory.js";
import { recordUserInputAutoResolutionUpdate } from "./interaction-auto-resolution.js";
import { recordDynamicWorkflowRunProgress } from "./dynamic-workflow-run-progress.js";
import { trackResumedDynamicWorkflowRun } from "./dynamic-workflow-run-track.js";
import { startSavedWorkflowRun } from "./dynamic-workflow-run-start.js";
import { amendWorkflowRunSettings } from "./dynamic-workflow-run-settings.js";
import {
  enqueueDeferredInput,
  steerTurn,
  beginActiveTurn,
  reserveTurnStart,
  releaseTurnStart,
  finishActiveTurn,
  createPendingInputId,
  rejectTurnSteer,
  hasPendingInput,
  hasInlineGuidePendingInput,
  fallbackPendingGuidesToQueue,
  drainPendingInput,
  clearAllPendingInputs,
  completeExternalQueueDrain,
  discardHeldPendingInputById,
  discardPendingInput,
  editPendingInputById,
  emitModeChanged,
  emitModelSelected,
  markPendingInputPromoting,
  releasePendingInputReservation,
  removePendingInputById,
  reorderPendingInput,
  reservePendingInputById,
  setFollowupMode,
  setQueueAutoDrain,
  discardPersistedPendingSteerInputs,
} from "./steering.js";
import { enqueueBackgroundTaskNotification, sealBackgroundTaskNotifications } from "./background-notifications.js";
import { drainPendingRuntimeCommandsForActiveLoop } from "./runtime-command-active-loop.js";
import { enqueueSubagentMessage } from "./subagent-messages.js";
import {
  acquireForegroundPromotionLease,
  drainRuntimeCommandQueue,
  enqueueRuntimeCommand,
  getActiveForegroundExecutionId,
  hasActiveOrQueuedTurnWork,
  releaseForegroundPromotionLease,
  stopActiveForegroundExecution,
} from "./runtime-command-queue.js";
import { hasResidencyBlockingWork, trackResidencyBlockingWork } from "./residency.js";
import {
  getTaskDisabledMcpServers,
  restoreTaskMcpServers,
  setTaskMcpServerEnabled,
  taskDisabledMcpToolNames,
} from "./task-mcp-servers.js";
import { getContextLimit, restoreContextLimit, setContextLimit } from "./context-limit.js";
import { createDefaultSubagentPort } from "./subagent.js";
import {
  ensureContextInitialized,
  getSkillCatalog,
  createContextBuilderFromSnapshot,
  loadProjectMemoryRoot,
  logMemorySkipped,
  discoverSkillsForContext,
  createConfigOnlyContextSnapshot,
  initializeMessageHistoryFromContext,
  extractToolCallsFromResult,
  shouldStreamModelText,
} from "./context.js";
import { injectPluginReferenceReminderFromTurn } from "./plugin-reference.js";
import { injectComposerContextFromTurn } from "./composer-context.js";
import { initializeMcp, startMcpStartup } from "./mcp.js";
import { runModelTextRequest } from "./model.js";
import { emitModelStreamingEvent } from "./model-streaming-event.js";
import { createModelStatusSink, logModelNetworkStatus } from "./model-status.js";
import {
  logContextUsageSnapshot,
  logModelRequestSteeringContext,
  buildModelMessageTailDiagnostics,
  buildContextUsageSnapshot,
  buildContextUsageBreakdownFromSnapshot,
  buildContextUsageCategory,
  buildToolUsageDetail,
  buildSkillUsageDetails,
  buildMessageRoleBreakdown,
  estimatedMetric,
  estimatedMetricFromKnown,
  sumMetrics,
} from "./context-usage.js";
import {
  toScheduleState,
  resumeFromStore,
  readSessionTodosForContext,
  readSessionTargetForContext,
  injectTargetStateIntoMessageHistory,
} from "./resume.js";
import {
  recordTargetChanged,
  continueActiveTargetIfIdle,
  targetContinuationCandidate,
  accountTargetTurnCompletion,
  startTargetTurnAccounting,
  heartbeatTargetTurnAccounting,
  finishTargetTurnAccounting,
  pauseActiveTargetForCancellation,
  activatePausedTargetAfterResume,
} from "./target.js";
import { recordGoalStateChangeReminder } from "./goal-state-reminder.js";
import { continueActiveTargetLoop } from "./target-continuation-loop.js";
import { recordExternalUserPrompt } from "./control-only-turn.js";
import { testModelConnectivity } from "./workspace-generate-text.js";
import { maybeStartGoalSummaryTitleGeneration } from "./goal-summary-title.js";
import { maybeStartSessionTitleGenerationFromExternalInput, setCustomSessionTitle } from "./session-title.js";
import { getSendNowJoinSignal, moveRunningWorkToBackground } from "./send-now-join.js";
import { appendContextItems } from "./append-context.js";
import { runShellCommandDuringTurn } from "./concurrent-shell.js";
import { getLastMainRequestUsage } from "./prompt-cache-facts.js";
import { getAgentProfileGenerationDefaults, setAgentProfileGenerationDefaults } from "./agent-profile-controls.js";
import { getSubagentDelegation, getSubagentLimits, resetSubagentLimits, setSubagentCaps, setSubagentDelegation } from "./subagent-controls.js";

export function installRuntimeCoreMethods(proto: Record<string, unknown>): void {
  proto.getSendNowJoinSignal = getSendNowJoinSignal;
  proto.getLastMainRequestUsage = getLastMainRequestUsage;
  proto.moveRunningWorkToBackground = moveRunningWorkToBackground;
  proto.updateConfig = updateConfig;
  proto.appendContextItems = appendContextItems;
  proto.runShellCommandDuringTurn = runShellCommandDuringTurn;
  proto.getSubagentDelegation = getSubagentDelegation;
  proto.setSubagentDelegation = setSubagentDelegation;
  proto.getAgentProfileGenerationDefaults = getAgentProfileGenerationDefaults;
  proto.setAgentProfileGenerationDefaults = setAgentProfileGenerationDefaults;
  proto.getSubagentLimits = getSubagentLimits;
  proto.setSubagentCaps = setSubagentCaps;
  proto.resetSubagentLimits = resetSubagentLimits;
  proto.setAutoCompactThresholdPercent = setAutoCompactThresholdPercent;
  proto.setAutoCompactStrategy = setAutoCompactStrategy;
  proto.setAttachmentTokenBudget = setAttachmentTokenBudget;
  proto.setContextHandoffMaxChars = setContextHandoffMaxChars;
  proto.setExecutionState = setExecutionState;
  proto.grantPermissionFullAccess = grantPermissionFullAccess;
  proto.reviewApprovalRequest = reviewApprovalRequest;
  proto.configureExternalAgentOptions = configureExternalAgentOptions;
  proto.switchExternalAgent = switchExternalAgent;
  proto.compactExternalAgent = compactExternalAgent;
  proto.dismissExternalAgentCompaction = dismissExternalAgentCompaction;
  proto.restartExternalAgent = restartExternalAgent;
  installAgentRuntimeResilienceMethods(proto);
  proto.reviewChanges = reviewChanges;
  proto.runRoomTurn = runRoomTurn;
  proto.initializeSessionShellEnvironmentIfNeeded = initializeSessionShellEnvironmentIfNeeded;
  proto.getSessionShellSelection = getSessionShellSelection;
  proto.getMode = getMode;
  proto.getPlanEnabled = getPlanEnabled;
  proto.getSessionModelSelection = getSessionModelSelection;
  proto.admitSessionModelMemory = admitSessionModelMemory;
  proto.setSessionModelSelection = setSessionModelSelection;
  proto.getProjectId = getProjectId;
  proto.setWorkingDirectory = setWorkingDirectory;
  proto.ensureSessionPersistedForExternalActivity = ensureSessionPersistedForExternalActivity;
  proto.maybeStartSessionTitleGenerationFromExternalInput =
    maybeStartSessionTitleGenerationFromExternalInput;
  proto.setCustomSessionTitle = setCustomSessionTitle;
  proto.maybeStartGoalSummaryTitleGeneration = maybeStartGoalSummaryTitleGeneration;
  proto.testModelConnectivity = testModelConnectivity;
  proto.recordExternalUserPrompt = recordExternalUserPrompt;
  proto.getActiveTurnInfo = getActiveTurnInfo;
  proto.getTools = getTools;
  proto.invalidateToolCache = invalidateToolCache;
  proto.getToolRegistry = getToolRegistry;
  proto.getToolExecutor = getToolExecutor;
  proto.subscribeEvents = subscribeEvents;
  proto.getSessionEventStore = getSessionEventStore;
  proto.notifyExternalChildSessionEvent = notifyExternalChildSessionEvent;
  proto.createChildClientPorts = createChildClientPorts;
  proto.getContextBuilder = getContextBuilder;
  proto.getPendingPermissionRequests = getPendingPermissionRequests;
  proto.recordUserInputAutoResolutionUpdate = recordUserInputAutoResolutionUpdate;
  proto.recordDynamicWorkflowRunProgress = recordDynamicWorkflowRunProgress;
  proto.trackResumedDynamicWorkflowRun = trackResumedDynamicWorkflowRun;
  proto.startSavedWorkflowRun = startSavedWorkflowRun;
  proto.amendWorkflowRunSettings = amendWorkflowRunSettings;
  proto.getProjection = getProjection;
  proto.getSessionId = getSessionId;
  proto.enqueueDeferredInput = enqueueDeferredInput;
  proto.steerTurn = steerTurn;
  proto.beginActiveTurn = beginActiveTurn;
  proto.reserveTurnStart = reserveTurnStart;
  proto.releaseTurnStart = releaseTurnStart;
  proto.finishActiveTurn = finishActiveTurn;
  proto.createPendingInputId = createPendingInputId;
  proto.rejectTurnSteer = rejectTurnSteer;
  proto.hasPendingInput = hasPendingInput;
  proto.hasInlineGuidePendingInput = hasInlineGuidePendingInput;
  proto.fallbackPendingGuidesToQueue = fallbackPendingGuidesToQueue;
  proto.drainPendingInput = drainPendingInput;
  proto.enqueueRuntimeCommand = enqueueRuntimeCommand;
  proto.drainRuntimeCommandQueue = drainRuntimeCommandQueue;
  proto.hasActiveOrQueuedTurnWork = hasActiveOrQueuedTurnWork;
  proto.hasResidencyBlockingWork = hasResidencyBlockingWork;
  proto.trackResidencyBlockingWork = trackResidencyBlockingWork;
  proto.acquireForegroundPromotionLease = acquireForegroundPromotionLease;
  proto.getActiveForegroundExecutionId = getActiveForegroundExecutionId;
  proto.releaseForegroundPromotionLease = releaseForegroundPromotionLease;
  proto.stopActiveForegroundExecution = stopActiveForegroundExecution;
  proto.getWorkerAssignmentAnchor = getWorkerAssignmentAnchor;
  proto.getWorkerParentBranch = getWorkerParentBranch;
  proto.deliverWorkerCompletion = deliverWorkerCompletion;
  proto.enqueueBackgroundTaskNotification = enqueueBackgroundTaskNotification;
  proto.enqueueSubagentMessage = enqueueSubagentMessage;
  proto.drainPendingRuntimeCommandsForActiveLoop = drainPendingRuntimeCommandsForActiveLoop;
  proto.sealBackgroundTaskNotifications = sealBackgroundTaskNotifications;
  proto.discardPendingInput = discardPendingInput;
  proto.removePendingInputById = removePendingInputById;
  proto.reservePendingInputById = reservePendingInputById;
  proto.markPendingInputPromoting = markPendingInputPromoting;
  proto.releasePendingInputReservation = releasePendingInputReservation;
  proto.editPendingInputById = editPendingInputById;
  proto.reorderPendingInput = reorderPendingInput;
  proto.setQueueAutoDrain = setQueueAutoDrain;
  proto.completeExternalQueueDrain = completeExternalQueueDrain;
  proto.setFollowupMode = setFollowupMode;
  proto.setTaskMcpServerEnabled = setTaskMcpServerEnabled;
  proto.getTaskDisabledMcpServers = getTaskDisabledMcpServers;
  proto.restoreTaskMcpServers = restoreTaskMcpServers;
  proto.setContextLimit = setContextLimit;
  proto.getContextLimit = getContextLimit;
  proto.restoreContextLimit = restoreContextLimit;
  proto.taskDisabledMcpToolNames = taskDisabledMcpToolNames;
  proto.emitModelSelected = emitModelSelected;
  proto.emitModeChanged = emitModeChanged;
  proto.discardPersistedPendingSteerInputs = discardPersistedPendingSteerInputs;
  proto.discardHeldPendingInputById = discardHeldPendingInputById;
  proto.clearAllPendingInputs = clearAllPendingInputs;
  proto.createDefaultSubagentPort = createDefaultSubagentPort;
  proto.ensureContextInitialized = ensureContextInitialized;
  proto.getSkillCatalog = getSkillCatalog;
  proto.createContextBuilderFromSnapshot = createContextBuilderFromSnapshot;
  proto.loadProjectMemoryRoot = loadProjectMemoryRoot;
  proto.logMemorySkipped = logMemorySkipped;
  proto.injectPluginReferenceReminderFromTurn = injectPluginReferenceReminderFromTurn;
  proto.injectComposerContextFromTurn = injectComposerContextFromTurn;
  proto.initializeMcp = initializeMcp;
  proto.startMcpStartup = startMcpStartup;
  proto.discoverSkillsForContext = discoverSkillsForContext;
  proto.createConfigOnlyContextSnapshot = createConfigOnlyContextSnapshot;
  proto.initializeMessageHistoryFromContext = initializeMessageHistoryFromContext;
  proto.extractToolCallsFromResult = extractToolCallsFromResult;
  proto.shouldStreamModelText = shouldStreamModelText;
  proto.runModelTextRequest = runModelTextRequest;
  proto.emitModelStreamingEvent = emitModelStreamingEvent;
  proto.createModelStatusSink = createModelStatusSink;
  proto.logModelNetworkStatus = logModelNetworkStatus;
  proto.logContextUsageSnapshot = logContextUsageSnapshot;
  proto.logModelRequestSteeringContext = logModelRequestSteeringContext;
  proto.buildModelMessageTailDiagnostics = buildModelMessageTailDiagnostics;
  proto.buildContextUsageSnapshot = buildContextUsageSnapshot;
  proto.buildContextUsageBreakdownFromSnapshot = buildContextUsageBreakdownFromSnapshot;
  proto.buildContextUsageCategory = buildContextUsageCategory;
  proto.buildToolUsageDetail = buildToolUsageDetail;
  proto.buildSkillUsageDetails = buildSkillUsageDetails;
  proto.buildMessageRoleBreakdown = buildMessageRoleBreakdown;
  proto.estimatedMetric = estimatedMetric;
  proto.estimatedMetricFromKnown = estimatedMetricFromKnown;
  proto.sumMetrics = sumMetrics;
  proto.toScheduleState = toScheduleState;
  proto.resumeFromStore = resumeFromStore;
  proto.readSessionTodosForContext = readSessionTodosForContext;
  proto.readSessionTargetForContext = readSessionTargetForContext;
  proto.injectTargetStateIntoMessageHistory = injectTargetStateIntoMessageHistory;
  proto.recordTargetChanged = recordTargetChanged;
  proto.recordGoalStateChangeReminder = recordGoalStateChangeReminder;
  proto.continueActiveTargetIfIdle = continueActiveTargetIfIdle;
  proto.continueActiveTargetLoop = continueActiveTargetLoop;
  proto.targetContinuationCandidate = targetContinuationCandidate;
  proto.accountTargetTurnCompletion = accountTargetTurnCompletion;
  proto.startTargetTurnAccounting = startTargetTurnAccounting;
  proto.heartbeatTargetTurnAccounting = heartbeatTargetTurnAccounting;
  proto.finishTargetTurnAccounting = finishTargetTurnAccounting;
  proto.pauseActiveTargetForCancellation = pauseActiveTargetForCancellation;
  proto.activatePausedTargetAfterResume = activatePausedTargetAfterResume;
}
