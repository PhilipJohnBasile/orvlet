import { createMcpTaskReporter, type PublishMcpMilestone } from "./mcp-events/projectMilestones.js";
import type { ArtifactFileMountSources } from "@orvlet/shared/artifact-file-mount";
import { createOpenCodeTaskGateway } from "./external-agents/opencodeTaskGateway.js";
import { createWorktreeParkingAdmission, withWorktreeOperationAdmission, withWorktreeWatcherAdmission, worktreeOperationTarget } from "./git/worktreeParkingAdmission.js";
import { createAgentProfileProviderAuth, createAgentProfileProviderSettings } from "./model-provider/agentProfileProviderRuntime.js";
import { loadAdministratorRequirements } from "@orvlet/shared/managed-requirements-node";
import { stampKnowledgeCitationEvidence } from "./knowledge/knowledgeCitationEvidence.js";
import type { OrvletEnginePower } from "@orvlet/shared/orvlet-engine";
/* eslint-disable max-lines -- host process service registration and launch setup require centralized maintenance; splitting them up makes dependency injection order harder to track */
// Node.js service implementations — NOT safe to import in browser code
import { auditSigningKeyFileLock, createAuditAnchorStore, createAuditSigningKeyStore } from "./audit/auditSigningKey.js";
import { createSecureEnclaveAuditSigner } from "./audit/secureEnclaveAuditSigner.js";
import { AUDIT_SIGNING_HELPER_PATH_ENV } from "@orvlet/shared/audit-log";
import { extractPastedSecrets, pastedSecretCredentialKey, secretRequestStoreParamsSchema, type SecretRequestStoreResponse } from "@orvlet/shared/pasted-secrets";
import { CREDENTIAL_BROKER_CREDENTIAL_PREFIX } from "@orvlet/shared/credential-broker";
import {
  createNodeProviderRuntimePathEnv,
  NodeModelSelectionConfigRepository,
  ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
  PERSONAL_PROVIDER_CONFIG_FILE_NAME,
} from "@orvlet/provider-node";
import { createTasteWorkspaceInstructionContributor } from "./personalization/tasteInstructions.js";
import { createPersonalizationWorkspaceInstructionContributor } from "./personalization/personalizationInstructions.js";
import {
  createGitInstructionsReader,
  createGitInstructionsWorkspaceInstructionContributor,
} from "./git/gitInstructions.js";
import {
  BOOST_REVIEW_QUERY_SOURCE,
  buildLocalMediaPreviewUrl,
  isRemoteWorkspaceIdentity,
  isPhoneLocalProviderBaseUrl,
  type OrvletSessionRuntimePreferencesScope,
  type OrvletSessionRuntimePreferencesResult,
  type ProviderProvisioningTrigger,
  ORVLET_AGENT_PROVIDER,
  resolveDynamicWorkflowClientConfig,
  resolveAskUserQuestionAutoResolutionEnabled,
  sanitizeOrvletRuntimeEnv,
  resolveWorktreePreferences,
  gitWorkflowSettingsSchema,
  resolveWorkspaceKey,
} from "@orvlet/shared";
import { missingCheckPrograms, resolveCheckSandbox, runSuccessCheck } from "./recipes/successCheckRunner.js";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { homedir } from "node:os";
import { FOLDER_TRUST_PATH_SEGMENTS } from "@orvlet/shared/folder-trust";
import { randomUUID } from "node:crypto";
import { resolveAppleDataPreference } from "./apple-connectors/appleDataPreference.js";
import {
  getAppConfigDir as resolveAppConfigDir,
  getConversationWorkspaceDir,
  getDotResearchWorkspaceDir,
  getOrvletDataRootDir,
  getTasksIndexDatabasePath,
} from "./paths.js";

export {
  materializeOrvletBuiltinProviderConfig,
  ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
} from "@orvlet/provider-node";

export type { OrvletStdioTapDevState } from "@orvlet/shared";
export { createBroadcastService } from "./broadcast/broadcastService.js";
export { createCredentialService, createRendererCredentialService } from "./credential/credentialService.js";
export type { CredentialEncryptionPort } from "./credential/credentialEncryption.js";
export { createFileService } from "./file/fileService.js";
export type { CreateFileServiceOptions } from "./file/fileService.js";
export {
  defaultWorkspaceFileSearchFilter,
  type WorkspaceFileSearchDecision,
  type WorkspaceFileSearchEntry,
  type WorkspaceFileSearchFilter,
} from "./file/workspaceFileMentionFilter.js";
export { createFileWatcherService } from "./fileWatcher/fileWatcherService.js";
export {
  createFsFaultInjector,
  getProcessFsFaultInjector,
  maybeThrowInjectedFsFault,
  parseFsFaultRulesFromEnvValue,
  resetProcessFsFaultInjectorForTests,
  setFsFaultInjectorForTests,
  ORVLET_E2E_FS_FAULTS_ALLOW_ENV,
  ORVLET_E2E_FS_FAULTS_ENV,
} from "./fs/fsFaultInjection.js";
export type {
  FsFaultCheckInput,
  FsFaultHit,
  FsFaultInjector,
  FsFaultOperation,
  FsFaultRuleConfig,
  InjectedFsFaultError,
} from "./fs/fsFaultInjection.js";
export { createGitCheckpointService } from "./git/gitCheckpointService.js";
export { GitCommitMessageGenerator } from "./git/gitCommitMessageGenerator.js";
export { createGitService } from "./git/gitService.js";
export {
  AsyncTurnCheckpointCoordinator,
  createLocalHostRuntimeScalingController,
  DEFAULT_EVICTION_SWEEP_INTERVAL_MS,
  GitSubprocessCache,
  LinuxProcessLauncher,
  LocalHostRuntimeScalingController,
  ProviderHostPathWatcher,
  ProviderSessionEvictionManager,
  type AsyncCheckpointOutcome,
  type AsyncCheckpointScope,
  type GitSubprocessCacheScope,
  type LinuxProcessLauncherOptions,
  type LocalHostRuntimeScalingControllerOptions,
  type ProviderHostPathWatcherOptions,
  type ProviderSessionEvictionOptions,
} from "./runtime-scaling/index.js";
// Pull request watch (specs/pull-request-watch.md); the desktop Local Host wires its task ports.
export {
  createPullRequestWatchService,
  type PullRequestWatchGitHubPort,
  type PullRequestWatchServiceHandle,
  type PullRequestWatchTaskActivity,
  type PullRequestWatchTaskPort,
} from "./pull-request-watch/pullRequestWatchService.js";
export {
  createPullRequestWatchStore,
  createMemoryPullRequestWatchStore,
  type PullRequestWatchStore,
} from "./pull-request-watch/pullRequestWatchStore.js";
export { createGitHubService, type GitHubService } from "./git/githubService.js";
export {
  createGitHubPullRequestEventsClient,
  type GitHubPullRequestEvent,
  type GitHubPullRequestEventsClient,
  type GitHubPullRequestEventsFallbackReason,
  type GitHubPullRequestEventsOptions,
  type GitHubPullRequestEventsSubscription,
  type GitHubPullRequestEventsTarget,
} from "./git/githubPullRequestEvents.js";
// Automation event triggers (specs/automation-triggers.md), run by the cron scheduler.
export {
  createAutomationEventMonitor,
  automationEventTaskTitle,
  type AutomationEventFire,
  type AutomationEventMonitor,
} from "./session/automationEventMonitor.js";
export { createCliCommentSource, type AutomationCommentSource } from "./session/automationCommentSource.js";
export { COMMENT_COMMAND_TASK_MODE } from "./session/automationEventTriggerRules.js";
export { createMediaPreviewService } from "./media-preview/mediaPreview.js";
export {
  createProviderConfigRuntime,
  ProviderConfigRuntime,
} from "./model-provider/providerConfigRuntime.js";
export type { ProviderConfigRuntimeOptions } from "./model-provider/providerConfigRuntime.js";
export {
  createModelSelectionService,
  createProviderSettingsService,
  IModelSelectionService,
  IProviderSettingsService,
} from "./model-provider/providerFacadeServices.js";
export {
  createProviderProvisioningSource,
  type ProviderProvisioningSource,
  type ProviderProvisioningSourceOptions,
} from "./model-provider/providerProvisioningSource.js";
export {
  createProviderProvisioningTarget,
  type ProviderProvisioningTargetOptions,
} from "./model-provider/providerProvisioningTarget.js";
export {
  createProviderRuntime,
  createProviderRuntimeFromConfigRuntime,
  ProviderRuntime,
} from "./model-provider/providerRuntime.js";
export type {
  ProviderRuntimeDependencies,
  ProviderRuntimeOptions,
} from "./model-provider/providerRuntime.js";
export {
  copyDataDirectory,
  getAppConfigDir,
  getConversationWorkspaceDir,
  getDataBaseDir,
  getExportLogDir,
  getExportLogStageDir,
  getGitCheckpointIndexRootDir,
  getOrvletDataRootDir,
  setDataBaseDir,
} from "./paths.js";
export {
  attributeHostProcessTree,
  createProcessResourceSampler,
  createProcessResourceTableReader,
  type HostResourceUsageAgent,
  type ProcessResourceSample,
  type ProcessResourceSampler,
} from "./process/processResourceSampler.js";
export {
  createSettingService,
} from "./setting/settingService.js";
export { listSSHConfigAliasesFromLocalConfig } from "./system/sshConfigAlias.js";
export { createSystemService } from "./system/systemService.js";
export { createTerminalService } from "./terminal/terminalService.js";
export {
  bindHttpDisconnectAbort,
  DISCONNECT_ABORT_BUDGET_MS,
  forwardSseWithDisconnectAbort,
  StreamDisconnectAbortError,
  StreamDisconnectAbortTracker,
  type BindHttpDisconnectAbortOptions,
  type DisconnectAbortReason,
  type DisconnectCancelEvent,
  type ForwardSseOptions,
  type ForwardSseResult,
  type ForwardSseUpstreamRequest,
  type HttpDisconnectAbortHandle,
} from "./local-models/streamDisconnectAbort.js";
export {
  buildConcurrencyPrompt,
  renderConcurrencyKneeReport,
  runConcurrencyKneeBenchmark,
  writeConcurrencyKneeReceipt,
  type RunConcurrencyKneeOptions,
} from "./bench/concurrencyKneeRunner.js";
export type { PersistentTerminalHostConfig } from "./terminal/terminalService.js";
export { runExternalEditorSession } from "./system/externalEditorSession.js";
export { createUsageStatsService } from "./usage-stats/usageStatsService.js";
export {
  resolveDefaultOrvletAgentCommand,
  OrvletAgentProcessManager,
} from "./orvlet-agent/orvletAgentProcessManager.js";
export type {
  OrvletAgentCommand,
  OrvletAgentCommandResolver,
  OrvletAgentCommandResolverContext,
  OrvletAgentProcessManagerOptions,
} from "./orvlet-agent/orvletAgentProcessManager.js";
export { createOrvletAgentService } from "./orvlet-agent/orvletAgentService.js";
import { isLocalRuntimeObserver, routeLocalRuntimeThroughPeers } from "./orvlet-agent/localRuntimePeerRouting.js";
export { createProviderRequestAuthResolver } from "./model-provider/providerRequestAuth.js";
export { createWorkspaceModelProviderStore } from "./model-provider/workspaceModelProviderStore.js";
export { OrvletProtocolClient } from "./orvlet-agent/orvletProtocolClient.js";
export type { OrvletProtocolTransport } from "./orvlet-agent/orvletProtocolTransport.js";
export {
  getOrvletStdioTapDevLogDir,
  readOrvletStdioTapDevState,
  setOrvletStdioTapDevEnabled,
} from "./orvlet-agent/orvletStdioTapDevConfig.js";
export { OrvletStdioTransport } from "./orvlet-agent/orvletStdioTransport.js";
export { createOrvletTaskServiceAdapter } from "./orvlet-agent/orvletTaskServiceAdapter.js";
export { createOrvletSessionService } from "./orvlet-session/orvletSessionService.js";
// Storage: service and adapter factory; the desktop host is responsible for assembly (Worker runner packaged inside desktop)
export { createClientConfigService } from "./client-config/clientConfigService.js";
export { createCommandsService } from "./commands/commandsService.js";
export { createHooksService } from "./hooks/hooksService.js";
export { createEnvironmentService } from "./environments/environmentService.js";
export { createMcpSyncService } from "./mcp-sync/mcpSyncService.js";
export { createMemoryService } from "./memory/memoryService.js";
export { createPluginSyncService } from "./plugin-sync/pluginSyncService.js";
export { createPluginManagementService } from "./plugins/pluginManagementService.js";
export { createPluginsService } from "./plugins/pluginsService.js";
export { createLocalPromptAttachmentTransferService } from "./prompt-attachment-transfer/promptAttachmentTransferService.js";
export {
  createHostApiNetworkTransport,
  type HostApiNetworkTransport,
} from "./providers/api/nodeApiNetwork.js";
export { createHelperPdfExtractor } from "./knowledge/knowledgePdf.js";
export {
  buildRuntimeProcessEnvPatch,
  captureLoginShellEnvSnapshot,
  normalizeRuntimeProcessEnv,
  prepareRuntimeProcessEnvPatch,
} from "./runtime-tools/runtimeCommandEnv.js";
export { createSettingsSyncService } from "./settings-sync/settingsSyncService.js";
export { createSkillSyncService } from "./skill-sync/skillSyncService.js";
export { createSkillsService } from "./skills/skillsService.js";
export { createFsStorageCleaner } from "./storage/adapters/fsCleaner.js";
export { createOrphanedWorktreeAdapter } from "./storage/adapters/orphanedWorktrees.js";
export { createGitWorktreeService } from "./git/worktreeService.js";
export { runStorageScan } from "./storage/adapters/inProcessScanRunner.js";
export {
  createStorageRootsResolver,
  resolveStorageRoots,
} from "./storage/adapters/rootsResolver.js";
export { createFsVolumeProbe } from "./storage/adapters/volumeProbe.js";
export type {
  FsCleanerPort as StorageFsCleanerPort,
  RootsResolverPort as StorageRootsResolverPort,
  StorageScanProgress,
  ScanRunnerPort as StorageScanRunnerPort,
  StorageScanRunRequest,
} from "./storage/app/ports.js";
export { createStorageService } from "./storage/app/storageService.js";
export { createSubagentsService } from "./subagents/subagentsService.js";

// Time management and scheduler share the same node-only Storage and cron terminology.
export {
  AutomationRepo,
  CLAIM_STALE_MS,
  computeRetryAt,
  DISPATCH_MAX_ATTEMPTS,
  DISPATCH_RETRY_BASE_MS,
  DISPATCH_RETRY_CAP_MS,
} from "./session/automationRepo.js";
export { AutomationService, InvalidAutomationRecurrenceError, InvalidCronExprError } from "./session/automationService.js";
export {
  automationSkillPath,
  defaultAutomationSkillRoot,
  formatAutomationSkillFile,
  parseAutomationSkillFile,
  readAutomationSkillPrompt,
  resolveAutomationRunPrompt,
  writeAutomationSkillFile,
} from "./session/automationSkillFile.js";
// Host Terminal area removes files_changed and reuses the existing task diff and aggregate.
export { createServiceLogger } from "./logger/serviceLogger.js";
export {
  computeAutomationNextRunAt,
  computeNextRunAt,
  computeScheduleRuleNextRunAt,
  isOneShotAutomation,
  isValidCronExpr,
} from "./session/automationCron.js";
export { decideOverlapSkip, type OverlapSkip } from "./session/automationOverlap.js";
export {
  decideMissedAutomationRun,
  latestMissedOccurrence,
  MISFIRE_GRACE_MS,
  type MissedRunDecision,
} from "./session/automationCatchUp.js";
export { buildTaskChangeSummary } from "./session/taskChangeSummary.js";

import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type {
  RuntimeProcessLifecycleReporter,
  RuntimeTaskReporter,
} from "#src/process/runtimeProcessLifecycle.js";
import type { SessionMessageSendRequested } from "#src/session/sessionMailbox.js";
import { promptInjectionRuntimePreferenceFromSettings } from "@orvlet/shared/prompt-injection";
import { resolveGitAgentPolicy } from "@orvlet/shared/git-agent-policy";
import {
  DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY,
  formatLogPrefix,
  ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV,
  ORVLET_REMOTE_HTTP_PROXY_ENV_KEY,
  ORVLET_REMOTE_NO_PROXY_ENV_KEY,
  ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY,
  memoryRuntimePreferencesFromSettings,
  resolveWebSearchBackendForRequest,
  sanitizeHelloAckRuntimeEnv,
  webSearchRuntimePreferenceFromSettings,
  type BrowserBackendDescriptor,
  type BrowserClientMode,
  type BrowserCommand,
  type ServiceAuthorityMode,
  type OrvletAutomation,
  type OrvletAutomationRun,
} from "@orvlet/shared";
import { IBroadcastService } from "./broadcast/broadcast.js";
import { createBroadcastService } from "./broadcast/broadcastService.js";
import { IClientConfigService } from "./client-config/clientConfig.js";
import { createClientConfigService } from "./client-config/clientConfigService.js";
import { ServiceCollection } from "./collection.js";
import { ICommandsService } from "./commands/commands.js";
import { createCommandsService } from "./commands/commandsService.js";
import { ICredentialService } from "./credential/credential.js";
import { createCredentialService, createRendererCredentialService, getCredentialsFile } from "./credential/credentialService.js";
import { agentSecretSpawnEnv } from "./external-agents/agentSensitiveEnv.js";
import type { ExternalAgentLookupEnv } from "@orvlet/shared/external-agents-node";
import { resolveSecretReference } from "./credential/secretReferences.js";
import { createSecretRequestService } from "./credential/secretRequests.js";
import { ISecretRequestStoreService } from "./credential/secretRequestStoreContract.js";
import type { CredentialEncryptionPort } from "./credential/credentialEncryption.js";
import { createMcpOAuthCredentialHost } from "./credential/mcpOAuthCredentialHost.js";
import type { AccountConnectorAgentHost, AccountConnectorSummariesHost } from "./account-connectors/accountConnectors.js";
import { createCredentialCipherProvider } from "./credential/providers/credentialCipherProvider.js";
import { createProviderRequestAuthResolver, providerEndpointLeaseOwnerKey } from "./model-provider/providerRequestAuth.js";
import { createTaskPresetStore, taskPresetDirectory } from "./task-tuning/taskPresetStore.js";
import { withEngineTaskPresets } from "./task-tuning/engineTaskPresetAuth.js";
import type { OrvletEnginePort } from "./model-provider/orvletEnginePort.js";
import { createOrvletEngineMediaService } from "./model-provider/orvletEngineMedia.js";
import { createAgentImageGenerator } from "./model-provider/agentImageGeneration.js";
export { admitImageConditioning, type ImageConditioningOptions } from "./model-provider/agentImageGeneration.js";
export type { OrvletEnginePort } from "./model-provider/orvletEnginePort.js";
export {
  importArtifact,
  readManifest,
  sweepUnregisteredArtifacts,
  type ArtifactImportChecks,
  type ArtifactImportResult,
  type ArtifactManifest,
} from "./coreml-artifact/artifactImport.js";
// Local speech routes run by `orvlet speech` for the desktop (specs/local-speech-routes.md, "Desktop").
export {
  createLocalSpeechService,
  type LocalSpeechConfig,
  type LocalSpeechProgram,
  type LocalSpeechService,
  type LocalSpeechServiceOptions,
} from "./local-speech/localSpeechService.js";
// The same pure delivery-control filter Main applies for its unpackaged acceptance dump (row 2024).
export { applyDeliveryControls, resolveSpeechOutputGuardSettings } from "./local-speech/speechOutputGuard.js";
export {
  createDictationSessionRouter,
  type ActiveDictationSession,
  type DictationOriginTarget,
  type DictationSessionRouter,
  type RoutedDictationTranscript,
} from "./local-speech/dictationSessionRouter.js";
export {
  createCustomThemeStore,
  detectRasterImageMime,
  type CustomThemeStore,
  type PublishedThemeRecord,
  type PublishThemeOutcome,
  type ResolvedBackgroundAsset,
} from "./theme/customThemeStore.js";
export {
  ITextGeneratorService,
  buildTextGeneratorRequestFromWorkspaceParams,
  createTextGeneratorService,
  resolveTextGeneratorPurposeForQuerySource,
  type TextGeneratorRequest,
  type TextGeneratorService,
  type TextGeneratorServiceDeps,
  type TextGeneratorTestOutcome,
} from "./text-generation/textGeneratorService.js";
export {
  createStateFileHandoffService,
  DEFAULT_HANDOFF_SUBDIR,
  StateFileHandoffPathError,
  StateFileHandoffService,
  type FreshSessionContinuationLauncher,
  type FreshSessionContinuationLaunchRequest,
  type FreshSessionContinuationLaunchResult,
  type StateFileHandoffContinuationParams,
  type StateFileHandoffContinuationResult,
  type StateFileHandoffReadParams,
  type StateFileHandoffReadResult,
  type StateFileHandoffThresholdParams,
  type StateFileHandoffThresholdResult,
  type StateFileHandoffWriteParams,
  type StateFileHandoffWriteResult,
} from "./session/stateFileHandoffService.js";
import {
  ITextGeneratorService,
  buildTextGeneratorRequestFromWorkspaceParams,
  createTextGeneratorService,
  resolveTextGeneratorPurposeForQuerySource,
} from "./text-generation/textGeneratorService.js";
import { createStateFileHandoffService } from "./session/stateFileHandoffService.js";
import { createDictationSessionRouter } from "./local-speech/dictationSessionRouter.js";
export {
  listTextGeneratorModels,
  runTextGeneratorDriver,
  type TextGenerationDriverRequest,
  type TextGenerationDriverResult,
  type TextGeneratorFetch,
} from "./text-generation/textGeneratorDrivers.js";
// Embeddings and speech from the Orvlet Engine for other features (specs/orvlet-engine.md, "Voice").
export {
  createOrvletEngineMediaService,
  OrvletEngineMediaError,
  type OrvletEngineEmbeddings,
  type OrvletEngineGeneratedImage,
  type OrvletEngineImageProgressEvent,
  type OrvletEngineImageRequest,
  type OrvletEngineImageResult,
  type OrvletEngineMediaService,
  type OrvletEngineSpeakerCalls,
  type OrvletEngineSpeakerRecording,
  type OrvletEngineSpeakerTranscriptionRequest,
  type OrvletEngineSpeechRequest,
  type OrvletEngineTranscript,
  type OrvletEngineTranscriptAlignmentRequest,
  type OrvletEngineTranscriptAlignmentResponse,
  type OrvletEngineTranscriptionRequest,
} from "./model-provider/orvletEngineMedia.js";
import { IFileService } from "./file/file.js";
import { createFileService } from "./file/fileService.js";
import type { WorkspaceFileSearchFilter } from "./file/workspaceFileMentionFilter.js";
import { IFileWatcherService } from "./fileWatcher/fileWatcher.js";
import { createFileWatcherService } from "./fileWatcher/fileWatcherService.js";
import { IGitService } from "./git/git.js";
import { IGitCheckpointService } from "./git/gitCheckpoint.js";
import { createGitCheckpointService } from "./git/gitCheckpointService.js";
import { GitCommitMessageGenerator } from "./git/gitCommitMessageGenerator.js";
import { createGitService } from "./git/gitService.js";
import { createSharedCheckoutGuard, type ActiveCheckoutTask } from "./git/sharedCheckoutGuard.js";
import { createGitHubReferenceReader } from "./orvlet-agent/githubReferenceRead.js";
import {
  bindAutoCommitToTaskIndex,
  createAutoCommitEngine,
  createAutoCommitStore,
} from "./git/autoCommitService.js";
import { createPlanStepCommitEngine } from "./git/planStepCommitService.js";
import { bindPlanStepsToTaskIndex } from "./git/planStepBinding.js";
import { IPlanStepReviewService } from "./plan-step-review/planStepReview.js";
import { createPlanStepDiffCollector, createPlanStepReviewEngine } from "./plan-step-review/planStepReviewEngine.js";
import { createPlanStepReviewService } from "./plan-step-review/planStepReviewService.js";
import { createHostCommandEnvelope } from "./orvlet-agent/orvletV4HostCommand.js";
import { resolvePlanStepFixRounds } from "@orvlet/shared/plan-step-review";
import { createGitRepositoryTrustStore, GIT_REPOSITORY_TRUST_FILE } from "./git/repositoryTrustStore.js";
import { setGitRepositoryTrustResolver } from "./git/repositoryTrustRegistry.js";
import { createRepositoryCloneService } from "./git/repositoryClone.js";
import { createGitHubService, type GitHubService } from "./git/githubService.js";
import { createFileForgeSettingsStore } from "./git/forge/forgeAuth.js";
import { createForgeService } from "./git/forge/forgeService.js";
import { createWorktreeParkingActivityReader } from "./git/worktreeParkingActivity.js";
import { createGitWorktreeService } from "./git/worktreeService.js";
import { createTaskAccountQuotaPolicy } from "./model-provider/taskAccountQuotaPolicy.js";
import { createWorkspaceProviderService } from "./git/workspaceProviderService.js";
import { createWorktreeAutoCleanup, createWorktreeCleanupReportStore } from "./git/worktreeAutoCleanup.js";
import { automaticWorktreeCleanupSchema } from "@orvlet/shared";
import { createWorktreeTaskPublisher } from "./git/worktreeTaskPublisher.js";
import { recordTaskArchivedChange } from "./git/worktreeArchiveBookkeeping.js";
import { IEnvironmentService } from "./environments/environment.js";
import { EnvironmentProcessRunner } from "./environments/environmentProcessRunner.js";
import { IEvaluationService } from "./evaluations/evaluation.js";
import { CONVENE_COUNCIL_REMOTE_MESSAGE } from "@orvlet/shared/orvlet-protocol";
import { createConveneCouncilHost } from "./model-comparisons/conveneCouncilHost.js";
import { IModelComparisonService } from "./model-comparisons/modelComparison.js";
import { createModelComparisonService } from "./model-comparisons/modelComparisonService.js";
import { createReadOnlyCouncilSeatRunner } from "./model-comparisons/readOnlyCouncilSeatRunner.js";
import { IMeetingsService } from "./meetings/meetings.js";
import { IGoogleWorkspaceService } from "./google-workspace/googleWorkspace.js";
import { createGoogleWorkspaceService } from "./google-workspace/googleWorkspaceService.js";
import { ILinearService } from "./linear/linear.js";
import { createLinearService, type LinearHostLabelPoll } from "./linear/linearService.js";
import { IIssueService } from "./issues/issues.js";
import { createDefaultIssueTrackerRegistry } from "./issues/drivers/defaultDrivers.js";
import { createUnifiedIssueService } from "./issues/unifiedIssueService.js";
import { createForgeAuth } from "./git/forge/forgeAuth.js";
import { createMeetingsService } from "./meetings/meetingsService.js";
import { IDocumentComparisonService } from "./document-comparison/documentComparison.js";
import { createDocumentComparisonService } from "./document-comparison/documentComparisonService.js";
import { MEMORY_LEASE_HOST_ENV } from "@orvlet/shared/memory-lease-broker";
import { createEvaluationService } from "./evaluations/evaluationService.js";
import { deriveEvaluationCliCommand } from "./evaluations/evaluationCliCommand.js";
import { resolveDefaultOrvletAgentCommand as resolveEvaluationAgentCommand } from "./orvlet-agent/orvletAgentProcessManager.js";
import { createEnvironmentService } from "./environments/environmentService.js";
import { withRunnerEnvironmentOperations } from "./environments/runnerEnvironmentManagement.row944.js";
import { withRunnerTaskOperations } from "./environments/runnerTaskOperations.js";
import { withEnvironmentSetupOperations } from "./environments/environmentSetupOperations.js";
import { IHooksService } from "./hooks/hooks.js";
import { createHooksService } from "./hooks/hooksService.js";
import { IMcpSyncService } from "./mcp-sync/mcpSync.js";
import { IMcpBundleService } from "./mcp-bundles/mcpBundle.js";
import { IArtifactService } from "./artifacts/artifact.js";
import { IExternalAgentService } from "./external-agents/externalAgents.js";
import { createExternalAgentService } from "./external-agents/externalAgentService.js";
import { createArtifactStore } from "./artifacts/artifactStore.js";
import { withDesignDocuments, type DesignTaskWorkspaceCheck } from "./artifacts/designDocuments.js";
import { withDesignSystems } from "./artifacts/designSystems.js";
import { withDesignShare } from "./artifacts/designShareService.js";
import { withMotion } from "./motion/motionService.js";
import { createMotionAgentHost } from "./motion/motionAgentHost.js";
import { withMovieProjects } from "./movie-projects/movieProjects.js";
import { withAudioStudio } from "./audio-studio/audioStudio.js";
import { withGamePlaytest } from "./game-playtest/gamePlaytestHost.js";
import { withGameEngine } from "./game-engine/gameEngineHost.js";
import { loadCommandRoutes } from "./movie-projects/movieCommandRoutes.js";
import { loadMovieToolRoutes, mergeLoadedRoutes } from "./movie-projects/movieToolRoutes.js";
import { createEngineStillsRoute, createProceduralSlateRoute } from "./movie-projects/movieRoutes.js";
import { ITaskOutputService } from "./task-outputs/taskOutputs.js";
import { IPublishingService } from "./publishing/publishing.js";
import { IPluginBundleService } from "./plugin-bundles/pluginBundles.js";
import { createPluginBundleService } from "./plugin-bundles/pluginBundleService.js";
import { createPublishingService } from "./publishing/publishingService.js";
import { createTaskOutputStore } from "./task-outputs/taskOutputStore.js";
import { removeTaskScratchDir, taskScratchDir } from "./task-scratch/taskScratch.js";
import { withTaskScratch } from "./task-scratch/taskScratchService.js";
import { runTestIndependence } from "./session/testIndependenceRun.js";
import { withStorageMaintenance } from "./storage-maintenance/storageMaintenanceService.js";
import { withProjectStatePurge } from "./project-state-purge/projectStatePurgeService.js";
import { IReviewCommentService } from "./reviewComments/reviewComments.js";
import { createReviewCommentStore } from "./reviewComments/reviewCommentStore.js";
import { createMcpBundleService } from "./mcp-bundles/mcpBundleService.js";
import { resolveMcpServerCredentialReferences } from "./mcp-bundles/mcpBundleCredentialReferences.js";
import {
  createExtensionAllowlistAccess,
  filterMcpServersByAllowlist,
} from "./system/extensionAllowlistSettings.js";
import { createMcpSyncService } from "./mcp-sync/mcpSyncService.js";
import { createMediaPreviewService, IMediaPreviewService } from "./media-preview/mediaPreview.js";
import { IMemoryService } from "./memory/memory.js";
import { createMemoryService } from "./memory/memoryService.js";
import { createMemoryReorganizeHost } from "./memory/memoryReorganizeService.js";
import { createProviderConfigRuntime } from "./model-provider/providerConfigRuntime.js";
import {
  IModelSelectionService,
  IProviderSettingsService,
} from "./model-provider/providerFacadeServices.js";
import { IProviderProvisioningTargetService } from "./model-provider/providerProvisioning.js";
import {
  createProviderProvisioningSource,
  type ProviderProvisioningSource,
} from "./model-provider/providerProvisioningSource.js";
import { createProviderProvisioningTarget } from "./model-provider/providerProvisioningTarget.js";
import {
  createProviderRuntimeFromConfigRuntime,
  type ProviderRuntime,
} from "./model-provider/providerRuntime.js";
import { createProviderSettingsConnectivityTester } from "./model-provider/providerSettingsConnectivity.js";
import { createWorkspaceModelProviderStore } from "./model-provider/workspaceModelProviderStore.js";
import { IPluginSyncService } from "./plugin-sync/pluginSync.js";
import { createPluginSyncService } from "./plugin-sync/pluginSyncService.js";
import { IPluginManagementService } from "./plugins/pluginManagement.js";
import { createPluginManagementService } from "./plugins/pluginManagementService.js";
import { IPluginsService } from "./plugins/plugins.js";
import { createPluginsService } from "./plugins/pluginsService.js";
import { IPromptAttachmentTransferService } from "./prompt-attachment-transfer/promptAttachmentTransfer.js";
import { createLocalPromptAttachmentTransferService } from "./prompt-attachment-transfer/promptAttachmentTransferService.js";
import {
  createHostApiNetworkTransport,
  hostProxyExtrasFromSettings,
  type HostApiNetworkTransport,
} from "./providers/api/nodeApiNetwork.js";
import { buildAgentRuntimeEnv } from "./runtime-tools/agentProxyEnv.js";
import { ensureAppCaCert } from "./runtime-tools/appCaCert.js";
import {
  buildRuntimeProcessEnvPatch as buildDefaultRuntimeProcessEnvPatch,
  initializeRuntimeProcessEnv,
} from "./runtime-tools/runtimeCommandEnv.js";
import {
  managedRuntimeBinDirectories,
  prependPathEntries,
} from "./runtime-tools/runtimeToolResolver.js";
import { IWorkspaceDependenciesManagedRuntimeService } from "./workspace-dependencies/contract.js";
import { createWorkspaceDependenciesManagedRuntimeService } from "./workspace-dependencies/service.js";
import { TaskIndexRepo } from "./session/taskIndexRepo.js";
import { IEncryptedStorageService } from "./encryptedStorage/encryptedStorage.js";
import { createApprovedSecretResolver, createBitwardenVaultOwner, createRendererBitwardenVaultService } from "./credential/bitwardenVault.js";
import { IBitwardenVaultService, canUseLocalBitwardenVault, createUnavailableBitwardenVaultService } from "./credential/bitwardenVaultContract.js";
import {
  createEncryptedStorageService,
  createRendererEncryptedStorageService,
} from "./encryptedStorage/encryptedStorageService.js";
import { setHostStorageKeyGate } from "./encryptedStorage/taskIndexCipher.js";
import { createSessionSearchHandler } from "./session/sessionSearch.js";
import { createPhoneControlHost, withPhoneLocalSessionsHidden } from "./phone-control/phoneControlHost.js";
import { createPhoneDeviceAdapter } from "./phone-control/phoneDevices.js";
import { IPhoneControlService } from "./phone-control/phoneControl.js";
import { createSuggestedTaskHostHandlers } from "./session/taskAnnotations.js";
import { hostSessionDbPath } from "./session/appControlReadSession.js";
import { createAppControlHost, type AppControlTrainingPort } from "./session/appControlHost.js";
import { IOrvletTaskService } from "./session/orvletTaskService.js";
import { createObservableSettingService } from "./setting/observableSettingService.js";
import { ISettingService } from "./setting/setting.js";
import { createSettingService } from "./setting/settingService.js";
import { ISettingsSyncService } from "./settings-sync/settingsSync.js";
import { createSettingsSyncService } from "./settings-sync/settingsSyncService.js";
import { ISkillSyncService } from "./skill-sync/skillSync.js";
import { createSkillSyncService } from "./skill-sync/skillSyncService.js";
import { ISkillsService } from "./skills/skills.js";
import { createSkillsService } from "./skills/skillsService.js";
import { ISubagentsService } from "./subagents/subagents.js";
import { createSubagentsService } from "./subagents/subagentsService.js";
import { ISystemService } from "./system/system.js";
import { createSystemService } from "./system/systemService.js";
import { createLocalFileSearchService } from "./local-search/localFileSearchService.js";
import { createLocalSearchEngineTranscriber } from "./local-search/localSearchEngineTranscriber.js";
import {
  createNaturalLanguageHelperClient,
  createNaturalLanguageTextMeaningPort,
} from "./search/naturalLanguageFallback.js";
import { loadAudioRoutes } from "./audio-studio/audioRoutes.js";
import { resolveDefaultKnowledgePdfExtractor, resolvePdfTextHelper } from "./knowledge/knowledgePdf.js";
import { extractOfficeTextOffThread } from "./extraction/officeExtraction.js";
import { createFolderTrustSettingsAccess } from "./system/folderTrustSettings.js";
import { createForeignExtensionOperations } from "./foreign-extensions/foreignExtensions.js";
import { IConfigInheritanceService } from "./config-inheritance/configInheritance.js";
import { createConfigInheritanceHost } from "./config-inheritance/configInheritanceService.js";
import { ITerminalService } from "./terminal/terminal.js";
import { ILanguageServerService } from "./language-servers/languageServers.js";
import { IEditorCompletionService } from "./editor-completions/editorCompletions.js";
import { createEditorCompletionService } from "./editor-completions/editorCompletionService.js";
import {
  describeCompletionProvider,
  resolveCompletionProviderBearerToken,
} from "./editor-completions/completionProviderFacts.js";
import { createFimComparisonService } from "./editor-completions/fimComparisonService.js";
import { createReviewFeedbackMemoryHost } from "./memory/reviewFeedbackMemory.js";
import { createCodeMapParser } from "./code-map/codeMapParser.js";
import { createLanguageServerService } from "./language-servers/languageServerService.js";
import { IDebugWorkbenchService, ITestExplorerService, IWorkspaceTaskService } from "./debug-workbench/debugWorkbench.js";
import { createWorkspaceTaskService } from "./debug-workbench/tasks/workspaceTaskService.js";
import { createDebugWorkbenchService } from "./debug-workbench/debugWorkbenchService.js";
import { createTestExplorerService } from "./debug-workbench/testing/testExplorerService.js";
import {
  createTerminalService,
  resolveTerminalEnv,
  type PersistentTerminalHostConfig,
  type TerminalServiceImpl,
} from "./terminal/terminalService.js";
import { ITerminalHandoffService } from "./terminalHandoff/terminalHandoff.js";
import { IAgentLauncherService } from "./agent-launchers/agentLaunchers.js";
import { createAgentLauncherService, type AgentLauncherServiceImpl } from "./agent-launchers/agentLauncherService.js";
import { ITerminalWorkbenchService } from "./terminal/terminalWorkbench.js";
import { createTerminalWorkbenchService } from "./terminal/workbench/terminalWorkbenchService.js";
import {
  createTerminalHandoffService,
  type TerminalHandoffServiceImpl,
} from "./terminalHandoff/terminalHandoffService.js";
import { getOrvletAgentInternalPort } from "./orvlet-agent/orvletAgentInternalPorts.js";
import { resolveOrvletCliProgram, resolveOrvletTerminalProgram } from "./orvlet-agent/orvletAgentProcessManager.js";
import { IReplayService } from "./replay/replay.js";
import { createReplayService } from "./replay/replayService.js";
import { IUsageStatsService } from "./usage-stats/usageStats.js";
import { createUsageStatsService } from "./usage-stats/usageStatsService.js";
import { IOrvletAgentService } from "./orvlet-agent/orvletAgent.js";
import { resolveOrvletAgentPresentationSurface } from "./orvlet-agent/orvletAgentPresentationSurface.js";
import { createEnvironmentWorkspaceInstructionContributor } from "./environments/environmentWorkspaceInstructions.js";
import { completeNewModelSelection, type ModelSelection as RecipeModelSelection } from "@orvlet/provider";
import { IProjectKnowledgeService } from "./project-knowledge/projectKnowledge.js";
import { IOutputStyleService } from "./output-styles/outputStyles.js";
import { createOutputStyleService } from "./output-styles/outputStyleService.js";
import { ILearningService } from "./learning/learning.js";
import { createLearnerProfileStore } from "./learning/learnerProfileStore.js";
import { createLearningService } from "./learning/learningService.js";
import { createDeckStore } from "./learning/deckStore.js";
import { ICareerService } from "./career/career.js";
import { createCareerService } from "./career/careerService.js";
import { IRoleBudgetService } from "./role-budget/roleBudget.js";
import { createRoleBudgetService } from "./role-budget/roleBudgetService.js";
import { IGuardianService } from "./guardian/guardian.js";
import { createGuardianService } from "./guardian/guardianService.js";
import { ITakeoverPanelService, createTakeoverService } from "./takeover/takeoverService.js";
import { createTakeoverPanelService } from "./takeover/takeoverPanelService.js";
import { createTakeoverAuditFileStore } from "./takeover/takeoverAuditStore.js";
import { createLearnedShortcutService, createFileLearnedShortcutStore } from "./shortcuts/learnedShortcutService.js";
import {
  ILearnedShortcutPanelService,
  createLearnedShortcutPanelService,
} from "./shortcuts/learnedShortcutPanelService.js";
import {
  IModelGeometryService,
  createModelGeometryService,
} from "./model-geometry/modelGeometryService.js";
import { createRunAdmissionHost } from "./run-admission/runAdmissionHost.js";
import { ILessonService } from "./lessons/lessons.js";
import { createLessonService } from "./lessons/lessonService.js";
import { IFinanceService } from "./finance/finance.js";
import { createFinanceService } from "./finance/financeService.js";
import { IEncounterReviewService } from "./encounter-review/encounterReview.js";
import { createEncounterReviewService } from "./encounter-review/encounterReviewService.js";
import { IContinuingEducationService } from "./continuing-education/continuingEducation.js";
import { createContinuingEducationService } from "./continuing-education/continuingEducationService.js";
import { STUDY_OUTPUT_STYLE_ID, studyPromptWithCalibration, studyTurnReminder } from "@orvlet/shared/learning";
import {
  createProjectKnowledgeService,
  createProjectKnowledgeWorkspaceInstructionContributor,
} from "./project-knowledge/projectKnowledgeService.js";
import { IKnowledgeService } from "./knowledge/knowledge.js";
import { ICodeMapService } from "./code-map/codeMap.js";
import { IMediaCreationService } from "./media-creation/mediaCreation.js";
import { resolveDocumentParserRuntime } from "./media-creation/documentParserRoutes.js";
import { createMediaCreationHost } from "./media-creation/mediaCreationHost.js";
import { IMediaFinishingService } from "./media-finishing/finishing.js";
import { createFinishingHost } from "./media-finishing/finishingHost.js";
import { IVideoProjectService } from "./video-projects/videoProjects.js";
import { createVideoProjectHost } from "./video-projects/videoProjectHost.js";
import { IVideoStoryboardService } from "./video-storyboards/videoStoryboards.js";
import { createVideoStoryboardHost } from "./video-storyboards/videoStoryboardHost.js";
import { createEngineStoryboardPlanner } from "./video-storyboards/storyboardMedia.js";
import { createCodeMapService, createCodeMapWorkspaceInstructionContributor } from "./code-map/codeMapService.js";
import { IRepoWikiService } from "./repo-wiki/repoWiki.js";
import { createRepoWikiService } from "./repo-wiki/repoWikiService.js";
import { ISpecGraphService } from "./spec-graph/specGraph.js";
import { createSpecGraphService } from "./spec-graph/specGraphService.js";
import {
  createKnowledgeService,
  createKnowledgeWorkspaceInstructionContributor,
} from "./knowledge/knowledgeService.js";
import { IRecipeService } from "./recipes/recipes.js";
import { ITaskLoopService } from "./taskLoops/taskLoops.js";
import { createTaskLoopService, type TaskLoopServiceImpl } from "./taskLoops/taskLoopService.js";
import { IDotService } from "./dots/dots.js";
import { createDotService } from "./dots/dotService.js";
import { IProactiveWatcherService } from "./proactive-watcher/proactiveWatcher.js";
import { createProactiveWatcherService } from "./proactive-watcher/proactiveWatcherService.js";
import { deliverProactiveWatcherBrief, isProactiveWatcherBriefDelivered } from "./proactive-watcher/proactiveWatcherDelivery.js";
import {
  createProactiveWatcherAccountSource,
  executeProactiveWatcherAction,
} from "./proactive-watcher/proactiveWatcherAccountSource.js";
import { createProactiveWatcherCalendarSource } from "./proactive-watcher/proactiveWatcherCalendarSource.js";
import { createProactiveWatcherMessagesSource } from "./proactive-watcher/proactiveWatcherMessagesSource.js";
import { IBackgroundSessionSearchService } from "./background-sessions/backgroundSessionSearch.js";
import { createBackgroundSessionSearchService } from "./background-sessions/backgroundSessionSearchService.js";
import { createProactiveWatcherMailSource } from "./proactive-watcher/proactiveWatcherMailSource.js";
import { readResearchTaskTurns } from "./dots/dotEditions.js";
import { trackRunningTurns } from "./dots/runningTurns.js";
import { IWalkthroughService } from "./walkthrough/walkthrough.js";
import { createWalkthroughService } from "./walkthrough/walkthroughService.js";
import { IProjectBriefingService } from "./project-briefing/projectBriefing.js";
import { IEvidenceGraphService } from "./evidence-graph/evidenceGraph.js";
import { createEvidenceGraphService } from "./evidence-graph/evidenceGraphService.js";
import { createTaskLoopReceiptPort } from "./taskLoops/taskLoopReceipts.js";
import {
  createProjectBriefingPullRequestPort,
  createProjectBriefingService,
} from "./project-briefing/projectBriefingService.js";
import { createReadTrustGitRunner } from "./project-briefing/projectBriefingGit.js";
import { createProjectBriefingStore } from "./project-briefing/projectBriefingStore.js";
import { IPullRequestWatchService } from "./pull-request-watch/pullRequestWatch.js";
import { ICollabInboxService } from "./collab-inbox/collabInbox.js";
import { createCollabInboxOwner } from "./collab-inbox/collabInboxOwner.js";
import { IAttemptService } from "./attempts/attempts.js";
import { ITaskFanOutService } from "./task-fan-out/taskFanOut.js";
import { createTaskFanOutService } from "./task-fan-out/taskFanOutService.js";
import { createTaskFanOutStore } from "./task-fan-out/taskFanOutStore.js";
import { ITeamBoardService } from "./team/teamBoard.js";
import { createTeamBoardService } from "./team/teamBoardService.js";
import { IMachineSchedulerService } from "./machine-scheduler/machineScheduler.js";
import { createMachineSchedulerService } from "./machine-scheduler/machineSchedulerService.js";
import { IWorkLedgerService } from "./work-ledger/workLedger.js";
import { createWorkLedgerService } from "./work-ledger/workLedgerService.js";
import { ITeamRoomsService } from "./team/teamRooms.js";
import { createTeamRoomsService } from "./team/teamRoomsService.js";
import { createAttemptService, type AttemptServiceImpl } from "./attempts/attemptService.js";
import { createAttemptStore } from "./attempts/attemptStore.js";
import { IRoomService } from "./rooms/contract.js";
import { IParityLedgerService } from "./parity-ledger/contract.js";
import { createParityLedgerService } from "./parity-ledger/app/parityLedgerService.js";
import { createParityLedgerFsStore } from "./parity-ledger/adapters/ledgerFsStore.js";
import { IHerdPaneService, IHerdService } from "./herd/contract.js";
import { terminalTextToLines } from "./terminal/terminalOutputBuffer.js";
import { createHerdService } from "./herd/adapters/createHerdService.js";
import { createRoomService, type RoomEngine } from "./rooms/app/roomEngine.js";
import { createRoomStore } from "./rooms/adapters/roomStore.js";
import { IEngineBuildHostService } from "./engine-builds/hostContract.js";
import { createEngineBuildProviders } from "./engine-builds/adapters/engineBuildProviderRegistration.js";
import { createEngineBuildHost } from "./engine-builds/adapters/engineBuildHost.js";
import { createEngineBuildService } from "./engine-builds/adapters/createEngineBuildService.js";
import { createTextOnlyParticipantRunner } from "./session/textOnlyParticipant.js";
import { createRoomAgentPort } from "./rooms/adapters/agentPort.js";
import { isLocalNetworkHost as isRoomLocalNetworkHost } from "@orvlet/provider";
import { isRemoteWorkspaceIdentity as isRoomRemoteIdentity } from "@orvlet/shared";
import { createAttemptGit } from "./attempts/attemptGit.js";
import { createGitCommandProvider } from "./git/providers/gitCommandProvider.js";
import { isLoopbackProviderBaseUrl } from "@orvlet/provider";
import { createRecipeService, type RecipeServiceImpl } from "./recipes/recipeService.js";
import { resolveUserHome } from "./recipes/recipeFiles.js";
import { ISkillSuggestionService } from "./skill-suggestions/skillSuggestions.js";
import { createAppCliService } from "./app-cli/appCliService.js";
import { IAppCliService } from "./app-cli/appCliContract.js";
import { createInsightsService, IInsightsService } from "./insights/insightsService.js";
import { createNotesService, INotesService } from "./notes/notesService.js";
import { createActivityLedgerService, IActivityLedgerService } from "./activity-ledger/activityLedgerService.js";
import { createGraphMemoryService, IGraphMemoryService } from "./graph-memory/graphMemoryService.js";
import { createTurnRoutingLog } from "./routing-log/turnRoutingLogService.js";
import { defaultRoutingLogFile } from "@orvlet/shared/node/routing-log";
import { createSecondLookService, ISecondLookService } from "./second-look/secondLookService.js";
import { createSetupShareService, ISetupShareService } from "./setup-share/setupShareService.js";
import { IAgentCustomizationService } from "./agent-customization/agentCustomization.js";
import { createAgentCustomizationService } from "./agent-customization/agentCustomizationService.js";
import {
  createSkillSuggestionService,
  type SkillSuggestionServiceImpl,
} from "./skill-suggestions/skillSuggestionService.js";
import { createCommandSandboxSettingsAccess } from "./system/commandSandboxSettings.js";
import {
  composeWorkspaceInstructions,
  type WorkspaceInstructionContributor,
} from "./workspace-instructions/workspaceInstructions.js";
import type { OrvletAgentCommandResolver } from "./orvlet-agent/orvletAgentProcessManager.js";
import {
  createOrvletAgentService,
  type OrvletComputerUseExecutor,
} from "./orvlet-agent/orvletAgentService.js";

/** Computer Use is implemented for macOS only (specs/computer-use.md). */
function isComputerUseHostPlatform(): boolean {
  return process.platform === "darwin";
}
import { createOrvletTaskIndexSyncer } from "./orvlet-agent/orvletTaskIndexSyncer.js";
import { createOrvletTaskServiceAdapter } from "./orvlet-agent/orvletTaskServiceAdapter.js";
import { IOrvletSessionService } from "./orvlet-session/orvletSession.js";
import { createOrvletSessionService } from "./orvlet-session/orvletSessionService.js";
import {
  createLocalHostRuntimeScalingController,
  type LocalHostRuntimeScalingController,
  type LocalHostRuntimeScalingControllerOptions,
} from "./runtime-scaling/index.js";

interface ServiceWithDisposeAll {
  disposeAll: () => void;
}

interface ServiceWithDisposeAllAndWait {
  disposeAllAndWait: () => Promise<void>;
}

function hasDisposeAll(instance: unknown): instance is ServiceWithDisposeAll {
  return (
    typeof instance === "object" &&
    instance !== null &&
    "disposeAll" in instance &&
    typeof (instance as { disposeAll?: unknown }).disposeAll === "function"
  );
}

function hasDisposeAllAndWait(instance: unknown): instance is ServiceWithDisposeAllAndWait {
  return (
    typeof instance === "object" &&
    instance !== null &&
    // RPC proxies synthesize functions on property reads. Only the owning Host disposes services.
    "disposeAllAndWait" in instance &&
    typeof (instance as { disposeAllAndWait?: unknown }).disposeAllAndWait === "function"
  );
}

const providerRuntimes = new WeakMap<ServiceCollection, ProviderRuntime>();
const providerProvisioningSources = new WeakMap<ServiceCollection, ProviderProvisioningSource>();
const providerProvisioningTriggerDisposers = new WeakMap<
  ServiceCollection,
  readonly (() => void)[]
>();
// TaskIndexRepo holds its own tasks-index.sqlite connection; the handle lifecycle
// dispose The chain must be unified: Windows Uphandle hangs up a temporary directory that allows the host to recover rm Strike EBUSY
// (stdioDesktopPresentationSurface and the stability of the resurrection, Linux of unlink-while-open The word hides the leakage.
// Like the other side tables ServiceCollection Registered and in dispose time united close.
/** The Host's GitHub adapter (with its saved-token store), for Host-owned features such as the PR watch. */
const hostGitHubServices = new WeakMap<ServiceCollection, GitHubService>();
/** The Local Host's Linear label read for scheduled Linear triggers (specs/linear-issue-tasks.md); never an RPC method. */
const hostLinearLabelPolls = new WeakMap<ServiceCollection, LinearHostLabelPoll>();

export function getHostLinearLabelPoll(services: ServiceCollection): LinearHostLabelPoll | undefined {
  return hostLinearLabelPolls.get(services);
}

export function getHostGitHubService(services: ServiceCollection): GitHubService | undefined {
  return hostGitHubServices.get(services);
}

const sharedSqliteRepos = new WeakMap<ServiceCollection, ReadonlyArray<{ close(): void }>>();
/** Local Host Capacity in the process; not accompanying ServiceCollection Exposure to General RPC Channel. */

/** Local Host within the process Provisioning Source; No evidence to be passed RPC exposed to Renderer. */
export function getProviderProvisioningSource(
  services: ServiceCollection,
): ProviderProvisioningSource | undefined {
  return providerProvisioningSources.get(services);
}

const managedHostApiNetworkTransports = new WeakMap<ServiceCollection, HostApiNetworkTransport>();
const hostRuntimeScalingControllers = new WeakMap<
  ServiceCollection,
  LocalHostRuntimeScalingController
>();
const hostTerminalServices = new WeakMap<ServiceCollection, TerminalServiceImpl>();
const serviceRuntimePreferencesRefreshers = new WeakMap<
  ServiceCollection,
  (runtimeEnv: Record<string, string | undefined>) => Promise<void>
>();

export function getLocalHostRuntimeScalingController(
  services: ServiceCollection,
): LocalHostRuntimeScalingController | undefined {
  return hostRuntimeScalingControllers.get(services);
}

/** Marks all unsubscribed live in-process local PTYs as abandoned when a keeper peer detaches. */
export function detachLocalTerminals(services: ServiceCollection): void {
  const registered = hostTerminalServices.get(services);
  if (registered) {
    registered.detachLocalClient();
    return;
  }
  const terminal = services.getOptional(ITerminalService) as Partial<TerminalServiceImpl> | undefined;
  if (typeof terminal?.detachLocalClient === "function") {
    terminal.detachLocalClient();
  }
}

/**
 * Applies allowlisted non-secret runtime environment values to a long-lived service collection
 * (such as an SSH keeper) and refreshes cached runtime preference state without restarting it.
 */
export async function refreshServiceRuntimePreferences(
  services: ServiceCollection,
  runtimeEnv: Record<string, string | undefined>,
): Promise<void> {
  await serviceRuntimePreferencesRefreshers.get(services)?.(runtimeEnv);
}

export function registerHostApiNetworkTransportForDispose(
  services: ServiceCollection,
  transport: HostApiNetworkTransport,
): void {
  managedHostApiNetworkTransports.set(services, transport);
}

/**
 * Create that includes all local services ServiceCollection
 *
 * @param options.parentPort - Electron host process of parentPort,
 *        used BroadcastService Moving through the window null Broadcasting is empty.
 */
export function createLocalServices(options: {
  credentialEncryption?: CredentialEncryptionPort;
  parentPort?: Parameters<typeof createBroadcastService>[0];
  /** Host Installation layer injection setup authority; with the network transport must come from the same Window Host The life cycle. */
  settingService?: ISettingService;
  /** Local injection Setting Shared writing lines; external remote Setting Not by their authority Host The migration is completed. */

  /** After the injection ServiceCollection Release and provision Host other app-managed Downloads to reuse. */
  hostApiNetworkTransport?: HostApiNetworkTransport;
  /** Desktop Host request Main Registration Agent Authorized accurate local video routes. */
  authorizeLocalMediaPreviewPath?: (path: string) => Promise<string>;
  registerArtifactFileMount?: (source: ArtifactFileMountSources) => Promise<string>;
  processLifecycleReporter?: RuntimeProcessLifecycleReporter;
  taskRuntimeReporter?: RuntimeTaskReporter;
  publishMcpMilestone?: PublishMcpMilestone;
  /** A task created a pull request with `gh pr create` (specs/session-pull-request-links.md); the desktop Host watches its end. */
  onTaskPullRequestsLinked?: NonNullable<Parameters<typeof createOrvletTaskIndexSyncer>[0]["onTaskPullRequestsLinked"]>;
  /** workspace File search is defaultly using the built-in filter; the following rules source is only in Host Injection at the time of installation is final realization. */
  workspaceFileSearchFilter?: WorkspaceFileSearchFilter;
  forwardSessionMessageSendRequested?: (
    request: SessionMessageSendRequested,
  ) => Promise<void> | void;
  /** After every automation this Host stores; the desktop Host tells Main the scheduler is needed (specs/scheduled-tasks.md). */
  onAutomationCreated?: () => void;
  /** desktop local host in manual run Directly after the shipment, without passing scheduler The normal path. */
  onAutomationManualRunRequested?: (params: {
    automation: OrvletAutomation;
    run: OrvletAutomationRun;
  }) => Promise<void>;
  // Point of Injection: default resolver can be covered dev/The table/SSH 3 types of distant forms;
  // Test or special hosts want to compel to go customized binary/The parameters are injected from here.
  orvletAgentCommandResolver?: OrvletAgentCommandResolver;
  /** Read-only lease for a currently loaded local project; absent in non-desktop Hosts. */
  getLocalTaskImportLease?: (target: { workspacePath: string; workspaceIdentity?: string }) => object | null;
  /** Desktop Main Early-released collection of aircraft runtime the environment; Local Host No longer synchronize after injection login shell. */
  runtimeProcessEnvPatch?: Record<string, string>;
  /** Last time on the table workspace Only when it is missing Agent The Child Process spawn.cwd to the bottom. */
  orvletAgentSpawnFallbackCwd?: string;
  /** desktop-attached remote server from Desktop Host Getting one-time sex Agent The network configuration. */
  remoteAgentNetwork?: {
    httpProxy?: string;
    noProxy?: string;
  };
  /** which belongs Environment of Orvlet Built-in Provider Config The physical path. */
  orvletBuiltinProviderConfigFilePath: string;
  /** HTTP Server Exposure only when the calling party clearly configure the certification Environment Provisioning target. */
  providerProvisioningTargetEnabled?: boolean;
  /** Desktop Host Private notification; only in Source Successful Sustainability Request Main Remote mirror image. */
  onProviderProvisioningSourceChanged?: (
    trigger: Exclude<ProviderProvisioningTrigger, "environment-online">,
  ) => void;
  serviceAuthorityMode?: ServiceAuthorityMode;
  agentRuntimeContext?: {
    runtimeSurface?: "desktop_local_host" | "remote_workspace_host";
  };
  /** One agent runtime per local project across main windows (specs/desktop-windows.md); desktop local Host only. */
  localRuntimePeers?: import("./orvlet-agent/localRuntimePeerRouting.js").LocalRuntimePeerBroker;
  /** Background terminal host (specs/persistent-terminals.md); injected by the desktop local host only. */
  terminalHost?: PersistentTerminalHostConfig;
  /** Row 2496: a prevent-sleep terminal profile asks Main to keep the Mac awake (the desktop local host only). */
  terminalKeepAwake?: (holdId: string, active: boolean) => void;
  /** Row 3401: validated OSC 7577 program-resume events intercepted on local or detached PTYs. */
  onTerminalOsc7577Resume?: (event: import("./terminal/terminal.js").TerminalOsc7577ResumeEvent) => void;
  /** Account connectors (specs/account-connectors.md): the Host that owns the accounts file answers the agent. */
  accountConnector?: AccountConnectorAgentHost;
  /** The same Host's accounts of a project, for each task's runtime preferences (names only, never a secret). */
  accountConnectorSummaries?: AccountConnectorSummariesHost;
  /** Computer Use bridge (host→main native helper); injected by the desktop local host only. */
  /** This instance's Orvlet Engine through Main (desktop local Host only; specs/orvlet-engine.md). */
  orvletEngine?: OrvletEnginePort;
  /** Model Studio training through Main (row 2814): the agent plans, and starts only an approved plan. */
  trainingAgent?: AppControlTrainingPort;
  /** Main-owned native observation; policy is never inferred from settings here. */
  subscribePowerPolicy?: (listener: (policy: OrvletEnginePower | undefined) => void) => () => void;
  computerUseExecutor?: OrvletComputerUseExecutor;
  /** Offscreen HTML preview bridge (specs/visual-replies.md, WS-1C); desktop local host only. */
  htmlPreview?: import("./orvlet-agent/orvletAgentService.js").OrvletHtmlPreviewExecutor;
  /** browser-use The Bridge ( host→main WebContentsView+CDP); desktop host Injection and lack of browser not to use. */
  browserControlExecutor?: {
    list(input: {
      requestId: string;
      sessionId: string;
      turnId?: string;
      workspaceKey: string;
      workspacePath: string;
      workspaceIdentity?: string;
      remoteSessionId?: string;
      clientMode: BrowserClientMode;
      sessionContext: "live" | "cached";
    }): Promise<BrowserBackendDescriptor[]>;
    execute(input: {
      requestId: string;
      browserId?: string;
      browserGeneration?: number;
      sessionId: string;
      turnId?: string;
      workspaceKey: string;
      workspacePath: string;
      workspaceIdentity?: string;
      remoteSessionId?: string;
      clientMode: BrowserClientMode;
      sessionContext: "live" | "cached";
      command: BrowserCommand;
      /** A held account step the user allowed (specs/browser-account-actions-v153-row-1374.md). */
      accountActionApproval?: { challengeId: string };
    }): Promise<{ ok: boolean; [k: string]: unknown }>;
  };
  /**
   * Supervised browser sessions (specs/browser-use.md, "Attention supervision (row 1531)"):
   * the Local Host owner admitted against before a browser command reaches the Main bridge.
   * Only the desktop local host injects one.
   */
  browserAttentionOwner?: import("./browser/browserAttentionOwner.js").BrowserAttentionOwner;
  /** Unified Local Host runtime scaling controller (specs/runtime-scaling.md, row 3302). */
  runtimeScalingController?: LocalHostRuntimeScalingController;
  /** Options forwarded when `createLocalServices` constructs its own scaling controller. */
  runtimeScalingOptions?: LocalHostRuntimeScalingControllerOptions;
}): ServiceCollection {
  const isDesktopAttachedRemote = options?.serviceAuthorityMode === "desktop-attached-remote";
  // host / remote server Follow-up services have previously been launched directly along the current process environment.
  // GUI Started by desktop, SSH/WSL/Docker lifted up remote server Often not getting users login shell in PATH,
  // causes bun This is only in shell profile Added orders are Orvlet Agent/Not visible in the terminal.
  // Here, the unified modification of the operation environment before all local services start, and in line with the integrated rg Injection PATH,
  // let Orvlet Agent, Terminal and Certification runtime Share the same set of commands to analyze the results.
  const runtimeProcessEnvPatch =
    options?.runtimeProcessEnvPatch ?? buildDefaultRuntimeProcessEnvPatch();
  initializeRuntimeProcessEnv({
    ...runtimeProcessEnvPatch,
    PATH: prependPathEntries(
      runtimeProcessEnvPatch.PATH ?? process.env.PATH,
      managedRuntimeBinDirectories(getOrvletDataRootDir()),
    ),
  });
  const resolveDesktopContextPromptEnabled = (): boolean | undefined => {
    const raw = process.env[ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV]?.trim();
    return raw === "1" ? true : raw === "0" ? false : undefined;
  };
  let currentRemoteAgentNetwork = options?.remoteAgentNetwork;

  // app signing itself CA: The first start to create a root CA (and then, for the agent The Child Process NODE_EXTRA_CA_CERTS of trust,
  // The export agent remarks with its private key. The creation failure should not interrupt the start-up (e.g., read-only file system), but only continues after recording the log.
  try {
    ensureAppCaCert();
  } catch (error) {
    console.error(formatLogPrefix("appCaCert", process.pid), "ensure app CA cert failed:", error);
  }

  const localSettings = options?.settingService ?? createSettingService();
  const settingService = createObservableSettingService(localSettings);
  const credentialService = createCredentialService({ encryption: options.credentialEncryption, resolveSecretReferences: true });
  const externalAgentService = createExternalAgentService({ credentials: credentialService });
  const runtimeScalingController =
    options?.runtimeScalingController ??
    createLocalHostRuntimeScalingController({
      evictionSweepIntervalMs: 0,
      initialPath: process.env.PATH ?? "",
      ...options?.runtimeScalingOptions,
      pathWatcher: {
        ...(options?.runtimeScalingOptions?.initialPath === undefined ? { readHostPath: () => process.env.PATH ?? "" } : {}),
        ...options?.runtimeScalingOptions?.pathWatcher,
      },
      onProviderPathRefresh: async (reason) => {
        await externalAgentService.refreshMissingAgentCommands?.();
        await options?.runtimeScalingOptions?.onProviderPathRefresh?.(reason);
      },
    });
  if (
    options?.runtimeScalingController &&
    typeof process.env.PATH === "string" &&
    process.env.PATH.length > 0
  ) {
    runtimeScalingController.updateHostPath(process.env.PATH);
  }
  runtimeScalingController.start();
  // The single owner of the Bitwarden reference index, the memory-only CLI session and resolved
  // values (row 3241; specs/bitwarden-vault-row3241.md).
  const bitwardenVaultOwner = canUseLocalBitwardenVault({ serviceAuthorityMode: options?.serviceAuthorityMode, runtimeSurface: options?.agentRuntimeContext?.runtimeSurface })
    ? createBitwardenVaultOwner({ credentials: credentialService }) : undefined;
  // Agent-requested secrets (row 3127, Wave 1E; specs/agent-secret-requests.md): references, files and the hourly sweep.
  const secretRequests = createSecretRequestService({
    credentials: credentialService,
    filesDir: join(getOrvletDataRootDir(), "secret-requests"),
    resolveSecretReference,
    // A test hook only: a real run proves expiry without waiting 24 hours.
    ...(Number(process.env.ORVLET_SECRET_REQUEST_TTL_MS) > 0 ? { ttlMs: Number(process.env.ORVLET_SECRET_REQUEST_TTL_MS) } : {}),
  });
  const backgroundTimerDisposers: Array<() => void> = [];
  {
    const sweepSecretRequests = () => void secretRequests.sweep().catch(() => undefined);
    const sweepStart = setTimeout(sweepSecretRequests, 30_000);
    const sweepTtl =
      Number(process.env.ORVLET_SECRET_REQUEST_TTL_MS) > 0
        ? setInterval(sweepSecretRequests, 5_000)
        : undefined;
    sweepTtl?.unref?.();
    sweepStart.unref?.();
    const sweepHourly = setInterval(sweepSecretRequests, 60 * 60_000);
    sweepHourly.unref?.();
    backgroundTimerDisposers.push(() => {
      clearTimeout(sweepStart);
      if (sweepTtl) clearInterval(sweepTtl);
      clearInterval(sweepHourly);
    });
  }
  // The one body that stores an agent-requested answer (row 3127, Wave 1E): the in-app agent tool
  // and the MCP bridge card both land here, so no caller bypasses the limits. Params from a renderer
  // channel are schema-validated first; the value goes only into the store, never into a returned note.
  const storeRequestedSecretValue = async (raw: unknown): Promise<SecretRequestStoreResponse> => {
    const parsed = secretRequestStoreParamsSchema.safeParse(raw);
    if (!parsed.success) return { ok: false as const, note: "The secret request was not well-formed." };
    const params = parsed.data;
    const input = {
      label: params.label,
      reason: params.reason,
      delivery: params.delivery,
      ...(params.fields ? { fields: params.fields } : {}),
      ...(params.url ? { url: params.url } : {}),
      ...(params.placeholder ? { placeholder: params.placeholder } : {}),
    };
    const invalid = secretRequests.validate(input);
    if (invalid) return { ok: false as const, note: invalid };
    const result = await secretRequests.submit(input, params.answer, params.projectKey);
    return result.ok ? result : { ok: false as const, note: result.note };
  };
  // Pasted secrets stay first, then a named Bitwarden reference (row 3241), both only on an approved call's
  // fill step (specs/pasted-secret-vault.md).
  const approvedSecret = createApprovedSecretResolver({
    pasted: (id) => credentialService.load(pastedSecretCredentialKey(id)),
    vault: bitwardenVaultOwner,
  });
  // Account connectors (specs/account-connectors.md): the desktop Local Host injects its account
  // service (`accountConnector`, `accountConnectorSummaries`) and registers the Settings service
  // itself; a remote-attached Host and the headless servers offer none.
  const accountConnectorSummaries = isDesktopAttachedRemote ? undefined : options?.accountConnectorSummaries;
  // Encrypted local storage (specs/encrypted-storage.md): loads the key when the store is encrypted
  // and resumes an unfinished conversion; task index writes wait for the key.
  const encryptedStorageService = createEncryptedStorageService({
    credentials: credentialService,
    paths: { dataRoot: getOrvletDataRootDir(), tasksIndexPath: getTasksIndexDatabasePath() },
    // Artifact and review encryption follows the stores' own per-call root.
    resolveDataRoot: getOrvletDataRootDir,
  });
  setHostStorageKeyGate(encryptedStorageService.start());
  const broadcastService = createBroadcastService(options?.parentPort ?? null);
  const parkingAdmission = createWorktreeParkingAdmission();
  const gitCheckpointService = withWorktreeOperationAdmission(createGitCheckpointService(), parkingAdmission, (_method, args) => { const target = worktreeOperationTarget(args); return target ? { ...target, resource: "git" } : null; });
  const hostApiNetworkTransport =
    options?.hostApiNetworkTransport ??
    createHostApiNetworkTransport(async () => {
      const settings = await settingService.get();
      return {
        httpProxy: settings.httpProxy,
        noProxy: settings.httpProxyNoProxy,
        caCertPath: settings.httpProxyCaCertPath,
        ...hostProxyExtrasFromSettings(settings),
      };
    });
  // Google Docs and Slides export (specs/google-docs-slides-export.md): tokens, journal and Google
  // requests stay on the Local Host; the renderer sees status and the sign-in only.
  const googleWorkspaceService = createGoogleWorkspaceService({
    credentials: credentialService,
    directory: join(getOrvletDataRootDir(), "google-workspace"),
    fetch: hostApiNetworkTransport.fetch,
    isOffline: async () => (await settingService.get()).offlineMode === true,
  });
  // Linear issues as a task source (specs/linear-issue-tasks.md): the key, the requests and the task
  // links stay on the Local Host; a desktop-attached remote server has none.
  const linearService = isDesktopAttachedRemote
    ? undefined
    : createLinearService({
        credentials: credentialService,
        directory: join(getOrvletDataRootDir(), "linear"),
        fetch: hostApiNetworkTransport.fetch,
        isOffline: async () => (await settingService.get()).offlineMode === true,
      });
  // Local file search (specs/local-file-search.md): this Mac's folders only, never on a
  // desktop-attached remote server. Meaning vectors come from the Model library's CLIP model on the
  // Orvlet Engine (the media service below, read when a pass or search runs).
  const naturalLanguageClient = isDesktopAttachedRemote ? undefined : createNaturalLanguageHelperClient();
  const localSearchService = isDesktopAttachedRemote
    ? undefined
    : createLocalFileSearchService({
        directory: join(getOrvletDataRootDir(), "local-search"),
        ...(naturalLanguageClient ? { textMeaning: createNaturalLanguageTextMeaningPort(naturalLanguageClient) } : {}),
        meaning: {
          model: async () => {
            if (!knowledgeEngineMedia) return { unavailable: "The Orvlet Engine is not available on this host." };
            const model = (await settingService.get()).orvletEmbeddingModel?.trim();
            return model
              ? { model }
              : { unavailable: "No image-text (CLIP) model is chosen. Choose one in Settings → Model library → Use for embeddings." };
          },
          embed: async (model, inputs, signal) => {
            if (!knowledgeEngineMedia) throw new Error("The Orvlet Engine is not available on this host.");
            return await knowledgeEngineMedia.multimodalEmbed(model, inputs, signal ? { signal } : {});
          },
        },
        pdfText: async (path, signal) => {
          const extractor = await resolveDefaultKnowledgePdfExtractor();
          if (!extractor) throw new Error("PDF text extraction is not available.");
          return await extractor(path, signal);
        },
        officeText: (bytes, kind, signal) => extractOfficeTextOffThread(bytes, kind, signal),
        frameHelperPath: () => resolvePdfTextHelper(),
        // Spoken moments (row 1979): local Whisper through the engine, with the Whisper folder of Local routes.
        transcribe: createLocalSearchEngineTranscriber({
          media: () => knowledgeEngineMedia,
          whisperModelPath: async () =>
            (await loadAudioRoutes(join(getOrvletDataRootDir(), "audio-routes", "v1", "routes.json"))).config.models.whisper,
        }),
        log: (message, details) => createServiceLogger("local-search").info(undefined, message, details),
      });
  // `/doctor` reads these Host services lazily, only when the user runs it (specs/context-and-doctor.md).
  const systemService = createSystemService({
    taskFolderLayoutApprovalAuthority:
      !isDesktopAttachedRemote && options?.agentRuntimeContext?.runtimeSurface === "desktop_local_host"
        ? "local-host"
        : "remote-host",
    ...(localSearchService ? { localSearch: localSearchService } : {}),
    // User-owned OTLP/HTTP export (row 3129): endpoints in a local file, header values in this
    // Host's credential store. It never sends anything unless the user chooses Test or Send.
    otlpExport: {
      credentialStore: credentialService,
      settingsPath: join(resolveAppConfigDir(), "otlp-export.json"),
    },
    // User-run CLIProxyAPI hub (row 3120): URL and switch in a local file, management key in this
    // Host's credential store. Nothing is contacted unless the user chooses Connect or Refresh.
    cliProxyHub: {
      credentialStore: credentialService,
      settingsPath: join(resolveAppConfigDir(), "cliproxy-hub.json"),
    },
    doctor: {
      dataDir: getOrvletDataRootDir(),
      getProviderView: () => providerRuntime.providerSettings.getView(),
      discoverModels: (providerId) =>
        providerRuntime.providerSettings.discoverModels(providerId),
      readDefaultModelSelection: () => modelSelectionConfiguredDefaultSource.read(),
      listMcpStatuses: (target) =>
        orvletAgentService.listMcpServerStatuses({ ...target, mode: "status" }),
    },
    // The project's pre-commit security hook (specs/security-gate.md): the same bundled CLI the
    // workspace agent runs, invoked as `orvlet security hook …` in the project folder.
    securityHook: {
      resolveCliCommand: async (workspacePath) => {
        const command = deriveEvaluationCliCommand(
          await (options?.orvletAgentCommandResolver ?? resolveEvaluationAgentCommand)({
            workspacePath,
            workspaceKey: workspacePath,
          }),
        );
        return options.orvletBuiltinProviderConfigFilePath
          ? {
              ...command,
              env: {
                ...command.env,
                [ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: options.orvletBuiltinProviderConfigFilePath,
              },
            }
          : command;
      },
    },
    // Doctor repairs (specs/doctor-repairs.md): the selected model chooses among the closed catalog;
    // every change goes through the same provider settings owners Settings → Models uses.
    doctorRepairs: {
      journalPath: join(getOrvletDataRootDir(), "doctor", "repair-journal.json"),
      // Regenerable caches only (rebuilt on demand); the catalog targets them by id, never by path.
      caches: [
        {
          id: "storage-preparation",
          label: "storage preparation compile cache",
          path: join(resolveAppConfigDir(), "cache", "storage-preparation"),
        },
      ],
      folderTrustPath: join(homedir(), ...FOLDER_TRUST_PATH_SEGMENTS),
      readFacts: async () => {
        const [view, selection] = await Promise.all([
          providerRuntime.providerSettings.getView(),
          modelSelectionConfiguredDefaultSource.read(),
        ]);
        return {
          ...(selection ? { defaultSelection: selection } : {}),
          providers: view.providers.map((provider) => ({
            providerId: provider.providerId,
            name: provider.providerName?.trim() || provider.providerId,
            enabled: provider.enabled,
            models: provider.models.map((model) => ({ modelId: model.modelId, enabled: model.enabled })),
          })),
        };
      },
      generateText: async ({ workspacePath, workspaceIdentity, prompt }) => {
        const selection = (await providerRuntime.modelSelection.getView()).preferredSelection;
        if (!selection) throw new Error("No model is available to analyse the report. Set up a model first.");
        if (!workspacePath) throw new Error("Open a project to analyse the report with a model.");
        const result = await orvletAgentService.generateWorkspaceText({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          selection,
          prompt,
          querySource: "doctor_repair_analysis",
          maxOutputTokens: 800,
          requestTimeoutMs: 120_000,
        });
        return { text: result.text, selection: { providerId: result.selection.providerId, modelId: result.selection.modelId } };
      },
      setModelEnabled: async (providerId, modelId, enabled) => {
        await providerRuntime.providerSettings.setPersonalModelEnabled(providerId, modelId, enabled);
      },
      setProviderEnabled: async (providerId, enabled) => {
        const provider = (await providerRuntime.providerSettings.getView()).providers.find(
          (candidate) => candidate.providerId === providerId,
        );
        if (!provider) throw new Error("The provider is not set up.");
        // The same overlay save Settings → Models uses for its switch (providerPersonalSave.ts).
        const { builtinModelIds: _builtin, personalModelIds: _personal, ...fields } = (provider.personalConfig ?? {}) as Record<string, unknown>;
        await providerRuntime.providerSettings.savePersonalProviderOverlay(providerId, structuredClone(fields) as never, { enabled });
      },
      saveDefaultModel: async (selection) => {
        await modelSelectionConfiguredDefaultSource.saveConfiguredDefault(selection);
      },
    },
  });
  const providerConfigLog = createServiceLogger("provider-config");
  const providerConfigRuntime = createProviderConfigRuntime({
    credentialStore: credentialService,
    orvletBuiltinFilePath: options.orvletBuiltinProviderConfigFilePath,
    onPersonalConfigRecovery: (event) => {
      providerConfigLog.warn(
        undefined,
        "Personal Provider Config Loading failed, retained the disk state and decreased by memory empty configuration",
        {
          error: event.error,
        },
      );
    },
    onPersonalConfigPollingError: (error) => {
      // The query error is only reversed once when it comes to a failure; the next round will still be re-tested by itself, avoiding continuous failure.
      providerConfigLog.warn(
        undefined,
        "Personal Provider Config The search fails, and will continue to try again",
        {
          error,
        },
      );
    },
  });

  const modelSelectionConfiguredDefaultSource = new NodeModelSelectionConfigRepository({
    personalRepository: providerConfigRuntime.personalRepository,
  });
  // Per-workspace provider switches (specs/workspace-model-provider-switch.md, row 3182): one file
  // read by the settings card, the model picker and provider request authentication.
  const workspaceModelProviders = createWorkspaceModelProviderStore();
  let providerConnectivityAgentService:
    | Pick<IOrvletAgentService, "testModelConnectivity">
    | undefined;

  const providerRuntime = createProviderRuntimeFromConfigRuntime({
    agentProfiles: createAgentProfileProviderSettings({
      cliStorageRoot: join(getOrvletDataRootDir(), "cli"),
      orvletBuiltinFilePath: options.orvletBuiltinProviderConfigFilePath,
      credentialStore: credentialService,
      async assertSessionOwner(input) {
        const sessions = await orvletAgentService.listSessions({ ...input, sessionIds: [input.sessionId], includeArchived: true });
        const key = input.workspaceIdentity?.trim() || input.workspacePath;
        if (!sessions.some(session => session.sessionId === input.sessionId && session.workspace.workspacePath === input.workspacePath &&
          (session.workspace.workspaceIdentity?.trim() || session.workspace.workspacePath) === key)) throw new Error("The profile task does not belong to this workspace.");
      },
    }),
    configRuntime: providerConfigRuntime,
    discovery: { loadCredential: (credentialRef) => credentialService.load(credentialRef) },
    ...(options?.orvletEngine ? { orvletEngine: options.orvletEngine } : {}),
    modelSelectionConfiguredDefaultSource,
    workspaceProviders: workspaceModelProviders,
    disposeModelSelectionConfiguredDefaultSource: () =>
      modelSelectionConfiguredDefaultSource.dispose(),
    testConnectivity: createProviderSettingsConnectivityTester({
      testModelConnectivity: async (input) => {
        if (!providerConnectivityAgentService) {
          throw new Error(
            "Agent Service Not yet completed the model connectivity test installation",
          );
        }
        return providerConnectivityAgentService.testModelConnectivity(input);
      },
    }),
  });
  const providerProvisioningSource = createProviderProvisioningSource({
    personalRepository: providerConfigRuntime.personalRepository,
    personalConfigFilePath: join(resolveAppConfigDir(), PERSONAL_PROVIDER_CONFIG_FILE_NAME),
  });
  const providerProvisioningDisposers = [
    ...backgroundTimerDisposers,
    providerConfigRuntime.configService.onDidChange((reason) => {
      // each of Window Host The same document will be submitted; only the process will be successfully submitted updated
      // As a synchronization trigger, avoid other Host of poll-changed Repeat one storage to multiple generations.
      if (reason === "personal:updated") {
        options.onProviderProvisioningSourceChanged?.("personal-config");
      }
    }),
  ];
  // bundled Server MCP the source of evidence. MCP Calling the identity and MCP The Question (/api/v1/mcp/usage)
  // This must be shared, otherwise the two sides"Currently elected Coding Plan Connected"The judgment will be divided.
  // The quantity side injection is the proof analysis rather than resolveHeaders: Requirements for training providerFamily,
  // mcpSync/hooks by citation orvletAgentService The closed package is an inertia call, the declaration order does not affect the initialization.
  // The dynamic-workflow gate is resolved locally from the Host environment (development override)
  // and the "Allow dynamic workflows" setting; there is no hosted configuration service
  // (specs/dynamic-workflows.md, "Availability").
  const resolveDynamicWorkflowConfig = async () => {
    const settings = await settingService.get();
    return resolveDynamicWorkflowClientConfig({
      env: process.env,
      settingEnabled: settings.dynamicWorkflowsEnabled,
    });
  };
  // The client configuration snapshot waits for the policy to reach the running agents, so a
  // renderer that re-reads its `/` catalog after the snapshot sees the new policy.
  let dynamicWorkflowPolicySync: Promise<unknown> = Promise.resolve();
  const dynamicWorkflowRefreshListeners = new Set<() => Promise<void> | void>();
  const notifyDynamicWorkflowConfigChanged = (): Promise<unknown> => {
    const sync = Promise.all(
      [...dynamicWorkflowRefreshListeners].map((listener) =>
        Promise.resolve(listener()).catch(() => undefined),
      ),
    );
    dynamicWorkflowPolicySync = sync;
    return sync;
  };
  const onDidChangeDynamicWorkflowConfig = (listener: () => Promise<void> | void) => {
    dynamicWorkflowRefreshListeners.add(listener);
    const unsubscribeSetting = settingService.onDidUpdate((event) => {
      if (!event.keys.includes("dynamicWorkflowsEnabled")) return;
      dynamicWorkflowPolicySync = Promise.resolve(listener()).catch(() => undefined);
    });
    return () => {
      dynamicWorkflowRefreshListeners.delete(listener);
      unsubscribeSetting();
    };
  };
  const readDynamicWorkflowClientConfig = async () => {
    await dynamicWorkflowPolicySync;
    return resolveDynamicWorkflowConfig();
  };
  const skillsService = createSkillsService({
    isDesktopRuntime: true,
    isDynamicWorkflowEnabled: async () => (await resolveDynamicWorkflowConfig()).enabled,
  });
  const mcpSyncService = createMcpSyncService({
    readSkillMcpDependencies: (request) => skillsService.getMcpDependencies(request),
    // mcp/list of host Consumption is gathered mcpSync Service; real state check is still in place agent The process.
    listMcpServerStatuses: (params) => orvletAgentService.listMcpServerStatuses(params),
    inspectMcpServer: (params) => {
      if (!orvletAgentService.inspectMcpServer) throw new Error("The MCP inspector is unavailable");
      return orvletAgentService.inspectMcpServer(params);
    },
    signOutMcpServer: (params) => {
      if (!orvletAgentService.signOutMcpServer) throw new Error("MCP sign-out is unavailable");
      return orvletAgentService.signOutMcpServer(params);
    },
    approveMcpToolDefinition: (params) => {
      if (!orvletAgentService.approveMcpToolDefinition) throw new Error("Tool definition approval is unavailable");
      return orvletAgentService.approveMcpToolDefinition(params);
    },
    callMcpToolFromInspector: (params) => {
      if (!orvletAgentService.callMcpToolFromInspector) throw new Error("The MCP inspector is unavailable");
      return orvletAgentService.callMcpToolFromInspector(params);
    },
    // Apps page (specs/mcp-apps.md).
    listMcpApps: (params) => {
      if (!orvletAgentService.listMcpApps) throw new Error("MCP Apps are unavailable");
      return orvletAgentService.listMcpApps(params);
    },
    readMcpAppResource: (params) => {
      if (!orvletAgentService.readMcpAppPageResource) throw new Error("MCP Apps are unavailable");
      return orvletAgentService.readMcpAppPageResource(params);
    },
    callMcpAppTool: (params) => {
      if (!orvletAgentService.callMcpAppPageTool) throw new Error("MCP Apps are unavailable");
      return orvletAgentService.callMcpAppPageTool(params);
    },
    registryFetch: hostApiNetworkTransport.fetch,
  });
  // MCP Bundles (specs/mcp-bundles.md): installed servers are user MCP entries; secrets stay in the
  // credential service and are resolved only when this local Host hands servers to its agent.
  const mcpBundleLog = createServiceLogger("mcp-bundles");
  const mcpBundleService = createMcpBundleService({
    credentials: credentialService,
    mcpSync: mcpSyncService,
    fetch: hostApiNetworkTransport.fetch,
  });
  const pluginSyncService = createPluginSyncService();
  const subagentsService = createSubagentsService({
    isDesktopRuntime: true,
    // Provisioning provider references resolve only against this Host's own provider configuration
    // (specs/agent-profiles.md, "Agent provisioning manifest"); no credential is read.
    resolveProviderReferences: async (providers) => {
      const view = await providerRuntime.providerSettings.getView();
      return Object.fromEntries(
        providers.map((providerId) => {
          const provider = view.providers.find((candidate) => candidate.providerId === providerId);
          const status = !provider ? "missing" : !provider.enabled ? "disabled" : provider.executable ? "ready" : "not-ready";
          return [providerId, status] as const;
        }),
      );
    },
  });
  // As long as the current process has been installed Provider Runtime, by that Environment own Selection View
  // Deciding to implement the condition. Desktop-attached remote Read the distance of your own Config/Account Facts.
  /** A `provider/model`'s first reasoning level, used when a comparison or judge chose none. */
  const registryDefaultReasoningLevel = (model: string): string | undefined => {
    const slash = model.indexOf("/");
    const entry = providerRuntime.registryService
      .getSnapshot()
      ?.registry.providers.find((provider) => provider.providerId === model.slice(0, slash))
      ?.models.find((candidate) => candidate.modelId === model.slice(slash + 1));
    return entry?.config.optionSpecs.reasoningLevel.values[0];
  };
  /** The price the user entered for a `provider/model`; Orvlet ships none (specs/model-cost-and-budgets.md). */
  const registryModelPrice = (model: string) => {
    const slash = model.indexOf("/");
    return providerRuntime.registryService
      .getSnapshot()
      ?.registry.providers.find((provider) => provider.providerId === model.slice(0, slash))
      ?.models.find((candidate) => candidate.modelId === model.slice(slash + 1))?.config.properties.price;
  };
  const modelSelectionReadinessSource = providerRuntime.modelSelection;
  // Project environments (specs/project-environments.md). Created before the worktree service so
  // worktree creation/removal on this Host runs its setup/cleanup hooks (specs/worktrees.md).
  // One folder trust store (specs/tool-approvals.md, "Folder trust") gates environment scripts and
  // lets worktrees created here inherit a trusted parent's decision (specs/worktrees.md).
  const folderTrustAccess = createFolderTrustSettingsAccess();
  // Config inheritance from other agent tools (specs/config-inheritance.md): this Host resolves the
  // workspaces whose files it holds; a remote workspace Host owns its remote identities.
  const configInheritanceHost = createConfigInheritanceHost({
    ownsRemoteWorkspaces: isDesktopAttachedRemote,
    isFolderTrusted: (target) => folderTrustAccess.isAutomationAllowed(target),
  });
  // SSH runner profiles (specs/cloud-runner-environments-row944-v153.md) and the runner tasks of local
  // projects (specs/cloud-runner-sessions.md, "Desktop: Runner tasks") belong to this Mac's Local Host.
  const environmentRunner = new EnvironmentProcessRunner();
  const environmentService = withRunnerTaskOperations(
    withRunnerEnvironmentOperations(
      // Agent-prepared setup (specs/environment-setup-assistant.md) runs in fresh worktrees on this Host.
      withEnvironmentSetupOperations(
        createEnvironmentService({
          parkingAdmission,
          runner: environmentRunner,
          secrets: credentialService,
          folderTrust: folderTrustAccess,
        }),
        { folderTrust: folderTrustAccess },
      ),
      isDesktopAttachedRemote ? null : undefined,
    ),
    isDesktopAttachedRemote ? null : undefined,
  );
  // Project instructions and pinned knowledge (specs/project-knowledge.md); local projects only.
  const projectKnowledgeService = withWorktreeOperationAdmission(createProjectKnowledgeService(), parkingAdmission, (_method, args) => worktreeOperationTarget(args));
  // Output styles (specs/personalization.md): custom files and per-task choices on this Host. An
  // open task is told through the agent service, which is created below and called only later.
  // Guided study (specs/guided-study.md): the Study style carries the learner calibration.
  const learnerProfileStore = createLearnerProfileStore(getOrvletDataRootDir);
  const outputStyleService = createOutputStyleService({
    readDefaultStyleId: async () => (await settingService.get()).outputStyle?.defaultStyleId,
    personalizePrompt: async (style) =>
      style.id === STUDY_OUTPUT_STYLE_ID && style.source === "built-in"
        ? studyPromptWithCalibration(style.prompt, await learnerProfileStore.read().catch(() => null))
        : undefined,
    // The learner's corrections also ride on every Study turn's reminder, next to the learner's
    // message, so later hints and practice follow them (specs/guided-study.md).
    personalizeReminder: async (style) =>
      style.id === STUDY_OUTPUT_STYLE_ID && style.source === "built-in"
        ? studyTurnReminder(await learnerProfileStore.read().catch(() => null))
        : undefined,
    applyToOpenTask: (ref, outputStyle) =>
      orvletAgentService.setSessionOutputStyle({
        sessionId: ref.taskId,
        workspacePath: ref.workspacePath,
        ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
        outputStyle,
      }),
  });
  // Roles and run budgets (specs/role-budget-administration.md, row 1509) and the learner's guardian
  // link (specs/guardian-learner-profiles.md, row 1513): one policy owner each on this Host. Every
  // local runtime's CommandInbox asks them through run admission before a run starts.
  const roleBudgetService = createRoleBudgetService({ dataRoot: getOrvletDataRootDir });
  const guardianService = createGuardianService({ dataRoot: getOrvletDataRootDir });
  const runAdmissionHost = isDesktopAttachedRemote
    ? null
    : createRunAdmissionHost({
        roleBudget: roleBudgetService,
        guardian: guardianService,
        taskOutputStyle: (ref) =>
          outputStyleService.getTaskOutputStyle(ref).then(
            (style) => style.effectiveStyleId,
            () => null,
          ),
      });
  const resolveOutputStylePreference = async (
    scope: OrvletSessionRuntimePreferencesScope,
    target: { workspacePath: string; workspaceIdentity?: string; sessionId: string },
  ): Promise<{ outputStyle?: { id: string; name: string; prompt: string; reminder?: string } }> => {
    // The runtime-preferences target always names the workspace (OrvletAgentWorkspaceTarget).
    if (scope !== "runtime-materialization") return {};
    const identity = target.workspaceIdentity?.trim();
    if (identity && isRemoteWorkspaceIdentity(identity)) return {};
    const outputStyle = await outputStyleService
      .resolveForSession(target.sessionId, {
        taskId: target.sessionId,
        workspacePath: target.workspacePath,
        ...(identity ? { workspaceIdentity: identity } : {}),
      })
      .catch(() => undefined);
    return outputStyle ? { outputStyle } : {};
  };
  // Knowledge collections (specs/knowledge-collections.md): indexed and searched on the Local Host.
  // The Orvlet Engine embeds with the Model library's chosen encoder (read from settings, which never
  // starts the engine); only the desktop Local Host has an engine port.
  const knowledgeEngine = options?.orvletEngine && !isDesktopAttachedRemote ? options.orvletEngine : undefined;
  // Loopback only, with the engine's per-process token resolved per call (never the user's proxy).
  // Embeddings come over the engine's shared-memory tensor ring when it has one
  // (specs/orvlet-engine-tensor-ipc-row-1191.md).
  const knowledgeEngineMedia = knowledgeEngine
    ? createOrvletEngineMediaService({ endpoint: () => knowledgeEngine.endpoint(), tensorTransport: process.platform === "darwin" })
    : undefined;
  const knowledgeService = createKnowledgeService({
    credentials: credentialService,
    // Mac sources (specs/knowledge-mac-sources.md): the connectors on in Settings → Connectors and the
    // helper Main handed to this Host; never on a desktop-attached remote server.
    ...(!isDesktopAttachedRemote
      ? {
          macSources: {
            resolve: async () => (await resolveAppleDataPreference((await settingService.get()).appleConnectorsEnabled)).appleData,
          },
        }
      : {}),
    ...(options?.subscribePowerPolicy ? { subscribePowerPolicy: options.subscribePowerPolicy } : {}),
    fetch: hostApiNetworkTransport.fetch,
    ...(knowledgeEngineMedia
      ? {
          orvletEngine: {
            chosenModel: async () => (await settingService.get()).orvletEmbeddingModel?.trim() || null,
            embed: (texts, embedOptions) => knowledgeEngineMedia.embed(texts, embedOptions),
          },
        }
      : {}),
  });
  // Media creation jobs (specs/media-creation-jobs.md): owned by this Host for its local projects.
  // The desktop Local Host offers the engine's image and speech routes; any Host offers the local
  // video tools the user declared as movie command routes.
  const mediaCreationHost = createMediaCreationHost({
    rootDir: () => join(getOrvletDataRootDir(), "media-jobs", "v1"),
    ...(knowledgeEngineMedia
      ? {
          engine: {
            media: knowledgeEngineMedia,
            chosenImageModel: async () => (await settingService.get()).orvletImageModel?.trim() || null,
            chosenVoice: async () => (await settingService.get()).readAloudEngineVoice?.trim() || undefined,
          },
        }
      : {}),
    commandRoutes: () => loadCommandRoutes(join(getOrvletDataRootDir(), "movie-routes", "v1", "routes.json")),
    // Media tool routes (specs/media-tool-routes.md): local tools and tools on runners the user owns.
    toolRoutes: { path: () => join(getOrvletDataRootDir(), "media-routes", "v1", "routes.json"), runnerHost: { env: process.env } },
    // Document parsers installed in the model library become Document to Markdown routes (specs/document-parser-library.md).
    ...(knowledgeEngine
      ? {
          documentParsers: {
            models: () => knowledgeEngine.listModels(),
            runtime: () => resolveDocumentParserRuntime(process.env, getOrvletDataRootDir()),
          },
          // Watch models the bundled engine runs itself (specs/model-watch-oct-2026.md, "Native routes").
          watchModels: {
            models: () => knowledgeEngine.listModels(),
            engineBinary: () => process.env.ORVLET_VIDEO_HELPER_PATH?.trim() || undefined,
          },
        }
      : {}),
    onWarning: (message) => createServiceLogger("media-creation").warn(message),
    // A remote workspace Host owns its remote identities (specs/media-creation-jobs.md).
    ownsRemoteWorkspaces: isDesktopAttachedRemote,
  });
  // Code map (specs/code-map.md): Tree-sitter index of local projects on the Local Host; embeddings
  // use the provider chosen in Settings → Knowledge.
  // Engine builds (specs/agent-built-inference-engines.md, "Local Host service, window and agent
  // tool"): runs live in Orvlet-owned storage; the engine is the bundled binary Main passes to this
  // Host's environment. Without it every request answers that the engine is unavailable.
  const engineBuildBinary = process.env.ORVLET_VIDEO_HELPER_PATH?.trim() || undefined;
  let engineBuildOwner: ReturnType<typeof createEngineBuildService> | undefined;
  const engineBuildHost = createEngineBuildHost({
    ...(engineBuildBinary ? { engineBinary: engineBuildBinary } : {}),
    // "Use as model provider" (specs/agent-built-inference-engines.md, "Model provider"): an ordinary
    // personal OpenAI-compatible provider whose key is the served engine's bearer token.
    providers: createEngineBuildProviders(providerRuntime.providerSettings),
    service: async () => {
      if (!engineBuildBinary) return { unavailable: "Engine builds need the bundled Orvlet Engine, which this Host does not have." };
      engineBuildOwner ??= createEngineBuildService({ root: join(getOrvletDataRootDir(), "engine-builds", "v1") });
      return engineBuildOwner;
    },
  });
  const codeMapService = withWorktreeOperationAdmission(createCodeMapService({ embeddings: knowledgeService.embeddingsForCodeMap(), parkingAdmission }), parkingAdmission, (_method, args) => worktreeOperationTarget(args));
  // Repository wiki (specs/repo-wiki.md): created below, next to the Git commit-message
  // generator, because its optional page prose reuses the same model owners.
  // Commit and pull request instructions (specs/commit-and-pr-instructions.md): user texts from
  // settings, project files only in folders whose trust allows automation.
  const gitInstructionsReader = createGitInstructionsReader({ settings: settingService, folderTrust: folderTrustAccess });
  // Branch names for new worktrees (row 3041) use the same model as commit messages; the generator is
  // created further below, so the worktree service reaches it through this reference.
  const branchNameModelRef: { current: GitCommitMessageGenerator | null } = { current: null };
  const gitServiceRef: { current: IGitService | null } = { current: null };
  const worktreeAutoCleanupRef: { current: import("./git/worktreeAutoCleanup.js").WorktreeAutoCleanup | null } = { current: null };
  async function liveWorktreePaths(paths: readonly string[]): Promise<string[]> {
    const live: string[] = [];
    for (const path of paths) {
      const key = turnKey({ workspacePath: path });
      if (runningTurns.get(key)?.size) {
        live.push(path);
        continue;
      }
      try {
        await orvletAgentService.getWorkspaceRuntimeIdentity({ workspacePath: path });
        // A loaded runtime alone is not a live task (row 3053): the process outlives its closed and finished tasks. The
        // worktree is live while a turn runs in it (task-index transitions) or the runtime holds a waiting or paused
        // session. If the sessions cannot be read the worktree stays live (fail closed).
        const sessions = await orvletAgentService.listSessions({ workspacePath: path, runtimePolicy: "existing-only", includeArchived: true });
        if ((runningTurns.get(key)?.size ?? 0) > 0 || sessions.some((session) => session.status === "running" || session.status === "waiting" || session.status === "paused")) live.push(path);
      } catch (error) {
        const absent = error as { code?: string; workspaceKey?: string };
        if (!(absent.code === "ORVLET_AGENT_RUNTIME_UNAVAILABLE" && absent.workspaceKey === path)) live.push(path);
      }
    }
    return live;
  }

  const gitWorktreeService = createGitWorktreeService({
    liveWorktreePaths,
    branchNameGenerator: async (input) => {
      const generator = branchNameModelRef.current;
      if (!generator) throw new Error("no model is ready");
      const selection = await generator.resolveCurrentModel({
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
      });
      return await generator.complete({
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        selection,
        prompt: input.prompt,
        querySource: "worktree_branch_name",
        maxOutputTokens: 80,
      });
    },
    parkingAdmission,
    parkingActivity: createWorktreeParkingActivityReader({
      hasLiveRuntime: async (target) => {
        try { await orvletAgentService.getWorkspaceRuntimeIdentity(target); return true; }
        catch (error) {
          // An explicit existing-only outcome for this exact identity means no live runtime.
          const absent = error as { code?: string; workspaceKey?: string };
          if (absent.code === "ORVLET_AGENT_RUNTIME_UNAVAILABLE" && absent.workspaceKey === (target.workspaceIdentity?.trim() || target.workspacePath)) return false;
          throw error;
        }
      },
      listEnvironmentRuns: () => environmentService.listRuns(),
      backgroundTerminals: async () => {
        if (!userTerminalsRef.current) throw new Error("The owning Host's background terminal activity is unavailable.");
        return await userTerminalsRef.current.getBackgroundTerminalStatus({ strict: true });
      },
      listTerminals: () => {
        if (!userTerminalsRef.current) throw new Error("The owning Host's terminal activity is unavailable.");
        return userTerminalsRef.current.listPaneSnapshots(0);
      },
    }),
    environmentHooks: environmentService,
    folderTrust: folderTrustAccess,
    // Settings → Git (specs/worktrees.md, "Worktree settings"), read on every create and cleanup.
    // The project identity selects a per-project submodule mode (row 3054).
    preferences: async (project) =>
      resolveWorktreePreferences(
        (await settingService.get()).gitWorkflow,
        project ? project.workspaceIdentity?.trim() || project.workspacePath : undefined,
      ),
  });
  // Row 3296: turning fastWorktreeCheckout off deletes the APFS checkout cache immediately.
  settingService.onDidUpdate((event) => {
    if (!event.keys.includes("gitWorkflow")) return;
    void settingService
      .get()
      .then((current) => gitWorktreeService.syncFastWorktreeCheckout(resolveWorktreePreferences(current.gitWorkflow).fastWorktreeCheckout))
      .catch((error: unknown) =>
        createServiceLogger("worktree-fast-cache").warn(undefined, "fast worktree checkout sync failed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  });
  // The user's integrated terminals; UserTerminalRead reads their recent output
  // (specs/interactive-terminals.md). The one terminal service is created below (it also needs the
  // terminal handoff service, which needs this agent service), so agents reach it through this ref.
  const userTerminalsRef: { current: TerminalServiceImpl | null } = { current: null };
  // Records the user's own message time on the task index (row 3180); set once the index exists below.
  const userMessageSinkRef: { current: ((message: { taskId: string; workspacePath: string; workspaceIdentity?: string; at: number }) => Promise<void>) | null } = { current: null };
  // Motion agent tools (specs/editable-motion.md, "Agent tools") reach the same artifact service the
  // design canvas uses; it is registered below, so agents reach it through this ref.
  const motionArtifactsRef: { current: IArtifactService | undefined } = { current: undefined };
  // App control tools (specs/app-control-tools.md): task operations use this Host's task service;
  // view and settings commands go to this Host's window on the workspace event channel.
  const appControlHost = createAppControlHost({
    // Only the workspace owner can read cold history from its local store.
    sessionDbPath: isDesktopAttachedRemote ? undefined : hostSessionDbPath(process.env),
    authorizeSessionRead: async (workspace, callerId, targetId) => {
      const status = await encryptedStorageService.getStatus();
      if (status.mode !== "plaintext" || status.conversion) return false;
      const [caller, target, locked] = await Promise.all([
        taskIndexRepo.getTaskMeta({ ...workspace, taskId: callerId }),
        taskIndexRepo.getTaskMeta({ ...workspace, taskId: targetId }),
        phoneControlHost?.lockedSessionIds(workspace.workspaceKey),
      ]);
      return !locked?.has(targetId) && [caller, target].every((task, i) => task &&
        task.taskId === (i === 0 ? callerId : targetId) && task.provider === ORVLET_AGENT_PROVIDER &&
        task.workspacePath === workspace.workspacePath && resolveWorkspaceKey(task) === workspace.workspaceKey);
    },
    get sharedCheckoutGuard() { return sharedCheckoutGuard; },
    ...(options?.trainingAgent ? { trainingAgent: options.trainingAgent } : {}),
    tasks: () => orvletTaskService,
    // Isolated tasks from app_start_task (specs/app-control-tools.md, "Isolated tasks").
    createWorktree: async (workspace, title) => {
      const created = await gitWorktreeService.create({ ...workspace, title, createdBy: "user", copyIncludedFiles: true });
      return { worktreePath: created.worktreePath, branch: created.branch };
    },
    // Review guides for several pull requests (row 3047): this Host's Git service, which owns the model port.
    startReviewGuides: (workspace, input) => gitServiceRef.current!.startReviewGuides({ ...workspace, numbers: input.numbers, ...(input.instructions ? { instructions: input.instructions } : {}) }),
    // The agent's worktree tools: Settings → Git switch, folder trust, this Host's worktree service.
    worktrees: {
      enabled: async () => resolveWorktreePreferences((await settingService.get()).gitWorkflow).agentWorktreeTools,
      trusted: (target) => folderTrustAccess.isAutomationAllowed(target),
      list: (workspace) => gitWorktreeService.list({ ...workspace, includeDirtyState: true }),
      create: (workspace, input) =>
        gitWorktreeService.create({
          ...workspace,
          title: input.title,
          ...(input.baseRef ? { baseRef: input.baseRef } : {}),
          ...(input.carryUncommittedChanges ? { carryUncommittedChanges: true } : {}),
          createdBy: "user",
          copyIncludedFiles: true,
        }),
      startFrom: async () => resolveWorktreePreferences((await settingService.get()).gitWorkflow).baseRef,
      isRemoteRef: async (repoRoot, ref) =>
        (await createGitCommandProvider().run({ cwd: repoRoot, args: ["rev-parse", "--verify", "--quiet", `refs/remotes/${ref}`] })).exitCode === 0,
      apply: (request) => gitWorktreeService.apply(request),
    },
    emit: (event) =>
      orvletTaskIndexSyncer
        .getWorkspaceEmitter({
          workspacePath: event.workspacePath,
          ...(event.workspaceIdentity ? { workspaceIdentity: event.workspaceIdentity } : {}),
        })
        .fire(event),
  });
  // Secure Enclave audit signing (specs/audit-log-secure-enclave-v153.md): Main names the bundled
  // helper; without it the store falls back to the software key and says why.
  const auditSigningHelperPath = process.env[AUDIT_SIGNING_HELPER_PATH_ENV]?.trim();
  // Every window's Host shares the credential store: key creation is serialized across them.
  const auditSigningKeys = createAuditSigningKeyStore(credentialService, {
    exclusive: auditSigningKeyFileLock(getCredentialsFile()),
    ...(auditSigningHelperPath && isAbsolute(auditSigningHelperPath)
      ? { secureEnclave: createSecureEnclaveAuditSigner(auditSigningHelperPath) }
      : {
          secureEnclaveMissingReason:
            process.platform === "darwin"
              ? "The Secure Enclave audit signing helper is not part of this installation."
              : "Hardware-backed audit signing uses the macOS Secure Enclave, which this host does not have.",
        }),
  });
  const auditAnchor = createAuditAnchorStore(credentialService, auditSigningKeys);
  // Chat-scoped phone control (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706): the
  // one owner of the durable phone-local lock and grants of this Local Host's conversations.
  const phoneControlHost = isDesktopAttachedRemote
    ? undefined
    : createPhoneControlHost({
        policyFile: join(getOrvletDataRootDir(), "phone-control", "v1", "conversations.json"),
        adapter: createPhoneDeviceAdapter({}),
        isSessionModelLocal: async (target) => {
          const snapshot = await orvletAgentService.readSession({ ...target, runtimePolicy: "start-if-needed", messageLimit: 1 });
          const model = snapshot.settings?.model?.current ?? snapshot.session?.model;
          if (!model) return false;
          const providers = providerRuntime.registryService.getSnapshot()?.registry.providers ?? [];
          const facts = describeCompletionProvider(providers, model.providerId);
          return Boolean(facts?.local && isPhoneLocalProviderBaseUrl(facts.baseUrl));
        },
        applyToOpenRuntime: async (target, phoneControl) => {
          await orvletAgentService.setSessionPhoneControl({ ...target, phoneControl });
        },
        forkParentOf: async (target) =>
          (await taskIndexRepo.listTaskMetas({ workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}), includeDeleted: true }))
            .find((meta) => meta.taskId === target.sessionId)?.forkedFromTaskId,
      });
  let autoCommitBeforeTurnInput: NonNullable<Parameters<typeof createOrvletAgentService>[0]>["beforeTurnInput"];
  // Review comments live with the task on the host that owns the workspace (specs/review-feedback.md).
  const reviewCommentStore = createReviewCommentStore({
    rootDir: () => join(getOrvletDataRootDir(), "review-comments", "v1"),
    onWarning: (message) => createServiceLogger("review-comments").warn(message),
    cipher: encryptedStorageService.artifactCipher("reviewComments"),
  });
  // Row 3073 (specs/provider-account-switcher.md): new tasks may start on the account with the most quota left.
  const taskAccountQuotaPolicy = createTaskAccountQuotaPolicy({
    file: join(getOrvletDataRootDir(), "task-account-quota-policy.json"),
    policy: async () => (await settingService.get()).providerAccountPolicy,
    accounts: async (providerId) => {
      await providerRuntime.start();
      const accounts = providerRuntime.registryService.getProvider(providerId)?.config.access.accounts;
      return accounts
        ? { activeId: accounts.activeId, entries: accounts.entries.map((entry) => ({ id: entry.id, name: entry.name, ...(entry.credentialRef ? { credentialRef: entry.credentialRef } : {}) })) }
        : null;
    },
    snapshots: async (scope) =>
      (await orvletAgentService.readProviderRateLimits?.({
        workspacePath: scope.workspacePath,
        ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
        sessionId: scope.taskId,
      }))?.providers ?? [],
    onDecision: (scope) =>
      orvletTaskIndexSyncer
        .getWorkspaceEmitter({ workspacePath: scope.workspacePath, ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}) })
        .fire({ type: "workspace_task_annotations_changed", taskId: scope.taskId, workspacePath: scope.workspacePath, ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}) }),
  });
  // Per-action takeover and its replayable audit (specs/takeover-audit.md): one Host session per
  // task, persisted under this Host's data root. The agent's browser and computer-use steps pass
  // through its gate; the panel reads the same session.
  const takeoverService = createTakeoverService({
    store: createTakeoverAuditFileStore(getOrvletDataRootDir()),
  });
  const takeoverPanelService = createTakeoverPanelService(takeoverService);
  // Learned shortcut replay (specs/learned-shortcut-replay.md): the Host store the runtime asks
  // before a model call; the exact same request replays its recorded steps with no model.
  const learnedShortcutService = createLearnedShortcutService({
    store: createFileLearnedShortcutStore((workspaceKey) => workspaceKey),
  });
  const learnedShortcutPanelService = createLearnedShortcutPanelService(learnedShortcutService);
  const modelGeometryService = createModelGeometryService();
  const openCodeTaskGateway = createOpenCodeTaskGateway({ credentials: credentialService });
  const textGeneratorService = createTextGeneratorService({
    getSettings: async () => (await settingService.get()).textGenerators,
    resolveSecret: (ref) => resolveSecretReference(ref),
    getManagedRequirements: async () => (await loadAdministratorRequirements()).requirements,
    isOfflineMode: async () => (await settingService.get()).offlineMode === true,
    fetchImpl: hostApiNetworkTransport.fetch,
  });
  const orvletAgentService = routeLocalRuntimeThroughPeers(createOrvletAgentService({
    takeoverService,
    learnedShortcuts: learnedShortcutService,
    parkingAdmission,
    beforeTurnInput: (submission) => autoCommitBeforeTurnInput?.(submission),
    appControl: (request) => appControlHost.handle(request),
    conveneCouncil: (request) =>
      isDesktopAttachedRemote || options?.agentRuntimeContext?.runtimeSurface === "remote_workspace_host"
        ? Promise.resolve({ ok: false, code: "remote_unsupported", message: CONVENE_COUNCIL_REMOTE_MESSAGE })
        : conveneCouncil(request),
    createWorkflowWorktree: (params) => gitWorktreeService.createForWorkflow(params),
    worktreeReadiness: (request) => gitWorktreeService.getReadiness(request.workspace, request.wait),
    ...(runAdmissionHost ? { runAdmission: runAdmissionHost } : {}),
    // The storage key for this Host's own agents (specs/encrypted-storage.md).
    resolveStorageKey: (keyId) => encryptedStorageService.keyForAgent(keyId),
    // The audit log signing key of this machine (specs/audit-log.md).
    resolveAuditSigningKey: () => auditSigningKeys.get(),
    signAuditHash: (keyId, hash) => auditSigningKeys.sign(keyId, hash),
    // The newest signed entry, kept outside the agent's database (specs/audit-log.md).
    auditAnchor,
    // Credential broker secrets of this Host (specs/credential-broker.md).
    // An agent-requested reference (row 3127) is one-use and bound to the project that asked.
    resolvePastedSecret: async (id, projectKey) =>
      (await approvedSecret(id)) ?? (projectKey ? await secretRequests.resolve(id, projectKey) : undefined),
    storeRequestedSecret: (params) => storeRequestedSecretValue(params),
    consumeRequestedSecretFile: (path) => secretRequests.consumeFile(path),
    onUserMessage: (message) => {
      void userMessageSinkRef.current?.(message);
    },
    protectPastedSecrets: async (text) => {
      const extracted = extractPastedSecrets(text);
      for (const secret of extracted.secrets) await credentialService.save(pastedSecretCredentialKey(secret.id), secret.value);
      return extracted.text;
    },
    resolveBrokerCredential: async (name) =>
      (await credentialService.load(`${CREDENTIAL_BROKER_CREDENTIAL_PREFIX}${name}`)) ?? undefined,
    ...(isDesktopAttachedRemote
      ? {}
      : {
          readUserTerminal: (request) =>
            (userTerminalsRef.current?.readUserTerminalOutput({
              workspacePath: request.workspace.workspacePath,
              maxLines: request.maxLines,
              ...(request.terminalId ? { terminalId: request.terminalId } : {}),
            }) ?? Promise.resolve({ ok: false as const, errorMessage: "Integrated terminals are not ready yet." })),
          // Interrupted-turn terminal receipt (specs/interrupted-terminal-scrollback-v153-row-1230.md).
          snapshotWorkspaceTerminals: ({ workspaceKey }) => {
            const terminals = userTerminalsRef.current;
            if (!terminals) return { ok: false as const, errorMessage: "Integrated terminals are not ready yet." };
            return { ok: true as const, snapshot: terminals.snapshotWorkspaceTerminalOutput({ workspaceKey }) };
          },
        }),
    // ReviewCommentResolve (specs/review-feedback.md): only comments delivered to the asking chat.
    resolveReviewComments: async (request) => {
      const scope = { taskId: request.reviewTaskId, requesterSessionId: request.sessionId };
      const outcome = request.ids.length > 0 ? await reviewCommentStore.resolveDelivered({ ...scope, ids: request.ids }) : { resolved: [], refused: [] };
      const replyOutcome = request.replies?.length
        ? await reviewCommentStore.replyDelivered({ ...scope, replies: request.replies })
        : { replied: [], refused: [] };
      return {
        ok: true as const,
        resolved: outcome.resolved,
        ...(replyOutcome.replied.length ? { replied: replyOutcome.replied } : {}),
        refused: [...outcome.refused, ...replyOutcome.refused],
      };
    },
    // SearchSessions (specs/session-search.md); the repo is created below and only read on request.
    searchSessions: withPhoneLocalSessionsHidden(
      createSessionSearchHandler(
        () => taskIndexRepo,
        isDesktopAttachedRemote ? undefined : (request) => knowledgeService.embedForAgent(request),
      ),
      // Phone-local conversations never appear in another chat's search (row 1706).
      (workspaceKey) => phoneControlHost?.lockedSessionIds(workspaceKey) ?? Promise.resolve(new Set<string>()),
    ),
    // KnowledgeSearch (specs/knowledge-collections.md): collections live on the Local Host only.
    ...(isDesktopAttachedRemote
      ? {}
      : {
          searchKnowledge: async (request) => stampKnowledgeCitationEvidence(await knowledgeService.searchForAgent(request), request.workspace, (input) => knowledgeService.inspect(input)),
          inspectKnowledgeCitation: (request) => knowledgeService.inspect(request),
          // MemoryRecall by meaning (specs/agent-memory.md): only an encoder on this Mac.
          embedTexts: (request) => knowledgeService.embedForAgent(request),
          readKnowledgeDocument: (request) => knowledgeService.readDocumentForAgent(request),
          readGitHubReference: (request) => {
            const github = getHostGitHubService(services);
            if (!github) throw new Error("GitHub references are not available on this Orvlet host.");
            return createGitHubReferenceReader({ git: services.get(IGitService), github })(request);
          },
          // CodeMap (specs/code-map.md): local projects of this Host only.
          // The agent waits at most 55 s; a query embedding is cancelled after 50 s.
          queryCodeMap: (request) => codeMapService.queryForAgent({ ...request, signal: AbortSignal.timeout(50_000) }),
          // EngineBuild (specs/agent-built-inference-engines.md): this Host's runs of the agent's own workspace.
          engineBuild: (request) => engineBuildHost.agent(request.request, {
            agentName: request.agentName,
            workspacePath: request.workspace.workspacePath,
            ...(request.workspace.workspaceIdentity ? { workspaceIdentity: request.workspace.workspaceIdentity } : {}),
            ...(request.signal ? { signal: request.signal } : {}),
          }),
        }),
    // CreateMotion / EditMotion / ReadMotion: the motion documents of this Host's own task.
    motion: createMotionAgentHost(() => motionArtifactsRef.current),
    // GenerateImage (specs/orvlet-engine-images.md): this Mac's engine, desktop Local Host only.
    ...(knowledgeEngineMedia
      ? {
          generateImage: createAgentImageGenerator(
            knowledgeEngineMedia,
            async () => (await settingService.get()).orvletImageModel,
            // The conditioning contract (specs/media-conditioning-row1572.md): validated against the
            // engine catalog; the ordered assets of each conditioned request are retained.
            ...(knowledgeEngine
              ? [{
                  catalog: () => knowledgeEngine.listModels(false),
                  retainRoot: () => join(getOrvletDataRootDir(), "media-conditioning", "v1"),
                }]
              : []),
          ),
        }
      : {}),
    // GenerateMedia (specs/media-creation-jobs.md): one job on a local route of this runtime's workspace.
    generateMedia: (request, signal) => mediaCreationHost.generateForAgent(request, signal),
    // SuggestTask / DismissSuggestedTask (specs/suggested-tasks.md): stored with the asking task.
    ...createSuggestedTaskHostHandlers(
      () => taskIndexRepo,
      (target) =>
        orvletTaskIndexSyncer
          .getWorkspaceEmitter({
            workspacePath: target.workspacePath,
            ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          })
          .fire({ type: "workspace_task_annotations_changed", ...target }),
    ),
    resolveInheritedMcpServers: (target, takenNames) =>
      configInheritanceHost.resolveTaskMcpServers(target, takenNames),
    ...(isDesktopAttachedRemote
      ? {
          augmentExternalSessionRuntimePreferences: async (preferences, target) => {
            if (target.scope !== "runtime-materialization") return preferences;
            const [inheritedContext, inheritedMcpServers] = await Promise.all([
              configInheritanceHost.resolveRuntimeBundle(target),
              configInheritanceHost.resolveTaskMcpServers(target, []),
            ]);
            return {
              ...preferences,
              ...(inheritedContext ? { inheritedContext } : {}),
              ...(inheritedMcpServers.length > 0 ? { inheritedMcpServers } : {}),
            };
          },
        }
      : {}),
    ...(isDesktopAttachedRemote
      ? {}
      : {
          resolveMcpServers: async (servers) => {
            // Startup enforcement of the extension allowlist (specs/extension-allowlist.md): a
            // blocked server is never handed to the agent; Settings → MCP shows why.
            const allowed = filterMcpServersByAllowlist(
              servers,
              await createExtensionAllowlistAccess().policy(),
              (name, reason) => mcpBundleLog.warn(undefined, "MCP server blocked by the extension allowlist", { name, reason }),
            );
            return resolveMcpServerCredentialReferences(allowed, {
              load: (key) => credentialService.load(key),
              readRecords: () => mcpBundleService.readRecords(),
              warn: (message, details) => mcpBundleLog.warn(undefined, message, details),
            });
          },
        }),
    openCodeTaskRequest: openCodeTaskGateway.request,
    closeOpenCodeTasks: openCodeTaskGateway.closeOwner,
    // Row 2927 (specs/task-knob-tuning.md): saved task presets of an Orvlet Engine model travel with its
    // endpoint; a preset made by another engine version is stale and not sent.
    resolveProviderRequestAuth: withEngineTaskPresets(createProviderRequestAuthResolver({
      resolveAgentProfileAuth: createAgentProfileProviderAuth({
        cliStorageRoot: join(getOrvletDataRootDir(), "cli"),
        orvletBuiltinFilePath: options.orvletBuiltinProviderConfigFilePath,
        credentialStore: credentialService,
      }),
      start: () => providerRuntime.start(),
      registry: providerRuntime.registryService,
      credentialStore: credentialService,
      credentialPools: providerRuntime.credentialPools,
      endpointPools: providerRuntime.endpointPools,
      credentialSources: providerRuntime.credentialSources,
      ...(options?.orvletEngine ? { orvletEngine: options.orvletEngine } : {}),
      // specs/provider-account-switcher.md "Per-task account": the task's own account, if any.
      // A pin the user chose wins; otherwise the quota policy's once-made decision (row 3073).
      readTaskProviderAccount: async (scope) =>
        (await taskIndexRepo.getTaskProviderAccount(scope)) ?? (await taskAccountQuotaPolicy.resolve(scope))?.accountId ?? null,
      // specs/managed-policy.md: the administrator's allowedProviders list; a blocked provider
      // never starts, and the task keeps its history.
      readManagedRequirements: async () => (await loadAdministratorRequirements()).requirements,
      // specs/workspace-model-provider-switch.md: a provider turned off for this project refuses to
      // start, including a queued message or a delegated follow-up in that workspace.
      readWorkspaceProviders: async () => (await workspaceModelProviders.read()).file,
    }), async (modelId) => {
      const version = options?.orvletEngine ? (await options.orvletEngine.state().catch(() => undefined))?.version : undefined;
      return await createTaskPresetStore(taskPresetDirectory()).requestPresets(modelId, version);
    }),
    // Local endpoint pool leases (specs/ollama-endpoint-pools.md): released once by the agent's
    // outcome report, or wholesale when its process goes away.
    releaseProviderEndpointLease: (released) =>
      providerRuntime.endpointPools.release({
        poolId: released.providerId,
        leaseId: released.leaseId,
        outcome: released.outcome,
        ...(released.retryAfterMs === undefined ? {} : { retryAfterMs: released.retryAfterMs }),
        ownerKey: providerEndpointLeaseOwnerKey(released.workspace),
      }),
    releaseProviderEndpointLeasesOf: (workspace) =>
      providerRuntime.endpointPools.releaseOwner(providerEndpointLeaseOwnerKey(workspace)),
    ...(modelSelectionReadinessSource ? { modelSelectionReadinessSource } : {}),
    authorizeLocalMediaPreviewPath: options?.authorizeLocalMediaPreviewPath,
    // Not here serviceAuthorityMode cut off — SSH/WSL/Docker of desktop-attached-remote host
    // It is the ones themselves workspace The only judge, the grain when opened far away workspace It also provides workflow.
    resolveDynamicWorkflowClientConfig: async () => resolveDynamicWorkflowConfig(),
    onDidChangeDynamicWorkflowConfig,
    commandResolver: options?.orvletAgentCommandResolver,
    presentationSurface: () =>
      resolveOrvletAgentPresentationSurface({
        runtimeSurface: options?.agentRuntimeContext?.runtimeSurface,
        serviceAuthorityMode: options?.serviceAuthorityMode,
        desktopContextPromptEnabled: resolveDesktopContextPromptEnabled(),
      }),
    onAutomationManualRunRequested: options?.onAutomationManualRunRequested,
    ...(options?.onAutomationCreated ? { onAutomationCreated: options.onAutomationCreated } : {}),
    // createLocalServices Although exposed reporter The injection point, the old assembly does not continue to be delivered
    // OrvletAgentProcessManager, causes host Never to main Reported Agent spawn/exit, Process Monitor
    // It does not see the actual operation Agent, It is also impossible to verify whether the read-only to write upgrades can be repeated in the same process.
    processLifecycleReporter: options?.processLifecycleReporter,
    spawnFallbackCwd: options?.orvletAgentSpawnFallbackCwd,
    // browser-use: host→main The bridge is delivered agent service of onRequest browserExecute and router.
    browserControlExecutor: options?.browserControlExecutor,
    // Supervised browser sessions (specs/browser-use.md, "Attention supervision (row 1531)"):
    // the Local Host owner admitted against before a browser command reaches the Main bridge.
    browserAttentionOwner: options?.browserAttentionOwner,
    // Computer Use (specs/computer-use.md): only the desktop local host injects an executor.
    computerUseExecutor: options?.computerUseExecutor,
    // Offscreen HTML preview (specs/visual-replies.md, WS-1C): desktop local host only.
    ...(options?.htmlPreview ? { htmlPreview: options.htmlPreview } : {}),
    // PhoneControl tool calls (row 1706): the Local Host's phone control owner.
    ...(phoneControlHost
      ? {
          phoneControlExecute: (params, workspace) => phoneControlHost.execute(params, workspace),
          phoneControlReadable: async (params, workspace) =>
            params.targetSessionId === params.sessionId ||
            !(await phoneControlHost.lockedSessionIds(workspace.workspaceIdentity?.trim() || workspace.workspacePath)).has(params.targetSessionId),
        }
      : {}),
    // Account connectors (specs/account-connectors.md): only a Host that owns accounts answers.
    ...(options?.accountConnector ? { accountConnector: options.accountConnector } : {}),
    textGeneratorService,
    // MCP OAuth sign-ins of this Host's agents (specs/mcp-oauth-storage.md), OS-encrypted.
    exportGoogleWorkspace: (request) => googleWorkspaceService.exportForAgent(request),
    describeGoogleWorkspace: (request) => googleWorkspaceService.describeForAgent(request),
    // In-place edits (specs/google-workspace-in-place-edit.md): proposals and approvals stay on this Host.
    editGoogleWorkspace: (request) => googleWorkspaceService.editForAgent(request),
    ...(options?.credentialEncryption
      ? {
          mcpOAuthCredentials: createMcpOAuthCredentialHost({
            cipherProvider: createCredentialCipherProvider({ encryption: options.credentialEncryption }),
          }),
        }
      : {}),
    // WebSearch backends (specs/web-search.md): current settings and the credential store.
    resolveWebSearchBackend: async () =>
      resolveWebSearchBackendForRequest({
        settings: (await settingService.get()).webSearch,
        loadCredential: (key) => credentialService.load(key),
        loadProviderSearchUrl: async (providerId) => {
          const snapshot = await providerConfigRuntime.configService.read();
          const effective = snapshot.orvletBuiltinProviders.overlay(snapshot.personalProviders);
          return effective.get(providerId)?.api?.standaloneWebSearch?.url;
        },
      }),
    resolveComputerUsePolicy: async () => {
      const settings = await settingService.get();
      return {
        enabled: settings.computerUseEnabled === true && isComputerUseHostPlatform(),
        allowedApps: settings.computerUseAllowedApps ?? [],
        readOnlyApps: settings.computerUseReadOnlyApps ?? [],
        deniedApps: settings.computerUseDeniedApps ?? [],
      };
    },
    // Set the page HTTP the agent, No Proxy + customized CA by spawn Reading the Injection agent The Child Process env,
    // covered model API / MCP / Bash Export traffic and trust the user’s clear configuration certificate; change after the next start agent to enter into force.
    resolveSpawnEnv: async () => {
      const [settings] = await Promise.all([settingService.get(), providerRuntime.start()]);
      // Inbounded Subagent The old cover must be CLI It is independently read before importing, and cannot wait for the set page operation.
      await subagentsService.prepareRuntimeState();
      const agentNetwork =
        isDesktopAttachedRemote && currentRemoteAgentNetwork
          ? currentRemoteAgentNetwork
          : {
              httpProxy: settings.httpProxy,
              noProxy: settings.httpProxyNoProxy,
            };
      // Host It is the only writer of the old configuration migration. Agent spawn Wait for the initial completion, avoid Worker
      // First to get that still does not exist provider_config.json Publish short time Registry.
      await providerConfigRuntime.start();
      return {
        // Sensitive environment values of custom coding agents (row 3104): captured and removed by the runtime, handed to that agent only.
        ...(await agentSecretSpawnEnv(credentialService, process.env as ExternalAgentLookupEnv)),
        // This Host answers memory leases (specs/unified-memory-lease-broker.md, "Host path").
        ...(options?.orvletEngine?.memoryLease ? { [MEMORY_LEASE_HOST_ENV]: "1" } : {}),
        // Image attachments are downscaled to this long edge (Settings → General; specs/image-attachment-guard.md).
        ORVLET_IMAGE_MAX_EDGE: settings.imageAttachmentMaxEdge === "original" ? "2000" : "1568",
        // Settings → General → "Retry failed model requests" off: the agent makes one attempt (specs/model-request-retries.md).
        ...(settings.modelRequestRetriesDisabled === true ? { ORVLET_MODEL_RETRY_MAX_RETRIES: "0" } : {}),
        ...buildAgentRuntimeEnv({
          httpProxy: agentNetwork.httpProxy,
          noProxy: agentNetwork.noProxy,
          caCertPath: settings.httpProxyCaCertPath,
        }),
        // the host Authority analyzed origin (Included settings send the override) to agent, otherwise agent Only the side
        // env and guidance, test env + Custom end point when both sides trust determined input cross, official MCP The whole fail closed.
        ...createNodeProviderRuntimePathEnv({
          // Built-in Active The route according to the present Endpoint Isolation, cannot pass through a fixed route synchronized
          // getter to read; Agent spawn We have to wait for this round Endpoint Source Completed analysis and materialization.
          orvletBuiltinFilePath: await providerConfigRuntime.resolveOrvletBuiltinActiveFilePath(),
          personalFilePath: join(resolveAppConfigDir(), PERSONAL_PROVIDER_CONFIG_FILE_NAME),
        }),
      };
    },
    ...(isDesktopAttachedRemote
      ? { sessionRuntimePreferencesAuthority: "external" as const }
      : {
          sessionRuntimePreferencesAuthority: "local" as const,
          resolveSessionRuntimePreferences: async (scope, target) => {
            // The budget is unified, and no option remote configuration can be set as local/The Phone shared-host Creates the session precondition.
            const settings = await settingService.get();
            const modelContextBudgetStrategy = DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY;
            // Workspace instructions hook (specs/project-environments.md): contributors in output order.
            // Resolved only when the runtime is materialized; environmentService is created below and
            // this runs only after agent processes start.
            let tasteInstructionSnapshot: import("@orvlet/shared").TasteInstructionSnapshot | undefined;
            const workspaceInstructionContributors: WorkspaceInstructionContributor[] = [
              createEnvironmentWorkspaceInstructionContributor(environmentService),
              // Settings → Personalization (specs/personalization.md).
              createPersonalizationWorkspaceInstructionContributor(settingService),
              // Learned coding taste (specs/taste-profile.md): local counts only.
              createTasteWorkspaceInstructionContributor(settingService, undefined, (snapshot) => { tasteInstructionSnapshot = snapshot; }),
              // Settings → Git commit and pull request instructions (specs/commit-and-pr-instructions.md).
              createGitInstructionsWorkspaceInstructionContributor(gitInstructionsReader),
              // Pinned project knowledge (specs/project-knowledge.md).
              createProjectKnowledgeWorkspaceInstructionContributor(projectKnowledgeService),
              // Knowledge collections the agent can search (specs/knowledge-collections.md).
              createKnowledgeWorkspaceInstructionContributor(knowledgeService),
              // The CodeMap tool when this project has a built code map (specs/code-map.md).
              createCodeMapWorkspaceInstructionContributor(codeMapService),
            ];
            const [workspaceInstructions, inheritedContext, inheritedMcpServers] =
              scope === "runtime-materialization"
                ? await Promise.all([
                    composeWorkspaceInstructions(workspaceInstructionContributors, target),
                    // Returns nothing for a remote identity: this Host does not hold its files.
                    configInheritanceHost.resolveRuntimeBundle(target),
                    // Also answered here so a rebuilt v4 runtime keeps them (specs/config-inheritance.md).
                    configInheritanceHost.resolveTaskMcpServers(target, []),
                  ])
                : [undefined, undefined, []];
            const preferences = {
              ...(workspaceInstructions ? { workspaceInstructions } : {}),
              ...(scope === "runtime-materialization" && tasteInstructionSnapshot ? { tasteInstructionSnapshot } : {}),
              ...(inheritedContext ? { inheritedContext } : {}),
              ...(inheritedMcpServers.length > 0 ? { inheritedMcpServers } : {}),
              askUserQuestionAutoResolutionEnabled:
                resolveAskUserQuestionAutoResolutionEnabled(settings.askUserQuestionAutoResolutionEnabled),
              nativeSearchEnhancementsEnabled: settings.nativeSearchEnhancementsEnabled !== false,
              autoCompactThresholdPercent: settings.autoCompactThresholdPercent,
              autoCompactStrategy: settings.autoCompactStrategy,
              ...(settings.systemPromptProfile && settings.systemPromptProfile !== "frontier-full"
                ? { systemPromptProfile: settings.systemPromptProfile }
                : {}),
              attachmentTokenBudget: settings.attachmentTokenBudget,
              contextHandoffMaxChars: settings.contextHandoffMaxChars,
              // Workspace Memory and Settings → Memory → Recall relevant memories automatically,
              // derived exactly as the remote-workspace Host does (specs/memory-auto-recall.md).
              ...memoryRuntimePreferencesFromSettings(settings),
              historyPersistence: settings.historyPersistence ?? "save-all",
              secureWipeOnDelete: settings.secureWipeOnDelete === true,
              modelContextBudgetStrategy,
              // Computer Use tools are registered only for an enabled, supported desktop local host.
              computerUse: {
                enabled:
                  settings.computerUseEnabled === true &&
                  isComputerUseHostPlatform() &&
                  options?.computerUseExecutor !== undefined,
                allowedApps: settings.computerUseAllowedApps ?? [],
                readOnlyApps: settings.computerUseReadOnlyApps ?? [],
                deniedApps: settings.computerUseDeniedApps ?? [],
              },
              // Web search backend choice, without URL or key (specs/web-search.md).
              webSearch: webSearchRuntimePreferenceFromSettings(settings.webSearch),
              // GenerateMedia where this Host has an engine (specs/media-creation-jobs.md).
              ...(knowledgeEngineMedia ? { mediaGeneration: { enabled: true } } : {}),
              // GenerateImage only where this Host has an engine and an image model is chosen.
              ...(knowledgeEngineMedia && settings.orvletImageModel?.trim()
                ? { imageGeneration: { enabled: true, model: settings.orvletImageModel.trim() } }
                : {}),
              // Prompt-injection warnings (specs/prompt-injection-warnings.md).
              promptInjection: promptInjectionRuntimePreferenceFromSettings(settings.promptInjection),
              // Settings → Git → Allow the agent to force-push (specs/git-agent-policy.md).
              gitAgentPolicy: resolveGitAgentPolicy(settings.gitWorkflow),
              // Apple data connectors (specs/apple-connectors.md): macOS local Host with the helper built.
              ...(await resolveAppleDataPreference(settings.appleConnectorsEnabled)),
              // Account connectors of this project (specs/account-connectors.md): names only, never a secret.
              ...(accountConnectorSummaries && !target.remoteSessionId && !(target.workspaceIdentity?.trim() && isRemoteWorkspaceIdentity(target.workspaceIdentity.trim()))
                ? await accountConnectorSummaries(target.workspaceIdentity?.trim() || target.workspacePath)
                    .then((accountConnectors) => (accountConnectors.length > 0 ? { accountConnectors } : {}))
                    .catch((error: unknown) => {
                      // Without the summaries the task simply gets no account tools; nothing is retried.
                      createServiceLogger("account-connectors").warn(undefined, "Account summaries for the task could not be read", { error: error instanceof Error ? error.message : String(error) });
                      return {};
                    })
                : {}),
              // Output style of the task, else the global default (specs/personalization.md).
              ...(await resolveOutputStylePreference(scope, target)),
            };
            // A phone-local conversation (row 1706): no external MCP servers or account connectors,
            // and the runtime offers no web, browser, plugin or cross-chat tools and only local models.
            const phone = phoneControlHost && target.sessionId ? await phoneControlHost.runtimePreference({
              workspacePath: target.workspacePath,
              ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
              sessionId: target.sessionId,
            }) : {};
            if (!phone.phoneControl) return preferences;
            const { inheritedMcpServers: _mcp, appleData: _appleData, ...localOnly } = preferences;
            const withoutAccounts: OrvletSessionRuntimePreferencesResult = { ...localOnly, phoneControl: phone.phoneControl };
            delete withoutAccounts.accountConnectors;
            return withoutAccounts;
          },
        }),
  }), options?.localRuntimePeers, (message, details) => createServiceLogger("local-runtime").info(undefined, message, details));
  providerConnectivityAgentService = orvletAgentService;
  // desktop-continuous UI Direct subscription orvletSessionService, to surround Orvlet task adapter of
  // mapServiceEvent The path, which leads task_complete I will never write again sqlite, The side bar spinner not to stop.
  // in services The layer is shared taskIndexRepo + syncer, session Any entrance will wake up
  // shadow Subscribe to, take runtime The end is in sqlite.
  const taskIndexRepo = new TaskIndexRepo();
  userMessageSinkRef.current = (message) =>
    taskIndexRepo.noteUserMessage({ workspacePath: message.workspacePath, workspaceIdentity: message.workspaceIdentity, taskId: message.taskId, at: message.at }).catch(() => undefined);
  // Each task's outputs live on the host that owns the workspace (specs/present-deliverables.md).
  // specs/task-scratch.md: writes inside the task's scratch folder are not outputs; the service lists
  // and promotes its files.
  const taskScratchRoot = () => join(getOrvletDataRootDir(), "task-scratch", "v1");
  const taskOutputStore = withTaskScratch(
    createTaskOutputStore({
      rootDir: () => join(getOrvletDataRootDir(), "task-outputs", "v1"),
      onWarning: (message) => createServiceLogger("task-outputs").warn(message),
      listDeletedTaskIds: (workspaceKey) => taskIndexRepo.listDeletedTaskIds({ workspacePath: workspaceKey }),
      scratchDirFor: (workspaceKey, taskId) => taskScratchDir({ rootDir: taskScratchRoot(), workspaceKey, taskId }),
    }),
    taskScratchRoot,
  );
  const orvletTaskIndexSyncer = createOrvletTaskIndexSyncer({
    localMembership: options?.localRuntimePeers ? broadcastService : undefined,
    agentService: orvletAgentService,
    taskIndexRepo,
    taskOutputStore,
    ownsRemoteWorkspaces: isDesktopAttachedRemote,
    publishMcpMilestone: options.publishMcpMilestone,
    onActionTaskState: (state) => environmentRunner.observeTaskState(state),
    onActionTaskInvalidated: (target) => environmentRunner.forgetTask({ ...target, taskId: target.sessionId }),
    ...(options.onTaskPullRequestsLinked ? { onTaskPullRequestsLinked: options.onTaskPullRequestsLinked } : {}),
  });
  const orvletSessionService = createOrvletSessionService({
    agentService: orvletAgentService,
    taskIndexSyncer: orvletTaskIndexSyncer,
  });
  // Tasks of this Host with a running turn (specs/dots.md, "Only while you are away").
  if (options.taskRuntimeReporter) {
    trackRunningTurns(orvletTaskIndexSyncer, options.taskRuntimeReporter,
      (target) => !isLocalRuntimeObserver(orvletAgentService, target));
  }
  // The model the user chose (the preferred selection): commit messages, insights, memory
  // reorganization and Second look use it through the workspace agent.
  const readPreferredSelection = async () => (await providerRuntime.modelSelection.getView()).preferredSelection ?? null;
  const gitCommitMessageGenerator = new GitCommitMessageGenerator({
    currentModelProvider: {
      async readCurrentModel() {
        // The source-control writer role (row 3042) writes commit and pull request text when set
        // and available; otherwise the preferred model does, as before.
        const { roles } = await providerRuntime.modelSelection.getRoleDefaults();
        const writer = roles.find((entry) => entry.role === "sourceControlWriter" && entry.status === "available")?.selection;
        if (writer) return writer;
        const preferred = (await providerRuntime.modelSelection.getView()).preferredSelection ?? null;
        if (preferred) return preferred;
        const configuredGenerator =
          (await textGeneratorService.resolvePurposeGenerator("commitMessage")) ??
          (await textGeneratorService.resolvePurposeGenerator("prDescription"));
        if (configuredGenerator) {
          return {
            providerId: configuredGenerator.kind,
            modelId: configuredGenerator.model,
          };
        }
        return null;
      },
    },
    textGenerator: {
      async generateText(params) {
        const purpose = resolveTextGeneratorPurposeForQuerySource(params.querySource);
        if (purpose) {
          const generated = await textGeneratorService.tryGenerateForPurpose(
            purpose,
            buildTextGeneratorRequestFromWorkspaceParams({
              prompt: params.prompt,
              maxOutputTokens: params.maxOutputTokens,
            }),
          );
          if (generated) {
            return {
              text: generated.text,
              selection: {
                providerId: params.selection.providerId || generated.providerKind,
                modelId: generated.model || params.selection.modelId,
              },
            };
          }
        }
        return await orvletAgentService.generateWorkspaceText({
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
          selection: params.selection,
          prompt: params.prompt,
          querySource: params.querySource,
          maxOutputTokens: params.maxOutputTokens,
          requestTimeoutMs: params.requestTimeoutMs,
        });
      },
    },
    logger: createServiceLogger("git-commit-message"),
  });
  const dictationSessionRouter = createDictationSessionRouter({ textGeneratorService });
  const stateFileHandoffService = createStateFileHandoffService({
    logger: createServiceLogger("StateFileHandoff"),
  });
  void dictationSessionRouter;
  void stateFileHandoffService;
  branchNameModelRef.current = gitCommitMessageGenerator;
  // Repository wiki (specs/repo-wiki.md): Host-owned generated guide; storage lives outside
  // the repo. Page prose reuses the commit-message model owners (provider-runtime selection +
  // the workspace agent's generateWorkspaceText) and is attempted only for a selection whose
  // provider the registry describes as local, so a wiki refresh never makes a hidden network
  // call; otherwise the service records factual listings only.
  const repoWikiService = withWorktreeOperationAdmission(createRepoWikiService({
    proseModel: {
      async readSelection() {
        const selection = (await providerRuntime.modelSelection.getView()).preferredSelection ?? null;
        if (!selection) return null;
        const facts = describeCompletionProvider(providerRuntime.registryService.getSnapshot()?.registry.providers ?? [], selection.providerId);
        return facts?.local ? selection : null;
      },
      // A model the user chose for this run (specs/repo-wiki.md, "Per-run model and language"):
      // it must be configured on this Host; a cloud model is allowed only by that explicit choice,
      // and the run records whether it was local.
      async resolveRequested({ requested }) {
        const providers = providerRuntime.registryService.getSnapshot()?.registry.providers ?? [];
        const provider = providers.find((entry) => entry.providerId === requested.providerId);
        const facts = describeCompletionProvider(providers, requested.providerId);
        if (!provider || !facts || !provider.models.some((model) => model.modelId === requested.modelId)) {
          throw new Error(`${requested.providerId}/${requested.modelId} is not a configured model`);
        }
        return {
          selection: {
            providerId: requested.providerId,
            modelId: requested.modelId,
            ...(requested.options ? { options: requested.options } : {}),
          },
          local: facts.local,
        };
      },
      async generateText(params) {
        return await orvletAgentService.generateWorkspaceText({
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
          selection: params.selection,
          prompt: params.prompt,
          querySource: params.querySource,
          maxOutputTokens: params.maxOutputTokens,
          requestTimeoutMs: params.requestTimeoutMs,
          ...(params.signal ? { signal: params.signal } : {}),
        });
      },
    },
  }), parkingAdmission, (_method, args) => worktreeOperationTarget(args));
  const githubService = createGitHubService({
    credentialStore: credentialService,
    get sharedCheckoutGuard() { return sharedCheckoutGuard; },
  });
  // Automatic commits after agent turns (specs/auto-commit.md): opt-in per local project.
  const autoCommitStore = createAutoCommitStore(join(getOrvletDataRootDir(), "auto-commit.json"));
  // Independent review of finished plan steps (specs/plan-step-review.md): the Host's record of reviews.
  const planStepReviews = createPlanStepReviewService();
  // Which workspaces have a running turn in this Host, from the same task-index transitions the quit guard uses.
  // Used by both automatic worktree cleanup (row 3053) and shared-checkout ref-switch admission (row 3291).
  const activeTurnTargets = new Map<string, { workspacePath: string; workspaceIdentity?: string }>();
  const runningTurns = new Map<string, Set<string>>();
  const turnKey = (target: { workspacePath: string; workspaceIdentity?: string }) => resolveWorkspaceKey(target);
  orvletTaskIndexSyncer.onSessionTurnStarted(({ target }) => {
    const key = turnKey(target);
    runningTurns.set(key, (runningTurns.get(key) ?? new Set()).add(target.sessionId));
    activeTurnTargets.set(key, {
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    });
  });
  orvletTaskIndexSyncer.onSessionTerminalEvent(({ target }) => {
    const key = turnKey(target);
    const sessions = runningTurns.get(key);
    if (sessions?.delete(target.sessionId) && sessions.size === 0) {
      runningTurns.delete(key);
      activeTurnTargets.delete(key);
    }
  });
  if (!isDesktopAttachedRemote) {
    const planStepReviewEngine = createPlanStepReviewEngine({
      settings: async (workspace) => {
        const { settings } = await autoCommitStore.get(workspace);
        return { enabled: settings.reviewPlanSteps === true, fixRounds: resolvePlanStepFixRounds(settings.planReviewFixRounds) };
      },
      reviewModel: async () => resolveWorktreePreferences((await settingService.get()).gitWorkflow).reviewModel ?? undefined,
      collectDiff: createPlanStepDiffCollector(),
      review: async (input) =>
        await orvletAgentService.reviewChanges({
          workspacePath: input.target.workspacePath,
          ...(input.target.workspaceIdentity ? { workspaceIdentity: input.target.workspaceIdentity } : {}),
          operationId: input.operationId,
          sessionId: input.target.sessionId,
          sourceLabel: input.step.slice(0, 300) || "plan step",
          files: input.files,
          mode: "plan-step",
          ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
        }),
      sendFix: async (target, text) => {
        const ack = await orvletAgentService.sendConversationCommandV4({
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          envelope: createHostCommandEnvelope({
            type: "sendText",
            payload: { text, requestedDelivery: "guide" },
            sessionId: target.sessionId,
          }),
        });
        return ack.status === "accepted" || ack.status === "duplicate";
      },
      publish: planStepReviews.publish,
      log: (level, message, details) => createServiceLogger("plan-step-review")[level](undefined, message, details),
    });
    orvletTaskIndexSyncer.onSessionTerminalEvent((event) => {
      void planStepReviewEngine.turnEnded(
        { workspacePath: event.target.workspacePath, ...(event.target.workspaceIdentity ? { workspaceIdentity: event.target.workspaceIdentity } : {}), sessionId: event.target.sessionId },
        event.kind === "turn.completed" && event.phase === "completedSuccess",
      );
    });
    const planStepCommits = createPlanStepCommitEngine({
      store: autoCommitStore,
      onStepFinished: (step) => void planStepReviewEngine.stepFinished(step),
      log: (level, message, details) => createServiceLogger("auto-commit")[level](undefined, message, details),
    });
    const autoCommit = createAutoCommitEngine({
      store: autoCommitStore,
      stepCommittedPaths: (target) => planStepCommits.drainCommittedPaths(target),
      model: gitCommitMessageGenerator,
      log: (level, message, details) => createServiceLogger("auto-commit")[level](undefined, message, details),
      // Worktree tasks that finish with a draft pull request (specs/auto-commit.md, "Worktree tasks").
      worktreeTasks: createWorktreeTaskPublisher({
        enabled: async () => resolveWorktreePreferences((await settingService.get()).gitWorkflow).finishWorktreeTasks,
        listWorktrees: (request) => gitWorktreeService.list(request),
        git: createGitCommandProvider(),
        github: githubService,
      }),
    });
    bindAutoCommitToTaskIndex(orvletTaskIndexSyncer, autoCommit);
    // Plan steps are observed on the Host for every running local turn, with or without an open task view.
    bindPlanStepsToTaskIndex(orvletTaskIndexSyncer, orvletAgentService, planStepCommits, {
      // The one Host-level plan observer feeds both plan-step commits and plan-step reviews
      // (specs/plan-step-review.md): the commit engine reports each finished step to the review engine.
      enabled: async (workspace) => {
        const { settings } = await autoCommitStore.get(workspace);
        return settings.commitPlanSteps === true || settings.reviewPlanSteps === true;
      },
      log: (level, message, details) => createServiceLogger("auto-commit")[level](undefined, message, details),
    });
    // Archived worktree cleanup (specs/worktrees.md): opt-in; checked a few minutes after start and
    // every six hours. Each worktree is parked only after a verified snapshot; failures keep it.
    const runWorktreeRetention = async () => {
      try {
        const preferences = resolveWorktreePreferences((await settingService.get()).gitWorkflow);
        if (preferences.archivedCleanupDays === null && preferences.keepLimit === null) return;
        const result = await gitWorktreeService.runRetention(
          { archivedAfterDays: preferences.archivedCleanupDays, keepLimit: preferences.keepLimit },
          { hasUnarchivedTasks: async (worktreePath) => (await taskIndexRepo.listTaskMetas({ workspacePath: worktreePath, archived: false })).length > 0 },
        );
        if (result.parked.length > 0 || result.kept.length > 0) {
          createServiceLogger("worktree-retention").info(undefined, "worktree retention ran", { parked: result.parked.length, kept: result.kept.length });
        }
      } catch (error) {
        createServiceLogger("worktree-retention").warn(undefined, "worktree retention failed", { error: error instanceof Error ? error.message : String(error) });
      }
    };
    // Automatic worktree cleanup (row 3053, specs/worktrees.md): opt-in; at startup, when the setting changes
    // and every hour. Safe worktrees only, each removal re-checked; every removal, keep and failure is reported.
    const worktreeAutoCleanup = createWorktreeAutoCleanup({
      worktrees: gitWorktreeService,
      settings: async () => {
        const parsed = automaticWorktreeCleanupSchema.safeParse((await settingService.get()).gitWorkflow?.automaticWorktreeCleanup);
        return parsed.success ? parsed.data : undefined;
      },
      liveWorktreePaths,
      tasksSettled: async (path) =>
        (await taskIndexRepo.listTaskMetas({ workspacePath: path })).length > 0 &&
        (await taskIndexRepo.listTaskMetas({ workspacePath: path, archived: false })).length === 0,
      mergedPullRequest: async (project, branch, headSha) => {
        const found = await githubService.findMergedPullRequestForBranch({ ...project, branch, headSha });
        return found.ok ? found.value : null;
      },
      store: createWorktreeCleanupReportStore(),
    });
    worktreeAutoCleanupRef.current = worktreeAutoCleanup;
    const runAutoCleanup = (trigger: "startup" | "change" | "hourly") =>
      void worktreeAutoCleanup.run({ trigger }).then(
        (report) => {
          const removed = report.projects.reduce((count, project) => count + project.removed.length, 0);
          if (removed > 0 || report.projects.some((project) => project.failed.length > 0)) createServiceLogger("worktree-cleanup").info(undefined, "automatic worktree cleanup ran", { trigger, removed });
        },
        (error: unknown) => createServiceLogger("worktree-cleanup").warn(undefined, "automatic worktree cleanup failed", { error: error instanceof Error ? error.message : String(error) }),
      );
    const autoCleanupStart = setTimeout(() => runAutoCleanup("startup"), 45_000);
    autoCleanupStart.unref?.();
    // Hourly; ORVLET_WORKTREE_CLEANUP_INTERVAL_MS (at least 5 s) lets a real-app run observe the timer without waiting an hour.
    const hourlyMs = Math.max(5_000, Number(process.env.ORVLET_WORKTREE_CLEANUP_INTERVAL_MS) || 60 * 60_000);
    const autoCleanupHourly = setInterval(() => runAutoCleanup("hourly"), hourlyMs);
    autoCleanupHourly.unref?.();
    settingService.onDidUpdate((event) => {
      if (event.keys.includes("gitWorkflow")) runAutoCleanup("change");
    });
    const retentionStart = setTimeout(() => void runWorktreeRetention(), 3 * 60_000);
    retentionStart.unref?.();
    const retentionInterval = setInterval(() => void runWorktreeRetention(), 6 * 60 * 60_000);
    retentionInterval.unref?.();
    providerProvisioningDisposers.push(() => {
      clearTimeout(autoCleanupStart);
      clearInterval(autoCleanupHourly);
      clearTimeout(retentionStart);
      clearInterval(retentionInterval);
    });
    autoCommitBeforeTurnInput = (submission) =>
      autoCommit.submitTurnInput(submission, {
        ...(submission.requestedDelivery ? { requestedDelivery: submission.requestedDelivery } : {}),
        ...(submission.questionAnswer ? { questionAnswer: true } : {}),
      });
  }
  // Repository trust for user Git actions (specs/git-hardening.md): this Host's own decisions.
  const repositoryTrustStore = createGitRepositoryTrustStore(join(getOrvletDataRootDir(), GIT_REPOSITORY_TRUST_FILE));
  setGitRepositoryTrustResolver(repositoryTrustStore.resolver);
  const sharedCheckoutGuard = createSharedCheckoutGuard({
    git: createGitCommandProvider(),
    listActiveTasks: async (): Promise<ActiveCheckoutTask[]> => {
      const active: ActiveCheckoutTask[] = [];
      for (const [workspaceKey, sessionIds] of runningTurns.entries()) {
        if (sessionIds.size === 0) continue;
        const target = activeTurnTargets.get(workspaceKey);
        const workspacePath = target?.workspacePath ?? workspaceKey;
        const metas = await taskIndexRepo
          .listTaskMetas({
            workspacePath,
            ...(target?.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          })
          .catch(() => []);
        const byId = new Map(metas.map((meta) => [meta.taskId, meta]));
        for (const sessionId of sessionIds) {
          const meta = byId.get(sessionId);
          active.push({
            taskId: sessionId,
            title: meta?.title?.trim() || "Active task",
            workspacePath: meta?.workspacePath ?? workspacePath,
            ...(target?.workspaceIdentity
              ? { workspaceIdentity: target.workspaceIdentity }
              : meta?.workspaceIdentity
                ? { workspaceIdentity: meta.workspaceIdentity }
                : {}),
          });
        }
      }
      return active;
    },
  });
  const gitService = createGitService({
    subprocessCache: runtimeScalingController.gitCache,
    parkingAdmission,
    sharedCheckoutGuard,
    otherThreadsInWorktree: async (worktreePath, exceptTaskId) =>
      (await taskIndexRepo.listTaskMetas({ workspacePath: worktreePath })).filter((meta) => meta.taskId !== exceptTaskId).length,
    get worktreeAutoCleanup() {
      return worktreeAutoCleanupRef.current ?? undefined;
    },
    autoCommitStore,
    repositoryTrustStore,
    commitMessageGenerator: gitCommitMessageGenerator,
    worktreeService: gitWorktreeService,
    workspaceProviderService: createWorkspaceProviderService({
      providers: async () => gitWorkflowSettingsSchema.parse((await settingService.get()).gitWorkflow ?? {}).workspaceProviders ?? [],
      folderTrust: folderTrustAccess,
    }),
    githubService,
    // Forge accounts and pull requests (specs/source-control-forges.md): tokens in the OS-backed credential service.
    forgeService: createForgeService({
      githubService,
      credentialStore: credentialService,
      settings: createFileForgeSettingsStore(join(getOrvletDataRootDir(), "forge-hosts.json")),
    }),
    // specs/repository-clone-and-discovery.md "Tests only": an isolated desktop run may clone a
    // scratch bare repository by path. Nothing in the app sets this variable.
    cloneService: createRepositoryCloneService({
      allowFileProtocolForTesting: process.env.ORVLET_TEST_ALLOW_FILE_CLONE === "1",
      // Tests only (needs the file protocol switch above): the HTTPS leg of a clone falls back to this local source.
      ...(process.env.ORVLET_TEST_ALLOW_FILE_CLONE === "1" && process.env.ORVLET_TEST_CLONE_HTTPS_SOURCE
        ? { httpsFallbackSourceForTesting: () => process.env.ORVLET_TEST_CLONE_HTTPS_SOURCE as string }
        : {}),
    }),
    instructionsReader: gitInstructionsReader,
    mergeCreditsDefault: async () => (await settingService.get()).gitWorkflow?.removeAgentCreditsOnMerge === true,
  });
  gitServiceRef.current = gitService;
  // task wrapper by Orvlet task service adapter Provided; the core session The state of Orvlet agent server to maintain.
  const orvletTaskService = createOrvletTaskServiceAdapter({
    forwardSessionMessageSendRequested: options.forwardSessionMessageSendRequested,
    takeoverService,
    // Archived worktree cleanup (specs/worktrees.md): record archive time; unarchive restores a
    // cleaned-up worktree from its snapshot.
    onTaskArchivedChange: (target, archived) =>
      void recordTaskArchivedChange(gitWorktreeService, target, archived).catch((error: unknown) =>
        createServiceLogger("worktree-retention").warn(undefined, "worktree bookkeeping after archive failed", { error: error instanceof Error ? error.message : String(error) }),
      ),
    orvletAgentService,
    taskIndexRepo,
    // specs/task-scratch.md: a task's scratch folder is removed only with the task.
    removeTaskScratch: async (workspaceKey, taskIds) => {
      for (const taskId of taskIds) {
        await removeTaskScratchDir({ rootDir: join(getOrvletDataRootDir(), "task-scratch", "v1"), workspaceKey, taskId });
      }
    },
    taskIndexSyncer: orvletTaskIndexSyncer,
    ownsRemoteWorkspaces: isDesktopAttachedRemote,
    settingService,
    completeAppControlCommand: (result) => appControlHost.completeCommand(result),
    getImportWorkspaceLease: options.getLocalTaskImportLease,
    readQuotaPolicyDecision: (scope) => taskAccountQuotaPolicy.read(scope),
    // specs/provider-account-switcher.md "Per-task account": ids, names and hints only.
    readProviderAccounts: async (providerId) => {
      await providerRuntime.start();
      const accounts = providerRuntime.registryService.getProvider(providerId)?.config.access.accounts;
      return accounts
        ? {
            activeId: accounts.activeId,
            entries: accounts.entries.map((entry) => ({ id: entry.id, name: entry.name, hint: entry.hint ?? null })),
          }
        : null;
    },
  });
  // specs/storage-maintenance.md: database sizes and compaction for Settings → Data & storage.
  userMessageSinkRef.current = async (message) => {
    const scope = {
      workspacePath: message.workspacePath,
      ...(message.workspaceIdentity ? { workspaceIdentity: message.workspaceIdentity } : {}),
      taskId: message.taskId,
    };
    await taskIndexRepo.noteUserMessage({ ...scope, at: message.at }).catch(() => undefined);
    // Row #3402: sending a message, skill, or shell command to an archived task automatically unarchives it.
    const wasArchived = await taskIndexRepo.isTaskArchived(scope).catch(() => false);
    if (wasArchived) {
      await orvletTaskService.unarchiveTask(scope).catch(() => undefined);
    }
  };
  withStorageMaintenance(taskOutputStore, () => getOrvletDataRootDir());
  // specs/project-state-purge.md: list, then purge, one local project's stored state.
  withProjectStatePurge(taskOutputStore, () => ({
    dataRoot: getOrvletDataRootDir(),
    listTasks: async (target) =>
      (await taskIndexRepo.listTaskMetas({ workspacePath: target.workspacePath })).map((meta) => ({
        taskId: meta.taskId,
        title: meta.title,
        status: meta.status ?? "",
      })),
    deleteTask: (target, taskId) => orvletTaskService.deleteTask({ workspacePath: target.workspacePath, taskId }),
    hasConfigEntry: async (workspacePath) => (await settingService.get()).recentProjects.includes(workspacePath),
    removeConfigEntry: async (workspacePath) => {
      const current = (await settingService.get()).recentProjects;
      await settingService.update({ recentProjects: current.filter((entry) => entry !== workspacePath) });
    },
  }));
  // specs/test-independence-mutation.md: the user-requested mutation pass over one task's tests.
  Object.assign(taskOutputStore, {
    checkTestIndependence: (params: { workspacePath: string; tests: string[]; sources: string[] }) =>
      runTestIndependence({ root: params.workspacePath, tests: params.tests, sources: params.sources }),
  });
  // Recipes (specs/recipes.md) and skill suggestions (specs/skill-suggestions.md) belong to the
  // local Host; a desktop-attached remote Host does not offer them.
  // Same rule as automations: a named model gets its provider's default reasoning level. Used by
  // recipes and best-of-N attempts; `subject` names the requester in the error.
  const resolveTaskModel = async (
    selection: RecipeModelSelection | undefined,
    subject = "The recipe's model",
  ): Promise<RecipeModelSelection | undefined> => {
    const current = await providerRuntime.modelSelection.getView();
    if (!selection) return current.preferredSelection ?? undefined;
    // A recipe that names no reasoning level gets the level a new selection of that model gets,
    // or the preferred selection's level when it is the same model.
    const preferred = current.preferredSelection;
    const candidates: RecipeModelSelection[] = selection.options?.reasoningLevel
      ? [selection]
      : [
          completeNewModelSelection(current, selection),
          preferred?.providerId === selection.providerId && preferred.modelId === selection.modelId
            ? preferred
            : undefined,
          { ...selection, options: { reasoningLevel: "default" } },
        ].filter((candidate): candidate is RecipeModelSelection => Boolean(candidate));
    let view = await providerRuntime.modelSelection.getView({ selection: candidates[0]! });
    for (const candidate of candidates.slice(1)) {
      if (!view.selectionIssue && view.effectiveSelection) break;
      view = await providerRuntime.modelSelection.getView({ selection: candidate });
    }
    if (view.selectionIssue || !view.effectiveSelection) {
      const levels = current.providers
        .find((provider) => provider.providerId === selection.providerId)
        ?.models.find((model) => model.modelId === selection.modelId)?.config.optionSpecs.reasoningLevel.values;
      throw new Error(
        `${subject} ${selection.providerId}/${selection.modelId} is not available (${view.selectionIssue ?? "unknown"}${
          levels ? `; reasoning levels: ${levels.join(", ") || "none"}` : "; not in the model list"
        }). Check Settings → Models or change settings.model.`,
      );
    }
    return view.effectiveSelection;
  };
  const recipeService: RecipeServiceImpl | undefined = isDesktopAttachedRemote
    ? undefined
    : createRecipeService({
        tasks: orvletTaskService,
        agent: orvletAgentService,
        sandboxSettings: createCommandSandboxSettingsAccess(),
        folderTrust: folderTrustAccess,
        resolveModel: (selection) => resolveTaskModel(selection),
      });
  // /loop, /heartbeat and /ralph (specs/task-loops.md) belong to the local Host, like recipes.
  const taskLoopService: TaskLoopServiceImpl | undefined = isDesktopAttachedRemote
    ? undefined
    : createTaskLoopService({
        tasks: orvletTaskService,
        agent: orvletAgentService,
        git: gitService,
        sandboxSettings: createCommandSandboxSettingsAccess(),
        // Settings → Memory → Remember verified repairs (specs/verified-repair-memory.md); off by default.
        verifiedRepairMemory: {
          enabled: async () => (await settingService.get()).verifiedRepairMemoryEnabled === true,
          directory: () => join(resolveAppConfigDir(), "verified-fixes"),
        },
      });
  // The user's dot belongs to the local Host: its settings file and research automation are on this Mac (specs/dots.md).
  // Walkthroughs are built by the Host that owns the workspace (specs/task-walkthrough.md).
  const walkthroughService = createWalkthroughService({
    tasks: orvletTaskService,
    scratchDirFor: (workspaceKey, taskId) => taskScratchDir({ rootDir: taskScratchRoot(), workspaceKey, taskId }),
  });
  // Read-only replays, like walkthroughs, are built by the Host that owns the workspace (specs/session-replay.md).
  const replayService = createReplayService({ tasks: orvletTaskService, agent: orvletAgentService });
  // Open in terminal (specs/terminal-handoff.md) belongs to the local Host: it owns the terminal program.
  const terminalServiceRef: {
    current: Pick<TerminalServiceImpl, "dispose" | "listDetachedHandoffs" | "stopDetachedHandoff"> | null;
  } = { current: null };
  // Set once the herd service exists (below); terminals started before then get no pane variables.
  const herdPaneEnvRef: { current: ((pane: { workspaceKey: string; terminalId: string }) => Record<string, string>) | null } = {
    current: null,
  };
  const agentInternalPort = getOrvletAgentInternalPort(orvletAgentService);
  // The research automation is created through the internal port: the renderer cannot set a profile.
  const dotService =
    isDesktopAttachedRemote || !agentInternalPort
      ? undefined
      : createDotService({
          automations: {
            updateAutomation: (params) => orvletAgentService.updateAutomation(params),
            setAutomationEnabled: (params) => orvletAgentService.setAutomationEnabled(params),
            listAutomations: (params) => orvletAgentService.listAutomations(params),
            runAutomationNow: (params) => orvletAgentService.runAutomationNow(params),
            listAutomationRuns: (params) => orvletAgentService.listAutomationRuns(params),
            createProfiledAutomation: (params) => agentInternalPort.createProfiledAutomation(params),
          },
          tasks: orvletTaskService,
          // Editions and follow-up results are read from the research tasks (specs/dots.md).
          readTurns: (taskId) =>
            readResearchTaskTurns(taskId, {
              readMessages: (sessionId) => orvletAgentService.readSessionMessages({ workspacePath: getDotResearchWorkspaceDir(), sessionId }),
              resumeTask: (id) => orvletTaskService.resumeTask({ taskId: id, workspacePath: getDotResearchWorkspaceDir() }),
            }),
        });
  // Opt-in proactive watcher and its one morning brief (specs/proactive-watcher.md, row 1757). It
  // reads the local Apple helpers and the project's connected accounts, posts only to a Work chat
  // room of a local project, and executes an exact send only after explicit user approval.
  const proactiveWatcherService =
    isDesktopAttachedRemote
      ? undefined
      : (() => {
          const mail = createProactiveWatcherMailSource();
          const calendar = createProactiveWatcherCalendarSource();
          const messages = createProactiveWatcherMessagesSource();
          const accounts = createProactiveWatcherAccountSource({
            ...(accountConnectorSummaries ? { summariesFor: accountConnectorSummaries } : {}),
            ...(options?.accountConnector ? { accountConnector: options.accountConnector } : {}),
          });
          const service = createProactiveWatcherService({
            sources: [mail, calendar, messages, accounts].filter((source): source is NonNullable<typeof source> => source !== null),
            ...(accountConnectorSummaries ? { summariesFor: accountConnectorSummaries } : {}),
            deliver: (brief, room, context) =>
              deliverProactiveWatcherBrief({
                dataRoot: getOrvletDataRootDir(),
                room,
                body: brief,
                ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
              }),
            isBriefDelivered: (room, idempotencyKey) =>
              isProactiveWatcherBriefDelivered({
                dataRoot: getOrvletDataRootDir(),
                room,
                idempotencyKey,
              }),
            executeAction: (action, context) =>
              executeProactiveWatcherAction({
                action,
                room: context.room,
                dataRoot: getOrvletDataRootDir(),
                idempotencyKey: context.idempotencyKey,
                ...(options?.accountConnector ? { accountConnector: options.accountConnector } : {}),
                ...(accountConnectorSummaries ? { summariesFor: accountConnectorSummaries } : {}),
              }),
            logger: { warn: (message, details) => createServiceLogger("proactive-watcher").warn(undefined, message, details) },
          });
          service.start();
          return service;
        })();
  // Meaning search and local summary over the background tasks pane's agent sessions (row 2776).
  // Transcripts stay on this Host; only the on-device Knowledge encoder is called.
  const backgroundSessionSearchService = createBackgroundSessionSearchService({
    agent: orvletAgentService,
    embed: (request) => knowledgeService.embedForAgent(request),
    logger: { warn: (message, details) => createServiceLogger("background-session-search").warn(undefined, message, details) },
  });
  const terminalHandoffService: TerminalHandoffServiceImpl | undefined =
    isDesktopAttachedRemote || !agentInternalPort
      ? undefined
      : createTerminalHandoffService({
          grant: (target) => agentInternalPort.terminalHandoffGrant(target),
          release: (target) => agentInternalPort.terminalHandoffRelease(target),
          resolveProgram: (target, taskId) => resolveOrvletTerminalProgram(target, taskId),
          baseEnv: () => sanitizeOrvletRuntimeEnv(resolveTerminalEnv()),
          unavailableReason: async () =>
            (await encryptedStorageService.getStatus().catch(() => null))?.mode === "plaintext"
              ? null
              : "Open in terminal is not available while local data encryption is on: the terminal interface cannot read encrypted tasks.",
          stopTerminal: async (terminalId) => {
            await terminalServiceRef.current?.dispose({ id: terminalId });
          },
          // Detached handoffs (specs/terminal-handoff-after-quit.md).
          bind: (target) => agentInternalPort.terminalHandoffBind(target),
          inspect: (target) => agentInternalPort.terminalHandoffInspect(target),
          releaseRecovered: (target) => agentInternalPort.terminalHandoffReleaseRecovered(target),
          listDetached: async () => (await terminalServiceRef.current?.listDetachedHandoffs()) ?? [],
          stopDetached: async (hostSessionId) => {
            await terminalServiceRef.current?.stopDetachedHandoff(hostSessionId);
          },
          createId: () => randomUUID(),
          logger: {
            info: (message, details) => createServiceLogger("terminal-handoff").info(undefined, message, details),
            warn: (message, details) => createServiceLogger("terminal-handoff").warn(undefined, message, details),
          },
        });
  // Workspace tasks run in terminal tabs through the same one-time launch path (specs/workspace-tasks.md).
  const workspaceTaskService = isDesktopAttachedRemote
    ? undefined
    : createWorkspaceTaskService({
        parkingAdmission,
        dataRoot: getOrvletDataRootDir,
        isFolderTrusted: (target) => folderTrustAccess.isAutomationAllowed(target),
        logger: {
          info: (message, details) => createServiceLogger("workspace-tasks").info(undefined, message, details),
          warn: (message, details) => createServiceLogger("workspace-tasks").warn(undefined, message, details),
        },
      });
  // Agent launchers (specs/agent-launchers.md) belong to the local Host, like terminal handoffs:
  // their launches run in this Host's terminals.
  const agentLauncherService: AgentLauncherServiceImpl | undefined = isDesktopAttachedRemote
    ? undefined
    : createAgentLauncherService({
        logger: {
          info: (message, details) => createServiceLogger("agent-launchers").info(undefined, message, details),
          warn: (message, details) => createServiceLogger("agent-launchers").warn(undefined, message, details),
        },
        ...(options?.orvletEngine ? { orvletEngine: options.orvletEngine } : {}),
      });
  const terminalService = createTerminalService({
    parkingAdmission,
    // Row 3057: listening ports are listed only for processes this environment started.
    environmentRoots: async () => ({
      script: environmentRunner.activePids(),
      agent: (await orvletAgentService.collectLocalRuntimeChildProcesses().catch(() => [])).map((runtime) => runtime.pid),
    }),
    settingService,
    ...(options?.terminalHost ? { persistentHost: options.terminalHost } : {}),
    ...(terminalHandoffService || agentLauncherService || workspaceTaskService
      ? {
          takeHandoffLaunch: (handoffId: string) =>
            terminalHandoffService?.takeLaunch(handoffId) ??
            agentLauncherService?.takeLaunch(handoffId) ??
            workspaceTaskService?.takeTerminalLaunch(handoffId) ??
            externalAgentService.takeSignInLaunch?.(handoffId) ??
            null,
        }
      : {}),
    shellIntegrationDir: join(getOrvletDataRootDir(), "shell-integration"),
    // Recorded terminal output shown above a fresh shell after a restart (specs/terminal-replay-modes.md).
    replay: { dir: join(getOrvletDataRootDir(), "terminal", "replay") },
    // Hibernated coding agents the UI and the Herd CLI both wake (specs/terminal-agent-hibernation.md).
    hibernatedAgents: { filePath: join(getOrvletDataRootDir(), "terminal", "hibernated-agents.json") },
    // Per-host SSH OSC 52 clipboard consent (specs/dec-2026-audit-council-upgrades.md, row #3453).
    osc52Consent: { filePath: join(getOrvletDataRootDir(), "terminal", "osc52-consent.json") },
    paneEnv: (pane) => herdPaneEnvRef.current?.(pane) ?? {},
    ...(options?.terminalKeepAwake ? { keepAwake: options.terminalKeepAwake } : {}),
    ...(options?.onTerminalOsc7577Resume ? { onOsc7577Resume: options.onTerminalOsc7577Resume } : {}),
    // Persistent coding-agent panes restored after a restart (specs/agent-pane-restart-restore.md).
    ...(agentLauncherService && options?.terminalHost
      ? {
          agentPaneRestore: {
            filePath: join(getOrvletDataRootDir(), "terminal", "agent-pane-restore.json"),
            prepareLaunch: (input) => agentLauncherService.prepareRestoredTerminalAgentLaunch(input),
          },
        }
      : {}),
  });
  terminalServiceRef.current = terminalService;
  userTerminalsRef.current = terminalService;
  const boostSandboxSettings = createCommandSandboxSettingsAccess();
  // Best-of-N attempts (specs/attempts.md) belong to the local Host, like recipes.
  const attemptService: AttemptServiceImpl | undefined = isDesktopAttachedRemote
    ? undefined
    : createAttemptService({
        store: createAttemptStore({
          rootDir: () => join(getOrvletDataRootDir(), "attempts", "v1"),
          onWarning: (message) => createServiceLogger("attempts").warn(undefined, message),
        }),
        git: createAttemptGit(createGitCommandProvider()),
        worktrees: gitWorktreeService,
        tasks: orvletTaskService,
        walkthroughs: walkthroughService,
        resolveModel: (selection) => resolveTaskModel(selection, "The attempt's model"),
        // Same rule as the runtime's local-subagent gate: a loopback base URL means this Mac serves the model.
        describeModel: async (selection) => {
          const effective = selection ?? (await providerRuntime.modelSelection.getView()).preferredSelection ?? undefined;
          const providers = providerRuntime.registryService.getSnapshot()?.registry.providers ?? [];
          const provider = effective ? providers.find((entry) => entry.providerId === effective.providerId) : undefined;
          const model = provider?.models.find((entry) => entry.modelId === effective?.modelId);
          const memoryBytes = model?.config.properties.memoryBytes ?? undefined;
          const parallelLimit = provider?.config.api.maxParallelRequests ?? undefined;
          return {
            local: isLoopbackProviderBaseUrl(provider?.config.api.baseUrl),
            ...(typeof memoryBytes === "number" ? { memoryBytes } : {}),
            modelKey: effective ? `${effective.providerId}/${effective.modelId}` : "default",
            // Parallel requests limit of the provider (specs/attempts.md "Slot gate").
            ...(provider && typeof parallelLimit === "number"
              ? { providerKey: String(provider.providerId), parallelLimit }
              : {}),
          };
        },
        // /boost (specs/multi-agent-commands.md): checks run like recipe checks, in the command sandbox.
        boostChecks: {
          resolveSandbox: async (ref) => resolveCheckSandbox(await boostSandboxSettings.get(ref)),
          run: runSuccessCheck,
          missingPrograms: (command, cwd) => missingCheckPrograms(command, cwd),
          isTrusted: (ref) => folderTrustAccess.isAutomationAllowed(ref),
          listRecipeChecks: async (ref) => {
            if (!recipeService) return [];
            const listing = await recipeService.listRecipes(ref);
            return listing.recipes.flatMap((summary) =>
              summary.scope === "project" && summary.recipe?.successCheck
                ? [{ recipeId: summary.id, title: summary.recipe.title, command: summary.recipe.successCheck.command }]
                : [],
            );
          },
        },
        boostReviewer: {
          generate: async (params) => {
            const { roles } = await providerRuntime.modelSelection.getRoleDefaults();
            const pick = (role: "subagent" | "approvalReviewer") =>
              roles.find((entry) => entry.role === role && entry.status === "available")?.selection;
            const selection =
              params.selection ??
              pick("subagent") ??
              pick("approvalReviewer") ??
              (await providerRuntime.modelSelection.getView()).preferredSelection ??
              undefined;
            if (!selection) throw new Error("No model is available for the review. Choose a model first.");
            const result = await orvletAgentService.generateWorkspaceText({
              workspacePath: params.workspacePath,
              ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
              selection,
              messages: [
                { role: "system", content: params.system },
                { role: "user", content: params.prompt },
              ],
              querySource: BOOST_REVIEW_QUERY_SOURCE,
              maxOutputTokens: params.maxOutputTokens,
              signal: params.signal,
              requestTimeoutMs: params.timeoutMs,
            });
            const usage = result.usage;
            return {
              text: result.text,
              model: { providerId: String(result.selection.providerId), modelId: String(result.selection.modelId) },
              ...(usage
                ? {
                    usage: {
                      inputTokens: usage.inputTokens ?? 0,
                      outputTokens: usage.outputTokens ?? 0,
                      totalTokens: usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
                    },
                  }
                : {}),
            };
          },
        },
        logger: {
          info: (message, details) => createServiceLogger("attempts").info(undefined, message, details),
          warn: (message, details) => createServiceLogger("attempts").warn(undefined, message, details),
        },
      });
  // Row 3141 (specs/task-fan-out-row3141.md): the Host that owns the project starts one ordinary
  // task per selected model, reusing managed worktrees and the normal task admission.
  const taskFanOutService = createTaskFanOutService({
    store: createTaskFanOutStore(
      () => join(getOrvletDataRootDir(), "task-fan-out", "v1"),
      (message) => createServiceLogger("task-fan-out").warn(undefined, message),
    ),
    git: {
      repoRoot: async (workspacePath) => {
        const result = await gitService.refresh({ workspacePath });
        return result.summary.isRepository ? workspacePath : null;
      },
    },
    worktrees: gitWorktreeService,
    tasks: orvletTaskService,
    resolveModel: (selection) => resolveTaskModel(selection, "The selected model"),
    logger: {
      info: (message, details) => createServiceLogger("task-fan-out").info(undefined, message, details),
      warn: (message, details) => createServiceLogger("task-fan-out").warn(undefined, message, details),
    },
  });
  const skillSuggestionService: SkillSuggestionServiceImpl | undefined = isDesktopAttachedRemote
    ? undefined
    : createSkillSuggestionService({
        terminalEvents: orvletTaskIndexSyncer.onSessionTerminalEvent,
        agent: orvletAgentService,
        skills: skillsService,
        settings: settingService,
        home: resolveUserHome(),
        resolveRoleModel: async () => {
          const { roles } = await providerRuntime.modelSelection.getRoleDefaults();
          const pick = (role: "title" | "compaction") =>
            roles.find((entry) => entry.role === role && entry.status === "available")?.selection;
          return pick("title") ?? pick("compaction") ?? undefined;
        },
        logger: {
          info: (message, details) => createServiceLogger("skill-suggestions").info(undefined, message, details),
          warn: (message, details) => createServiceLogger("skill-suggestions").warn(undefined, message, details),
        },
      });
  // The scheduling service and the Host messenger must resolve providers through the same registry-backed closure.
  const fileService = createFileService({
    parkingAdmission,
    workspaceFileSearchFilter: options?.workspaceFileSearchFilter,
  });
  const mediaPreviewService = createMediaPreviewService({
    fileService,
    authorizeLocalMediaPreviewPath: options?.authorizeLocalMediaPreviewPath,
    createLocalMediaPreviewUrl: buildLocalMediaPreviewUrl,
  });
  // Factories on the registration chain create their own tasks-index sqlite repos; each is collected
  // here and registered in the sharedSqliteRepos side table once the collection is built.
  // Design files and design-system libraries are written only into the task's own workspace
  // (specs/design-canvas.md, specs/design-systems.md).
  const isDesignTaskWorkspace: DesignTaskWorkspaceCheck = async ({ taskId, workspacePath, workspaceIdentity }) =>
    (await taskIndexRepo.listTaskMetas({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })).some(
      (meta) => meta.taskId === taskId,
    );
  const sqliteReposToClose: Array<{ close(): void }> = [];
  const services = new ServiceCollection()
    .register(IFileService, fileService)
    .register(IMediaPreviewService, mediaPreviewService)
    .register(IGitService, gitService)
    .register(IGitCheckpointService, gitCheckpointService)
    .register(ISystemService, systemService)
    .register(IConfigInheritanceService, withWorktreeOperationAdmission(configInheritanceHost.service, parkingAdmission, (_method, args) => worktreeOperationTarget(args)))
    .register(ITerminalService, terminalService)
    .register(ISettingService, settingService)
    .register(ICredentialService, createRendererCredentialService(credentialService))
    .register(IBitwardenVaultService, bitwardenVaultOwner ? createRendererBitwardenVaultService(bitwardenVaultOwner) : createUnavailableBitwardenVaultService())
    .register(IBroadcastService, broadcastService)
    .register(IOrvletTaskService, orvletTaskService)
    .register(IOrvletAgentService, orvletAgentService)
    .register(IOrvletSessionService, orvletSessionService)
    .register(IFileWatcherService, withWorktreeWatcherAdmission(createFileWatcherService(), parkingAdmission))
    .register(IUsageStatsService, createUsageStatsService({ orvletAgentService, settingService }))
    .register(
      IClientConfigService,
      createClientConfigService({ resolveDynamicWorkflowConfig: readDynamicWorkflowClientConfig }),
    )
    .register(ISkillsService, withWorktreeOperationAdmission(skillsService, parkingAdmission, (_method, args) => worktreeOperationTarget(args)))
    .register(ISkillSyncService, createSkillSyncService())
    .register(IMcpSyncService, mcpSyncService)
    .register(IMcpBundleService, mcpBundleService)
    .register(
      IWorkspaceDependenciesManagedRuntimeService,
      createWorkspaceDependenciesManagedRuntimeService({
        dataRoot: getOrvletDataRootDir,
        fetch: hostApiNetworkTransport.fetch,
      }),
    )
    // Artifact versions live on the host that owns the workspace (specs/artifacts.md).
    .register(
      IArtifactService,
      motionArtifactsRef.current = withMotion(
        withGameEngine(
        withGamePlaytest(
        withAudioStudio(
        withMovieProjects(
          withDesignShare(
            withDesignSystems(
              withDesignDocuments(
                createArtifactStore({
                  rootDir: () => join(getOrvletDataRootDir(), "artifacts", "v1"),
                  fileMountDataRoot: getOrvletDataRootDir,
                  registerFileMount: options?.registerArtifactFileMount,
                  onWarning: (message) => createServiceLogger("artifacts").warn(message),
                  // Opt-in encryption at rest (specs/encrypted-storage.md, "Artifact and review encryption").
                  cipher: encryptedStorageService.artifactCipher("artifacts"),
                }),
                isDesignTaskWorkspace,
                getOrvletDataRootDir,
              ),
              // Design-system libraries live in the task's own workspace (specs/design-systems.md).
              isDesignTaskWorkspace,
            ),
            // The LAN link and folder bundle live in the task's own workspace (specs/design-mode.md, row 2897).
            isDesignTaskWorkspace,
          ),
          // Movie projects live in the task's own workspace (specs/movie-projects.md). A desktop Local Host
          // with an Orvlet Engine also offers the chosen image model as a local generator route.
          isDesignTaskWorkspace,
          {
            routes: [
              createProceduralSlateRoute(),
              ...(knowledgeEngineMedia ? [createEngineStillsRoute(knowledgeEngineMedia)] : []),
            ],
            // Routes the user declares for tools installed outside Orvlet (specs/movie-projects.md, "Command routes").
            // Video media tool routes on this Mac or a runner the user owns (specs/movie-projects.md, "Media tool routes").
            commandRoutes: async () => mergeLoadedRoutes(
              await loadCommandRoutes(join(getOrvletDataRootDir(), "movie-routes", "v1", "routes.json")),
              await loadMovieToolRoutes(join(getOrvletDataRootDir(), "media-routes", "v1", "routes.json"), { env: process.env }),
            ),
            // Generated narration uses this Mac's Orvlet Engine voices (desktop Local Host only).
            ...(knowledgeEngineMedia ? { speech: knowledgeEngineMedia } : {}),
          },
        ),
          // Songs, audio projects and dubs live in the task's own workspace (specs/audio-studio.md).
          isDesignTaskWorkspace,
          {
            routesFile: () => join(getOrvletDataRootDir(), "audio-routes", "v1", "routes.json"),
            cli: () => resolveOrvletCliProgram({ workspacePath: getOrvletDataRootDir() }),
            ...(knowledgeEngineMedia ? { engine: knowledgeEngineMedia, captionMedia: knowledgeEngineMedia } : {}),
            // Caption lines are translated with the model the user picks (specs/timed-translated-captions.md).
            generateText: (params) => orvletAgentService.generateWorkspaceText(params),
          },
        ),
          // Headless Godot playtests of a game project in the task's workspace (specs/game-engine-playtest-loop.md).
          isDesignTaskWorkspace,
          { rootDir: () => join(getOrvletDataRootDir(), "game-playtest", "v1") },
        ),
          // Generated game engines, targets, builds, replays and saves in the task's workspace (specs/game-engine-mode.md).
          isDesignTaskWorkspace,
          {
            rootDir: () => join(getOrvletDataRootDir(), "game-engine", "v1"),
            // Row 2874: the chosen Orvlet Engine image model can paint original art, which the Host
            // then quantises to the target's palette and checks against its hardware limits.
            ...(knowledgeEngineMedia
              ? {
                  imageModel: () => knowledgeEngineMedia.imageModel(),
                  generateImage: (request: Parameters<typeof knowledgeEngineMedia.generateImage>[0]) => knowledgeEngineMedia.generateImage(request),
                }
              : {}),
          },
        ),
        // Editable motion documents and MP4 exports (specs/editable-motion.md).
        { isTaskWorkspace: isDesignTaskWorkspace, rootDir: () => join(getOrvletDataRootDir(), "motion", "v1") },
      ),
    )
    .register(ITaskOutputService, taskOutputStore)
    // Publishing to destinations the user owns (specs/publishing.md); only on an explicit Publish.
    .register(
      IPublishingService,
      createPublishingService({
        rootDir: () => join(getOrvletDataRootDir(), "publishing", "v1"),
        credentialStore: credentialService,
        onWarning: (message) => createServiceLogger("publishing").warn(message),
      }),
    )
    // Review comments live with the task on the host that owns the workspace (specs/review-feedback.md).
    .register(IReviewCommentService, reviewCommentStore)
    // External ACP agents: catalog and custom entries on this host (specs/external-agents.md).
    .register(IExternalAgentService, externalAgentService)
    // The fusion MCP/Plugin Management The service was deleted plugin-sync to register,
    // RemoteServiceAccess The channel will still be requested, which leads to the local candidate’s overtime and remote synchronization cannot begin.
    .register(IPluginSyncService, pluginSyncService)
    // Signed plugin bundles (specs/plugin-bundles.md): the signing key stays in secure storage.
    .register(
      IPluginBundleService,
      createPluginBundleService({
        pluginSync: pluginSyncService,
        credentialStore: credentialService,
        rootDir: () => join(getOrvletDataRootDir(), "plugin-bundles", "v1"),
      }),
    )
    .register(IPluginsService, createPluginsService({ isDesktopRuntime: true }))
    // Set page plugin management thin services — plugins/* the old convention host the only consumption point.
    .register(
      IPluginManagementService,
      createPluginManagementService({
        orvletAgentService,
        // Plugin storage (specs/plugin-surfaces.md).
        pluginStorageRootDir: () => join(getOrvletDataRootDir(), "plugin-storage", "v1"),
        // A plugin view may only show the plugin's own MCP servers, not ones the user also defines.
        userMcpServerNames: async ({ workspacePath }) =>
          (await mcpSyncService.loadMcpFromUserDirectory({ workspacePath })).servers.map((server) => server.name),
        // Explicit Open VSX theme search/read (specs/cross-editor-compatibility.md); refused offline.
        openVsx: {
          fetch: hostApiNetworkTransport.fetch,
          isOffline: async () => (await settingService.get()).offlineMode === true,
        },
        // Installed grammars and file icon themes (data only; specs/cross-editor-compatibility.md).
        editorAddonsRootDir: () => join(getOrvletDataRootDir(), "editor-addons", "v1"),
        // Sandboxed VS Code extension commands (specs/cross-editor-executable-translation.md,
        // "Class 2"): explicit install/enable/run; each run in the macOS OS sandbox.
        foreignExtensions: createForeignExtensionOperations({
          rootDir: () => join(getOrvletDataRootDir(), "foreign-extensions", "v1"),
          fetch: hostApiNetworkTransport.fetch,
          isOffline: async () => (await settingService.get()).offlineMode === true,
          isFolderTrusted: (target) => folderTrustAccess.isAutomationAllowed(target),
        }),
      }),
    )
    .register(ISubagentsService, subagentsService)
    .register(ICommandsService, createCommandsService({ isDesktopRuntime: true }))
    .register(
      IHooksService,
      createHooksService({
        grantWorkspaceHookTrust: (params) => orvletAgentService.grantWorkspaceHookTrust(params),
      }),
    )
    // Review and revisions run in the CLI's management agent (specs/memory-review-corrections.md).
    .register(
      IMemoryService,
      createMemoryService({
        reviewAgent: orvletAgentService,
        // Review feedback memory (row 1714): local projects only, on the user's request.
        ...(isDesktopAttachedRemote
          ? {}
          : {
              reviewFeedback: createReviewFeedbackMemoryHost({
                github: githubService,
                git: createGitCommandProvider(),
                createParser: createCodeMapParser,
                dataRoot: getOrvletDataRootDir,
                revise: async (params) => {
                  if (!orvletAgentService.reviseProjectMemory) throw new Error("Saving memories needs the current Orvlet CLI.");
                  return await orvletAgentService.reviseProjectMemory({ folderId: params.workspaceId, revision: params.revision });
                },
              }),
            }),
        // Reorganize memory (specs/memory-reorganize.md): local projects of this Host only.
        ...(isDesktopAttachedRemote
          ? {}
          : { reorganize: createMemoryReorganizeHost({ agent: orvletAgentService, dataRoot: getOrvletDataRootDir, readSelection: readPreferredSelection }) }),
      }),
    )
    .register(ISettingsSyncService, createSettingsSyncService({ settingService }))
    .register(IPromptAttachmentTransferService, createLocalPromptAttachmentTransferService())
    // Held guest requests of a `/collab` share (specs/collab-guest-inbox-row3155.md): the task's
    // Local Host owns the records and their disposable copies; Send uses the normal prompt path.
    .register(
      ICollabInboxService,
      createCollabInboxOwner({
        reportMcpTransition: createMcpTaskReporter(options.publishMcpMilestone, taskIndexRepo),
        rootDir: () => join(getOrvletDataRootDir(), "cache", "collab-inbox", "v1"),
        tasks: {
          async sendPrompt(params) {
            await orvletTaskService.sendPrompt({
              taskId: params.taskId,
              workspacePath: params.workspacePath,
              workspaceIdentity: params.workspaceIdentity,
              clientLabel: params.clientLabel,
              ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
              traceId: params.traceId,
              content: params.content,
              ...(params.attachments ? { attachments: params.attachments } : {}),
              ...(params.toolDenylist ? { toolDenylist: params.toolDenylist } : {}),
            });
          },
        },
      }),
    )
    // Project environments: Local Host-owned setup/action/dev-server processes (specs/project-environments.md).
    .register(IEnvironmentService, environmentService)
    .register(IProjectKnowledgeService, projectKnowledgeService)
    .register(IOutputStyleService, outputStyleService)
    .register(
      ILearningService,
      createLearningService({
        profiles: learnerProfileStore,
        refreshStudyTasks: () => outputStyleService.refreshPersonalizedStyle(STUDY_OUTPUT_STYLE_ID),
        decks: createDeckStore(getOrvletDataRootDir),
        plansRoot: getOrvletDataRootDir,
        tasks: orvletTaskService,
        // Deck practice reminders are automations bound to the deck's task (specs/scheduled-tasks.md).
        reminders: {
          create: async (params) => {
            const port = getOrvletAgentInternalPort(orvletAgentService);
            if (!port) throw new Error("Practice reminders need the desktop scheduler.");
            const { targetTaskId, ...rest } = params;
            return port.createTaskBoundAutomation({ ...rest, targetTaskId, recurring: true, catchUpPolicy: "skip" });
          },
          setEnabled: (params) => orvletAgentService.setAutomationEnabled(params),
          delete: (params) => orvletAgentService.deleteAutomation(params),
          list: async (params) =>
            (await orvletAgentService.listAutomations(params)).map((automation) => ({
              automationId: automation.automationId,
              enabled: automation.enabled,
            })),
        },
      }),
    )
    // Career workspaces and human-reviewed candidate evidence (specs/career-evidence.md).
    .register(ICareerService, createCareerService({ dataRoot: getOrvletDataRootDir }))
    // Roles, run budgets and the learner's guardian link (rows 1509, 1513).
    .register(IRoleBudgetService, roleBudgetService)
    .register(IGuardianService, guardianService)
    .register(ITakeoverPanelService, takeoverPanelService)
    .register(ILearnedShortcutPanelService, learnedShortcutPanelService)
    .register(IModelGeometryService, modelGeometryService)
    .register(ITextGeneratorService, {
      testGenerator: (config) => textGeneratorService.testGenerator(config),
    })
    // Educator-led lessons with scoped progress (row 1534).
    .register(ILessonService, createLessonService({ dataRoot: getOrvletDataRootDir }))
    // Private read-only financial workspace (specs/personal-finance-workspace.md).
    .register(IFinanceService, createFinanceService({ dataRoot: getOrvletDataRootDir }))
    // Read-only FHIR connectors and advisory encounter reviews (specs/encounter-review.md, row 1535).
    .register(
      IEncounterReviewService,
      createEncounterReviewService({
        dataRoot: getOrvletDataRootDir,
        fetch: hostApiNetworkTransport.fetch,
        isOffline: async () => (await settingService.get()).offlineMode === true,
      }),
    )
    // Continuing-education records and the provider handoff of the person on this Mac (row 1525).
    .register(IContinuingEducationService, createContinuingEducationService({ dataRoot: getOrvletDataRootDir }))
    // Only status and sign-in reach the renderer; exporting is the agent tool's reverse request.
    .register(IGoogleWorkspaceService, {
      getState: () => googleWorkspaceService.getState(),
      saveClient: (input) => googleWorkspaceService.saveClient(input),
      describeSignIn: () => googleWorkspaceService.describeSignIn(),
      beginSignIn: (request) => googleWorkspaceService.beginSignIn(request),
      cancelSignIn: () => googleWorkspaceService.cancelSignIn(),
      signOut: () => googleWorkspaceService.signOut(),
      savePicker: (input) => googleWorkspaceService.savePicker(input),
      beginFilePick: () => googleWorkspaceService.beginFilePick(),
      cancelFilePick: () => googleWorkspaceService.cancelFilePick(),
      checkFileAccess: (request) => googleWorkspaceService.checkFileAccess(request),
    })
    .register(IKnowledgeService, knowledgeService)
    // Agent-requested secrets (row 3127, specs/agent-secret-requests.md): the MCP bridge card's store
    // channel. Store-only — no member reads a value back (credential/secretRequestStoreContract.ts).
    .register(ISecretRequestStoreService, { store: (params) => storeRequestedSecretValue(params) })
    .register(ICodeMapService, codeMapService)
    .register(IRepoWikiService, repoWikiService)
    .register(ISpecGraphService, createSpecGraphService())
    .register(IPlanStepReviewService, planStepReviews.service)
    .register(IEngineBuildHostService, engineBuildHost)
    .register(IMediaCreationService, mediaCreationHost)
    // Multi-shot video projects through the `orvlet video` command, which owns the files (specs/video-creation.md).
    .register(
      IVideoProjectService,
      createVideoProjectHost({
        routesFile: () => join(getOrvletDataRootDir(), "movie-routes", "v1", "routes.json"),
        ownsRemoteWorkspaces: isDesktopAttachedRemote,
      }),
    )
    // Video storyboards: story-to-shot planning, last-frame continuity conditioning, reordering and clip join (specs/video-storyboards-row2643.md).
    .register(
      IVideoStoryboardService,
      createVideoStoryboardHost({
        commandRoutes: () => loadCommandRoutes(join(getOrvletDataRootDir(), "movie-routes", "v1", "routes.json")),
        ...(knowledgeEngine ? { planner: createEngineStoryboardPlanner({ endpoint: () => knowledgeEngine.endpoint() }) } : {}),
        onWarning: (message) => createServiceLogger("video-storyboards").warn(message),
        ownsRemoteWorkspaces: isDesktopAttachedRemote,
      }),
    )
    // Media finishing of local project files; learned models only through routes the user declared (specs/media-finishing.md).
    .register(
      IMediaFinishingService,
      createFinishingHost({
        routesFile: () => join(getOrvletDataRootDir(), "media-routes", "v1", "finishing-routes.json"),
        onWarning: (message) => createServiceLogger("media-finishing").warn(message),
        ownsRemoteWorkspaces: isDesktopAttachedRemote,
      }),
    )
    // Status and commands only: the agent key hand-off and the store ciphers stay in this process.
    .register(IEncryptedStorageService, createRendererEncryptedStorageService(encryptedStorageService))
    // Evaluations (specs/evaluations.md): runs `orvlet eval` with the agent's own CLI.
    .register(
      IEvaluationService,
      createEvaluationService({
        ...(options?.subscribePowerPolicy ? { subscribePowerPolicy: options.subscribePowerPolicy } : {}),
        // Judges and failure proposals call models through the project's agent
        // (specs/post-run-model-scorers.md, specs/failure-cohort-proposals.md).
        generator: {
          generateText: (params) => orvletAgentService.generateWorkspaceText(params),
          defaultReasoningLevel: (model) => registryDefaultReasoningLevel(model),
          modelPrice: (model) => registryModelPrice(model),
        },
        resolveCliCommand: async (workspacePath) => {
          const command = deriveEvaluationCliCommand(
            await (options?.orvletAgentCommandResolver ?? resolveEvaluationAgentCommand)({
              workspacePath,
              workspaceKey: workspacePath,
            }),
          );
          return options.orvletBuiltinProviderConfigFilePath
            ? {
                ...command,
                env: {
                  ...command.env,
                  [ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: options.orvletBuiltinProviderConfigFilePath,
                },
              }
            : command;
        },
      }),
    );
  // Model comparisons and the blind arena (specs/model-comparisons.md): models are called through
  // the workspace agent; local models run one at a time.
  const runTextOnlyParticipant = createTextOnlyParticipantRunner({ tasks: orvletTaskService, agents: externalAgentService });
  const readOnlyCouncilSeatRunner = createReadOnlyCouncilSeatRunner({ tasks: orvletTaskService, agents: externalAgentService });
  const comparisonProvider = (model: string) =>
    describeCompletionProvider(
      providerRuntime.registryService.getSnapshot()?.registry.providers ?? [],
      model.slice(0, Math.max(0, model.indexOf("/"))),
    );
  services.register(
    IModelComparisonService,
    createModelComparisonService({
      generateText: (params) => params.selection.providerId === "external-agent"
        ? runTextOnlyParticipant({ workspacePath: params.workspacePath, workspaceIdentity: params.workspaceIdentity, agentId: params.selection.modelId, parentTaskId: params.parentTaskId, prompt: params.messages.map((message) => `${message.role}: ${message.content}`).join("\n\n"), signal: params.signal })
        : orvletAgentService.generateWorkspaceText(params),
      readOnlySeatRunner: readOnlyCouncilSeatRunner,
      isLocalModel: (model) => comparisonProvider(model)?.local ?? false,
      isConfiguredModel: (model) => model.startsWith("external-agent/") || comparisonProvider(model) !== null,
      isConfiguredCouncilModel: (model) => {
        const slash = model.indexOf("/");
        const provider = providerRuntime.registryService.getSnapshot()?.registry.providers
          .find((entry) => entry.providerId === model.slice(0, slash));
        return Boolean(provider && provider.config.visibility !== "hidden" &&
          provider.models.some((entry) => entry.modelId === model.slice(slash + 1) && entry.config.enabled !== false));
      },
      defaultReasoningLevel: (model) => registryDefaultReasoningLevel(model),
    }),
  );
  const conveneCouncil = createConveneCouncilHost({
    service: services.get(IModelComparisonService),
    getProviders: () => providerRuntime.registryService.getSnapshot()?.registry.providers ?? [],
  });
  // Document comparison runs through this Host's workspace agent and reads files from this Host's project.
  services.register(
    IDocumentComparisonService,
    createDocumentComparisonService({
      agent: orvletAgentService,
      dataRoot: getOrvletDataRootDir,
    }),
  );
  services.register(IMeetingsService, createMeetingsService({ agent: orvletAgentService, dataRoot: getOrvletDataRootDir }));
  if (recipeService) services.register(IRecipeService, recipeService);
  // Chat-scoped phone control of this Local Host's conversations (row 1706).
  if (phoneControlHost) services.register(IPhoneControlService, phoneControlHost.service);
  if (taskLoopService) services.register(ITaskLoopService, taskLoopService);
  if (dotService) services.register(IDotService, dotService);
  if (proactiveWatcherService) services.register(IProactiveWatcherService, proactiveWatcherService);
  services.register(IBackgroundSessionSearchService, backgroundSessionSearchService);
  services.register(IWalkthroughService, walkthroughService);
  // Catch me up (specs/project-briefing.md): built by the Host that owns the workspace; the watched
  // pull requests exist only where the watch is registered (the desktop Local Host).
  services.register(
    IProjectBriefingService,
    createProjectBriefingService({
      git: createReadTrustGitRunner(),
      store: createProjectBriefingStore(getOrvletDataRootDir),
      tasks: {
        list: (scope) => orvletTaskService.listTasks(scope),
        messages: (target) => orvletAgentService.readSessionMessages(target),
      },
      pullRequests: () => {
        const watch = services.getOptional(IPullRequestWatchService);
        const github = getHostGitHubService(services);
        return createProjectBriefingPullRequestPort(watch, github);
      },
      generateText: (params) => orvletAgentService.generateWorkspaceText(params),
      logger: {
        info: (message, details) => createServiceLogger("project-briefing").info(undefined, message, details),
        warn: (message, details) => createServiceLogger("project-briefing").warn(undefined, message, details),
      },
    }),
  );
  // Task evidence (specs/evidence-graph.md): derived on the Local Host from the task's repair
  // receipts, the workspace's Git observation and the project's memory folder; read-only.
  if (!isDesktopAttachedRemote) {
    const evidenceReceiptPort = createTaskLoopReceiptPort({ agent: orvletAgentService, git: gitService });
    services.register(
      IEvidenceGraphService,
      createEvidenceGraphService(
        {
          receipts: (request) =>
            orvletAgentService.conversationRepairReceiptsV4({
              workspacePath: request.workspacePath,
              ...(request.workspaceIdentity?.trim() ? { workspaceIdentity: request.workspaceIdentity.trim() } : {}),
              sessionId: request.taskId,
            }),
          observeSource: (request) => evidenceReceiptPort.observeSource(request),
          listProjectMemories: () => services.get(IMemoryService).listProjectMemories(),
        },
        { resolvePath: (path) => resolvePath(path) },
      ),
    );
  }
  services.register(IReplayService, replayService);
  if (terminalHandoffService) services.register(ITerminalHandoffService, terminalHandoffService);
  if (agentLauncherService) services.register(IAgentLauncherService, agentLauncherService);
  if (attemptService) services.register(IAttemptService, attemptService);
  services.register(ITaskFanOutService, taskFanOutService);
  // Team boards live in the Local Host's projects (specs/agent-teams.md).
  if (!isDesktopAttachedRemote) services.register(ITeamBoardService, createTeamBoardService());
  // Every agent's builds, app runs, GPU jobs and timed benchmarks share this machine's queue
  // (specs/machine-scheduler.md). A second Orvlet host observes the same queue.
  if (!isDesktopAttachedRemote) services.register(IMachineSchedulerService, createMachineSchedulerService());
  // Acceptance-tracked work ledgers live in the Local Host's projects (specs/work-ledger.md).
  if (!isDesktopAttachedRemote) services.register(IWorkLedgerService, createWorkLedgerService());
  // Bot rooms (specs/bot-rooms.md): delivery into bot sessions belongs to the Local Host too.
  if (!isDesktopAttachedRemote) {
    services.register(ITeamRoomsService, createTeamRoomsService({ tasks: orvletTaskService, agents: subagentsService }));
  }
  // Editor AI completions and language servers run for this window's local workspaces only
  // (specs/inline-tab-completion.md, specs/lsp.md).
  if (!isDesktopAttachedRemote) {
    const resolveCompletionBearerToken = (providerId: string) =>
      resolveCompletionProviderBearerToken(
        providerRuntime.registryService.getSnapshot()?.registry.providers ?? [],
        providerId,
        (credentialRef) => credentialService.load(credentialRef),
      );
    services.register(
      IEditorCompletionService,
      createEditorCompletionService({
        currentModel: async () => (await providerRuntime.modelSelection.getView()).preferredSelection ?? null,
        describeProvider: (providerId) => describeCompletionProvider(providerRuntime.registryService.getSnapshot()?.registry.providers ?? [], providerId),
        resolveBearerToken: resolveCompletionBearerToken,
        reasoningLevels: (selection) =>
          providerRuntime.registryService
            .getSnapshot()
            ?.registry.providers.find((provider) => provider.providerId === selection.providerId)
            ?.models.find((model) => model.modelId === selection.modelId)?.config.optionSpecs.reasoningLevel.values,
        generateText: (params) => orvletAgentService.generateWorkspaceText(params),
        // Only the desktop Local Host has an engine (the same port knowledge uses); its raw
        // /v1/completions serves Engine models that have a fill-in-the-middle format.
        ...(knowledgeEngine ? { engineEndpoint: () => knowledgeEngine.endpoint() } : {}),
        describeEngineModel: async (modelId) => {
          const models = await providerRuntime.providerSettings.listOrvletEngineModels().catch(() => []);
          const match = models.find((model) => model.id === modelId);
          return match ? { repository: match.repository, path: match.path } : null;
        },
        // Row 1716 (specs/inline-completion-comparison.md): preregistered completion model comparison.
        fimComparison: createFimComparisonService({
          directory: join(resolveAppConfigDir(), "fim-comparisons"),
          git: createGitCommandProvider(),
          listModels: () =>
            (providerRuntime.registryService.getSnapshot()?.registry.providers ?? [])
              .map((provider) => ({
                providerId: provider.providerId,
                providerName: provider.providerName ?? provider.providerId,
                modelIds: provider.models.map((model) => model.modelId),
              })),
          describeProvider: (providerId) => describeCompletionProvider(providerRuntime.registryService.getSnapshot()?.registry.providers ?? [], providerId),
          describeEngineModel: async (modelId) => {
            const models = await providerRuntime.providerSettings.listOrvletEngineModels().catch(() => []);
            const match = models.find((model) => model.id === modelId);
            return match ? { repository: match.repository, path: match.path } : null;
          },
          resolveBearerToken: resolveCompletionBearerToken,
          ...(knowledgeEngine ? { engineEndpoint: () => knowledgeEngine.endpoint() } : {}),
          logger: {
            info: (message, details) => createServiceLogger("fim-comparison").info(undefined, message, details),
            warn: (message, details) => createServiceLogger("fim-comparison").warn(undefined, message, details),
          },
        }),
        logger: {
          info: (message, details) => createServiceLogger("editor-completions").info(undefined, message, details),
          warn: (message, details) => createServiceLogger("editor-completions").warn(undefined, message, details),
        },
      }),
    );
    // Terminal workbench (specs/terminal-workbench.md): bookmarks, workflows, clips, --help and assist.
    services.register(
      ITerminalWorkbenchService,
      createTerminalWorkbenchService({
        dataRoot: getOrvletDataRootDir(),
        helpEnv: () => sanitizeOrvletRuntimeEnv(resolveTerminalEnv()),
        homeDir: process.env.HOME,
        currentModel: async () => (await providerRuntime.modelSelection.getView()).preferredSelection ?? null,
        generateText: (params) => orvletAgentService.generateWorkspaceText(params),
        onWarning: (message, details) => createServiceLogger("terminal-workbench").warn(undefined, message, details),
      }),
    );
    services.register(
      ILanguageServerService,
      createLanguageServerService({
        storageRoot: getOrvletDataRootDir,
        logger: {
          info: (message, details) => createServiceLogger("language-servers").info(undefined, message, details),
          warn: (message, details) => createServiceLogger("language-servers").warn(undefined, message, details),
        },
      }),
    );
    // The user's Run and Debug sessions and the Test Explorer (specs/debug-workbench.md).
    const debugLogger = {
      info: (message: string, details?: Record<string, unknown>) => createServiceLogger("debug-workbench").info(undefined, message, details),
      warn: (message: string, details?: Record<string, unknown>) => createServiceLogger("debug-workbench").warn(undefined, message, details),
    };
    const debugWorkbenchService = createDebugWorkbenchService({
      dataRoot: getOrvletDataRootDir,
      logger: debugLogger,
      // Running or debugging project code needs a trusted folder (specs/debug-workbench.md).
      isFolderTrusted: (target) => folderTrustAccess.isAutomationAllowed(target),
    });
    services.register(IDebugWorkbenchService, debugWorkbenchService);
    if (workspaceTaskService) services.register(IWorkspaceTaskService, withWorktreeOperationAdmission(workspaceTaskService, parkingAdmission, (_method, args) => worktreeOperationTarget(args)));
    services.register(
      ITestExplorerService,
      createTestExplorerService({
        dataRoot: getOrvletDataRootDir,
        debugWorkbench: debugWorkbenchService,
        logger: debugLogger,
        isFolderTrusted: (target) => folderTrustAccess.isAutomationAllowed(target),
      }),
    );
  }
  // Rooms (specs/model-rooms.md) belong to the local Host, like attempts.
  const roomService: RoomEngine | undefined = isDesktopAttachedRemote
    ? undefined
    : createRoomService({
        store: createRoomStore({
          rootDir: () => join(getOrvletDataRootDir(), "rooms", "v1"),
          onWarning: (message) => createServiceLogger("rooms").warn(undefined, message),
        }),
        agent: createRoomAgentPort(orvletAgentService, async (selection) => {
          // One lane per model server on this Mac or the local network (specs/model-rooms.md "Local models").
          const providers = providerRuntime.registryService.getSnapshot()?.registry.providers ?? [];
          const baseUrl = providers.find((entry) => entry.providerId === selection.providerId)?.config.api.baseUrl;
          if (!baseUrl) return null;
          try {
            const url = new URL(baseUrl);
            return isRoomLocalNetworkHost(url.hostname) ? url.origin : null;
          } catch {
            return null;
          }
        }, runTextOnlyParticipant),
        defaultWorkspace: () => ({ workspacePath: getConversationWorkspaceDir() }),
        isRemoteIdentity: (identity) => isRoomRemoteIdentity(identity),
        logger: {
          info: (message, details) => createServiceLogger("rooms").info(undefined, message, details),
          warn: (message, details) => createServiceLogger("rooms").warn(undefined, message, details),
        },
      });
  if (roomService) services.register(IRoomService, roomService);
  if (!isDesktopAttachedRemote) {
    const parityLedgerService = createParityLedgerService({
      store: createParityLedgerFsStore(),
      isRemoteIdentity: (identity) => isRoomRemoteIdentity(identity),
      logger: {
        info: (message, details) => createServiceLogger("parity-ledger").info(undefined, message, details),
        warn: (message, details) => createServiceLogger("parity-ledger").warn(undefined, message, details),
      },
    });
    services.register(IParityLedgerService, parityLedgerService);
  }
  // herdr agents (specs/herdr-integration.md): off until the user turns the integration on.
  const herdService = createHerdService({
    readSettings: async () => {
      const settings = await settingService.get();
      return {
        herdrIntegration: settings.herdrIntegration,
        herdSocketApi: settings.herdSocketApi,
        herdSocketHerdrReports: settings.herdSocketHerdrReports,
      };
    },
    socketFolder: join(getOrvletDataRootDir(), "herd"),
    terminals: {
      listPaneSnapshots: () => terminalService.listPaneSnapshots(),
      onDynamicData: (terminalId, listener) => {
        // An observer: it must not take the startup output meant for the renderer's first subscription.
        const subscription = terminalService.observeDynamicData(terminalId)(listener);
        return { dispose: () => subscription.dispose() };
      },
      write: (params) => terminalService.write(params),
      visibleLines: terminalTextToLines,
      hibernateAgentPane: (terminalId) => terminalService.hibernateAgentPane!({ id: terminalId }),
      listHibernatedAgents: () => terminalService.listHibernatedAgents!(),
      wakeHibernatedAgent: (id) => terminalService.wakeHibernatedAgent!({ id }),
    },
  });
  settingService.onDidUpdate((event) => {
    if (
      event.keys.includes("herdrIntegration") ||
      event.keys.includes("herdSocketApi") ||
      event.keys.includes("herdSocketHerdrReports")
    ) {
      void herdService.settingsChanged().catch((error: unknown) =>
        createServiceLogger("herd").warn(undefined, "The Herd socket API could not start", { error: error instanceof Error ? error.message : String(error) }),
      );
    }
  });
  herdPaneEnvRef.current = (pane) => herdService.paneEnv(pane);
  services.register(IHerdService, herdService);
  services.register(IHerdPaneService, herdService);
  void herdService.syncSocketApi().catch((error: unknown) =>
    createServiceLogger("herd").warn(undefined, "The Herd socket API could not start", { error: error instanceof Error ? error.message : String(error) }),
  );
  if (skillSuggestionService) services.register(ISkillSuggestionService, skillSuggestionService);
  // Insights, Second look and Share my setup (specs/task-history-insights.md, specs/second-look.md,
  // specs/share-my-setup.md): local projects of this Host only.
  if (!isDesktopAttachedRemote) {
    const insightsService = createInsightsService({ agent: orvletAgentService, dataRoot: getOrvletDataRootDir, readSelection: readPreferredSelection });
    services.register(IInsightsService, insightsService);
    // One line per finished turn naming the path that answered it (specs/specialist-workbench.md, row 2741).
    createTurnRoutingLog({
      file: defaultRoutingLogFile(getOrvletDataRootDir()),
      terminalEvents: orvletTaskIndexSyncer.onSessionTerminalEvent,
      agent: orvletAgentService,
      logger: { warn: (message, details) => createServiceLogger("routing-log").warn(undefined, message, details) },
    });
    services.register(
      INotesService,
      createNotesService(join(getOrvletDataRootDir(), "notes.json"), (message, details) => createServiceLogger("notes").warn(undefined, message, details)),
    );
    services.register(
      IActivityLedgerService,
      createActivityLedgerService({
        filePath: join(getOrvletDataRootDir(), "activity-ledger.jsonl"),
        terminalEvents: orvletTaskIndexSyncer.onSessionTerminalEvent,
        agent: orvletAgentService,
        keys: auditSigningKeys,
        logger: { warn: (message, details) => createServiceLogger("activity-ledger").warn(undefined, message, details) },
      }),
    );
    services.register(
      IGraphMemoryService,
      createGraphMemoryService({
        dataRoot: getOrvletDataRootDir(),
        listTasks: async (target) =>
          (await taskIndexRepo.listTaskMetas({
            workspacePath: target.workspacePath,
            ...(target.workspaceIdentity?.trim() ? { workspaceIdentity: target.workspaceIdentity } : {}),
          })).map((task) => ({ taskId: task.taskId, title: task.title, status: "indexed", updatedAt: task.updatedAt })),
        logger: { warn: (message, details) => createServiceLogger("graph-memory").warn(undefined, message, details) },
      }),
    );
    // Agent-native CLI generation (specs/app-cli-generation.md): previews and writes only on the user's action.
    services.register(IAppCliService, createAppCliService());
    services.register(
      ISecondLookService,
      createSecondLookService({
        settingsPath: join(getOrvletDataRootDir(), "second-look.json"),
        terminalEvents: orvletTaskIndexSyncer.onSessionTerminalEvent,
        agent: orvletAgentService,
        readSelection: readPreferredSelection,
        logger: {
          info: (message, details) => createServiceLogger("second-look").info(undefined, message, details),
          warn: (message, details) => createServiceLogger("second-look").warn(undefined, message, details),
        },
      }),
    );
    services.register(
      ISetupShareService,
      createSetupShareService({
        listSkills: async (target) => (await skillsService.list(target)).skills,
        listMcpServers: async (target) => (await mcpSyncService.loadMcpFromUserDirectory({ workspacePath: target.workspacePath })).servers,
        getPermissionRules: async (target) => (await orvletAgentService.getProjectPermissionRules(target)).rules,
        listWorkflows: async (target) =>
          (await orvletAgentService.listSavedWorkflows({ workspacePath: target.workspacePath })).workflows.map((flow) => ({
            name: flow.name,
            description: flow.description,
          })),
        // Frequent commands and tools come from the same local, aggregate-only insights analysis.
        getUsage: async (target) => {
          const { report } = await insightsService.buildReport(target);
          return {
            tasksAnalysed: report.tasksAnalysed,
            commands: report.commands.map((entry) => ({ command: entry.command, runs: entry.runs })),
            tools: report.tools.map((entry) => ({ tool: entry.tool, calls: entry.calls })),
          };
        },
      }),
    );
  }
  // Prompt templates, stream rules and skill usage of this Host (specs/prompt-templates.md).
  services.register(
    IAgentCustomizationService,
    createAgentCustomizationService({ workspaceProviders: workspaceModelProviders }),
  );

  registerHostApiNetworkTransportForDispose(services, hostApiNetworkTransport);
  hostGitHubServices.set(services, githubService);
  if (linearService) {
    const { pollLabel, ...rpcSurface } = linearService;
    services.register(ILinearService, rpcSurface);
    hostLinearLabelPolls.set(services, { pollLabel });
  }
  const issueForgeAuth = createForgeAuth({
    credentialStore: credentialService,
    settings: createFileForgeSettingsStore(join(getOrvletDataRootDir(), "forge-hosts.json")),
  });
  services.register(
    IIssueService,
    createUnifiedIssueService({
      registry: createDefaultIssueTrackerRegistry({
        credentials: credentialService,
        auth: issueForgeAuth,
        fetch: hostApiNetworkTransport.fetch,
        isOffline: async () => (await settingService.get()).offlineMode === true,
      }),
      git: createGitCommandProvider(),
      hostKindFor: (host) => issueForgeAuth.kindFor(host),
      dataRoot: getOrvletDataRootDir,
    }),
  );

  providerRuntimes.set(services, providerRuntime);
  hostRuntimeScalingControllers.set(services, runtimeScalingController);
  providerProvisioningSources.set(services, providerProvisioningSource);
  providerProvisioningTriggerDisposers.set(services, providerProvisioningDisposers);
  services
    .register(IProviderSettingsService, providerRuntime.providerSettings)
    .register(IModelSelectionService, providerRuntime.modelSelection);
  if (isDesktopAttachedRemote || options.providerProvisioningTargetEnabled === true) {
    services.register(
      IProviderProvisioningTargetService,
      createProviderProvisioningTarget({
        providerRuntime,
        personalRepository: providerConfigRuntime.personalRepository,
        personalConfigFilePath: join(resolveAppConfigDir(), PERSONAL_PROVIDER_CONFIG_FILE_NAME),
        stateFilePath: join(resolveAppConfigDir(), "runtime", "provider", "provisioning.json"),
      }),
    );
  }
  const log = createServiceLogger("provider-runtime");
  void providerRuntime.start().then(
    () => {
      const snapshot = providerRuntime.registryService.getSnapshot()!;
      log.info("Provider Registry Ready to", {
        configRevision: snapshot.sourceRevisions.config,
        providerCount: snapshot.registry.providers.length,
      });
    },
    (error: unknown) => {
      log.error("Provider Configuration Facts Initialization Failure", error);
    },
  );

  // see sharedSqliteRepos Notice of the declaration: Registration of all tasks-index sqlite The word, dispose The chain is closed
  sqliteReposToClose.push(taskIndexRepo);
  sharedSqliteRepos.set(services, sqliteReposToClose);
  hostTerminalServices.set(services, terminalService);
  serviceRuntimePreferencesRefreshers.set(services, async (rawRuntimeEnv) => {
    const sanitized = sanitizeHelloAckRuntimeEnv(rawRuntimeEnv);
    const entries = Object.entries(sanitized);
    if (entries.length === 0) return;

    for (const [key, value] of entries) {
      if (value === undefined) continue;
      if (value === "") {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }

    if (ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY in sanitized) {
      const authoritative = sanitized[ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY] === "1";
      currentRemoteAgentNetwork = authoritative
        ? {
            httpProxy: sanitized[ORVLET_REMOTE_HTTP_PROXY_ENV_KEY]?.trim() || undefined,
            noProxy: sanitized[ORVLET_REMOTE_NO_PROXY_ENV_KEY]?.trim() || undefined,
          }
        : undefined;
    }

    // Start dynamic-workflow policy refresh synchronously before awaiting so subsequent
    // clientConfigService.getSnapshot() calls wait for active agents to receive the new policy.
    const sync = notifyDynamicWorkflowConfigChanged();
    await sync;
  });
  return services;
}

export function disposeServiceResources(services: ServiceCollection): void {
  // host process Before the departure, there was no unification of local services for resource recycling,
  // terminal/task wrapper This type of service that will pull up the sub-process can only wait until the host’s process ends itself and may leave a short-term remains on the time order.
  // Service shutdown: disposeAll releases all stored service resources cleanly.
  const disposableServices = [
    // Rooms first: they stop their turns while the agent connection is still up (specs/model-rooms.md).
    services.getOptional(IRoomService),
    services.getOptional(IParityLedgerService),
    services.getOptional(IHerdService),
    services.getOptional(ITerminalService),
    services.getOptional(IGitService),
    services.getOptional(IOrvletTaskService),
    services.getOptional(IOrvletAgentService),
    services.getOptional(IOrvletSessionService),
    services.getOptional(IExternalAgentService),
    services.getOptional(IFileWatcherService),
    services.getOptional(IFileService),
    services.getOptional(IEnvironmentService),
    services.getOptional(IEvaluationService),
    services.getOptional(IModelComparisonService),
    services.getOptional(IRecipeService),
    services.getOptional(ITaskLoopService),
    services.getOptional(ITerminalHandoffService),
    services.getOptional(IAgentLauncherService),
    services.getOptional(IAttemptService),
    services.getOptional(ISkillSuggestionService),
    services.getOptional(ISecondLookService),
    services.getOptional(IKnowledgeService),
    services.getOptional(ICodeMapService),
    services.getOptional(IMediaCreationService),
    services.getOptional(IMediaFinishingService),
    services.getOptional(IVideoProjectService),
    services.getOptional(IVideoStoryboardService),
    services.getOptional(ILanguageServerService),
    services.getOptional(ITestExplorerService),
    services.getOptional(IDebugWorkbenchService),
    services.getOptional(IWorkspaceTaskService),
    services.getOptional(IProactiveWatcherService),
    services.getOptional(IMachineSchedulerService),
    services.getOptional(ICollabInboxService),
  ].filter((service) => service !== undefined);

  for (const service of disposableServices) {
    if (hasDisposeAll(service)) {
      service.disposeAll();
    }
  }

  // Closed sharing tasks-index sqlite Handle Windows Hanging on a handle will let the follow-up directory clear the crash EBUSY)
  for (const repo of sharedSqliteRepos.get(services) ?? []) repo.close();
  sharedSqliteRepos.delete(services);
  hostRuntimeScalingControllers.get(services)?.dispose();
  hostRuntimeScalingControllers.delete(services);
  providerRuntimes.get(services)?.dispose();
  providerRuntimes.delete(services);
  for (const dispose of providerProvisioningTriggerDisposers.get(services) ?? []) dispose();
  providerProvisioningTriggerDisposers.delete(services);
  providerProvisioningSources.delete(services);
  hostTerminalServices.delete(services);
  serviceRuntimePreferencesRefreshers.delete(services);
  managedHostApiNetworkTransports.get(services)?.dispose();
  managedHostApiNetworkTransports.delete(services);
}

export async function disposeServiceResourcesAndWait(services: ServiceCollection): Promise<void> {
  // app when closed host Need to wait agent The process tree is completed graceful + force and cleaning.
  // The old sync dispose will be host Forget the murder when leaving timer, causes orvlet-cli/app-server The process becomes an orphan.
  const disposableServices = [
    // Rooms first: they stop their turns while the agent connection is still up (specs/model-rooms.md).
    services.getOptional(IRoomService),
    services.getOptional(IParityLedgerService),
    services.getOptional(IHerdService),
    services.getOptional(ITerminalService),
    services.getOptional(IGitService),
    services.getOptional(IOrvletTaskService),
    services.getOptional(IOrvletAgentService),
    services.getOptional(IOrvletSessionService),
    services.getOptional(IExternalAgentService),
    services.getOptional(IFileWatcherService),
    services.getOptional(IFileService),
    services.getOptional(IEnvironmentService),
    services.getOptional(IEvaluationService),
    services.getOptional(IModelComparisonService),
    services.getOptional(IRecipeService),
    services.getOptional(ITaskLoopService),
    services.getOptional(ITerminalHandoffService),
    services.getOptional(IAgentLauncherService),
    services.getOptional(IAttemptService),
    services.getOptional(ISkillSuggestionService),
    services.getOptional(ISecondLookService),
    services.getOptional(IKnowledgeService),
    services.getOptional(ICodeMapService),
    services.getOptional(IMediaCreationService),
    services.getOptional(IMediaFinishingService),
    services.getOptional(IVideoProjectService),
    services.getOptional(IVideoStoryboardService),
    services.getOptional(ILanguageServerService),
    services.getOptional(ITestExplorerService),
    services.getOptional(IDebugWorkbenchService),
    services.getOptional(IWorkspaceTaskService),
    services.getOptional(IProactiveWatcherService),
    services.getOptional(IMachineSchedulerService),
    services.getOptional(ICollabInboxService),
  ].filter((service) => service !== undefined);

  for (const service of disposableServices) {
    if (hasDisposeAllAndWait(service)) {
      await service.disposeAllAndWait();
    } else if (hasDisposeAll(service)) {
      service.disposeAll();
    }
  }

  // Closed sharing tasks-index sqlite Handle disposeServiceResources, The road is also released
  for (const repo of sharedSqliteRepos.get(services) ?? []) repo.close();
  sharedSqliteRepos.delete(services);
  hostRuntimeScalingControllers.get(services)?.dispose();
  hostRuntimeScalingControllers.delete(services);
  const runtime = providerRuntimes.get(services);
  providerRuntimes.delete(services);
  if (runtime) {
    await runtime.start().catch(() => {});
    runtime.dispose();
  }
  for (const dispose of providerProvisioningTriggerDisposers.get(services) ?? []) dispose();
  providerProvisioningTriggerDisposers.delete(services);
  providerProvisioningSources.delete(services);
  hostTerminalServices.delete(services);
  serviceRuntimePreferencesRefreshers.delete(services);
  const transport = managedHostApiNetworkTransports.get(services);
  managedHostApiNetworkTransports.delete(services);
  await transport?.disposeAndWait().catch(() => {});
}

export { loadDotSettingsFile, resolveDotSettingsFilePath } from "./dots/dotService.js";
export { loadManagedPolicySettings, applyManagedPolicy, stripManagedKeysFromPatch } from "./setting/managedPolicy.js";
export { exportDubbingProject } from "./dubbing/dubbingExport.js";
export type { DubbingExportFiles } from "./dubbing/dubbingExport.js";
export * from "./local-speech/omniVoiceRoute.js";
export * from "./local-speech/qwenForcedAligner.js";
export * from "./local-speech/streamingEdgeAsr.js";
export * from "./embeddings/lcoOmniEmbeddings.js";
export {
  NATURAL_LANGUAGE_PROTOCOL_VERSION,
  createNaturalLanguageHelperClient,
  createNaturalLanguageTextMeaningPort,
  type NaturalLanguageDetectionResult,
  type NaturalLanguageEmbeddingResult,
  type NaturalLanguageHelperClient,
  type NaturalLanguageSimilarityResult,
} from "./search/naturalLanguageFallback.js";

/** Creates a standalone Node-backed Project Parity Ledger service (single-owner filesystem + SQLite read-cache). */
export function createStandaloneParityLedgerService(options?: { cacheDir?: string | null }): IParityLedgerService {
  return createParityLedgerService({
    store: createParityLedgerFsStore(options),
    isRemoteIdentity: (identity) => isRoomRemoteIdentity(identity),
    logger: {
      info: (message, details) => createServiceLogger("parity-ledger").info(undefined, message, details),
      warn: (message, details) => createServiceLogger("parity-ledger").warn(undefined, message, details),
    },
  });
}
