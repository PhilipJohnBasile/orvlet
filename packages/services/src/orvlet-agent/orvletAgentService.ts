import {
  CONVENE_COUNCIL_REMOTE_MESSAGE,
  isRemoteCouncilSession,
  orvletConveneCouncilCancelledNotificationParamsSchema,
  orvletConveneCouncilRequestParamsSchema,
  type OrvletConveneCouncilRequestParams,
  type OrvletConveneCouncilResponse,
} from "@orvlet/shared/orvlet-protocol";
import { taskWorkspaceMoveResultSchema } from "@orvlet/shared/task-workspace-move";
import {
  buildTextGeneratorRequestFromWorkspaceParams,
  resolveTextGeneratorPurposeForQuerySource,
  type TextGeneratorService,
} from "../text-generation/textGeneratorService.js";
import { prepareAttachmentSidecarHandoff } from "../document-extraction/index.js";
import {
  orvletHtmlPreviewRequestParamsSchema,
  type HtmlPreviewRenderPayload,
  type OrvletHtmlPreviewResponse,
  type VisualReplyAppearance,
} from "@orvlet/shared/visual-replies";
import { OPENCODE_TASK_METHOD, openCodeTaskRequestSchema, openCodeTaskResponseSchema, type OpenCodeTaskRequest, type OpenCodeTaskResponse } from "@orvlet/shared/opencode-server";
import { RequestReplayCache } from "@orvlet/shared/request-replay-cache";
import { ORVLET_APPLICATION_RUN_ID_ENV, parseApplicationRunId } from "@orvlet/shared/application-run";
import { orvletPermissionRulesProposeResultSchema } from "@orvlet/shared";
import { sessionEstimateResumeResultSchema } from "@orvlet/shared/prompt-cache-idle";
import { answerInterruptedTerminalSnapshotRequest } from "./interruptedTerminalSnapshotRequest.js";
import { repairHistoryResultSchema, repairBoundaryResultSchema } from "@orvlet/shared";
import { orvletAppControlCancelledSchema, orvletEmbedTextsCancelledSchema, type OrvletEmbedTextsPurpose } from "@orvlet/shared";
import { worktreeReadinessRequestSchema, worktreeReadinessResponseSchema, type WorktreeReadinessProtocolRequest, type GitWorktreeReadiness } from "@orvlet/shared";
import { taskBundleReceiptSchema } from "@orvlet/shared/task-bundle";
import { searchKnowledgeWithSubQueries } from "../knowledge/knowledgeSubQueries.js";
import { KNOWLEDGE_CITATION_INSPECT_METHOD, knowledgeCitationInspectParamsSchema } from "@orvlet/shared/citation-check";
import { knowledgeInspectionResponseSchema, type KnowledgeInspectionRequest, type KnowledgeInspectionResponse } from "@orvlet/shared";
import { commandDryRunResultSchema } from "@orvlet/shared/command-dry-run";
import { orvletEngineBuildRequestParamsSchema, type OrvletEngineBuildResponse } from "@orvlet/shared/engine-builds-host";
import { pastedSecretRequestParamsSchema, secretRequestConsumeParamsSchema, secretRequestStoreParamsSchema } from "@orvlet/shared/pasted-secrets";
import {
  brokerCredentialRequestParamsSchema,
  type BrokerCredentialResponse,
} from "@orvlet/shared/credential-broker";
import {
  auditHeadRecordParamsSchema,
  auditListResultSchema,
  auditSigningKeyRequestParamsSchema,
  auditSignHashParamsSchema,
  auditVerifyResultSchema,
  type AuditHeadWire,
  type AuditListParams,
  type AuditSigningKeyResponse,
  type AuditSignHashResponse,
  type AuditVerifyResultWire,
} from "@orvlet/shared/audit-log";

/**
 * Adds one problem to a verify result: the first problem stays first, later ones are listed after
 * it (specs/audit-log.md: verification reports every problem it finds).
 */
function addAuditProblem(result: AuditVerifyResultWire, seq: number, problem: string): AuditVerifyResultWire {
  const problems = [...(result.problems ?? []), { seq, problem }].slice(0, 100);
  const problemCount = (result.problemCount ?? result.problems?.length ?? (result.ok ? 0 : 1)) + 1;
  if (!result.ok) return { ...result, problems, problemCount };
  return { ...result, ok: false, firstInvalidSeq: seq, problem, problems, problemCount };
}

/**
 * Compares a verified log with the newest signed entry this Host recorded (specs/audit-log.md):
 * a log that ends before it lost its newest entries, and a different entry at its position means
 * the log was replaced. These problems are added to any the chain check found.
 */
export function checkAuditAnchor(
  result: AuditVerifyResultWire,
  anchor: AuditHeadWire | undefined,
): AuditVerifyResultWire {
  if (!anchor) {
    // Every entry is signed with this Host's key (strict verification), and each signed append is
    // reported to this Host: signed entries without a record mean the record was deleted.
    if (result.signed > 0) {
      return addAuditProblem(
        result,
        result.headSeq ?? 1,
        `The log has ${result.signed} signed entries, but this computer's Orvlet host has no record of its newest entry: the record was deleted (or the entries were written before the host kept one).`,
      );
    }
    return result;
  }
  const anchored = { ...result, anchoredSeq: anchor.seq };
  if ((result.headSeq ?? 0) < anchor.seq) {
    return addAuditProblem(
      anchored,
      (result.headSeq ?? 0) + 1,
      `The log ends at entry ${result.headSeq ?? 0}, but this computer's Orvlet host recorded entry ${anchor.seq}: newer entries were removed.`,
    );
  }
  if (result.anchorHash !== anchor.hash) {
    return addAuditProblem(
      anchored,
      anchor.seq,
      `Entry ${anchor.seq} is not the one this computer's Orvlet host recorded: the log was replaced.`,
    );
  }
  return anchored;
}

/** Only the query fields of `audit/list` (the workspace target is sent as `workspace`). */
function pickAuditQuery(query: Record<string, unknown>): Omit<AuditListParams, "workspace"> {
  const picked: Record<string, unknown> = {};
  for (const key of ["limit", "beforeSeq", "toolName", "kind", "outcome", "since"] as const) {
    if (query[key] !== undefined) picked[key] = query[key];
  }
  return picked as Omit<AuditListParams, "workspace">;
}
import { lastModelRequestResultSchema } from "@orvlet/shared/last-model-request";
import { providerRateLimitsResultSchema } from "@orvlet/shared/provider-rate-limits";
import { draftReadAheadResultSchema, promptCacheWarmResultSchema } from "@orvlet/shared/provider-cache-controls";
import { privacyFilterRevealResultSchema } from "@orvlet/shared/privacy-filter";
import {
  storageKeyRequestParamsSchema,
  type StorageKeyResponse,
} from "@orvlet/shared/storage-encryption";
import {
  terminalHandoffBindResultSchema,
  terminalHandoffGrantResultSchema,
  terminalHandoffInspectResultSchema,
  terminalHandoffReleaseResultSchema,
} from "@orvlet/shared/terminal-handoff";
import { agentInternalPorts } from "./orvletAgentInternalPorts.js";
import { requestPluginReferenceCatalog } from "#src/orvlet-agent/pluginReferenceCatalogRequest.js";
import {
  orvletLiveArtifactCallResultSchema,
  orvletLiveArtifactCallStartedSchema,
  orvletLiveArtifactMethods,
  orvletMcpAppCallResultSchema,
  orvletMcpAppCallStartedSchema,
  orvletMcpAppInvokePageToolParamsSchema,
  orvletMcpAppMethods,
  orvletMcpAppPageToolResultSchema,
  orvletMcpAppReadResourceResultSchema,
  orvletMcpAppSetPageToolsResultSchema,
  type OrvletMcpAppInvokePageToolParams,
  orvletMcpListResourcesResultSchema,
  orvletMcpResourceMethods,
  sessionDebugSnapshotSchema,
} from "@orvlet/shared";

// MCP Apps host → CLI request limits (specs/mcp-apps.md).
const MCP_APP_RESOURCE_TIMEOUT_MS = 30_000;
const MCP_APP_TOOL_CALL_TIMEOUT_MS = 15 * 60_000;
const MCP_APP_POLL_INTERVAL_MS = 500;
import type { OrvletAgentMcpServer } from "@orvlet/shared";
/* oxlint-disable eslint(max-lines) -- Orvlet Protocol transport, notification wiring, and app-facing session methods must use the same client/emitter as above. */
import { randomUUID } from "node:crypto";
import {
  ensureAgentProfileSupport,
  ensureExternalAgentSupport,
  ensureIndependentPlanSupport,
  ensurePermissionProfileSupport,
  ensureTemporarySessionSupport,
} from "./independentPlanSupport.js";
import {
  resolveAutomationProtocolFieldSupport,
  type AutomationProtocolFieldSupport,
} from "./automationProtocolCompatibility.js";
import {
  handleAutomationProtocolRequest,
  isAutomationProtocolRequest,
} from "./automationProtocolRequests.js";
import { providerAuthWorkspaceMatches } from "../model-provider/providerRequestAuth.js";
import {
  orvletAccountConnectorRequestParamsSchema,
  type OrvletAccountConnectorResponse,
} from "@orvlet/shared/account-connectors";
import { agentImageRequestFromParams, type AgentImageRequest } from "../model-provider/agentImageGeneration.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Emitter } from "@orvlet/rpc";
import {
  CHANGE_REVIEW_PROGRESS_NOTIFICATION,
  CHANGE_REVIEW_TIMEOUT_MS,
  changeReviewProgressSchema,
  changeReviewResultSchema,
  type ChangeReviewProgress,
} from "@orvlet/shared/change-review";
import { citationCheckResultSchema } from "@orvlet/shared/citation-check";
import {
  ROOM_TURN_PROGRESS_NOTIFICATION,
  roomTurnApprovalResultSchema,
  roomTurnProgressSchema,
  roomTurnResultSchema,
  type RoomTurnProgress,
} from "@orvlet/shared/model-rooms";
import type { IDisposable } from "@orvlet/rpc";
import type {
  ModelSelectionView,
} from "@orvlet/provider";
import {
  ORVLET_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
  formatLogPrefix,
  resolveWorkspaceKey,
  type TraceId,
  ORVLET_AGENT_PROVIDER,
  ORVLET_AGENT_PROVIDER_NOT_READY_CODE,
  ORVLET_AGENT_PROVIDER_NOT_READY_REASON,
  ORVLET_MODEL_REASONING_SEPARATOR,
  isRemoteWorkspaceIdentity,
  ORVLET_PROTOCOL_NAME,
  ORVLET_PROTOCOL_VERSION,
  orvletMcpListResultSchema,
  orvletPermissionRequestParamsSchema,
  orvletTakeoverGateParamsSchema,
  orvletRecordLearnedShortcutParamsSchema,
  orvletBrowserListParamsSchema,
  orvletBrowserExecuteParamsSchema,
  orvletComputerUseExecuteParamsSchema,
  orvletPhoneControlExecuteParamsSchema,
  orvletSessionSetPhoneControlResultSchema,
  orvletPhoneControlReadableParamsSchema,
  type OrvletPhoneControlExecuteResult,
  type ComputerUseCommand,
  type ComputerUseExecuteResult,
  orvletPluginsConfigureResultSchema,
  orvletPluginsInstallResultSchema,
  orvletPluginsListResultSchema,
  orvletPluginsMarketplaceMutationResultSchema,
  orvletPluginsOverviewResultSchema,
  orvletProcessChildProcessesResultSchema,
  orvletWorkspacePowerResumedResultSchema,
  type OrvletProcessChildProcess,
  orvletSkillsReferenceCatalogResultSchema,
  orvletWorkflowsDeleteResultSchema,
  orvletWorkflowsGetResultSchema,
  orvletWorkflowsListResultSchema,
  orvletWorkflowsMoveResultSchema,
  orvletWorkflowsCheckResultSchema,
  orvletWorkflowsGetVersionResultSchema,
  orvletWorkflowsRestoreVersionResultSchema,
  orvletWorkflowsSaveResultSchema,
  orvletWorkflowsVersionsResultSchema,
  orvletPermissionRulesGetResultSchema,
  orvletPermissionRulesTestResultSchema,
  orvletApprovalScopePreviewResultSchema,
  orvletCodeSearchResultSchema,
  type ArtifactReviewPolicy,
  type OrvletApprovalScopePreviewParams,
  type OrvletCodeSearchParams,
  orvletMcpInspectResultSchema,
  orvletMemoryReviewResultSchema,
  orvletMemoryReviseResultSchema,
  orvletMemorySourcesDeletedResultSchema,
  orvletTaskHistoryDeleteResultSchema,
  orvletMcpInspectCallToolResultSchema,
  orvletMcpListAppsResultSchema,
  orvletPermissionRulesUpdateResultSchema,
  orvletExtensionsListResultSchema,
  orvletExtensionsWidgetsResultSchema,
  orvletExtensionsTestResultSchema,
  orvletExtensionsUpdateResultSchema,
  type OrvletProjectPermissionRules,
  orvletWorkflowsRunsResultSchema,
  orvletWorkflowsUpdateMetaResultSchema,
  orvletPluginsRestoreBuiltinResultSchema,
  orvletPluginsSetEnabledResultSchema,
  orvletPluginsCancelOperationResultSchema,
  orvletPluginsUninstallResultSchema,
  orvletPluginsValidateResultSchema,
  orvletPluginsDescribeResultSchema,
  orvletProviderRuntimeHeadersCancelledSchema,
  orvletProviderEndpointLeaseReleasedSchema,
  orvletProviderRuntimeHeadersRequestParamsSchema,
  orvletWorkflowWorktreeRequestParamsSchema,
  orvletReviewCommentResolveRequestParamsSchema,
  orvletSessionSearchRequestParamsSchema,
  orvletGoogleWorkspaceExportParamsSchema,
  orvletGoogleWorkspaceDescribeParamsSchema,
  type OrvletGoogleWorkspaceExportParams,
  type OrvletGoogleWorkspaceExportResponse,
  type OrvletGoogleWorkspaceDescribeParams,
  type OrvletGoogleWorkspaceDescribeResponse,
  orvletGoogleWorkspaceEditParamsSchema,
  type OrvletGoogleWorkspaceEditParams,
  type OrvletGoogleWorkspaceEditResponse,
  orvletUserTerminalReadRequestParamsSchema,
  type OrvletInterruptedTerminalSnapshotResponse,
  type OrvletUserTerminalReadRequestParams,
  type OrvletUserTerminalReadResponse,
  orvletKnowledgeSearchRequestParamsSchema,
  orvletEmbedTextsRequestParamsSchema,
  orvletWorkspaceGenerateTextDeltaSchema,
  type OrvletWorkspaceGenerateTextDelta,
  orvletCodeMapRequestParamsSchema,
  type CodeMapQuery,
  type CodeMapQueryResult,
  type OrvletCodeMapResponse,
  type OrvletMotionOperation,
  type OrvletMotionResponse,
  orvletMotionRequestParamsSchema,
  orvletAdmitRunRequestParamsSchema,
  orvletSettleRunRequestParamsSchema,
  RUN_ADMISSION_ENV,
  type OrvletAdmitRunRequestParams,
  type OrvletAdmitRunResponse,
  type OrvletSettleRunRequestParams,
  type OrvletSettleRunResponse,
  orvletGenerateImageRequestParamsSchema,
  orvletGenerateMediaRequestParamsSchema,
  type OrvletGenerateImageResponse,
  type OrvletGenerateMediaRequestParams,
  type OrvletGenerateMediaResponse,
  orvletKnowledgeDocumentRequestParamsSchema,
  type KnowledgeDocumentReadResult,
  type OrvletKnowledgeDocumentResponse,
  orvletGitHubReferenceRequestParamsSchema,
  type OrvletGitHubReferenceResponse,
  orvletWebSearchBackendRequestParamsSchema,
  orvletMcpSignOutResultSchema,
  orvletMcpApproveToolDefinitionResultSchema,
  orvletSuggestTaskRequestParamsSchema,
  orvletDismissSuggestedTaskRequestParamsSchema,
  orvletAppControlRequestParamsSchema,
  type AppControlOperation,
  type OrvletAppControlResponse,
  type OrvletReviewCommentResolveRequestParams,
  type OrvletReviewCommentResolveResponse,
  type OrvletSessionSearchResponse,
  type OrvletKnowledgeSearchResponse,
  type OrvletEmbedTextsResponse,
  type KnowledgeSearchResponse,
  type OrvletWebSearchBackendResponse,
  type OrvletSuggestTaskResponse,
  type OrvletDismissSuggestedTaskResponse,
  type OrvletWorkflowWorktreeRequestParams,
  type OrvletWorkflowWorktreeResponse,
  orvletProviderTestModelConnectivityResultSchema,
  orvletProtocolEmptyResultSchema,
  orvletProtocolMethods,
  orvletProtocolNotifications,
  orvletSessionCloseResultSchema,
  orvletSessionCompactResultSchema,
  orvletSessionEventsResultSchema,
  orvletSessionGoalResultSchema,
  orvletSessionListResultSchema,
  orvletSessionSubagentsResultSchema,
  orvletSessionMessagesResultSchema,
  orvletSessionEventSchema,
  orvletSessionSendResultSchema,
  orvletSessionRequestRuntimePreferencesParamsSchema,
  orvletSessionRuntimePreferencesResultSchema,
  orvletSessionStateSnapshotSchema,
  orvletSessionSetOutputStyleResultSchema,
  orvletSessionSubscribeResultSchema,
  orvletStateUpdatedNotificationSchema,
  orvletUserInputRequestParamsSchema,
  orvletWorkspacePresentationSchema,
  orvletWorkspaceCancelGenerateTextResultSchema,
  orvletWorkspaceGenerateTextResultSchema,
  orvletWorkspaceHookTrustGrantResultSchema,
  orvletWorkspaceUpdateInteractionPreferencesResultSchema,
  orvletWorkspaceUpdateCompactionPreferencesResultSchema,
  autoCompactThresholdPercentSchema,
  autoCompactStrategySchema,
  attachmentTokenBudgetSchema,
  contextHandoffMaxCharsSchema,
  orvletWorkspaceUpdateModelIoPreferencesResultSchema,
  type OrvletSessionStateSnapshot,
  type OrvletAutomation,
  type OrvletAutomationRun,
  orvletWorkspaceUpdateDynamicWorkflowPolicyResultSchema,
  type DynamicWorkflowClientConfig,
  type OrvletTaskMode,
} from "@orvlet/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  mergeAutomationMutationToolDenylist,
} from "#src/orvlet-agent/automationToolPolicy.js";
import { ORVLET_AGENT_RUNTIME_UNAVAILABLE_CODE } from "./orvletAgent.js";
import type {
  OrvletProtocolRequestId,
  ModelSelection,
  OrvletProviderRuntimeHeadersRequestParams,
  OrvletProviderEndpointLeaseReleased,
  OrvletProviderRuntimeHeadersResponse,
  OrvletSessionEvent,
  OrvletSessionRuntimePreferencesScope,
  OrvletSavedWorkflowScope,
  OrvletStateUpdatedNotification,
  OrvletWorkspacePresentation,
  OrvletWorkspaceRef,
  OrvletSessionRuntimePreferencesResult,
} from "@orvlet/shared";
import type {
  IOrvletAgentService,
  OrvletAgentBackgroundBashOutputParams,
  OrvletAgentAppRuntimePreferences,
  OrvletAgentRuntimeLifecycleEvent,
  OrvletAgentAddPluginMarketplaceParams,
  OrvletAgentAppUsageParams,
  OrvletAgentCancelPluginOperationParams,
  OrvletAgentCompactParams,
  OrvletAgentConfigurePluginParams,
  OrvletAgentResetPluginConfigParams,
  OrvletAgentCreateSessionParams,
  OrvletAgentInstallPluginParams,
  OrvletAgentGenerateWorkspaceTextParams,
  OrvletAgentChangeReviewParams,
  OrvletAgentTestModelConnectivityParams,
  OrvletAgentGoalParams,
  OrvletAgentGrantWorkspaceHookTrustParams,
  OrvletAgentInitializeResult,
  OrvletAgentListSessionsParams,
  OrvletAgentListSessionSubagentsParams,
  OrvletAgentReadWorkspacePresentationParams,
  OrvletAgentReadSessionEventsParams,
  OrvletAgentReadSessionMessagesParams,
  OrvletAgentReadSessionParams,
  OrvletAgentRestoreDefaultPluginMarketplacesParams,
  OrvletAgentRemovePluginMarketplaceParams,
  OrvletAgentRespondSessionRuntimePreferencesParams,
  OrvletAgentResumeSessionParams,
  OrvletAgentSendPromptParams,
  OrvletAgentServiceEvent,
  OrvletAgentSessionSubscribeParams,
  OrvletAgentSessionTarget,
  OrvletAgentSessionRuntimePreferencesRequest,
  OrvletAgentTaskTokenUsageParams,
  OrvletAgentSetModeParams,
  OrvletAgentSetOutputStyleParams,
  OrvletAgentSetModelParams,
  OrvletAgentSetPluginEnabledParams,
  OrvletAgentSetThoughtLevelParams,
  OrvletAgentPluginReferenceCatalogParams,
  OrvletAgentSkillReferenceCatalogParams,
  OrvletAgentDeleteSavedWorkflowParams,
  OrvletAgentGetSavedWorkflowParams,
  OrvletAgentListSavedWorkflowRunsParams,
  OrvletAgentListSavedWorkflowsParams,
  OrvletAgentMoveSavedWorkflowParams,
  OrvletAgentSavedWorkflowTarget,
  OrvletAgentCheckSavedWorkflowScriptParams,
  OrvletAgentGetSavedWorkflowVersionParams,
  OrvletAgentListSavedWorkflowVersionsParams,
  OrvletAgentRestoreSavedWorkflowVersionParams,
  OrvletAgentSaveSavedWorkflowScriptParams,
  OrvletAgentUpdateSavedWorkflowMetaParams,
  OrvletAgentPluginViewParams,
  OrvletAgentUninstallPluginParams,
  OrvletAgentUpdatePluginParams,
  OrvletAgentRestoreBuiltinPluginParams,
  OrvletAgentUpdatePluginMarketplaceParams,
  OrvletAgentValidatePluginParams,
  OrvletAgentDescribePluginParams,
  OrvletAgentListMcpServerStatusesParams,
  OrvletAgentWorkspaceTarget,
  OrvletAgentCreateAutomationParams,
  OrvletAgentUpdateAutomationParams,
  OrvletAgentAutomationIdParams,
  OrvletAgentSetAutomationEnabledParams,
  OrvletAgentDeleteAutomationRunParams,
  OrvletAgentAttachmentBeginParams,
  OrvletAgentAttachmentChunkParams,
  OrvletAgentAttachmentReadParams,
  OrvletAgentConversationAttachmentReadParams,
  OrvletAgentConversationAttachmentStatParams,
  OrvletAgentAttachmentPreviewSourceParams,
  OrvletAgentAttachmentTerminalParams,
  OrvletAgentConversationCommandParams,
  OrvletAgentCommandsQueryParams,
  OrvletAgentConversationFileChangesParams,
  OrvletAgentConversationFileRewindPreviewParams,
  OrvletAgentConversationCheckpointsParams,
  OrvletAgentConversationCheckpointRestorePreviewParams,
  OrvletAgentConversationRowsRangeParams,
  OrvletAgentConversationPlansParams,
  OrvletAgentConversationWorkflowRunEventsParams,
  OrvletAgentConversationWorkflowRunArtifactDataParams,
  OrvletAgentConversationWorkflowRunArtifactReadParams,
  OrvletAgentConversationWorkflowRunArtifactsParams,
  OrvletAgentConversationWorkflowRunNodeResultParams,
  OrvletAgentConversationWorkflowRunWorkspaceParams,
  OrvletAgentConversationWorkflowRunsParams,
  OrvletAgentConversationResyncParams,
  OrvletAgentConversationSubscribeParams,
  OrvletAgentConversationUnsubscribeParams,
  OrvletAgentConnectionFlowParams,
  OrvletAgentSessionsIndexSubscribeParams,
  OrvletAgentWorkspaceConfigSubscribeParams,
} from "./orvletAgent.js";
import {
  backgroundBashOutputResultSchema,
  v4BackgroundBashOutputParamsSchema,
  V4_WIRE_PROTOCOL_VERSION,
  PROTOCOL_V4_LIMITS,
  clientHelloSchema,
  commandAckSchema,
  commandPayloadSchemas,
  commandsQueryParamsSchema,
  commandsQueryResultSchema,
  conversationTopic,
  conversationTopicWireCandidateSchema,
  sessionsIndexTopic,
  sessionsIndexTopicWireCandidateSchema,
  MAX_LEGACY_TASK_IDS_PER_SUBSCRIBE,
  V4_METHODS,
  V4_NOTIFICATIONS,
  v4AttachmentAbortResultSchema,
  v4AttachmentBeginResultSchema,
  v4AttachmentChunkResultSchema,
  v4AttachmentCommitResultSchema,
  v4AttachmentPreviewSourceParamsSchema,
  v4AttachmentPreviewSourceResultSchema,
  v4AttachmentReadParamsSchema,
  v4AttachmentReadResultSchema,
  v4ConversationAttachmentReadParamsSchema,
  v4ConversationAttachmentReadResultSchema,
  v4ConversationAttachmentStatParamsSchema,
  v4ConversationAttachmentStatResultSchema,
  v4ConnectionFlowResultSchema,
  v4ConversationFileChangesResultSchema,
  v4ConversationFileRewindPreviewResultSchema,
  v4ConversationCheckpointsResultSchema,
  v4ConversationCheckpointRestorePreviewResultSchema,
  v4ConversationCheckpointFileStateResultSchema,
  v4ConversationRowsRangeResultSchema,
  v4ConversationPlansResultSchema,
  v4ConversationWorkflowRunEventsResultSchema,
  v4ConversationWorkflowRunArtifactDataResultSchema,
  v4ConversationWorkflowRunArtifactReadResultSchema,
  v4ConversationWorkflowRunArtifactsResultSchema,
  v4ConversationWorkflowRunNodeResultResultSchema,
  v4ConversationWorkflowRunWorkspaceResultSchema,
  v4ConversationWorkflowRunsResultSchema,
  v4ConversationResyncResultSchema,
  v4ConversationSubscribeResultSchema,
  v4ConversationUsageResultSchema,
  v4SessionsIndexSubscribeResultSchema,
  v4UsageStatsResultSchema,
  v4WorkspaceConfigSubscribeResultSchema,
  workspaceConfigTopic,
  workspaceConfigTopicWireCandidateSchema,
  utf8JsonByteLength,
  ORVLET_ATTACHMENT_FAULT_CODES,
  OrvletAttachmentFaultError,
  type CommandAck,
  type ConversationTopicWireCandidate,
  type SessionsIndexTopicWireCandidate,
  type WorkspaceConfigTopicWireCandidate,
  type CommandEnvelope,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  readTrustedOrvletAgentV4Connection,
  readTrustedOrvletAgentV4UnsubscribeRoute,
} from "./orvletAgentConnectionScope.js";
import { createBackgroundSessionEventCoalescer } from "#src/orvlet-agent/orvletSessionEventCoalescer.js";
import { NotifyingAutomationService } from "#src/session/notifyingAutomationService.js";
import { toAutomationCreateParams } from "./automationCreateParams.js";
import { AutomationRepo } from "#src/session/automationRepo.js";
import { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import { OrvletAgentMcpStatusModeUnsupportedError } from "#src/orvlet-agent/orvletAgentErrors.js";
import { OrvletAgentProcessManager } from "./orvletAgentProcessManager.js";
import type { OrvletAgentProcessManagerOptions } from "./orvletAgentProcessManager.js";
import {
  OrvletProtocolRequestTimeoutError,
  type OrvletProtocolClient,
} from "./orvletProtocolClient.js";
import { getDataBaseDir, getExportLogDir } from "../paths.js";
import { writeRedactedTranscript } from "./sessionTranscriptExport.js";
import { orvletMcpOAuthCredentialsRequestParamsSchema } from "@orvlet/shared/mcp-oauth-credentials";
import type { AccountConnectorAgentHost } from "../account-connectors/accountConnectors.js";
import type { McpOAuthCredentialHost } from "../credential/mcpOAuthCredentialHost.js";
import {
  collectBrowserAmbientContext,
  type BrowserAmbientContextExecutor,
} from "./orvletAgentBrowserAmbientContext.js";
import type { BrowserAttentionOwner } from "../browser/browserAttentionOwner.js";
import {
  isTakeoverGatedTool,
  takeoverTaskKey,
  type ITakeoverService,
} from "../takeover/takeoverService.js";
import {
  isLearnedShortcutTool,
  orvletLearnedShortcutMatchParamsSchema,
  type OrvletLearnedShortcutMatchResponse,
} from "@orvlet/shared/learned-shortcuts";
import type { ILearnedShortcutService } from "../shortcuts/learnedShortcutService.js";
import { registerMemoryDiagnosticsProvider } from "#src/memoryDiagnostics.js";
import {
  SESSION_EVENTS_ENDING_INTERACTIONS,
  SETTLED_RESOLVE_ACK_STATUSES,
  forgetPendingInteractionRequests,
} from "./pendingInteractionRequests.js";

const logger = createServiceLogger("orvlet-agent-service");
const PLUGIN_MANAGEMENT_WORKSPACE_DIR_NAME = "plugin-workspace";
// Once state detection completes, it releases MCP subprocesses; it only operates on the control side and does not recycle the session process.
const MCP_STATUS_LANE_IDLE_TIMEOUT_MS = 30_000;
/** Row 2842: the plugin lane (catalog and management calls) holds a whole agent process, so it is released like the MCP status lane. */
const PLUGIN_LANE_IDLE_TIMEOUT_MS = 30_000;
// For the bundled Claude marketplace, first access requires cloning/copying the GitHub repository; the 30s default timeout will kill the health agent.
// Plugin market management is low-frequency network I/O, so it gets its own timeout and does not affect the real-time failure boundary of ordinary session messages.
const PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS = 5 * 60_000;
/** A memory review reads at most a few hundred small files; a deletion rewrites a few more. */
const MEMORY_REVIEW_REQUEST_TIMEOUT_MS = 60_000;
// Deleting task history closes open tasks and rewrites freed database pages (specs/task-history-deletion.md).
const TASK_HISTORY_DELETE_TIMEOUT_MS = 120_000;
/** The resource manager updates every second; subprocess imaging is a pure in-memory request, so if this round times out without a response, it must not slow down sampling screening. */
const CHILD_PROCESSES_REQUEST_TIMEOUT_MS = 800;
/** workspace/powerResumed answers at once (it only arms timers); a busy agent misses one wake. */
const POWER_RESUMED_REQUEST_TIMEOUT_MS = 5_000;
const PLUGIN_OPERATION_CANCEL_REQUEST_TIMEOUT_MS = 5_000;
const SESSION_COMPACT_REQUEST_TIMEOUT_MS = 5 * 60_000;

interface PendingPermissionRequest {
  client: OrvletProtocolClient;
  protocolRequestId: OrvletProtocolRequestId;
}

interface PendingProviderRuntimeHeadersRequest extends PendingPermissionRequest {
  request: OrvletProviderRuntimeHeadersRequestParams;
  responding?: boolean;
}

interface PendingSessionRuntimePreferencesRequest extends PendingPermissionRequest {
  request: OrvletAgentSessionRuntimePreferencesRequest;
  timeout: ReturnType<typeof setTimeout>;
  workspaceKey: string;
  /** The requesting client's Host-owned workspace binding. */
  workspace: OrvletAgentWorkspaceTarget;
}

interface PendingMcpAppPageToolInvoke extends PendingPermissionRequest {
  request: OrvletMcpAppInvokePageToolParams;
  timeout: ReturnType<typeof setTimeout>;
}

type SessionCreateCompatField =
  | "persistence"
  | "thoughtLevel"
  | "mcpServers"
  | "inheritedMcpServers"
  | "toolAllowlist"
  | "toolDenylist"
  | "dynamicWorkflowEnabled";
type SessionResumeCompatField =
  | "thoughtLevel"
  | "mcpServers"
  | "inheritedMcpServers"
  | "toolAllowlist"
  | "toolDenylist"
  | "dynamicWorkflowEnabled";
type SessionSendCompatField =
  | "browserAmbientContext"
  | "automationId"
  | "toolDenylist";

const SESSION_CREATE_OPTIONAL_COMPAT_FIELDS = new Set<SessionCreateCompatField>([
  "persistence",
  "thoughtLevel",
  "mcpServers",
  // Older CLIs do not know inherited servers (specs/config-inheritance.md); they run without them.
  "inheritedMcpServers",
  // Tool isolation: buildSessionCreateParams will include toolAllowlist/toolDenylist. If the old app-server
  // does not recognize the .strict() schema, we need to degrade gracefully instead of hard-failing the entire createSession.
  "toolAllowlist",
  "toolDenylist",
  // Dynamic workflow flag: same behavior as the old CLI when unknown
  // Skip the re-check: the workflow tools are not registered, so never let the whole creation hard-fail.
  "dynamicWorkflowEnabled",
]);
const SESSION_RESUME_OPTIONAL_COMPAT_FIELDS = new Set<SessionResumeCompatField>([
  "thoughtLevel",
  "mcpServers",
  "inheritedMcpServers",
  // Cold recovery also has tools bound; the old app-server does not recognize it at that point, so downgrade to a retry rather than a hard failure (same as for creation).
  "toolAllowlist",
  "toolDenylist",
  "dynamicWorkflowEnabled",
]);
const SESSION_SEND_OPTIONAL_COMPAT_FIELDS = new Set<SessionSendCompatField>([
  "browserAmbientContext",
  "automationId",
  "toolDenylist",
]);
// onDynamicSessionEvent when the subscription above is an immediate getClient / sessionSubscribe failure
// (the agent process has just started, so the runtime throws "Session is not active", a race, transport jitter),
// A bare .catch(() => {}) would swallow it silently and never retry, and the caller (including the syncer shadow subscribe) would treat
// emitter.event as a "successful subscription" and cache it, never rebuilding it — that session's final event will never come again
// sqlite is still in the old state, and the sidebar spinner switches to a bounded-size index to avoid repeated retries, covering the brief failure window.
const SESSION_SUBSCRIBE_RETRY_BASE_DELAY_MS = 500;
const SESSION_SUBSCRIBE_RETRY_MAX_DELAY_MS = 5_000;
const SESSION_SUBSCRIBE_MAX_ATTEMPTS = 8;
const MAX_TRACKED_SESSION_EVENT_IDS = 10_000;
const SSH_REMOTE_WORKSPACE_IDENTITY_PREFIX = "remote:ssh:";
const WSL_REMOTE_WORKSPACE_IDENTITY_PREFIX = "remote:wsl:";

function supportsLegacyRemoteTaskAllowlist(workspaceIdentity: string | undefined): boolean {
  return Boolean(
    workspaceIdentity?.startsWith(SSH_REMOTE_WORKSPACE_IDENTITY_PREFIX) ||
    workspaceIdentity?.startsWith(WSL_REMOTE_WORKSPACE_IDENTITY_PREFIX),
  );
}

function isClosedStdioTransportError(error: unknown): boolean {
  return error instanceof Error && error.message === "Orvlet agent stdio transport is closed";
}

interface SessionEventSequenceState {
  assignedSeqByEventId: Map<string, number>;
  assignedSeqEventIds: string[];
  liveEventIds: Set<string>;
  liveEventIdOrder: string[];
  lastAssignedSeq: number;
}

function isProtocolMethodNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === -32601
  );
}

/** An older CLI rejects a parameter it does not know (-32602); the preference then stays off there. */
function isInvalidParamsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === -32602
  );
}

function buildWorkspaceRef(params: OrvletAgentWorkspaceTarget): OrvletWorkspaceRef {
  return {
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity,
    remoteSessionId: params.remoteSessionId,
    workspaceKey: resolveWorkspaceKey(params),
  };
}

// The workflow has been preserved target Do you bring workspace: The project archive, and
// GUI The project group says `scope:"global"` The action is brought workspacePath; Only give `{ scope: "global" }` of
// The whole group does not carry, it is given services Selected by the carrier.
function savedWorkflowTargetHasWorkspace(
  params: OrvletAgentSavedWorkflowTarget,
): params is OrvletAgentWorkspaceTarget & { scope?: OrvletSavedWorkflowScope } {
  return typeof (params as Partial<OrvletAgentWorkspaceTarget>).workspacePath === "string";
}

// only when `scope` There is a definition of time RPC params: not to give scope The project archive retains the online shape that is literally consistent with today.
function savedWorkflowScopeParam(params: OrvletAgentSavedWorkflowTarget): {
  scope?: OrvletSavedWorkflowScope;
} {
  return params.scope === undefined ? {} : { scope: params.scope };
}

function ensurePluginManagementWorkspacePath(): string {
  const workspacePath = join(getDataBaseDir(), ".orvlet", PLUGIN_MANAGEMENT_WORKSPACE_DIR_NAME);
  // Plug-in management is the control surface ability, which cannot be reused due to the fact workspace was removed EPIPE is a session process.
  // It has a fixed interior cwd; actual workspace Continued through the agreement parameters CLI do it workspace-scope and judgment.
  mkdirSync(workspacePath, { recursive: true });
  return workspacePath;
}

// NOTE: this counts ONLY the per-session MCP servers passed through the Orvlet Protocol
// session/create params (the app→protocol channel). It is deliberately independent of the
// CLI/bootstrap MCP servers configured in ~/.orvlet/cli/config.json (mcp.servers), which the agent
// runtime connects separately and reports via the `mcp.server.connected`/toolCount events. So a
// createSession log line with mcpServerCount:0 is expected when every MCP server comes from the CLI
// config: the two numbers describe different channels, not a missing tool set.
function getMcpServerCount(params: { mcpServers?: readonly unknown[] }): number {
  return params.mcpServers?.length ?? 0;
}

function getMcpServerNames(params: { mcpServers?: readonly { name: string }[] }): string[] {
  return params.mcpServers?.map((server) => server.name) ?? [];
}

function parseInvalidParamsIssues(error: unknown): unknown[] {
  const errorLike = error as {
    code?: unknown;
    data?: unknown;
    message?: unknown;
  };
  const message = errorLike.message;
  if (
    errorLike.code !== -32602 ||
    typeof message !== "string" ||
    (message !== "Invalid params" && !message.startsWith("Invalid params — "))
  ) {
    return [];
  }
  const data = errorLike.data;
  if (!data || typeof data !== "object") {
    return [];
  }
  // The new version Agent sets Zod Added to the top message, The old compatible analysis is only accepted rigorously
  // "Invalid params", causes App/Agent When the version is wrong, you can’t miss the new field re-tests. field judgment remains only trusted
  // data Structured in issues, The field name cannot be guessed from the readable human resume.
  const serializedIssues = (data as { message?: unknown }).message;
  if (typeof serializedIssues !== "string") {
    return [];
  }
  try {
    const parsed = JSON.parse(serializedIssues) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function getUnrecognizedTopLevelKeys(error: unknown): string[] {
  const keys = new Set<string>();
  for (const issue of parseInvalidParamsIssues(error)) {
    if (!issue || typeof issue !== "object") {
      continue;
    }
    const issueLike = issue as {
      code?: unknown;
      keys?: unknown;
      path?: unknown;
    };
    if (
      issueLike.code !== "unrecognized_keys" ||
      (Array.isArray(issueLike.path) && issueLike.path.length > 0) ||
      !Array.isArray(issueLike.keys)
    ) {
      continue;
    }
    for (const key of issueLike.keys) {
      if (typeof key === "string") {
        keys.add(key);
      }
    }
  }
  return [...keys];
}

function getSessionCreateCompatFields(error: unknown): SessionCreateCompatField[] {
  const keys = getUnrecognizedTopLevelKeys(error);
  if (keys.length === 0) {
    return [];
  }
  if (
    !keys.every((key): key is SessionCreateCompatField =>
      SESSION_CREATE_OPTIONAL_COMPAT_FIELDS.has(key as SessionCreateCompatField),
    )
  ) {
    return [];
  }
  return keys;
}

function getSessionResumeCompatFields(error: unknown): SessionResumeCompatField[] {
  const keys = getUnrecognizedTopLevelKeys(error);
  if (keys.length === 0) {
    return [];
  }
  if (
    !keys.every((key): key is SessionResumeCompatField =>
      SESSION_RESUME_OPTIONAL_COMPAT_FIELDS.has(key as SessionResumeCompatField),
    )
  ) {
    return [];
  }
  return keys;
}

function getSessionSendCompatFields(error: unknown): SessionSendCompatField[] {
  const keys = getUnrecognizedTopLevelKeys(error);
  if (keys.length === 0) {
    return [];
  }
  if (
    !keys.every((key): key is SessionSendCompatField =>
      SESSION_SEND_OPTIONAL_COMPAT_FIELDS.has(key as SessionSendCompatField),
    )
  ) {
    return [];
  }
  return keys;
}

function isProtocolRequestTimeout(error: unknown, method: string): boolean {
  if (error instanceof OrvletProtocolRequestTimeoutError) {
    return error.method === method;
  }
  return error instanceof Error && error.message === `Orvlet Protocol request timed out: ${method}`;
}

function assertV4AttachmentNdjsonEnvelope(method: string, params: unknown): void {
  // actual CLI request id The number is increased; the number is wider 32-char id to be conservative exact-JSON meter.
  const bytes = utf8JsonByteLength({ id: "9".repeat(32), method, params }) + 1; // NDJSON newline
  if (bytes > PROTOCOL_V4_LIMITS.maxFrameBytes) {
    throw new Error("proto.frameTooLarge");
  }
}

export function buildSessionCreateParams(
  params: OrvletAgentCreateSessionParams & {
    dynamicWorkflowEnabled?: boolean;
  },
  omittedFields: ReadonlySet<SessionCreateCompatField> = new Set(),
) {
  return {
    sessionId: params.sessionId,
    ...(params.scheduledTask ? { scheduledTask: params.scheduledTask } : {}),
    ...(params.creationOperation ? { creationOperation: params.creationOperation } : {}),
    workspace: buildWorkspaceRef(params),
    parentSessionId: params.parentSessionId,
    mode: params.mode,
    model: params.model,
    // An external ACP agent (specs/external-agents.md) is never a compatibility field: dropping it
    // would run the built-in model on a prompt meant for that agent, so an old runtime refuses the
    // create instead (the support probe runs before this is sent).
    ...(params.externalAgent !== undefined ? { externalAgent: params.externalAgent } : {}),
    ...(params.persistence !== undefined && !omittedFields.has("persistence")
      ? { persistence: params.persistence }
      : {}),
    ...(params.thoughtLevel !== undefined && !omittedFields.has("thoughtLevel")
      ? { thoughtLevel: params.thoughtLevel }
      : {}),
    ...(params.titleGenerationEnabled !== undefined
      ? { titleGenerationEnabled: params.titleGenerationEnabled }
      : {}),
    // desktop-continuous The first/Restore to go session service, not passed legacy task adapter.
    // Before there was no UI has been analyzed MCP bring in strict protocol params, runtimeConfig Only see the empty MCP.
    // MCP is runtime Starting time, must be create/resume Demand for clear border transmission, follow-up sendPrompt cannot be supplemented.
    ...(params.mcpServers !== undefined && !omittedFields.has("mcpServers")
      ? { mcpServers: params.mcpServers }
      : {}),
    ...(params.inheritedMcpServers?.length && !omittedFields.has("inheritedMcpServers")
      ? { inheritedMcpServers: params.inheritedMcpServers }
      : {}),
    // Tool isolation fields are optional for old app-servers: their .strict() schema rejects them, the compatibility retry
    // drops them into omittedFields (not a hard failure), so they must use the same omittedFields gate.
    ...(params.toolAllowlist !== undefined && !omittedFields.has("toolAllowlist")
      ? { toolAllowlist: params.toolAllowlist }
      : {}),
    ...(params.toolDenylist !== undefined && !omittedFields.has("toolDenylist")
      ? { toolDenylist: params.toolDenylist }
      : {}),
    // Recipe limits (specs/recipes.md) are never a compatibility field: an agent that does not
    // know them refuses the create, so a recipe task never starts without its tool limit.
    ...("recipeLimits" in params && params.recipeLimits ? { recipeLimits: params.recipeLimits } : {}),
    // importedHistory It is the integrity of the history, not as thoughtLevel/persistence
    // Thus, in the old protocol compatibility re-tests, it will be missed, otherwise it will create a model that is accurate but has no historical content session.
    ...(params.importedHistory !== undefined ? { importedHistory: params.importedHistory } : {}),
    // A profile only restricts; it is never dropped by a compatibility retry (the agent is probed first).
    ...(params.permissionProfile !== undefined ? { permissionProfile: params.permissionProfile } : {}),
    ...(params.agentProfile !== undefined ? { agentProfile: params.agentProfile } : {}),
    // Only written when the host gate is true; an old CLI strict schema ignores it through the
    // compatibility retry instead of failing the whole create.
    ...(params.dynamicWorkflowEnabled === true && !omittedFields.has("dynamicWorkflowEnabled")
      ? { dynamicWorkflowEnabled: true }
      : {}),
  };
}

function buildSessionResumeParams(
  params: OrvletAgentResumeSessionParams & {
    dynamicWorkflowEnabled?: boolean;
  },
  omittedFields: ReadonlySet<SessionResumeCompatField> = new Set(),
) {
  return {
    sessionId: params.sessionId,
    workspace: buildWorkspaceRef(params),
    ...(params.thoughtLevel !== undefined && !omittedFields.has("thoughtLevel")
      ? { thoughtLevel: params.thoughtLevel }
      : {}),
    // Cold recovery session when app-server It may be re-created runtime; MCP Also need to follow resume The request is submitted.
    ...(params.mcpServers !== undefined && !omittedFields.has("mcpServers")
      ? { mcpServers: params.mcpServers }
      : {}),
    ...(params.inheritedMcpServers?.length && !omittedFields.has("inheritedMcpServers")
      ? { inheritedMcpServers: params.inheritedMcpServers }
      : {}),
    // Tool limits on resume must match the create path; otherwise a cold runtime rebuild loses the allow/deny
    // isolation. Old app-servers that do not know the fields degrade through omittedFields.
    ...(params.toolAllowlist !== undefined && !omittedFields.has("toolAllowlist")
      ? { toolAllowlist: params.toolAllowlist }
      : {}),
    ...(params.toolDenylist !== undefined && !omittedFields.has("toolDenylist")
      ? { toolDenylist: params.toolDenylist }
      : {}),
    // resume Not to take flag It will cause cold recovery to be lost Off-Peak The tool (and toolAllowlist The same cause).
    // The same reason: resume Not to take flag It will allow cold recovery to lose the workflow tool.
    ...(params.dynamicWorkflowEnabled === true && !omittedFields.has("dynamicWorkflowEnabled")
      ? { dynamicWorkflowEnabled: true }
      : {}),
  };
}

function buildSessionSendParams(
  params: OrvletAgentSendPromptParams,
  omittedFields: ReadonlySet<SessionSendCompatField> = new Set(),
) {
  return {
    sessionId: params.sessionId,
    // Execution of Identity/Limitations are not unforgettable compatibility fields; old Worker Without support, we must fail and cannot be silent.
    ...(params.modelSelection ? { modelSelection: params.modelSelection } : {}),
    ...(params.modelExecution ? { modelExecution: params.modelExecution } : {}),
    inputId: params.inputId,
    queryId: params.queryId,
    content: params.content,
    attachments: params.attachments,
    ...(params.browserAmbientContext !== undefined && !omittedFields.has("browserAmbientContext")
      ? { browserAmbientContext: params.browserAmbientContext }
      : {}),
    expectedRevision: params.expectedRevision,
    expectedProviderRevision: params.expectedProviderRevision,
    ...(params.automationId !== undefined && !omittedFields.has("automationId")
      ? { automationId: params.automationId }
      : {}),
    ...(params.toolDenylist !== undefined && !omittedFields.has("toolDenylist")
      ? { toolDenylist: params.toolDenylist }
      : {}),
  };
}

function buildSessionCompactParams(params: OrvletAgentCompactParams) {
  return {
    sessionId: params.sessionId,
    inputId: params.inputId,
    instructions: params.instructions,
    expectedRevision: params.expectedRevision,
  };
}

function formatModelSelectionForLog(ref: ModelSelection | undefined): string | null {
  if (!ref) {
    return null;
  }

  const base = `${ref.providerId}/${ref.modelId}`;
  const reasoningLevel = ref.options?.reasoningLevel;
  return reasoningLevel ? `${base}${ORVLET_MODEL_REASONING_SEPARATOR}${reasoningLevel}` : base;
}

function sessionEventKey(params: OrvletAgentSessionTarget): string {
  return `${resolveWorkspaceKey(params)}\u0000${params.sessionId}`;
}

function rememberBoundedEventId(ids: Set<string>, order: string[], eventId: string): boolean {
  if (ids.has(eventId)) {
    return false;
  }
  ids.add(eventId);
  order.push(eventId);
  while (order.length > MAX_TRACKED_SESSION_EVENT_IDS) {
    const removed = order.shift();
    if (removed) {
      ids.delete(removed);
    }
  }
  return true;
}

function permissionRequestKey(params: OrvletAgentSessionTarget & { requestId: string }): string {
  return `${sessionEventKey(params)}\u0000${params.requestId}`;
}

function userInputRequestKey(params: OrvletAgentSessionTarget & { requestId: string }): string {
  return `${sessionEventKey(params)}\u0000${params.requestId}`;
}

function mcpAppPageToolInvokeKey(params: OrvletAgentSessionTarget & { requestId: string }): string {
  return `${sessionEventKey(params)}\u0000${params.requestId}`;
}

function providerRuntimeHeadersRequestKey(
  params: OrvletAgentSessionTarget & { requestId: string },
): string {
  return `${sessionEventKey(params)}\u0000${params.requestId}`;
}

/**
 * level of process Provider Registry The read-only selection projection.
 *
 * local Worker It has its full Registry; Host Only with this projection to determine whether the model can be executed,
 * No longer to expand it runtimeModel and covered Worker The source of fact.
 */
interface ModelSelectionReadinessSource {
  getView(): Promise<ModelSelectionView>;
  onDidChange?: (listener: (view: ModelSelectionView) => void) => IDisposable;
}

interface OrvletAgentProviderReadinessSnapshot {
  readonly providerCount: number;
  readonly revision: string;
  readonly readiness: {
    readonly ready: boolean;
    readonly providerId?: string;
    readonly modelId?: string;
  };
}

function createProviderReadinessSnapshotFromSelectionView(
  view: ModelSelectionView,
): OrvletAgentProviderReadinessSnapshot {
  for (const provider of view.providers) {
    const model = provider.models[0];
    if (!model) continue;
    return {
      providerCount: view.providers.length,
      revision: `model-selection:${view.revision}`,
      readiness: {
        ready: true,
        providerId: provider.providerId,
        modelId: model.modelId,
      },
    };
  }
  return {
    providerCount: view.providers.length,
    revision: `model-selection:${view.revision}`,
    readiness: { ready: false },
  };
}

interface WaitingWorkspaceStartup {
  cancelled: boolean;
  lastLoggedRevision?: string;
  workspace: OrvletAgentWorkspaceTarget;
}

interface ActiveWorkspaceClient {
  client: OrvletProtocolClient;
  interactionPreferencesReady?: Promise<void>;
  /**
   * Only record whether the process has been passed during the life cycle provider/model Start the prohibition.
   * read-only topic You can start first CLI, However, it cannot be followed create/command Around the door prohibition.
   */
  modelExecutionEnabled: boolean;
  workspace: OrvletAgentWorkspaceTarget;
}

function createRuntimeUnavailableError(params: OrvletAgentWorkspaceTarget): Error & {
  code: typeof ORVLET_AGENT_RUNTIME_UNAVAILABLE_CODE;
  workspaceKey: string;
} {
  const error = new Error("Orvlet Agent runtime is not running.") as Error & {
    code: typeof ORVLET_AGENT_RUNTIME_UNAVAILABLE_CODE;
    workspaceKey: string;
  };
  error.code = ORVLET_AGENT_RUNTIME_UNAVAILABLE_CODE;
  error.workspaceKey = resolveWorkspaceKey(params);
  return error;
}

interface CreateOrvletAgentServiceOptions extends Omit<
  OrvletAgentProcessManagerOptions,
  "idleTimeoutMs"
> {
  /**
   * Awaited (at most 5 seconds, errors ignored) right before this Host submits an input that may
   * start a turn, so Host-side turn-start records such as the automatic commit snapshot
   * (specs/auto-commit.md, "Recording before the agent can act") are taken before the agent can
   * change any file. The returned handle is settled with the agent's answer.
   */
  beforeTurnInput?: (submission: OrvletAgentTurnInputSubmission) => OrvletAgentTurnInputHandle | undefined;
  openCodeTaskRequest?: (owner: object, request: OpenCodeTaskRequest) => Promise<OpenCodeTaskResponse>;
  closeOpenCodeTasks?: (owner: object) => void;
  resolveProviderRequestAuth?: (
    request: OrvletProviderRuntimeHeadersRequestParams,
  ) => Promise<OrvletProviderRuntimeHeadersResponse>;
  /**
   * Local endpoint pools (specs/ollama-endpoint-pools.md): the agent reports the outcome of the
   * logical request that held a lease; a lease of an agent process that went away is dropped.
   */
  releaseProviderEndpointLease?: (released: OrvletProviderEndpointLeaseReleased) => void;
  releaseProviderEndpointLeasesOf?: (workspace: {
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
  }) => void;
  /** Creates a managed worktree for an `isolation: "worktree"` workflow agent (specs/worktrees.md). */
  worktreeReadiness?: (request: WorktreeReadinessProtocolRequest) => Promise<GitWorktreeReadiness | null>;
  createWorkflowWorktree?: (
    request: OrvletWorkflowWorktreeRequestParams,
  ) => Promise<OrvletWorkflowWorktreeResponse>;
  /**
   * SearchSessions (specs/session-search.md): searches the Host task index for tasks of `workspace`,
   * which is always this runtime's own workspace binding, never a workspace named by the model.
   */
  searchSessions?: (request: {
    workspace: OrvletWorkspaceRef;
    query: string;
    limit: number;
    excludeSessionId: string;
  }) => Promise<OrvletSessionSearchResponse>;
  /**
   * ReviewCommentResolve (specs/review-feedback.md): resolves review comments that were delivered to the
   * asking session; the workspace is always this runtime's own binding.
   */
  resolveReviewComments?: (request: OrvletReviewCommentResolveRequestParams) => Promise<OrvletReviewCommentResolveResponse>;
  /**
   * Google Docs and Slides export (specs/google-docs-slides-export.md): the Local Host owns the
   * sign-in and every Google request; the agent only asks. Absent on a remote workspace's Host.
   */
  exportGoogleWorkspace?: (request: OrvletGoogleWorkspaceExportParams) => Promise<OrvletGoogleWorkspaceExportResponse>;
  describeGoogleWorkspace?: (request: OrvletGoogleWorkspaceDescribeParams) => Promise<OrvletGoogleWorkspaceDescribeResponse>;
  /** ReadGoogleSelection / ProposeGoogleEdit / ApplyGoogleEdit (specs/google-workspace-in-place-edit.md). */
  editGoogleWorkspace?: (request: OrvletGoogleWorkspaceEditParams) => Promise<OrvletGoogleWorkspaceEditResponse>;
  /**
   * Encrypted local storage (specs/encrypted-storage.md): the storage key for this Host's own agent,
   * only for the current key id. Never logged; delivered over the agent's private stdio pipe.
   */
  resolveStorageKey?: (keyId: string) => Promise<import("@orvlet/shared/storage-encryption").StorageKey | undefined>;
  /**
   * Audit log (specs/audit-log.md, specs/audit-log-secure-enclave-v153.md): the signing key of this
   * machine's audit log, for this Host's own agents only. A software Ed25519 key comes with its
   * private key (never logged; delivered over the agent's private stdio pipe); a Secure Enclave key
   * comes with its public key only, and the Host signs with `signAuditHash`.
   */
  resolveAuditSigningKey?: () => Promise<
    | {
        backend?: "software-ed25519";
        keyId: string;
        privateKeyDer: Uint8Array;
        notice?: string;
        retired?: readonly { keyId: string; publicKeyDer: Uint8Array }[];
      }
    | {
        backend: "secure-enclave-p256";
        keyId: string;
        publicKeyDer: Uint8Array;
        retired?: readonly { keyId: string; publicKeyDer: Uint8Array }[];
        notice?: string;
      }
    | undefined
  >;
  /** Signs one 32-byte audit entry hash with this Host's active Secure Enclave key. */
  signAuditHash?: (keyId: string, hash: Uint8Array) => Promise<Uint8Array>;
  /**
   * Audit log trust anchor (specs/audit-log.md): keeps the newest signed head this Host's agents
   * report, outside their database, and returns it for verification.
   */
  auditAnchor?: {
    record(head: AuditHeadWire): Promise<boolean>;
    get(): Promise<AuditHeadWire | undefined>;
  };
  /**
   * Credential broker (specs/credential-broker.md): the stored secret `broker:<name>`, for this
   * Host's own agents' allowlist proxy only. Never logged.
   */
  resolveBrokerCredential?: (name: string) => Promise<string | undefined>;
  /** Pasted secrets (specs/pasted-secret-vault.md): the stored value `pasted:<id>`, for this Host's own agents only. */
  resolvePastedSecret?: (id: string, projectKey?: string) => Promise<string | undefined>;
  /** Agent-requested secrets (row 3127): stores the user's answer; the value never comes back. */
  storeRequestedSecret?: (params: import("@orvlet/shared/pasted-secrets").SecretRequestStoreParams) => Promise<import("@orvlet/shared/pasted-secrets").SecretRequestStoreResponse>;
  consumeRequestedSecretFile?: (path: string) => Promise<void>;
  /** Stores pasted secrets found in a user's message and returns the text with placeholders. */
  protectPastedSecrets?: (text: string) => Promise<string>;
  /**
   * A message the user wrote reached a task (row 3180, specs/settle-snooze.md): an accepted `sendText`, or a new
   * task's first input, that is not a scheduled run, a repair or a fresh provider session. The Host records its
   * time as the task's idle-clock activity.
   */
  onUserMessage?: (message: { taskId: string; workspacePath: string; workspaceIdentity?: string; at: number }) => void;
  /**
   * UserTerminalRead (specs/interactive-terminals.md): recent output of the user's integrated
   * terminals started inside `workspace`, which is always this runtime's own workspace binding.
   * Local Host only.
   */
  readUserTerminal?: (request: OrvletUserTerminalReadRequestParams) => Promise<OrvletUserTerminalReadResponse>;
  /**
   * Interrupted-turn terminal receipt (specs/interrupted-terminal-scrollback-v153-row-1230.md):
   * redacted, bounded scrollback of this Host's open terminals with exactly this workspace key.
   */
  snapshotWorkspaceTerminals?: (request: { workspaceKey: string }) => OrvletInterruptedTerminalSnapshotResponse;
  /**
   * KnowledgeSearch (specs/knowledge-collections.md): searches the knowledge collections visible
   * from `workspace`, which is always this runtime's own workspace binding.
   */
  inspectKnowledgeCitation?: (request: KnowledgeInspectionRequest) => Promise<KnowledgeInspectionResponse>;
  searchKnowledge?: (request: {
    workspace: OrvletWorkspaceRef;
    query: string;
    collection?: string;
    limit: number;
  }) => Promise<KnowledgeSearchResponse>;
  /** MemoryRecall by meaning (specs/agent-memory.md): the knowledge encoder, on this Mac only. */
  embedTexts?: (request: {
    texts: readonly string[];
    purpose?: OrvletEmbedTextsPurpose;
    /** Aborted when the agent sends `interaction/embedTextsCancelled` or the client goes away. */
    signal?: AbortSignal;
  }) => Promise<OrvletEmbedTextsResponse>;
  /**
   * CodeMap (specs/code-map.md): answers from the code map of `workspace`, which is always this
   * runtime's own workspace binding. Local Host only.
   */
  queryCodeMap?: (request: { workspace: OrvletWorkspaceRef; query: CodeMapQuery }) => Promise<CodeMapQueryResult>;
  /**
   * EngineBuild (specs/agent-built-inference-engines.md, "Local Host service, window and agent
   * tool"): one agent request about the engine-build runs of `workspace`, which is always this
   * runtime's own binding. Returns model-facing text. Local Host only.
   */
  engineBuild?: (request: { agentName: string; workspace: OrvletWorkspaceRef; request: unknown; signal?: AbortSignal }) => Promise<string>;
  /**
   * CreateMotion / EditMotion / ReadMotion (specs/editable-motion.md, "Agent tools"): editable motion
   * documents of the runtime's own task in `workspace`, which is always this runtime's own binding.
   */
  motion?: (request: {
    workspace: OrvletWorkspaceRef;
    sessionId: string;
    requestId: string;
    operation: OrvletMotionOperation;
  }) => Promise<OrvletMotionResponse>;
  /**
   * Run admission (specs/role-budget-administration.md, "Run admission"): the agent's CommandInbox asks
   * before it admits a command that starts a run, and settles the reservation when the run ends.
   * `workspace` is always this runtime's own binding. Only the desktop Local Host provides it.
   */
  runAdmission?: {
    admit(request: OrvletAdmitRunRequestParams & { workspace: OrvletWorkspaceRef }): Promise<OrvletAdmitRunResponse>;
    settle(request: OrvletSettleRunRequestParams & { workspace: OrvletWorkspaceRef }): Promise<OrvletSettleRunResponse>;
  };
  /**
   * GenerateImage (specs/orvlet-engine-images.md): generates with this Mac's Orvlet Engine and the
   * image model chosen in settings, and returns the PNG. The agent writes the file under its own
   * Write permission. Only the desktop Local Host provides it. An edit carries the source, mask and
   * strength (specs/orvlet-engine-image-editing.md).
   */
  generateImage?: (request: AgentImageRequest) => Promise<OrvletGenerateImageResponse>;
  /**
   * GenerateMedia (specs/media-creation-jobs.md): one media job on a local route of `workspace`,
   * which is always this runtime's own workspace binding, awaited until it settles.
   */
  generateMedia?: (request: OrvletGenerateMediaRequestParams, signal: AbortSignal) => Promise<OrvletGenerateMediaResponse>;
  /**
   * Read tool `knowledge://` references (specs/internal-references.md): one indexed document of a
   * collection visible from `workspace`, which is always this runtime's own workspace binding.
   */
  readKnowledgeDocument?: (request: {
    workspace: OrvletWorkspaceRef;
    collection: string;
    path: string;
  }) => Promise<KnowledgeDocumentReadResult>;
  /** Read a numbered issue or pull request for this runtime's configured workspace repository. */
  readGitHubReference?: (request: {
    workspace: OrvletWorkspaceRef;
    reference: import("@orvlet/shared/internal-references").GitHubInternalReference;
  }) => Promise<import("@orvlet/shared/internal-references").GitHubReferenceDocument>;
  /**
   * WebSearch backends (specs/web-search.md): the chosen backend and its key from the current
   * settings and the credential store. The key goes only to the asking runtime, never to logs.
   */
  resolveWebSearchBackend?: () => Promise<OrvletWebSearchBackendResponse>;
  /**
   * MCP OAuth records of this Host's agents (specs/mcp-oauth-storage.md): `mcp:oauth:` keys only,
   * encrypted with the Host's OS-backed cipher. Absent on a Host without OS credential storage.
   */
  mcpOAuthCredentials?: McpOAuthCredentialHost;
  /**
   * AccountRead / AccountWrite (specs/account-connectors.md): the Host that owns the accounts answers
   * with this runtime's own workspace binding. Absent on Hosts without account connectors.
   */
  accountConnector?: AccountConnectorAgentHost;
  /**
   * SuggestTask / DismissSuggestedTask (specs/suggested-tasks.md): stores or withdraws a
   * suggestion of `sessionId` in `workspace`, which is always this runtime's own binding.
   */
  suggestTask?: (request: {
    workspace: OrvletWorkspaceRef;
    sessionId: string;
    toolCallId: string;
    title: string;
    prompt: string;
    reason: string;
  }) => Promise<OrvletSuggestTaskResponse>;
  dismissSuggestedTask?: (request: {
    workspace: OrvletWorkspaceRef;
    sessionId: string;
    suggestionId: string;
  }) => Promise<OrvletDismissSuggestedTaskResponse>;
  /**
   * App control tools (specs/app-control-tools.md): runs `operation` for `sessionId` in
   * `workspace`, which is always this runtime's own binding.
   */
  conveneCouncil?: (request: OrvletConveneCouncilRequestParams & { signal: AbortSignal }) => Promise<OrvletConveneCouncilResponse>;
  appControl?: (request: {
    workspace: OrvletWorkspaceRef;
    sessionId: string;
    /** Protocol-owned identity used by Host-side app-control writes for safe replay. */
    requestId: string;
    retryOf?: string;
    operation: AppControlOperation;
    callerPolicy?: import("@orvlet/shared").AppControlCallerPolicy;
    signal?: AbortSignal;
  }) => Promise<OrvletAppControlResponse>;
  /** Only for MCP state detection processes are used, not to transfer the free recycling to chat. */
  mcpStatusIdleTimeoutMs?: number;
  /** Row 2842: seconds-scale override of the plugin lane's idle release (tests). */
  pluginIdleTimeoutMs?: number;
  /** Desktop Host request Main Registration Agent Authorized accurate local video routes. */
  authorizeLocalMediaPreviewPath?: (path: string) => Promise<string>;
  modelSelectionReadinessSource?: ModelSelectionReadinessSource;
  sessionRuntimePreferencesAuthority?: "local" | "external";
  /**
   * `target` is the requesting client's Host-owned workspace binding plus the session id; the
   * CLI-reported workspace fields in the request are not trusted for workspace-scoped preferences.
   */
  resolveSessionRuntimePreferences?: (
    scope: OrvletSessionRuntimePreferencesScope,
    target: OrvletAgentWorkspaceTarget & { sessionId: string },
  ) => Promise<OrvletSessionRuntimePreferencesResult>;
  /** After every automation AutomationService.create stores (specs/scheduled-tasks.md, "When the scheduler process starts"). */
  onAutomationCreated?: () => void;
  /** manual run after database persistence, the current host Directly sent; when returned prompt must have been session to accept. */
  onAutomationManualRunRequested?: (params: {
    automation: OrvletAutomation;
    run: OrvletAutomationRun;
  }) => Promise<void>;
  /**
   * Dynamic work flow gray speed. Host The only judge:
   * The result is as workspace The level of fact CLI, Also decided session create/resume/v4 Do you bring
   * dynamicWorkflowEnabled. The absence is unprecedented CLI and installed)= Always closed, and CLI Lack of consensus.
   */
  resolveDynamicWorkflowClientConfig?: () => Promise<DynamicWorkflowClientConfig | undefined>;
  /**
   * Subscribes to changes of the inputs of `resolveDynamicWorkflowClientConfig` (the "Allow dynamic
   * workflows" setting). On a change the cached gate is dropped and the new policy is sent to every
   * running agent (specs/dynamic-workflows.md, "Availability"). Returns an unsubscribe function.
   */
  onDidChangeDynamicWorkflowConfig?: (listener: () => Promise<void>) => () => void;
  /**
   * browser-use The Bridge: Take agent of interaction/browserExecute Reverse request to main
   * (WebContentsView+CDP). desktop host Injection during installation; lack of conservation (clean CLI/No remote control main)and
   * browser The order returns backend_unavailable, It does not affect other functions.
   */
  browserControlExecutor?: BrowserAmbientContextExecutor;
  /**
   * Per-action takeover (specs/takeover-audit.md): the Host session whose gate holds a browser or
   * computer-use step while the user has control and records every action decision. Absent in a
   * host without the takeover panel; every step then keeps ordinary admission.
   */
  takeoverService?: ITakeoverService;
  /**
   * Learned shortcut replay (specs/learned-shortcut-replay.md): the Host answers the runtime's
   * pre-model admission check with the exact recorded steps of the request, or null.
   */
  learnedShortcuts?: ILearnedShortcutService;
  /**
   * Supervised browser sessions (specs/browser-use.md, "Attention supervision (row 1531)"):
   * the Local Host owner admitted against before a browser command reaches the Main bridge.
   * Only the desktop local host injects one; without it every command keeps ordinary admission.
   */
  browserAttentionOwner?: BrowserAttentionOwner;
  /**
   * Computer Use bridge: forwards interaction/computerUseExecute to Main, which owns the native
   * helper (specs/computer-use.md). Absent outside the desktop local host.
   */
  computerUseExecutor?: OrvletComputerUseExecutor;
  /**
   * Offscreen HTML preview bridge (specs/visual-replies.md, WS-1C): renders `html_preview` in
   * Main's isolated sandbox. Absent outside the desktop local host.
   */
  htmlPreview?: OrvletHtmlPreviewExecutor;
  /** Whether one conversation may read another's history (phone-local conversations: no; row 1706). */
  phoneControlReadable?: (
    params: import("@orvlet/shared").OrvletPhoneControlReadableParams,
    workspace: { workspacePath: string; workspaceIdentity?: string },
  ) => Promise<boolean>;
  /** PhoneControl tool calls of this Host's runtimes (row 1706); absent outside the desktop Local Host. */
  phoneControlExecute?: (
    params: import("@orvlet/shared").OrvletPhoneControlExecuteParams,
    workspace: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string },
  ) => Promise<OrvletPhoneControlExecuteResult>;
  /** Reads the Computer Use setting and allowed apps at request time. */
  resolveComputerUsePolicy?: () => Promise<{ enabled: boolean; allowedApps: string[]; readOnlyApps: string[]; deniedApps?: string[] }>;
  /**
   * Replaces MCP bundle secret references before servers reach the agent (specs/mcp-bundles.md).
   * Only the local Host provides it; remote agents never receive local secrets.
   */
  resolveMcpServers?: (servers: OrvletAgentMcpServer[]) => Promise<OrvletAgentMcpServer[]>;
  /**
   * Appends approved MCP servers inherited from other agent tools (specs/config-inheritance.md).
   * Every Host provides it for the workspaces whose files it holds.
   */
  resolveInheritedMcpServers?: (
    target: OrvletAgentWorkspaceTarget,
    takenNames: readonly string[],
  ) => Promise<OrvletAgentMcpServer[]>;
  /**
   * Optional dedicated lightweight TextGeneratorService (`specs/text-generators.md`). When a
   * workspace text-generation request matches a configured purpose binding (`threadTitle`,
   * `commitMessage`, `prDescription`, `voiceTranscriptCleanup`), it runs directly without starting
   * an agent process; otherwise it falls back transparently to the workspace agent.
   */
  textGeneratorService?: Pick<TextGeneratorService, "tryGenerateForPurpose">;
  /**
   * With external preference authority (a remote workspace Host), adds what only this Host can
   * resolve — the inherited-config bundle of its own files — to the answer from the desktop.
   */
  augmentExternalSessionRuntimePreferences?: (
    preferences: OrvletSessionRuntimePreferencesResult,
    target: OrvletAgentWorkspaceTarget & {
      sessionId: string;
      scope: OrvletSessionRuntimePreferencesScope;
    },
  ) => Promise<OrvletSessionRuntimePreferencesResult>;
}

export interface OrvletHtmlPreviewExecutor {
  preview(input: {
    html: string;
    width: number;
    appearance: VisualReplyAppearance;
  }): Promise<HtmlPreviewRenderPayload>;
}

export interface OrvletComputerUseExecutor {
  execute(input: {
    requestId: string;
    sessionId: string;
    turnId?: string;
    workspaceKey?: string;
    workspacePath: string;
    workspaceIdentity?: string;
    /** Read-only apps (row 900) at request time, so Main can refuse writes on the resolved app. */
    readOnlyApps?: readonly string[];
    deniedApps?: readonly string[];
    command: ComputerUseCommand;
  }): Promise<ComputerUseExecuteResult>;
}

function resolveAutomationFieldSupport(
  client: Pick<OrvletProtocolClient, "request">,
): Promise<AutomationProtocolFieldSupport> {
  return resolveAutomationProtocolFieldSupport(client, {
    onProbeFailed: (error) =>
      logger.debug(undefined, "Agent automation capabilities unavailable; sending the older form", {
        error: error instanceof Error ? error.message : String(error),
      }),
  });
}

/** An input this Host is about to send that may start a turn (specs/auto-commit.md). */
export interface OrvletAgentTurnInputSubmission {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** Absent when the command creates the session. */
  sessionId?: string;
  requestedDelivery?: "startNow" | "queue" | "guide";
  /** The input answers a question of the running turn. */
  questionAnswer?: boolean;
}

export interface OrvletAgentTurnInputOutcome {
  accepted: boolean;
  /** How the agent delivered the input; absent when its answer does not say. */
  delivery?: "startNow" | "queue" | "guide";
  /** The session a create command made. */
  sessionId?: string;
  /** The input was sent before the Host's start record was ready (the 5 s bound passed). */
  sentBeforeRecorded?: boolean;
}

export interface OrvletAgentTurnInputHandle {
  /** Resolves once the Host's start record is taken; the input waits for it at most 5 seconds. */
  recorded: Promise<void>;
  settle(outcome: OrvletAgentTurnInputOutcome): void;
}

/** The v4 commands whose input may start a turn: sendText, sendDesignImplementation and first inputs. */
const commandReplayCaches = new Map<string, RequestReplayCache<CommandAck>>();

/** One replay cache per workspace, remote session and client, so a client only ever replays its own commands. */
function commandReplayCacheFor(params: OrvletAgentConversationCommandParams): RequestReplayCache<CommandAck> {
  const key = [
    params.workspaceIdentity?.trim() || params.workspacePath,
    params.remoteSessionId ?? "",
    params.envelope.clientId,
  ].join("\u0000");
  let cache = commandReplayCaches.get(key);
  if (!cache) {
    cache = new RequestReplayCache<CommandAck>({ cacheRejections: false });
    commandReplayCaches.set(key, cache);
  }
  return cache;
}

export function turnInputSubmissionOf(params: OrvletAgentConversationCommandParams): OrvletAgentTurnInputSubmission | undefined {
  const { envelope } = params;
  const payload = (envelope.payload ?? {}) as {
    firstInput?: unknown;
    requestedDelivery?: "startNow" | "queue" | "guide";
    asyncQuestionAnswer?: unknown;
  };
  const base = {
    workspacePath: params.workspacePath,
    ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
  };
  if (envelope.type === "sendText" || envelope.type === "sendDesignImplementation") {
    if (typeof envelope.sessionId !== "string") return undefined;
    return {
      ...base,
      sessionId: envelope.sessionId,
      ...(payload.requestedDelivery ? { requestedDelivery: payload.requestedDelivery } : {}),
      ...(payload.asyncQuestionAnswer !== undefined ? { questionAnswer: true } : {}),
    };
  }
  if ((envelope.type === "createSession" || envelope.type === "createSelectionSideSession") && payload.firstInput !== undefined) {
    return base;
  }
  return undefined;
}

export function turnInputOutcomeOf(ack: CommandAck): OrvletAgentTurnInputOutcome {
  const accepted = ack.status === "accepted";
  const result = ack.result;
  if (!result) return { accepted };
  if (result.type === "inputAccepted" || result.type === "inputDisposition") return { accepted, delivery: result.delivery };
  if (result.type === "createSession" || result.type === "createSelectionSideSession") {
    return { accepted, sessionId: result.sessionId, ...(result.input ? { delivery: result.input.delivery } : {}) };
  }
  return { accepted };
}

export function createOrvletAgentService(
  options?: CreateOrvletAgentServiceOptions,
): IOrvletAgentService & { disposeAllAndWait(): Promise<void> } {
  // Main's run id, handed to every agent so a restored queue knows reconnect from application restart
  // (specs/session-auto-reconnect.md, row 3134). Read dynamically on spawn so a keeper that refreshes
  // runtime env on reconnect passes the new application run id to newly spawned agents.
  const processManager = new OrvletAgentProcessManager({
    ...options,
    resolveSpawnEnv: async (context) => {
      const applicationRunId = parseApplicationRunId(process.env[ORVLET_APPLICATION_RUN_ID_ENV]);
      return {
        ...(await options?.resolveSpawnEnv?.(context)),
        ...(applicationRunId ? { [ORVLET_APPLICATION_RUN_ID_ENV]: applicationRunId } : {}),
        ORVLET_HOST_WORKTREE_READINESS: options?.worktreeReadiness ? "1" : "0",
        [RUN_ADMISSION_ENV]: options?.runAdmission ? "1" : "0",
      };
    },
  });
  const BEFORE_TURN_INPUT_TIMEOUT_MS = 5_000;
  type SettleTurnInput = (outcome: OrvletAgentTurnInputOutcome) => void;
  /** Runs `beforeTurnInput` (bounded) and returns how to settle it with the agent's answer. */
  async function runBeforeTurnInput(submission: OrvletAgentTurnInputSubmission): Promise<SettleTurnInput> {
    const hook = options?.beforeTurnInput;
    if (!hook) return () => {};
    let handle: OrvletAgentTurnInputHandle | undefined;
    try {
      handle = hook(submission);
    } catch {
      handle = undefined;
    }
    if (!handle) return () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        handle.recorded.catch(() => undefined),
        new Promise<void>((done) => {
          timer = setTimeout(() => {
            timedOut = true;
            done();
          }, BEFORE_TURN_INPUT_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (timedOut) {
      logger.warn(undefined, "auto-commit start record was not ready within 5 seconds; the input was sent without waiting", {
        sessionId: submission.sessionId ?? null,
        workspaceKey: resolveWorkspaceKey(submission),
      });
    }
    let settled = false;
    return (outcome) => {
      if (settled) return;
      settled = true;
      try {
        handle?.settle(timedOut ? { ...outcome, sentBeforeRecorded: true } : outcome);
      } catch {
        // A failing record never affects the input.
      }
    };
  }
  async function withResolvedMcpServers<T extends { mcpServers?: OrvletAgentMcpServer[] }>(params: T): Promise<T> {
    if (!options?.resolveMcpServers || !params.mcpServers || params.mcpServers.length === 0) return params;
    return { ...params, mcpServers: await options.resolveMcpServers(params.mcpServers) };
  }
  /** Adds approved servers inherited from other agent tools (specs/config-inheritance.md). */
  async function withInheritedMcpServers<
    T extends { mcpServers?: OrvletAgentMcpServer[]; inheritedMcpServers?: OrvletAgentMcpServer[] } & OrvletAgentWorkspaceTarget,
  >(params: T): Promise<T> {
    if (!options?.resolveInheritedMcpServers) return params;
    // Servers the caller adds for this session (a recipe's extensions, specs/recipes.md) come first;
    // inherited servers never replace one of them.
    const explicit = params.inheritedMcpServers ?? [];
    const inherited = (
      await options.resolveInheritedMcpServers(params, [
        ...(params.mcpServers ?? []).map((server) => server.name),
        ...explicit.map((server) => server.name),
      ])
    ).filter((server) => !explicit.some((added) => added.name === server.name));
    const merged = [...explicit, ...inherited];
    return merged.length > 0 ? { ...params, inheritedMcpServers: merged } : params;
  }
  // AutomationRepo Also hold tasks-index.sqlite the connection, disposeAll You need to get together (see below) disposeAll The Note)
  const automationRepo = new AutomationRepo();
  const automationService = new NotifyingAutomationService(automationRepo, options?.onAutomationCreated);
  const automationTaskIndexRepo = new TaskIndexRepo();
  const pluginProcessManager = new OrvletAgentProcessManager({
    commandResolver: options?.commandResolver,
    presentationSurface: options?.presentationSurface,
    requestTimeoutMs: options?.requestTimeoutMs,
    resolveSpawnEnv: options?.resolveSpawnEnv,
    waitForSpawnAdmission: options?.waitForSpawnAdmission,
    parkingAdmission: options?.parkingAdmission,
    idleTimeoutMs: options?.pluginIdleTimeoutMs ?? PLUGIN_LANE_IDLE_TIMEOUT_MS,
  });
  // The independent process was erroneously deleted: mcp/list Slow hand will stop the line stdio Closed, with the plugins removed.
  // Restoration of dedicated control surface processes and free recycling; sharing workspace Route, not sharing the request row or watchdog.
  const mcpStatusProcessManager = new OrvletAgentProcessManager({
    commandResolver: options?.commandResolver,
    presentationSurface: options?.presentationSurface,
    processLifecycleReporter: options?.processLifecycleReporter,
    requestTimeoutMs: options?.requestTimeoutMs,
    resolveSpawnEnv: options?.resolveSpawnEnv,
    waitForSpawnAdmission: options?.waitForSpawnAdmission,
    parkingAdmission: options?.parkingAdmission,
    lane: "mcp-status",
    idleTimeoutMs: options?.mcpStatusIdleTimeoutMs ?? MCP_STATUS_LANE_IDLE_TIMEOUT_MS,
  });
  const sessionEmitters = new Map<string, Emitter<OrvletAgentServiceEvent>>();
  /**
   * already remembered"The first official identity"The audit journal (pluginId, mcpKey, workspaceKey).
   *
   * There is a reason: the path of success cannot be remembered debug —
   * the minimum level of production is Info, not answered later
   * "Depending on which add-on it has been taken". But every time initialize / tools\_list / tools\_call All of them will be delivered,
   * The full record info It is the log expansion of the message level. in the turn: each three-dollar group only notes one when it is issued for the first time in this process info,
   * And then continue to go debug. Audit signs"Which add-on, which add-on workspace, When to take it for the first time?"This partition.
   */
  function cancelProviderRuntimeHeaders(
    key: string,
    pending: PendingProviderRuntimeHeadersRequest,
  ): void {
    pendingProviderRuntimeHeaders.delete(key);
    const { requestId, sessionId, workspace } = pending.request;
    logger.info(undefined, "Provider runtime headers The request was cancelled", {
      requestId,
      sessionId,
      workspaceKey: resolveWorkspaceKey(workspace),
    });
  }
  const sessionRuntimePreferencesRequestEmitter =
    new Emitter<OrvletAgentSessionRuntimePreferencesRequest>();
  // Review changes progress (specs/change-review.md), relayed by operation id.
  const changeReviewProgressEmitter = new Emitter<ChangeReviewProgress>();
  // Room turn progress (specs/model-rooms.md), relayed by operation id.
  const roomTurnProgressEmitter = new Emitter<RoomTurnProgress>();
  const workspaceTextDeltaEmitter = new Emitter<OrvletWorkspaceGenerateTextDelta>();
  // v4 conversation ↓ fan-out: workspace grade emitter, renderer side by topic The cycling route.
  const conversationFrameEmitters = new Map<string, Emitter<ConversationTopicWireCandidate>>();
  // sessions-index ↓ fan-out: and conversation the same conversationFrame Notification, according to topic The front line is spread here emitter.
  const sessionsIndexFrameEmitters = new Map<string, Emitter<SessionsIndexTopicWireCandidate>>();
  // workspace-config ↓ fan-out: Activity of the directory ( task-index syncer Consumption), the same notification is distributed in accordance with the prefix.
  const workspaceConfigFrameEmitters = new Map<
    string,
    Emitter<WorkspaceConfigTopicWireCandidate>
  >();
  // v4 Substitute by Substitute (connectionId, topic) The judgment; each host process Serving one
  // renderer A window, a stable connectionId It is possible to re-abonnement naturally to replace the old subscription.
  const v4ConnectionId = `host-${randomUUID()}`;
  interface V4SubscriptionRoute {
    workspaceKey: string;
    topic: string;
    subscriptionId: string;
    connectionId: string;
  }
  const v4SubscriptionRoutes = new Map<string, V4SubscriptionRoute>();
  const v4RouteKeyByOwnership = new Map<string, string>();
  const v4RouteRuntimeRestartDisposable = processManager.onRuntimeRestarted(({ workspaceKey }) => {
    clearV4SubscriptionRoutes(workspaceKey);
  });
  const sessionEventSequenceStates = new Map<string, SessionEventSequenceState>();
  const wiredClients = new WeakSet<OrvletProtocolClient>();
  const clientDisposables = new WeakMap<OrvletProtocolClient, IDisposable[]>();
  const pendingPermissions = new Map<string, PendingPermissionRequest>();
  // Learned shortcut recording (row 1981): the resolved steps of the turn that is running.
  const learnedShortcutDrafts = new Map<
    string,
    {
      trigger: string;
      steps: Array<{ tool: string; input: Record<string, unknown>; approvalScope: "once" }>;
      /** Steps already seen, so two live event paths cannot record the same step twice. */
      toolCallIds: Set<string>;
    }
  >();
  const pendingUserInputs = new Map<string, PendingPermissionRequest>();
  // Memory Diagnostic Calculator: Read Only Each per-session Mirror Table size.
  const memoryDiagnostics = registerMemoryDiagnosticsProvider("agent", () => ({
    sessionEmitters: sessionEmitters.size,
    seqStates: sessionEventSequenceStates.size,
    pendingPermissions: pendingPermissions.size,
    pendingUserInputs: pendingUserInputs.size,
  }));
  /** Forget one answered request, or every request of a session whose turn ended (pendingInteractionRequests.ts). */
  function forgetSessionInteractions(workspace: OrvletAgentWorkspaceTarget, sessionId: string, requestId?: string): void {
    forgetPendingInteractionRequests([pendingPermissions, pendingUserInputs], sessionEventKey({ ...workspace, sessionId }), requestId);
  }
  const pendingProviderRuntimeHeaders = new Map<string, PendingProviderRuntimeHeadersRequest>();
  const pendingSessionRuntimePreferences = new Map<
    string,
    PendingSessionRuntimePreferencesRequest
  >();
  // Page-registered MCP App tools (specs/mcp-apps.md, row 1621): a model call waits here for
  // the owning window's bridge to answer through `respondMcpAppPageToolInvoke`.
  const mcpAppPageToolInvokeEmitter = new Emitter<OrvletMcpAppInvokePageToolParams>();
  const pendingMcpAppPageToolInvokes = new Map<string, PendingMcpAppPageToolInvoke>();
  function expireMcpAppPageToolInvoke(key: string): void {
    const pending = pendingMcpAppPageToolInvokes.get(key);
    if (!pending) return;
    pendingMcpAppPageToolInvokes.delete(key);
    void pending.client
      .respond(pending.protocolRequestId, {
        content: [{ type: "text", text: "The app did not answer the tool call in time" }],
        isError: true,
      })
      .catch(() => {
        logger.debug(undefined, "Page tool invoke expiry response transport closed");
      });
  }
  function takeMcpAppPageToolInvoke(key: string): PendingMcpAppPageToolInvoke | undefined {
    const pending = pendingMcpAppPageToolInvokes.get(key);
    if (!pending) return undefined;
    pendingMcpAppPageToolInvokes.delete(key);
    clearTimeout(pending.timeout);
    return pending;
  }
  const activeClientsByWorkspaceKey = new Map<string, ActiveWorkspaceClient>();
  const interactionPreferenceSyncByWorkspaceKey = new Map<string, Promise<void>>();
  let latestAppRuntimePreferences: OrvletAgentAppRuntimePreferences | undefined;
  /** Dynamic work-flowing grass-door process unified judgment; see resolveDynamicWorkflowGate of the note. */
  let dynamicWorkflowGate: Promise<boolean> | undefined;
  const dynamicWorkflowConfigSubscription = options?.onDidChangeDynamicWorkflowConfig?.(() =>
    refreshDynamicWorkflowPolicy(),
  );
  const waitingWorkspaceStartups = new Map<string, WaitingWorkspaceStartup>();
  function cancelWaitingWorkspaceStartup(workspaceKey: string): void {
    const waiting = waitingWorkspaceStartups.get(workspaceKey);
    if (waiting) {
      waiting.cancelled = true;
      waitingWorkspaceStartups.delete(workspaceKey);
    }
  }
  function cancelAllWaitingWorkspaceStartups(): void {
    for (const waiting of waitingWorkspaceStartups.values()) {
      waiting.cancelled = true;
    }
    waitingWorkspaceStartups.clear();
  }
  // This cache only goes to the recorded account, not indicated Worker of Registry This version has been applied.
  const sessionTraceIdBySessionKey = new Map<string, TraceId>();
  const modelSelectionReadinessSource = options?.modelSelectionReadinessSource;
  const sessionRuntimePreferencesAuthority = options?.sessionRuntimePreferencesAuthority ?? "local";
  const resolveSessionRuntimePreferences = options?.resolveSessionRuntimePreferences;

  function invalidateWorkspaceClient(workspaceKey: string, client: OrvletProtocolClient): void {
    for (const [key, pending] of pendingPermissions) {
      if (pending.client === client) {
        pendingPermissions.delete(key);
      }
    }
    for (const [key, pending] of pendingUserInputs) {
      if (pending.client === client) {
        pendingUserInputs.delete(key);
      }
    }
    for (const [key, pending] of pendingProviderRuntimeHeaders) {
      if (pending.client === client) {
        cancelProviderRuntimeHeaders(key, pending);
      }
    }
    for (const [key, pending] of pendingSessionRuntimePreferences) {
      if (pending.client === client) {
        clearTimeout(pending.timeout);
        pendingSessionRuntimePreferences.delete(key);
      }
    }
    for (const [key, pending] of pendingMcpAppPageToolInvokes) {
      if (pending.client === client) {
        clearTimeout(pending.timeout);
        pendingMcpAppPageToolInvokes.delete(key);
      }
    }
    for (const disposable of clientDisposables.get(client) ?? []) {
      disposable.dispose();
    }
    clientDisposables.delete(client);

    const active = activeClientsByWorkspaceKey.get(workspaceKey);
    if (active?.client !== client) {
      // Runtime lifecycle Events may start with the next generation; old client Late cleaning can only be released
      // Connected to yourself, never removed workspace newly registered client with new runtime The state.
      return;
    }
    activeClientsByWorkspaceKey.delete(workspaceKey);
    // Interaction preference is CLI the process of memory; runtime After the change, even app revision
    // Unchanged and must be re-synchronized, not to follow the old client The completion Promise.
    interactionPreferenceSyncByWorkspaceKey.delete(workspaceKey);
  }

  const runtimeLifecycleDisposable = processManager.onRuntimeLifecycle((event) => {
    if (event.state !== "unavailable") return;
    // When the agreement is closed, the process collapses or the request is overtime, runtime It may not be sent again turn-failed/
    // session-closed, Not necessarily to start the next generation runtime.
    const active = activeClientsByWorkspaceKey.get(event.workspaceKey);
    if (!active) return;
    // Process manager Only for the present available runtime Published unavailable; Connect to the present
    // active client Make the second level identity guard, Avoid the old runtime Late to recycling the result.
    invalidateWorkspaceClient(event.workspaceKey, active.client);
  });



  function takePendingSessionRuntimePreferences(
    requestId: string,
  ): PendingSessionRuntimePreferencesRequest | undefined {
    const pending = pendingSessionRuntimePreferences.get(requestId);
    if (!pending) {
      return undefined;
    }
    pendingSessionRuntimePreferences.delete(requestId);
    clearTimeout(pending.timeout);
    return pending;
  }

  function expireSessionRuntimePreferencesRequest(requestId: string): void {
    const pending = takePendingSessionRuntimePreferences(requestId);
    if (!pending) {
      return;
    }
    // The Distance Host transport Survive but set up responder Unfortunately, when the old pending
    // No termination conditions will be blocked Session Overtime only ends this request, no re-test or downtime.
    logger.warn(undefined, "Preference to wait Host Reacting overtime", {
      event: "orvlet_agent.runtime_preferences.host_response_timeout",
      module: "services.orvlet_agent",
      requestId,
      scope: pending.request.scope,
      sessionId: pending.request.sessionId,
      timeoutMs: ORVLET_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
      workspaceKey: pending.workspaceKey,
    });
    void pending.client
      .respondError(pending.protocolRequestId, {
        code: -32022,
        message: "Session runtime preferences request timed out",
        data: {
          timeoutMs: ORVLET_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
        },
      })
      .catch((error: unknown) => {
        logger.debug(undefined, "Preference when running overtime response sends failure", {
          error: error instanceof Error ? error.message : String(error),
          requestId,
          scope: pending.request.scope,
          sessionId: pending.request.sessionId,
        });
      });
  }

  let modelSelectionSubscription = modelSelectionReadinessSource?.onDidChange?.((view) => {
    void handleProviderReadinessChanged({
      reason: "model_selection_changed",
      snapshot: createProviderReadinessSnapshotFromSelectionView(view),
    }).catch((error) => {
      logger.warn(undefined, "model selection readiness The heat synchronization fails", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  });


  async function ensureAccountProviderConfigSynced(_params: {
    client: OrvletProtocolClient;
    reason: string;
    workspace: OrvletAgentWorkspaceTarget;
  }): Promise<void> {
  }


  function enqueueInteractionPreferenceSync(params: {
    client: OrvletProtocolClient;
    preferences: OrvletAgentAppRuntimePreferences;
    workspace: OrvletAgentWorkspaceTarget;
  }): Promise<void> {
    const workspaceKey = resolveWorkspaceKey(params.workspace);
    const previous = interactionPreferenceSyncByWorkspaceKey.get(workspaceKey) ?? Promise.resolve();
    const current = previous
      .catch(() => {
        // The previous failure cannot break the order of submission after the switch; the current quick picture still needs to continue to try.
      })
      .then(async () => {
        await params.client.request(
          orvletProtocolMethods.workspaceUpdateInteractionPreferences,
          {
            workspace: buildWorkspaceRef(params.workspace),
            preferences: {
              askUserQuestionAutoResolutionEnabled:
                params.preferences.askUserQuestionAutoResolutionEnabled,
            },
          },
          orvletWorkspaceUpdateInteractionPreferencesResultSchema,
        );
        try {
          await params.client.request(
            orvletProtocolMethods.workspaceUpdateModelIoPreferences,
            {
              workspace: buildWorkspaceRef(params.workspace),
              preferences: {
                fullRetentionEnabled: params.preferences.modelIoFullRetentionEnabled === true,
              },
            },
            orvletWorkspaceUpdateModelIoPreferencesResultSchema,
          );
        } catch (error) {
          // New Host Compatibility is not upgraded CLI: only method-not-found Low-level, other synchronization failures still need to be thrown up.
          if (!isProtocolMethodNotFoundError(error)) throw error;
        }
        if (params.preferences.autoCompactThresholdPercent !== undefined) {
          try {
            await params.client.request(
              orvletProtocolMethods.workspaceUpdateCompactionPreferences,
              {
                workspace: buildWorkspaceRef(params.workspace),
                preferences: { thresholdPercent: params.preferences.autoCompactThresholdPercent },
              },
              orvletWorkspaceUpdateCompactionPreferencesResultSchema,
            );
          } catch (error) {
            // Older remote CLIs keep their established policy; other failures remain visible.
            if (!isProtocolMethodNotFoundError(error)) throw error;
          }
        }
        // Sent on its own: an older CLI rejects the unknown field and keeps the default hand-over budget.
        if (params.preferences.contextHandoffMaxChars !== undefined) {
          try {
            await params.client.request(
              orvletProtocolMethods.workspaceUpdateCompactionPreferences,
              {
                workspace: buildWorkspaceRef(params.workspace),
                preferences: { contextHandoffMaxChars: params.preferences.contextHandoffMaxChars },
              },
              orvletWorkspaceUpdateCompactionPreferencesResultSchema,
            );
          } catch (error) {
            if (!isProtocolMethodNotFoundError(error) && !isInvalidParamsError(error)) throw error;
          }
        }
        if (params.preferences.attachmentTokenBudget !== undefined) {
          try {
            await params.client.request(
              orvletProtocolMethods.workspaceUpdateCompactionPreferences,
              {
                workspace: buildWorkspaceRef(params.workspace),
                preferences: { attachmentTokenBudget: params.preferences.attachmentTokenBudget },
              },
              orvletWorkspaceUpdateCompactionPreferencesResultSchema,
            );
          } catch (error) {
            // An older CLI rejects the unknown field; the budget stays off there.
            if (!isProtocolMethodNotFoundError(error) && !isInvalidParamsError(error)) throw error;
          }
        }
        // Sent on its own so an older CLI that rejects the unknown field still gets the threshold.
        if (params.preferences.autoCompactStrategy !== undefined) {
          try {
            await params.client.request(
              orvletProtocolMethods.workspaceUpdateCompactionPreferences,
              {
                workspace: buildWorkspaceRef(params.workspace),
                preferences: { strategy: params.preferences.autoCompactStrategy },
              },
              orvletWorkspaceUpdateCompactionPreferencesResultSchema,
            );
          } catch (error) {
            // Older remote CLIs keep their established policy (they reject the unknown field);
            // other failures remain visible.
            if (!isProtocolMethodNotFoundError(error) && !isInvalidParamsError(error)) throw error;
          }
        }
        // Sent on its own: an older CLI rejects the unknown field and simply never compacts idle tasks.
        if (params.preferences.idleCacheCompaction !== undefined) {
          try {
            await params.client.request(
              orvletProtocolMethods.workspaceUpdateCompactionPreferences,
              {
                workspace: buildWorkspaceRef(params.workspace),
                preferences: { idleCacheCompaction: params.preferences.idleCacheCompaction },
              },
              orvletWorkspaceUpdateCompactionPreferencesResultSchema,
            );
          } catch (error) {
            if (!isProtocolMethodNotFoundError(error) && !isInvalidParamsError(error)) throw error;
          }
        }
      });
    interactionPreferenceSyncByWorkspaceKey.set(workspaceKey, current);
    void current.then(
      () => {
        if (interactionPreferenceSyncByWorkspaceKey.get(workspaceKey) === current) {
          interactionPreferenceSyncByWorkspaceKey.delete(workspaceKey);
        }
      },
      () => {
        if (interactionPreferenceSyncByWorkspaceKey.get(workspaceKey) === current) {
          interactionPreferenceSyncByWorkspaceKey.delete(workspaceKey);
        }
      },
    );
    return current;
  }

  async function handleProviderReadinessChanged(event: {
    reason: string;
    snapshot: OrvletAgentProviderReadinessSnapshot;
  }): Promise<void> {
    if (event.snapshot.readiness.ready) {
      await Promise.allSettled(
        Array.from(waitingWorkspaceStartups.entries()).map(async ([workspaceKey, waiting]) => {
          // provider-ready The event will be first photographed waiting the list is re-started; workspace in
          // await After the period was removed, the old instant photo will still be released Agent Restarted, only permitted
          // waiting identity The corresponding generation Continuing, removing or replacing the reboot must be invalid.
          if (waiting.cancelled || waitingWorkspaceStartups.get(workspaceKey) !== waiting) {
            return;
          }
          const { workspace } = waiting;
          const client = await getClient(workspace);
          await ensureAccountProviderConfigSynced({
            client,
            reason: `startup_ready:${event.reason}`,
            workspace,
          });
          logger.info(undefined, "provider/model It is ready to start waiting Orvlet agent", {
            providerCount: event.snapshot.providerCount,
            reason: event.reason,
            revision: event.snapshot.revision,
            workspaceKey: resolveWorkspaceKey(workspace),
            workspacePath: workspace.workspacePath,
          });
        }),
      );
    }
  }

  function getSessionEmitter(params: OrvletAgentSessionTarget) {
    const key = sessionEventKey(params);
    const existing = sessionEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<OrvletAgentServiceEvent>();
    sessionEmitters.set(key, created);
    return created;
  }

  function getConversationFrameEmitter(workspace: OrvletAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    const existing = conversationFrameEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<ConversationTopicWireCandidate>();
    conversationFrameEmitters.set(key, created);
    return created;
  }

  function getSessionsIndexFrameEmitter(workspace: OrvletAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    const existing = sessionsIndexFrameEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<SessionsIndexTopicWireCandidate>();
    sessionsIndexFrameEmitters.set(key, created);
    return created;
  }

  function getWorkspaceConfigFrameEmitter(workspace: OrvletAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    const existing = workspaceConfigFrameEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<WorkspaceConfigTopicWireCandidate>();
    workspaceConfigFrameEmitters.set(key, created);
    return created;
  }

  /** v4 Subscribe to connectionId: same host A number of independent consumers in the process renderer/syncer)using scope Difference between the latter. */
  function v4ConnectionIdFor(subscriberScope?: string): string {
    return subscriberScope ? `${v4ConnectionId}#${subscriberScope}` : v4ConnectionId;
  }

  function resolveV4Connection(params: unknown, fallbackConnectionId: string = v4ConnectionId) {
    return (
      readTrustedOrvletAgentV4Connection(params) ?? {
        connectionId: fallbackConnectionId,
        clientMode: "desktop-continuous" as const,
      }
    );
  }

  function v4SubscriptionRouteKey(route: V4SubscriptionRoute): string {
    return `${route.workspaceKey}\0${route.topic}\0${route.subscriptionId}\0${route.connectionId}`;
  }

  function v4SubscriptionOwnershipKey(route: V4SubscriptionRoute): string {
    return `${route.workspaceKey}\0${route.topic}\0${route.connectionId}`;
  }

  function rememberV4SubscriptionRoute(
    workspace: OrvletAgentWorkspaceTarget,
    topic: string,
    subscriptionId: string,
    connectionId: string,
  ): void {
    const route: V4SubscriptionRoute = {
      workspaceKey: resolveWorkspaceKey(workspace),
      topic,
      subscriptionId,
      connectionId,
    };
    const ownershipKey = v4SubscriptionOwnershipKey(route);
    const previous = v4RouteKeyByOwnership.get(ownershipKey);
    if (previous) v4SubscriptionRoutes.delete(previous);
    const routeKey = v4SubscriptionRouteKey(route);
    v4RouteKeyByOwnership.set(ownershipKey, routeKey);
    v4SubscriptionRoutes.set(routeKey, route);
  }

  function forgetV4SubscriptionRoute(route: V4SubscriptionRoute): void {
    const routeKey = v4SubscriptionRouteKey(route);
    v4SubscriptionRoutes.delete(routeKey);
    const ownershipKey = v4SubscriptionOwnershipKey(route);
    if (v4RouteKeyByOwnership.get(ownershipKey) === routeKey) {
      v4RouteKeyByOwnership.delete(ownershipKey);
    }
  }

  function isCurrentV4SubscriptionRoute(route: V4SubscriptionRoute): boolean {
    return v4SubscriptionRoutes.get(v4SubscriptionRouteKey(route)) === route;
  }

  function clearV4SubscriptionRoutes(workspaceKey?: string): void {
    for (const route of v4SubscriptionRoutes.values()) {
      if (workspaceKey !== undefined && route.workspaceKey !== workspaceKey) {
        continue;
      }
      forgetV4SubscriptionRoute(route);
    }
  }

  function resolveV4UnsubscribeRoute(
    params: OrvletAgentConversationUnsubscribeParams | OrvletAgentConversationResyncParams,
    topicPrefix: string,
  ): V4SubscriptionRoute | null {
    const expectedWorkspaceKey = resolveWorkspaceKey(params);
    const trusted = readTrustedOrvletAgentV4UnsubscribeRoute(params);
    if (trusted) {
      if (!trusted.topic.startsWith(topicPrefix)) return null;
      const route: V4SubscriptionRoute = {
        workspaceKey: expectedWorkspaceKey,
        topic: trusted.topic,
        subscriptionId: params.subscriptionId,
        connectionId: trusted.connectionId,
      };
      return v4SubscriptionRoutes.get(v4SubscriptionRouteKey(route)) ?? null;
    }
    // base service The consumer is not inside facade carrier; only when method topic The only area
    // Allow compatibility on an exact match, but reject ambiguous collisions rather than guessing, especially additional publisher Radio is removed.
    const matches = [...v4SubscriptionRoutes.values()].filter(
      (route) =>
        route.workspaceKey === expectedWorkspaceKey &&
        route.subscriptionId === params.subscriptionId &&
        route.topic.startsWith(topicPrefix),
    );
    return matches.length === 1 ? matches[0]! : null;
  }

  async function unsubscribeV4Route(
    params: OrvletAgentConversationUnsubscribeParams,
    topicPrefix: string,
  ): Promise<void> {
    const route = resolveV4UnsubscribeRoute(params, topicPrefix);
    if (!route) return;
    const client = await getReadOnlyClient(params, params.runtimePolicy);
    // getReadOnlyClient Maybe in await Take a new runtime; restart listener It is old route, and new
    // runtime It may be the same key/subId. It must be re-examined by object identity, not to take the local old route sent to the new CLI.
    if (!isCurrentV4SubscriptionRoute(route)) return;
    await client.request(
      V4_METHODS.conversationUnsubscribe,
      {
        topic: route.topic,
        subscriptionId: route.subscriptionId,
        connectionId: route.connectionId,
      },
      orvletProtocolEmptyResultSchema,
    );
    // request on the way runtime restart/Reabonnement is the same route key Creating a new object;
    // Late to old response Only clean it yourself generation, cannot be combined key Remove the new route.
    if (isCurrentV4SubscriptionRoute(route)) forgetV4SubscriptionRoute(route);
  }

  async function resyncV4Route(params: OrvletAgentConversationResyncParams, topicPrefix: string) {
    const route = resolveV4UnsubscribeRoute(params, topicPrefix);
    if (!route) throw new Error("fault.subscription.notOwned");
    const client = await getReadOnlyClient(params, params.runtimePolicy);
    if (!isCurrentV4SubscriptionRoute(route)) {
      throw new Error("fault.subscription.notOwned");
    }
    const result = await client.request(
      V4_METHODS.conversationResync,
      {
        topic: route.topic,
        connectionId: route.connectionId,
        subscriptionId: route.subscriptionId,
        base: params.base,
        ...(params.forceSnapshot !== undefined ? { forceSnapshot: params.forceSnapshot } : {}),
      },
      v4ConversationResyncResultSchema,
    );
    // resync ACK Only at the start route generation effective if await During the period restart/to reabsorb,
    // return stale success will give consumer Take the old recovery as a new subscription The recovery result.
    if (!isCurrentV4SubscriptionRoute(route)) {
      throw new Error("fault.subscription.notOwned");
    }
    return result;
  }

  function emitSessionEvent(
    workspace: OrvletAgentWorkspaceTarget,
    sessionId: string,
    event: OrvletAgentServiceEvent,
  ): void {
    sessionEmitters.get(sessionEventKey({ ...workspace, sessionId }))?.fire(event);
  }

  function emitWorkspaceEvent(
    workspace: OrvletAgentWorkspaceTarget,
    event: OrvletAgentServiceEvent,
  ): void {
    const workspaceKey = resolveWorkspaceKey(workspace);
    for (const [key, emitter] of sessionEmitters) {
      if (key.startsWith(`${workspaceKey}\u0000`)) {
        emitter.fire(event);
      }
    }
  }

  function getSessionEventSequenceState(
    workspace: OrvletAgentWorkspaceTarget,
    sessionId: string,
  ): SessionEventSequenceState {
    const key = sessionEventKey({ ...workspace, sessionId });
    const existing = sessionEventSequenceStates.get(key);
    if (existing) {
      return existing;
    }
    const created: SessionEventSequenceState = {
      assignedSeqByEventId: new Map<string, number>(),
      assignedSeqEventIds: [],
      liveEventIds: new Set<string>(),
      liveEventIdOrder: [],
      lastAssignedSeq: 0,
    };
    sessionEventSequenceStates.set(key, created);
    return created;
  }

  function normalizeSessionEventSeq(
    workspace: OrvletAgentWorkspaceTarget,
    event: OrvletSessionEvent,
  ): OrvletSessionEvent {
    const state = getSessionEventSequenceState(workspace, event.sessionId);
    if (event.seq > 0) {
      state.lastAssignedSeq = Math.max(state.lastAssignedSeq, event.seq);
      return event;
    }

    const assignedSeq = state.assignedSeqByEventId.get(event.eventId);
    if (assignedSeq !== undefined) {
      return { ...event, seq: assignedSeq };
    }

    const nextSeq = state.lastAssignedSeq + 1;
    state.lastAssignedSeq = nextSeq;
    state.assignedSeqByEventId.set(event.eventId, nextSeq);
    state.assignedSeqEventIds.push(event.eventId);
    while (state.assignedSeqEventIds.length > MAX_TRACKED_SESSION_EVENT_IDS) {
      const removed = state.assignedSeqEventIds.shift();
      if (removed) {
        state.assignedSeqByEventId.delete(removed);
      }
    }
    // previous agent live sink sets createSessionEvent default seq=0 Directly sent to app,
    // while replay/read go to event store This is only the old version compatible; new runtime The source of fact is still event store.
    return { ...event, seq: nextSeq };
  }

  function shouldDeliverLiveSessionEvent(
    workspace: OrvletAgentWorkspaceTarget,
    event: OrvletSessionEvent,
  ): boolean {
    const state = getSessionEventSequenceState(workspace, event.sessionId);
    return rememberBoundedEventId(state.liveEventIds, state.liveEventIdOrder, event.eventId);
  }

  // Learned shortcut replay (specs/learned-shortcut-replay.md): the exact input of a turn and the
  // replayable steps it resolved, kept when that turn completes. A stopped turn records nothing.
  // The same Host store answers the runtime's pre-model admission check. Live events can arrive on
  // two paths (the wired client notification and a task subscription), so steps are deduped by tool
  // call id and a duplicate turn.started never clears a draft that already has steps.
  function noteLearnedShortcutEvent(
    workspace: OrvletAgentWorkspaceTarget,
    event: OrvletSessionEvent,
  ): void {
    if (!options?.learnedShortcuts) return;
    const key = sessionEventKey({ ...workspace, sessionId: event.sessionId });
    if (event.type === "turn.started") {
      const payload = event.payload as { input?: unknown } | undefined;
      if (typeof payload?.input === "string" && payload.input.trim() && !learnedShortcutDrafts.has(key)) {
        learnedShortcutDrafts.set(key, { trigger: payload.input, steps: [], toolCallIds: new Set() });
      }
    } else if (event.type === "tool.updated") {
      const payload = event.payload as
        | { kind?: unknown; toolName?: unknown; toolCallId?: unknown; input?: unknown }
        | undefined;
      const draft = learnedShortcutDrafts.get(key);
      if (
        draft &&
        payload?.kind === "scheduled" &&
        typeof payload.toolName === "string" &&
        typeof payload.toolCallId === "string" &&
        !draft.toolCallIds.has(payload.toolCallId) &&
        isLearnedShortcutTool(payload.toolName) &&
        payload.input &&
        typeof payload.input === "object" &&
        !Array.isArray(payload.input)
      ) {
        draft.toolCallIds.add(payload.toolCallId);
        draft.steps.push({
          tool: payload.toolName,
          input: payload.input as Record<string, unknown>,
          approvalScope: "once",
        });
      }
    } else if (event.type === "turn.completed" || event.type === "turn.failed") {
      const draft = learnedShortcutDrafts.get(key);
      learnedShortcutDrafts.delete(key);
      const resultType =
        event.type === "turn.completed"
          ? (event.payload as { resultType?: unknown } | undefined)?.resultType
          : "error";
      if (
        draft &&
        event.type === "turn.completed" &&
        draft.steps.length > 0 &&
        (resultType === undefined || resultType === "success")
      ) {
        void options.learnedShortcuts
          .record({
            workspaceKey: workspace.workspacePath,
            request: draft.trigger,
            source: "desktop",
            steps: draft.steps,
            taskId: event.sessionId,
          })
          .catch((error: unknown) =>
            logger.warn(undefined, "learned shortcut record failed", {
              sessionId: event.sessionId,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
      }
    }
  }

  function handleSessionEvent(
    workspace: OrvletAgentWorkspaceTarget,
    event: OrvletSessionEvent,
  ): void {
    noteLearnedShortcutEvent(workspace, event);
    const normalizedEvent = normalizeSessionEventSeq(workspace, event);
    if (normalizedEvent.type === "userInput.resolved" || normalizedEvent.type === "permission.resolved") {
      const requestId = (normalizedEvent.payload as { requestId?: string } | undefined)?.requestId;
      if (requestId) forgetSessionInteractions(workspace, normalizedEvent.sessionId, requestId);
    } else if (SESSION_EVENTS_ENDING_INTERACTIONS.has(normalizedEvent.type)) {
      forgetSessionInteractions(workspace, normalizedEvent.sessionId);
    }
    if (!shouldDeliverLiveSessionEvent(workspace, normalizedEvent)) {
      return;
    }
    emitSessionEvent(workspace, normalizedEvent.sessionId, {
      type: "session.event",
      event: normalizedEvent,
    });
  }

  function handleStateUpdated(
    workspace: OrvletAgentWorkspaceTarget,
    notification: OrvletStateUpdatedNotification,
  ): void {
    if (notification.sessionId) {
      emitSessionEvent(workspace, notification.sessionId, {
        type: "state.updated",
        notification,
      });
      return;
    }
    emitWorkspaceEvent(workspace, { type: "state.updated", notification });
  }

  function wireClient(client: OrvletProtocolClient, workspace: OrvletAgentWorkspaceTarget): void {
    if (wiredClients.has(client)) {
      return;
    }
    wiredClients.add(client);
    // This exact client's active idle waits only; never target-task state or replay authority.
    const appControlIdleWaits = new Map<string, AbortController>();
    const appControlWaitKey = (sessionId: string, requestId: string) => JSON.stringify([sessionId, requestId]);
    const cancelAppControlIdleWaits = () => {
      for (const wait of appControlIdleWaits.values()) wait.abort(new DOMException("App control client invalidated", "AbortError"));
      appControlIdleWaits.clear();
    };
    // This exact client's running `interaction/embedTexts` requests (specs/memory-auto-recall.md):
    // the agent cancels one when it stops waiting, so the encoder does not keep working for nobody.
    const embedTextsRequests = new Map<string, AbortController>();
    const embedTextsKey = (sessionId: string, requestId: string) => JSON.stringify([sessionId, requestId]);
    const cancelEmbedTextsRequests = () => {
      for (const running of embedTextsRequests.values()) running.abort(new DOMException("Embed texts client invalidated", "AbortError"));
      embedTextsRequests.clear();
    };
    const councilRequests = new Map<string, AbortController>();
    const councilRequestKey = (sessionId: string, requestId: string) => JSON.stringify([sessionId, requestId]);
    const cancelCouncilRequests = () => {
      for (const request of councilRequests.values()) request.abort();
      councilRequests.clear();
    };
    const disposables = [
      { dispose: cancelCouncilRequests },
      // Invalidation disposes listeners before transport close; release this client's waits there too.
      { dispose: cancelAppControlIdleWaits },
      { dispose: cancelEmbedTextsRequests },
      { dispose: () => options?.closeOpenCodeTasks?.(client) },
      // Endpoint leases held by this agent process must not count as in flight after it is gone.
      { dispose: () => options?.releaseProviderEndpointLeasesOf?.(workspace) },
      client.onNotification((message) => {
        if (message.method === orvletProtocolNotifications.embedTextsCancelled) {
          const parsed = orvletEmbedTextsCancelledSchema.safeParse(message.params);
          if (!parsed.success || !providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) return;
          embedTextsRequests.get(embedTextsKey(parsed.data.sessionId, parsed.data.requestId))
            ?.abort(new DOMException("Embed texts request cancelled", "AbortError"));
          return;
        }
        if (message.method === orvletProtocolNotifications.conveneCouncilCancelled) {
          const parsed = orvletConveneCouncilCancelledNotificationParamsSchema.safeParse(message.params);
          if (!parsed.success || !providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) return;
          councilRequests.get(councilRequestKey(parsed.data.sessionId, parsed.data.requestId))?.abort();
          return;
        }
        if (message.method === orvletProtocolNotifications.appControlCancelled) {
          const parsed = orvletAppControlCancelledSchema.safeParse(message.params);
          if (!parsed.success || !providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) return;
          appControlIdleWaits.get(appControlWaitKey(parsed.data.sessionId, parsed.data.requestId))
            ?.abort(new DOMException("App control idle wait cancelled", "AbortError"));
          return;
        }
        if (message.method === orvletProtocolNotifications.providerEndpointLeaseReleased) {
          const parsed = orvletProviderEndpointLeaseReleasedSchema.safeParse(message.params);
          // Only this runtime's own workspace identity may release its leases; paths alone never match.
          if (!parsed.success || !providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) return;
          options?.releaseProviderEndpointLease?.(parsed.data);
          return;
        }
        if (message.method === orvletProtocolNotifications.providerRuntimeHeadersCancelled) {
          const parsed = orvletProviderRuntimeHeadersCancelledSchema.safeParse(message.params);
          if (
            !parsed.success ||
            resolveWorkspaceKey(parsed.data.workspace) !== resolveWorkspaceKey(workspace)
          )
            return;
          const key = providerRuntimeHeadersRequestKey({
            ...workspace,
            sessionId: parsed.data.sessionId,
            requestId: parsed.data.requestId,
          });
          const pending = pendingProviderRuntimeHeaders.get(key);
          // previous client or different from the route identity Cancellation cannot be removed runtime/Other workspace requests.
          if (pending?.client === client) cancelProviderRuntimeHeaders(key, pending);
          return;
        }


        if (message.method === orvletProtocolNotifications.workspaceGenerateTextDelta) {
          const parsed = orvletWorkspaceGenerateTextDeltaSchema.safeParse(message.params);
          if (parsed.success) workspaceTextDeltaEmitter.fire(parsed.data);
          return;
        }

        if (message.method === ROOM_TURN_PROGRESS_NOTIFICATION) {
          const parsed = roomTurnProgressSchema.safeParse(message.params);
          if (parsed.success) roomTurnProgressEmitter.fire(parsed.data);
          return;
        }

        if (message.method === CHANGE_REVIEW_PROGRESS_NOTIFICATION) {
          const parsed = changeReviewProgressSchema.safeParse(message.params);
          if (parsed.success) changeReviewProgressEmitter.fire(parsed.data);
          return;
        }

        if (message.method === "session/event") {
          const parsed = orvletSessionEventSchema.safeParse(message.params);
          if (parsed.success) {
            handleSessionEvent(workspace, parsed.data);
          } else {
            const rawParams =
              typeof message.params === "object" && message.params !== null
                ? (message.params as Record<string, unknown>)
                : {};
            logger.warn(
              typeof rawParams.traceId === "string" ? rawParams.traceId : undefined,
              "Removing ineffective Orvlet Protocol session event",
              {
                eventId: rawParams.eventId,
                issues: parsed.error.issues.map((issue) => ({
                  code: issue.code,
                  message: issue.message,
                  path: issue.path.join("."),
                })),
                sessionId: rawParams.sessionId,
                type: rawParams.type,
              },
            );
          }
          return;
        }

        if (message.method === "state.updated") {
          const parsed = orvletStateUpdatedNotificationSchema.safeParse(message.params);
          if (parsed.success) {
            handleStateUpdated(workspace, parsed.data);
          }
          return;
        }

        if (message.method === V4_NOTIFICATIONS.conversationFrame) {
          // The same notification sessions-index by, by topic The front line is divided into the list emitter
          // (Otherwise it will be conversation schema The examination was abandoned).
          const topic = (message.params as { topic?: unknown } | null)?.topic;
          if (typeof topic === "string" && topic.startsWith("sessions-index/")) {
            const indexParsed = sessionsIndexTopicWireCandidateSchema.safeParse(message.params);
            if (indexParsed.success) {
              getSessionsIndexFrameEmitter(workspace).fire(indexParsed.data);
            } else {
              logger.warn(undefined, "Removing ineffective v4 sessions-index frame", {
                issues: indexParsed.error.issues.map((issue) => ({
                  code: issue.code,
                  message: issue.message,
                  path: issue.path.join("."),
                })),
                workspaceKey: resolveWorkspaceKey(workspace),
              });
            }
            return;
          }
          if (typeof topic === "string" && topic.startsWith("workspace-config/")) {
            const configParsed = workspaceConfigTopicWireCandidateSchema.safeParse(message.params);
            if (configParsed.success) {
              getWorkspaceConfigFrameEmitter(workspace).fire(configParsed.data);
            } else {
              logger.warn(undefined, "Removing ineffective v4 workspace-config frame", {
                issues: configParsed.error.issues.map((issue) => ({
                  code: issue.code,
                  message: issue.message,
                  path: issue.path.join("."),
                })),
                workspaceKey: resolveWorkspaceKey(workspace),
              });
            }
            return;
          }
          const parsed = conversationTopicWireCandidateSchema.safeParse(message.params);
          if (parsed.success) {
            getConversationFrameEmitter(workspace).fire(parsed.data);
          } else {
            logger.warn(undefined, "Removing ineffective v4 conversation frame", {
              issues: parsed.error.issues.map((issue) => ({
                code: issue.code,
                message: issue.message,
                path: issue.path.join("."),
              })),
              workspaceKey: resolveWorkspaceKey(workspace),
            });
          }
          return;
        }
      }),
      client.onRequest(async (request) => {
        if (request.method === orvletProtocolMethods.sessionRequestRuntimePreferences) {
          const reportResponseFailure = (error: unknown): void => {
            logger.debug(undefined, "Preferred response to failure sending", {
              error: error instanceof Error ? error.message : String(error),
              workspaceKey: resolveWorkspaceKey(workspace),
            });
          };
          const parsed = orvletSessionRequestRuntimePreferencesParamsSchema.safeParse(
            request.params,
          );
          if (!parsed.success) {
            void client
              .respondError(request.id, {
                code: -32602,
                message: "Invalid session runtime preferences request params",
                data: parsed.error.flatten(),
              })
              .catch(reportResponseFailure);
            return;
          }
          if (sessionRuntimePreferencesAuthority === "local") {
            void (async () => {
              let preferences: OrvletSessionRuntimePreferencesResult;
              try {
                preferences = orvletSessionRuntimePreferencesResultSchema.parse(
                  // the same RPC carrying runtime Create and first perform two times; must continue to transmit
                  // has been tested scope, Avoid first implementation for Shell Waiting for the distance again client config.
                  (await resolveSessionRuntimePreferences?.(parsed.data.scope, {
                    ...workspace,
                    sessionId: parsed.data.sessionId,
                  })) ?? {
                    askUserQuestionAutoResolutionEnabled: true,
                    nativeSearchEnhancementsEnabled: true,
                    memoryEnabled: false,
                  },
                );
              } catch (error) {
                await client.respondError(request.id, {
                  code: -32603,
                  message: error instanceof Error ? error.message : String(error),
                });
                return;
              }
              // Reaction to send failure transport It’s closed and can no longer be seen as a failure reading setting
              // Try to send the second error response.
              await client.respond(request.id, preferences);
            })().catch(reportResponseFailure);
            return;
          }

          const requestId = randomUUID();
          const dynamicRequest: OrvletAgentSessionRuntimePreferencesRequest = {
            ...parsed.data,
            requestId,
          };
          pendingSessionRuntimePreferences.set(requestId, {
            client,
            protocolRequestId: request.id,
            request: dynamicRequest,
            timeout: setTimeout(
              () => expireSessionRuntimePreferencesRequest(requestId),
              ORVLET_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
            ),
            workspaceKey: resolveWorkspaceKey(workspace),
            workspace,
          });
          logger.info(undefined, "Preference request is sent to Host", {
            event: "orvlet_agent.runtime_preferences.host_request_dispatched",
            module: "services.orvlet_agent",
            requestId,
            scope: dynamicRequest.scope,
            sessionId: dynamicRequest.sessionId,
            workspaceKey: resolveWorkspaceKey(workspace),
          });
          sessionRuntimePreferencesRequestEmitter.fire(dynamicRequest);
          return;
        }

        // Pre-emit takeover gate (specs/takeover-audit.md): the runtime asks before it emits a
        // browser/computer-use permission event. While the user holds control the Host records the
        // step and answers only after handback, so the ask never becomes a pending, visible
        // interaction for the agent's step.
        if (request.method === orvletProtocolMethods.interactionTakeoverGate) {
          const parsed = orvletTakeoverGateParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid takeover gate params",
              data: parsed.error.flatten(),
            });
            return;
          }
          const takeover = options?.takeoverService;
          if (!takeover || !isTakeoverGatedTool(parsed.data.toolName)) {
            void client.respond(request.id, { proceed: true });
            return;
          }
          const taskKey = takeoverTaskKey(resolveWorkspaceKey(workspace), parsed.data.sessionId);
          await takeover.ensureLoaded(taskKey).catch(() => undefined);
          const existing = takeover.pendingApproval(taskKey);
          takeover.noteApprovalRequest(taskKey, {
            taskKey,
            requestId: parsed.data.requestId,
            tool: parsed.data.toolName,
            step: existing?.requestId === parsed.data.requestId ? existing.step : takeover.beginStep(taskKey),
          });
          if (takeover.state(taskKey).owner === "user") {
            const outcome = await takeover.waitForHandback(taskKey);
            if (outcome === "timeout") {
              void client.respond(request.id, {
                proceed: false,
                reason: "You have control; the step was not offered.",
              });
              return;
            }
          }
          void client.respond(request.id, { proceed: true });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionRequestPermission) {
          const parsed = orvletPermissionRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid permission request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          const key = permissionRequestKey({
            ...workspace,
            sessionId: parsed.data.sessionId,
            requestId: parsed.data.requestId,
          });
          const wasPending = pendingPermissions.has(key);
          // Per-action takeover (specs/takeover-audit.md): a browser or computer-use ask opens the
          // task's next action step, so a decision answered here is recorded against it and a
          // panel can show the step that is pending while the user holds control. While the user
          // holds control the ask waits here, unshown (it must not enter the pending permission
          // state the ordinary surface renders), and is emitted after handback: nothing is asked
          // of the user for the agent's step.
          const takeover = options?.takeoverService;
          if (takeover && !wasPending && isTakeoverGatedTool(parsed.data.toolName)) {
            const taskKey = takeoverTaskKey(resolveWorkspaceKey(workspace), parsed.data.sessionId);
            await takeover.ensureLoaded(taskKey).catch(() => undefined);
            const existing = takeover.pendingApproval(taskKey);
            takeover.noteApprovalRequest(taskKey, {
              taskKey,
              requestId: parsed.data.requestId,
              tool: parsed.data.toolName,
              step: existing?.requestId === parsed.data.requestId ? existing.step : takeover.beginStep(taskKey),
              options: parsed.data.options,
            });
            if (takeover.state(taskKey).owner === "user") {
              const outcome = await takeover.waitForHandback(taskKey);
              if (outcome === "timeout") {
                void client.respondError(request.id, {
                  code: -32603,
                  message: "You have control; the step was not offered.",
                });
                return;
              }
            }
          }
          pendingPermissions.set(key, {
            client,
            protocolRequestId: request.id,
          });
          if (!wasPending) {
            emitSessionEvent(workspace, parsed.data.sessionId, {
              type: "permission.request",
              request: parsed.data,
            });
          }
          return;
        }

        // Learned shortcut recording (specs/learned-shortcut-replay.md, row 1981): the runtime
        // reports a successful turn's replayable steps from its own event store. The Host writes the
        // workspace file; the same store answers the runtime's pre-model admission ask.
        if (request.method === orvletProtocolMethods.interactionRecordLearnedShortcut) {
          const parsed = orvletRecordLearnedShortcutParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid learned shortcut record params",
              data: parsed.error.flatten(),
            });
            return;
          }
          const result = options?.learnedShortcuts
            ? await options.learnedShortcuts.record({
                workspaceKey: workspace.workspacePath,
                request: parsed.data.request,
                source: "desktop",
                steps: parsed.data.steps,
                taskId: parsed.data.sessionId,
              })
            : { recorded: false as const, reason: "Learned shortcuts are not available on this Host." };
          logger.info(undefined, "learned shortcut recorded", {
            workspacePath: workspace.workspacePath,
            recorded: result.recorded,
            reason: result.recorded ? undefined : result.reason,
          });
          void client.respond(request.id, {
            recorded: result.recorded,
            ...(result.recorded ? {} : { reason: result.reason }),
          });
          return;
        }

        // Learned shortcut replay (specs/learned-shortcut-replay.md): before the runtime asks the
        // model, it asks this Host whether the exact request text has recorded steps. The Host owns
        // the store; the runtime runs the steps through its ordinary executor and approvals.
        if (request.method === orvletProtocolMethods.interactionLearnedShortcut) {
          const parsed = orvletLearnedShortcutMatchParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid learned shortcut match params",
              data: parsed.error.flatten(),
            });
            return;
          }
          void (async (): Promise<OrvletLearnedShortcutMatchResponse> => {
            const shortcut = options?.learnedShortcuts
              ? await options.learnedShortcuts.findExact(parsed.data.text, workspace.workspacePath)
              : null;
            logger.info(undefined, "learned shortcut admission asked", {
              text: parsed.data.text,
              workspacePath: workspace.workspacePath,
              found: Boolean(shortcut),
            });
            return shortcut ? { shortcut: { trigger: shortcut.trigger, steps: shortcut.steps } } : { shortcut: null };
          })()
            .catch(() => ({ shortcut: null } as OrvletLearnedShortcutMatchResponse))
            .then((response) => client.respond(request.id, response));
          return;
        }

        if (request.method === orvletProtocolMethods.interactionRequestUserInput) {
          const parsed = orvletUserInputRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid user input request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          const key = userInputRequestKey({
            ...workspace,
            sessionId: parsed.data.sessionId,
            requestId: parsed.data.requestId,
          });
          const wasPending = pendingUserInputs.has(key);
          pendingUserInputs.set(key, { client, protocolRequestId: request.id });
          if (!wasPending) {
            // agent to recover lost protocol id The same business will be repeated requestId.
            // host Requirements to react protocolRequestId, Not to repeat the radio UI,
            // Otherwise a lot of problems AskUserQuestion The user will be restored back to the first page when the user turns to the subsequent issue.
            emitSessionEvent(workspace, parsed.data.sessionId, {
              type: "userInput.request",
              request: parsed.data,
            });
          }
          return;
        }

        if (request.method === orvletProtocolMethods.interactionMcpAppInvokePageTool) {
          const parsed = orvletMcpAppInvokePageToolParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid MCP App page tool invoke params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only the runtime's own workspace's window may run its page tools (specs/mcp-apps.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Page tool invoke workspace does not match this runtime.",
            });
            return;
          }
          const key = mcpAppPageToolInvokeKey({
            ...workspace,
            sessionId: parsed.data.sessionId,
            requestId: parsed.data.requestId,
          });
          if (pendingMcpAppPageToolInvokes.has(key)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Duplicate active page tool invoke request.",
            });
            return;
          }
          pendingMcpAppPageToolInvokes.set(key, {
            client,
            protocolRequestId: request.id,
            request: parsed.data,
            timeout: setTimeout(() => expireMcpAppPageToolInvoke(key), MCP_APP_TOOL_CALL_TIMEOUT_MS),
          });
          mcpAppPageToolInvokeEmitter.fire(parsed.data);
          return;
        }

        if (request.method === OPENCODE_TASK_METHOD) {
          const parsed = openCodeTaskRequestSchema.safeParse(request.params);
          if (!parsed.success || !providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, { code: -32602, message: "OpenCode task workspace does not match this runtime." });
            return;
          }
          void (async () => {
            if (!options?.openCodeTaskRequest) throw new Error("The owning Host has no OpenCode task transport.");
            const response = openCodeTaskResponseSchema.parse(await options.openCodeTaskRequest(client, parsed.data));
            if (processManager.getExistingClient(workspace) !== client) { options.closeOpenCodeTasks?.(client); return; }
            await client.respond(request.id, response);
          })().catch((error: unknown) => {
            void client.respondError(request.id, { code: -32020, message: error instanceof Error ? error.message : "OpenCode task transport failed." });
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionRequestProviderRuntimeHeaders) {
          const parsed = orvletProviderRuntimeHeadersRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid provider runtime headers request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, { code: -32602, message: "Provider authentication workspace does not match this runtime." });
            return;
          }
          const pendingKey = providerRuntimeHeadersRequestKey({
            ...workspace,
            sessionId: parsed.data.sessionId,
            requestId: parsed.data.requestId,
          });
          const pending = {
            client,
            protocolRequestId: request.id,
            request: parsed.data,
          };
          pendingProviderRuntimeHeaders.set(pendingKey, pending);
          logger.info(request.trace?.traceId, "received Orvlet provider runtime headers request", {
            modelId: parsed.data.modelSelection.modelId,
            providerId: parsed.data.providerId,
            requestId: parsed.data.requestId,
            sessionId: parsed.data.sessionId,
            turnId: parsed.data.turnId ?? null,
            workspaceKey: resolveWorkspaceKey(workspace),
            workspacePath: workspace.workspacePath,
          });
          void (async () => {
            let response: OrvletProviderRuntimeHeadersResponse;
            try {
              response = await options?.resolveProviderRequestAuth?.(parsed.data) ?? {
                headersApplied: false,
                errorMessage: "Secure provider credentials are unavailable on this host.",
              };
            } catch {
              response = { headersApplied: false, errorMessage: "Secure provider credential access failed. Review your provider settings." };
            }
            // Cancellation, replacement, or process exit must suppress stale secret delivery.
            if (pendingProviderRuntimeHeaders.get(pendingKey) !== pending) return;
            pendingProviderRuntimeHeaders.delete(pendingKey);
            await pending.client.respond(pending.protocolRequestId, response);
          })().catch(() => {
            logger.debug(undefined, "Provider credential response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionWorktreeReadiness) {
          const parsed = worktreeReadinessRequestSchema.safeParse(request.params);
          if (!parsed.success || !providerAuthWorkspaceMatches({ ...parsed.data.workspace, workspaceKey: parsed.data.workspace.workspaceKey ?? resolveWorkspaceKey(parsed.data.workspace) }, workspace)) {
            void client.respondError(request.id, { code: -32602, message: "Worktree readiness does not match this runtime workspace." });
            return;
          }
          void (async () => {
            if (!options?.worktreeReadiness) throw new Error("This owning Host has no worktree readiness authority.");
            const readiness = await options.worktreeReadiness(parsed.data);
            const response = worktreeReadinessResponseSchema.parse({ readiness });
            // A replacement/closed runtime must not receive a stale readiness response.
            if (processManager.getExistingClient(workspace) !== client) return;
            await client.respond(request.id, response);
          })().catch(() => {
            void client.respondError(request.id, { code: -32020, message: "Worktree setup readiness could not be verified. The input remains held." });
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionRequestWorkflowWorktree) {
          const parsed = orvletWorkflowWorktreeRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid workflow worktree request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // The worktree is created for this runtime's own workspace only.
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, { code: -32602, message: "Workflow worktree workspace does not match this runtime." });
            return;
          }
          const createWorktree = options?.createWorkflowWorktree;
          void (async () => {
            const response: OrvletWorkflowWorktreeResponse = createWorktree
              ? await createWorktree(parsed.data).catch((error: unknown) => ({
                  ok: false as const,
                  errorMessage: error instanceof Error ? error.message : String(error),
                }))
              : { ok: false, errorMessage: "This host cannot create worktrees." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Workflow worktree response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionResolveReviewComments) {
          const parsed = orvletReviewCommentResolveRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid review comment resolve request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only this runtime's own workspace may ask (specs/review-feedback.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Review comment resolve workspace does not match this runtime.",
            });
            return;
          }
          const resolveReviewComments = options?.resolveReviewComments;
          void (async () => {
            const response: OrvletReviewCommentResolveResponse = resolveReviewComments
              ? await resolveReviewComments(parsed.data).catch((error: unknown) => ({
                  ok: false as const,
                  errorMessage: error instanceof Error ? error.message : String(error),
                }))
              : { ok: false, errorMessage: "This host keeps no review comments." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Review comment resolve response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionSearchSessions) {
          const parsed = orvletSessionSearchRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid session search request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only this runtime's own workspace is searched (specs/session-search.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Session search workspace does not match this runtime.",
            });
            return;
          }
          const searchSessions = options?.searchSessions;
          void (async () => {
            const response: OrvletSessionSearchResponse = searchSessions
              ? await searchSessions({
                  workspace: { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) },
                  query: parsed.data.query,
                  limit: parsed.data.limit,
                  excludeSessionId: parsed.data.sessionId,
                }).catch((error: unknown) => ({
                  ok: false as const,
                  errorMessage: error instanceof Error ? error.message : String(error),
                }))
              : { ok: false, errorMessage: "This host has no task index to search." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Session search response transport closed");
          });
          return;
        }

        if (
          request.method === orvletProtocolMethods.interactionGoogleWorkspaceExport ||
          request.method === orvletProtocolMethods.interactionGoogleWorkspaceDescribe
        ) {
          const isExport = request.method === orvletProtocolMethods.interactionGoogleWorkspaceExport;
          const parsed = (isExport ? orvletGoogleWorkspaceExportParamsSchema : orvletGoogleWorkspaceDescribeParamsSchema).safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, { code: -32602, message: "Invalid Google Workspace request params" });
            return;
          }
          // Only this runtime's own workspace may ask (specs/google-docs-slides-export.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, { code: -32602, message: "Google Workspace request workspace does not match this runtime." });
            return;
          }
          const handler = isExport ? options?.exportGoogleWorkspace : options?.describeGoogleWorkspace;
          void (async () => {
            const unavailable = { ok: false as const, code: "unavailable" as const, errorMessage: "This host has no Google Docs and Slides connection." };
            const response = handler
              ? await (handler as (request: unknown) => Promise<unknown>)(parsed.data).catch(() => ({
                  ok: false as const,
                  code: "unavailable" as const,
                  errorMessage: "The Google request stopped unexpectedly. Check Google Drive before trying again.",
                }))
              : unavailable;
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Google Workspace response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionGoogleWorkspaceEdit) {
          const parsed = orvletGoogleWorkspaceEditParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, { code: -32602, message: "Invalid Google Workspace edit params" });
            return;
          }
          // Only this runtime's own workspace may ask (specs/google-workspace-in-place-edit.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, { code: -32602, message: "Google Workspace request workspace does not match this runtime." });
            return;
          }
          const handler = options?.editGoogleWorkspace;
          void (async () => {
            const response = handler
              ? await handler(parsed.data).catch(() => ({
                  ok: false as const,
                  code: "unavailable" as const,
                  errorMessage: "The Google request stopped unexpectedly. Check the file in Google before trying again.",
                }))
              : { ok: false as const, code: "unavailable" as const, errorMessage: "This host has no Google Docs, Sheets and Slides connection." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Google Workspace edit response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionRequestBrokerCredential) {
          const parsed = brokerCredentialRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, { code: -32602, message: "Invalid broker credential request params" });
            return;
          }
          const resolveBrokerCredential = options?.resolveBrokerCredential;
          void (async () => {
            const secret = resolveBrokerCredential
              ? await resolveBrokerCredential(parsed.data.name).catch(() => undefined)
              : undefined;
            const response: BrokerCredentialResponse = secret
              ? { ok: true, secret }
              : { ok: false, errorMessage: "No secret is stored for this broker on this Orvlet host." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Broker credential response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionRequestPastedSecret) {
          const parsed = pastedSecretRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, { code: -32602, message: "Invalid pasted secret request params" });
            return;
          }
          const resolvePastedSecret = options?.resolvePastedSecret;
          void (async () => {
            const secret = resolvePastedSecret ? await resolvePastedSecret(parsed.data.id, parsed.data.projectKey).catch(() => undefined) : undefined;
            await client.respond(request.id, secret ? { ok: true, secret } : { ok: false, errorMessage: "No pasted secret is stored under this id on this Orvlet host." });
          })().catch(() => {
            logger.debug(undefined, "Pasted secret response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionStoreRequestedSecret) {
          const parsed = secretRequestStoreParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, { code: -32602, message: "Invalid secret request params" });
            return;
          }
          const store = options?.storeRequestedSecret;
          void (async () => {
            const result = store
              ? await store(parsed.data).catch(() => ({ ok: false as const, note: "Orvlet could not store the secret." }))
              : { ok: false as const, note: "This Orvlet host cannot store requested secrets." };
            await client.respond(request.id, result);
          })().catch(() => {
            logger.debug(undefined, "Secret request response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionConsumeRequestedSecretFile) {
          const parsed = secretRequestConsumeParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, { code: -32602, message: "Invalid secret file params" });
            return;
          }
          void (async () => {
            await options?.consumeRequestedSecretFile?.(parsed.data.path).catch(() => undefined);
            await client.respond(request.id, { ok: true });
          })().catch(() => {
            logger.debug(undefined, "Secret file response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionRecordAuditHead) {
          const parsed = auditHeadRecordParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, { code: -32602, message: "Invalid audit head params" });
            return;
          }
          const anchor = options?.auditAnchor;
          void (async () => {
            const kept = anchor ? await anchor.record(parsed.data.head).catch(() => false) : false;
            await client.respond(
              request.id,
              kept ? { ok: true } : { ok: false, errorMessage: "This Orvlet host did not keep the audit head." },
            );
          })().catch(() => {
            logger.debug(undefined, "Audit head response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionRequestAuditSigningKey) {
          const parsed = auditSigningKeyRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid audit signing key request params",
            });
            return;
          }
          const resolveAuditSigningKey = options?.resolveAuditSigningKey;
          void (async () => {
            const key = resolveAuditSigningKey ? await resolveAuditSigningKey().catch(() => undefined) : undefined;
            const retiredKeys = key?.retired?.length
              ? {
                  retiredKeys: key.retired.map((retired) => ({
                    keyId: retired.keyId,
                    publicKey: Buffer.from(retired.publicKeyDer).toString("base64"),
                  })),
                }
              : {};
            let response: AuditSigningKeyResponse;
            if (!key) {
              response = { ok: false, errorMessage: "The audit signing key is not available on this Orvlet host." };
            } else if (key.backend === "secure-enclave-p256") {
              // Public material only: the private key never leaves the Secure Enclave.
              response = {
                ok: true,
                backend: "secure-enclave-p256",
                keyId: key.keyId,
                publicKey: Buffer.from(key.publicKeyDer).toString("base64"),
                ...(key.notice ? { notice: key.notice.slice(0, 500) } : {}),
                ...retiredKeys,
              };
            } else {
              response = {
                ok: true,
                keyId: key.keyId,
                privateKey: Buffer.from(key.privateKeyDer).toString("base64"),
                ...(key.backend ? { backend: key.backend } : {}),
                ...(key.notice ? { notice: key.notice.slice(0, 500) } : {}),
                ...retiredKeys,
              };
            }
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Audit signing key response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionSignAuditHash) {
          const parsed = auditSignHashParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, { code: -32602, message: "Invalid audit signing params" });
            return;
          }
          const signAuditHash = options?.signAuditHash;
          void (async () => {
            let response: AuditSignHashResponse;
            if (!signAuditHash) {
              response = { ok: false, errorMessage: "This Orvlet host does not sign audit entries with the Secure Enclave." };
            } else {
              try {
                const signature = await signAuditHash(parsed.data.keyId, Buffer.from(parsed.data.hash, "hex"));
                response = { ok: true, signature: Buffer.from(signature).toString("base64") };
              } catch (error) {
                const message = error instanceof Error ? error.message : "Secure Enclave signing failed.";
                logger.warn(undefined, "Audit entry signing failed", { event: "audit_log.host_sign_failed" });
                response = { ok: false, errorMessage: message.slice(0, 500) };
              }
            }
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Audit signature response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionRequestStorageKey) {
          const parsed = storageKeyRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid storage key request params",
            });
            return;
          }
          const resolveStorageKey = options?.resolveStorageKey;
          void (async () => {
            const key = resolveStorageKey
              ? await resolveStorageKey(parsed.data.keyId).catch(() => undefined)
              : undefined;
            const response: StorageKeyResponse = key
              ? { ok: true, keyId: key.keyId, key: key.key.toString("base64") }
              : { ok: false, errorMessage: "The encryption key is not available on this Orvlet host." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Storage key response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionInterruptedTerminalSnapshot) {
          const answer = answerInterruptedTerminalSnapshotRequest(request.params, workspace, options?.snapshotWorkspaceTerminals);
          if ("error" in answer) {
            void client.respondError(request.id, answer.error);
            return;
          }
          void client.respond(request.id, answer.response).catch(() => {
            logger.debug(undefined, "Terminal snapshot response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionReadUserTerminal) {
          const parsed = orvletUserTerminalReadRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid terminal read request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only terminals of this runtime's own workspace (specs/interactive-terminals.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Terminal read workspace does not match this runtime.",
            });
            return;
          }
          const readUserTerminal = options?.readUserTerminal;
          void (async () => {
            const response: OrvletUserTerminalReadResponse = readUserTerminal
              ? await readUserTerminal({
                  ...parsed.data,
                  workspace: { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) },
                }).catch((error: unknown) => ({
                  ok: false as const,
                  errorMessage: error instanceof Error ? error.message : String(error),
                }))
              : { ok: false, errorMessage: "This host has no integrated terminals the agent can read." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Terminal read response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionEmbedTexts) {
          const parsed = orvletEmbedTextsRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, { code: -32602, message: "Invalid embed texts request params" });
            return;
          }
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Embed texts workspace does not match this runtime.",
            });
            return;
          }
          const embedTexts = options?.embedTexts;
          const runningKey = embedTextsKey(parsed.data.sessionId, parsed.data.requestId);
          if (embedTextsRequests.has(runningKey)) {
            void client.respondError(request.id, { code: -32602, message: "Duplicate active embed texts request." });
            return;
          }
          const running = new AbortController();
          embedTextsRequests.set(runningKey, running);
          void (async () => {
            const response: OrvletEmbedTextsResponse = embedTexts
              ? await embedTexts({
                  texts: parsed.data.texts,
                  ...(parsed.data.purpose ? { purpose: parsed.data.purpose } : {}),
                  signal: running.signal,
                }).catch((error: unknown) => ({
                  ok: false as const,
                  reason: "failed" as const,
                  errorMessage: error instanceof Error ? error.message : String(error),
                }))
              : { ok: false, reason: "notConfigured", errorMessage: "Embeddings are not available on this Orvlet host." };
            if (embedTextsRequests.get(runningKey) === running) embedTextsRequests.delete(runningKey);
            // The agent stopped waiting for a cancelled request: no late answer.
            if (running.signal.aborted) return;
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Embed texts response transport closed");
          });
          return;
        }

        if (request.method === KNOWLEDGE_CITATION_INSPECT_METHOD) {
          const parsed = knowledgeCitationInspectParamsSchema.safeParse(request.params);
          if (!parsed.success || !providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, { code: -32602, message: "Knowledge citation workspace does not match this runtime." });
            return;
          }
          const inspect = options?.inspectKnowledgeCitation;
          if (!inspect) {
            void client.respondError(request.id, { code: -32601, message: "This host cannot inspect knowledge citations." });
            return;
          }
          // Use the trusted runtime binding, never the nested request's workspace.
          void inspect({ ...parsed.data.request, workspace: { workspacePath: workspace.workspacePath, ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}), ...(workspace.remoteSessionId ? { remoteSessionId: workspace.remoteSessionId } : {}) } }).then(
            (result) => client.respond(request.id, knowledgeInspectionResponseSchema.parse(result)),
            () => client.respondError(request.id, { code: -32004, message: "This indexed passage is no longer available." }),
          ).catch(() => logger.debug(undefined, "Knowledge citation response transport closed"));
          return;
        }

        if (request.method === orvletProtocolMethods.interactionSearchKnowledge) {
          const parsed = orvletKnowledgeSearchRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid knowledge search request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only collections visible from this runtime's own workspace (specs/knowledge-collections.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Knowledge search workspace does not match this runtime.",
            });
            return;
          }
          const searchKnowledge = options?.searchKnowledge;
          void (async () => {
            const response: OrvletKnowledgeSearchResponse = searchKnowledge
              ? await searchKnowledgeWithSubQueries(
                  (query) =>
                    searchKnowledge({
                      workspace: { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) },
                      query,
                      ...(parsed.data.collection ? { collection: parsed.data.collection } : {}),
                      limit: parsed.data.limit,
                    }),
                  { query: parsed.data.query, limit: parsed.data.limit },
                ).then(
                  (result) => ({ ok: true as const, ...result }),
                  (error: unknown) => ({
                    ok: false as const,
                    errorMessage: error instanceof Error ? error.message : String(error),
                  }),
                )
              : { ok: false, errorMessage: "Knowledge search is not available on this Orvlet host." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Knowledge search response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionCodeMap) {
          const parsed = orvletCodeMapRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid code map request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only this runtime's own project (specs/code-map.md, "CodeMap tool").
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Code map workspace does not match this runtime.",
            });
            return;
          }
          const queryCodeMap = options?.queryCodeMap;
          void (async () => {
            const response: OrvletCodeMapResponse = queryCodeMap
              ? await queryCodeMap({
                  workspace: { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) },
                  query: parsed.data.request,
                }).then(
                  (result) => ({ ok: true as const, ...result }),
                  (error: unknown) => ({
                    ok: false as const,
                    errorMessage: error instanceof Error ? error.message : String(error),
                  }),
                )
              : { ok: false, errorMessage: "The code map is not available on this Orvlet host." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Code map response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionEngineBuild) {
          const parsed = orvletEngineBuildRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid engine build request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only this runtime's own project (specs/agent-built-inference-engines.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Engine build workspace does not match this runtime.",
            });
            return;
          }
          const engineBuild = options?.engineBuild;
          void (async () => {
            const response: OrvletEngineBuildResponse = engineBuild
              ? await engineBuild({
                  agentName: parsed.data.agentName,
                  workspace: { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) },
                  request: parsed.data.request,
                }).then(
                  (text) => ({ ok: true as const, text: text.slice(0, 64_000) }),
                  (error: unknown) => ({
                    ok: false as const,
                    errorMessage: (error instanceof Error ? error.message : String(error)).slice(0, 4000),
                  }),
                )
              : { ok: false, errorMessage: "Engine builds are not available on this Orvlet host." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Engine build response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionAdmitRun || request.method === orvletProtocolMethods.interactionSettleRun) {
          const admit = request.method === orvletProtocolMethods.interactionAdmitRun;
          const parsed = admit
            ? orvletAdmitRunRequestParamsSchema.safeParse(request.params)
            : orvletSettleRunRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, { code: -32602, message: "Invalid run admission params", data: parsed.error.flatten() });
            return;
          }
          // Only this runtime's own project; a run elsewhere is never admitted here.
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, { code: -32602, message: "Run admission workspace does not match this runtime." });
            return;
          }
          const runAdmission = options?.runAdmission;
          void (async () => {
            const target = { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) };
            const response = !runAdmission
              ? admit
                ? { verdict: "reject" as const, reasonCode: "policy.unavailable", message: "This Orvlet host has no run policy owner." }
                : { ok: false, message: "This Orvlet host has no run policy owner." }
              : admit
                ? await runAdmission
                    .admit({ ...(parsed.data as OrvletAdmitRunRequestParams), workspace: target })
                    .catch((error: unknown) => ({
                      verdict: "reject" as const,
                      reasonCode: "policy.unavailable",
                      message: `The run policy could not be checked: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
                    }))
                : await runAdmission
                    .settle({ ...(parsed.data as OrvletSettleRunRequestParams), workspace: target })
                    .catch((error: unknown) => ({ ok: false, message: (error instanceof Error ? error.message : String(error)).slice(0, 500) }));
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Run admission response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionMotion) {
          const parsed = orvletMotionRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid motion request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only this runtime's own project; the motion service also checks the task belongs to it.
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Motion workspace does not match this runtime.",
            });
            return;
          }
          const motion = options?.motion;
          void (async () => {
            const response: OrvletMotionResponse = motion
              ? await motion({
                  workspace: { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) },
                  sessionId: parsed.data.sessionId,
                  requestId: parsed.data.requestId,
                  operation: parsed.data.operation,
                }).catch((error: unknown) => ({
                  ok: false as const,
                  code: "failed" as const,
                  errorMessage: error instanceof Error ? error.message : String(error),
                }))
              : { ok: false, code: "unavailable", errorMessage: "Editable motion is not available on this Orvlet host." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Motion response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionHtmlPreview) {
          const parsed = orvletHtmlPreviewRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid HTML preview request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only for this runtime's own workspace (specs/visual-replies.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "HTML preview workspace does not match this runtime.",
            });
            return;
          }
          const htmlPreview = options?.htmlPreview;
          void (async () => {
            const response: OrvletHtmlPreviewResponse = htmlPreview
              ? await htmlPreview
                  .preview({
                    html: parsed.data.html,
                    width: parsed.data.width,
                    appearance: parsed.data.appearance,
                  })
                  .then((preview) => ({ ok: true as const, preview }))
                  .catch((error: unknown) => ({
                    ok: false as const,
                    errorMessage: error instanceof Error ? error.message : String(error),
                  }))
              : {
                  ok: false as const,
                  errorMessage: "HTML preview is available only in the Orvlet desktop app.",
                };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "HTML preview response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionGenerateImage) {
          const parsed = orvletGenerateImageRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid image generation request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only for this runtime's own workspace (specs/orvlet-engine-images.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Image generation workspace does not match this runtime.",
            });
            return;
          }
          const generateImage = options?.generateImage;
          // The agent's request timeout ends the call; the engine is told by the aborted fetch.
          const abort = new AbortController();
          void (async () => {
            const response: OrvletGenerateImageResponse = generateImage
              ? await generateImage(
                  agentImageRequestFromParams(
                    parsed.data,
                    { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) },
                    abort.signal,
                  ),
                ).catch((error: unknown) => ({
                  ok: false as const,
                  errorMessage: error instanceof Error ? error.message : String(error),
                }))
              : { ok: false, errorMessage: "Image generation is available only in the Orvlet desktop app on this Mac." };
            await client.respond(request.id, response);
          })().catch(() => {
            abort.abort();
            logger.debug(undefined, "Image generation response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionGenerateMedia) {
          const parsed = orvletGenerateMediaRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid media generation request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only for this runtime's own workspace (specs/media-creation-jobs.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Media generation workspace does not match this runtime.",
            });
            return;
          }
          const generateMedia = options?.generateMedia;
          const abort = new AbortController();
          void (async () => {
            const response: OrvletGenerateMediaResponse = generateMedia
              ? await generateMedia({ ...parsed.data, workspace: { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) } }, abort.signal).catch((error: unknown) => ({
                  ok: false as const,
                  errorMessage: error instanceof Error ? error.message : String(error),
                }))
              : { ok: false, errorMessage: "Media generation is not available on this Orvlet host." };
            await client.respond(request.id, response);
          })().catch(() => {
            abort.abort();
            logger.debug(undefined, "Media generation response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionReadKnowledgeDocument) {
          const parsed = orvletKnowledgeDocumentRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid knowledge document request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only collections visible from this runtime's own workspace (specs/internal-references.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Knowledge document workspace does not match this runtime.",
            });
            return;
          }
          const readKnowledgeDocument = options?.readKnowledgeDocument;
          void (async () => {
            const response: OrvletKnowledgeDocumentResponse = readKnowledgeDocument
              ? await readKnowledgeDocument({
                  workspace: { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) },
                  collection: parsed.data.collection,
                  path: parsed.data.path,
                }).then(
                  (result) => ({ ok: true as const, ...result }),
                  (error: unknown) => ({
                    ok: false as const,
                    errorMessage: error instanceof Error ? error.message : String(error),
                  }),
                )
              : { ok: false, errorMessage: "Knowledge documents are not available on this Orvlet host." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Knowledge document response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionReadGitHubReference) {
          const parsed = orvletGitHubReferenceRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid GitHub reference request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // GitHub references are bound to this exact workspace and remote session.
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "GitHub reference workspace does not match this runtime.",
            });
            return;
          }
          const readGitHubReference = options?.readGitHubReference;
          void (async () => {
            const response: OrvletGitHubReferenceResponse = readGitHubReference
              ? await readGitHubReference({
                  workspace: { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) },
                  reference: parsed.data.reference,
                }).then(
                  (document) => ({ ok: true as const, document }),
                  (error: unknown) => ({
                    ok: false as const,
                    errorMessage: error instanceof Error ? error.message : String(error),
                  }),
                )
              : { ok: false, errorMessage: "GitHub references are not available on this Orvlet host." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "GitHub reference response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionAccountConnector) {
          const parsed = orvletAccountConnectorRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid account connector request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Accounts are bound to this exact workspace (specs/account-connectors.md, "Ownership").
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Account connector workspace does not match this runtime.",
            });
            return;
          }
          const accountConnector = options?.accountConnector;
          void (async () => {
            const response: OrvletAccountConnectorResponse = accountConnector
              ? await accountConnector(parsed.data, {
                  workspaceKey: resolveWorkspaceKey(workspace),
                  // A remote workspace never reaches this Mac's accounts (by session or by identity).
                  remote:
                    workspace.remoteSessionId !== undefined ||
                    (workspace.workspaceIdentity ? isRemoteWorkspaceIdentity(workspace.workspaceIdentity) : false),
                }).catch((error: unknown) => ({
                  ok: false as const,
                  code: "unavailable" as const,
                  message: `The account request failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1_000),
                }))
              : { ok: false, code: "unavailable", message: "Account connectors are not available on this Orvlet host." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Account connector response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionMcpOAuthCredentials) {
          const parsed = orvletMcpOAuthCredentialsRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid MCP OAuth credential request params",
            });
            return;
          }
          const mcpOAuthCredentials = options?.mcpOAuthCredentials;
          void (async () => {
            // A remote workspace keeps its sign-ins on its own host, never in this Mac's store.
            const response = workspace.remoteSessionId
              ? { ok: false as const, errorMessage: "MCP sign-ins of a remote workspace are kept on that host." }
              : mcpOAuthCredentials
                ? await mcpOAuthCredentials(parsed.data)
                : { ok: false as const, errorMessage: "This host has no OS credential storage for MCP sign-ins." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "MCP OAuth credential response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionResolveWebSearchBackend) {
          const parsed = orvletWebSearchBackendRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid web search backend request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Only a runtime of this Host's own workspace gets a key (specs/web-search.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Web search workspace does not match this runtime.",
            });
            return;
          }
          const resolveWebSearchBackend = options?.resolveWebSearchBackend;
          void (async () => {
            const response: OrvletWebSearchBackendResponse = resolveWebSearchBackend
              ? await resolveWebSearchBackend().catch(() => ({
                  ok: false as const,
                  errorMessage: "The web search settings could not be read.",
                }))
              : { ok: false, errorMessage: "This host has no web search backend settings." };
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Web search backend response transport closed");
          });
          return;
        }

        if (
          request.method === orvletProtocolMethods.interactionSuggestTask ||
          request.method === orvletProtocolMethods.interactionDismissSuggestedTask
        ) {
          const isSuggest = request.method === orvletProtocolMethods.interactionSuggestTask;
          const parsed = isSuggest
            ? orvletSuggestTaskRequestParamsSchema.safeParse(request.params)
            : orvletDismissSuggestedTaskRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid suggested task request params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // Suggestions are stored only with this runtime's own workspace (specs/suggested-tasks.md).
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Suggested task workspace does not match this runtime.",
            });
            return;
          }
          const suggestTask = options?.suggestTask;
          const dismissSuggestedTask = options?.dismissSuggestedTask;
          const ownWorkspace = { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) };
          const unavailable = {
            ok: false as const,
            errorMessage: "This host does not store suggested tasks.",
          };
          const toFailure = (error: unknown) => ({
            ok: false as const,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
          void (async () => {
            const data = parsed.data;
            const response =
              "toolCallId" in data
                ? suggestTask
                  ? await suggestTask({
                      workspace: ownWorkspace,
                      sessionId: data.sessionId,
                      toolCallId: data.toolCallId,
                      title: data.title,
                      prompt: data.prompt,
                      reason: data.reason,
                    }).catch(toFailure)
                  : unavailable
                : dismissSuggestedTask
                  ? await dismissSuggestedTask({
                      workspace: ownWorkspace,
                      sessionId: data.sessionId,
                      suggestionId: data.suggestionId,
                    }).catch(toFailure)
                  : unavailable;
            await client.respond(request.id, response);
          })().catch(() => {
            logger.debug(undefined, "Suggested task response transport closed");
          });
          return;
        }

        if (request.method === orvletProtocolMethods.interactionConveneCouncil) {
          const parsed = orvletConveneCouncilRequestParamsSchema.safeParse(request.params);
          const reply = (response: OrvletConveneCouncilResponse) => client.respond(request.id, response);
          const execute = async (): Promise<OrvletConveneCouncilResponse> => {
            if (!parsed.success) {
              return { ok: false, code: "invalid_request", message: "Invalid Council request." };
            }
            if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
              return { ok: false, code: "invalid_request", message: "Council workspace does not match this runtime." };
            }
            if (isRemoteCouncilSession(workspace.remoteSessionId, workspace.workspaceIdentity)) {
              return { ok: false, code: "remote_unsupported", message: CONVENE_COUNCIL_REMOTE_MESSAGE };
            }
            if (!options?.conveneCouncil) {
              return { ok: false, code: "unavailable", message: "This host does not support the Model Council." };
            }
            const key = councilRequestKey(parsed.data.sessionId, parsed.data.requestId);
            if (councilRequests.has(key)) {
              return { ok: false, code: "invalid_request", message: "This Council request is already active." };
            }
            const controller = new AbortController();
            councilRequests.set(key, controller);
            try {
              return await options.conveneCouncil({
                ...parsed.data,
                workspace: { ...buildWorkspaceRef(workspace), workspaceKey: resolveWorkspaceKey(workspace) },
                signal: controller.signal,
              });
            } catch {
              logger.warn(undefined, "Council request failed");
              return { ok: false, code: "failed", message: "The Council request failed." };
            } finally {
              councilRequests.delete(key);
            }
          };
          void execute().then(reply).catch(() => {
            logger.debug(undefined, "Council response transport closed");
          });
          return;
        }

        // App control tools (specs/app-control-tools.md): only this runtime's own workspace.
        if (request.method === orvletProtocolMethods.interactionAppControl) {
          const parsed = orvletAppControlRequestParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid interaction/appControl params",
              data: parsed.error.flatten(),
            });
            return;
          }
          if (!providerAuthWorkspaceMatches(parsed.data.workspace, workspace)) {
            void client.respondError(request.id, {
              code: -32602,
              message: "App control workspace does not match this runtime.",
            });
            return;
          }
          const appControl = options?.appControl;
          const ownWorkspace = { ...workspace, workspaceKey: resolveWorkspaceKey(workspace) };
          const waitKey = appControlWaitKey(parsed.data.sessionId, parsed.data.requestId);
          const idleWait = parsed.data.operation.kind === "wait_task_idle" ? new AbortController() : undefined;
          if (idleWait) {
            if (appControlIdleWaits.has(waitKey)) {
              void client.respondError(request.id, { code: -32602, message: "Duplicate active app control idle wait." });
              return;
            }
            appControlIdleWaits.set(waitKey, idleWait);
          }
          void (async (): Promise<OrvletAppControlResponse> => {
            if (!appControl) {
              return { ok: false, code: "unavailable", message: "This host does not support app control." };
            }
            try {
              return await appControl({
                workspace: ownWorkspace,
                sessionId: parsed.data.sessionId,
                requestId: parsed.data.requestId,
                ...(parsed.data.retryOf !== undefined ? { retryOf: parsed.data.retryOf } : {}),
                operation: parsed.data.operation,
                ...(parsed.data.callerPolicy ? { callerPolicy: parsed.data.callerPolicy } : {}),
                ...(idleWait ? { signal: idleWait.signal } : {}),
              });
            } catch (error: unknown) {
              return {
                ok: false as const,
                code: "failed" as const,
                message: error instanceof Error ? error.message : String(error),
              };
            }
          })()
            .then((response) => idleWait?.signal.aborted ? undefined : client.respond(request.id, response))
            .catch(() => {
              logger.debug(undefined, "App control response transport closed");
            })
            .finally(() => {
              if (idleWait && appControlIdleWaits.get(waitKey) === idleWait) appControlIdleWaits.delete(waitKey);
            });
          return;
        }

        // browser-use discovery: backend Online and plugin/skill Exposure is a two-level state.
        // executor Return to the empty list, prohibited facade Fake by IAB available.
        if (request.method === orvletProtocolMethods.interactionBrowserList) {
          const parsed = orvletBrowserListParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid interaction/browserList params",
              data: parsed.error.flatten(),
            });
            return;
          }
          const executor = options?.browserControlExecutor;
          if (!executor) {
            void client.respond(request.id, { browsers: [] });
            return;
          }
          void executor
            .list(parsed.data)
            .then((browsers) => client.respond(request.id, { browsers }))
            .catch((error: unknown) => {
              void client.respondError(request.id, {
                code: -32603,
                message: error instanceof Error ? error.message : String(error),
              });
            });
          return;
        }

        // ReadSessionContext of a phone-local conversation from another one is refused (row 1706).
        if (request.method === orvletProtocolMethods.interactionPhoneControlReadable) {
          const parsed = orvletPhoneControlReadableParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, { code: -32602, message: "Invalid interaction/phoneControlReadable params" });
            return;
          }
          const readable = options?.phoneControlReadable;
          void (async () =>
            readable
              ? await readable(parsed.data, {
                  workspacePath: workspace.workspacePath,
                  ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
                })
              : true)()
            // A Host that cannot answer refuses the read rather than allowing it.
            .catch(() => false)
            .then((value) => client.respond(request.id, { readable: value }));
          return;
        }

        // PhoneControl (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706): the owning Local
        // Host checks the conversation's grant, re-reads the phone and dispatches one action.
        if (request.method === orvletProtocolMethods.interactionPhoneControlExecute) {
          const parsed = orvletPhoneControlExecuteParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid interaction/phoneControlExecute params",
              data: parsed.error.flatten(),
            });
            return;
          }
          const execute = options?.phoneControlExecute;
          void (async (): Promise<OrvletPhoneControlExecuteResult> =>
            execute
              ? await execute(parsed.data, {
                  workspacePath: workspace.workspacePath,
                  ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
                  ...(workspace.remoteSessionId ? { remoteSessionId: workspace.remoteSessionId } : {}),
                })
              : { ok: false, error: "Phone control is available only in the Orvlet desktop app on this Mac." })()
            .catch((error: unknown): OrvletPhoneControlExecuteResult => ({
              ok: false,
              error: (error instanceof Error ? error.message : String(error)).slice(0, 2_000),
            }))
            .then((result) => client.respond(request.id, result));
          return;
        }

        // browser-use: agent of agent.browsers.* by interaction/browserExecute Arrive here.
        // Pure RPC the mediator — transfer to main (WebContentsView+CDP)
        // after implementation respondResult, no emitSessionEvent,
        // Not to enter pending map (Difference from permission of UI to block the wording). executor Lack of province backend_unavailable.
        // Computer Use: validated here, gated by the user's setting, executed by Main's helper.
        if (request.method === orvletProtocolMethods.interactionComputerUseExecute) {
          const parsed = orvletComputerUseExecuteParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid interaction/computerUseExecute params",
              data: parsed.error.flatten(),
            });
            return;
          }
          void (async (): Promise<ComputerUseExecuteResult> => {
            // Per-action takeover (specs/takeover-audit.md): a Computer Use step waits while the
            // user holds control and resumes on the same request after handback.
            const takeover = options?.takeoverService;
            if (takeover && parsed.data.command.method !== "cancelRequest") {
              const taskKey = takeoverTaskKey(
                parsed.data.workspaceKey ?? resolveWorkspaceKey(workspace),
                parsed.data.sessionId,
              );
              await takeover.ensureLoaded(taskKey);
              const step = takeover.currentStep(taskKey) || takeover.beginStep(taskKey);
              const verdict = takeover.gateStep(taskKey, {
                tool: `computer_use.${parsed.data.command.method}`,
                step,
              });
              if (verdict.action === "held") {
                const outcome = await takeover.waitForHandback(taskKey);
                if (outcome === "timeout") {
                  return {
                    ok: false,
                    error: { code: "takeover_held", message: "You have control; the Computer Use step was not run." },
                    allowedApps: [],
                    readOnlyApps: [],
                    deniedApps: [],
                  };
                }
              }
            }
            const policy = (await options?.resolveComputerUsePolicy?.()) ?? {
              enabled: false,
              allowedApps: [],
              readOnlyApps: [],
              deniedApps: [],
            };
            const executor = options?.computerUseExecutor;
            const remote = Boolean(parsed.data.remoteSessionId ?? workspace.remoteSessionId);
            if (!executor || remote) {
              return {
                ok: false,
                error: { code: "not_supported", message: "Computer Use is only available for local workspaces in the desktop app." },
                allowedApps: policy.allowedApps,
                readOnlyApps: policy.readOnlyApps,
                deniedApps: policy.deniedApps ?? [],
              };
            }
            if (!policy.enabled && parsed.data.command.method !== "cancelRequest") {
              return {
                ok: false,
                error: { code: "disabled", message: "Computer Use is turned off in Settings > Computer Use." },
                allowedApps: policy.allowedApps,
                readOnlyApps: policy.readOnlyApps,
                deniedApps: policy.deniedApps ?? [],
              };
            }
            const result = await executor.execute({
              requestId: parsed.data.requestId,
              sessionId: parsed.data.sessionId,
              ...(parsed.data.turnId ? { turnId: parsed.data.turnId } : {}),
              workspaceKey: parsed.data.workspaceKey ?? resolveWorkspaceKey(workspace),
              workspacePath: parsed.data.workspacePath ?? workspace.workspacePath,
              ...((parsed.data.workspaceIdentity ?? workspace.workspaceIdentity)
                ? { workspaceIdentity: parsed.data.workspaceIdentity ?? workspace.workspaceIdentity }
                : {}),
              readOnlyApps: policy.readOnlyApps,
              deniedApps: policy.deniedApps ?? [],
              command: parsed.data.command,
            });
            return { ...result, allowedApps: policy.allowedApps, readOnlyApps: policy.readOnlyApps, deniedApps: policy.deniedApps ?? [] };
          })()
            .catch(
              (error: unknown): ComputerUseExecuteResult => ({
                ok: false,
                error: { code: "internal", message: error instanceof Error ? error.message : String(error) },
              }),
            )
            .then((result) => client.respond(request.id, result));
          return;
        }

        if (request.method === orvletProtocolMethods.interactionBrowserExecute) {
          const parsed = orvletBrowserExecuteParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            void client.respondError(request.id, {
              code: -32602,
              message: "Invalid interaction/browserExecute params",
              data: parsed.error.flatten(),
            });
            return;
          }
          const executor = options?.browserControlExecutor;
          if (!executor) {
            void client.respond(request.id, {
              ok: false,
              error: {
                code: "backend_unavailable",
                message: "browser control not available",
              },
              elapsedMs: 0,
            });
            return;
          }
          // Per-action takeover (specs/takeover-audit.md, "Ownership and interface"): every
          // browser step passes the Host gate before attention admission. While the user holds
          // control the step waits here and runs only after handback, on the same request.
          const takeover = options?.takeoverService;
          if (takeover) {
            const taskKey = takeoverTaskKey(
              parsed.data.workspaceKey ?? resolveWorkspaceKey(workspace),
              parsed.data.sessionId,
            );
            await takeover.ensureLoaded(taskKey);
            const step = takeover.currentStep(taskKey) || takeover.beginStep(taskKey);
            const verdict = takeover.gateStep(taskKey, {
              tool: `browser.${parsed.data.command.method}`,
              step,
            });
            if (verdict.action === "held") {
              const outcome = await takeover.waitForHandback(taskKey);
              if (outcome === "timeout") {
                void client.respond(request.id, {
                  ok: false,
                  error: {
                    code: "takeover_held",
                    message: "You have control; the browser step was not run.",
                  },
                  elapsedMs: 0,
                });
                return;
              }
            }
          }
          // Attention supervision (specs/browser-use.md, "Attention supervision (row 1531")):
          // ordinary approvals and CommandInbox ordering already ran before this RPC; attention
          // admission runs last and can only hold an approved sensitive step, never approve one.
          const attentionOwner = options?.browserAttentionOwner;
          const attentionScopeInput = {
            workspaceKey: parsed.data.workspaceKey ?? resolveWorkspaceKey(workspace),
            ...((parsed.data.workspaceIdentity ?? workspace.workspaceIdentity)
              ? { workspaceIdentity: parsed.data.workspaceIdentity ?? workspace.workspaceIdentity }
              : {}),
            ...(parsed.data.remoteSessionId ? { remoteSessionId: parsed.data.remoteSessionId } : {}),
            sessionId: parsed.data.sessionId,
          };
          const attentionTarget = {
            ...("tabId" in parsed.data.command &&
            typeof parsed.data.command.tabId === "string" &&
            parsed.data.command.tabId.length > 0
              ? { tabId: parsed.data.command.tabId }
              : {}),
            ...(parsed.data.turnId ? { runId: parsed.data.turnId } : {}),
            ...((parsed.data.workspaceIdentity ?? workspace.workspaceIdentity)
              ? { workspaceIdentity: parsed.data.workspaceIdentity ?? workspace.workspaceIdentity }
              : {}),
            ...(parsed.data.remoteSessionId ? { remoteSessionId: parsed.data.remoteSessionId } : {}),
          };
          if (parsed.data.command.method === "turnEnded") {
            // A run that ended pauses its supervised session until the user resumes.
            attentionOwner?.noteRunEnded(
              attentionScopeInput,
              parsed.data.command.turnId ?? parsed.data.turnId,
            );
          }
          if (parsed.data.command.method === "cancelRequest") {
            // A cancelled step settles without an effect; held steps never dispatched.
            attentionOwner?.settle(attentionScopeInput, attentionTarget, { ok: false });
          }
          const attentionAdmission =
            attentionOwner && parsed.data.command.method !== "turnEnded"
              ? attentionOwner.admit(
                  {
                    ...attentionScopeInput,
                    ...(parsed.data.workspacePath ?? workspace.workspacePath
                      ? { workspacePath: parsed.data.workspacePath ?? workspace.workspacePath }
                      : {}),
                    command: parsed.data.command,
                    ...(parsed.data.browserId ? { browserId: parsed.data.browserId } : {}),
                  },
                  attentionTarget,
                )
              : undefined;
          if (attentionAdmission?.held) {
            void client.respond(request.id, attentionAdmission.result);
            return;
          }
          void executor
            .execute({
              requestId: parsed.data.requestId,
              ...(parsed.data.browserId ? { browserId: parsed.data.browserId } : {}),
              ...(parsed.data.browserGeneration !== undefined
                ? { browserGeneration: parsed.data.browserGeneration }
                : {}),
              sessionId: parsed.data.sessionId,
              ...(parsed.data.turnId ? { turnId: parsed.data.turnId } : {}),
              workspaceKey: parsed.data.workspaceKey ?? resolveWorkspaceKey(workspace),
              workspacePath: parsed.data.workspacePath ?? workspace.workspacePath,
              ...((parsed.data.workspaceIdentity ?? workspace.workspaceIdentity)
                ? {
                    workspaceIdentity: parsed.data.workspaceIdentity ?? workspace.workspaceIdentity,
                  }
                : {}),
              ...(parsed.data.remoteSessionId
                ? { remoteSessionId: parsed.data.remoteSessionId }
                : {}),
              clientMode: parsed.data.clientMode ?? "desktop-continuous",
              sessionContext: parsed.data.sessionContext ?? "live",
              command: parsed.data.command,
              // Relayed as is; Main decides whether it matches a held account step.
              ...(parsed.data.accountActionApproval
                ? { accountActionApproval: parsed.data.accountActionApproval }
                : {}),
              // The validated attention lease of an enrolled supervised session; Main rechecks
              // it at actuation, so a delayed step cannot land on a replacement page.
              ...(attentionAdmission && !attentionAdmission.held && attentionAdmission.lease
                ? { attentionLease: attentionAdmission.lease }
                : {}),
            })
            .then((result) => {
              if (attentionOwner && attentionAdmission && !attentionAdmission.held) {
                // A stale refusal at actuation pauses on "page-changed"; a good step advances
                // the lease to the document it established; anything else only ends in-flight.
                const error = (result as { error?: { code?: string } }).error;
                attentionOwner.settle(attentionScopeInput, attentionTarget, {
                  ok: result.ok === true,
                  ...(error?.code === "attention_resume_stale" ? { stale: true } : {}),
                });
              }
              client.respond(request.id, result);
            })
            .catch((error: unknown) => {
              if (attentionOwner && attentionAdmission && !attentionAdmission.held) {
                attentionOwner.settle(attentionScopeInput, attentionTarget, { ok: false });
              }
              void client.respond(request.id, {
                ok: false,
                error: {
                  code: "execution_error",
                  message: error instanceof Error ? error.message : String(error),
                },
                elapsedMs: 0,
              });
            });
          return;
        }

        if (isAutomationProtocolRequest(request)) {
          void handleAutomationProtocolRequest(request, {
            client,
            workspace,
            automationService,
            taskIndexRepo: automationTaskIndexRepo,
            resolveFieldSupport: resolveAutomationFieldSupport,
          }).catch((error: unknown) => {
            logger.debug(undefined, "Automation request response failed", {
              error: error instanceof Error ? error.message : String(error),
              method: request.method,
            });
          });
          return;
        }

        void client.respondError(request.id, {
          code: -32601,
          message: `Unsupported Orvlet Protocol request: ${request.method}`,
        });
      }),
      client.onClose(() => {
        cancelAppControlIdleWaits();
        invalidateWorkspaceClient(resolveWorkspaceKey(workspace), client);
      }),
    ];
    clientDisposables.set(client, disposables);
  }

  function rememberSessionTrace(
    target: OrvletAgentSessionTarget,
    snapshot: OrvletSessionStateSnapshot,
  ): TraceId | undefined {
    const traceId = snapshot.session.traceId as TraceId | undefined;
    if (traceId) {
      sessionTraceIdBySessionKey.set(sessionEventKey(target), traceId);
    }
    return traceId;
  }

  function getSessionTraceId(target: OrvletAgentSessionTarget): TraceId | undefined {
    return sessionTraceIdBySessionKey.get(sessionEventKey(target));
  }

  function createProviderNotReadyError(params: {
    snapshot?: OrvletAgentProviderReadinessSnapshot;
    workspace: OrvletAgentWorkspaceTarget;
  }): Error & {
    code: typeof ORVLET_AGENT_PROVIDER_NOT_READY_CODE;
    data: {
      providerCount: number;
      reason: typeof ORVLET_AGENT_PROVIDER_NOT_READY_REASON;
      revision: string | null;
      workspaceKey: string;
      workspacePath: string;
    };
  } {
    const workspaceKey = resolveWorkspaceKey(params.workspace);
    const error = new Error("There are currently no available model suppliers and models, log in or configure first API Key. ") as Error & {
      code: typeof ORVLET_AGENT_PROVIDER_NOT_READY_CODE;
      data: {
        providerCount: number;
        reason: typeof ORVLET_AGENT_PROVIDER_NOT_READY_REASON;
        revision: string | null;
        workspaceKey: string;
        workspacePath: string;
      };
    };
    error.code = ORVLET_AGENT_PROVIDER_NOT_READY_CODE;
    error.data = {
      providerCount: params.snapshot?.providerCount ?? 0,
      reason: ORVLET_AGENT_PROVIDER_NOT_READY_REASON,
      revision: params.snapshot?.revision ?? null,
      workspaceKey,
      workspacePath: params.workspace.workspacePath,
    };
    return error;
  }

  function isProviderNotReadyError(
    error: unknown,
  ): error is Error & { code: typeof ORVLET_AGENT_PROVIDER_NOT_READY_CODE } {
    return (
      error instanceof Error &&
      (error as { code?: unknown }).code === ORVLET_AGENT_PROVIDER_NOT_READY_CODE
    );
  }

  async function resolveStartupReadiness(): Promise<
    OrvletAgentProviderReadinessSnapshot | undefined
  > {
    if (modelSelectionReadinessSource) {
      return createProviderReadinessSnapshotFromSelectionView(
        await modelSelectionReadinessSource.getView(),
      );
    }
    return undefined;
  }

  /**
   * Validates whether an active workspace client entry can be reused.
   * If the client is already disposed, cleans up stale entries and returns false
   * so callers know to spawn a new process or fail gracefully.
   */
  function isReusableActiveClientEntry(
    params: OrvletAgentWorkspaceTarget,
    active: ActiveWorkspaceClient | undefined,
  ): boolean {
    if (!active) {
      return false;
    }
    if (!active.client.isDisposed) {
      return true;
    }
    const workspaceKey = resolveWorkspaceKey(params);
    activeClientsByWorkspaceKey.delete(workspaceKey);
    interactionPreferenceSyncByWorkspaceKey.delete(workspaceKey);
    logger.warn(undefined, "Recycled Orvlet Protocol client already disposed, clean up stale entry", {
      workspaceKey,
      workspacePath: params.workspacePath,
    });
    return false;
  }

  async function getOrStartReadOnlyClient(
    params: OrvletAgentWorkspaceTarget,
  ): Promise<ActiveWorkspaceClient> {
    const workspaceKey = resolveWorkspaceKey(params);
    const active = activeClientsByWorkspaceKey.get(workspaceKey);
    if (active && isReusableActiveClientEntry(params, active)) {
      active.workspace = params;
      await active.interactionPreferencesReady;
      return active;
    }

    const client = await processManager.getClient(params);
    wireClient(client, params);

    // processManager It will be workspaceKey Combined with Starting single-flight. await During the time, another
    // read/write The route is registered the same client, Must be reused entry, You can’t take up the upgraded writing ability false.
    const concurrent = activeClientsByWorkspaceKey.get(workspaceKey);
    if (concurrent && isReusableActiveClientEntry(params, concurrent)) {
      concurrent.workspace = params;
      await concurrent.interactionPreferencesReady;
      return concurrent;
    }

    const entry: ActiveWorkspaceClient = {
      client,
      modelExecutionEnabled: false,
      workspace: params,
    };
    activeClientsByWorkspaceKey.set(workspaceKey, entry);
    const interactionPreferencesReady = (async () => {
      let appliedSnapshot: OrvletAgentAppRuntimePreferences | undefined;
      while (latestAppRuntimePreferences && latestAppRuntimePreferences !== appliedSnapshot) {
        const snapshot = latestAppRuntimePreferences;
        await enqueueInteractionPreferenceSync({
          client,
          preferences: { ...snapshot },
          workspace: params,
        });
        appliedSnapshot = snapshot;
      }
    })();
    // Dynamic work flow grid door prohibited: with Off-Peak the same
    // The model workspace Facts, allowing any session Sync before work CLI, v4 Cold recovery also has the tool side.
    // No requests are made when closing ( CLI The lack of province false, to the old CLI/Testing false client zero disruption).
    const dynamicWorkflowPolicyReady = (async () => {
      if (!(await resolveDynamicWorkflowGate())) return;
      await syncDynamicWorkflowPolicy(client, params, workspaceKey, true);
    })();
    entry.interactionPreferencesReady = Promise.all([
      interactionPreferencesReady,
      dynamicWorkflowPolicyReady,
    ]).then(() => undefined);
    try {
      // Rebuild or restart runtime allowing any session Pre-work cache tracking; new switch during synchronization
      // will be because entry Registered and entered the same workspace The line line, will not lose the order of submission.
      await entry.interactionPreferencesReady;
    } catch (error) {
      if (activeClientsByWorkspaceKey.get(workspaceKey) === entry) {
        activeClientsByWorkspaceKey.delete(workspaceKey);
      }
      throw error;
    } finally {
      delete entry.interactionPreferencesReady;
    }
    logger.info(undefined, "Start for read-only session Orvlet agent", {
      workspaceKey,
      workspacePath: params.workspacePath,
    });
    return entry;
  }

  async function getClient(params: OrvletAgentWorkspaceTarget) {
    const workspaceKey = resolveWorkspaceKey(params);
    const active = activeClientsByWorkspaceKey.get(workspaceKey);
    if (active?.modelExecutionEnabled && isReusableActiveClientEntry(params, active)) {
      active.workspace = params;
      return active.client;
    }

    const waiting = waitingWorkspaceStartups.get(workspaceKey) ?? {
      cancelled: false,
      workspace: params,
    };
    waiting.workspace = params;
    waitingWorkspaceStartups.set(workspaceKey, waiting);

    const readinessSnapshot = await resolveStartupReadiness();
    // readiness Read the possibility and workspace release the mistake; release delete waiting identity after that,
    // previous continuation No new process can be created. the future reopen the same path will get new identity, Do not hurt each other.
    if (waiting.cancelled || waitingWorkspaceStartups.get(workspaceKey) !== waiting) {
      throw createRuntimeUnavailableError(params);
    }
    const readiness = readinessSnapshot?.readiness;
    if (!readinessSnapshot || !readiness?.ready) {
      const revision = readinessSnapshot?.revision ?? "missing";
      if (waiting.lastLoggedRevision !== revision) {
        waiting.lastLoggedRevision = revision;
        logger.info(
          undefined,
          active
            ? "provider/model Not yet ready, Orvlet agent Keep read-only"
            : "provider/model Not yet ready, Orvlet agent Stay unstarted",
          {
            providerCount: readinessSnapshot?.providerCount ?? 0,
            revision: readinessSnapshot?.revision ?? null,
            workspaceKey,
            workspacePath: params.workspacePath,
          },
        );
      }
      throw createProviderNotReadyError({ snapshot: readinessSnapshot, workspace: params });
    }

    const entry = await getOrStartReadOnlyClient(params);
    if (waiting.cancelled) {
      throw createRuntimeUnavailableError(params);
    }
    entry.modelExecutionEnabled = true;
    processManager.markReady(params, entry.client);
    entry.workspace = params;
    waitingWorkspaceStartups.delete(workspaceKey);
    logger.info(undefined, "provider/model Ready to allow Orvlet agent Model implementation", {
      modelId: readiness.modelId,
      providerId: readiness.providerId,
      revision: readinessSnapshot.revision,
      workspaceKey,
      workspacePath: params.workspacePath,
    });
    return entry.client;
  }

  async function getReadOnlyClient(
    params: OrvletAgentWorkspaceTarget,
    runtimePolicy: "start-if-needed" | "existing-only" = "start-if-needed",
  ) {
    if (runtimePolicy === "existing-only") {
      const workspaceKey = resolveWorkspaceKey(params);
      const active = activeClientsByWorkspaceKey.get(workspaceKey);
      // Reject disposed or stale entries in the observer path; treat cleaned up entries as inactive.
      // No new processes are to be triggered by the observer existing-only The word).
      if (active && isReusableActiveClientEntry(params, active)) {
        active.workspace = params;
        return active.client;
      }
      // runtime available Maybe before the initial start await continuation This is permitted here
      // process manager has been registered client Increased to service active entry, Never create a new process.
      const existingClient = processManager.getExistingClient(params);
      if (!existingClient) {
        throw createRuntimeUnavailableError(params);
      }
      wireClient(existingClient, params);
      activeClientsByWorkspaceKey.set(workspaceKey, {
        client: existingClient,
        modelExecutionEnabled: false,
        workspace: params,
      });
      return existingClient;
    }
    return (await getOrStartReadOnlyClient(params)).client;
  }

  async function getPluginManagementClient(): Promise<OrvletProtocolClient> {
    const workspace = { workspacePath: ensurePluginManagementWorkspacePath() };
    const client = await pluginProcessManager.getClient(workspace);
    wireClient(client, workspace);
    return client;
  }

  // Selects an execution carrier for global saved workflows:
  // When scope is "global" without an explicit workspace, selects an active local runtime
  // or falls back to the management workspace.
  // Remote runtimes (SSH/WSL identity or remoteSessionId) are never selected as carriers for global workflows.
  function isLocalActiveWorkspaceClient(workspace: OrvletAgentWorkspaceTarget): boolean {
    return (
      !workspace.remoteSessionId &&
      !(workspace.workspaceIdentity && isRemoteWorkspaceIdentity(workspace.workspaceIdentity))
    );
  }

  async function resolveGlobalSavedWorkflowCarrier(): Promise<{
    client: OrvletProtocolClient;
    workspace: OrvletWorkspaceRef;
  }> {
    for (const active of activeClientsByWorkspaceKey.values()) {
      if (!isLocalActiveWorkspaceClient(active.workspace)) {
        continue;
      }
      // disposed / stale entry The cleaning and getReadOnlyClient(existing-only) of consensus:
      // isReusableActiveClientEntry Remove the recycled entry, Then we jump through it and continue to look for it.
      if (!isReusableActiveClientEntry(active.workspace, active)) {
        continue;
      }
      return { client: active.client, workspace: buildWorkspaceRef(active.workspace) };
    }
    const managementWorkspace = { workspacePath: ensurePluginManagementWorkspacePath() };
    const client = await getPluginManagementClient();
    return { client, workspace: buildWorkspaceRef(managementWorkspace) };
  }

  // Five of workflows/* Method of carrying: with workspace direct contact (project archive, or GUI The project group says scope of the action,
  // Only give `scope:"global"` Time to give services Selected aircraft carriers.
  async function resolveSavedWorkflowCarrier(
    params: OrvletAgentSavedWorkflowTarget,
  ): Promise<{ client: OrvletProtocolClient; workspace: OrvletWorkspaceRef }> {
    if (savedWorkflowTargetHasWorkspace(params)) {
      return { client: await getReadOnlyClient(params), workspace: buildWorkspaceRef(params) };
    }
    return resolveGlobalSavedWorkflowCarrier();
  }

  // mcp/list Special: with the plugin management command isolation process, see mcpStatusProcessManager The explanation.
  async function getMcpStatusClient(): Promise<OrvletProtocolClient> {
    const workspace = { workspacePath: ensurePluginManagementWorkspacePath() };
    const client = await mcpStatusProcessManager.getClient(workspace);
    wireClient(client, workspace);
    return client;
  }

  function disposeLocalState(): void {
    modelSelectionSubscription?.dispose();
    modelSelectionSubscription = undefined;
    memoryDiagnostics.dispose();
    for (const emitter of sessionEmitters.values()) {
      emitter.dispose();
    }
    sessionEmitters.clear();
    sessionRuntimePreferencesRequestEmitter.dispose();
    for (const emitter of conversationFrameEmitters.values()) {
      emitter.dispose();
    }
    conversationFrameEmitters.clear();
    for (const emitter of workspaceConfigFrameEmitters.values()) {
      emitter.dispose();
    }
    workspaceConfigFrameEmitters.clear();
    for (const emitter of sessionsIndexFrameEmitters.values()) {
      emitter.dispose();
    }
    sessionsIndexFrameEmitters.clear();
    sessionEventSequenceStates.clear();
    pendingPermissions.clear();
    pendingUserInputs.clear();
    pendingProviderRuntimeHeaders.clear();
    for (const pending of pendingSessionRuntimePreferences.values()) {
      clearTimeout(pending.timeout);
    }
    pendingSessionRuntimePreferences.clear();
    for (const pending of pendingMcpAppPageToolInvokes.values()) {
      clearTimeout(pending.timeout);
    }
    pendingMcpAppPageToolInvokes.clear();
    mcpAppPageToolInvokeEmitter.dispose();
    dynamicWorkflowConfigSubscription?.();
    activeClientsByWorkspaceKey.clear();
    cancelAllWaitingWorkspaceStartups();
    interactionPreferenceSyncByWorkspaceKey.clear();
    clearV4SubscriptionRoutes();
    v4RouteRuntimeRestartDisposable.dispose();
    runtimeLifecycleDisposable.dispose();
  }

  /**
   * Dynamic work flowing gray door: Host Judgment and in the
   * The process is fixed.Three reasons:
   *   1. The same judgment at the same time workspace/updateDynamicWorkflowPolicy and session flag, Both will not
   *      appeared"Strategy is open, create Speak about Closing"The breaking;
   *   2. Judgment falls client you can’t wait for the remote every session
   *      on the ready path — 3.12.2 he has returned once;
   *   3. Read about failure fail-closed Not to try again, and avoid off-line create The last request is overtime;
   *      The server turn the gray as designed in the next Host The process is in effect ( provider The other side 1h Photo and forceRefresh).
   */
  async function syncDynamicWorkflowPolicy(
    client: OrvletProtocolClient,
    workspace: OrvletAgentWorkspaceTarget,
    workspaceKey: string,
    enabled: boolean,
  ): Promise<void> {
    try {
      await client.request(
        orvletProtocolMethods.workspaceUpdateDynamicWorkflowPolicy,
        { workspace: buildWorkspaceRef(workspace), enabled },
        orvletWorkspaceUpdateDynamicWorkflowPolicyResultSchema,
      );
    } catch (error) {
      // -32601 is an agent without the policy request: it keeps its default (disabled). Other
      // errors are logged and do not stop the client.
      if (!isProtocolMethodNotFoundError(error)) {
        logger.warn(undefined, "Dynamic workflow policy sync failed; the agent keeps its previous policy", {
          workspaceKey,
          enabled,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** The setting changed: drop the cached gate and send the new policy to every running agent. */
  async function refreshDynamicWorkflowPolicy(): Promise<void> {
    dynamicWorkflowGate = undefined;
    const enabled = await resolveDynamicWorkflowGate();
    await Promise.all(
      [...activeClientsByWorkspaceKey.entries()].map(([workspaceKey, entry]) =>
        syncDynamicWorkflowPolicy(entry.client, entry.workspace, workspaceKey, enabled),
      ),
    );
  }

  function resolveDynamicWorkflowGate(): Promise<boolean> {
    const resolve = options?.resolveDynamicWorkflowClientConfig;
    if (!resolve) return Promise.resolve(false);
    dynamicWorkflowGate ??= (async () => {
      try {
        return (await resolve())?.enabled === true;
      } catch (error) {
        logger.warn(undefined, "Dynamic workflow grid read failure, according to closed processing", {
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    })();
    return dynamicWorkflowGate;
  }

  async function buildConversationCommandEnvelope(
    params: OrvletAgentConversationCommandParams,
  ): Promise<CommandEnvelope> {
    const envelope = params.envelope;
    if (envelope.type === "createSession") {
      // V4 createSession surrounded legacy session/create Parameters of structure, tools flag must be in
      // Injection of the cover; door prohibited false Not to write fields (the lack of fail-closed, and legacy of consensus).
      const dynamicWorkflowEnabled = await resolveDynamicWorkflowGate();
      const payload = commandPayloadSchemas.createSession.parse(envelope.payload);
      // Inherited MCP servers (specs/config-inheritance.md): resolved by this Host for its workspace.
      const inheritedMcpServers = options?.resolveInheritedMcpServers
        ? await options.resolveInheritedMcpServers(
            params,
            (payload.mcpServers ?? []).map((server) => server.name),
          )
        : [];
      if (!dynamicWorkflowEnabled && inheritedMcpServers.length === 0) return envelope;
      return {
        ...envelope,
        payload: {
          ...payload,
          // Dynamic work flow: V4 createSession is the actual creation path for the new desktop session with nine tools for inopportunity
          // Never to register.
          ...(dynamicWorkflowEnabled ? { dynamicWorkflowEnabled: true } : {}),
          ...(inheritedMcpServers.length > 0 ? { inheritedMcpServers } : {}),
        },
      };
    }
    if (envelope.type !== "sendText" && envelope.type !== "sendDesignImplementation") return envelope;

    const payload = commandPayloadSchemas[envelope.type as "sendText" | "sendDesignImplementation"].parse(envelope.payload);
    // Read Persistence cronAutomationId You can’t consider the entire connection session permanent automation
    // The user’s follow-up input is also lost CronUpdate/CronDelete. Only the wheel payload;
    // automation runId omitted in transmission payload Compatibility Identification CLI of resolveTurnAutomationId to the bottom.
    if (payload.automationId) {
      // desktop continuous of automation The shipping does not necessarily pass task adapter; In the contract coverage
      // denylist, There is no strategy to cover the callers.
      return {
        ...envelope,
        payload: {
          ...payload,
          toolDisallowlist: mergeAutomationMutationToolDenylist(payload.toolDisallowlist ?? []),
        },
      };
    }
    return envelope;
  }

  /** Operations a caller named, so a cancel before the request is sent ends it (see cancelWorkspaceText). */
  const workspaceTextOperations = new Map<string, { cancelled: boolean }>();
  const earlyWorkspaceTextCancels = new Map<string, number>();
  const EARLY_WORKSPACE_TEXT_CANCEL_MS = 5 * 60_000;
  const rememberEarlyWorkspaceTextCancel = (operationId: string): void => {
    const now = Date.now();
    for (const [id, expiresAt] of earlyWorkspaceTextCancels) if (expiresAt <= now) earlyWorkspaceTextCancels.delete(id);
    if (earlyWorkspaceTextCancels.size >= 256) earlyWorkspaceTextCancels.delete(earlyWorkspaceTextCancels.keys().next().value!);
    earlyWorkspaceTextCancels.set(operationId, now + EARLY_WORKSPACE_TEXT_CANCEL_MS);
  };
  const registerWorkspaceTextOperation = (operationId: string): { cancelled: boolean } => {
    const expiresAt = earlyWorkspaceTextCancels.get(operationId);
    earlyWorkspaceTextCancels.delete(operationId);
    const operation = { cancelled: expiresAt !== undefined && expiresAt > Date.now() };
    workspaceTextOperations.set(operationId, operation);
    return operation;
  };
  const workspaceTextCancelled = (): DOMException => new DOMException("Workspace model request cancelled", "AbortError");

  async function generateRegisteredWorkspaceText(
    params: OrvletAgentGenerateWorkspaceTextParams,
    callerOperation: { cancelled: boolean } | undefined,
  ) {
    if (callerOperation?.cancelled) throw workspaceTextCancelled();
    const purpose = resolveTextGeneratorPurposeForQuerySource(params.querySource);
    if (purpose && options?.textGeneratorService && !params.tools?.length && !params.streamDeltas) {
      const generated = await options.textGeneratorService.tryGenerateForPurpose(
        purpose,
        buildTextGeneratorRequestFromWorkspaceParams({
          prompt: params.prompt,
          messages: params.messages,
          maxOutputTokens: params.maxOutputTokens,
          signal: params.signal,
        }),
      );
      if (callerOperation?.cancelled) throw workspaceTextCancelled();
      if (generated) {
        return {
          text: generated.text,
          selection: {
            providerId: params.selection.providerId || generated.providerKind,
            modelId: generated.model || params.selection.modelId,
            ...(params.selection.options ? { options: params.selection.options } : {}),
          },
          finishReason: "stop" as const,
          ...(generated.usage?.inputTokens !== undefined || generated.usage?.outputTokens !== undefined
            ? {
                usage: {
                  inputTokens: generated.usage.inputTokens ?? 0,
                  outputTokens: generated.usage.outputTokens ?? 0,
                  totalTokens: (generated.usage.inputTokens ?? 0) + (generated.usage.outputTokens ?? 0),
                },
              }
            : {}),
        };
      }
    }
    const client = await getClient(params);
    // Worker Read yourself Orvlet Built-in / Personal Config; Host Assure the status of the account formed only before execution
    // Account Config Overlay Synchronized, avoiding the new process first created according to the old package state Model.
    await ensureAccountProviderConfigSynced({
      client,
      reason: "workspace_generate_text",
      workspace: params,
    });
    if (callerOperation?.cancelled) throw workspaceTextCancelled();
    const operationId = params.operationId ?? (params.signal ? randomUUID() : undefined);
    const cancel = () => {
      if (!operationId) return;
      void client
        .request(
          orvletProtocolMethods.workspaceCancelGenerateText,
          { operationId },
          orvletWorkspaceCancelGenerateTextResultSchema,
          { timeoutMs: 5_000 },
        )
        .catch((error: unknown) => {
          // cancellation is best-effort control-plane operation; its failure must not replace the caller's original AbortError;
          // Retain debug traces to distinguish local timeout cancellations from CLI cancellations.
          logger.debug(undefined, "workspace Model request to cancel notification failure", {
            operationId,
            workspaceKey: resolveWorkspaceKey(params),
            error: error instanceof Error ? error.message : String(error),
          });
        });
    };
    params.signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await client.request(
        orvletProtocolMethods.workspaceGenerateText,
        {
          workspace: buildWorkspaceRef(params),
          selection: params.selection,
          ...(params.prompt ? { prompt: params.prompt } : {}),
          ...(params.messages ? { messages: params.messages } : {}),
          ...(params.tools ? { tools: params.tools } : {}),
          querySource: params.querySource,
          ...(params.maxOutputTokens ? { maxOutputTokens: params.maxOutputTokens } : {}),
          ...(operationId ? { operationId } : {}),
          ...(params.streamDeltas && operationId ? { streamDeltas: true } : {}),
        },
        orvletWorkspaceGenerateTextResultSchema,
        // not communicated timeoutMs time agreement client default 3 The minute is right thinking Long model request
        // First of all, the caller himself deadline Encouraged and being onRequestTimeout The wrong judgment stale The killing process.
        // Appearance is clear requestTimeoutMs (by itself deadline + When it is removed, it is removed.
        {
          signal: params.signal,
          ...(params.requestTimeoutMs ? { timeoutMs: params.requestTimeoutMs } : {}),
        },
      );
    } finally {
      params.signal?.removeEventListener("abort", cancel);
    }
  }

  const TRANSCRIPT_EXPORT_PAGE = 500;
  const TRANSCRIPT_EXPORT_MAX_PAGES = 400;
  const service: IOrvletAgentService & { disposeAllAndWait(): Promise<void> } = {
    async moveSessionWorkspace(params) {
      const client = await getReadOnlyClient(params);
      return client.request(orvletProtocolMethods.sessionMoveWorkspace, params.move, taskWorkspaceMoveResultSchema);
    },
    async prepareStorage(params) {
      const client = await processManager.getClient(params);
      wireClient(client, params);
      await client.storageStartup.wait();
    },
    async getStorageStartupState(params) {
      return processManager.getStorageStartupState(params);
    },
    onDynamicStorageStartupState(params) {
      const workspaceKey = resolveWorkspaceKey(params);
      return (listener) =>
        processManager.onStorageStartupChanged((event) => {
          if (event.workspaceKey === workspaceKey) listener(event.snapshot);
        });
    },
    async getAgentRuntimeStartBlock(params) {
      return processManager.getStartBlock(params);
    },
    onDynamicAgentRuntimeStartBlock(params) {
      const workspaceKey = resolveWorkspaceKey(params);
      return (listener) =>
        processManager.onStartBlockChanged((event) => {
          if (event.workspaceKey === workspaceKey) listener(event.block);
        });
    },
    async retryAgentRuntimeStart(params) {
      // "Try again" (specs/process-lifecycle.md): every lane of this workspace may start again, and the
      // chat runtime is started now so the user sees the result.
      processManager.resetStartBlock(params);
      pluginProcessManager.resetStartBlock(params);
      mcpStatusProcessManager.resetStartBlock(params);
      await getOrStartReadOnlyClient(params);
    },
    async initialize(params: OrvletAgentWorkspaceTarget): Promise<OrvletAgentInitializeResult> {
      const workspaceKey = resolveWorkspaceKey(params);
      const startedAt = Date.now();
      logger.info(undefined, "Start the initial Orvlet agent", {
        workspaceKey,
        workspacePath: params.workspacePath,
      });
      try {
        const client = await getClient(params);
        logger.info(undefined, "Orvlet agent Initiation is completed", {
          durationMs: Date.now() - startedAt,
          transportKind: client.transportKind === "websocket" ? "websocket" : "stdio",
          workspaceKey,
          workspacePath: params.workspacePath,
        });
        return {
          available: true,
          workspaceKey,
          protocolName: ORVLET_PROTOCOL_NAME,
          protocolVersion: ORVLET_PROTOCOL_VERSION,
          transportKind: client.transportKind === "websocket" ? "websocket" : "stdio",
        };
      } catch (error) {
        const providerNotReady = isProviderNotReadyError(error);
        logger[providerNotReady ? "info" : "warn"](
          undefined,
          providerNotReady ? "Orvlet agent Waiting provider/model Ready to" : "Orvlet agent Initial failure",
          {
            durationMs: Date.now() - startedAt,
            message: error instanceof Error ? error.message : String(error),
            workspaceKey,
            workspacePath: params.workspacePath,
          },
        );
        // initialize Now take over host Start the pre-heating task, but the first screen cannot be due to agent The lack is directly collapsing.
        // retain available=false As a result, the UI/The calling party goes along the existing recoverable error path.
        return {
          available: false,
          workspaceKey,
          protocolName: ORVLET_PROTOCOL_NAME,
          protocolVersion: ORVLET_PROTOCOL_VERSION,
          reason: error instanceof Error ? error.message : String(error),
          ...(providerNotReady ? { reasonCode: ORVLET_AGENT_PROVIDER_NOT_READY_REASON } : {}),
        };
      }
    },

    async syncAppRuntimePreferences(preferences: OrvletAgentAppRuntimePreferences): Promise<void> {
      const normalizedPreferences: OrvletAgentAppRuntimePreferences = {
        ...preferences,
        modelIoFullRetentionEnabled: preferences.modelIoFullRetentionEnabled === true,
        ...(preferences.autoCompactThresholdPercent === undefined
          ? {}
          : { autoCompactThresholdPercent: autoCompactThresholdPercentSchema.parse(preferences.autoCompactThresholdPercent) }),
        ...(preferences.autoCompactStrategy === undefined
          ? {}
          : { autoCompactStrategy: autoCompactStrategySchema.parse(preferences.autoCompactStrategy) }),
        ...(preferences.contextHandoffMaxChars === undefined
          ? {}
          : {
              contextHandoffMaxChars:
                preferences.contextHandoffMaxChars === null ? null : contextHandoffMaxCharsSchema.parse(preferences.contextHandoffMaxChars),
            }),
        ...(preferences.attachmentTokenBudget === undefined
          ? {}
          : {
              attachmentTokenBudget:
                preferences.attachmentTokenBudget === null
                  ? null
                  : attachmentTokenBudgetSchema.parse(preferences.attachmentTokenBudget),
            }),
      };
      latestAppRuntimePreferences = normalizedPreferences;
      const activeClients = [...activeClientsByWorkspaceKey.values()];
      await Promise.all(
        activeClients.map((entry) =>
          enqueueInteractionPreferenceSync({
            client: entry.client,
            preferences: { ...normalizedPreferences },
            workspace: entry.workspace,
          }),
        ),
      );
    },

    async getWorkspaceRuntimeIdentity(params: OrvletAgentWorkspaceTarget) {
      // The query runtime identity You can only observe the existing process, and you can’t dormant workspace Become a process of activity.
      await getReadOnlyClient(params, "existing-only");
      return await processManager.getRuntimeIdentity(params);
    },

    async createSession(params: OrvletAgentCreateSessionParams) {
      const startedAt = Date.now();
      params = await withInheritedMcpServers(await withResolvedMcpServers(params));
      // Explicit inert history import needs the existing storage owner, not model execution readiness.
      const client = params.importedHistory?.source === "taskBundle"
        ? await getReadOnlyClient(params)
        : await getClient(params);
      await ensureAccountProviderConfigSynced({
        client,
        reason: "session_create",
        workspace: params,
      });
      const sessionTraceId = params.sessionTraceId;
      logger.info(sessionTraceId, "Start the request Orvlet Protocol session/create", {
        hasInitialModel: params.model !== undefined,
        hasInitialThoughtLevel: params.thoughtLevel !== undefined,
        initialModel: formatModelSelectionForLog(params.model),
        mcpServerCount: getMcpServerCount(params),
        mcpServerNames: getMcpServerNames(params),
        persistence: params.persistence,
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      if (params.agentProfile !== undefined) await ensureAgentProfileSupport(client);
      // The gate is resolved in this process; the result is already awaited here and is not remote again.
      const dynamicWorkflowEnabled = await resolveDynamicWorkflowGate();
      try {
        const snapshot = await client.request(
          orvletProtocolMethods.sessionCreate,
          buildSessionCreateParams({ ...params, dynamicWorkflowEnabled }),
          orvletSessionStateSnapshotSchema,
          sessionTraceId ? { trace: { traceId: sessionTraceId } } : undefined,
        );
        rememberSessionTrace({ ...params, sessionId: snapshot.session.sessionId }, snapshot);
        logger.info(sessionTraceId, "Orvlet Protocol session/create complete", {
          durationMs: Date.now() - startedAt,
          messageCount: snapshot.messages.length,
          modelCurrent: formatModelSelectionForLog(snapshot.settings.model.current),
          mcpServerCount: getMcpServerCount(params),
          persistence: params.persistence,
          sessionId: snapshot.session.sessionId,
          snapshotTraceId: snapshot.session.traceId ?? null,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return snapshot;
      } catch (error) {
        const compatFields = params.scheduledTask || params.creationOperation ? [] : getSessionCreateCompatFields(error);
        if (compatFields.length === 0) {
          logger.warn(sessionTraceId, "Orvlet Protocol session/create failed", {
            durationMs: Date.now() - startedAt,
            message: error instanceof Error ? error.message : String(error),
            persistence: params.persistence,
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          });
          throw error;
        }
        logger.warn(sessionTraceId, "Orvlet Protocol session/create New Old Agreement Compatibility Re-Test", {
          compatFields,
          durationMs: Date.now() - startedAt,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        // host/UI Maybe a new version has been released session/create Optionalfield, but local packing,
        // Distant deployed or surviving old app-server Also used old strict schema. Only known
        // Optional field downgrade re-examination, avoid thoughtLevel/persistence The version fails to block the initial creation.
        const snapshot = await client.request(
          orvletProtocolMethods.sessionCreate,
          buildSessionCreateParams(
            { ...params, dynamicWorkflowEnabled },
            new Set(compatFields),
          ),
          orvletSessionStateSnapshotSchema,
          sessionTraceId ? { trace: { traceId: sessionTraceId } } : undefined,
        );
        rememberSessionTrace({ ...params, sessionId: snapshot.session.sessionId }, snapshot);
        if (!compatFields.includes("thoughtLevel") || !params.thoughtLevel) {
          logger.info(sessionTraceId, "Orvlet Protocol session/create Compatibility test completed", {
            durationMs: Date.now() - startedAt,
            sessionId: snapshot.session.sessionId,
            snapshotTraceId: snapshot.session.traceId ?? null,
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          });
          return snapshot;
        }
        // previous create schema not known thoughtLevel After the creation, the old agreement has been made
        // session/setThoughtLevel, Ensure the first round prompt The reasoning intensity of the user is still used in the toolbar.
        const snapshotWithThoughtLevel = await client.request(
          orvletProtocolMethods.sessionSetThoughtLevel,
          {
            sessionId: snapshot.session.sessionId,
            thoughtLevel: params.thoughtLevel,
            persistAsWorkspaceLastUsed: true,
          },
          orvletSessionStateSnapshotSchema,
          sessionTraceId ? { trace: { traceId: sessionTraceId } } : undefined,
        );
        rememberSessionTrace(
          { ...params, sessionId: snapshotWithThoughtLevel.session.sessionId },
          snapshotWithThoughtLevel,
        );
        logger.info(
          sessionTraceId,
          "Orvlet Protocol session/create Compatibility after re-testing thoughtLevel complete",
          {
            durationMs: Date.now() - startedAt,
            sessionId: snapshot.session.sessionId,
            snapshotTraceId: snapshotWithThoughtLevel.session.traceId ?? null,
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          },
        );
        return snapshotWithThoughtLevel;
      }
    },

    async resumeSession(params: OrvletAgentResumeSessionParams) {
      const startedAt = Date.now();
      params = await withInheritedMcpServers(await withResolvedMcpServers(params));
      const client = await getClient(params);
      await ensureAccountProviderConfigSynced({
        client,
        reason: "session_resume",
        workspace: params,
      });
      const cachedTraceId = getSessionTraceId(params);
      // Cold recovery follows the same host gate, otherwise the restored session loses its workflow tools.
      const dynamicWorkflowEnabled = await resolveDynamicWorkflowGate();
      logger.info(cachedTraceId, "Start the request Orvlet Protocol session/resume", {
        mcpServerCount: getMcpServerCount(params),
        mcpServerNames: getMcpServerNames(params),
        modelHint: params.model ?? null,
        sessionId: params.sessionId,
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      try {
        const snapshot = await client.request(
          orvletProtocolMethods.sessionResume,
          buildSessionResumeParams({ ...params, dynamicWorkflowEnabled }),
          orvletSessionStateSnapshotSchema,
        );
        const sessionTraceId = rememberSessionTrace(params, snapshot) ?? cachedTraceId;
        logger.info(sessionTraceId, "Orvlet Protocol session/resume complete", {
          durationMs: Date.now() - startedAt,
          messageCount: snapshot.messages.length,
          modelCurrent: formatModelSelectionForLog(snapshot.settings.model.current),
          mcpServerCount: getMcpServerCount(params),
          sessionId: params.sessionId,
          snapshotTraceId: snapshot.session.traceId ?? null,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return snapshot;
      } catch (error) {
        const compatFields = getSessionResumeCompatFields(error);
        if (compatFields.length === 0) {
          logger.warn(cachedTraceId, "Orvlet Protocol session/resume failed", {
            durationMs: Date.now() - startedAt,
            message: error instanceof Error ? error.message : String(error),
            sessionId: params.sessionId,
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          });
          throw error;
        }
        logger.warn(cachedTraceId, "Orvlet Protocol session/resume New Old Agreement Compatibility Re-Test", {
          compatFields,
          durationMs: Date.now() - startedAt,
          sessionId: params.sessionId,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        const snapshot = await client.request(
          orvletProtocolMethods.sessionResume,
          buildSessionResumeParams(
            { ...params, dynamicWorkflowEnabled },
            new Set(compatFields),
          ),
          orvletSessionStateSnapshotSchema,
        );
        const sessionTraceId = rememberSessionTrace(params, snapshot) ?? cachedTraceId;
        logger.info(sessionTraceId, "Orvlet Protocol session/resume Compatibility test completed", {
          durationMs: Date.now() - startedAt,
          sessionId: params.sessionId,
          snapshotTraceId: snapshot.session.traceId ?? null,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return snapshot;
      }
    },

    async listSessions(params: OrvletAgentListSessionsParams) {
      const client = await getReadOnlyClient(params, params.runtimePolicy);
      const result = await client.request(
        orvletProtocolMethods.sessionList,
        {
          workspace: buildWorkspaceRef(params),
          ...(params.traceId ? { traceId: params.traceId } : {}),
          ...(params.creationOperation ? { creationOperation: params.creationOperation } : {}),
          ...(params.refreshIndex ? { refreshIndex: true } : {}),
          includeArchived: params.includeArchived ?? false,
          limit: params.limit,
          ...(params.sessionIds ? { sessionIds: params.sessionIds } : {}),
        },
        orvletSessionListResultSchema,
      );
      for (const session of result.sessions) {
        if (session.traceId) {
          sessionTraceIdBySessionKey.set(
            sessionEventKey({ ...params, sessionId: session.sessionId }),
            session.traceId as TraceId,
          );
        }
      }
      return result.sessions;
    },

    async listSessionSubagents(params: OrvletAgentListSessionSubagentsParams) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.sessionSubagents,
        {
          sessionId: params.sessionId,
          endedCursor: params.endedCursor,
          endedLimit: params.endedLimit ?? 20,
        },
        orvletSessionSubagentsResultSchema,
      );
    },

    async getAppUsageStats(params: OrvletAgentAppUsageParams) {
      // usage The table is in general session The library; repeatedly connected workspace client You can get the full application data.
      const active = activeClientsByWorkspaceKey.values().next().value;
      if (!active) {
        throw new Error("no_active_workspace");
      }
      // usage/stats → v4/usage/stats (additive query, The facts are CLI usage store,
      // The old word consume zero, CLI previous case The old word is deleted).
      return active.client.request(
        V4_METHODS.usageStats,
        { range: params.range, timeZone: params.timeZone },
        v4UsageStatsResultSchema,
      );
    },

    async getTaskTokenUsage(params: OrvletAgentTaskTokenUsageParams) {
      const client = await getReadOnlyClient(params);
      // session/usage → v4/conversation/usage (to the top; task is UI The concept of projection,
      // v4 The name of space conversation).
      return client.request(
        V4_METHODS.conversationUsage,
        { sessionId: params.sessionId, ...(params.sessionDetails ? { sessionDetails: true } : {}) },
        v4ConversationUsageResultSchema,
      );
    },

    async readSession(params: OrvletAgentReadSessionParams) {
      const client = await getReadOnlyClient(params, params.runtimePolicy);
      // task-index Appointment for the correction of the index readSession At this time, the strategy will be runtime
      // Recycled after recycled Agent; This observation path should not be changed session The life cycle. only manifest
      // Ordinary reading is synchronized provider registry, existing-only Reading must keep pure observation.
      if (params.runtimePolicy !== "existing-only") {
        await ensureAccountProviderConfigSynced({
          client,
          reason: "session_read",
          workspace: params,
        });
      }
      const snapshot = await client.request(
        orvletProtocolMethods.sessionRead,
        {
          sessionId: params.sessionId,
          deliveryKind: params.deliveryKind,
          messageLimit: params.messageLimit,
          afterSeq: params.afterSeq,
        },
        orvletSessionStateSnapshotSchema,
      );
      rememberSessionTrace(params, snapshot);
      return snapshot;
    },

    async readSessionMessages(params: OrvletAgentReadSessionMessagesParams) {
      const client = await getReadOnlyClient(params);
      const readMessages = () =>
        client.request(
          orvletProtocolMethods.sessionMessages,
          {
            sessionId: params.sessionId,
            afterMessageId: params.afterMessageId,
            limit: params.limit,
          },
          orvletSessionMessagesResultSchema,
        );
      try {
        return (await readMessages()).messages;
      } catch (error) {
        // A saved session that no agent process has loaded (one started in the terminal, or an earlier task) is not
        // active in this read-only runtime: load it from its saved record, then read it (row 1831 /resume preview).
        if (!(error instanceof Error) || !/Session is not active/u.test(error.message)) throw error;
        await client.request(
          orvletProtocolMethods.sessionResume,
          buildSessionResumeParams({ ...params, dynamicWorkflowEnabled: false }),
          orvletSessionStateSnapshotSchema,
        );
        return (await readMessages()).messages;
      }
    },

    async estimateResume(params) {
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(
        orvletProtocolMethods.sessionEstimateResume,
        {
          sessionId: params.sessionId,
          ...(params.inputPerMillionUsd !== undefined ? { inputPerMillionUsd: params.inputPerMillionUsd } : {}),
        },
        sessionEstimateResumeResultSchema,
      );
    },

    async readLastModelRequest(params) {
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(
        orvletProtocolMethods.sessionLastModelRequest,
        { sessionId: params.sessionId, ...(params.requestId ? { requestId: params.requestId } : {}) },
        lastModelRequestResultSchema,
      );
    },

    async readProviderRateLimits(params) {
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(
        orvletProtocolMethods.sessionProviderRateLimits,
        { sessionId: params.sessionId },
        providerRateLimitsResultSchema,
      );
    },

    async warmPromptCache(params) {
      // The warm source (the task's last engine request) lives only in a running agent.
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(
        orvletProtocolMethods.sessionWarmPromptCache,
        { sessionId: params.sessionId },
        promptCacheWarmResultSchema,
        { timeoutMs: 120_000 },
      );
    },

    async draftReadAhead(params) {
      // Row 2142: the exact rendered prefix (system prompt, tools, conversation) lives only in the
      // running agent, so the composer's draft goes through it rather than Main's visible-text view.
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(
        orvletProtocolMethods.sessionDraftReadAhead,
        { sessionId: params.sessionId, model: params.model, draft: params.draft },
        draftReadAheadResultSchema,
        { timeoutMs: 20_000 },
      );
    },

    async revealPrivacyFilterPlaceholder(params) {
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(
        orvletProtocolMethods.sessionPrivacyFilterReveal,
        { sessionId: params.sessionId, placeholder: params.placeholder },
        privacyFilterRevealResultSchema,
      );
    },

    async checkCitations(params) {
      // The workspace's own agent reads its own files (a remote workspace is checked remotely).
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.sessionCheckCitations,
        {
          workspace: buildWorkspaceRef(params),
          sessionId: params.sessionId,
          ...(params.messageId ? { messageId: params.messageId } : {}),
          ...(params.expectedRevision ? { expectedRevision: params.expectedRevision } : {}),
          ...(params.answerText ? { answerText: params.answerText } : {}),
        },
        citationCheckResultSchema,
        { timeoutMs: 30_000 },
      );
    },

    async readSessionDebug(params) {
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(
        orvletProtocolMethods.sessionDebug,
        { sessionId: params.sessionId },
        sessionDebugSnapshotSchema,
      );
    },

    async readSessionEvents(params: OrvletAgentReadSessionEventsParams) {
      const client = await getReadOnlyClient(params);
      const result = await client.request(
        orvletProtocolMethods.sessionEvents,
        {
          sessionId: params.sessionId,
          afterSeq: params.afterSeq,
          limit: params.limit,
        },
        orvletSessionEventsResultSchema,
      );
      return result.events;
    },

    async exportSessionTranscript(params) {
      const events: unknown[] = [];
      let afterSeq = 0;
      for (let page = 0; page < TRANSCRIPT_EXPORT_MAX_PAGES; page += 1) {
        const batch = await service.readSessionEvents({ ...params, afterSeq, limit: TRANSCRIPT_EXPORT_PAGE });
        if (batch.length === 0) break;
        events.push(...batch);
        afterSeq = Math.max(afterSeq, ...batch.map((event) => event.seq));
        if (batch.length < TRANSCRIPT_EXPORT_PAGE) break;
      }
      return writeRedactedTranscript({ outDir: join(getExportLogDir(), "transcripts"), sessionId: params.sessionId, events, now: new Date() });
    },

    async readWorkspacePresentation(params: OrvletAgentReadWorkspacePresentationParams) {
      const startedAt = Date.now();
      logger.info(undefined, "Start the request Orvlet Protocol workspace/readPresentation", {
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      try {
        let presentation: OrvletWorkspacePresentation | undefined;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const client = await getReadOnlyClient(params);
          try {
            await ensureAccountProviderConfigSynced({
              client,
              reason: "workspace_read_presentation",
              workspace: params,
            });
            presentation = await client.request(
              orvletProtocolMethods.workspaceReadPresentation,
              { workspace: buildWorkspaceRef(params) },
              orvletWorkspacePresentationSchema,
            );
            break;
          } catch (error) {
            if (attempt > 0 || !isClosedStdioTransportError(error)) {
              throw error;
            }
            // to read workspace When the status, the configuration update may be just re-started workspace Agent.
            // previous client Request received but not yet sent stdio transport closing;read-only requesting re-acquisition
            // current client And try again once, to avoid exposing life cycle competition directly to the user.
            logger.warn(
              undefined,
              "workspace/readPresentation The fate is closed transport, Recovered Agent",
              {
                workspaceKey: resolveWorkspaceKey(params),
                workspacePath: params.workspacePath,
              },
            );
            const workspaceKey = resolveWorkspaceKey(params);
            if (activeClientsByWorkspaceKey.get(workspaceKey)?.client === client) {
              // transport.send It may be closed first, and onClose Cleanup is not yet done; unified identity-
              // guarded invalidation, Avoid only removing active entry but remains preference/model sync The state.
              invalidateWorkspaceClient(workspaceKey, client);
            }
          }
        }
        if (!presentation) {
          throw new Error("Orvlet Protocol workspace/readPresentation did not return a result");
        }
        logger.info(undefined, "Orvlet Protocol workspace/readPresentation complete", {
          durationMs: Date.now() - startedAt,
          slashCommandCount: presentation.slashCommands.length,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return presentation;
      } catch (error) {
        logger.warn(undefined, "Orvlet Protocol workspace/readPresentation failed", {
          durationMs: Date.now() - startedAt,
          message: error instanceof Error ? error.message : String(error),
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        throw error;
      }
    },

    async grantWorkspaceHookTrust(params: OrvletAgentGrantWorkspaceHookTrustParams) {
      // no task Time is still permitted to express pre-confidence, but only starts read-only Agent control; not to
      // Settings Operations of Fake session, Not to demand either provider/model is ready.
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.workspaceHookTrustGrant,
        {
          workspace: buildWorkspaceRef(params),
          bundleDigest: params.bundleDigest,
          hookDeclarationDigest: params.hookDeclarationDigest,
        },
        orvletWorkspaceHookTrustGrantResultSchema,
      );
    },

    async listMcpServerStatuses(params: OrvletAgentListMcpServerStatusesParams) {
      params = await withResolvedMcpServers(params);
      const requestMcpList = async (options?: { omitMcpServers?: boolean; omitMode?: boolean }) => {
        const client = await getMcpStatusClient();
        return client.request(
          orvletProtocolMethods.mcpList,
          {
            workspace: buildWorkspaceRef(params),
            ...(params.mcpServers !== undefined && !options?.omitMcpServers
              ? { mcpServers: params.mcpServers }
              : {}),
            ...(params.mode !== undefined && !options?.omitMode ? { mode: params.mode } : {}),
          },
          orvletMcpListResultSchema,
        );
      };
      try {
        return await requestMcpList();
      } catch (error) {
        const unrecognizedKeys = getUnrecognizedTopLevelKeys(error);
        if (params.mode === "status" && unrecognizedKeys.includes("mode")) {
          // previous Agent not known status-only Time to ignore mode Re-examination will return to default connect,
          // Reimplementation replace Closed and may be broken UI It is clear but old Agent Not present in configuration MCP;
          // Stability error code will pass host RPC Preserved, to be UI Stop polling when success is impossible.
          logger.warn(undefined, "previous Agent Not supported MCP status-only, Overcoming will change the compatibility re-test of the connection collection", {
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          });
          throw new OrvletAgentMcpStatusModeUnsupportedError();
        }
        if (
          (params.mode !== undefined && unrecognizedKeys.includes("mode")) ||
          (params.mcpServers !== undefined && unrecognizedKeys.includes("mcpServers"))
        ) {
          const omitMode = unrecognizedKeys.includes("mode");
          const omitMcpServers = unrecognizedKeys.includes("mcpServers");
          logger.warn(undefined, "MCP New Old Agreement Compatibility Re-Test", {
            omittedKeys: [...(omitMode ? ["mode"] : []), ...(omitMcpServers ? ["mcpServers"] : [])],
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          });
          return await requestMcpList({
            omitMcpServers,
            omitMode,
          });
        }
        if (!isProtocolRequestTimeout(error, orvletProtocolMethods.mcpList)) {
          throw error;
        }
        // An ambient caller (composer suggestions) asked not to re-ask after a timeout.
        if (params.timeoutRetry === false) throw error;
        logger.warn(undefined, "MCP Status list requests overtime, reboot no response agent Try again once", {
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
          message: error instanceof Error ? error.message : String(error),
        });
        return await requestMcpList();
      }
    },

    // MCP tool inspector (specs/mcp-server-mode.md): the same MCP status process that answers
    // mcp/list, where Settings' servers are connected.
    async inspectMcpServer(params: OrvletAgentWorkspaceTarget & { serverName: string }) {
      const client = await getMcpStatusClient();
      return client.request(
        orvletProtocolMethods.mcpInspect,
        { workspace: buildWorkspaceRef(params), serverName: params.serverName },
        orvletMcpInspectResultSchema,
      );
    },

    // Settings → Memory review (specs/memory-review-corrections.md): the plugin management process
    // (a control surface with no task) runs the CLI memory store on the chosen project's folder.
    async reviewProjectMemory(params: { folderId: string }) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.memoryReview,
        { folderId: params.folderId },
        orvletMemoryReviewResultSchema,
        { timeoutMs: MEMORY_REVIEW_REQUEST_TIMEOUT_MS },
      );
    },

    async reviseProjectMemory(params) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.memoryRevise,
        { folderId: params.folderId, revision: params.revision },
        orvletMemoryReviseResultSchema,
        { timeoutMs: MEMORY_REVIEW_REQUEST_TIMEOUT_MS },
      );
    },

    // Deleted tasks are deleted memory sources (specs/memory-review-corrections.md, "Deleting a
    // source task"): the management agent hides memories derived only from them, for review.
    async markMemorySourcesDeleted(params) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.memorySourcesDeleted,
        {
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity?.trim() ? { workspaceIdentity: params.workspaceIdentity.trim() } : {}),
          taskIds: params.taskIds,
        },
        orvletMemorySourcesDeletedResultSchema,
        { timeoutMs: MEMORY_REVIEW_REQUEST_TIMEOUT_MS },
      );
    },

    // Deleted tasks (specs/task-history-deletion.md): the workspace's own agent process, which may
    // hold the tasks open, closes them and deletes their history. It starts without a model.
    async deleteTaskHistory(params) {
      const workspace = {
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity?.trim() ? { workspaceIdentity: params.workspaceIdentity.trim() } : {}),
      };
      // Scheduled tasks that post into a deleted task go with it (specs/task-history-deletion.md).
      await automationService.deleteBoundToTasks(workspace, params.taskIds).catch((error: unknown) => {
        logger.warn(undefined, "[TaskDeletion] removing bound scheduled tasks failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      const client = await getReadOnlyClient(workspace);
      return client.request(
        orvletProtocolMethods.taskDeleteHistory,
        { ...workspace, taskIds: params.taskIds },
        orvletTaskHistoryDeleteResultSchema,
        { timeoutMs: TASK_HISTORY_DELETE_TIMEOUT_MS },
      );
    },

    // Sign out (specs/mcp-oauth-storage.md): the same MCP status process removes the sign-in
    // records from its store (the Host's, reached back through interaction/mcpOAuthCredentials).
    async signOutMcpServer(params) {
      const client = await getMcpStatusClient();
      const { workspacePath, workspaceIdentity, remoteSessionId, ...server } = params;
      return client.request(
        orvletProtocolMethods.mcpSignOut,
        {
          workspace: buildWorkspaceRef({ workspacePath, workspaceIdentity, remoteSessionId }),
          ...server,
        },
        orvletMcpSignOutResultSchema,
      );
    },

    async approveMcpToolDefinition(params) {
      const client = await getMcpStatusClient();
      return client.request(
        orvletProtocolMethods.mcpApproveToolDefinition,
        {
          workspace: buildWorkspaceRef(params),
          serverName: params.serverName,
          toolName: params.toolName,
          definitionHash: params.definitionHash,
        },
        orvletMcpApproveToolDefinitionResultSchema,
      );
    },

    async callMcpToolFromInspector(
      params: OrvletAgentWorkspaceTarget & {
        serverName: string;
        toolName: string;
        arguments: Record<string, unknown>;
        confirmed: boolean;
      },
    ) {
      const client = await getMcpStatusClient();
      return client.request(
        orvletProtocolMethods.mcpInspectCallTool,
        {
          workspace: buildWorkspaceRef(params),
          serverName: params.serverName,
          toolName: params.toolName,
          arguments: params.arguments,
          confirmed: params.confirmed,
        },
        orvletMcpInspectCallToolResultSchema,
      );
    },

    // Apps page (specs/mcp-apps.md): the same MCP status process as the inspector.
    async listMcpApps(params: OrvletAgentWorkspaceTarget) {
      const client = await getMcpStatusClient();
      return client.request(
        orvletProtocolMethods.mcpListApps,
        { workspace: buildWorkspaceRef(params) },
        orvletMcpListAppsResultSchema,
      );
    },

    async readMcpAppPageResource(params: OrvletAgentWorkspaceTarget & { serverName: string; uri: string }) {
      const client = await getMcpStatusClient();
      return client.request(
        orvletProtocolMethods.mcpAppPageReadResource,
        { workspace: buildWorkspaceRef(params), serverName: params.serverName, uri: params.uri },
        orvletMcpAppReadResourceResultSchema,
      );
    },

    async callMcpAppPageTool(
      params: OrvletAgentWorkspaceTarget & {
        serverName: string;
        toolName: string;
        arguments: Record<string, unknown>;
        confirmed: boolean;
      },
    ) {
      const client = await getMcpStatusClient();
      return client.request(
        orvletProtocolMethods.mcpAppPageCallTool,
        {
          workspace: buildWorkspaceRef(params),
          serverName: params.serverName,
          toolName: params.toolName,
          arguments: params.arguments,
          confirmed: params.confirmed,
        },
        orvletMcpInspectCallToolResultSchema,
      );
    },

    async listPlugins(params: OrvletAgentPluginViewParams) {
      const requestPluginsList = async () => {
        const client = await getPluginManagementClient();
        // plugins/list Read only local plugin metadata, and mcp/list The agreement is over time,
        // This way stale client can trigger recycling and re-examination within a reasonable time, rather than being 5 The minute market I/O Overtime to pull.
        return client.request(
          orvletProtocolMethods.pluginsList,
          {
            workspace: buildWorkspaceRef(params),
            ...(params.configScope ? { configScope: params.configScope } : {}),
          },
          orvletPluginsListResultSchema,
        );
      };
      try {
        return await requestPluginsList();
      } catch (error) {
        if (!isProtocolRequestTimeout(error, orvletProtocolMethods.pluginsList)) {
          throw error;
        }
        logger.warn(undefined, "Plugin list requests overtime, reboot no response agent Try again once", {
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
          message: error instanceof Error ? error.message : String(error),
        });
        // Plugin Listread-only CLI plugin metadata. if old agent The process is still alive but the agreement does not return
        // The first plugins/list It cannot be reused after overtime stale client. process manager It will be recovered over time client,
        // Here, the list requests for phones and so on are tested once again, so that the settings page can be rebounded from the app-server Automatic recovery.
        return await requestPluginsList();
      }
    },

    async getPluginReferenceCatalog(params: OrvletAgentPluginReferenceCatalogParams) {
      // Plugin citation catalog must be held session recorded workspace agent client
      // (getReadOnlyClient priority of recycling active client), cannot go
      // independent plugin management process —
      // There is no process session, session-owned catalog will never be found.
      const client = await getReadOnlyClient(params);
      return requestPluginReferenceCatalog(client, {
        workspace: buildWorkspaceRef(params),
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      });
    },

    async getSkillReferenceCatalog(params: OrvletAgentSkillReferenceCatalogParams) {
      // and Plugin The same reference, Session The picture only exists workspace agent Processes; independent management processes
      // no resident Session, cannot be a dialogue authority.
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.skillsReferenceCatalog,
        {
          workspace: buildWorkspaceRef(params),
          ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        },
        orvletSkillsReferenceCatalogResultSchema,
      );
    },

    // The workflow has been preserved GUI The center: and Skill catalog The same one
    // workspace agent client The route; the document workspace R, from a distance workspace in the remote process.
    // All posts tagged: carrier resolveSavedWorkflowCarrier to choose,
    // `scope` It is only under defined time.
    async listSavedWorkflows(params: OrvletAgentListSavedWorkflowsParams) {
      const { client, workspace } = await resolveSavedWorkflowCarrier(params);
      return client.request(
        orvletProtocolMethods.workflowsList,
        { workspace, ...savedWorkflowScopeParam(params) },
        orvletWorkflowsListResultSchema,
      );
    },

    async getSavedWorkflow(params: OrvletAgentGetSavedWorkflowParams) {
      const { client, workspace } = await resolveSavedWorkflowCarrier(params);
      return client.request(
        orvletProtocolMethods.workflowsGet,
        { workspace, name: params.name, ...savedWorkflowScopeParam(params) },
        orvletWorkflowsGetResultSchema,
      );
    },

    async updateSavedWorkflowMeta(params: OrvletAgentUpdateSavedWorkflowMetaParams) {
      const { client, workspace } = await resolveSavedWorkflowCarrier(params);
      return client.request(
        orvletProtocolMethods.workflowsUpdateMeta,
        { workspace, name: params.name, meta: params.meta, ...savedWorkflowScopeParam(params) },
        orvletWorkflowsUpdateMetaResultSchema,
      );
    },

    async deleteSavedWorkflow(params: OrvletAgentDeleteSavedWorkflowParams) {
      const { client, workspace } = await resolveSavedWorkflowCarrier(params);
      return client.request(
        orvletProtocolMethods.workflowsDelete,
        { workspace, name: params.name, ...savedWorkflowScopeParam(params) },
        orvletWorkflowsDeleteResultSchema,
      );
    },

    async checkSavedWorkflowScript(params: OrvletAgentCheckSavedWorkflowScriptParams) {
      const { client, workspace } = await resolveSavedWorkflowCarrier(params);
      return client.request(
        orvletProtocolMethods.workflowsCheck,
        { workspace, script: params.script },
        orvletWorkflowsCheckResultSchema,
      );
    },

    async saveSavedWorkflowScript(params: OrvletAgentSaveSavedWorkflowScriptParams) {
      const { client, workspace } = await resolveSavedWorkflowCarrier(params);
      return client.request(
        orvletProtocolMethods.workflowsSave,
        {
          workspace,
          name: params.name,
          meta: params.meta,
          script: params.script,
          expectedSha256: params.expectedSha256,
          ...savedWorkflowScopeParam(params),
        },
        orvletWorkflowsSaveResultSchema,
      );
    },

    async listSavedWorkflowVersions(params: OrvletAgentListSavedWorkflowVersionsParams) {
      const { client, workspace } = await resolveSavedWorkflowCarrier(params);
      return client.request(
        orvletProtocolMethods.workflowsVersions,
        { workspace, name: params.name, ...savedWorkflowScopeParam(params) },
        orvletWorkflowsVersionsResultSchema,
      );
    },

    async getSavedWorkflowVersion(params: OrvletAgentGetSavedWorkflowVersionParams) {
      const { client, workspace } = await resolveSavedWorkflowCarrier(params);
      return client.request(
        orvletProtocolMethods.workflowsGetVersion,
        { workspace, name: params.name, versionId: params.versionId, ...savedWorkflowScopeParam(params) },
        orvletWorkflowsGetVersionResultSchema,
      );
    },

    async restoreSavedWorkflowVersion(params: OrvletAgentRestoreSavedWorkflowVersionParams) {
      const { client, workspace } = await resolveSavedWorkflowCarrier(params);
      return client.request(
        orvletProtocolMethods.workflowsRestoreVersion,
        {
          workspace,
          name: params.name,
          versionId: params.versionId,
          expectedSha256: params.expectedSha256,
          ...savedWorkflowScopeParam(params),
        },
        orvletWorkflowsRestoreVersionResultSchema,
      );
    },

    async listSavedWorkflowRuns(params: OrvletAgentListSavedWorkflowRunsParams) {
      const { client, workspace } = await resolveSavedWorkflowCarrier(params);
      return client.request(
        orvletProtocolMethods.workflowsRuns,
        {
          workspace,
          ...(params.name === undefined ? {} : { name: params.name }),
          limit: params.limit,
          ...savedWorkflowScopeParam(params),
        },
        orvletWorkflowsRunsResultSchema,
      );
    },

    // Transfer the full file to the project file (only here):
    // `workspace` must be carried, both the carrier and the target project (protocol processor according to it is project root), so go
    // getReadOnlyClient(params) Directly, without the overall carrier choice.
    async listAuditLog(params) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.auditList,
        { workspace: buildWorkspaceRef(params), ...pickAuditQuery(params as unknown as Record<string, unknown>) },
        auditListResultSchema,
      );
    },

    async dryRunCommand(params) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.commandDryRun,
        {
          workspace: buildWorkspaceRef(params),
          command: params.command,
          ...(params.cwd ? { cwd: params.cwd } : {}),
        },
        commandDryRunResultSchema,
        { timeoutMs: 180_000 },
      );
    },

    async signTaskBundleReceipt(params) {
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(orvletProtocolMethods.auditSignTaskBundleReceipt, {
        workspace: buildWorkspaceRef(params), sessionId: params.sessionId,
        transcriptDiffHash: params.transcriptDiffHash,
      }, taskBundleReceiptSchema);
    },

    async verifyAuditLog(params: OrvletAgentWorkspaceTarget) {
      const client = await getReadOnlyClient(params);
      const anchor = await options?.auditAnchor?.get().catch(() => undefined);
      const result = await client.request(
        orvletProtocolMethods.auditVerify,
        { workspace: buildWorkspaceRef(params), ...(anchor ? { anchorSeq: anchor.seq } : {}) },
        auditVerifyResultSchema,
      );
      return checkAuditAnchor(result, anchor);
    },

    async getProjectPermissionRules(params: OrvletAgentWorkspaceTarget) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.permissionRulesGet,
        { workspace: buildWorkspaceRef(params) },
        orvletPermissionRulesGetResultSchema,
      );
    },

    // Suggested rules and reviewer notes from local history (specs/tool-approvals.md).
    async proposeProjectPermissionRules(params: OrvletAgentWorkspaceTarget) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.permissionRulesPropose,
        { workspace: buildWorkspaceRef(params) },
        orvletPermissionRulesProposeResultSchema,
        { timeoutMs: 60_000 },
      );
    },

    async updateProjectPermissionRules(
      params: OrvletAgentWorkspaceTarget & {
        rules: OrvletProjectPermissionRules;
        expectedDigest: string;
        artifactReview?: ArtifactReviewPolicy;
      },
    ) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.permissionRulesUpdate,
        {
          workspace: buildWorkspaceRef(params),
          rules: params.rules,
          expectedDigest: params.expectedDigest,
          ...(params.artifactReview ? { artifactReview: params.artifactReview } : {}),
        },
        orvletPermissionRulesUpdateResultSchema,
      );
    },

    // Editable approval scope preview (specs/tool-approvals.md), on the host that runs the workspace.
    async previewApprovalScope(
      params: OrvletAgentWorkspaceTarget & Omit<OrvletApprovalScopePreviewParams, "workspace">,
    ) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.permissionScopePreview,
        {
          workspace: buildWorkspaceRef(params),
          toolName: params.toolName,
          input: params.input,
          ruleContent: params.ruleContent,
          ...(params.riskLevel ? { riskLevel: params.riskLevel } : {}),
          ...(params.optionsPolicy ? { optionsPolicy: params.optionsPolicy } : {}),
          ...(params.recentInputs ? { recentInputs: params.recentInputs } : {}),
        },
        orvletApprovalScopePreviewResultSchema,
      );
    },

    // /codesearch (specs/review-feedback.md): ripgrep on the host that runs the workspace.
    async codeSearch(params: OrvletAgentWorkspaceTarget & Omit<OrvletCodeSearchParams, "workspace">) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.workspaceCodeSearch,
        {
          workspace: buildWorkspaceRef(params),
          pattern: params.pattern,
          ...(params.glob ? { glob: params.glob } : {}),
          ...(params.ignoreCase ? { ignoreCase: true } : {}),
          ...(params.literal ? { literal: true } : {}),
        },
        orvletCodeSearchResultSchema,
      );
    },

    async testProjectPermissionRules(params: OrvletAgentWorkspaceTarget & { command: string }) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.permissionRulesTest,
        { workspace: buildWorkspaceRef(params), command: params.command },
        orvletPermissionRulesTestResultSchema,
      );
    },

    // Settings → Extensions (specs/extensions.md), routed to the host that runs the workspace.
    async listExtensions(params: OrvletAgentWorkspaceTarget) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.extensionsList,
        { workspace: buildWorkspaceRef(params) },
        orvletExtensionsListResultSchema,
      );
    },

    // Extension status-bar widgets (specs/extensions.md, "Widgets"), rendered on that host.
    async listExtensionWidgets(params: OrvletAgentWorkspaceTarget) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.extensionsWidgets,
        { workspace: buildWorkspaceRef(params) },
        orvletExtensionsWidgetsResultSchema,
      );
    },

    // Offline extension tests (specs/extension-test-harness.md), run on that host.
    async testExtension(params: OrvletAgentWorkspaceTarget & { id: string }) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.extensionsTest,
        { workspace: buildWorkspaceRef(params), id: params.id },
        orvletExtensionsTestResultSchema,
      );
    },

    async updateExtension(
      params: OrvletAgentWorkspaceTarget & {
        id: string;
        enabled?: boolean;
        allowToolInterception?: boolean;
        modelProviderGrant?: { id: string; allowed: boolean };
      },
    ) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.extensionsUpdate,
        {
          workspace: buildWorkspaceRef(params),
          id: params.id,
          ...(params.enabled === undefined ? {} : { enabled: params.enabled }),
          ...(params.allowToolInterception === undefined
            ? {}
            : { allowToolInterception: params.allowToolInterception }),
          // Model provider Allow (specs/extensions-model-providers.md), validated by the agent.
          ...(params.modelProviderGrant
            ? {
                modelProviderGrant: {
                  id: params.modelProviderGrant.id,
                  allowed: params.modelProviderGrant.allowed,
                },
              }
            : {}),
        },
        orvletExtensionsUpdateResultSchema,
      );
    },

    async moveSavedWorkflow(params: OrvletAgentMoveSavedWorkflowParams) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.workflowsMove,
        { workspace: buildWorkspaceRef(params), name: params.name },
        orvletWorkflowsMoveResultSchema,
      );
    },

    async notifyPowerResumed(params: { resumedAtMs: number; suspendedAtMs?: number }) {
      // Only the chat lane runs turns; plugin and mcp-status runtimes have none to watch.
      const runtimes = processManager
        .listManagedProcesses()
        .filter((runtime) => !runtime.client.isDisposed && !runtime.client.storageStartup.isWaiting);
      const results = await Promise.all(
        runtimes.map(async (runtime) => {
          try {
            await runtime.client.request(
              orvletProtocolMethods.workspacePowerResumed,
              {
                resumedAtMs: params.resumedAtMs,
                ...(params.suspendedAtMs !== undefined ? { suspendedAtMs: params.suspendedAtMs } : {}),
              },
              orvletWorkspacePowerResumedResultSchema,
              { timeoutMs: POWER_RESUMED_REQUEST_TIMEOUT_MS, lifecycle: "observation" },
            );
            return true;
          } catch (error) {
            // An older agent does not know the method; a busy one misses this wake only.
            if (!isProtocolMethodNotFoundError(error)) {
              logger.warn(undefined, "Power resume notice to an agent failed", {
                error: error instanceof Error ? error.message : String(error),
              });
            }
            return false;
          }
        }),
      );
      return results.filter(Boolean).length;
    },

    async collectLocalRuntimeChildProcesses(signal?: AbortSignal) {
      const managed = [processManager, pluginProcessManager, mcpStatusProcessManager]
        .flatMap((manager) => manager.listManagedProcesses())
        .filter(
          (runtime) => !runtime.client.isDisposed && !runtime.client.storageStartup.isWaiting,
        );
      return Promise.all(
        managed.map(async (runtime) => {
          let children: OrvletProcessChildProcess[] = [];
          try {
            const result = await runtime.client.request(
              orvletProtocolMethods.processChildProcesses,
              {},
              orvletProcessChildProcessesResultSchema,
              { timeoutMs: CHILD_PROCESSES_REQUEST_TIMEOUT_MS, lifecycle: "observation", signal },
            );
            children = result.processes;
          } catch {
            // previous CLI Not aware of the method or runtime I am busy: this round Agent All of the descendants cli, Not affecting others runtime.
          }
          return {
            pid: runtime.pid,
            provider: ORVLET_AGENT_PROVIDER,
            workspacePath: runtime.workspacePath,
            ...(runtime.lane ? { lane: runtime.lane } : {}),
            children,
          };
        }),
      );
    },

    async getPluginsOverview(params: OrvletAgentPluginViewParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsOverview,
        {
          workspace: buildWorkspaceRef(params),
          ...(params.configScope ? { configScope: params.configScope } : {}),
        },
        orvletPluginsOverviewResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async addPluginMarketplace(params: OrvletAgentAddPluginMarketplaceParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsMarketplaceAdd,
        {
          workspace: buildWorkspaceRef(params),
          source: params.source,
          ...(params.dryRun !== undefined ? { dryRun: params.dryRun } : {}),
          ...(params.operationId ? { operationId: params.operationId } : {}),
        },
        orvletPluginsMarketplaceMutationResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async removePluginMarketplace(params: OrvletAgentRemovePluginMarketplaceParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsMarketplaceRemove,
        {
          workspace: buildWorkspaceRef(params),
          marketplace: params.marketplace,
        },
        orvletPluginsMarketplaceMutationResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async restoreDefaultPluginMarketplaces(
      params: OrvletAgentRestoreDefaultPluginMarketplacesParams,
    ) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsMarketplaceRestoreDefaults,
        { workspace: buildWorkspaceRef(params) },
        orvletPluginsMarketplaceMutationResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async updatePluginMarketplace(params: OrvletAgentUpdatePluginMarketplaceParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsMarketplaceUpdate,
        {
          workspace: buildWorkspaceRef(params),
          ...(params.marketplace ? { marketplace: params.marketplace } : {}),
          ...(params.operationId ? { operationId: params.operationId } : {}),
        },
        orvletPluginsMarketplaceMutationResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async installPlugin(params: OrvletAgentInstallPluginParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsInstall,
        {
          workspace: buildWorkspaceRef(params),
          ...(params.reviewContent !== undefined ? { reviewContent: params.reviewContent } : {}),
          ...(params.contentReviewId ? { contentReviewId: params.contentReviewId } : {}),
          pluginName: params.pluginName,
          marketplace: params.marketplace,
          ...(params.scope ? { scope: params.scope } : {}),
          ...(params.dryRun !== undefined ? { dryRun: params.dryRun } : {}),
          ...(params.operationId ? { operationId: params.operationId } : {}),
        },
        orvletPluginsInstallResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async cancelPluginOperation(params: OrvletAgentCancelPluginOperationParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsCancelOperation,
        { operationId: params.operationId },
        orvletPluginsCancelOperationResultSchema,
        { timeoutMs: PLUGIN_OPERATION_CANCEL_REQUEST_TIMEOUT_MS },
      );
    },

    async uninstallPlugin(params: OrvletAgentUninstallPluginParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsUninstall,
        {
          workspace: buildWorkspaceRef(params),
          ...(params.pluginId ? { pluginId: params.pluginId } : {}),
          ...(params.pluginName ? { pluginName: params.pluginName } : {}),
          ...(params.marketplace ? { marketplace: params.marketplace } : {}),
          ...(params.removeCache !== undefined ? { removeCache: params.removeCache } : {}),
        },
        orvletPluginsUninstallResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async updatePlugin(params: OrvletAgentUpdatePluginParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsUpdate,
        {
          workspace: buildWorkspaceRef(params),
          ...(params.reviewContent !== undefined ? { reviewContent: params.reviewContent } : {}),
          ...(params.contentReviewId ? { contentReviewId: params.contentReviewId } : {}),
          ...(params.pluginId ? { pluginId: params.pluginId } : {}),
          ...(params.marketplace ? { marketplace: params.marketplace } : {}),
        },
        orvletPluginsInstallResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async restoreBuiltinPlugin(params: OrvletAgentRestoreBuiltinPluginParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsRestoreBuiltin,
        {
          workspace: buildWorkspaceRef(params),
          pluginId: params.pluginId,
          ...(params.reviewContent !== undefined ? { reviewContent: params.reviewContent } : {}),
          ...(params.contentReviewId ? { contentReviewId: params.contentReviewId } : {}),
        },
        orvletPluginsRestoreBuiltinResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async configurePlugin(params: OrvletAgentConfigurePluginParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsConfigure,
        {
          workspace: buildWorkspaceRef(params),
          pluginId: params.pluginId,
          options: params.options,
          ...(params.clearOptionKeys?.length ? { clearOptionKeys: params.clearOptionKeys } : {}),
          ...(params.scope ? { scope: params.scope } : {}),
          ...(params.dryRun !== undefined ? { dryRun: params.dryRun } : {}),
        },
        orvletPluginsConfigureResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async resetPluginConfig(params: OrvletAgentResetPluginConfigParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsResetConfig,
        {
          workspace: buildWorkspaceRef(params),
          pluginId: params.pluginId,
          ...(params.scope ? { scope: params.scope } : {}),
        },
        orvletPluginsConfigureResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async validatePlugin(params: OrvletAgentValidatePluginParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsValidate,
        {
          workspace: buildWorkspaceRef(params),
          ...(params.pluginName ? { pluginName: params.pluginName } : {}),
          ...(params.marketplace ? { marketplace: params.marketplace } : {}),
          ...(params.source ? { source: params.source } : {}),
        },
        orvletPluginsValidateResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async describePlugin(params: OrvletAgentDescribePluginParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsDescribe,
        {
          workspace: buildWorkspaceRef(params),
          marketplace: params.marketplace,
          pluginName: params.pluginName,
        },
        orvletPluginsDescribeResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async setPluginEnabled(params: OrvletAgentSetPluginEnabledParams) {
      const client = await getPluginManagementClient();
      return client.request(
        orvletProtocolMethods.pluginsSetEnabled,
        {
          workspace: buildWorkspaceRef(params),
          pluginId: params.pluginId,
          enabled: params.enabled,
          ...(params.operationId ? { operationId: params.operationId } : {}),
          ...(params.scope ? { scope: params.scope } : {}),
        },
        orvletPluginsSetEnabledResultSchema,
        { timeoutMs: PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS },
      );
    },

    async listAutomations(params: OrvletAgentWorkspaceTarget) {
      return automationService.list(params);
    },

    async listAllAutomations() {
      return automationService.list();
    },

    async createAutomation(params: OrvletAgentCreateAutomationParams) {
      return automationService.create(toAutomationCreateParams(params));
    },

    async updateAutomation(params: OrvletAgentUpdateAutomationParams) {
      return automationService.update(
        params.automationId,
        {
          contextMode: params.contextMode,
          title: params.title,
          cronExpr: params.cronExpr,
          prompt: params.prompt,
          outputSchema: params.outputSchema,
          modelSelection: params.modelSelection,
          mode: params.mode === null ? null : (params.mode as OrvletTaskMode | undefined),
          recurring: params.recurring,
          maxRuns: params.maxRuns,
          endAt: params.endAt,
          scheduleRule: params.scheduleRule,
          scheduleEditedByUser: params.scheduleEditedByUser,
          ...(params.budget !== undefined ? { budget: params.budget } : {}),
          ...(params.eventTrigger !== undefined ? { eventTrigger: params.eventTrigger } : {}),
          ...(params.catchUpPolicy !== undefined ? { catchUpPolicy: params.catchUpPolicy } : {}),
          ...(params.missedRunAt === null ? { missedRunAt: null } : {}),
          ...(params.rrule !== undefined ? { rrule: params.rrule } : {}),
          ...(params.extraProjects !== undefined ? { extraProjects: params.extraProjects } : {}),
          ...(params.manualOnly !== undefined ? { manualOnly: params.manualOnly } : {}),
          ...(params.baseBranch !== undefined ? { baseBranch: params.baseBranch } : {}),
          ...(params.targetTaskId !== undefined ? { targetTaskId: params.targetTaskId } : {}),
          ...(params.intervalUnit !== undefined && params.interval !== undefined
            ? { intervalUnit: params.intervalUnit, interval: params.interval }
            : {}),
        },
        // Appropriate scrutiny: Writing operations must be limited to the current calling party workspace, Prohibited by workspace More of power.
        {
          workspacePath: params.workspacePath,
          workspaceIdentity: params.workspaceIdentity,
        },
      );
    },

    async deleteAutomation(params: OrvletAgentAutomationIdParams) {
      await automationService.delete(params.automationId, {
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
    },

    async setAutomationEnabled(params: OrvletAgentSetAutomationEnabledParams) {
      return automationService.setEnabled(params.automationId, params.enabled, {
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
    },

    async restartAutomation(params: OrvletAgentAutomationIdParams) {
      return automationService.restart(params.automationId, {
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
    },

    async runAutomationNow(params: OrvletAgentAutomationIdParams) {
      const dispatch = options?.onAutomationManualRunRequested;
      if (!dispatch) {
        // runNow I will write first manual run and occupied single-flight claim; dispatcher
        // Failure is synchronized to judgable configuration errors, must fail before recognition, cannot depend on stale collapse of recycling.
        throw new Error("Automation immediate dispatcher is unavailable.");
      }
      const claimed = await automationService.runNow(params.automationId, {
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
      if (!claimed) {
        // single-flight When rejected to repeat the operation, the old air successfully returns will be UI The wrong judgment
        // Prevent duplicate clicks from registering multiple execution triggers.
        return { status: "duplicate" as const };
      }
      await dispatch(claimed);
      return { status: "queued" as const };
    },

    async listAutomationRuns(params: OrvletAgentAutomationIdParams) {
      return automationService.listRuns(params.automationId, {
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
    },

    async deleteAutomationRun(params: OrvletAgentDeleteAutomationRunParams) {
      return automationService.deleteRun(params.runId, {
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
    },

    async markAutomationRunsRead(params: OrvletAgentAutomationIdParams) {
      return automationService.markRunsRead(params.automationId, {
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
    },

    async archiveAutomationRuns(params: OrvletAgentAutomationIdParams) {
      return automationService.archiveEligibleRuns(params.automationId, {
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
    },

    async unarchiveAutomationRuns(params: OrvletAgentAutomationIdParams) {
      return automationService.unarchiveRuns(params.automationId, {
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
    },

    async cancelAutomationRun(params: OrvletAgentDeleteAutomationRunParams) {
      return automationService.cancelRun(params.runId, {
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
    },

    async generateWorkspaceText(params: OrvletAgentGenerateWorkspaceTextParams) {
      // A caller-chosen operation is registered before any await, so a cancel that arrives while the
      // agent starts or the config syncs ends the request before it is sent
      // (specs/inline-prompt-editing.md, "Stop").
      const callerOperation = params.operationId ? registerWorkspaceTextOperation(params.operationId) : undefined;
      try {
        return await generateRegisteredWorkspaceText(params, callerOperation);
      } finally {
        if (params.operationId && workspaceTextOperations.get(params.operationId) === callerOperation) {
          workspaceTextOperations.delete(params.operationId);
        }
      }
    },

    async cancelWorkspaceText(params) {
      const pending = workspaceTextOperations.get(params.operationId);
      if (pending) pending.cancelled = true;
      else rememberEarlyWorkspaceTextCancel(params.operationId);
      // The request may already be with the agent: it ends it (or remembers the cancel until the
      // request arrives). Best effort: the local mark above already ends a request not yet sent.
      try {
        const client = await getClient(params);
        await client.request(
          orvletProtocolMethods.workspaceCancelGenerateText,
          { operationId: params.operationId },
          orvletWorkspaceCancelGenerateTextResultSchema,
          { timeoutMs: 5_000 },
        );
      } catch (error) {
        logger.debug(undefined, "workspace model request cancel not delivered", {
          operationId: params.operationId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    async reviewChanges(params: OrvletAgentChangeReviewParams) {
      const client = await getClient(params);
      await ensureAccountProviderConfigSynced({
        client,
        reason: "workspace_review_changes",
        workspace: params,
      });
      return await client.request(
        orvletProtocolMethods.workspaceReviewChanges,
        {
          workspace: buildWorkspaceRef(params),
          operationId: params.operationId,
          ...(params.sessionId ? { sessionId: params.sessionId } : {}),
          sourceLabel: params.sourceLabel,
          files: params.files,
          ...(params.reviewers ? { reviewers: params.reviewers } : {}),
          ...(params.mode ? { mode: params.mode } : {}),
          ...(params.modelSelection && !params.reviewers ? { modelSelection: params.modelSelection } : {}),
        },
        changeReviewResultSchema,
        // The agent stops a review after CHANGE_REVIEW_TIMEOUT_MS; the protocol deadline is a little later.
        { timeoutMs: CHANGE_REVIEW_TIMEOUT_MS + 30_000 },
      );
    },

    async cancelChangeReview(params: OrvletAgentWorkspaceTarget & { operationId: string }) {
      const client = await getClient(params);
      await client.request(
        orvletProtocolMethods.workspaceCancelGenerateText,
        { operationId: params.operationId },
        orvletWorkspaceCancelGenerateTextResultSchema,
        { timeoutMs: 5_000 },
      );
    },

    onDynamicChangeReviewProgress(params: { operationId: string }) {
      return (listener) =>
        changeReviewProgressEmitter.event((progress) => {
          if (progress.operationId === params.operationId) listener(progress);
        });
    },

    // Rooms (specs/model-rooms.md): one participant turn; cancelled like a workspace model request.
    async runRoomTurn(params) {
      const client = await getClient(params);
      await ensureAccountProviderConfigSynced({ client, reason: "workspace_room_turn", workspace: params });
      params.signal?.throwIfAborted();
      const cancel = () => {
        void client
          .request(
            orvletProtocolMethods.workspaceCancelGenerateText,
            { operationId: params.operationId },
            orvletWorkspaceCancelGenerateTextResultSchema,
            { timeoutMs: 5_000 },
          )
          .catch((error: unknown) => {
            logger.debug(undefined, "Room turn cancellation could not be delivered", {
              operationId: params.operationId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      };
      params.signal?.addEventListener("abort", cancel, { once: true });
      try {
        return await client.request(
          orvletProtocolMethods.workspaceRoomTurn,
          { workspace: buildWorkspaceRef(params), operationId: params.operationId, ...params.turn },
          roomTurnResultSchema,
          // The agent stops a turn after 30 minutes; the protocol deadline is a little later.
          { signal: params.signal, timeoutMs: 31 * 60_000 },
        );
      } finally {
        params.signal?.removeEventListener("abort", cancel);
      }
    },

    async answerRoomTurnApproval(params) {
      const client = await getClient(params);
      await client.request(
        orvletProtocolMethods.workspaceRoomTurnApproval,
        { operationId: params.operationId, requestId: params.requestId, decision: params.decision },
        roomTurnApprovalResultSchema,
        { timeoutMs: 10_000 },
      );
    },

    onDynamicWorkspaceTextDelta(params: { operationId: string }) {
      return (listener) =>
        workspaceTextDeltaEmitter.event((delta) => {
          if (delta.operationId === params.operationId) listener(delta.delta);
        });
    },

    onDynamicRoomTurnProgress(params: { operationId: string }) {
      return (listener) =>
        roomTurnProgressEmitter.event((progress) => {
          if (progress.operationId === params.operationId) listener(progress);
        });
    },

    async testModelConnectivity(params: OrvletAgentTestModelConnectivityParams) {
      const client = await getClient(params);
      await ensureAccountProviderConfigSynced({
        client,
        reason: "provider_test_model_connectivity",
        workspace: params,
      });
      return client.request(
        orvletProtocolMethods.providerTestModelConnectivity,
        {
          workspace: buildWorkspaceRef(params),
          selection: params.selection,
        },
        orvletProviderTestModelConnectivityResultSchema,
        { signal: params.signal },
      );
    },

    async sendPrompt(params: OrvletAgentSendPromptParams) {
      const startedAt = Date.now();
      const client = await getClient(params);
      const settleTurnInput = await runBeforeTurnInput({
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
        sessionId: params.sessionId,
      });
      const sessionTraceId = params.sessionTraceId?.trim() || getSessionTraceId(params);
      const logTraceId = sessionTraceId ?? params.inputId;
      const browserAmbientContext =
        params.browserAmbientContext ??
        (await collectBrowserAmbientContext(options?.browserControlExecutor, {
          sessionId: params.sessionId,
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
          ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
          ...(params.clientMode ? { clientMode: params.clientMode } : {}),
        }));
      const handoffContent =
        params.attachments?.length && !(params.workspaceIdentity && isRemoteWorkspaceIdentity(params.workspaceIdentity))
          ? (
              await prepareAttachmentSidecarHandoff(params.attachments, {
                workspacePath: params.workspacePath,
                promptContent: params.content,
              })
            ).promptContent
          : params.content;
      const protocolParams: OrvletAgentSendPromptParams = {
        ...params,
        content: handoffContent,
        ...(browserAmbientContext ? { browserAmbientContext } : {}),
      };
      logger.info(logTraceId, "Orvlet Agent session/send Started", {
        attachmentCount: params.attachments?.length ?? 0,
        hasBrowserAmbientContext: browserAmbientContext !== undefined,
        inputId: params.inputId,
        queryId: params.queryId ?? null,
        sessionId: params.sessionId,
        sessionTraceId: sessionTraceId ?? null,
        textLength: params.content.length,
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      try {
        const result = await client.request(
          orvletProtocolMethods.sessionSend,
          buildSessionSendParams(protocolParams),
          orvletSessionSendResultSchema,
        );
        logger.info(logTraceId, "Orvlet Agent session/send ACK", {
          durationMs: Date.now() - startedAt,
          inputId: params.inputId,
          queryId: params.queryId ?? null,
          sessionId: params.sessionId,
          sessionTraceId: sessionTraceId ?? null,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        settleTurnInput({ accepted: true });
        return result;
      } catch (error) {
        const compatFields = getSessionSendCompatFields(error);
        if (compatFields.length > 0) {
          logger.warn(logTraceId, "Orvlet Agent session/send New Old Agreement Compatibility Re-Test", {
            compatFields,
            durationMs: Date.now() - startedAt,
            sessionId: params.sessionId,
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          });
          const result = await client
            .request(
              orvletProtocolMethods.sessionSend,
              buildSessionSendParams(protocolParams, new Set(compatFields)),
              orvletSessionSendResultSchema,
            )
            .catch((retryError: unknown) => {
              settleTurnInput({ accepted: false });
              throw retryError;
            });
          settleTurnInput({ accepted: true });
          return result;
        }
        logger.warn(logTraceId, "Orvlet Agent session/send failed", {
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
          inputId: params.inputId,
          queryId: params.queryId ?? null,
          sessionId: params.sessionId,
          sessionTraceId: sessionTraceId ?? null,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        settleTurnInput({ accepted: false });
        throw error;
      }
    },

    async compactSession(params: OrvletAgentCompactParams) {
      const startedAt = Date.now();
      const client = await getClient(params);
      const sessionTraceId = getSessionTraceId(params);
      logger.info(sessionTraceId ?? params.inputId, "Orvlet Protocol session/compact Started", {
        inputId: params.inputId,
        sessionId: params.sessionId,
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      try {
        const result = await client.request(
          orvletProtocolMethods.sessionCompact,
          buildSessionCompactParams(params),
          orvletSessionCompactResultSchema,
          {
            // compact The model maintenance mode may enter the minute-level window; here the relief is ACK the border,
            // The end is still session timeline / snapshot push, not to use it as a synchronization compact The result.
            timeoutMs: SESSION_COMPACT_REQUEST_TIMEOUT_MS,
          },
        );
        logger.info(sessionTraceId ?? params.inputId, "Orvlet Protocol session/compact ACK", {
          durationMs: Date.now() - startedAt,
          inputId: params.inputId,
          sessionId: params.sessionId,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return result;
      } catch (error) {
        logger.warn(sessionTraceId ?? params.inputId, "Orvlet Protocol session/compact failed", {
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
          inputId: params.inputId,
          sessionId: params.sessionId,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        throw error;
      }
    },

    async listMcpResources(params) {
      const client = await getClient(params);
      return client.request(
        orvletMcpResourceMethods.listResources,
        {
          sessionId: params.sessionId,
          ...(params.serverName ? { serverName: params.serverName } : {}),
        },
        orvletMcpListResourcesResultSchema,
        { timeoutMs: MCP_APP_RESOURCE_TIMEOUT_MS },
      );
    },

    async readMcpAppResource(params) {
      const client = await getClient(params);
      return client.request(
        orvletMcpAppMethods.readResource,
        {
          sessionId: params.sessionId, serverName: params.serverName, uri: params.uri,
          ...(params.externalAppId !== undefined ? { externalAppId: params.externalAppId } : {}),
        },
        orvletMcpAppReadResourceResultSchema,
        { timeoutMs: MCP_APP_RESOURCE_TIMEOUT_MS },
      );
    },

    async callLiveArtifactTool(params) {
      const client = await getClient(params);
      // Started in the background; the call waits for the user's approval in the task
      // (specs/live-artifacts.md). Short polls keep every protocol request brief.
      const started = await client.request(
        orvletLiveArtifactMethods.callTool,
        {
          sessionId: params.sessionId,
          toolName: params.toolName,
          arguments: params.arguments,
          artifactTitle: params.artifactTitle,
          allowedByArtifactRule: params.allowedByArtifactRule === true,
        },
        orvletLiveArtifactCallStartedSchema,
        { timeoutMs: MCP_APP_RESOURCE_TIMEOUT_MS },
      );
      const deadline = Date.now() + MCP_APP_TOOL_CALL_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const state = await client.request(
          orvletLiveArtifactMethods.callResult,
          { sessionId: params.sessionId, callId: started.callId },
          orvletLiveArtifactCallResultSchema,
          { timeoutMs: MCP_APP_RESOURCE_TIMEOUT_MS },
        );
        if (state.status === "done") return state.result;
        if (state.status === "unknown") break;
        await new Promise((resolve) => setTimeout(resolve, MCP_APP_POLL_INTERVAL_MS));
      }
      return { content: [{ type: "text" as const, text: "The tool call did not finish" }], isError: true };
    },

    async callMcpAppTool(params) {
      const client = await getClient(params);
      // The CLI starts the call and answers at once; it then waits for the user's approval in the
      // task. Short polls keep every protocol request brief (specs/mcp-apps.md).
      const started = await client.request(
        orvletMcpAppMethods.callTool,
        {
          sessionId: params.sessionId,
          ...(params.externalAppId !== undefined ? { externalAppId: params.externalAppId } : {}),
          serverName: params.serverName,
          toolName: params.toolName,
          arguments: params.arguments,
        },
        orvletMcpAppCallStartedSchema,
        { timeoutMs: MCP_APP_RESOURCE_TIMEOUT_MS },
      );
      const deadline = Date.now() + MCP_APP_TOOL_CALL_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const state = await client.request(
          orvletMcpAppMethods.callResult,
          { sessionId: params.sessionId, callId: started.callId },
          orvletMcpAppCallResultSchema,
          { timeoutMs: MCP_APP_RESOURCE_TIMEOUT_MS },
        );
        if (state.status === "done") return state.result;
        if (state.status === "unknown") break;
        await new Promise((resolve) => setTimeout(resolve, MCP_APP_POLL_INTERVAL_MS));
      }
      return {
        content: [{ type: "text", text: "The tool call did not finish" }],
        isError: true,
      };
    },

    async setMcpAppPageTools(params) {
      const client = await getClient(params);
      return client.request(
        orvletMcpAppMethods.setPageTools,
        {
          sessionId: params.sessionId,
          mountId: params.mountId,
          serverName: params.serverName,
          tools: params.tools,
        },
        orvletMcpAppSetPageToolsResultSchema,
        { timeoutMs: MCP_APP_RESOURCE_TIMEOUT_MS },
      );
    },

    onDynamicMcpAppPageToolInvoke(params) {
      return (listener) =>
        mcpAppPageToolInvokeEmitter.event((request) => {
          const requestKey = sessionEventKey({
            workspacePath: request.workspace.workspacePath,
            ...(request.workspace.workspaceIdentity
              ? { workspaceIdentity: request.workspace.workspaceIdentity }
              : {}),
            ...(request.workspace.remoteSessionId
              ? { remoteSessionId: request.workspace.remoteSessionId }
              : {}),
            sessionId: request.sessionId,
          });
          if (requestKey === sessionEventKey(params)) listener(request);
        });
    },

    async respondMcpAppPageToolInvoke(params) {
      const pending = takeMcpAppPageToolInvoke(mcpAppPageToolInvokeKey(params));
      if (!pending) return false;
      const parsed = orvletMcpAppPageToolResultSchema.safeParse(params.result);
      if (!parsed.success) {
        await pending.client.respond(pending.protocolRequestId, {
          content: [{ type: "text", text: "The app returned a result Orvlet cannot use" }],
          isError: true,
        });
        return true;
      }
      await pending.client.respond(pending.protocolRequestId, parsed.data);
      return true;
    },

    async goalSession(params: OrvletAgentGoalParams) {
      const startedAt = Date.now();
      const client = await getClient(params);
      logger.info(params.inputId, "Start the request Orvlet Protocol session/goal", {
        action: params.action,
        hasObjective: Boolean(params.objective?.trim()),
        sessionId: params.sessionId,
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      try {
        const result = await client.request(
          orvletProtocolMethods.sessionGoal,
          {
            sessionId: params.sessionId,
            inputId: params.inputId,
            action: params.action,
            objective: params.objective,
            expectedRevision: params.expectedRevision,
          },
          orvletSessionGoalResultSchema,
        );
        logger.info(params.inputId, "Orvlet Protocol session/goal complete", {
          action: params.action,
          durationMs: Date.now() - startedAt,
          messageCount: result.snapshot.messages.length,
          responseLength: result.response?.length ?? 0,
          sessionId: params.sessionId,
          startedTurn: result.startedTurn,
          status: result.snapshot.session.status,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return result;
      } catch (error) {
        logger.warn(params.inputId, "Orvlet Protocol session/goal failed", {
          action: params.action,
          durationMs: Date.now() - startedAt,
          message: error instanceof Error ? error.message : String(error),
          sessionId: params.sessionId,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        throw error;
      }
    },

    async closeSession(
      params: OrvletAgentSessionTarget & {
        expectedPersistence?: "deferred" | "immediate";
      },
    ): Promise<boolean> {
      const client = await getClient(params);
      const result = await client.request(
        orvletProtocolMethods.sessionClose,
        {
          sessionId: params.sessionId,
          ...(params.expectedPersistence
            ? { expectedPersistence: params.expectedPersistence }
            : {}),
        },
        orvletSessionCloseResultSchema,
      );
      // Compatibility has not yet returned closed field, but successfully performed normal close of Agent.
      return result.closed ?? true;
    },

    async setModel(params: OrvletAgentSetModelParams) {
      const startedAt = Date.now();
      const client = await getClient(params);
      logger.info(undefined, "Start the request Orvlet Protocol session/setModel", {
        expectedRevision: params.expectedRevision ?? null,
        persistAsWorkspaceLastUsed: params.persistAsWorkspaceLastUsed ?? null,
        requestedModel: formatModelSelectionForLog(params.model),
        sessionId: params.sessionId,
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      try {
        const snapshot = await client.request(
          orvletProtocolMethods.sessionSetModel,
          {
            sessionId: params.sessionId,
            model: params.model,
            expectedRevision: params.expectedRevision,
            persistAsWorkspaceLastUsed: params.persistAsWorkspaceLastUsed,
          },
          orvletSessionStateSnapshotSchema,
        );
        logger.info(undefined, "Orvlet Protocol session/setModel complete", {
          durationMs: Date.now() - startedAt,
          requestedModel: formatModelSelectionForLog(params.model),
          sessionId: params.sessionId,
          snapshotModel: formatModelSelectionForLog(snapshot.settings.model.current),
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return snapshot;
      } catch (error) {
        logger.warn(undefined, "Orvlet Protocol session/setModel failed", {
          durationMs: Date.now() - startedAt,
          message: error instanceof Error ? error.message : String(error),
          requestedModel: formatModelSelectionForLog(params.model),
          sessionId: params.sessionId,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        throw error;
      }
    },

    async setThoughtLevel(params: OrvletAgentSetThoughtLevelParams) {
      const client = await getClient(params);
      const snapshot = await client.request(
        orvletProtocolMethods.sessionSetThoughtLevel,
        {
          sessionId: params.sessionId,
          thoughtLevel: params.thoughtLevel,
          expectedRevision: params.expectedRevision,
          persistAsWorkspaceLastUsed: params.persistAsWorkspaceLastUsed,
        },
        orvletSessionStateSnapshotSchema,
      );
      return snapshot;
    },

    async setSessionOutputStyle(params: OrvletAgentSetOutputStyleParams) {
      // Only an agent that is already running for the workspace is told; a stopped one reads the
      // style from the runtime preferences when the task's runtime starts (specs/personalization.md).
      const active = activeClientsByWorkspaceKey.get(resolveWorkspaceKey(params));
      if (!active) return { applied: false };
      return active.client.request(
        orvletProtocolMethods.sessionSetOutputStyle,
        { sessionId: params.sessionId, outputStyle: params.outputStyle },
        orvletSessionSetOutputStyleResultSchema,
      );
    },

    async setSessionPhoneControl(params) {
      // An open runtime applies it now; a stopped one reads it from the runtime preferences (row 1706).
      const active = activeClientsByWorkspaceKey.get(resolveWorkspaceKey(params));
      if (!active) return { applied: false };
      return active.client.request(
        orvletProtocolMethods.sessionSetPhoneControl,
        { sessionId: params.sessionId, phoneControl: params.phoneControl },
        orvletSessionSetPhoneControlResultSchema,
      );
    },

    async setMode(params: OrvletAgentSetModeParams) {
      const client = await getClient(params);
      return client.request(
        orvletProtocolMethods.sessionSetMode,
        {
          sessionId: params.sessionId,
          mode: params.mode,
          expectedRevision: params.expectedRevision,
        },
        orvletSessionStateSnapshotSchema,
      );
    },

    async respondSessionRuntimePreferences(
      params: OrvletAgentRespondSessionRuntimePreferencesParams,
    ): Promise<void> {
      const pending = takePendingSessionRuntimePreferences(params.requestId);
      if (!pending) {
        logger.warn(undefined, "Preference response cannot be found pending request", {
          event: "orvlet_agent.runtime_preferences.response_without_pending",
          module: "services.orvlet_agent",
          requestId: params.requestId,
        });
        throw new Error(`Orvlet session runtime preferences request not found: ${params.requestId}`);
      }
      const responseContext = {
        event: "orvlet_agent.runtime_preferences.host_response_received",
        module: "services.orvlet_agent",
        requestId: params.requestId,
        scope: pending.request.scope,
        sessionId: pending.request.sessionId,
        workspaceKey: pending.workspaceKey,
      };
      if (params.resolution.status === "failed") {
        logger.warn(undefined, "Host Prefer to fail when returning", {
          ...responseContext,
          error: params.resolution.message,
        });
        await pending.client.respondError(pending.protocolRequestId, {
          code: -32603,
          message: params.resolution.message,
        });
        return;
      }
      let preferences: OrvletSessionRuntimePreferencesResult;
      try {
        preferences = orvletSessionRuntimePreferencesResultSchema.parse(
          params.resolution.preferences,
        );
        // Never forward an inherited-config bundle from the desktop: only this Host holds the files.
        delete preferences.inheritedContext;
        delete preferences.inheritedMcpServers;
        if (options?.augmentExternalSessionRuntimePreferences) {
          preferences = orvletSessionRuntimePreferencesResultSchema.parse(
            await options.augmentExternalSessionRuntimePreferences(preferences, {
              ...pending.workspace,
              sessionId: pending.request.sessionId,
              scope: pending.request.scope,
            }),
          );
        }
      } catch (error) {
        logger.warn(undefined, "Host Prefer to return to the format illegally", {
          ...responseContext,
          error: error instanceof Error ? error.message : String(error),
        });
        await pending.client.respondError(pending.protocolRequestId, {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      // Send failure transport Closed, cannot be misunderstood as a preferred test failure and send the second response.
      await pending.client.respond(pending.protocolRequestId, preferences);
      logger.info(undefined, "Preference response has been returned Agent", responseContext);
    },

    onDynamicSessionRuntimePreferencesRequest() {
      return (listener) => {
        const disposable = sessionRuntimePreferencesRequestEmitter.event(listener);
        for (const pending of pendingSessionRuntimePreferences.values()) {
          listener(pending.request);
        }
        return disposable;
      };
    },

    onDynamicSessionEvent(params: OrvletAgentSessionSubscribeParams) {
      const emitter = getSessionEmitter(params);
      return (listener) => {
        // cancelled / retryTimer scoped to one subscriber: the caller dispose He cancelled his re-examination
        // It does not affect sharing emitter other subscribers to it.
        let cancelled = false;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        let subscriptionReady = false;
        const pendingLiveEvents: OrvletAgentServiceEvent[] = [];
        const deliveredEventIds = new Set<string>();
        const deliveredEventIdOrder: string[] = [];
        const eventCoalescer =
          params.eventCoalescing?.mode === "background-summary"
            ? createBackgroundSessionEventCoalescer({
                emit: listener,
                flushDelayMs: params.eventCoalescing.intervalMs,
              })
            : null;

        const deliverToListener = (event: OrvletAgentServiceEvent): void => {
          if (cancelled) {
            return;
          }
          if (event.type === "session.event") {
            const firstDelivery = rememberBoundedEventId(
              deliveredEventIds,
              deliveredEventIdOrder,
              event.event.eventId,
            );
            if (!firstDelivery) {
              return;
            }
          }
          // Performance Optimization: Background task It requires a low frequency summary, not to leave unseen tasks token/progress
          // Frequency awakening renderer; active the subscription has no eventCoalescing, Keep in real time continuous.
          if (eventCoalescer) {
            eventCoalescer.accept(event);
            return;
          }
          listener(event);
        };

        const releaseBufferedLiveEvents = (): void => {
          if (subscriptionReady) {
            return;
          }
          subscriptionReady = true;
          const bufferedEvents = pendingLiveEvents.splice(0);
          for (const event of bufferedEvents) {
            if (event.type === "session.event") noteLearnedShortcutEvent(params, event.event);
            deliverToListener(event);
          }
        };

        const subscription = emitter.event((event) => {
          if (cancelled) {
            return;
          }
          if (!subscriptionReady) {
            pendingLiveEvents.push(event);
            return;
          }
          if (event.type === "session.event") noteLearnedShortcutEvent(params, event.event);
          deliverToListener(event);
        });

        const establishSubscription = async (attempt: number): Promise<void> => {
          if (cancelled) {
            return;
          }
          try {
            const client = await getReadOnlyClient(params);
            if (cancelled) {
              return;
            }
            const result = await client.request(
              orvletProtocolMethods.sessionSubscribe,
              {
                sessionId: params.sessionId,
                deliveryKind: params.deliveryKind,
                afterSeq: params.afterSeq,
                includeSnapshot: params.includeSnapshot ?? false,
              },
              orvletSessionSubscribeResultSchema,
            );
            if (cancelled) {
              return;
            }
            const replayEvents = result.events
              .map((event) => normalizeSessionEventSeq(params, event))
              .sort((left, right) => left.seq - right.seq || left.timestamp - right.timestamp);
            // session/subscribe Returns to the current subscriber replay The gap.
            // replay must not fire to share emitter: It will re-transmit the historical events to others live the subscribers,
            // Caused by UI The completed tool in the timeline is inserted back after the current model output.
            for (const event of replayEvents) {
              deliverToListener({ type: "session.event", event });
            }
            if (result.snapshot) {
              deliverToListener({
                type: "snapshot",
                snapshot: result.snapshot,
              });
            }
            releaseBufferedLiveEvents();
          } catch (error) {
            if (cancelled) {
              return;
            }
            if (attempt >= SESSION_SUBSCRIBE_MAX_ATTEMPTS - 1) {
              // Completely failing warn Let the problem be observed, not silent failure.
              console.warn(
                formatLogPrefix("orvlet-agent", process.pid),
                "session Subscribe build failed, has reached the maximum number of repetitions, abandoned",
                {
                  sessionId: params.sessionId,
                  workspaceKey: resolveWorkspaceKey(params),
                  attempts: attempt + 1,
                  message: error instanceof Error ? error.message : String(error),
                },
              );
              // No longer unlimited submission after failure live The incident; not at this time replay The authority is only recovered continuous and flow.
              releaseBufferedLiveEvents();
              return;
            }
            const delay = Math.min(
              SESSION_SUBSCRIBE_RETRY_BASE_DELAY_MS * 2 ** attempt,
              SESSION_SUBSCRIBE_RETRY_MAX_DELAY_MS,
            );
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              void establishSubscription(attempt + 1);
            }, delay);
          }
        };

        void establishSubscription(0);

        return {
          dispose() {
            cancelled = true;
            if (retryTimer) {
              clearTimeout(retryTimer);
              retryTimer = undefined;
            }
            pendingLiveEvents.length = 0;
            eventCoalescer?.dispose();
            subscription.dispose();
          },
        };
      };
    },

    // ── v4 conversation The trail (cutting ) : host It is just a translation, not falling into any business status ──

    async helloConversationV4() {
      return {
        kind: "hello" as const,
        protocolVersion: V4_WIRE_PROTOCOL_VERSION,
        connectionId: v4ConnectionId,
        clientMode: "desktop-continuous" as const,
        deliveryProfile: "continuous" as const,
        serverTime: Date.now(),
        capabilities: {
          nativeDialogs: true,
          localTerminal: true,
          binaryFrames: false,
          compression: "none" as const,
          workspaceHookReview: true,
          independentPlanState: true,
        },
        auth: {},
      };
    },

    async initializeConversationV4(rawClientHello) {
      clientHelloSchema.parse(rawClientHello);
    },

    async setConnectionFlowStateV4(params: OrvletAgentConnectionFlowParams) {
      const trusted = readTrustedOrvletAgentV4Connection(params);
      if (!trusted) throw new Error("fault.connection.flowControlUntrusted");
      const client = await getReadOnlyClient(params);
      await client.request(
        V4_METHODS.connectionFlow,
        { connectionId: trusted.connectionId, state: params.state },
        v4ConnectionFlowResultSchema,
      );
    },

    async subscribeConversationV4(params: OrvletAgentConversationSubscribeParams) {
      const subscribeStartedAt = performance.now();
      const existingClient = processManager.getExistingClient(params);
      const cliProcessState: "reused" | "spawned" =
        existingClient && !existingClient.isDisposed ? "reused" : "spawned";
      const cliBootstrapStartedAt = performance.now();
      // History topic It is the only source of fact reading after clicking on the task list. provider/model If not reused
      // The model executes the block, the list may appear but cannot be opened after clicking; the subscription only starts CLI, Not to increase the writing ability.
      const client = await getReadOnlyClient(params);
      const cliBootstrapMs =
        cliProcessState === "spawned"
          ? Math.max(0, Math.round(performance.now() - cliBootstrapStartedAt))
          : undefined;
      // conversation Cold will be CLI Recovering history directly Session It was immediately released.
      // if Account Config Not yet, the first will be in the absence Account Overlay of Registry It is created; it is only created
      // Account Config Order barriers, not increasing the model execution authority. Orvlet Built-in / Personal Still by Worker to maintain.
      const providerRegistryStartedAt = performance.now();
      await ensureAccountProviderConfigSynced({
        client,
        reason: "conversation_subscribe",
        workspace: params,
      });
      const providerRegistrySyncMs = Math.max(
        0,
        Math.round(performance.now() - providerRegistryStartedAt),
      );
      const connection = resolveV4Connection(params);
      const topic = conversationTopic(params.sessionId);
      const taskMetaStartedAt = performance.now();
      const resumeThoughtLevel = await automationTaskIndexRepo
        .getTaskMeta({
          workspacePath: params.workspacePath,
          workspaceIdentity: params.workspaceIdentity,
          taskId: params.sessionId,
        })
        .then((meta) => meta?.thoughtLevel?.trim() || undefined)
        .catch((error) => {
          // desktop-continuous of V4 Cold sights over task adapter, previous session no
          // Agent durable selection Time is lost task-local thought. Index reading failed to allow read-only recovery.
          logger.warn(undefined, "to read V4 cold resume thought hint Failure, continuation hint Subscribe to", {
            error: error instanceof Error ? error.message : String(error),
            event: "v4.conversation.subscribe.resume_thought_hint_failed",
            sessionId: params.sessionId,
            workspaceIdentity: params.workspaceIdentity ?? null,
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          });
          return undefined;
        });
      const taskMetaReadMs = Math.max(0, Math.round(performance.now() - taskMetaStartedAt));
      const cliRequestStartedAt = performance.now();
      const result = await client.request(
        V4_METHODS.conversationSubscribe,
        {
          topic,
          connectionId: connection.connectionId,
          clientMode: connection.clientMode,
          // Cold passing only sessionId, CLI Only from history session.path Repressed
          // workspace identity; the path may have been path.resolve Rewrite the present attachment It is the source of authority.
          workspace: buildWorkspaceRef(params),
          ...(resumeThoughtLevel ? { resumeThoughtLevel } : {}),
          ...(params.base ? { base: params.base } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        },
        v4ConversationSubscribeResultSchema,
      );
      const cliRequestMs = Math.max(0, Math.round(performance.now() - cliRequestStartedAt));
      const hostPrepareMs = Math.max(0, Math.round(cliRequestStartedAt - subscribeStartedAt));
      const openTiming = {
        ...(result.ack.openTiming ? result.ack.openTiming : {}),
        version: 1 as const,
        hostPrepareMs,
        ...(cliBootstrapMs !== undefined ? { cliBootstrapMs } : {}),
        cliProcessState,
        providerRegistrySyncMs,
        taskMetaReadMs,
        cliRequestMs,
      };
      rememberV4SubscriptionRoute(
        params,
        topic,
        result.ack.subscriptionId,
        connection.connectionId,
      );
      return {
        ...result,
        ack: {
          ...result.ack,
          openTiming,
        },
      };
    },

    async unsubscribeConversationV4(params: OrvletAgentConversationUnsubscribeParams) {
      await unsubscribeV4Route(params, "conversation/");
    },

    async resyncConversationV4(params: OrvletAgentConversationResyncParams) {
      return resyncV4Route(params, "conversation/");
    },

    async sendConversationCommandV4(params: OrvletAgentConversationCommandParams) {
      // specs/request-replay.md: a re-sent command id returns the first execution's result instead of running
      // twice; stored results are freed only by the client's acknowledgement or restated unresolved ids.
      const replayCache = commandReplayCacheFor(params);
      if (params.ackedCommandIds?.length) replayCache.acknowledge(params.ackedCommandIds);
      if (params.unresolvedCommandIds) {
        replayCache.restateUnresolved([...params.unresolvedCommandIds, params.envelope.commandId]);
      }
      return replayCache.run(params.envelope.commandId, async () => {
      // Per-action takeover (specs/takeover-audit.md): the user's answer to a browser/computer-use
      // ask is relayed through this command. Record who decided it before the agent receives it.
      if (options?.takeoverService && params.envelope.type === "resolveInteraction") {
        const payload = params.envelope.payload as {
          interactionId?: unknown;
          answer?: { optionId?: unknown };
        };
        if (typeof payload.interactionId === "string" && typeof payload.answer?.optionId === "string") {
          options.takeoverService.resolveApproval(payload.interactionId, payload.answer.optionId);
        }
      }
      const repairOwned = params.envelope.type === "appendRepairReceipt" ||
        ((params.envelope.type === "sendText" || params.envelope.type === "sendDesignImplementation") &&
          (params.envelope.payload as { repairOwner?: unknown })?.repairOwner !== undefined);
      if (repairOwned && readTrustedOrvletAgentV4Connection(params)) {
        throw new Error("Repair input and history require the local task loop owner.");
      }
      // Repair must keep the observed runtime, not start another owner after a stop or restart.
      const client = repairOwned ? await getReadOnlyClient(params, "existing-only") : await getClient(params);
      const turnInput = repairOwned ? undefined : turnInputSubmissionOf(params);
      const settleTurnInput = turnInput ? await runBeforeTurnInput(turnInput) : () => {};
      const planPayload = params.envelope.payload as {
        planEnabled?: boolean;
        config?: { planEnabled?: boolean };
        firstInput?: { planEnabled?: boolean };
      };
      if (
        planPayload.planEnabled ||
        planPayload.config?.planEnabled ||
        planPayload.firstInput?.planEnabled
      ) {
        await ensureIndependentPlanSupport(client);
      }
      // RPC facade Remove the top that can be fake clientMode, Use again trusted carrier Injection host
      // the real value; host within adapter The line is still compatible clientMode.
      const commandClientMode =
        readTrustedOrvletAgentV4Connection(params)?.clientMode ??
        params.clientMode ??
        "desktop-continuous";
      if (
        params.envelope.type === "createSession" &&
        (params.envelope.payload as { temporary?: unknown }).temporary === true
      ) {
        await ensureTemporarySessionSupport(client);
      }
      if (
        params.envelope.type === "createSession" &&
        typeof (params.envelope.payload as { agentProfile?: unknown }).agentProfile === "string"
      ) {
        await ensureAgentProfileSupport(client);
      }
      if (
        params.envelope.type === "createSession" &&
        (params.envelope.payload as { permissionProfile?: unknown }).permissionProfile !== undefined
      ) {
        await ensurePermissionProfileSupport(client);
      }
      if (
        params.envelope.type === "createSession" &&
        (params.envelope.payload as { externalAgent?: unknown }).externalAgent !== undefined
      ) {
        await ensureExternalAgentSupport(client);
      }
      if (params.envelope.type === "createSession") {
        // V4 Pre-heating plan goes straight command forwarding; new session just needs to wait before creating Account Config,
        // Orvlet Built-in / Personal has been Worker process Registry Self arranged.
        await ensureAccountProviderConfigSynced({
          client,
          reason: "v4_command_create_session",
          workspace: params,
        });
      }
      let envelope = await buildConversationCommandEnvelope(params);
      // Pasted secrets (row 2619): a key in the message is stored here and the agent only ever sees a placeholder.
      if (options?.protectPastedSecrets) {
        const protect = (text: string) => options.protectPastedSecrets!(text).catch(() => text);
        if (envelope.type === "sendText") {
          const payload = envelope.payload as { text?: unknown };
          if (typeof payload.text === "string") {
            const protectedText = await protect(payload.text);
            if (protectedText !== payload.text) envelope = { ...envelope, payload: { ...payload, text: protectedText } } as typeof envelope;
          }
        } else if (envelope.type === "createSession") {
          // A new task's first message travels with the create command.
          const payload = envelope.payload as { firstInput?: { text?: unknown } };
          if (typeof payload.firstInput?.text === "string") {
            const protectedText = await protect(payload.firstInput.text);
            if (protectedText !== payload.firstInput.text) {
              envelope = { ...envelope, payload: { ...payload, firstInput: { ...payload.firstInput, text: protectedText } } } as typeof envelope;
            }
          }
        }
      }
      // Automatic attachment-to-CLI .txt sidecar handoff (row 3294, specs/document-text-extraction.md):
      // runs only for local workspaces so remote paths are never read on this Host, never mutates originals,
      // and falls back cleanly on any extraction failure.
      if (!(params.workspaceIdentity && isRemoteWorkspaceIdentity(params.workspaceIdentity))) {
        if (envelope.type === "sendText") {
          const payload = envelope.payload as { text?: unknown; attachments?: readonly Record<string, unknown>[] };
          if (typeof payload.text === "string" && payload.attachments?.length) {
            const handoff = await prepareAttachmentSidecarHandoff(payload.attachments, {
              workspacePath: params.workspacePath,
              promptContent: payload.text,
            });
            if (handoff.promptContent !== payload.text) {
              envelope = { ...envelope, payload: { ...payload, text: handoff.promptContent } } as typeof envelope;
            }
          }
        } else if (envelope.type === "createSession") {
          const payload = envelope.payload as { firstInput?: { text?: unknown; attachments?: readonly Record<string, unknown>[] } };
          if (typeof payload.firstInput?.text === "string" && payload.firstInput.attachments?.length) {
            const handoff = await prepareAttachmentSidecarHandoff(payload.firstInput.attachments, {
              workspacePath: params.workspacePath,
              promptContent: payload.firstInput.text,
            });
            if (handoff.promptContent !== payload.firstInput.text) {
              envelope = {
                ...envelope,
                payload: { ...payload, firstInput: { ...payload.firstInput, text: handoff.promptContent } },
              } as typeof envelope;
            }
          }
        }
      }
      if ((envelope.type === "sendText" || envelope.type === "sendDesignImplementation") && envelope.sessionId) {
        const payload = commandPayloadSchemas[envelope.type as "sendText" | "sendDesignImplementation"].parse(envelope.payload);
        const browserAmbientContext = await collectBrowserAmbientContext(
          options?.browserControlExecutor,
          {
            sessionId: envelope.sessionId,
            workspacePath: params.workspacePath,
            ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
            ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
            clientMode: commandClientMode,
          },
        );
        if (browserAmbientContext) {
          envelope = {
            ...envelope,
            payload: { ...payload, browserAmbientContext },
          };
        }
      }
      let ack: CommandAck;
      try {
        ack = await client.request(V4_METHODS.command, envelope, commandAckSchema);
      } catch (error) {
        settleTurnInput({ accepted: false });
        throw error;
      }
      settleTurnInput(turnInputOutcomeOf(ack));
      if (options?.onUserMessage && (ack.status === "accepted" || ack.status === "duplicate")) {
        const body = envelope.payload as { automationId?: unknown; freshProviderSession?: unknown; repairOwner?: unknown; firstInput?: unknown } | undefined;
        // A new task's first message travels with createSession, whose task id comes back in the ack.
        const taskId = envelope.sessionId ?? (ack.result?.type === "createSession" ? ack.result.sessionId : undefined);
        const isUserSend =
          (envelope.type === "sendText" ||
            envelope.type === "sendGoalCommand" ||
            envelope.type === "sendDesignImplementation" ||
            (envelope.type === "createSession" && body?.firstInput !== undefined)) &&
          !body?.automationId && !body?.freshProviderSession && !body?.repairOwner;
        if (taskId && isUserSend) {
          options.onUserMessage({
            taskId,
            workspacePath: params.workspacePath,
            ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
            at: Date.now(),
          });
        }
      }
      if (envelope.sessionId && SETTLED_RESOLVE_ACK_STATUSES.has(ack.status)) {
        if (envelope.type === "resolveInteraction") {
          const interactionId = (envelope.payload as { interactionId?: unknown } | undefined)?.interactionId;
          if (typeof interactionId === "string") forgetSessionInteractions(params, envelope.sessionId, interactionId);
        } else if (envelope.type === "stop" && ack.status === "accepted") {
          forgetSessionInteractions(params, envelope.sessionId);
        }
      }
      // Prompt command in committed TurnStarted or committed WorkspaceHookReviewRequested
      // No one authority Returns after arrival; artificial inspection cannot be occupied Host RPC, Continue to use the unified default
      // timeout/watchdog. Relief to the audit area deadline It will only hide the serial contract team dead locks.
      // duplicate Only proof commandId It has been addressed, not proof that its goal is still present session The configuration.
      // previous B Command has been cut by the user C When repaid, you can not borrow duplicate Replace the derivative back B.
      return ack;
      });
    },

    async queryConversationCommandsV4(params: OrvletAgentCommandsQueryParams) {
      if (!readTrustedOrvletAgentV4Connection(params)) {
        throw new Error("fault.command.queryConnectionUntrusted");
      }
      const query = commandsQueryParamsSchema.parse({ commands: params.commands });
      const client = await getReadOnlyClient(params);
      return client.request(V4_METHODS.commandsQuery, query, commandsQueryResultSchema);
    },

    async attachmentBeginV4(params: OrvletAgentAttachmentBeginParams) {
      const trusted = readTrustedOrvletAgentV4Connection(params);
      if (!trusted) throw new Error("fault.attachment.connectionUntrusted");
      const client = await getClient(params);
      const wireParams = {
        connectionId: trusted.connectionId,
        uploadId: params.uploadId,
        sessionId: params.sessionId,
        fileName: params.fileName,
        mime: params.mime,
        totalBytes: params.totalBytes,
        totalChunks: params.totalChunks,
        checksum: params.checksum,
      };
      assertV4AttachmentNdjsonEnvelope(V4_METHODS.attachmentBegin, wireParams);
      return client.request(V4_METHODS.attachmentBegin, wireParams, v4AttachmentBeginResultSchema);
    },

    async attachmentChunkV4(params: OrvletAgentAttachmentChunkParams) {
      const trusted = readTrustedOrvletAgentV4Connection(params);
      if (!trusted) throw new Error("fault.attachment.connectionUntrusted");
      const client = await getClient(params);
      const wireParams = {
        connectionId: trusted.connectionId,
        uploadId: params.uploadId,
        sessionId: params.sessionId,
        chunkIndex: params.chunkIndex,
        dataBase64: params.dataBase64,
      };
      assertV4AttachmentNdjsonEnvelope(V4_METHODS.attachmentChunk, wireParams);
      return client.request(V4_METHODS.attachmentChunk, wireParams, v4AttachmentChunkResultSchema);
    },

    async attachmentCommitV4(params: OrvletAgentAttachmentTerminalParams) {
      const trusted = readTrustedOrvletAgentV4Connection(params);
      if (!trusted) throw new Error("fault.attachment.connectionUntrusted");
      const client = await getClient(params);
      const wireParams = {
        connectionId: trusted.connectionId,
        uploadId: params.uploadId,
        sessionId: params.sessionId,
      };
      assertV4AttachmentNdjsonEnvelope(V4_METHODS.attachmentCommit, wireParams);
      return client.request(
        V4_METHODS.attachmentCommit,
        wireParams,
        v4AttachmentCommitResultSchema,
      );
    },

    async attachmentAbortV4(params: OrvletAgentAttachmentTerminalParams) {
      const trusted = readTrustedOrvletAgentV4Connection(params);
      if (!trusted) throw new Error("fault.attachment.connectionUntrusted");
      const client = await getClient(params);
      const wireParams = {
        connectionId: trusted.connectionId,
        uploadId: params.uploadId,
        sessionId: params.sessionId,
      };
      assertV4AttachmentNdjsonEnvelope(V4_METHODS.attachmentAbort, wireParams);
      await client.request(V4_METHODS.attachmentAbort, wireParams, v4AttachmentAbortResultSchema);
    },

    async attachmentReadV4(params: OrvletAgentAttachmentReadParams) {
      if (!readTrustedOrvletAgentV4Connection(params)) {
        throw new Error("fault.attachment.readConnectionUntrusted");
      }
      const wireParams = v4AttachmentReadParamsSchema.parse({
        sessionId: params.sessionId,
        ref: params.ref,
        ...(params.target ? { target: params.target } : {}),
        ...(params.attachmentIndex !== undefined
          ? { attachmentIndex: params.attachmentIndex }
          : {}),
        offset: params.offset,
        limit: params.limit,
      });
      const client = await getReadOnlyClient(params);
      return client.request(V4_METHODS.attachmentRead, wireParams, v4AttachmentReadResultSchema);
    },

    async conversationAttachmentReadV4(params: OrvletAgentConversationAttachmentReadParams) {
      if (!readTrustedOrvletAgentV4Connection(params)) {
        throw new OrvletAttachmentFaultError(
          ORVLET_ATTACHMENT_FAULT_CODES.shareReadConnectionUntrusted,
        );
      }
      const wireParams = v4ConversationAttachmentReadParamsSchema.parse({
        sessionId: params.sessionId,
        ref: params.ref,
        target: params.target,
        attachmentIndex: params.attachmentIndex,
        offset: params.offset,
        limit: params.limit,
        ...(params.readOnlyShare ? { readOnlyShare: true, ...(params.binding ? { binding: params.binding } : {}) } : {}),
      });
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationAttachmentRead,
        wireParams,
        v4ConversationAttachmentReadResultSchema,
      );
    },

    async conversationAttachmentStatV4(params: OrvletAgentConversationAttachmentStatParams) {
      if (!readTrustedOrvletAgentV4Connection(params)) {
        throw new OrvletAttachmentFaultError(
          ORVLET_ATTACHMENT_FAULT_CODES.shareStatConnectionUntrusted,
        );
      }
      const wireParams = v4ConversationAttachmentStatParamsSchema.parse({
        sessionId: params.sessionId,
        ref: params.ref,
        target: params.target,
        attachmentIndex: params.attachmentIndex,
      });
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationAttachmentStat,
        wireParams,
        v4ConversationAttachmentStatResultSchema,
      );
    },

    async attachmentPreviewSourceV4(params: OrvletAgentAttachmentPreviewSourceParams) {
      const trusted = readTrustedOrvletAgentV4Connection(params);
      if (!trusted) throw new Error("fault.attachment.previewSourceConnectionUntrusted");
      if (trusted.clientMode !== "desktop-continuous" || params.remoteSessionId) {
        return { kind: "chunked" } as const;
      }
      const wireParams = v4AttachmentPreviewSourceParamsSchema.parse({
        sessionId: params.sessionId,
        ref: params.ref,
        ...(params.target ? { target: params.target } : {}),
        ...(params.attachmentIndex !== undefined
          ? { attachmentIndex: params.attachmentIndex }
          : {}),
        clientMode: trusted.clientMode,
      });
      const client = await getReadOnlyClient(params);
      const source = await client.request(
        V4_METHODS.attachmentPreviewSource,
        wireParams,
        v4AttachmentPreviewSourceResultSchema,
      );
      if (source.kind !== "local_path") return source;
      if (!options?.authorizeLocalMediaPreviewPath) {
        throw new Error("fault.attachment.previewPathAuthorizationUnavailable");
      }
      return {
        ...source,
        path: await options.authorizeLocalMediaPreviewPath(source.path),
      };
    },

    // Page of page: Read only query Transmitted (excess time re-signed, no subscription status).
    async conversationRowsRangeV4(params: OrvletAgentConversationRowsRangeParams) {
      const trusted = readTrustedOrvletAgentV4Connection(params);
      if (!trusted) throw new Error("fault.conversation.rowsRangeConnectionUntrusted");
      const client = await getReadOnlyClient(params, params.runtimePolicy);
      const result = await client.request(
        V4_METHODS.conversationRowsRange,
        {
          sessionId: params.sessionId,
          clientMode: trusted.clientMode,
          ...(params.beforeRowId !== undefined ? { beforeRowId: params.beforeRowId } : {}),
          limit: params.limit,
          ...(params.sharePage ? { sharePage: params.sharePage } : {}),
        },
        v4ConversationRowsRangeResultSchema,
      );
      if (params.runtimePolicy === "existing-only" && await getReadOnlyClient(params, "existing-only") !== client) {
        throw createRuntimeUnavailableError(params);
      }
      return result;
    },

    // Read-only plan directory along existing workspace attachment Not to build new runtime.
    async conversationPlansV4(params: OrvletAgentConversationPlansParams) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationPlans,
        { sessionId: params.sessionId },
        v4ConversationPlansResultSchema,
      );
    },

    // workflow run Event log: also read-only query, along the existing workspace attachment and transmitted.
    // The page occurs in the storage layer ( JournalStorePort.listEvents with afterSequence/limit), There is no cutting;
    // in RPC The layer is equal to each double of a page journal Read into memory.
    async conversationWorkflowRunEventsV4(params: OrvletAgentConversationWorkflowRunEventsParams) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationWorkflowRunEvents,
        {
          sessionId: params.sessionId,
          runId: params.runId,
          ...(params.afterSequence !== undefined ? { afterSequence: params.afterSequence } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        },
        v4ConversationWorkflowRunEventsResultSchema,
      );
    },

    async conversationRepairBoundaryV4(params) {
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(V4_METHODS.conversationRepairBoundary, {
        sessionId: params.sessionId,
        workspace: { workspacePath: params.workspacePath,
          ...(params.workspaceIdentity?.trim() ? { workspaceIdentity: params.workspaceIdentity.trim() } : {}),
          workspaceKey: params.workspaceIdentity?.trim() || params.workspacePath },
      }, repairBoundaryResultSchema);
    },

    async conversationRepairReceiptsV4(params) {
      const client = await getReadOnlyClient(params);
      return client.request(V4_METHODS.conversationRepairReceipts, {
        sessionId: params.sessionId,
        workspace: {
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity?.trim() ? { workspaceIdentity: params.workspaceIdentity.trim() } : {}),
          workspaceKey: params.workspaceIdentity?.trim() || params.workspacePath,
        },
        ...(params.limit === undefined ? {} : { limit: params.limit }),
      }, repairHistoryResultSchema);
    },

    // workflow run The quote: journal-backed After the re-establishment ( workflowRuns Projects through the process do not survive).
    async conversationWorkflowRunsV4(params: OrvletAgentConversationWorkflowRunsParams) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationWorkflowRuns,
        {
          sessionId: params.sessionId,
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        },
        v4ConversationWorkflowRunsResultSchema,
      );
    },

    // dwf Three pages of the user’s product.
    // ⚠ The term: artifact = Screenshots published to the user to see the product, not run The top return value.
    // Three and plans / workflowRunEvents Same family: read-only, unstated, overtimed and safe. Read-only clean.
    async conversationWorkflowRunArtifactsV4(
      params: OrvletAgentConversationWorkflowRunArtifactsParams,
    ) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationWorkflowRunArtifacts,
        { sessionId: params.sessionId, runId: params.runId },
        v4ConversationWorkflowRunArtifactsResultSchema,
      );
    },

    // Number of signs: limit lack of district and district CLI on the side
    // of the network, there is only a — and both of them once,
    // The same limit Later, different pages size will be found on both levels.
    async conversationWorkflowRunArtifactDataV4(
      params: OrvletAgentConversationWorkflowRunArtifactDataParams,
    ) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationWorkflowRunArtifactData,
        {
          sessionId: params.sessionId,
          runId: params.runId,
          artifactId: params.artifactId,
          ...(params.afterSequence !== undefined ? { afterSequence: params.afterSequence } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        },
        v4ConversationWorkflowRunArtifactDataResultSchema,
      );
    },

    // A part of a part (a part) ≤ 512 KiB), combined back renderer of hook.
    // All authorized CLI side of —
    // It is here id Only used in journal And it will never be a path.
    async conversationWorkflowRunArtifactReadV4(
      params: OrvletAgentConversationWorkflowRunArtifactReadParams,
    ) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationWorkflowRunArtifactRead,
        {
          sessionId: params.sessionId,
          runId: params.runId,
          artifactId: params.artifactId,
          version: params.version,
          offset: params.offset,
          limit: params.limit,
        },
        v4ConversationWorkflowRunArtifactReadResultSchema,
      );
    },

    // dwf workspace transcript Two of the members of the family:
    // Read-only, stateless, time-limited, read-only safe. maxBytes Lack of district and district CLI on the network side.
    async conversationWorkflowRunWorkspaceV4(
      params: OrvletAgentConversationWorkflowRunWorkspaceParams,
    ) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationWorkflowRunWorkspace,
        { sessionId: params.sessionId, runId: params.runId },
        v4ConversationWorkflowRunWorkspaceResultSchema,
      );
    },

    async conversationWorkflowRunNodeResultV4(
      params: OrvletAgentConversationWorkflowRunNodeResultParams,
    ) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationWorkflowRunNodeResult,
        {
          sessionId: params.sessionId,
          runId: params.runId,
          siteId: params.siteId,
          ordinal: params.ordinal,
          ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
        },
        v4ConversationWorkflowRunNodeResultResultSchema,
      );
    },

    async backgroundBashOutputV4(params: OrvletAgentBackgroundBashOutputParams) {
      if (!readTrustedOrvletAgentV4Connection(params))
        throw new Error("fault.bashOutput.connectionUntrusted");
      const wireParams = v4BackgroundBashOutputParamsSchema.parse({
        sessionId: params.sessionId,
        workId: params.workId,
      });
      try {
        const client = await getReadOnlyClient(params, "existing-only");
        return await client.request(
          V4_METHODS.backgroundBashOutput,
          wireParams,
          backgroundBashOutputResultSchema,
        );
      } catch (error) {
        if (isProtocolMethodNotFoundError(error))
          return { kind: "unsupported", workId: params.workId };
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === ORVLET_AGENT_RUNTIME_UNAVAILABLE_CODE
        ) {
          return { kind: "unavailable", workId: params.workId };
        }
        throw error;
      }
    },

    async conversationFileChangesV4(params: OrvletAgentConversationFileChangesParams) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationFileChanges,
        {
          sessionId: params.sessionId,
          target: params.target,
          baseRevision: params.baseRevision,
          baseLogEpoch: params.baseLogEpoch,
        },
        v4ConversationFileChangesResultSchema,
      );
    },

    async conversationCheckpointsV4(params: OrvletAgentConversationCheckpointsParams) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationCheckpoints,
        { sessionId: params.sessionId },
        v4ConversationCheckpointsResultSchema,
      );
    },

    async conversationCheckpointRestorePreviewV4(
      params: OrvletAgentConversationCheckpointRestorePreviewParams,
    ) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationCheckpointRestorePreview,
        { sessionId: params.sessionId, checkpointId: params.checkpointId },
        v4ConversationCheckpointRestorePreviewResultSchema,
      );
    },

    async conversationCheckpointFileStateV4(
      params: OrvletAgentConversationCheckpointRestorePreviewParams,
    ) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationCheckpointFileState,
        { sessionId: params.sessionId, checkpointId: params.checkpointId },
        v4ConversationCheckpointFileStateResultSchema,
      );
    },

    async conversationFileRewindPreviewV4(params: OrvletAgentConversationFileRewindPreviewParams) {
      const client = await getReadOnlyClient(params);
      return client.request(
        V4_METHODS.conversationFileRewindPreview,
        {
          sessionId: params.sessionId,
          target: params.target,
          baseRevision: params.baseRevision,
          baseLogEpoch: params.baseLogEpoch,
        },
        v4ConversationFileRewindPreviewResultSchema,
      );
    },

    onDynamicConversationFrame(params: OrvletAgentWorkspaceTarget) {
      return getConversationFrameEmitter(params).event;
    },

    // ── sessions-index Channel (List Activity): Repeat conversationSubscribe RPC,
    // by topic Preview by CLI server Division ──

    async subscribeSessionsIndexV4(params: OrvletAgentSessionsIndexSubscribeParams) {
      // The side bar will register all at the same time restored workspace. Passive subscription if you use the Start Type client,
      // workspace The number will increase directly CLI the number; existing-only Lack of runtime Only time to enter dormant.
      const client = await getReadOnlyClient(params, params.runtimePolicy);
      const connection = resolveV4Connection(params, v4ConnectionIdFor(params.subscriberScope));
      const topic = sessionsIndexTopic(resolveWorkspaceKey(params));
      // 3.3.6 of CLI session Not written remote workspace_id, The same version host task index
      // It is complete identity Upgrade must be used at the current time workspaceKey below taskId The proof of belonging;
      // It is prohibited to only workspacePath Transmitted to CLI, Otherwise the path is different SSH/WSL authority They recognize history.
      let legacyTaskIds: string[] = [];
      if (supportsLegacyRemoteTaskAllowlist(params.workspaceIdentity)) {
        try {
          legacyTaskIds = (
            await automationTaskIndexRepo.listTaskMetas({
              workspacePath: params.workspacePath,
              workspaceIdentity: params.workspaceIdentity,
              provider: ORVLET_AGENT_PROVIDER,
            })
          )
            .slice(0, MAX_LEGACY_TASK_IDS_PER_SUBSCRIBE)
            .map((task) => task.taskId);
        } catch (error) {
          // The attribution certificate is only used for upgrading migration; task index Unavailable to be complete
          // identity of 3.4 Sessions go strictly query, not allowing compatible reading failure to become unavailable throughout the list.
          logger.warn(undefined, "Read the remote history assignment to proof failure, continue to strictly identity Subscribe to", {
            error: error instanceof Error ? error.message : String(error),
            event: "sessions_index.legacy_remote_allowlist_read_failed",
            workspaceIdentity: params.workspaceIdentity,
            workspacePath: params.workspacePath,
          });
        }
      }
      const result = await client.request(
        V4_METHODS.conversationSubscribe,
        {
          topic,
          connectionId: connection.connectionId,
          clientMode: connection.clientMode,
          ...(legacyTaskIds.length > 0 ? { legacyTaskIds } : {}),
          ...(params.base ? { base: params.base } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        },
        v4SessionsIndexSubscribeResultSchema,
      );
      rememberV4SubscriptionRoute(
        params,
        topic,
        result.ack.subscriptionId,
        connection.connectionId,
      );
      return result;
    },

    async unsubscribeSessionsIndexV4(params: OrvletAgentConversationUnsubscribeParams) {
      await unsubscribeV4Route(params, "sessions-index/");
    },

    async resyncSessionsIndexV4(params: OrvletAgentConversationResyncParams) {
      return resyncV4Route(params, "sessions-index/");
    },

    onDynamicSessionsIndexFrame(params: OrvletAgentWorkspaceTarget) {
      return getSessionsIndexFrameEmitter(params).event;
    },

    // ── workspace-config Channel (configuration directory activity): reuse conversationSubscribe RPC,
    // by topic Preview by CLI server Division ──

    async subscribeWorkspaceConfigV4(params: OrvletAgentWorkspaceConfigSubscribeParams) {
      const client = await getReadOnlyClient(params, params.runtimePolicy);
      const connection = resolveV4Connection(params, v4ConnectionIdFor(params.subscriberScope));
      const topic = workspaceConfigTopic(resolveWorkspaceKey(params));
      const result = await client.request(
        V4_METHODS.conversationSubscribe,
        {
          topic,
          connectionId: connection.connectionId,
          clientMode: connection.clientMode,
          ...(params.base ? { base: params.base } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        },
        v4WorkspaceConfigSubscribeResultSchema,
      );
      rememberV4SubscriptionRoute(
        params,
        topic,
        result.ack.subscriptionId,
        connection.connectionId,
      );
      return result;
    },

    async unsubscribeWorkspaceConfigV4(params: OrvletAgentConversationUnsubscribeParams) {
      await unsubscribeV4Route(params, "workspace-config/");
    },

    async resyncWorkspaceConfigV4(params: OrvletAgentConversationResyncParams) {
      return resyncV4Route(params, "workspace-config/");
    },

    onDynamicWorkspaceConfigFrame(params: OrvletAgentWorkspaceTarget) {
      return getWorkspaceConfigFrameEmitter(params).event;
    },



    // (CLI Replacement of the process: Replacement process process manager; v4 The subscriber ( task-index
    // syncer and then re-establish subscribe — the subscription lives in
    // CLI process memory, change generation is quiet disappearance.
    onAgentRuntimeRestarted(listener) {
      return processManager.onRuntimeRestarted(listener);
    },

    onAgentRuntimeLifecycle(listener: (event: OrvletAgentRuntimeLifecycleEvent) => void) {
      return processManager.onRuntimeLifecycle(listener);
    },

    async disposeWorkspace(params): Promise<void> {
      const workspaceKey = resolveWorkspaceKey(params);
      // Release is not only to end the current process, but also to keep the already ranks provider-ready continuation Failure to work;
      // Otherwise it will be dispose After completing the same workspace of Agent Start again.
      cancelWaitingWorkspaceStartup(workspaceKey);
      clearV4SubscriptionRoutes(workspaceKey);
      const active = activeClientsByWorkspaceKey.get(workspaceKey);
      if (active) {
        invalidateWorkspaceClient(workspaceKey, active.client);
      } else {
        interactionPreferenceSyncByWorkspaceKey.delete(workspaceKey);
      }
      // The entrance was restartWorkspaceProcess used as runtime invalidation, not is
      // workspace/service true teardown. destroyed workspace emitter They will be there UI/task-index
      // listener permanently attached to the dead object; emitters Only by disposeLocalState/disposeAll to release.
      await processManager.disposeWorkspace(params);
    },

    disposeAll(): void {
      processManager.disposeAll();
      pluginProcessManager.disposeAll();
      mcpStatusProcessManager.disposeAll();
      // automation Specialized AutomationRepo / TaskIndexRepo each holding tasks-index.sqlite
      // Connect handle, dispose You have to take the word, otherwise Windows The word is suspended (temporary directory cleaning collision) EBUSY)
      automationRepo.close();
      automationTaskIndexRepo.close();
      disposeLocalState();
    },

    async disposeAllAndWait(): Promise<void> {
      await Promise.all([
        processManager.disposeAllAndWait(),
        pluginProcessManager.disposeAllAndWait(),
        mcpStatusProcessManager.disposeAllAndWait(),
      ]);
      automationRepo.close();
      automationTaskIndexRepo.close();
      disposeLocalState();
    },
  };
  // Host-internal: never on the RPC surface, so the handoff token stays in the Host (specs/terminal-handoff.md).
  agentInternalPorts.set(service, {
    async createProfiledAutomation(params) {
      return automationService.create({
        ...toAutomationCreateParams(params),
        agentProfile: params.agentProfile,
        ...(params.targetTaskId ? { targetTaskId: params.targetTaskId } : {}),
      });
    },
    async createTaskBoundAutomation(params) {
      return automationService.create({ ...toAutomationCreateParams(params), targetTaskId: params.targetTaskId });
    },
    async terminalHandoffGrant(params) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.sessionTerminalHandoff,
        { op: "grant", sessionId: params.sessionId },
        terminalHandoffGrantResultSchema,
      );
    },
    async terminalHandoffRelease(params) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.sessionTerminalHandoff,
        { op: "release", sessionId: params.sessionId, token: params.token },
        terminalHandoffReleaseResultSchema,
      );
    },
    async terminalHandoffBind(params) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.sessionTerminalHandoff,
        { op: "bind", sessionId: params.sessionId, token: params.token, handoffId: params.handoffId, ownerPid: params.ownerPid },
        terminalHandoffBindResultSchema,
      );
    },
    async terminalHandoffInspect(params) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.sessionTerminalHandoff,
        { op: "inspect", sessionId: params.sessionId, handoffId: params.handoffId, ownerPid: params.ownerPid },
        terminalHandoffInspectResultSchema,
      );
    },
    async terminalHandoffReleaseRecovered(params) {
      const client = await getReadOnlyClient(params);
      return client.request(
        orvletProtocolMethods.sessionTerminalHandoff,
        { op: "releaseRecovered", sessionId: params.sessionId, handoffId: params.handoffId, ownerPid: params.ownerPid },
        terminalHandoffReleaseResultSchema,
      );
    },
  });
  return service;
}
