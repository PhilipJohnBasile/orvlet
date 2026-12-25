import { CODE_SEARCH_METHOD } from "@orvlet/shared";
import { CHANGE_REVIEW_METHOD } from "@orvlet/shared/change-review";
import { ROOM_TURN_APPROVAL_METHOD, ROOM_TURN_METHOD } from "@orvlet/shared/model-rooms";
import {
  orvletExtensionsMethods,
  orvletMcpAppMethods,
  orvletLiveArtifactMethods,
  orvletMcpAppsPageMethods,
  orvletMcpInspectMethods,
  orvletMcpResourceMethods,
  orvletMemoryReviewMethods,
  orvletTaskHistoryMethods,
  orvletPermissionRulesMethods,
  orvletProtocolMethods,
  type OrvletProtocolRequest,
} from "@orvlet/shared";
import { V4_METHODS } from "@orvlet/shared/orvlet-protocol-v4";
import { ProtocolRequestError } from "./server-types.js";
import type { ProtocolDispatchOwner } from "./server-operation-contracts.js";
import { dispatchV4ProtocolRequest } from "./server-dispatch-v4.js";
import { dispatchSessionsProtocolRequest } from "./server-dispatch-sessions.js";
import { dispatchWorkspaceProtocolRequest } from "./server-dispatch-workspace.js";
import { dispatchToolsProtocolRequest } from "./server-dispatch-tools.js";
import { dispatchPluginsProtocolRequest } from "./server-dispatch-plugins.js";
import { dispatchMemoryReviewProtocolRequest } from "./server-dispatch-memory.js";
import { dispatchTaskHistoryProtocolRequest } from "./server-dispatch-task-history.js";

export function dispatchProtocolRequest(owner: ProtocolDispatchOwner, request: OrvletProtocolRequest): Promise<unknown> {
  switch (request.method) {
    case V4_METHODS.connectionFlow:
    case V4_METHODS.conversationSubscribe:
    case V4_METHODS.conversationResync:
    case V4_METHODS.conversationUnsubscribe:
    case V4_METHODS.conversationRowsRange:
    case V4_METHODS.conversationPlans:
    case V4_METHODS.backgroundBashOutput:
    case V4_METHODS.conversationFileChanges:
    case V4_METHODS.conversationFileRewindPreview:
    case V4_METHODS.conversationCheckpoints:
    case V4_METHODS.conversationCheckpointRestorePreview:
    case V4_METHODS.conversationCheckpointFileState:
    case V4_METHODS.conversationWorkflowRunEvents:
    case V4_METHODS.conversationWorkflowRuns:
    case V4_METHODS.conversationRepairBoundary:
    case V4_METHODS.conversationRepairReceipts:
    case V4_METHODS.conversationWorkflowRunArtifacts:
    case V4_METHODS.conversationWorkflowRunArtifactData:
    case V4_METHODS.conversationWorkflowRunArtifactRead:
    case V4_METHODS.conversationWorkflowRunWorkspace:
    case V4_METHODS.conversationWorkflowRunNodeResult:
    case V4_METHODS.attachmentBegin:
    case V4_METHODS.attachmentChunk:
    case V4_METHODS.attachmentCommit:
    case V4_METHODS.attachmentAbort:
    case V4_METHODS.attachmentRead:
    case V4_METHODS.conversationAttachmentRead:
    case V4_METHODS.conversationAttachmentStat:
    case V4_METHODS.attachmentPreviewSource:
    case V4_METHODS.usageStats:
    case V4_METHODS.conversationUsage:
    case V4_METHODS.command:
    case V4_METHODS.commandsQuery:
      return dispatchV4ProtocolRequest(owner, request);
    case orvletProtocolMethods.sessionCreate:
    case orvletProtocolMethods.sessionResume:
    case orvletProtocolMethods.sessionList:
    case orvletProtocolMethods.sessionSubagents:
    case orvletProtocolMethods.sessionRead:
    case orvletProtocolMethods.sessionMessages:
    case orvletProtocolMethods.sessionEvents:
    case orvletProtocolMethods.sessionSubscribe:
    case orvletProtocolMethods.sessionSend:
    case orvletProtocolMethods.sessionStop:
    case orvletProtocolMethods.sessionCancelBackgroundTask:
    case orvletProtocolMethods.sessionFork:
    case orvletProtocolMethods.sessionCompact:
    case orvletProtocolMethods.sessionGoal:
    case orvletProtocolMethods.sessionSetModel:
    case orvletProtocolMethods.sessionSetThoughtLevel:
    case orvletProtocolMethods.sessionSetMode:
    case orvletProtocolMethods.sessionSetOutputStyle:
    case orvletProtocolMethods.sessionSetPhoneControl:
    case orvletProtocolMethods.sessionClose:
      return dispatchSessionsProtocolRequest(owner, request);
    case orvletProtocolMethods.workspaceReadPresentation:
    case orvletProtocolMethods.workspaceHookTrustGrant:
    case orvletProtocolMethods.workspaceUpdateInteractionPreferences:
    case orvletProtocolMethods.workspaceUpdateModelIoPreferences:
    case orvletProtocolMethods.workspaceUpdateCompactionPreferences:
    case orvletProtocolMethods.workspaceUpdateDynamicWorkflowPolicy:
    case orvletProtocolMethods.workspaceGenerateText:
    case orvletProtocolMethods.workspaceCancelGenerateText:
    case orvletProtocolMethods.workspacePowerResumed:
    case ROOM_TURN_METHOD:
    case ROOM_TURN_APPROVAL_METHOD:
    case CHANGE_REVIEW_METHOD:
      return dispatchWorkspaceProtocolRequest(owner, request);
    case orvletProtocolMethods.providerTestModelConnectivity:
    case orvletMcpAppMethods.readResource:
    case orvletMcpAppMethods.callTool:
    case orvletMcpResourceMethods.listResources:
    case orvletMcpAppMethods.callResult:
    case orvletMcpAppMethods.setPageTools:
    case orvletLiveArtifactMethods.callTool:
    case orvletLiveArtifactMethods.callResult:
    case orvletProtocolMethods.mcpList:
    case orvletMcpInspectMethods.inspect:
    case orvletMcpInspectMethods.callTool:
    case orvletMcpInspectMethods.signOut:
    case orvletMcpInspectMethods.approveToolDefinition:
    case orvletMcpAppsPageMethods.listApps:
    case orvletMcpAppsPageMethods.readResource:
    case orvletMcpAppsPageMethods.callTool:
      return dispatchToolsProtocolRequest(owner, request);
    // Settings → Memory review (specs/memory-review-corrections.md).
    case orvletMemoryReviewMethods.review:
    case orvletMemoryReviewMethods.revise:
    case orvletMemoryReviewMethods.sourcesDeleted:
      return dispatchMemoryReviewProtocolRequest(owner, request);
    // Deleting a task's history (specs/task-history-deletion.md).
    case orvletTaskHistoryMethods.delete:
      return dispatchTaskHistoryProtocolRequest(owner, request);
    case orvletProtocolMethods.pluginsList:
    case orvletProtocolMethods.pluginsReferenceCatalogWithCategory:
    case orvletProtocolMethods.pluginsReferenceCatalog:
    case orvletProtocolMethods.skillsReferenceCatalog:
    case orvletProtocolMethods.auditList:
    case orvletProtocolMethods.auditSignTaskBundleReceipt:
    case orvletProtocolMethods.auditVerify:
    case orvletProtocolMethods.commandDryRun:
    case orvletPermissionRulesMethods.get:
    case orvletPermissionRulesMethods.update:
    case orvletPermissionRulesMethods.test:
    case orvletPermissionRulesMethods.propose:
    case orvletPermissionRulesMethods.scopePreview:
    case CODE_SEARCH_METHOD:
    case orvletExtensionsMethods.list:
    case orvletExtensionsMethods.update:
    case orvletExtensionsMethods.widgets:
    case orvletExtensionsMethods.test:
    case orvletProtocolMethods.workflowsList:
    case orvletProtocolMethods.workflowsGet:
    case orvletProtocolMethods.workflowsUpdateMeta:
    case orvletProtocolMethods.workflowsDelete:
    case orvletProtocolMethods.workflowsRuns:
    case orvletProtocolMethods.workflowsMove:
    case orvletProtocolMethods.workflowsCheck:
    case orvletProtocolMethods.workflowsSave:
    case orvletProtocolMethods.workflowsVersions:
    case orvletProtocolMethods.workflowsGetVersion:
    case orvletProtocolMethods.workflowsRestoreVersion:
    case orvletProtocolMethods.pluginsSetEnabled:
    case orvletProtocolMethods.pluginsOverview:
    case orvletProtocolMethods.processChildProcesses:
    case orvletProtocolMethods.runtimeCapabilities:
    case orvletProtocolMethods.pluginsMarketplaceAdd:
    case orvletProtocolMethods.pluginsMarketplaceRemove:
    case orvletProtocolMethods.pluginsMarketplaceRestoreDefaults:
    case orvletProtocolMethods.pluginsMarketplaceUpdate:
    case orvletProtocolMethods.pluginsInstall:
    case orvletProtocolMethods.pluginsCancelOperation:
    case orvletProtocolMethods.pluginsUninstall:
    case orvletProtocolMethods.pluginsUpdate:
    case orvletProtocolMethods.pluginsRestoreBuiltin:
    case orvletProtocolMethods.pluginsConfigure:
    case orvletProtocolMethods.pluginsResetConfig:
    case orvletProtocolMethods.pluginsValidate:
    case orvletProtocolMethods.pluginsDescribe:
    case orvletProtocolMethods.usageStats:
    case orvletProtocolMethods.sessionDebug:
    case orvletProtocolMethods.sessionLastModelRequest:
    case orvletProtocolMethods.sessionEstimateResume:
    case orvletProtocolMethods.sessionProviderRateLimits:
    case orvletProtocolMethods.sessionWarmPromptCache:
    case orvletProtocolMethods.sessionDraftReadAhead:
    case orvletProtocolMethods.sessionPrivacyFilterReveal:
    case orvletProtocolMethods.sessionMoveWorkspace:
    case orvletProtocolMethods.sessionTerminalHandoff:
    case orvletProtocolMethods.sessionCheckCitations:
    case orvletProtocolMethods.sessionUsage:
      return dispatchPluginsProtocolRequest(owner, request);
    default:
      return Promise.reject(new ProtocolRequestError(-32601, `Method not found: ${request.method}`));
  }
}
