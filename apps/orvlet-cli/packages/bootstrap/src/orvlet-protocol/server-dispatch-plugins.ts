import { moveSessionWorkspace } from "./session-workspace-move.js";
import { proposeProjectPermissionRulesOp } from "./permission-rule-proposals.js";
import { querySessionEstimateResume } from "./idle-cache-compaction.js";
import { CODE_SEARCH_METHOD, ORVLET_AGENT_AUTOMATION_EVENT_TRIGGER_KINDS } from "@orvlet/shared";
import { querySessionDebug } from "./session-debug.js";
import {
  draftReadAheadRequest,
  queryLastModelRequest,
  queryPrivacyFilterReveal,
  queryProviderRateLimits,
  warmSessionPromptCacheRequest,
} from "./last-model-request.js";
import {
  listAuditLogOp,
  signTaskBundleReceiptOp,
  verifyAuditLogOp,
} from "./audit-log.js";
import { dryRunCommandOp } from "./command-dry-run.js";
import { handleTerminalHandoff } from "./session-terminal-handoff.js";
import { checkSessionCitations } from "./citation-check-operation.js";
import {
  orvletExtensionsMethods,
  orvletPermissionRulesMethods,
  orvletProtocolMethods,
  type OrvletProtocolRequest,
} from "@orvlet/shared";
import { getTaskTokenUsage, getUsageStats } from "./server-operations.js";
import { listChildProcesses } from "./process-child-processes.js";
import {
  addPluginMarketplace,
  configurePlugin,
  describePlugin,
  getPluginsOverview,
  installPlugin,
  listPlugins,
  removePluginMarketplace,
  restoreDefaultPluginMarketplaces,
  resetPluginConfig,
  restoreBuiltinPlugin,
  setPluginEnabled,
  uninstallPlugin,
  updatePlugin,
  updatePluginMarketplace,
  validatePlugin,
} from "./plugins.js";
import { getPluginReferenceCatalog } from "./plugin-reference-catalog.js";
import { getSkillReferenceCatalog } from "./skill-reference-catalog.js";
import {
  deleteSavedWorkflowOp,
  getSavedWorkflowOp,
  listSavedWorkflowRunsOp,
  listSavedWorkflowsOp,
  moveSavedWorkflowOp,
  updateSavedWorkflowMetaOp,
} from "./saved-workflows.js";
import {
  checkSavedWorkflowScriptOp,
  getSavedWorkflowVersionOp,
  listSavedWorkflowVersionsOp,
  restoreSavedWorkflowVersionOp,
  saveSavedWorkflowScriptOp,
} from "./saved-workflow-editor.js";
import {
  getProjectPermissionRulesOp,
  testProjectPermissionRulesOp,
  previewApprovalScopeOp,
  updateProjectPermissionRulesOp,
} from "./permission-rules.js";
import { listExtensionsOp, listExtensionWidgetsOp, testExtensionOp, updateExtensionOp } from "./extensions.js";
import { codeSearchOp } from "./code-search.js";
import { ProtocolRequestError } from "./server-types.js";
import type { ProtocolDispatchOwner } from "./server-operation-contracts.js";

export async function dispatchPluginsProtocolRequest(owner: ProtocolDispatchOwner, request: OrvletProtocolRequest) {
  switch (request.method) {
      case orvletProtocolMethods.pluginsList:
        return await listPlugins(owner.context, request.params);
      case orvletProtocolMethods.pluginsReferenceCatalogWithCategory:
        return await getPluginReferenceCatalog(owner.context, request.params, true);
      case orvletProtocolMethods.pluginsReferenceCatalog:
        return await getPluginReferenceCatalog(owner.context, request.params);
      case orvletProtocolMethods.skillsReferenceCatalog:
        return await getSkillReferenceCatalog(owner.context, request.params);
      // Tamper-evident audit log (specs/audit-log.md).
      case orvletProtocolMethods.auditList:
        return await listAuditLogOp(owner.context, request.params);
      case orvletProtocolMethods.auditSignTaskBundleReceipt:
        return await signTaskBundleReceiptOp(owner.context, request.params);
      case orvletProtocolMethods.auditVerify:
        return await verifyAuditLogOp(owner.context, request.params);
      // Dry run of a command in an APFS clone (specs/command-dry-run.md).
      case orvletProtocolMethods.commandDryRun:
        return await dryRunCommandOp(owner.context, request.params);
      // Project permission rules and the rule tester (specs/tool-approvals.md).
      case orvletPermissionRulesMethods.get:
        return await getProjectPermissionRulesOp(owner.context, request.params);
      case orvletPermissionRulesMethods.update:
        return await updateProjectPermissionRulesOp(owner.context, request.params);
      case orvletPermissionRulesMethods.test:
        return await testProjectPermissionRulesOp(owner.context, request.params);
      case orvletPermissionRulesMethods.propose:
        return await proposeProjectPermissionRulesOp(owner.context, request.params);
      case orvletPermissionRulesMethods.scopePreview:
        return previewApprovalScopeOp(request.params);
      // /codesearch (specs/review-feedback.md).
      case CODE_SEARCH_METHOD:
        return await codeSearchOp(request.params);
      // Settings → Extensions (specs/extensions.md).
      case orvletExtensionsMethods.list:
        return await listExtensionsOp(owner.context, request.params);
      case orvletExtensionsMethods.widgets:
        return await listExtensionWidgetsOp(owner.context, request.params);
      case orvletExtensionsMethods.update:
        return await updateExtensionOp(owner.context, request.params);
      case orvletExtensionsMethods.test:
        return await testExtensionOp(owner.context, request.params);
      case orvletProtocolMethods.workflowsList:
        return await listSavedWorkflowsOp(owner.context, request.params);
      case orvletProtocolMethods.workflowsGet:
        return await getSavedWorkflowOp(owner.context, request.params);
      case orvletProtocolMethods.workflowsUpdateMeta:
        return await updateSavedWorkflowMetaOp(owner.context, request.params);
      case orvletProtocolMethods.workflowsDelete:
        return await deleteSavedWorkflowOp(owner.context, request.params);
      case orvletProtocolMethods.workflowsRuns:
        return await listSavedWorkflowRunsOp(owner.context, request.params);
      case orvletProtocolMethods.workflowsMove:
        return await moveSavedWorkflowOp(owner.context, request.params);
      case orvletProtocolMethods.workflowsCheck:
        return await checkSavedWorkflowScriptOp(owner.context, request.params);
      case orvletProtocolMethods.workflowsSave:
        return await saveSavedWorkflowScriptOp(owner.context, request.params);
      case orvletProtocolMethods.workflowsVersions:
        return await listSavedWorkflowVersionsOp(owner.context, request.params);
      case orvletProtocolMethods.workflowsGetVersion:
        return await getSavedWorkflowVersionOp(owner.context, request.params);
      case orvletProtocolMethods.workflowsRestoreVersion:
        return await restoreSavedWorkflowVersionOp(owner.context, request.params);
      case orvletProtocolMethods.pluginsSetEnabled:
        return await owner.withPluginOperationSignal(request, (signal) =>
          setPluginEnabled(owner.context, request.params, signal),
        );
      case orvletProtocolMethods.pluginsOverview:
        return await getPluginsOverview(owner.context, request.params);
      case orvletProtocolMethods.processChildProcesses:
        return listChildProcesses(owner.context.deps.mcpTelemetry?.listProcesses() ?? []);
      case orvletProtocolMethods.runtimeCapabilities:
        return {
          independentPlanState: true,
          temporarySessions: true,
          externalAgents: true,
          agentProfiles: true,
          permissionProfiles: true,
          automationBudget: true,
          automationEventTrigger: true,
          automationEventTriggerKinds: [...ORVLET_AGENT_AUTOMATION_EVENT_TRIGGER_KINDS],
        };
      case orvletProtocolMethods.pluginsMarketplaceAdd:
        return await owner.withPluginOperationSignal(request, (signal) =>
          addPluginMarketplace(owner.context, request.params, signal),
        );
      case orvletProtocolMethods.pluginsMarketplaceRemove:
        return await removePluginMarketplace(owner.context, request.params);
      case orvletProtocolMethods.pluginsMarketplaceRestoreDefaults:
        return await restoreDefaultPluginMarketplaces(owner.context, request.params);
      case orvletProtocolMethods.pluginsMarketplaceUpdate:
        return await owner.withPluginOperationSignal(request, (signal) =>
          updatePluginMarketplace(owner.context, request.params, signal),
        );
      case orvletProtocolMethods.pluginsInstall:
        return await owner.withPluginOperationSignal(request, (signal) =>
          installPlugin(owner.context, request.params, signal),
        );
      case orvletProtocolMethods.pluginsCancelOperation:
        return owner.cancelPluginOperation(request.params);
      case orvletProtocolMethods.pluginsUninstall:
        return await uninstallPlugin(owner.context, request.params);
      case orvletProtocolMethods.pluginsUpdate:
        return await updatePlugin(owner.context, request.params);
      case orvletProtocolMethods.pluginsRestoreBuiltin:
        return await restoreBuiltinPlugin(owner.context, request.params);
      case orvletProtocolMethods.pluginsConfigure:
        return await configurePlugin(owner.context, request.params);
      case orvletProtocolMethods.pluginsResetConfig:
        return await resetPluginConfig(owner.context, request.params);
      case orvletProtocolMethods.pluginsValidate:
        return await validatePlugin(owner.context, request.params);
      case orvletProtocolMethods.pluginsDescribe:
        return await describePlugin(owner.context, request.params);
      case orvletProtocolMethods.usageStats:
        return await getUsageStats(owner.context, request.params);
      case orvletProtocolMethods.sessionDebug:
        return querySessionDebug(owner.context, request.params);
      case orvletProtocolMethods.sessionLastModelRequest:
        return queryLastModelRequest(request.params);
      case orvletProtocolMethods.sessionEstimateResume:
        return querySessionEstimateResume(owner.context, request.params);
      case orvletProtocolMethods.sessionProviderRateLimits:
        return queryProviderRateLimits(request.params);
      case orvletProtocolMethods.sessionWarmPromptCache:
        return await warmSessionPromptCacheRequest(request.params);
      case orvletProtocolMethods.sessionDraftReadAhead:
        return await draftReadAheadRequest(owner.context, request.params);
      case orvletProtocolMethods.sessionPrivacyFilterReveal:
        return queryPrivacyFilterReveal(request.params);
      case orvletProtocolMethods.sessionMoveWorkspace:
        return await moveSessionWorkspace(owner.context, request.params);
      case orvletProtocolMethods.sessionTerminalHandoff:
        return await handleTerminalHandoff(owner.context, request.params);
      // Citation check (specs/citation-check.md): read-only, against this workspace's files.
      case orvletProtocolMethods.sessionCheckCitations:
        return await checkSessionCitations(owner.context, request.params);
      case orvletProtocolMethods.sessionUsage:
        return await getTaskTokenUsage(owner.context, request.params);
    default:
      throw new ProtocolRequestError(-32601, `Method not found: ${request.method}`);
  }
}
