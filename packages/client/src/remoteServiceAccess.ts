/* oxlint-disable eslint(max-lines) -- One proxy per Local Host service channel; the accessor is a single public contract and grows with each service. */
import { ProxyChannel, type IChannelClient } from "@orvlet/rpc";
import { createRemoteMediaServices, type RemoteMediaServices } from "./remoteMediaServiceAccess.js";
import { ICouncilChannelService } from "@orvlet/services/council-channel";
import {
  IBroadcastService,
  IClientConfigService,
  ICommandsService,
  ICredentialService,
  IBitwardenVaultService,
  IFileService,
  IFileWatcherService,
  IGitCheckpointService,
  IGitService,
  IEnvironmentService,
  IEvaluationService,
  IModelComparisonService,
  IPullRequestWatchService,
  IServerWorkflowService,
  IRemoteFilesService,
  ILanguageServerService,
  IDebugWorkbenchService,
  ITestExplorerService,
  IWorkspaceTaskService,
  IWorkspaceDependenciesManagedRuntimeService,
  IEditorCompletionService,
  IProjectKnowledgeService,
  IOutputStyleService,
  ILearningService,
  ICareerService,
  IRoleBudgetService,
  IGuardianService,
  ILessonService,
  IFinanceService,
  IEncounterReviewService,
  IContinuingEducationService,
  IKnowledgeService,
  ISecretRequestStoreService,
  IGoogleWorkspaceService,
  ILinearService,
  IIssueService,
  ICodeMapService,
  IPhoneControlService,
  IRepoWikiService,
  ISpecGraphService,
  IPlanStepReviewService,
  IEngineBuildHostService,
  IEncryptedStorageService,
  IRecipeService,
  ITaskLoopService,
  IDotService,
  IProactiveWatcherService,
  IBackgroundSessionSearchService,
  ITerminalHandoffService,
  IAgentLauncherService,
  ITerminalWorkbenchService,
  IReplayService,
  IWalkthroughService,
  IProjectBriefingService,
  IEvidenceGraphService,
  IAttemptService,
  ITaskFanOutService,
  ITeamBoardService,
  IMachineSchedulerService,
  IWorkLedgerService,
  ITeamRoomsService,
  IRoomService,
  IParityLedgerService,
  IHerdService,
  IHerdPaneService,
  ISkillSuggestionService,
  IAgentCustomizationService,
  IMcpBundleService,
  IArtifactService,
  IReviewCommentService,
  ITaskOutputService,
  IInsightsService,
  IAppCliService,
  ISecondLookService,
  IActivityLedgerService,
  IGraphMemoryService,
  INotesService,
  ISetupShareService,
  IPublishingService,
  IPluginBundleService,
  IExternalAgentService,
  IHooksService,
  IMcpSyncService,
  IMemoryService,
  IModelSelectionService,
  IPluginManagementService,
  IPluginsService,
  IPluginSyncService,
  IPromptAttachmentTransferService,
  ICollabInboxService,
  IRunnerHandoffService,
  IProviderProvisioningTargetService,
  IProviderSettingsService,
  ISettingService,
  ISettingsSyncService,
  ISkillsService,
  ISkillSyncService,
  ISubagentsService,
  ISystemService,
  IConfigInheritanceService,
  ITerminalService,
  IUsageStatsService,
  IWindowControllerService,
  IMeetingsService,
  IAccountConnectorsService,
  ICalDavService,
  ILearnedShortcutPanelService,
  IModelGeometryService,
  ITextGeneratorService,
  ITakeoverPanelService,
  IDocumentComparisonService,
  IOrvletAgentService,
  IOrvletSessionService,
  IOrvletTaskService,
  type IServiceAccessor,
} from "@orvlet/services";

/**
 * RemoteServiceAccess — automatically creates a secure service proxy through ChannelClient
 *
 * Add new service getters here.
 */
// The media service proxies (remoteMediaServiceAccess.ts) are merged into the class.
// eslint-disable-next-line typescript/no-unsafe-declaration-merging
export interface RemoteServiceAccess extends RemoteMediaServices {}
// eslint-disable-next-line typescript/no-unsafe-declaration-merging
export class RemoteServiceAccess implements IServiceAccessor {
  readonly fileService: IFileService;
  readonly gitService: IGitService;
  readonly gitCheckpointService: IGitCheckpointService;
  readonly systemService: ISystemService;
  readonly configInheritanceService: IConfigInheritanceService;
  readonly terminalService: ITerminalService;
  readonly settingService: ISettingService;
  readonly credentialService: ICredentialService;
  readonly bitwardenVaultService?: IBitwardenVaultService;
  readonly broadcastService: IBroadcastService;
  readonly orvletTaskService: IOrvletTaskService;
  readonly windowControllerService: IWindowControllerService;
  readonly orvletAgentService: IOrvletAgentService;
  readonly orvletSessionService: IOrvletSessionService;
  readonly fileWatcherService: IFileWatcherService;
  readonly providerSettingsService: IProviderSettingsService;
  readonly modelSelectionService: IModelSelectionService;
  /** Host-only target proxy; not part of IServiceAccessor, it avoids exposing secret write interfaces to the renderer. */
  readonly providerProvisioningTargetService!: IProviderProvisioningTargetService;
  readonly usageStatsService: IUsageStatsService;
  readonly clientConfigService: IClientConfigService;
  readonly skillsService: ISkillsService;
  readonly skillSyncService: ISkillSyncService;
  readonly mcpSyncService: IMcpSyncService;
  readonly pluginSyncService: IPluginSyncService;
  readonly pluginsService: IPluginsService;
  readonly pluginManagementService: IPluginManagementService;
  readonly subagentsService: ISubagentsService;
  readonly commandsService: ICommandsService;
  readonly hooksService: IHooksService;
  readonly environmentService: IEnvironmentService;
  readonly evaluationService: IEvaluationService;
  readonly modelComparisonService: IModelComparisonService;
  readonly meetingsService?: IMeetingsService;
  readonly accountConnectorsService?: IAccountConnectorsService;
  readonly calDavService?: ICalDavService;
  readonly documentComparisonService?: IDocumentComparisonService;
  readonly pullRequestWatchService: IPullRequestWatchService;
  readonly serverWorkflowService: IServerWorkflowService;
  readonly remoteFilesService: IRemoteFilesService;
  /** Editor language servers (specs/lsp.md); served by the Local Host only. */
  readonly languageServerService: ILanguageServerService;
  readonly debugWorkbenchService: IDebugWorkbenchService;
  readonly testExplorerService: ITestExplorerService;
  readonly workspaceTaskService: IWorkspaceTaskService;
  readonly workspaceDependenciesManagedRuntimeService: IWorkspaceDependenciesManagedRuntimeService;
  /** AI completions for the file editor (specs/inline-tab-completion.md); served by the Local Host only. */
  readonly editorCompletionService: IEditorCompletionService;
  readonly projectKnowledgeService: IProjectKnowledgeService;
  readonly outputStyleService: IOutputStyleService;
  readonly learningService: ILearningService;
  readonly careerService: ICareerService;
  readonly roleBudgetService: IRoleBudgetService;
  readonly guardianService: IGuardianService;
  /** Per-action takeover of a browser/computer-use step (specs/takeover-audit.md). */
  readonly takeoverService?: ITakeoverPanelService;
  /** Learned shortcut replay's saved requests (specs/learned-shortcut-replay.md). */
  readonly learnedShortcutService?: ILearnedShortcutPanelService;
  /** Remote GGUF expert geometry before download (specs/model-run-plan.md). */
  readonly modelGeometryService?: IModelGeometryService;
  /** Host-side lightweight text generator verification (specs/text-generators.md). */
  readonly textGeneratorService?: ITextGeneratorService;
  readonly lessonService: ILessonService;
  readonly financeService: IFinanceService;
  readonly encounterReviewService: IEncounterReviewService;
  readonly continuingEducationService: IContinuingEducationService;
  readonly knowledgeService: IKnowledgeService;
  readonly secretRequests: ISecretRequestStoreService;
  readonly googleWorkspaceService: IGoogleWorkspaceService;
  readonly linearService: ILinearService;
  readonly issueService: IIssueService;
  readonly codeMapService: ICodeMapService;
  readonly phoneControlService: IPhoneControlService;
  /** Repository wiki of local projects (specs/repo-wiki.md). */
  readonly repoWikiService: IRepoWikiService;
  readonly specGraphService: ISpecGraphService;
  readonly planStepReviewService: IPlanStepReviewService;
  /** Engine-build runs on the Local Host (specs/agent-built-inference-engines.md). */
  readonly engineBuildHostService: IEngineBuildHostService;
  readonly encryptedStorageService: IEncryptedStorageService;
  readonly recipeService: IRecipeService;
  readonly taskLoopService: ITaskLoopService;
  readonly dotService: IDotService;
  readonly proactiveWatcherService: IProactiveWatcherService;
  readonly backgroundSessionSearchService: IBackgroundSessionSearchService;
  readonly terminalHandoffService: ITerminalHandoffService;
  readonly agentLauncherService: IAgentLauncherService;
  readonly terminalWorkbenchService: ITerminalWorkbenchService;
  readonly replayService: IReplayService;
  readonly walkthroughService: IWalkthroughService;
  /** Catch me up briefings (specs/project-briefing.md). */
  readonly projectBriefingService: IProjectBriefingService;
  readonly evidenceGraphService: IEvidenceGraphService;
  readonly attemptService: IAttemptService;
  /** One ordinary task per selected model from the new-task composer (specs/task-fan-out-row3141.md). */
  readonly taskFanOutService: ITaskFanOutService;
  /** Team boards of the Local Host projects (specs/agent-teams.md). */
  readonly teamBoardService: ITeamBoardService;
  /** The Local Host's machine-aware job queue (specs/machine-scheduler.md). */
  readonly machineSchedulerService: IMachineSchedulerService;
  /** Acceptance-tracked work ledgers of the Local Host's projects (specs/work-ledger.md). */
  readonly workLedgerService: IWorkLedgerService;
  readonly teamRoomsService: ITeamRoomsService;
  /** Rooms: conversations between models (specs/model-rooms.md); Local Host only. */
  readonly roomService: IRoomService;
  /** Project Parity Ledger service (specs/project-parity-ledger.md); Local Host only. */
  readonly parityLedgerService: IParityLedgerService;
  /** herdr agents and Orvlet's own terminal agents (specs/herdr-integration.md). */
  readonly herdService: IHerdService;
  readonly herdPaneService: IHerdPaneService;
  readonly skillSuggestionService: ISkillSuggestionService;
  readonly agentCustomizationService: IAgentCustomizationService;
  readonly mcpBundleService: IMcpBundleService;
  readonly artifactService: IArtifactService;
  readonly reviewCommentService: IReviewCommentService;
  readonly taskOutputService: ITaskOutputService;
  readonly insightsService: IInsightsService;
  readonly appCliService: IAppCliService;
  readonly secondLookService: ISecondLookService;
  readonly activityLedgerService: IActivityLedgerService;
  readonly graphMemoryService: IGraphMemoryService;
  readonly notesService: INotesService;
  readonly setupShareService: ISetupShareService;
  readonly publishingService: IPublishingService;
  readonly pluginBundleService: IPluginBundleService;
  readonly externalAgentService: IExternalAgentService;
  readonly memoryService: IMemoryService;
  readonly settingsSyncService: ISettingsSyncService;
  readonly promptAttachmentTransferService: IPromptAttachmentTransferService;
  readonly collabInboxService?: ICollabInboxService;
  /**
   * Move to runner; served only on a window Host's SSH connection (specs/cloud-runner-sessions.md).
   * This proxy exists on every scope; only the renderer's SSH remote workspace session services keep it.
   */
  readonly runnerHandoffService: IRunnerHandoffService;
  /**
   * Workbench Council runtime channel (specs/council-r7-seat2-live-desktop-wiring.md). Served by the Local Host;
   * older Hosts have no such channel, calls fail closed and the header slot stays hidden.
   */
  readonly councilChannelService: ICouncilChannelService;

  constructor(channelClient: IChannelClient) {
    const proxy = <T extends object>(descriptor: { channelName: string }) => ProxyChannel.toService<T>(channelClient.getChannel(descriptor.channelName));
    this.fileService = ProxyChannel.toService<IFileService>(
      channelClient.getChannel(IFileService.channelName),
    );
    this.gitService = ProxyChannel.toService<IGitService>(
      channelClient.getChannel(IGitService.channelName),
    );
    this.gitCheckpointService = ProxyChannel.toService<IGitCheckpointService>(
      channelClient.getChannel(IGitCheckpointService.channelName),
    );
    this.systemService = ProxyChannel.toService<ISystemService>(
      channelClient.getChannel(ISystemService.channelName),
    );
    this.configInheritanceService = ProxyChannel.toService<IConfigInheritanceService>(
      channelClient.getChannel(IConfigInheritanceService.channelName),
    );
    this.terminalService = ProxyChannel.toService<ITerminalService>(
      channelClient.getChannel(ITerminalService.channelName),
    );
    this.settingService = ProxyChannel.toService<ISettingService>(
      channelClient.getChannel(ISettingService.channelName),
    );
    this.credentialService = ProxyChannel.toService<ICredentialService>(
      channelClient.getChannel(ICredentialService.channelName),
    );
    this.bitwardenVaultService = ProxyChannel.toService<IBitwardenVaultService>(
      channelClient.getChannel(IBitwardenVaultService.channelName),
    );
    this.broadcastService = ProxyChannel.toService<IBroadcastService>(
      channelClient.getChannel(IBroadcastService.channelName),
    );
    this.orvletTaskService = ProxyChannel.toService<IOrvletTaskService>(
      channelClient.getChannel(IOrvletTaskService.channelName),
    );
    this.windowControllerService = ProxyChannel.toService<IWindowControllerService>(
      channelClient.getChannel(IWindowControllerService.channelName),
    );
    this.orvletAgentService = ProxyChannel.toService<IOrvletAgentService>(
      channelClient.getChannel(IOrvletAgentService.channelName),
    );
    this.orvletSessionService = ProxyChannel.toService<IOrvletSessionService>(
      channelClient.getChannel(IOrvletSessionService.channelName),
    );
    this.fileWatcherService = ProxyChannel.toService<IFileWatcherService>(
      channelClient.getChannel(IFileWatcherService.channelName),
    );
    this.providerSettingsService = ProxyChannel.toService<IProviderSettingsService>(
      channelClient.getChannel(IProviderSettingsService.channelName),
    );
    this.modelSelectionService = ProxyChannel.toService<IModelSelectionService>(
      channelClient.getChannel(IModelSelectionService.channelName),
    );
    Object.defineProperty(this, "providerProvisioningTargetService", {
      value: ProxyChannel.toService<IProviderProvisioningTargetService>(
        channelClient.getChannel(IProviderProvisioningTargetService.channelName),
      ),
      enumerable: false,
    });
    this.usageStatsService = ProxyChannel.toService<IUsageStatsService>(
      channelClient.getChannel(IUsageStatsService.channelName),
    );
    this.clientConfigService = ProxyChannel.toService<IClientConfigService>(
      channelClient.getChannel(IClientConfigService.channelName),
    );
    this.skillsService = ProxyChannel.toService<ISkillsService>(
      channelClient.getChannel(ISkillsService.channelName),
    );
    this.skillSyncService = ProxyChannel.toService<ISkillSyncService>(
      channelClient.getChannel(ISkillSyncService.channelName),
    );
    this.mcpSyncService = ProxyChannel.toService<IMcpSyncService>(
      channelClient.getChannel(IMcpSyncService.channelName),
    );
    this.pluginSyncService = ProxyChannel.toService<IPluginSyncService>(
      channelClient.getChannel(IPluginSyncService.channelName),
    );
    this.pluginsService = ProxyChannel.toService<IPluginsService>(
      channelClient.getChannel(IPluginsService.channelName),
    );
    this.pluginManagementService = ProxyChannel.toService<IPluginManagementService>(
      channelClient.getChannel(IPluginManagementService.channelName),
    );
    this.subagentsService = ProxyChannel.toService<ISubagentsService>(
      channelClient.getChannel(ISubagentsService.channelName),
    );
    this.commandsService = ProxyChannel.toService<ICommandsService>(
      channelClient.getChannel(ICommandsService.channelName),
    );
    this.hooksService = ProxyChannel.toService<IHooksService>(
      channelClient.getChannel(IHooksService.channelName),
    );
    this.environmentService = ProxyChannel.toService<IEnvironmentService>(
      channelClient.getChannel(IEnvironmentService.channelName),
    );
    this.workspaceDependenciesManagedRuntimeService =
      ProxyChannel.toService<IWorkspaceDependenciesManagedRuntimeService>(
        channelClient.getChannel(IWorkspaceDependenciesManagedRuntimeService.channelName),
      );
    this.evaluationService = ProxyChannel.toService<IEvaluationService>(
      channelClient.getChannel(IEvaluationService.channelName),
    );
    this.modelComparisonService = ProxyChannel.toService<IModelComparisonService>(
      channelClient.getChannel(IModelComparisonService.channelName),
    );
    this.meetingsService = ProxyChannel.toService<IMeetingsService>(channelClient.getChannel(IMeetingsService.channelName));
    this.accountConnectorsService = ProxyChannel.toService<IAccountConnectorsService>(
      channelClient.getChannel(IAccountConnectorsService.channelName),
    );
    this.calDavService = ProxyChannel.toService<ICalDavService>(
      channelClient.getChannel(ICalDavService.channelName),
    );
    this.documentComparisonService = ProxyChannel.toService<IDocumentComparisonService>(
      channelClient.getChannel(IDocumentComparisonService.channelName),
    );
    this.pullRequestWatchService = ProxyChannel.toService<IPullRequestWatchService>(
      channelClient.getChannel(IPullRequestWatchService.channelName),
    );
    this.serverWorkflowService = ProxyChannel.toService<IServerWorkflowService>(
      channelClient.getChannel(IServerWorkflowService.channelName),
    );
    this.remoteFilesService = ProxyChannel.toService<IRemoteFilesService>(
      channelClient.getChannel(IRemoteFilesService.channelName),
    );
    this.languageServerService = ProxyChannel.toService<ILanguageServerService>(
      channelClient.getChannel(ILanguageServerService.channelName),
    );
    this.debugWorkbenchService = ProxyChannel.toService<IDebugWorkbenchService>(
      channelClient.getChannel(IDebugWorkbenchService.channelName),
    );
    this.testExplorerService = ProxyChannel.toService<ITestExplorerService>(
      channelClient.getChannel(ITestExplorerService.channelName),
    );
    this.workspaceTaskService = ProxyChannel.toService<IWorkspaceTaskService>(
      channelClient.getChannel(IWorkspaceTaskService.channelName),
    );
    this.editorCompletionService = ProxyChannel.toService<IEditorCompletionService>(
      channelClient.getChannel(IEditorCompletionService.channelName),
    );
    this.projectKnowledgeService = ProxyChannel.toService<IProjectKnowledgeService>(
      channelClient.getChannel(IProjectKnowledgeService.channelName),
    );
    this.outputStyleService = ProxyChannel.toService<IOutputStyleService>(
      channelClient.getChannel(IOutputStyleService.channelName),
    );
    this.learningService = ProxyChannel.toService<ILearningService>(
      channelClient.getChannel(ILearningService.channelName),
    );
    this.careerService = ProxyChannel.toService<ICareerService>(
      channelClient.getChannel(ICareerService.channelName),
    );
    this.roleBudgetService = ProxyChannel.toService<IRoleBudgetService>(
      channelClient.getChannel(IRoleBudgetService.channelName),
    );
    this.guardianService = ProxyChannel.toService<IGuardianService>(
      channelClient.getChannel(IGuardianService.channelName),
    );
    this.takeoverService = proxy<ITakeoverPanelService>(ITakeoverPanelService);
    this.learnedShortcutService = proxy<ILearnedShortcutPanelService>(ILearnedShortcutPanelService);
    this.modelGeometryService = proxy<IModelGeometryService>(IModelGeometryService);
    this.textGeneratorService = proxy<ITextGeneratorService>(ITextGeneratorService);
    this.lessonService = ProxyChannel.toService<ILessonService>(
      channelClient.getChannel(ILessonService.channelName),
    );
    this.financeService = ProxyChannel.toService<IFinanceService>(channelClient.getChannel(IFinanceService.channelName));
    this.encounterReviewService = ProxyChannel.toService<IEncounterReviewService>(
      channelClient.getChannel(IEncounterReviewService.channelName),
    );
    this.continuingEducationService = ProxyChannel.toService<IContinuingEducationService>(
      channelClient.getChannel(IContinuingEducationService.channelName),
    );
    this.knowledgeService = ProxyChannel.toService<IKnowledgeService>(
      channelClient.getChannel(IKnowledgeService.channelName),
    );
    this.secretRequests = ProxyChannel.toService<ISecretRequestStoreService>(
      channelClient.getChannel(ISecretRequestStoreService.channelName),
    );
    this.googleWorkspaceService = ProxyChannel.toService<IGoogleWorkspaceService>(
      channelClient.getChannel(IGoogleWorkspaceService.channelName),
    );
    this.linearService = ProxyChannel.toService<ILinearService>(channelClient.getChannel(ILinearService.channelName));
    this.issueService = ProxyChannel.toService<IIssueService>(channelClient.getChannel(IIssueService.channelName));
    this.codeMapService = ProxyChannel.toService<ICodeMapService>(
      channelClient.getChannel(ICodeMapService.channelName),
    );
    this.phoneControlService = proxy<IPhoneControlService>(IPhoneControlService);
    this.repoWikiService = proxy<IRepoWikiService>(IRepoWikiService);
    this.specGraphService = proxy<ISpecGraphService>(ISpecGraphService);
    this.planStepReviewService = proxy<IPlanStepReviewService>(IPlanStepReviewService);
    this.engineBuildHostService = proxy<IEngineBuildHostService>(IEngineBuildHostService);
    Object.assign(this, createRemoteMediaServices(channelClient));
    this.encryptedStorageService = ProxyChannel.toService<IEncryptedStorageService>(
      channelClient.getChannel(IEncryptedStorageService.channelName),
    );
    this.recipeService = ProxyChannel.toService<IRecipeService>(
      channelClient.getChannel(IRecipeService.channelName),
    );
    this.taskLoopService = ProxyChannel.toService<ITaskLoopService>(
      channelClient.getChannel(ITaskLoopService.channelName),
    );
    this.dotService = ProxyChannel.toService<IDotService>(
      channelClient.getChannel(IDotService.channelName),
    );
    this.proactiveWatcherService = proxy<IProactiveWatcherService>(IProactiveWatcherService);
    this.backgroundSessionSearchService = proxy<IBackgroundSessionSearchService>(
      IBackgroundSessionSearchService,
    );
    this.terminalWorkbenchService = ProxyChannel.toService<ITerminalWorkbenchService>(
      channelClient.getChannel(ITerminalWorkbenchService.channelName),
    );
    this.terminalHandoffService = ProxyChannel.toService<ITerminalHandoffService>(
      channelClient.getChannel(ITerminalHandoffService.channelName),
    );
    this.agentLauncherService = ProxyChannel.toService<IAgentLauncherService>(
      channelClient.getChannel(IAgentLauncherService.channelName),
    );
    this.replayService = proxy<IReplayService>(IReplayService);
    this.walkthroughService = proxy<IWalkthroughService>(IWalkthroughService);
    this.projectBriefingService = proxy<IProjectBriefingService>(IProjectBriefingService);
    this.evidenceGraphService = proxy<IEvidenceGraphService>(IEvidenceGraphService);
    this.attemptService = proxy<IAttemptService>(IAttemptService);
    this.taskFanOutService = proxy<ITaskFanOutService>(ITaskFanOutService);
    this.teamBoardService = proxy<ITeamBoardService>(ITeamBoardService);
    this.machineSchedulerService = proxy<IMachineSchedulerService>(IMachineSchedulerService);
    this.workLedgerService = proxy<IWorkLedgerService>(IWorkLedgerService);
    this.teamRoomsService = proxy<ITeamRoomsService>(ITeamRoomsService);
    this.roomService = ProxyChannel.toService<IRoomService>(
      channelClient.getChannel(IRoomService.channelName),
    );
    this.parityLedgerService = ProxyChannel.toService<IParityLedgerService>(
      channelClient.getChannel(IParityLedgerService.channelName),
    );
    this.herdService = ProxyChannel.toService<IHerdService>(
      channelClient.getChannel(IHerdService.channelName),
    );
    this.herdPaneService = ProxyChannel.toService<IHerdPaneService>(
      channelClient.getChannel(IHerdPaneService.channelName),
    );
    this.skillSuggestionService = ProxyChannel.toService<ISkillSuggestionService>(
      channelClient.getChannel(ISkillSuggestionService.channelName),
    );
    this.agentCustomizationService = ProxyChannel.toService<IAgentCustomizationService>(
      channelClient.getChannel(IAgentCustomizationService.channelName),
    );
    this.mcpBundleService = ProxyChannel.toService<IMcpBundleService>(
      channelClient.getChannel(IMcpBundleService.channelName),
    );
    this.artifactService = ProxyChannel.toService<IArtifactService>(
      channelClient.getChannel(IArtifactService.channelName),
    );
    this.reviewCommentService = ProxyChannel.toService<IReviewCommentService>(
      channelClient.getChannel(IReviewCommentService.channelName),
    );
    this.appCliService = ProxyChannel.toService<IAppCliService>(channelClient.getChannel(IAppCliService.channelName));
    this.insightsService = ProxyChannel.toService<IInsightsService>(channelClient.getChannel(IInsightsService.channelName));
    this.notesService = ProxyChannel.toService<INotesService>(channelClient.getChannel(INotesService.channelName));
    this.activityLedgerService = ProxyChannel.toService<IActivityLedgerService>(channelClient.getChannel(IActivityLedgerService.channelName));
    this.graphMemoryService = ProxyChannel.toService<IGraphMemoryService>(channelClient.getChannel(IGraphMemoryService.channelName));
    this.secondLookService = ProxyChannel.toService<ISecondLookService>(channelClient.getChannel(ISecondLookService.channelName));
    this.setupShareService = ProxyChannel.toService<ISetupShareService>(channelClient.getChannel(ISetupShareService.channelName));
    this.taskOutputService = ProxyChannel.toService<ITaskOutputService>(
      channelClient.getChannel(ITaskOutputService.channelName),
    );
    this.publishingService = ProxyChannel.toService<IPublishingService>(
      channelClient.getChannel(IPublishingService.channelName),
    );
    this.pluginBundleService = ProxyChannel.toService<IPluginBundleService>(
      channelClient.getChannel(IPluginBundleService.channelName),
    );
    this.externalAgentService = ProxyChannel.toService<IExternalAgentService>(
      channelClient.getChannel(IExternalAgentService.channelName),
    );
    this.memoryService = ProxyChannel.toService<IMemoryService>(
      channelClient.getChannel(IMemoryService.channelName),
    );
    this.settingsSyncService = ProxyChannel.toService<ISettingsSyncService>(
      channelClient.getChannel(ISettingsSyncService.channelName),
    );
    this.promptAttachmentTransferService = ProxyChannel.toService<IPromptAttachmentTransferService>(
      channelClient.getChannel(IPromptAttachmentTransferService.channelName),
    );
    // Older Hosts have no such channel; the call fails closed and the owner panel stays hidden.
    this.collabInboxService = ProxyChannel.toService<ICollabInboxService>(
      channelClient.getChannel(ICollabInboxService.channelName),
    );
    this.runnerHandoffService = ProxyChannel.toService<IRunnerHandoffService>(
      channelClient.getChannel(IRunnerHandoffService.channelName),
    );
    this.councilChannelService = ProxyChannel.toService<ICouncilChannelService>(
      channelClient.getChannel(ICouncilChannelService.channelName),
    );
  }
}
