import {
  injectHookAdditionalContextIntoMessageHistory,
  runPreCompactHooks,
  runPostCompactHooks,
  runSessionEndHooks,
  runSessionStartHooks,
  runStopHooks,
  runSubagentStopHooks,
  runUserPromptSubmitHooks,
  shouldContinueAfterStopHooks,
} from "./hooks.js";
import { admitSessionModelSwitch, completeSessionModelSwitch } from "./hooks-model-switch.js";
import { executeTurn, executeTurnCommand } from "./turn.js";
import { editAssistantMessage } from "./assistant-message-edit.js";
import { admitPrompt } from "./prompt-admission.js";
import {
  executeManualCompact,
  autoCompactIfNeeded,
  reactiveCompactAfterContextExceeded,
} from "./compact.js";
import { microcompactIfNeeded } from "./microcompact.js";
import { compactActiveConversation } from "./compact-active.js";
import {
  executeRewindCommand,
  formatRewindStatus,
  rewindWorkspaceToCheckpoint,
  finishUnavailableRewind,
} from "./rewind.js";
import {
  rewindConversationToMessage,
  rewindCascadeToMessage,
  rewindToMessage,
  rewindWorkspaceToMessage,
} from "./rewind-message.js";
import {
  restoreWorkspaceCheckpointArtifact,
  copySessionMessagesForFork,
  listWorkspaceCheckpoints,
  forkWorkspaceFromCheckpoint,
  loadCheckpointMessagePreviews,
} from "./workspace-checkpoints.js";
import {
  createSelectionSideConversation,
  forkConversationBeforeMessage,
  forkStableConversationAtMessage,
  forkSessionAtMessageGuarded,
  listSessionTurns,
} from "./session-fork.js";
import { applyWorkspaceFileRewind, previewWorkspaceFileRewind } from "./file-rewind.js";
import {
  applyCheckpointRestore,
  listCheckpointTree,
  previewCheckpointRestore,
  readCheckpointFileState,
} from "./checkpoint-tree.js";
import {
  scheduleTools,
  executeTools,
  emitToolScheduledEvents,
  emitFileMutationCheckpoint,
  emitPermissionRequest,
  resolvePermission,
} from "./tools.js";
import { executeMcpAppToolCall, prepareMcpAppServers } from "../../mcp/mcp-apps/app-tool-call-runner.js";
import { setMcpAppPageTools } from "../../mcp/mcp-apps/page-tool-runtime.js";
import { executeLiveArtifactToolCall } from "../../tool/live-artifacts/live-artifact-tool-call-runner.js";
import {
  cancelBackgroundTask,
  cancelRunningRuntimeBackgroundTasks,
  hasRunningBackgroundTasks,
  stopBackgroundTask,
  buildBackgroundTaskPayload,
} from "./background.js";
import { readBackgroundBashOutput } from "./background-bash-output.js";
import {
  createEvent,
  appendEvent,
  notifyEventSinks,
  ensureSessionPersisted,
  isSessionPersisted,
} from "./events.js";
import {
  buildCompactTimelinePayload,
  persistCompactTimeline,
  finishCompactTimelineFailure,
  recoverInterruptedCompactTimelines,
  persistCompactSummary,
} from "./compact-persistence.js";
import {
  persistUserPrompt,
  persistSyntheticUserNotice,
  persistSyntheticUserNoticeForSession,
  persistAssistantMessage,
  persistMessage,
  persistPart,
  rebuildProjection,
} from "./message-persistence.js";
import {
  recordPendingModelChange,
  persistPendingModelChangeTimeline,
  persistAssistantTimelinePartForSession,
} from "./timeline-persistence.js";
import { generateWorkspaceText } from "./workspace-generate-text.js";
import { classifyWithPolicy, decide } from "./decision.js";
import { requestHumanRelease } from "./human-release.js";
import { drainMemoryExtractions, isProjectMemoryEnabled } from "../helpers/project-memory-extraction.js";

export function installRuntimeTurnMethods(proto: Record<string, unknown>): void {
  proto.runSessionStartHooks = runSessionStartHooks;
  proto.runUserPromptSubmitHooks = runUserPromptSubmitHooks;
  proto.runStopHooks = runStopHooks;
  proto.injectHookAdditionalContextIntoMessageHistory =
    injectHookAdditionalContextIntoMessageHistory;
  proto.shouldContinueAfterStopHooks = shouldContinueAfterStopHooks;
  proto.runSubagentStopHooks = runSubagentStopHooks;
  proto.runPreCompactHooks = runPreCompactHooks;
  proto.runPostCompactHooks = runPostCompactHooks;
  proto.runSessionEndHooks = runSessionEndHooks;
  proto.admitSessionModelSwitch = admitSessionModelSwitch;
  proto.completeSessionModelSwitch = completeSessionModelSwitch;
  proto.executeTurn = executeTurn;
  proto.admitPrompt = admitPrompt;
  proto.executeTurnCommand = executeTurnCommand;
  proto.executeManualCompact = executeManualCompact;
  proto.autoCompactIfNeeded = autoCompactIfNeeded;
  proto.microcompactIfNeeded = microcompactIfNeeded;
  proto.reactiveCompactAfterContextExceeded = reactiveCompactAfterContextExceeded;
  proto.compactActiveConversation = compactActiveConversation;
  proto.executeRewindCommand = executeRewindCommand;
  proto.formatRewindStatus = formatRewindStatus;
  proto.rewindWorkspaceToCheckpoint = rewindWorkspaceToCheckpoint;
  proto.rewindToMessage = rewindToMessage;
  proto.rewindCascadeToMessage = rewindCascadeToMessage;
  proto.rewindConversationToMessage = rewindConversationToMessage;
  proto.editAssistantMessage = editAssistantMessage;
  proto.rewindWorkspaceToMessage = rewindWorkspaceToMessage;
  proto.finishUnavailableRewind = finishUnavailableRewind;
  proto.restoreWorkspaceCheckpointArtifact = restoreWorkspaceCheckpointArtifact;
  proto.copySessionMessagesForFork = copySessionMessagesForFork;
  proto.listWorkspaceCheckpoints = listWorkspaceCheckpoints;
  proto.forkWorkspaceFromCheckpoint = forkWorkspaceFromCheckpoint;
  proto.forkStableConversationAtMessage = forkStableConversationAtMessage;
  proto.forkSessionAtMessageGuarded = forkSessionAtMessageGuarded;
  proto.listSessionTurns = listSessionTurns;
  proto.createSelectionSideConversation = createSelectionSideConversation;
  proto.forkConversationBeforeMessage = forkConversationBeforeMessage;
  proto.loadCheckpointMessagePreviews = loadCheckpointMessagePreviews;
  proto.previewWorkspaceFileRewind = previewWorkspaceFileRewind;
  proto.applyWorkspaceFileRewind = applyWorkspaceFileRewind;
  // Checkpoint tree (specs/checkpoints.md).
  proto.listCheckpointTree = listCheckpointTree;
  proto.previewCheckpointRestore = previewCheckpointRestore;
  proto.readCheckpointFileState = readCheckpointFileState;
  proto.applyCheckpointRestore = applyCheckpointRestore;
  proto.scheduleTools = scheduleTools;
  proto.executeTools = executeTools;
  // MCP Apps bridge tool calls (specs/mcp-apps.md).
  proto.executeMcpAppToolCall = executeMcpAppToolCall;
  proto.prepareMcpAppServers = prepareMcpAppServers;
  proto.setMcpAppPageTools = setMcpAppPageTools;
  // Live artifact bridge tool calls (specs/live-artifacts.md).
  proto.executeLiveArtifactToolCall = executeLiveArtifactToolCall;
  proto.emitToolScheduledEvents = emitToolScheduledEvents;
  proto.emitFileMutationCheckpoint = emitFileMutationCheckpoint;
  proto.emitPermissionRequest = emitPermissionRequest;
  proto.resolvePermission = resolvePermission;
  proto.readBackgroundBashOutput = readBackgroundBashOutput;
  proto.cancelBackgroundTask = cancelBackgroundTask;
  proto.stopBackgroundTask = stopBackgroundTask;
  proto.cancelRunningRuntimeBackgroundTasks = cancelRunningRuntimeBackgroundTasks;
  proto.hasRunningBackgroundTasks = hasRunningBackgroundTasks;
  proto.buildBackgroundTaskPayload = buildBackgroundTaskPayload;
  proto.createEvent = createEvent;
  proto.appendEvent = appendEvent;
  proto.notifyEventSinks = notifyEventSinks;
  proto.ensureSessionPersisted = ensureSessionPersisted;
  proto.isSessionPersisted = isSessionPersisted;
  proto.buildCompactTimelinePayload = buildCompactTimelinePayload;
  proto.persistCompactTimeline = persistCompactTimeline;
  proto.finishCompactTimelineFailure = finishCompactTimelineFailure;
  proto.recoverInterruptedCompactTimelines = recoverInterruptedCompactTimelines;
  proto.persistCompactSummary = persistCompactSummary;
  proto.persistUserPrompt = persistUserPrompt;
  proto.recordPendingModelChange = recordPendingModelChange;
  proto.persistPendingModelChangeTimeline = persistPendingModelChangeTimeline;
  proto.persistSyntheticUserNotice = persistSyntheticUserNotice;
  proto.persistSyntheticUserNoticeForSession = persistSyntheticUserNoticeForSession;
  proto.persistAssistantTimelinePartForSession = persistAssistantTimelinePartForSession;
  proto.persistAssistantMessage = persistAssistantMessage;
  proto.persistMessage = persistMessage;
  proto.persistPart = persistPart;
  proto.rebuildProjection = rebuildProjection;
  proto.generateWorkspaceText = generateWorkspaceText;
  proto.decide = decide;
  proto.requestHumanRelease = requestHumanRelease;
  proto.classifyWithPolicy = classifyWithPolicy;
  proto.drainMemoryExtractions = drainMemoryExtractions;
  proto.isProjectMemoryEnabled = isProjectMemoryEnabled;
}
