/* eslint-disable max-lines -- grew past 400 lines in the 2026-10-21 branch merge; split in a follow-up. */
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "./descriptors.js";

// Descriptors & collection (browser-safe)
export { IMeetingsService } from "./meetings/meetings.js";
export {
  IAccountConnectorsService,
  type AccountConnectorAgentHost,
  type AccountConnectorSummariesHost,
} from "./account-connectors/accountConnectors.js";
export { ICalDavService } from "./caldav/caldav.js";
export { BrowserAttentionOwner } from "./browser/browserAttentionOwner.js";
export { IGoogleWorkspaceService } from "./google-workspace/googleWorkspace.js";
export { ILinearService } from "./linear/linear.js";
export {
  IIssueService,
  type IssueCommentsInput,
  type LinkThreadIssueInput,
  type LinkThreadIssueResult,
  type ListThreadIssuesInput,
  type ProjectIssueScopeResult,
  type ResolveIssueUrlResult,
  type SetProjectTrackerBindingInput,
  type UnlinkThreadIssueInput,
  type UnlinkThreadIssueResult,
} from "./issues/issues.js";
export { ServiceCollection } from "./collection.js";
export { createServiceDescriptor, type ServiceDescriptor } from "./descriptors.js";

export type IModelSelectionService = import("./model-provider/providerFacadeServices.js").IModelSelectionService;
export const IModelSelectionService = createServiceDescriptor<IModelSelectionService>(
  ServiceChannels.ModelSelection,
);
export type IProviderSettingsService = import("./model-provider/providerFacadeServices.js").IProviderSettingsService;
export const IProviderSettingsService = createServiceDescriptor<IProviderSettingsService>(
  ServiceChannels.ProviderSettings,
);

export {
  collectServiceMemoryDiagnostics,
  memoryDiagnosticsRegistry,
  registerMemoryDiagnosticsProvider,
} from "./memoryDiagnostics.js";
export type {
  DetectedLocalRuntime,
  DiscoveredModel,
  DiscoveredRuntimeKind,
  LocalModelPullState,
  LocalModelTarget,
  LocalRuntimeApp,
  LocalRuntimeManagement,
  LocalRuntimeModel,
  LocalRuntimeStatus,
  ParallelSlotsReading,
  CredentialPoolKeyStatus,
  CredentialPoolStatusView,
  EndpointPoolStatusView,
  ProviderEndpointCanaryStatus,
  ModelSelectionView,
  ModelSelectionViewInput,
  ProviderModelDiscoveryResponse,
  ProviderSettingsProviderView,
  ProviderSettingsView,
  OrvletEngineMonitorView,
} from "./model-provider/providerFacadeServices.js";
export type { PredictiveRoutingPolicy } from "./model-provider/predictiveRoutingPolicy.js";
export { IProviderProvisioningTargetService } from "./model-provider/providerProvisioning.js";

// Graph memory of a local project (specs/graph-memory.md, row 2958).
export {
  IGraphMemoryService,
  type GraphMemoryBenchmarkReport,
  type GraphMemoryTarget,
  type RecordedFactKind,
} from "./graph-memory/graphMemoryContract.js";

// Accessor
export type { IServiceAccessor } from "./accessor.js";
// File service — IFileService is both a type (interface) and value (descriptor)
export { IFileService, type WorkspaceFileSearchParams } from "./file/file.js";
export {
  DubbingProjectError,
  admitDubbingProject,
  renderDubbingProject,
  segmentRenderKey,
} from "./dubbing/dubbingService.js";
export type {
  DubbingRenderCache,
  DubbingRenderResult,
  DubbingSynthesisRequest,
  DubbingSynthesize,
} from "./dubbing/dubbingService.js";
export { IMediaPreviewService } from "./media-preview/mediaPreview.js";
export type { MediaPreviewPreparation } from "./media-preview/mediaPreview.js";

// Git service — IGitService is both a type (interface) and value (descriptor)
export { IGitService } from "./git/git.js";
export type { GitIssueTarget, GitIssueListRequest, GitIssuePreviewRequest, GitIssueRepository, GitIssueSummary, GitIssueList, GitIssuePreview } from "./git/gitIssues.js";
export { IGitCheckpointService } from "./git/gitCheckpoint.js";

// System service — ISystemService is both a type (interface) and value (descriptor)
export { ISystemService } from "./system/system.js";
export type { GeneratedMotionBvh, MotionSurfaceAvailability, SipCallView, SipConnectorConfig, SipLocalDecision } from "./system/system.js";
// Config inheritance from other agent tools (specs/config-inheritance.md)
export { IConfigInheritanceService } from "./config-inheritance/configInheritance.js";

// Terminal service — ITerminalService is both a type (interface) and value (descriptor)
export { ITerminalService } from "./terminal/terminal.js";
export type { TerminalCreateResult } from "./terminal/terminal.js";
export type { TmuxControlPane, TmuxControlSnapshot, TmuxControlWindow } from "./terminal/tmuxControlClient.js";

// Setting service — ISettingService is both a type (interface) and value (descriptor)
export { ISettingService } from "./setting/setting.js";

// Credential service — ICredentialService is both a type (interface) and value (descriptor)
export { ICredentialService } from "./credential/credential.js";
export {
  createExternalMcpSignInController,
  type ExternalAgentOAuthRunner,
  type ExternalMcpOAuthFlowRequest,
  type ExternalMcpSignInController,
  type ExternalMcpSignInControllerOptions,
  type ExternalMcpSignInState,
  type ExternalMcpSignInStatus,
  type ManagedMcpSignInResult,
} from "./credential/externalMcpSignIn.js";

// Bitwarden vault service (row 3241) — IBitwardenVaultService is both a type and value (descriptor)
export { IBitwardenVaultService } from "./credential/bitwardenVaultContract.js";
export { ISecretRequestStoreService } from "./credential/secretRequestStoreContract.js";

// Broadcast service — IBroadcastService is both a type (interface) and value (descriptor)
export { IBroadcastService } from "./broadcast/broadcast.js";

export type {
  BroadcastClaimAcquireResult,
  BroadcastClaimLease,
  BroadcastMessage,
} from "./broadcast/broadcast.js";

// Orvlet task wrapper service — task List of/to the top/Archive and so on app Side packaging state entrance.
export type { OrvletTaskListItem } from "./session/orvletTaskListTypes.js";
export {
  MAX_MIGRATION_PIPELINE_GOAL_CHARS,
  MAX_MIGRATION_PIPELINE_REPOSITORIES,
  MAX_MIGRATION_PIPELINE_SUMMARY_CHARS,
  migrationPipelineRecordSchema,
  migrationRepositoryRecordSchema,
  topologicalRepositoryOrder,
} from "./session/multiRepositoryMigrationPipeline.js";
export type {
  MultiRepositoryMigrationPipelineController,
  MultiRepositoryMigrationPipelineRecord,
  MultiRepositoryMigrationPipelineScope,
  MultiRepositoryMigrationPipelineStatus,
  MultiRepositoryMigrationRepositoryInput,
  MultiRepositoryMigrationRepositoryRecord,
  MultiRepositoryMigrationRepositoryStatus,
  StartMultiRepositoryMigrationPipelineRequest,
} from "./session/multiRepositoryMigrationPipeline.js";
export { IOrvletTaskService } from "./session/orvletTaskService.js";
export type {
  OrvletArchivedTaskDeletionResult,
  OrvletGroupedTaskRef,
  OrvletGroupedTaskView,
  OrvletGroupedTaskViewNode,
  OrvletGroupedTaskViewOrderInput,
  OrvletGroupedTaskViewQuery,
  OrvletGroupedTaskViewStructure,
  OrvletGroupedTaskViewStructureMember,
  OrvletGroupedTaskViewStructureTopOrder,
  OrvletGroupedTaskViewTopLevelNodeRef,
  OrvletModelTrajectory,
  OrvletModelTrajectoryCallSource,
  OrvletModelTrajectoryCallSourceKind,
  OrvletModelTrajectoryContentPart,
  OrvletModelTrajectoryMessage,
  OrvletModelTrajectoryRecord,
  OrvletModelTrajectoryUsage,
  OrvletProjectMirrorCollectionsPreview,
  OrvletTaskBulkMoveMovedItem,
  OrvletTaskBulkMoveResult,
  OrvletTaskGroup,
  OrvletTaskGroupColor,
  OrvletTaskListKind,
  OrvletTaskListQuery,
  OrvletTaskListResult,
  OrvletTaskListSortBy,
  OrvletTaskListWorkspaceScope,
  OrvletTaskReadyOutcome,
} from "./session/orvletTaskService.js";

export { IWindowControllerService } from "./window-controller/windowController.js";
export type {
  WindowHostControllerFrame,
  WindowHostControllerMutation,
  WindowHostControllerTaskListItem,
  WindowHostControllerTaskListResult,
} from "./window-controller/windowController.js";

// Orvlet agent service — IOrvletAgentService is both a type (interface) and value (descriptor)
export {
  IOrvletAgentService,
  ORVLET_AGENT_RUNTIME_START_BLOCKED_CODE,
  ORVLET_AGENT_RUNTIME_UNAVAILABLE_CODE,
  type OrvletAgentLocalRuntimeChildProcesses,
  type OrvletAgentRuntimeStartBlock,
} from "./orvlet-agent/orvletAgent.js";
export type {
  OrvletAgentAttachmentBeginParams,
  OrvletAgentAttachmentChunkParams,
  OrvletAgentAttachmentTerminalParams,
  OrvletAgentCreateSessionParams,
  OrvletAgentInitializeResult,
  OrvletAgentReadSessionParams,
  OrvletAgentResumeSessionParams,
  OrvletAgentRunAutomationNowResult,
  OrvletAgentRuntimeLifecycleEvent,
  OrvletAgentRuntimePolicy,
  OrvletAgentSavedWorkflowTarget,
  OrvletAgentSendPromptParams,
  OrvletAgentServiceEvent,
  OrvletAgentSessionSubscribeParams,
  OrvletAgentSessionTarget,
  OrvletAgentSetModeParams,
  OrvletAgentSetModelParams,
  OrvletAgentSetThoughtLevelParams,
  OrvletAgentStorageStartupSnapshot,
  OrvletAgentWorkspaceTarget,
} from "./orvlet-agent/orvletAgent.js";
export {
  createOrvletAgentConnectionScope,
  readTrustedOrvletAgentV4Connection,
} from "./orvlet-agent/orvletAgentConnectionScope.js";
export type {
  OrvletAgentConnectionScope,
  OrvletAgentV4ClientMode,
  OrvletAgentV4ConnectionContext,
} from "./orvlet-agent/orvletAgentConnectionScope.js";
export {
  ORVLET_AGENT_MCP_STATUS_MODE_UNSUPPORTED_ERROR_CODE,
  OrvletAgentMcpStatusModeUnsupportedError,
  isOrvletAgentMcpStatusModeUnsupportedError,
} from "./orvlet-agent/orvletAgentErrors.js";

// Orvlet session service — app-facing session facade without Orvlet Agent naming.
export { IOrvletSessionService } from "./orvlet-session/orvletSession.js";
export type {
  OrvletSessionCreateParams,
  OrvletSessionEventsParams,
  OrvletSessionInitializeResult,
  OrvletSessionListParams,
  OrvletSessionMessagesParams,
  OrvletSessionReadParams,
  OrvletSessionResumeParams,
  OrvletSessionServiceEvent,
  OrvletSessionSetModeParams,
  OrvletSessionSetModelParams,
  OrvletSessionSetThoughtLevelParams,
  OrvletSessionSubscribeParams,
  OrvletSessionWorkspaceTarget,
  OrvletTaskTarget,
} from "./orvlet-session/orvletSession.js";

// Hooks service — IHooksService is both a type (interface) and value (descriptor).
export { IHooksService } from "./hooks/hooks.js";

// Project environments and dev servers (specs/project-environments.md).
export { IEnvironmentService } from "./environments/environment.js";
export { IEvaluationService } from "./evaluations/evaluation.js";
export {
  IModelComparisonService,
  type DecisionLedgerChange,
  type ModelComparisonChange,
  type ModelComparisonWorkspaceRef,
} from "./model-comparisons/modelComparison.js";
export {
  IDocumentComparisonService,
  type DocumentComparisonWorkspaceRef,
} from "./document-comparison/documentComparison.js";
export { IProjectKnowledgeService } from "./project-knowledge/projectKnowledge.js";
export { IOutputStyleService } from "./output-styles/outputStyles.js";
export {
  ILearningService,
  type DeckRef,
  type LearningProjectRef,
  type LearningTaskRef,
  type PlanExportPreview,
  type PlanRef,
  type LearnerProfileChange,
  type LearnerProfileView,
} from "./learning/learning.js";
export {
  ICareerService,
  type CareerDraft,
  type CareerDraftKind,
  type CareerProjectRef,
  type CareerSuggestionOutcome,
  type CareerWorkspaceRef,
} from "./career/career.js";
export {
  IRoleBudgetService,
  type RoleBudgetAuditView,
  type RoleBudgetBudgetView,
  type RoleBudgetMemberView,
  type RoleBudgetOutcome,
  type RoleBudgetPersonView,
  type RoleBudgetRequestView,
  type RoleBudgetReservationView,
  type RoleBudgetReview,
  type RoleBudgetScope,
} from "./role-budget/roleBudget.js";
export { IGuardianService, type GuardianStateView } from "./guardian/guardian.js";
export {
  ITakeoverPanelService,
  takeoverTaskKey,
  type TakeoverPanelState,
} from "./takeover/takeoverService.js";
export {
  ILearnedShortcutPanelService,
  type LearnedShortcutPanelEntry,
} from "./shortcuts/learnedShortcutPanelService.js";
export {
  IModelGeometryService,
  type ModelGeometryFile,
} from "./model-geometry/modelGeometryService.js";
export {
  ITextGeneratorService,
  type TextGeneratorTestOutcome,
} from "./text-generation/textGeneratorContract.js";
export { ILessonService, type LessonProjectRef, type LessonRef, type LessonTeacherView } from "./lessons/lessons.js";
export {
  IFinanceService,
  type FinanceImportInput,
  type FinanceOverview,
  type FinanceReportInput,
  type FinanceReportKind,
  type FinanceReportResult,
} from "./finance/finance.js";
export * from "./recordReviewExports.js";
export type { OutputStyleList, OutputStyleSummary } from "./output-styles/outputStyles.js";
export { IKnowledgeService, KNOWLEDGE_LINK_IMPORT_MAX_URLS } from "./knowledge/knowledge.js";
export type { LinkImportResult } from "./knowledge/knowledge.js";
export { ICodeMapService } from "./code-map/codeMap.js";
export { IPhoneControlService, type PhoneControlTarget } from "./phone-control/phoneControl.js";
export { IRepoWikiService } from "./repo-wiki/repoWiki.js";
export { ISpecGraphService } from "./spec-graph/specGraph.js";
export { IPlanStepReviewService } from "./plan-step-review/planStepReview.js";
export { IMediaCreationService, type MediaRouteView } from "./media-creation/mediaCreation.js";
export { IMediaFinishingService, type FinishingJobView, type FinishingRouteView } from "./media-finishing/finishing.js";
export { IVideoProjectService, type VideoCommandResult, type VideoProjectChange, type VideoProjectTarget, type VideoRenderJob } from "./video-projects/videoProjects.js";
export { IVideoStoryboardService, type StoryboardActionResult, type StoryboardRouteView } from "./video-storyboards/videoStoryboards.js";
export type { FinishingManifest, FinishingOperationInput, HistoryEntry as FinishingHistoryEntry } from "./media-finishing/types.js";
export type {
  MediaArtifactRef,
  MediaJobHistoryEntry,
  MediaJobRecord,
  MediaJobState,
  MediaModality,
  MediaRouteCapabilities,
  MediaSubmitResult,
} from "./media-creation/mediaCreationTypes.js";
export { IEncryptedStorageService } from "./encryptedStorage/encryptedStorage.js";
export type {
  ArtifactEncryptionConversionStatus,
  ArtifactEncryptionScopesSelection,
  ArtifactEncryptionStatus,
  EncryptedStorageConversionStatus,
  EncryptedStorageStatus,
} from "./encryptedStorage/encryptedStorage.js";
export { IRecipeService } from "./recipes/recipes.js";
export { ITaskLoopService, type TaskLoopWorkspaceRef, type VerifiedFixSummary } from "./taskLoops/taskLoops.js";
export { IDotService } from "./dots/dots.js";
export {
  IProactiveWatcherService,
  type ProactiveWatcherActionStatusView,
  type ProactiveWatcherActionTarget,
  type ProactiveWatcherPendingAction,
  type ProactiveWatcherView,
  type ProactiveWatcherCheckView,
  type ProactiveWatcherAnswerView,
} from "./proactive-watcher/proactiveWatcher.js";
export {
  IBackgroundSessionSearchService,
  type BackgroundSessionRef,
  type BackgroundSessionSearchRequest,
  type BackgroundSessionSearchResult,
  type BackgroundSessionSearchMatch,
  type BackgroundSessionSummaryResult,
} from "./background-sessions/backgroundSessionSearch.js";
export { ITerminalHandoffService, type TerminalHandoffTarget } from "./terminalHandoff/terminalHandoff.js";
export { IAgentLauncherService } from "./agent-launchers/agentLaunchers.js";
export { IReplayService, type SessionReplayRequest } from "./replay/replay.js";
export { IWalkthroughService, type TaskWalkthroughRequest } from "./walkthrough/walkthrough.js";
export { IProjectBriefingService, type ProjectBriefingRequest } from "./project-briefing/projectBriefing.js";
export { IEvidenceGraphService, type TaskEvidenceRequest } from "./evidence-graph/evidenceGraph.js";
export { IAttemptService } from "./attempts/attempts.js";
export { ITaskFanOutService } from "./task-fan-out/taskFanOut.js";
export { ITeamBoardService } from "./team/teamBoard.js";
export type { TeamBoardChangeResult, TeamBoardRef, TeamBoardUserChange } from "./team/teamBoard.js";
export { IMachineSchedulerService } from "./machine-scheduler/machineScheduler.js";
export { IWorkLedgerService } from "./work-ledger/workLedger.js";
export type { WorkLedgerChangeResult, WorkLedgerRef, WorkLedgerUserChange } from "./work-ledger/workLedger.js";
export { ITeamRoomsService } from "./team/teamRooms.js";
export type {
  TeamRoomApprovalOptionView,
  TeamRoomApprovalView,
  TeamRoomPlanView,
  TeamRoomMemberUsage,
  TeamRoomUsage,
  TeamRoomChange,
  TeamRoomChangeResult,
  TeamRoomMemberView,
  TeamRoomMessageView,
  TeamRoomPostResult,
  TeamRoomRoleView,
  TeamRoomScheduleView,
  TeamRoomStreamEvent,
  TeamRoomTemplate,
  TeamRoomsChangeEvent,
  TeamRoomsSnapshot,
  TeamRoomView,
} from "./team/teamRooms.js";
export { IEngineBuildHostService } from "./engine-builds/hostContract.js";
export {
  IRoomService,
  type RoomControlAction,
  type RoomControlRequest,
  type RoomWorkspaceRef,
} from "./rooms/contract.js";
export {
  IParityLedgerService,
  type AppendParityVersionRequest,
  type CreateParityLedgerRequest,
  type ExportParityLedgerRequest,
  type ExportParityLedgerResult,
  type ImportParityLedgerRequest,
  type ParityLedgerChangeEvent,
  type ParityLedgerDiscovery,
  type ParityLedgerSnapshot,
  type ParityLedgerWorkspaceRef,
  type RecordParitySourceAuditRequest,
  type UpsertParityComparatorRequest,
  type VerifyParitySourceAuditResult,
} from "./parity-ledger/contract.js";
export {
  IHerdPaneService,
  IHerdService,
  type HerdAgentStatus,
  type HerdPaneView,
  type HerdrSessionChange,
  type HerdrSessionInfo,
  type HerdrSessionState,
  type OrvletPaneView,
} from "./herd/contract.js";
export { ISkillSuggestionService } from "./skill-suggestions/skillSuggestions.js";
export {
  IAgentCustomizationService,
  type StreamRulesScopeView,
  type StreamRulesView,
  type SubagentLimitsView,
  type WorkspaceCustomizationTarget,
} from "./agent-customization/agentCustomization.js";
// Pull request watch on the Local Host (specs/pull-request-watch.md).
export { IServerWorkflowService } from "./server-workflows/contract.js";
export { IPullRequestWatchService } from "./pull-request-watch/pullRequestWatch.js";
export { IRemoteFilesService, type RemoteFilesPathRequest } from "./remote-files/remoteFiles.js";
export { ILanguageServerService } from "./language-servers/languageServers.js";
export { IDebugWorkbenchService, ITestExplorerService, IWorkspaceTaskService } from "./debug-workbench/debugWorkbench.js";
export { IEditorCompletionService } from "./editor-completions/editorCompletions.js";
export type { PullRequestWatchScope } from "./pull-request-watch/pullRequestWatch.js";
export type { ProjectEnvironmentWorktreeHooks } from "./environments/environment.js";

// Memory service — IMemoryService is both a type (interface) and value (descriptor).
export {
  IMemoryService,
  PROJECT_MEMORY_FILE_CHANGED_ERROR_CODE,
  PROJECT_MEMORY_PREVIEW_LIMIT_EXCEEDED_ERROR_CODE,
  PROJECT_MEMORY_REVIEW_UNAVAILABLE_ERROR_CODE,
} from "./memory/memory.js";
export type { MemoryReorganizeJobState, MemoryReorganizeTarget, MemoryReorganizeTaskOption, ProjectMemoryFileSummary, ProjectMemoryWorkspaceSummary, ReorganizeCandidate, ReorganizeDiffEntry } from "./memory/memory.js";

export type { SessionRealtimePort } from "./session/sessionRealtimePort.js";

// FileWatcher service — IFileWatcherService is both a type (interface) and value (descriptor)
export { IFileWatcherService } from "./fileWatcher/fileWatcher.js";


// UsageStats service — IUsageStatsService is both a type (interface) and value (descriptor)
export { IUsageStatsService } from "./usage-stats/usageStats.js";

// Storage (Resource Manager Storage tab): Data types live in @orvlet/shared; here export service interface.
export type { IStorageService } from "./storage/contract.js";

export { isValidCronExpr } from "./session/automationCronValidation.js";

// Skills service — ISkillsService is both a type (interface) and value (descriptor)
export { IMcpSyncService } from "./mcp-sync/mcpSync.js";
export { IMcpBundleService } from "./mcp-bundles/mcpBundle.js";
export { IWorkspaceDependenciesManagedRuntimeService } from "./workspace-dependencies/contract.js";
export type {
  ManagedRuntimeId,
  ManagedRuntimePlatform,
  ManagedRuntimeStatus,
  ManagedRuntimeStatusEntry,
} from "./workspace-dependencies/contract.js";
export { IArtifactService } from "./artifacts/artifact.js";
export { IReviewCommentService } from "./reviewComments/reviewComments.js";
export { ITaskOutputService } from "./task-outputs/taskOutputs.js";
// Insights, Second look and Share my setup (specs/task-history-insights.md, specs/second-look.md, specs/share-my-setup.md).
export * from "./insights-second-look-setup-share.js";
export { IPublishingService } from "./publishing/publishing.js";
export type { SuggestedPublishFolder } from "./publishing/publishing.js";
export { IPluginBundleService } from "./plugin-bundles/pluginBundles.js";
export type { PluginBundleInspection, PluginBundlePluginInfo } from "./plugin-bundles/pluginBundles.js";
export type {
  SaveTaskOutputsResult,
  StorageCompactionOutcome,
  StorageDatabaseSummary,
  TaskOutput,
  TaskOutputKind,
  TaskOutputSearchResult,
  TaskOutputsRecord, TaskScratchListing,
} from "./task-outputs/taskOutputs.js";
export { IExternalAgentService } from "./external-agents/externalAgents.js";
export type {
  ExternalAgentCustomEntryInput,
  AcpRegistry,
  AcpRegistryAgent,
} from "./external-agents/externalAgents.js";
export type {
  AgentSignInMethod,
  AgentSignInPhase,
  AgentSignInState,
} from "./external-agents/agentSignIn.js";
export type { AgentNativeSession } from "./external-agents/agentSessionList.js";
export type {
  ArtifactSummary,
  ArtifactVersionContent,
  ArtifactVersionBinaryContent,
  ArtifactVersionFile,
  ArtifactVersionSummary,
} from "./artifacts/artifact.js";
export { IPluginSyncService } from "./plugin-sync/pluginSync.js";
export { ISkillSyncService } from "./skill-sync/skillSync.js";
export { ISkillsService } from "./skills/skills.js";

// Plugins service — IPluginsService is both a type (interface) and value (descriptor)
export { IPluginsService } from "./plugins/plugins.js";
// Set Page Plugin Management Service ( UI The platform capacity is no longer directly touched orvletAgentService)
export { IPluginManagementService } from "./plugins/pluginManagement.js";

// Subagents service — ISubagentsService is both a type (interface) and value (descriptor)
export { ISubagentsService } from "./subagents/subagents.js";

// Commands service — ICommandsService is both a type (interface) and value (descriptor)
export { ICommandsService } from "./commands/commands.js";

export type {
  CreateFeedbackTicketInput,
  FeedbackAttachment,
  FeedbackAttachmentKind,
  FeedbackComment,
  FeedbackListQuery,
  FeedbackListResult,
  FeedbackTicketDetail,
  FeedbackTicketFramework,
  FeedbackTicketModule,
  FeedbackTicketSeverity,
  FeedbackTicketStatus,
  FeedbackTicketSummary,
  FeedbackTicketType,
} from "@orvlet/shared";
export { IClientConfigService } from "./client-config/clientConfig.js";
export { IPromptAttachmentTransferService } from "./prompt-attachment-transfer/promptAttachmentTransfer.js";
export { ICollabInboxService } from "./collab-inbox/collabInbox.js";
// Move to runner over a window Host's SSH connection (specs/cloud-runner-sessions.md).
export {
  IRunnerHandoffService,
  RUNNER_HANDOFF_FOLDER_NAME,
  runnerParentPathProblem,
  type RunnerHandoffCopyRequest,
  type RunnerHandoffCopyResult,
  type RunnerHandoffGitMove,
  type RunnerHandoffMoveResult,
  type RunnerMoveBackRequest,
  type RunnerMoveBackResult,
} from "./runner-handoff/runnerHandoff.js";
export type {
  PromptAttachmentStageParams,
  PromptAttachmentStageResult,
  PromptAttachmentTransferPhase,
  PromptAttachmentTransferProgress,
} from "./prompt-attachment-transfer/promptAttachmentTransfer.js";
export { ISettingsSyncService } from "./settings-sync/settingsSync.js";
// Type only: the service itself uses node:fs and must not reach the renderer bundle through this
// browser-safe entry (importing it there threw "process is not defined" at startup).
export type { IBrowserShortcutsService } from "./browser/browserShortcutsService.js";
// Supervised browser sessions (specs/browser-use.md, "Attention supervision (row 1531)"): the
// owner is pure (shared schemas and state machine only), so the desktop host may construct it.
export type {
  BrowserAttentionAdmitted,
  BrowserAttentionCommandTarget,
  BrowserAttentionHeld,
} from "./browser/browserAttentionOwner.js";
export type { ManagedPolicyResult } from "./setting/managedPolicy.js";
// Terminal workbench on the Local Host (specs/terminal-workbench.md).
export { ITerminalWorkbenchService } from "./terminal/terminalWorkbench.js";
// Chat-scoped physical phone control (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706).
export {
  PhoneControlService,
  type PhoneControlGuardCheckInput,
} from "./phone-control/phoneControlService.js";

export type {
  ProjectPurgeItem,
  ProjectPurgePlan,
  ProjectPurgeResult,
  ProjectPurgeTarget,
} from "./project-state-purge/projectStatePurgeTypes.js";

export type { TestCommand, TestIndependenceOutcome } from "./session/testIndependenceRun.js";
export {
  resolveActiveInferenceRoute,
  type ActiveInferenceEngineRoute,
} from "./model-provider/inferenceEngineLifecycleService.js";
export {
  createAccelerationComponentService,
  type AccelerationComponentPort,
  type AccelerationComponentService,
} from "./model-provider/accelerationComponentService.js";
export {
  clearBoundaryOrdinalFromRuns,
  evaluateClearTransferGuard,
  findLatestClearBoundary,
  isExplicitClearBoundaryEntry,
  isRunCancelledBeforeStart,
  isScheduledFreshEntry,
  prepareForkContextAfterClear,
  prepareMergeBackSummaryAfterClear,
  prepareScheduledFreshTurnContext,
  sliceContextAfterClearBoundary,
  type ClearBoundaryMessageEntry,
  type ClearBoundaryRunRecord,
  type ClearBoundarySliceResult,
  type ClearBoundaryWorkspaceRef,
  type ClearGuardedForkContext,
  type ClearGuardedMergeBackResult,
  type ClearTransferGuardDecision,
  type ClearTransferGuardInput,
  type PendingContextTransfer,
  type ResolvedClearBoundary,
} from "./context-transfer/clearLineageBoundary.js";
