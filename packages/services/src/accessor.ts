import type { IBroadcastService } from "./broadcast/broadcast.js";
import type { IClientConfigService } from "./client-config/clientConfig.js";
import type { ICommandsService } from "./commands/commands.js";
import type { ICredentialService } from "./credential/credential.js";
import type { IBitwardenVaultService } from "./credential/bitwardenVaultContract.js";
import type { IFileService } from "./file/file.js";
import type { IFileWatcherService } from "./fileWatcher/fileWatcher.js";
import type { IGitService } from "./git/git.js";
import type { IGitCheckpointService } from "./git/gitCheckpoint.js";
import type { IEnvironmentService } from "./environments/environment.js";
import type { IEvaluationService } from "./evaluations/evaluation.js";
import type { IModelComparisonService } from "./model-comparisons/modelComparison.js";
import type { IMeetingsService } from "./meetings/meetings.js";
import type { IDocumentComparisonService } from "./document-comparison/documentComparison.js";
import type { IServerWorkflowService } from "./server-workflows/contract.js";
import type { IPullRequestWatchService } from "./pull-request-watch/pullRequestWatch.js";
import type { IRemoteFilesService } from "./remote-files/remoteFiles.js";
import type { IAccountConnectorsService } from "./account-connectors/accountConnectors.js";
import type { ICalDavService } from "./caldav/caldav.js";
import type { ILanguageServerService } from "./language-servers/languageServers.js";
import type { IDebugWorkbenchService, ITestExplorerService, IWorkspaceTaskService } from "./debug-workbench/debugWorkbench.js";
import type { IEditorCompletionService } from "./editor-completions/editorCompletions.js";
import type { IProjectKnowledgeService } from "./project-knowledge/projectKnowledge.js";
import type { IOutputStyleService } from "./output-styles/outputStyles.js";
import type { ILearningService } from "./learning/learning.js";
import type { IGoogleWorkspaceService } from "./google-workspace/googleWorkspace.js";
import type { ILinearService } from "./linear/linear.js";
import type { IIssueService } from "./issues/issues.js";
import type { ICareerService } from "./career/career.js";
import type { IRoleBudgetService } from "./role-budget/roleBudget.js";
import type { IGuardianService } from "./guardian/guardian.js";
import type { ITakeoverPanelService } from "./takeover/takeoverService.js";
import type { ILearnedShortcutPanelService } from "./shortcuts/learnedShortcutPanelService.js";
import type { IModelGeometryService } from "./model-geometry/modelGeometryService.js";
import type { ITextGeneratorService } from "./text-generation/textGeneratorService.js";
import type { ILessonService } from "./lessons/lessons.js";
import type { IFinanceService } from "./finance/finance.js";
import type { IEncounterReviewService } from "./encounter-review/encounterReview.js";
import type { IContinuingEducationService } from "./continuing-education/continuingEducation.js";
import type { IKnowledgeService } from "./knowledge/knowledge.js";
import type { ISecretRequestStoreService } from "./credential/secretRequestStoreContract.js";
import type { ICodeMapService } from "./code-map/codeMap.js";
import type { IPhoneControlService } from "./phone-control/phoneControl.js";
import type { IRepoWikiService } from "./repo-wiki/repoWiki.js";
import type { ISpecGraphService } from "./spec-graph/specGraph.js";
import type { IPlanStepReviewService } from "./plan-step-review/planStepReview.js";
import type { IMediaCreationService } from "./media-creation/mediaCreation.js";
import type { IMediaFinishingService } from "./media-finishing/finishing.js";
import type { IVideoProjectService } from "./video-projects/videoProjects.js";
import type { IVideoStoryboardService } from "./video-storyboards/videoStoryboards.js";
import type { IEncryptedStorageService } from "./encryptedStorage/encryptedStorage.js";
import type { IRecipeService } from "./recipes/recipes.js";
import type { IBrowserShortcutsService } from "./browser/browserShortcutsService.js";
import type { ITaskLoopService } from "./taskLoops/taskLoops.js";
import type { IDotService } from "./dots/dots.js";
import type { IProactiveWatcherService } from "./proactive-watcher/proactiveWatcher.js";
import type { IBackgroundSessionSearchService } from "./background-sessions/backgroundSessionSearch.js";
import type { ITerminalHandoffService } from "./terminalHandoff/terminalHandoff.js";
import type { IAgentLauncherService } from "./agent-launchers/agentLaunchers.js";
import type { ITerminalWorkbenchService } from "./terminal/terminalWorkbench.js";
import type { IReplayService } from "./replay/replay.js";
import type { IWalkthroughService } from "./walkthrough/walkthrough.js";
import type { IProjectBriefingService } from "./project-briefing/projectBriefing.js";
import type { IEvidenceGraphService } from "./evidence-graph/evidenceGraph.js";
import type { IAttemptService } from "./attempts/attempts.js";
import type { ITaskFanOutService } from "./task-fan-out/taskFanOut.js";
import type { ITeamBoardService } from "./team/teamBoard.js";
import type { IMachineSchedulerService } from "./machine-scheduler/machineScheduler.js";
import type { IWorkLedgerService } from "./work-ledger/workLedger.js";
import type { ITeamRoomsService } from "./team/teamRooms.js";
import type { IRoomService } from "./rooms/contract.js";
import type { IParityLedgerService } from "./parity-ledger/contract.js";
import type { IEngineBuildHostService } from "./engine-builds/hostContract.js";
import type { IHerdPaneService, IHerdService } from "./herd/contract.js";
import type { ISkillSuggestionService } from "./skill-suggestions/skillSuggestions.js";
import type { IAgentCustomizationService } from "./agent-customization/agentCustomization.js";
import type { IHooksService } from "./hooks/hooks.js";
import type { IMcpSyncService } from "./mcp-sync/mcpSync.js";
import type { IMcpBundleService } from "./mcp-bundles/mcpBundle.js";
import type { IArtifactService } from "./artifacts/artifact.js";
import type { IReviewCommentService } from "./reviewComments/reviewComments.js";
import type { ITaskOutputService } from "./task-outputs/taskOutputs.js";
import type { IInsightsService } from "./insights/insightsService.js";
import type { INotesService } from "./notes/notesContract.js";
import type { IActivityLedgerService } from "./activity-ledger/activityLedgerContract.js";
import type { IGraphMemoryService } from "./graph-memory/graphMemoryContract.js";
import type { IAppCliService } from "./app-cli/appCliContract.js";
import type { ISecondLookService } from "./second-look/secondLookService.js";
import type { ISetupShareService } from "./setup-share/setupShareService.js";
import type { IPublishingService } from "./publishing/publishing.js";
import type { IPluginBundleService } from "./plugin-bundles/pluginBundles.js";
import type { IExternalAgentService } from "./external-agents/externalAgents.js";
import type { IMediaPreviewService } from "./media-preview/mediaPreview.js";
import type { IMemoryService } from "./memory/memory.js";
import type {
  IModelSelectionService,
  IProviderSettingsService,
} from "./model-provider/providerFacadeServices.js";
import type { IPluginSyncService } from "./plugin-sync/pluginSync.js";
import type { IPluginManagementService } from "./plugins/pluginManagement.js";
import type { IPluginsService } from "./plugins/plugins.js";
import type { IPromptAttachmentTransferService } from "./prompt-attachment-transfer/promptAttachmentTransfer.js";
import type { ICollabInboxService } from "./collab-inbox/collabInbox.js";
import type { IRunnerHandoffService } from "./runner-handoff/runnerHandoff.js";
import type { IOrvletTaskService } from "./session/orvletTaskService.js";
import type { ISettingService } from "./setting/setting.js";
import type { ISettingsSyncService } from "./settings-sync/settingsSync.js";
import type { ISkillSyncService } from "./skill-sync/skillSync.js";
import type { ISkillsService } from "./skills/skills.js";
import type { ISubagentsService } from "./subagents/subagents.js";
import type { ISystemService } from "./system/system.js";
import type { IConfigInheritanceService } from "./config-inheritance/configInheritance.js";
import type { ITerminalService } from "./terminal/terminal.js";
import type { IUsageStatsService } from "./usage-stats/usageStats.js";
import type { IWindowControllerService } from "./window-controller/windowController.js";
import type { IOrvletAgentService } from "./orvlet-agent/orvletAgent.js";
import type { IOrvletSessionService } from "./orvlet-session/orvletSession.js";
import type { IWorkspaceDependenciesManagedRuntimeService } from "./workspace-dependencies/contract.js";

/** Unified consumer service interface for the UI. */
export interface IServiceAccessor {
  readonly fileService: IFileService;
  readonly mediaPreviewService?: IMediaPreviewService;
  readonly gitService: IGitService;
  readonly gitCheckpointService: IGitCheckpointService;
  readonly systemService: ISystemService;
  /** Optional: Hosts from before config inheritance (specs/config-inheritance.md) lack it. */
  readonly configInheritanceService?: IConfigInheritanceService;
  readonly terminalService: ITerminalService;
  readonly settingService: ISettingService;
  readonly credentialService: ICredentialService;
  /** Local Host: the Bitwarden vault references and the memory-only session (row 3241). */
  readonly bitwardenVaultService?: IBitwardenVaultService;
  readonly broadcastService: IBroadcastService;
  readonly orvletTaskService: IOrvletTaskService;
  /** Legacy window host; cannot be provided for old server wire or test double. */
  readonly windowControllerService?: IWindowControllerService;
  readonly orvletAgentService: IOrvletAgentService;
  readonly orvletSessionService: IOrvletSessionService;
  readonly fileWatcherService: IFileWatcherService;
  /** Current environment's provider configuration and settings view. */
  readonly providerSettingsService: IProviderSettingsService;
  /** View of the only model choice published by the current environment registry. */
  readonly modelSelectionService: IModelSelectionService;
  readonly usageStatsService: IUsageStatsService;
  readonly clientConfigService: IClientConfigService;
  /** Work Management (Independent Service Area) */
  readonly skillsService: ISkillsService;
  readonly skillSyncService: ISkillSyncService;
  readonly mcpSyncService: IMcpSyncService;
  /** MCP Bundle install on the Local Host (specs/mcp-bundles.md); absent on hosts without it. */
  readonly mcpBundleService?: IMcpBundleService;
  /** Artifact versions on the host that owns the workspace (specs/artifacts.md); absent on older hosts. */
  readonly artifactService?: IArtifactService;
  /** Review comments on the host that owns the workspace (specs/review-feedback.md); absent on older hosts. */
  readonly reviewCommentService?: IReviewCommentService;
  /** Task outputs on the host that owns the workspace (specs/present-deliverables.md); absent on older hosts. */
  readonly taskOutputService?: ITaskOutputService;
  /** Local Host: the insights report of a local project (specs/task-history-insights.md). */
  readonly insightsService?: IInsightsService;
  /** Agent-native CLI generation for a local project (specs/app-cli-generation.md); absent on remote and older hosts. */
  readonly appCliService?: IAppCliService;
  /** Local Host: opt-in Second look notes of local projects (specs/second-look.md). */
  readonly secondLookService?: ISecondLookService;
  /** Local Host: the activity ledger of agent actions (specs/activity-ledger.md). */
  readonly activityLedgerService?: IActivityLedgerService;
  /** Local Host: the typed project graph with provenance on every fact (specs/graph-memory.md, row 2958). */
  readonly graphMemoryService?: IGraphMemoryService;
  /** Local Host: notes with pages and subpages (specs/notes-pages.md). */
  readonly notesService?: INotesService;
  /** Local Host: Share my setup export and shared-rule review (specs/share-my-setup.md). */
  readonly setupShareService?: ISetupShareService;
  /** Publishing to user-owned destinations on the Local Host (specs/publishing.md); absent on older hosts. */
  readonly publishingService?: IPublishingService;
  /** Signed plugin bundles on the Local Host (specs/plugin-bundles.md); absent on older hosts. */
  readonly pluginBundleService?: IPluginBundleService;
  /** External ACP agents on the host that runs the workspace (specs/external-agents.md); absent on older hosts. */
  readonly externalAgentService?: IExternalAgentService;
  readonly pluginSyncService: IPluginSyncService;
  readonly pluginsService: IPluginsService;
  /** Page plugins management setup (the UI no longer touches the plugins/* faces of orvletAgentService). */
  readonly pluginManagementService: IPluginManagementService;
  readonly subagentsService: ISubagentsService;
  readonly commandsService: ICommandsService;
  readonly hooksService: IHooksService;
  /** Local Host project environments and dev servers; absent on hosts that do not provide them. */
  readonly environmentService?: IEnvironmentService;
  /** Local Host evaluations (specs/evaluations.md); absent on hosts without them. */
  readonly evaluationService?: IEvaluationService;
  /** Model comparisons and the blind arena (specs/model-comparisons.md); absent on hosts without them. */
  readonly modelComparisonService?: IModelComparisonService;
  /** Document comparison runs on the Host that owns the selected workspace. */
  readonly meetingsService?: IMeetingsService;
  /** Account connectors on the Local Host (specs/account-connectors.md); absent on remote hosts. */
  readonly documentComparisonService?: IDocumentComparisonService;
  /** Local Host pull request watch (specs/pull-request-watch.md); absent on remote hosts. */
  readonly pullRequestWatchService?: IPullRequestWatchService;
  readonly serverWorkflowService?: IServerWorkflowService;
  /** Local Host Remote Files (specs/remote-files.md); absent on remote hosts. */
  readonly remoteFilesService?: IRemoteFilesService;
  /** Local Host account connectors: the user's own mail, Slack and Google accounts (specs/account-connectors.md). */
  readonly accountConnectorsService?: IAccountConnectorsService;
  /** Local Host CalDAV calendar accounts (specs/caldav-calendar-accounts.md, row 3239). */
  readonly calDavService?: ICalDavService;
  /** Editor language servers (Local Host only; specs/lsp.md). */
  readonly languageServerService?: ILanguageServerService;
  /** The user's Run and Debug sessions and breakpoints (Local Host only; specs/debug-workbench.md). */
  readonly debugWorkbenchService?: IDebugWorkbenchService;
  /** Test discovery and real test runs (Local Host only; specs/test-explorer.md). */
  readonly testExplorerService?: ITestExplorerService;
  /** Workspace tasks and pipelines (Local Host only; specs/workspace-tasks.md). */
  readonly workspaceTaskService?: IWorkspaceTaskService;
  /** Pinned Node.js and Python installs for this owning Host; absent on older Hosts. */
  readonly workspaceDependenciesManagedRuntimeService?: IWorkspaceDependenciesManagedRuntimeService;
  /** AI completions for the file editor (Local Host only; specs/inline-tab-completion.md). */
  readonly editorCompletionService?: IEditorCompletionService;
  /** Local Host project instructions and pinned knowledge (specs/project-knowledge.md). */
  readonly projectKnowledgeService?: IProjectKnowledgeService;
  /** Local Host output styles and per-task choices (specs/personalization.md). */
  readonly outputStyleService?: IOutputStyleService;
  /** Local Host learner calibration, flashcard decks and learning plans (specs/guided-study.md). */
  readonly learningService?: ILearningService;
  /** Local Host career workspaces and human-reviewed candidate evidence (specs/career-evidence.md). */
  readonly careerService?: ICareerService;
  /** Local Host roles and hierarchical run budgets (specs/role-budget-administration.md). */
  readonly roleBudgetService?: IRoleBudgetService;
  /** Local Host guardian link and learner policy (specs/guardian-learner-profiles.md). */
  readonly guardianService?: IGuardianService;
  /** Per-action takeover of a browser/computer-use step and its replayable audit (specs/takeover-audit.md). */
  readonly takeoverService?: ITakeoverPanelService;
  /** Learned shortcut replay: recorded requests of a local project (specs/learned-shortcut-replay.md). */
  readonly learnedShortcutService?: ILearnedShortcutPanelService;
  /** Remote GGUF header geometry before download (specs/model-run-plan.md, row 2760). */
  readonly modelGeometryService?: IModelGeometryService;
  /** Host-side lightweight text generator live verification (specs/text-generators.md). */
  readonly textGeneratorService?: ITextGeneratorService;
  /** Local Host lessons, rosters and scoped progress (specs/lesson-sessions.md). */
  readonly lessonService?: ILessonService;
  /** Local Host private read-only financial workspace (specs/personal-finance-workspace.md). */
  readonly financeService?: IFinanceService;
  /** Local Host read-only FHIR connectors and advisory encounter reviews (specs/encounter-review.md). */
  readonly encounterReviewService?: IEncounterReviewService;
  /** Local Host continuing-education records and provider handoff (specs/continuing-education-records.md). */
  readonly continuingEducationService?: IContinuingEducationService;
  /** Local Host Google Docs and Slides export connection (specs/google-docs-slides-export.md). */
  readonly googleWorkspaceService?: IGoogleWorkspaceService;
  /** Local Host Linear issues, key custody and status comments (specs/linear-issue-tasks.md); absent on older hosts. */
  readonly linearService?: ILinearService;
  /** Local Host Unified Multi-Tracker Issues Hub & bidirectional thread↔issue links (specs/unified-issues-hub.md). */
  readonly issueService?: IIssueService;
  /** Local Host knowledge collections (specs/knowledge-collections.md). */
  readonly knowledgeService?: IKnowledgeService;
  /** Agent-requested secret store (row 3127, specs/agent-secret-requests.md): store-only, never reads a value back. */
  readonly secretRequests?: ISecretRequestStoreService;
  /** Local Host code map of local projects (specs/code-map.md). */
  readonly codeMapService?: ICodeMapService;
  /** Chat-scoped phone control (row 1706); only the desktop Local Host. */
  readonly phoneControlService?: IPhoneControlService;
  /** Local Host repository wiki of local projects (specs/repo-wiki.md); absent on older hosts. */
  readonly repoWikiService?: IRepoWikiService;
  /** Local Host spec graph of local projects (specs/spec-graph.md); absent on older hosts. */
  readonly specGraphService?: ISpecGraphService;
  /** Local Host plan-step reviews of local projects (specs/plan-step-review.md); absent on older hosts. */
  readonly planStepReviewService?: IPlanStepReviewService;
  /** Local Host engine-build runs (specs/agent-built-inference-engines.md); absent on older hosts. */
  readonly engineBuildHostService?: IEngineBuildHostService;
  /** Local Host media creation jobs of local projects (specs/media-creation-jobs.md). */
  readonly mediaCreationService?: IMediaCreationService;
  /** Local Host media finishing of local project files (specs/media-finishing.md). */
  readonly mediaFinishingService?: IMediaFinishingService;
  /** Local Host multi-shot video projects of local projects (specs/video-creation.md). */
  readonly videoProjectService?: IVideoProjectService;
  /** Local Host video storyboards with last-frame continuity and clip join (specs/video-storyboards-row2643.md). */
  readonly videoStoryboardService?: IVideoStoryboardService;
  /** Encrypted local storage on the Local Host (specs/encrypted-storage.md). */
  readonly encryptedStorageService?: IEncryptedStorageService;
  /** Local Host recipes and success checks (specs/recipes.md). */
  readonly recipeService?: IRecipeService;
  /** Local Host saved browser shortcuts and dev server targets (specs/browser-use.md). */
  readonly browserShortcutsService?: IBrowserShortcutsService;
  /** Local Host /loop, /heartbeat and /ralph loops (specs/task-loops.md). */
  readonly taskLoopService?: ITaskLoopService;
  /** Local Host: the user's dot and its read-only proactive research (specs/dots.md). */
  readonly dotService?: IDotService;
  /** Local Host: the opt-in proactive watcher and its morning brief (specs/proactive-watcher.md). */
  readonly proactiveWatcherService?: IProactiveWatcherService;
  /** Local Host: meaning search and local summary of background sessions (specs/background-sessions-manager.md). */
  readonly backgroundSessionSearchService?: IBackgroundSessionSearchService;
  /** Local Host: open a task in the terminal (specs/terminal-handoff.md). */
  readonly terminalHandoffService?: ITerminalHandoffService;
  /** Local Host: other coding agents on a local model (specs/agent-launchers.md). */
  readonly agentLauncherService?: IAgentLauncherService;
  /** Local Host terminal workbench (specs/terminal-workbench.md); absent on remote and older Hosts. */
  readonly terminalWorkbenchService?: ITerminalWorkbenchService;
  /** Read-only session replays of the owning Host (specs/session-replay.md); absent on earlier builds. */
  readonly replayService?: IReplayService;
  /** Evidence-based task walkthroughs of the owning Host (specs/task-walkthrough.md); absent on hosts of earlier builds. */
  readonly walkthroughService?: IWalkthroughService;
  /** Catch me up briefings of the owning Host (specs/project-briefing.md); absent on hosts of earlier builds. */
  readonly projectBriefingService?: IProjectBriefingService;
  /** Read-only task evidence of the owning Local Host (specs/evidence-graph.md); absent on remote and earlier hosts. */
  readonly evidenceGraphService?: IEvidenceGraphService;
  /** Local Host best-of-N attempt sets (specs/attempts.md). */
  readonly attemptService?: IAttemptService;
  /** One ordinary task per selected model from the new-task composer (specs/task-fan-out-row3141.md). */
  readonly taskFanOutService?: ITaskFanOutService;
  /** Local Host team boards of projects (specs/agent-teams.md). */
  readonly teamBoardService?: ITeamBoardService;
  /** The Local Host's machine-aware job queue (specs/machine-scheduler.md); absent on older hosts. */
  readonly machineSchedulerService?: IMachineSchedulerService;
  /** Acceptance-tracked work ledgers of the Local Host's projects (specs/work-ledger.md); absent on older hosts. */
  readonly workLedgerService?: IWorkLedgerService;
  /** Local Host bot rooms of projects (specs/bot-rooms.md). */
  readonly teamRoomsService?: ITeamRoomsService;
  /** Local Host rooms: conversations between models (specs/model-rooms.md). */
  readonly roomService?: IRoomService;
  /** Local Host Project Parity Ledger service (specs/project-parity-ledger.md). */
  readonly parityLedgerService?: IParityLedgerService;
  /** herdr agents of the owning Host (specs/herdr-integration.md); absent on hosts of earlier builds. */
  readonly herdService?: IHerdService;
  /** Orvlet's own terminal agents of the owning Host (specs/herd.md); absent on hosts of earlier builds. */
  readonly herdPaneService?: IHerdPaneService;
  /** Local Host skill suggestions after long tasks (specs/skill-suggestions.md). */
  readonly skillSuggestionService?: ISkillSuggestionService;
  /** Prompt templates, stream rules and skill usage of the owning Host (specs/prompt-templates.md). */
  readonly agentCustomizationService?: IAgentCustomizationService;
  readonly memoryService: IMemoryService;
  readonly settingsSyncService: ISettingsSyncService;
  readonly promptAttachmentTransferService: IPromptAttachmentTransferService;
  /** Held guest-request inbox of this Local Host (specs/collab-guest-inbox-row3155.md); absent on older Hosts. */
  readonly collabInboxService?: ICollabInboxService;
  /**
   * Move to runner (specs/cloud-runner-sessions.md). Only a window Host's SSH connection serves this
   * channel. A channel client (`RemoteServiceAccess`) creates a proxy on every scope, so the window's
   * own services must never be used for it: use a remote workspace session's services, where the
   * desktop renderer keeps the proxy only for an SSH session and leaves it undefined for every other
   * target (`buildRemoteWorkspaceSessionServices`).
   */
  readonly runnerHandoffService?: IRunnerHandoffService;
}
