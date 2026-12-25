/* eslint-disable max-lines -- Communication channels and request/response schemas must be centralized, avoiding scattered channel strings across processes. */
import type { BundledNotificationSound, NotificationSoundRequest, NotificationSoundResponse } from "./notification-sounds.js";
import type {
  ResourceUsageSnapshot,
  ClaudeCodeMcpServerInfo,
  SetClaudeCodeMcpServerEnabledRequest,
  LoadCliMcpFromUserDirectoryRequest,
  LoadCliMcpFromUserDirectoryResult,
  MigrateLegacyCommonMcpRequest,
  MigrateLegacyCommonMcpResult,
  SaveCliMcpToUserDirectoryRequest,
} from "./index.js";
import type { VoiceAvatarCharacter, VoiceAvatarCharacterChooseResult } from "./voiceAvatarCharacter.js";
import type { AppSettings, Locale } from "./protocol.js";
import type {
  SelectedTextAiActionCompletion,
  SelectedTextAiActionRequest,
  SelectedTextAiReplaceOutcome,
} from "./selected-text-ai-actions.js";
import type { PendingOrvletShareLink } from "./orvlet-links.js";
import type { MeetingTranscriptCommand } from "./meetings.js";
import type { SshHostCommandResolution } from "./sshHostCommand.js";
import type {
  StorageCleanRequest,
  StorageCleanResult,
  StorageCleanupPreview,
  StorageCleanupRunRequest,
  StorageUsageSnapshot,
} from "./storage.js";
import type {
  CancelPendingRemoteConnectionRequest,
  BindRemoteWorkspaceSessionContextRequest,
  BrowserViewScreenshotSurfacePreparePayload,
  BrowserViewScreenshotSurfaceReadyPayload,
  BrowserViewScreenshotSurfaceReleasePayload,
  BrowserPictureInPictureRequest,
  BrowserPictureInPictureToggleResult,
  BrowserViewCloseTabNotification,
  BrowserViewCloseTabRequest,
  BrowserViewResidencyReportPayload,
  BrowserViewResidencyTransitionPayload,
  BrowserViewRestoredTabShell,
  BrowserViewRestoreTabsRequest,
  BrowserViewViewportChangedPayload,
  ConnectRemoteRequest,
  DesktopCommandId,
  DesktopTitleBarTheme,
  DockerContainerInfo,
  EmbeddedBrowserOpenUrlRequest,
  EditorInfo,
  CreateTempTextAttachmentRequest,
  CreateTempTextAttachmentResult,
  PrepareImageAttachmentRequest,
  PrepareImageAttachmentResult,
  SaveFileRequest,
  SaveFileResult,
  PrintPageToPdfResult,
  PrintDocumentRequest,
  PrintDocumentResult,
  LocalQuickLookThumbnailRequest,
  LocalQuickLookThumbnailResult,
  OpenInEditorOptions,
  RemoteSessionClosedEvent,
  SSHConfigAliasOption,
  TaskNotificationPayload,
  HighRiskApprovalVerificationRequest,
  HighRiskApprovalVerificationResult,
  WSLDistro,
  DesktopZoomState,
  DesktopWindowChromeState,
  WindowControlsOverlayMetrics,
  WindowControlsOverlayReadyPayload,
  PlatformEncryptedModelVaultList,
  PlatformEncryptedModelVaultSummary,
} from "./platform.js";
import type {
  BrowserVerificationRevealRequest,
  BrowserVerificationRevealResult,
} from "./browser-use/verification.js";
import type { BrowserViewportSize } from "./browser-use/command-metadata.js";
import type {
  BrowserCredentialAccessResumeRequest,
  BrowserCredentialFillSubmitRequest,
  BrowserCredentialFillFromSavedRequest,
  BrowserCredentialFillFromSavedResult,
  BrowserPasswordGrantRevokeRequest,
  BrowserPasswordsState,
  BrowserSavedAccounts,
} from "./browser-use/credential-fill.js";
import type { BrowserExtensionsAddResult, BrowserExtensionsState } from "./browser-use/browser-extensions.js";
import type {
  BrowserAttentionSupervisionEnrollRequest,
  BrowserAttentionSupervisionResumeRequest,
  BrowserAttentionSupervisionState,
} from "./browser-use/attention-supervision.js";
import type { QuickEntryStatus } from "./desktopWindows.js";
import type { BrowserViewSetColorSchemeRequest } from "./browser-use/color-scheme.js";
import type {
  MobileDeviceScreenStreamEvent,
  MobileDeviceScreenStreamResult,
  MobileDeviceScreenStreamStartRequest,
} from "./mobile-devices.js";
import type { ComputerUsePermissionKind, ComputerUseStatus } from "./computerUse.js";
import type { TrainingRequest, TrainingResult } from "./train-and-export/index.js";
import type { SpecialistRoutingRequest, SpecialistRoutingResult } from "./specialist-workbench.js";
import type { EngineScene3dRequest, EngineScene3dResult } from "./engine-scenes3d.js";
import type { PromptEnhanceRequest, PromptEnhanceResult } from "./prompt-enhance.js";
import type { FileMentionLocalRequest, FileMentionLocalResult } from "./file-mention-local.js";
import type {
  EngineImageActionResult,
  EngineImageControlPickResult,
  EngineImageGenerateRequest,
  EngineImageGenerateResult,
  EngineImageListResult,
  EngineImageProgress,
  EngineImageReadResult,
  EngineImageReferencePickResult,
} from "./engine-images.js";
import type { ImageWorkspaceRequest, ImageWorkspaceResult } from "./engine-image-workspace.js";
import type {
  DeleteVoiceprintRequest,
  IdentifySpeakersRequest,
  RenameVoiceprintRequest,
  SaveVoiceprintRequest,
  SpeakerDiarizationStatusResult,
  SpeakerIdentificationProgress,
  SpeakerIdentificationResult,
  VoiceprintsResult,
} from "./speakerIdentification.js";
import type {
  EngineSpeechIpcRequest,
  EngineSpeechResult,
  EngineVoicesResult,
  NeuralSpeechResult,
  PersonalVoiceAuthorizationResult,
  VoiceCommandResult,
  VoiceEvent,
  VoiceInputDevicesResult,
  VoiceLanguageOption,
  VoicePermissionKind,
  VoicePreferences,
  VoiceRecentDictation,
  VoiceSessionRequest,
  VoiceStartResult,
  VoiceStatus,
} from "./voiceInput.js";
import type {
  VoiceConversationEvent,
  VoiceConversationStartResult,
  VoiceMicState,
  VoiceModeShortcutStatus,
  VoiceModeToggleEvent,
  VoiceWakeEvent,
} from "./voiceConversation.js";
import type {
  KokoroVoicesResult,
  LocalSpeechActionResult,
  LocalSpeechRequest,
  LocalSpeechResult,
  OpenSpeechDiscoveryResult,
  VoiceProfileClip,
  VoiceProfileCreateRequest,
  VoiceProfileResult,
  VoiceProfilesResult,
  DesignedVoiceRenameRequest,
  DesignedVoiceResult,
  DesignedVoiceSaveRequest,
  DesignedVoicesResult,
  VoiceDesignRequest,
  VoiceDesignResult,
  VoicePreviewAudioResult,
  VoicePreviewSampleRequest,
  VoicePreviewsResult,
} from "./localSpeech.js";
import type { AppleConnectorId, AppleConnectorsStatus } from "./appleConnectors.js";
import type { ExternalEditorResult } from "./externalEditor.js";
import type { EngineReasoningEndRequest, EngineReasoningEndResult, NeuralSpeechInstallRequest } from "./orvlet-engine.js";
import type {
  MobileDeviceScreenCapture,
  MobileDeviceScreenCaptureRequest,
  MobileDeviceScreenInputRequest,
  MobileDeviceScreenInputResult,
  MobileDeviceScreenList,
} from "./mobile-devices.js";
import type {
  FramebufferConnectRequest,
  FramebufferConnectResult,
  FramebufferEvent,
  FramebufferKeyInput,
  FramebufferAckInput,
  FramebufferPointerInput,
} from "./framebuffer.js";
import type { BrowserDownloadEntry } from "./browserSitePermissions.js";
import type { BrowserHistoryEntry, BrowserHistoryRange } from "./browserHistory.js";
import type { ScreenRegionResult } from "./screenRegion.js";
import type { SimulatorLifecycleEvent } from "./simulator-lifecycle.js";
import type { SimulatorControlRequest, SimulatorControlResult, SimulatorMenuResult } from "./simulator-controls.js";
import type { ActivityDeleteScope, ActivityPolicy, ActivityTimelineState, ActivityTimelineView } from "./activity-timeline.js";
import type { ChronicleStatus } from "./chronicle.js";
import type { BrowserMemoryEntry, BrowserMemoryStatus } from "./browser-memory.js";
import type {
  OllamaManagedServerStatus,
  OllamaServerStartRequest,
  OllamaServerStatusRequest,
} from "./ollama-managed-server.js";
import type {
  ManagedEngineHealthCheck,
  ManagedEngineInstallPreview,
  ManagedEngineRequest,
  ManagedEngineRevisionRequest,
  ManagedEngineSetActiveRequest,
  ManagedEnginesStatus,
} from "./managed-engine-installs.js";
import type {
  AccelerationComponentChannelRequest,
  AccelerationComponentConsentRequest,
  AccelerationComponentHealthCheck,
  AccelerationComponentIdRequest,
  AccelerationComponentInstallPreview,
  AccelerationComponentInstallRequest,
  AccelerationComponentSelectRequest,
  AccelerationComponentsStatus,
} from "./acceleration-components.js";
import type {
  MemoryLeaseEnrollRequest,
  MemoryLeaseHoldRequest,
  MemoryLeaseStatus,
  MemoryLeaseUpdateEnrollmentRequest,
  MemoryLeaseUpdateSettingsRequest,
} from "./memory-lease-broker.js";
import type {
  DemonstrationDocument,
  DemonstrationStartOptions,
  DemonstrationStartResult,
  DemonstrationStatus,
} from "./demonstration.js";
import type { CompanionQuickChatRequest, CompanionQuickChatResult } from "./companion-pet.js";
import type {
  OpenAtLoginState,
  TaskNotificationAction,
  TaskNotificationActionResult,
  WindowTaskMenuSummary,
} from "./desktopNativeEdges.js";

// ============================================================================
// RPC service channel — transmitted via ChannelServer/ChannelClient
// ============================================================================

/** RPC service channel name; matches ServiceDescriptor.channelName. */
export const ServiceChannels = {
  File: "file",
  MediaPreview: "media-preview",
  System: "system",
  Terminal: "terminal",
  /** Git The Service */
  Git: "git",
  /** Git checkpoint service */
  GitCheckpoint: "git-checkpoint",
  Setting: "setting",
  /** Management service (migrated from main IPC to host RPC) */
  Credential: "credential",
  /** Broadcasting through the window */
  Broadcast: "broadcast",
  /** Orvlet task wrapper service */
  OrvletTask: "orvlet-task",
  /** window Host aggregates workspace/task projects and list write routes */
  WindowController: "window-controller",
  /** Orvlet Protocol agent service */
  OrvletAgent: "orvlet-agent",
  /** Per-action takeover of a browser/computer-use step and its replayable audit (specs/takeover-audit.md) */
  Takeover: "takeover",
  /** Learned shortcut replay: the recorded requests of a local project (specs/learned-shortcut-replay.md) */
  LearnedShortcuts: "learned-shortcuts",
  /** GGUF expert geometry read from a model's remote headers before download (specs/model-run-plan.md, row 2760) */
  ModelGeometry: "model-geometry",
  /** Lightweight non-agent text generator testing on the Host (specs/text-generators.md, WS-2E) */
  TextGenerator: "text-generator",
  /** Orvlet session application services */
  OrvletSession: "orvlet-session",
  /** Document System Monitoring Services */
  FileWatcher: "file-watcher",
  /** New Provider Config Setup to read Facade */
  ProviderSettings: "provider-settings",
  /** New Provider Registry The model choice Facade */
  ModelSelection: "model-selection",
  /** Remote environment within Provider provisioning target */
  ProviderProvisioningTarget: "provider-provisioning-target",
  /** local usage Statistical Services */
  UsageStats: "usage-stats",
  /** Local client configuration service */
  ClientConfig: "client-config",
  /** Skills Management Services */
  Skills: "skills",
  /** SSH remote skills Synchronized service */
  SkillSync: "skill-sync",
  /** SSH remote MCP Synchronized service */
  McpSync: "mcp-sync",
  /** MCP Bundle (.mcpb) install and management on the Local Host (specs/mcp-bundles.md) */
  McpBundles: "mcp-bundles",
  /** Artifact versions, stars and thumbnails on the host that owns the workspace (specs/artifacts.md) */
  Artifacts: "artifacts",
  /** Review comments kept with a task on the host that owns the workspace (specs/review-feedback.md) */
  ReviewComments: "reviewComments",
  /** Each task's outputs (deliverables, artifacts, images, documents) on the host that owns the workspace (specs/present-deliverables.md) */
  TaskOutputs: "taskOutputs",
  /** Whole-desktop activity ledger of agent actions on the Local Host (specs/activity-ledger.md) */
  ActivityLedger: "activityLedger",
  /** Typed project graph with provenance on every fact (specs/graph-memory.md, row 2958) */
  GraphMemory: "graphMemory",
  /** Notes with pages and subpages stored in the data folder of the Local Host (specs/notes-pages.md) */
  Notes: "notes",
  /** Opt-in Second look reviewer of finished turns on the Local Host (specs/second-look.md) */
  SecondLook: "secondLook",
  /** Local insights report from the project's task history (specs/task-history-insights.md) */
  Insights: "insights",
  /** Agent-native CLI generation for a local project (specs/app-cli-generation.md) */
  AppCli: "app-cli",
  /** Share my setup: reviewed export of the user's own configuration (specs/share-my-setup.md) */
  SetupShare: "setupShare",
  /** Publishing to destinations the user owns: secret gists and chosen folders (specs/publishing.md) */
  Publishing: "publishing",
  /** Signed plugin bundle export and import on the Local Host (specs/plugin-bundles.md) */
  PluginBundles: "plugin-bundles",
  ExternalAgents: "externalAgents",
  /** SSH remote plugin Synchronized service */
  PluginSync: "plugin-sync",
  /** Plugin Management Services */
  Plugins: "plugins",
  /** Set page plugin management services ( UI The platform capacity is shrinking, no longer directly touching orvletAgentService) */
  PluginManagement: "plugin-management",
  /** Subagents Management Services */
  Subagents: "subagents",
  /** Commands Management Services */
  Commands: "commands",
  /** Hooks Management Services */
  Hooks: "hooks",
  /** Project environments and managed dev servers (specs/project-environments.md) */
  Environments: "environments",
  /** Evaluation cases, runs and results on the Local Host (specs/evaluations.md) */
  Evaluations: "evaluations",
  /** Model comparisons and the blind arena on the Local Host (specs/model-comparisons.md) */
  ModelComparisons: "modelComparisons",
  /** Project instructions and pinned knowledge (specs/project-knowledge.md) */
  ProjectKnowledge: "projectKnowledge",
  /** Output styles and per-task style choices on the Local Host (specs/personalization.md) */
  OutputStyles: "outputStyles",
  /** Knowledge collections and their local index (specs/knowledge-collections.md) */
  Knowledge: "knowledge",
  /** Agent-requested secret store (row 3127, specs/agent-secret-requests.md): store and consume only. */
  SecretRequests: "secretRequests",
  /** Google Docs and Slides export: user OAuth client, sign-in and status (specs/google-docs-slides-export.md) */
  GoogleWorkspace: "googleWorkspace",
  /** Linear issues as a task source on the Local Host (specs/linear-issue-tasks.md). */
  Linear: "linear",
  /** Tree-sitter code map, repository map and code search of local projects (specs/code-map.md) */
  CodeMap: "codeMap",
  /** Read-only spec graph (Specs tree) of local projects (specs/spec-graph.md) */
  SpecGraph: "specGraph",
  /** Independent review of finished plan steps on the Local Host (specs/plan-step-review.md) */
  PlanStepReview: "planStepReview",
  /** Chat-scoped phone control on the Local Host (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706). */
  PhoneControl: "phoneControl",
  /** Media creation jobs of local projects (specs/media-creation-jobs.md) */
  MediaCreation: "mediaCreation",
  /** Media restoration, upscaling and finishing of local project files (specs/media-finishing.md) */
  MediaFinishing: "mediaFinishing",
  /** Multi-shot video projects of local projects (specs/video-creation.md) */
  VideoProjects: "videoProjects",
  /** Video storyboards with story-to-shot planning, last-frame continuity and clip join (specs/video-storyboards-row2643.md) */
  VideoStoryboards: "videoStoryboards",
  /** Encrypted local storage of transcripts and attachments (specs/encrypted-storage.md) */
  EncryptedStorage: "encryptedStorage",
  /** Recipes and their success checks (specs/recipes.md) */
  Recipes: "recipes",
  /** /loop, /heartbeat and /ralph loops of local tasks (specs/task-loops.md) */
  TaskLoops: "taskLoops",
  /** The user's dot: settings, read-only proactive research and its activity (specs/dots.md) */
  Dots: "dots",
  /** The opt-in proactive watcher and its morning brief (specs/proactive-watcher.md, row 1757). */
  ProactiveWatcher: "proactiveWatcher",
  /** On-device meaning search and local summary of background sessions (specs/background-sessions-manager.md, row 2776). */
  BackgroundSessionSearch: "backgroundSessionSearch",
  /** Open a local task in the terminal (specs/terminal-handoff.md) */
  TerminalHandoffs: "terminalHandoffs",
  /** Other coding agents launched or configured against a local model (specs/agent-launchers.md) */
  AgentLaunchers: "agentLaunchers",
  /** Terminal workbench on the Local Host (specs/terminal-workbench.md). */
  TerminalWorkbench: "terminalWorkbench",
  /** Read-only session replays (specs/session-replay.md) */
  Replays: "replays",
  /** Skill suggestions after long tasks (specs/skill-suggestions.md) */
  SkillSuggestions: "skillSuggestions",
  /** Prompt templates, stream rules and skill usage files of the Local Host (specs/prompt-templates.md) */
  AgentCustomization: "agentCustomization",
  /** Evidence-based task walkthroughs built by the owning Host (specs/task-walkthrough.md) */
  Walkthroughs: "walkthroughs",
  /** Catch me up: project briefings built by the owning Host (specs/project-briefing.md) */
  ProjectBriefings: "projectBriefings",
  /** Read-only task evidence graphs built by the owning Local Host (specs/evidence-graph.md) */
  EvidenceGraph: "evidenceGraph",
  /** Guided study calibration, flashcard decks and learning plans on the Local Host (specs/guided-study.md) */
  Learning: "learning",
  /** Career workspaces and human-reviewed candidate evidence on the Local Host (specs/career-evidence.md) */
  Career: "career",
  /** Role-aware administration and hierarchical run budgets on the Local Host (specs/role-budget-administration.md) */
  RoleBudget: "roleBudget",
  /** The learner's guardian link and policy on the Local Host (specs/guardian-learner-profiles.md) */
  Guardian: "guardian",
  /** Educator-led lessons, rosters and scoped progress on the Local Host (specs/lesson-sessions.md) */
  Lessons: "lessons",
  /** Continuing-education activity records on the Local Host (specs/continuing-education-records.md) */
  ContinuingEducation: "continuingEducation",
  /** Read-only clinical record connector and advisory encounter reviews (specs/encounter-review.md) */
  EncounterReview: "encounterReview",
  /** Private read-only financial workspace on the Local Host (specs/personal-finance-workspace.md) */
  Finance: "finance",
  /** Compare documents into a table, read by the owning Host (specs/document-comparison.md) */
  DocumentComparisons: "documentComparisons",
  Meetings: "meetings",
  /** Best-of-N attempt sets on the Local Host (specs/attempts.md) */
  Attempts: "attempts",
  /** One ordinary task per selected model from the new-task composer (specs/task-fan-out-row3141.md) */
  TaskFanOut: "task-fan-out",
  /** Team boards of the Local Host projects (specs/agent-teams.md) */
  TeamBoard: "team-board",
  /** The Local Host's machine-aware job queue (specs/machine-scheduler.md) */
  MachineScheduler: "machine-scheduler",
  /** Acceptance-tracked work ledgers of the Local Host projects (specs/work-ledger.md) */
  WorkLedger: "work-ledger",
  /** Bot rooms: the in-app messenger for the owner and named bots (specs/bot-rooms.md) */
  TeamRooms: "team-rooms",
  /** Rooms: conversations between models on the Local Host (specs/model-rooms.md) */
  Rooms: "rooms",
  /** Herd: terminal agents in herdr sessions and Orvlet's own runtime (specs/herd.md, specs/herdr-integration.md) */
  Herd: "herd",
  /** Herd panes: Orvlet's own terminal agents and their status (specs/herd.md) */
  HerdPanes: "herd-panes",
  /** Pull request watch on the Local Host (specs/pull-request-watch.md) */
  PullRequestWatch: "pull-request-watch",
  /** Durable workflow commands on an interactive Local Host attachment. */
  ServerWorkflow: "server-workflow",
  /** Remote Files: SFTP/WebDAV browsing, transfers, sync, tunnels on the Local Host (specs/remote-files.md) */
  RemoteFiles: "remote-files",
  /** The user's own mail, Slack and Google accounts on the Local Host (specs/account-connectors.md) */
  AccountConnectors: "account-connectors",
  /** Optional user-configured CalDAV calendars on the Local Host (specs/caldav-calendar-accounts.md, row 3239) */
  CalDav: "caldav",
  /** Editor language servers and their manager on the Local Host (specs/lsp.md) */
  LanguageServers: "language-servers",
  /** The user's Run and Debug sessions and breakpoints on the Local Host (specs/debug-workbench.md) */
  DebugWorkbench: "debug-workbench",
  /** Test discovery and real test runs on the Local Host (specs/test-explorer.md) */
  TestExplorer: "test-explorer",
  /** Workspace tasks and pipelines on the Local Host (specs/workspace-tasks.md) */
  WorkspaceTasks: "workspace-tasks",
  /** Explicit installation of pinned Node.js and Python on the owning Host (specs/workspace-dependencies-managed-runtimes-row-1019.md) */
  WorkspaceDependenciesManagedRuntimes: "workspace-dependencies-managed-runtimes",
  /** AI completions (ghost text) for the file editor on the Local Host (specs/inline-tab-completion.md) */
  EditorCompletions: "editor-completions",
  /** Memory Management Services */
  Memory: "memory",
  /** Start the first setup of synchronization service */
  SettingsSync: "settings-sync",
  /** Instructions, rules and MCP servers inherited from other agent tools (specs/config-inheritance.md) */
  ConfigInheritance: "config-inheritance",
  /** User Feedback Service */
  Feedback: "feedback",
  /** Composer The attachment is host-local and remote runtime Preliminary service between */
  PromptAttachmentTransfer: "prompt-attachment-transfer",
  /** Local Host held guest-request inbox (specs/collab-guest-inbox-row3155.md) */
  CollabInbox: "collab-inbox",
  /** Move to runner: copies a local project over a window Host's SSH connection (specs/cloud-runner-sessions.md) */
  RunnerHandoff: "runner-handoff",
  /** Repository wiki: Host-owned generated architecture guide of a local project (specs/repo-wiki.md) */
  RepoWiki: "repoWiki",
  /** Unified multi-tracker Issues Hub & bidirectional thread↔issue links (specs/unified-issues-hub.md) */
  Issues: "issues",
  EngineBuilds: "engineBuilds",
  /** Workspace-scoped Project Parity Ledger service on the Local Host (specs/project-parity-ledger.md) */
  ParityLedger: "parity-ledger",
} as const;

export type ServiceChannelName = (typeof ServiceChannels)[keyof typeof ServiceChannels];

// ============================================================================
// The platform channel — only Desktop main the process can be processed (Electron IPC)
// ============================================================================

/** Electron IPC The channel name. only preload ↔ main between the use. */
export const PlatformChannels = {
  /** Open the system directory selection box */
  SelectDirectory: "orvlet:select-directory",
  /** Renderer → Main: the resolved Files folder, created when missing (specs/files-folder.md). */
  EnsureFilesFolder: "orvlet:ensure-files-folder",
  /** Renderer → Main: the Files folder and its files in place. */
  ListFilesFolder: "orvlet:list-files-folder",
  /** Renderer → Main: list sanitized encrypted model vaults. */
  GetEncryptedModelVaults: "orvlet:get-encrypted-model-vaults",
  /** Renderer → Main: row 1633 tensor-parallel serving state, start, stop, prompt and baseline. */
  GetTensorParallelState: "orvlet:get-tensor-parallel-state",
  StartTensorParallel: "orvlet:start-tensor-parallel",
  StopTensorParallel: "orvlet:stop-tensor-parallel",
  SendTensorParallelPrompt: "orvlet:send-tensor-parallel-prompt",
  RunTensorParallelBaseline: "orvlet:run-tensor-parallel-baseline",
  /** Renderer → Main: the Weight-Space Programming workspace (ledger row 3016). */
  WeightSpace: "orvlet:weight-space",
  /** Renderer → Main: local idle-time task signals (specs/idle-time-tasks.md). */
  GetBackgroundActivityRequest: "orvlet:get-background-activity-request",
  BackgroundActivityRequestChanged: "orvlet:background-activity-request-changed",
  GetIdleTaskSignals: "orvlet:get-idle-task-signals",
  /** Renderer → Main: whether this launch is in safe mode (specs/safe-mode.md). */
  GetSafeModeState: "orvlet:get-safe-mode-state",
  /** Renderer → Main: local macOS Sandbox CA Keychain trust (specs/command-sandbox.md, row 2710). */
  GetSandboxCertificateAuthority: "orvlet:get-sandbox-certificate-authority",
  InstallSandboxCertificateAuthority: "orvlet:install-sandbox-certificate-authority",
  RotateSandboxCertificateAuthority: "orvlet:rotate-sandbox-certificate-authority",
  RemoveSandboxCertificateTrust: "orvlet:remove-sandbox-certificate-trust",
  /** Renderer → Main: create an AES-256 APFS model vault. */
  CreateEncryptedModelVault: "orvlet:create-encrypted-model-vault",
  /** Renderer → Main: unlock a vault through protected Keychain access. */
  UnlockEncryptedModelVault: "orvlet:unlock-encrypted-model-vault",
  /** Renderer → Main: stop engine access and eject an unlocked vault. */
  LockEncryptedModelVault: "orvlet:lock-encrypted-model-vault",
  /** Renderer → Main: rotate the key of an encrypted, locked model vault. */
  RotateEncryptedModelVault: "orvlet:rotate-encrypted-model-vault",
  /** Open the system file selection box */
  SelectFile: "orvlet:select-file",
  /** Open the system multi-file selection box */
  SelectFiles: "orvlet:select-files",
  /** Renderer → Main: Write to the host ~/.orvlet The temporary text attachment */
  CreateTempTextAttachment: "orvlet:create-temp-text-attachment",
  PrepareImageAttachment: "orvlet:prepare-image-attachment",
  /** Renderer → Main: probe attached local paths for macOS privacy blocks (specs/attachment-privacy-blocks.md). */
  ProbeAttachmentAccess: "orvlet:probe-attachment-access",
  /** Renderer → Main: open System Settings ▸ Privacy & Security (Files and Folders or Full Disk Access) after a user click. */
  OpenPrivacyAndSecuritySettings: "orvlet:open-privacy-and-security-settings",
  /** Renderer → Main: Save the file as a dialog box through the original */
  SaveFile: "orvlet:save-file",
  /** Renderer → Main: using Chromium The printing engine puts the current page print The media output is PDF */
  PrintToPdf: "orvlet:print-to-pdf",
  /** Main → Renderer: Delivering the remote connection process log */
  RemoteConnectionLog: "orvlet:remote-connection-log",
  /** Main → Renderer: remote workspace session has been closed */
  RemoteSessionClosed: "orvlet:remote-session-closed",
  /** Check if the directory is open in other windows, and activate the window if so */
  ActivateOrSetWorkspace: "orvlet:activate-or-set-workspace",
  /** established SSH Remote connection */
  ConnectRemote: "orvlet:connect-remote",
  /** Remove the current window ongoing remote connection */
  CancelPendingRemoteConnection: "orvlet:cancel-pending-remote-connection",
  /** Removes a host's lines from Orvlet's own SSH known_hosts store (never ~/.ssh) */
  ForgetSshHostKey: "orvlet:forget-ssh-host-key",
  /** Renderer → Main: Bind canonical workspace context to remote logical session */
  BindRemoteWorkspaceSessionContext: "orvlet:bind-remote-workspace-session-context",
  /** Release remote session in the current window */
  DisposeRemoteSession: "orvlet:dispose-remote-session",
  /** Renderer → Main: Check whether the local Docker daemon is available */
  IsDockerAvailable: "orvlet:is-docker-available",
  /** Renderer → Main: List available local WSL distributions */
  ListWSLDistros: "orvlet:list-wsl-distros",
  /** Renderer → Main: List accessible Docker containers */
  ListDockerContainers: "orvlet:list-docker-containers",
  /** Renderer → Main: Listed SSH config It can be used to quickly fill the table alias */
  ListSSHConfigAliases: "orvlet:list-ssh-config-aliases",
  /** Renderer → Main: run the SSH form's Host command and return the host it names (row 1931). */
  ResolveSshHostCommand: "orvlet:resolve-ssh-host-command",
  /** Renderer → Main: Loading from the user directory CLI MCP configuration */
  LoadMcpFromUserDirectory: "orvlet:load-mcp-from-user-directory",
  /** Renderer → Main: explicitly load a local LM Studio model with CLI-only options. */
  LoadLmStudioCliModel: "orvlet:load-lm-studio-cli-model",
  /** Renderer → Main: list MCP servers configured for the terminal Claude Code, read only (specs/mcp-claude-code-reuse.md). */
  ClaudeCodeMcpList: "orvlet:claude-code-mcp-list",
  /** Renderer → Main: copy one Claude Code MCP server into the Orvlet config, or remove it again. */
  ClaudeCodeMcpSetEnabled: "orvlet:claude-code-mcp-set-enabled",
  /** Renderer → Main: save CLI MCP Configurate to the user directory */
  SaveMcpToUserDirectory: "orvlet:save-mcp-to-user-directory",
  /** Renderer The journal is transferred to main Unified process storage */
  Log: "orvlet:log",
  /** Renderer → Main: Sync the current window tab of workspace path */
  SyncWindowTabs: "orvlet:sync-window-tabs",
  /** Renderer → Main: Sync the current window unread task Number of */
  SyncWindowUnreadCount: "orvlet:sync-window-unread-count",
  /** Renderer → Main: The current window active task, Only updated Main The temporary focus. */
  SyncActiveTaskSession: "orvlet:sync-active-task-session",
  /** Renderer → Main: synchronous main The process requires immediate perception of application settings */
  SyncAppSettings: "orvlet:sync-app-settings",
  /** Renderer → Main: Quick key set page recording mode switch; true = main Temporary removal of configurable menu accelerator */
  SetShortcutRecordingActive: "orvlet:set-shortcut-recording-active",
  /** Renderer → main: number of temporary chats in this window (specs/temporary-chat.md). */
  SetTemporaryChatCount: "orvlet:set-temporary-chat-count",
  /** Renderer → Main: the window's temporary chat task ids (browser memory never records their tabs). */
  SetTemporaryChatSessions: "orvlet:set-temporary-chat-sessions",
  /** Main → Renderer: Focus on the designation workspace The path tab */
  FocusTab: "orvlet:focus-tab",
  /** Main → Renderer: Menu triggers new tab */
  NewTab: "orvlet:new-tab",
  /** Main → Renderer: Menu or Quick Key Request Closing Current Upper Post */
  CloseActiveContextRequest: "orvlet:close-active-context-request",
  /** Main → Renderer: Inbounded webview Request to open a new browser tab */
  OpenBrowserUrl: "orvlet:open-browser-url",
  /** Main → Renderer: agent first browser Command to be controlled view, Notification renderer Automatic opening browser-use tab */
  BrowserViewReady: "orvlet:browser-view-ready",
  /** Main → Renderer: agent Operating some browser-use tab, renderer temporary status symbols */
  BrowserViewOperation: "orvlet:browser-view-operation",
  /** Main → Renderer: browser visibility capability Showing/Hidden IAB The right side panel */
  BrowserViewVisibility: "orvlet:browser-view-visibility",
  /** Main → Renderer: Agent set up/Restore the goal tab viewport */
  BrowserViewViewportChanged: "orvlet:browser-view-viewport-changed",
  /** Main → Renderer: Request for screenshot owner renderer Prepare for the back guest synthesized surface. */
  BrowserViewScreenshotSurfacePrepare: "orvlet:browser-view-screenshot-surface-prepare",
  /** Renderer → Main: The goal guest Two consecutive animation frame of viewport It is stable. */
  BrowserViewScreenshotSurfaceReady: "orvlet:browser-view-screenshot-surface-ready",
  /** Main → Renderer: Screenshots end or are prepared to fail, releasing the temporary background synthetic layer. */
  BrowserViewScreenshotSurfaceRelease: "orvlet:browser-view-screenshot-surface-release",
  /** Main → Renderer: agent close Commandment detach controlled guest After this, notify renderer Remove the correspondence tab */
  BrowserViewCloseTab: "orvlet:browser-view-close-tab",
  /** Main → Renderer: Discharge when the budget is removed guest, but retain logical tab shell. */
  BrowserViewSuspend: "orvlet:browser-view-suspend",
  /** Main → Renderer: for suspended shell rechargeed guest. */
  BrowserViewRestore: "orvlet:browser-view-restore",
  /** Main → Renderer: The menu triggers new tasks */
  NewTask: "orvlet:new-task",
  /** Main → Renderer: The menu triggers the workspace */
  OpenWorkspace: "orvlet:open-workspace",
  /** Main → Renderer: a native menu item runs a window shortcut command (payload: ShortcutCommandId) */
  RunWindowShortcutCommand: "orvlet:run-window-shortcut-command",
  /** Main → Renderer: deep link Open the specified local workspace directory directly */
  OpenWorkspacePath: "orvlet:open-workspace-path",
  /** Main → Renderer: Open the built-in feedback dialog box */
  OpenFeedbackDialog: "orvlet:open-feedback-dialog",
  /** Main → Renderer: Command+Q was tapped; show how to quit (specs/desktop-quit-chord.md). */
  QuitChordHint: "orvlet:quit-chord-hint",
  /** Main → Renderer: Open my workboard */
  OpenTicketsPanel: "orvlet:open-tickets-panel",
  /** Main → Renderer: Changes in full screen window status */
  WindowFullscreenChanged: "orvlet:window-fullscreen-changed",
  /** Renderer → Main: Read the window to maximize the state and the system’s original corner capacity */
  GetDesktopWindowChromeState: "orvlet:get-desktop-window-chrome-state",
  /** Main → Renderer: Window Maximization Status and System Original Circular Capacity Changes */
  DesktopWindowChromeStateChanged: "orvlet:desktop-window-chrome-state-changed",
  /** Main → Renderer: Original window control zone safety limit changes */
  WindowControlsOverlayChanged: "orvlet:window-controls-overlay-changed",
  /** Preload → Main: preload Synchronized to the current window control zone security margin */
  WindowControlsOverlayReady: "orvlet:window-controls-overlay-ready",
  /** Get the Resource Manager Photo ( CPU / Memory, classified by basic services, built-in plugins, community plugins) */
  GetResourceUsageSnapshot: "orvlet:get-resource-usage-snapshot",
  SetResourceUsageSamplingActive: "orvlet:set-resource-usage-sampling-active",
  /** Open the Resource Manager window (Other windows trigger) */
  OpenResourceManager: "orvlet:open-resource-manager",
  /** Resource Manager Storage tab: Start scanning local .orvlet storage footprint (main StorageService with Worker threads) */
  StorageStartScan: "orvlet:storage-start-scan",
  /** Resource Manager Storage tab: Cancel ongoing scan */
  StorageCancelScan: "orvlet:storage-cancel-scan",
  /** Resource Manager Storage tab: Read latest storage snapshot */
  StorageGetSnapshot: "orvlet:storage-get-snapshot",
  /** Resource Manager Storage tab: Clean selected storage category */
  StorageClean: "orvlet:storage-clean",
  /** Resource Manager Storage tab: Reveal path within data root in system file manager */
  StorageRevealPath: "orvlet:storage-reveal-path",
  /** Resource Manager Storage tab: dry-run cleanup preview (specs/storage-cleanup.md) */
  StoragePreviewCleanup: "orvlet:storage-preview-cleanup",
  /** Resource Manager Storage tab: run the reviewed cleanup for the selected groups */
  StorageRunCleanup: "orvlet:storage-run-cleanup",
  /** Resource Manager Storage tab: cancel the running cleanup */
  StorageCancelCleanup: "orvlet:storage-cancel-cleanup",
  /** Resource Manager Storage tab: cleanup progress push */
  StorageCleanupProgress: "orvlet:storage-cleanup-progress",
  /** Resource Manager Storage tab: whether the window was opened to review a cleanup */
  StorageConsumeCleanupIntent: "orvlet:storage-consume-cleanup-intent",
  /** Main → Resource Manager renderer: Scanning progress rapidly */
  StorageScanProgress: "orvlet:storage-scan-progress",
  /** Renderer → Main: Open outside URL */
  OpenExternal: "orvlet:open-external",
  /** Renderer → Main: Open the route in the System File Manager */
  OpenInFileManager: "orvlet:open-in-file-manager",
  /** Renderer → Main: Use the system default application to open local files */
  OpenExternalFile: "orvlet:open-external-file",
  /** Main → Renderer: Transmitted deep link URL */
  /** Renderer → Main: renderer Ready to receive cache deep link */
  RendererReady: "orvlet:renderer-ready",
  /** E2E preload → Main: to read sendCustom Memory of the Final Parameters ring. */
  /** E2E preload → Main: clear sendCustom Memory of the Final Parameters ring. */
  /** E2E preload → Main: Set up only for the goal event name The real network is suppressed. */
  /** Renderer → Main: Encourage the task to complete/System failure notification */
  ShowTaskNotification: "orvlet:show-task-notification",
  /** Renderer → Main: verify the user (Touch ID or a confirmation) before a high-risk approval. */
  ConfirmHighRiskApproval: "orvlet:confirm-high-risk-approval",
  /** Main → Preload: Notification renderer Playing task notification */
  TaskNotificationSound: "orvlet:task-notification-sound",
  /** Renderer → Main: list, import, remove or preview notification sounds (specs/app-ui-refresh-2026-10.md §12). */
  NotificationSoundOp: "orvlet:notification-sound-op",
  /** Main → Preload: The user clicked on the system notification, carried taskId let renderer Go to matching tasks */
  TaskNotificationClick: "orvlet:task-notification-click",
  /** Main → Renderer: Approve Once / Deny / Reply chosen in a notification (specs/native-desktop-edges.md). */
  TaskNotificationAction: "orvlet:task-notification-action",
  /** Renderer → Main: what a notification action did (`open` makes Main open the task). */
  TaskNotificationActionResult: "orvlet:task-notification-action-result",
  /** Renderer → Main: this window's waiting, running, unread and recent tasks (Dock menu, menu bar extra). */
  SyncWindowTaskMenuSummary: "orvlet:sync-window-task-menu-summary",
  /** Renderer → Main: saved peer environments (specs/peer-environments.md). */
  PeerEnvironmentsGetState: "orvlet:peer-environments-get-state",
  /** Renderer → Main: a read-only question about placement, usage or routed source control. */
  PeerEnvironmentsQuery: "orvlet:peer-environments-query",
  /** Renderer → Main: one validated change to the saved peer environments. */
  PeerEnvironmentsAct: "orvlet:peer-environments-act",
  /** Main → Renderer: the saved peer environments changed. */
  PeerEnvironmentsStateChanged: "orvlet:peer-environments-state-changed",
  /** Renderer → Main: read-only thread summaries of a linked peer environment (Wave 2C). */
  PeerListRemoteThreadsReadOnly: "orvlet:peer-list-remote-threads-read-only",
  /** Renderer → Main: broker a 3-minute, single-use transitive pairing code through a full-access peer (Wave 2C). */
  PeerBrokerTransitivePairing: "orvlet:peer-broker-transitive-pairing",
  /** Renderer → Main: list active forwarded remote peer ports (specs/preview-loopback-tunnel.md). */
  PeerPortForwardsList: "orvlet:peer-port-forwards-list",
  /** Renderer → Main: open a local 127.0.0.1 forward to a remote peer's loopback port. */
  PeerPortForwardOpen: "orvlet:peer-port-forward-open",
  /** Renderer → Main: close a local 127.0.0.1 forward to a remote peer's loopback port. */
  PeerPortForwardClose: "orvlet:peer-port-forward-close",
  /** Renderer → Main: map a remote peer loopback preview URL onto a local ephemeral loopback port. */
  PeerPreviewUrlMap: "orvlet:peer-preview-url-map",
  /** Main → Renderer: active forwarded remote peer ports changed. */
  PeerPortForwardsChanged: "orvlet:peer-port-forwards-changed",
  /** Renderer → Main: the Remote control settings state (specs/remote-control.md). */
  RemoteControlGetState: "orvlet:remote-control-get-state",
  /** Renderer → Main: turn remote control on or off, choose the address and port. */
  RemoteControlConfigure: "orvlet:remote-control-configure",
  /** Renderer → Main: open a pairing session (code and QR code). */
  RemoteControlStartPairing: "orvlet:remote-control-start-pairing",
  /** Renderer → Main: end the pairing session. */
  RemoteControlCancelPairing: "orvlet:remote-control-cancel-pairing",
  RemoteControlSetTailscaleHttps: "orvlet:remote-control-set-tailscale-https",
  /** Renderer → Main: revoke a paired device. */
  RemoteControlRevokeDevice: "orvlet:remote-control-revoke-device",
  DeviceHostsCommand: "orvlet:device-hosts-command",
  RemoteControlSetPhoneAccess: "orvlet:remote-control-set-phone-access",
  RemoteControlPhoneOp: "orvlet:remote-control-phone-op",
  RemoteControlPhoneOpResult: "orvlet:remote-control-phone-op-result",
  /** Renderer → Main: the approved remote MCP clients (row 3060). */
  RemoteMcpListClients: "orvlet:remote-mcp-list-clients",
  /** Renderer → Main: revoke an approved remote MCP client; immediate. */
  RemoteMcpRevokeClient: "orvlet:remote-mcp-revoke-client",
  RemoteMcpSetAccess: "orvlet:remote-mcp-set-access",
  AppLockTotpStatus: "orvlet:app-lock-totp-status",
  AppLockTotpBegin: "orvlet:app-lock-totp-begin",
  AppLockTotpConfirm: "orvlet:app-lock-totp-confirm",
  AppLockTotpDisable: "orvlet:app-lock-totp-disable",
  AppLockTotpRegenerate: "orvlet:app-lock-totp-regenerate",
  AppLockTotpCheck: "orvlet:app-lock-totp-check",
  /** Main → Renderer: the Remote control settings state changed. */
  RemoteControlStateChanged: "orvlet:remote-control-state-changed",
  /** Main → Renderer: whether remote control runs and which of the window's tasks devices read. */
  RemoteControlWindowState: "orvlet:remote-control-window-state",
  /** Renderer → Main: the window's task list for paired devices. */
  RemoteControlPublishTasks: "orvlet:remote-control-publish-tasks",
  /** Renderer → Main: the projection of a task a paired device reads. */
  RemoteControlPublishTaskDetail: "orvlet:remote-control-publish-task-detail",
  /** Main → Renderer: an action a paired device asked for. */
  RemoteControlAction: "orvlet:remote-control-action",
  /** Renderer → Main: what a relayed remote action did. */
  RemoteControlActionResult: "orvlet:remote-control-action-result",
  /** Renderer → Main: replace the projects paired devices may start tasks in. */
  RemoteControlSetStartProjects: "orvlet:remote-control-set-start-projects",
  /** Main → Renderer: a task start a paired device asked for. */
  RemoteControlStart: "orvlet:remote-control-start",
  /** Renderer → Main: what a relayed task start did. */
  RemoteControlStartResult: "orvlet:remote-control-start-result",
  /** Renderer → Main: share an artifact version with paired devices (specs/remote-control-shared-artifacts-row1364.md). */
  RemoteControlSetArtifactShare: "orvlet:remote-control-set-artifact-share",
  /** Renderer → Main: stop sharing an artifact. */
  RemoteControlRevokeArtifactShare: "orvlet:remote-control-revoke-artifact-share",
  /** Main → Renderer: read a shared version or review a suggested change. */
  RemoteControlArtifactRequest: "orvlet:remote-control-artifact-request",
  /** Renderer → Main: the answer to an artifact request. */
  RemoteControlArtifactResult: "orvlet:remote-control-artifact-result",
  /** Renderer → Main: the read-only task links this Mac serves (specs/task-share-read-only-link-row3152.md). */
  TaskShareGetState: "orvlet:task-share-get-state",
  /** Renderer → Main: create a read-only link after the owner's explicit consent. */
  TaskShareCreate: "orvlet:task-share-create",
  /** Renderer → Main: stop a read-only link; access ends at once. */
  TaskShareRevoke: "orvlet:task-share-revoke",
  /** Main → Renderer: the enabled read-only links changed. */
  TaskShareStateChanged: "orvlet:task-share-state-changed",
  /** Main → Renderer: read the projection or one attachment for a link. */
  TaskShareReadRequest: "orvlet:task-share-read-request",
  /** Renderer → Main: the answer to a read-only link read. */
  TaskShareReadResult: "orvlet:task-share-read-result",
  /** Renderer → Main: where the `orvlet` command link can go and what is there (specs/project-theme-cli.md). */
  CliLinkGetState: "orvlet:cli-link-get-state",
  /** Renderer → Main: install the `orvlet` command link in a folder, after a confirmation in Main. */
  CliLinkInstall: "orvlet:cli-link-install",
  /** Renderer → Main: remove an `orvlet` command link Orvlet wrote. */
  CliLinkRemove: "orvlet:cli-link-remove",
  /** Renderer → Main: the "Use Orvlet from other apps" state (specs/mcp-server-mode.md). */
  McpBridgeGetState: "orvlet:mcp-bridge-get-state",
  /** Renderer → Main: one bounded Bonjour browse for MCP servers (specs/bonjour-mcp-discovery.md). */
  McpDiscoveryBrowse: "orvlet:mcp-discovery-browse",
  /** Renderer → Main: MCP servers that ship inside the app, listed only (specs/media-edit-mcp.md). */
  McpBundledServers: "orvlet:mcp-bundled-servers",
  /** Renderer → Main: explicit Engine peer discovery (specs/orvlet-engine-cluster-discovery-v153-row-583.md). */
  OrvletEngineClusterDiscoveryBrowse: "orvlet:engine-cluster-discovery-browse",
  /** Renderer → Main: ring group state and commands (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md). */
  MlxRingGetState: "orvlet:mlx-ring-get-state",
  MlxRingCommand: "orvlet:mlx-ring-command",
  /** Main → renderer: the ring group state changed. */
  MlxRingStateChanged: "orvlet:mlx-ring-state-changed",
  /** Renderer → Main: one bounded Bonjour browse for Ollama / Orvlet Engine endpoints (specs/ollama-endpoint-pools.md). */
  LocalInferenceDiscoveryBrowse: "orvlet:local-inference-discovery-browse",
  /** Renderer → Main: sidecars state and commands; Main → Renderer: state changes (specs/sidecars.md). */
  SidecarsGetState: "orvlet:sidecars-get-state",
  SidecarsCommand: "orvlet:sidecars-command",
  SidecarsStateChanged: "orvlet:sidecars-state-changed",
  /** Renderer → Main: version, build and bundled release notes (specs/whats-new.md). */
  WhatsNewGet: "orvlet:whats-new-get",
  /** Renderer → Main: read other coding agents' local session histories, read-only (row 3117). */
  OtherAgentUsageScan: "orvlet:other-agent-usage-scan",
  /** Renderer → Main: choose a local OTLP/JSON trace file and summarize it (row 3204). */
  TraceSummaryOpen: "orvlet:trace-summary-open",
  /** Renderer → Main: the open source licence list and one entry's notice text (row 3130). */
  OpenSourceLicensesList: "orvlet:open-source-licenses-list",
  OpenSourceLicenseDetail: "orvlet:open-source-license-detail",
  /** Renderer → Main: check the signed release feed once (specs/manual-in-app-updates.md). */
  UpdatesCheck: "orvlet:updates-check",
  /** Renderer → Main: hardware buddy state and actions (specs/ble-hardware-buddy.md). */
  BleBuddyGetState: "orvlet:ble-buddy-get-state",
  BleBuddyScan: "orvlet:ble-buddy-scan",
  BleBuddyConnect: "orvlet:ble-buddy-connect",
  BleBuddyDisconnect: "orvlet:ble-buddy-disconnect",
  /** Renderer → Main: the wake-for-scheduled-tasks state (specs/scheduled-tasks.md). */
  WakeSchedulerGetState: "orvlet:wake-scheduler-get-state",
  /** Renderer → Main: the user's Schedule wakes click (macOS asks for an administrator password). */
  WakeSchedulerScheduleNow: "orvlet:wake-scheduler-schedule-now",
  /** Renderer → Main: the user's Remove wakes click (macOS asks for an administrator password). */
  WakeSchedulerRemove: "orvlet:wake-scheduler-remove",
  /** Renderer (main window) → Main: this window's task counts for the companion pet (specs/companion-pet-overlay.md). */
  CompanionPetReport: "orvlet:companion-pet-report",
  /** Overlay → Main: the pet was clicked. */
  CompanionPetActivate: "orvlet:companion-pet-activate",
  /** Overlay → Main: the current pet state. */
  CompanionPetGetState: "orvlet:companion-pet-get-state",
  /** Main → Overlay: the pet state changed. */
  CompanionPetState: "orvlet:companion-pet-state",
  /** Overlay → Main: send a message to the task whose recent reply is displayed. */
  CompanionPetSendMessage: "orvlet:companion-pet-send-message",
  /** Renderer → Main: pick an image for a custom pet. */
  CompanionPetChooseCustom: "orvlet:companion-pet-choose-custom",
  /** Renderer → Main: which hardware keypad keys are registered (specs/hardware-keypad-adapter.md). */
  HardwareKeypadStatus: "orvlet:hardware-keypad-status",
  /** Renderer → Main: which Office apps are installed (specs/office-document-bridge.md). */
  OfficeAppsInstalled: "orvlet:office-apps-installed",
  /** Renderer → Main: open a local document in Word, Excel or PowerPoint. */
  OfficeOpenDocument: "orvlet:office-open-document",
  /** Explicit per-user Office task-pane setup; never changes certificate trust. */
  OfficeAddinSetup: "orvlet:office-addin-setup",
  /** Renderer → Main: write a tracked-revision .docx export (specs/docx-tracked-revisions-row1480.md). */
  OfficeTrackedRevisionExport: "orvlet:office-tracked-revision-export",
  /** Renderer → Main: pick an image for the custom Dock icon (specs/dock-icon-customization.md). */
  DockIconChooseCustom: "orvlet:dock-icon-choose-custom",
  /** Renderer → Main: download and verify the release found by the last check. */
  UpdatesDownload: "orvlet:updates-download",
  /** Renderer → Main: show the verified download in Finder. */
  UpdatesReveal: "orvlet:updates-reveal",
  /** Renderer → Main: open the verified disk image (the user installs from it). */
  UpdatesOpen: "orvlet:updates-open",
  /** Renderer → Main: install the verified download and restart (specs/manual-in-app-updates.md). */
  UpdatesInstall: "orvlet:updates-install",
  /** Main → Renderer: the install journey changed. */
  UpdatesInstallProgress: "orvlet:updates-install-progress",
  /** Main → Renderer: the automatic check found a newer verified release (specs/manual-in-app-updates.md). */
  UpdatesAvailable: "orvlet:updates-available",
  /** Renderer → Main: the user dismissed the notice for a version. */
  UpdatesDismiss: "orvlet:updates-dismiss",
  /** Renderer → Main: the install result stored before the last relaunch, returned once. */
  UpdatesInstallResult: "orvlet:updates-install-result",
  /** Renderer → Main: the Spotlight index state (specs/shortcuts-and-spotlight.md). */
  SpotlightGetState: "orvlet:spotlight-get-state",
  /** Renderer → Main: turn the Spotlight index of recent task titles on or off. */
  SpotlightConfigure: "orvlet:spotlight-configure",
  /** Main → Renderer: the Spotlight index state changed. */
  SpotlightStateChanged: "orvlet:spotlight-state-changed",
  /** Renderer → Main: this window's recent tasks per project, while the index is on. */
  SpotlightReportTasks: "orvlet:spotlight-report-tasks",
  /** Main → Renderer: a Search tasks shortcut; open the task search with this text. */
  ShortcutOpenSearch: "orvlet:shortcut-open-search",
  /** Main → Renderer: open a settings section (only "whatsNew", from Help → What's New). */
  OpenSettingsSection: "orvlet:open-settings-section",
  /** Renderer → Main: turn "Use Orvlet from other apps" on or off. */
  McpBridgeConfigure: "orvlet:mcp-bridge-configure",
  /** Main → Renderer: the "Use Orvlet from other apps" state changed. */
  McpBridgeStateChanged: "orvlet:mcp-bridge-state-changed",
  /** Renderer → Main: this window's bridge host is mounted and answers requests. */
  McpBridgeHostReady: "orvlet:mcp-bridge-host-ready",
  /** Main → Renderer: a bridge request for this window to answer. */
  McpBridgeRequest: "orvlet:mcp-bridge-request",
  /** Renderer → Main: the answer to a bridge request. */
  McpBridgeResponse: "orvlet:mcp-bridge-response",
  /** Renderer → Main: this window answers MCP tool calls from the Engine API (specs/engine-api-mcp-tools.md). */
  ApiToolHostReady: "orvlet:api-tool-host-ready",
  /** Main → Renderer: list a server's tools or run one call for an API key. */
  ApiToolRequest: "orvlet:api-tool-request",
  /** Main → Renderer: drop a request (timed out, cancelled, the engine restarted). */
  ApiToolCancel: "orvlet:api-tool-cancel",
  /** Renderer → Main: the answer to an API tool request. */
  ApiToolResponse: "orvlet:api-tool-response",
  /** Renderer → Main (invoke): claim an approved call before running it; false means do not run. */
  ApiToolClaim: "orvlet:api-tool-claim",
  /** Renderer → Main: give a claim back (the project's rules asked instead of running). */
  ApiToolUnclaim: "orvlet:api-tool-unclaim",
  /** Renderer → Main: this window answers video requests from the Engine API (row 1630). */
  ApiVideoHostReady: "orvlet:api-video-host-ready",
  /** Main → Renderer: one video operation on the key's project's media jobs. */
  ApiVideoRequest: "orvlet:api-video-request",
  /** Renderer → Main: the answer to an API video request. */
  ApiVideoResponse: "orvlet:api-video-response",
  /** Renderer → Main: the messaging channels state, never a token (specs/messaging-channels.md). */
  MessagingChannelsGetState: "orvlet:messaging-channels-get-state",
  /** Renderer → Main: a Settings command for messaging channels. */
  MessagingChannelsCommand: "orvlet:messaging-channels-command",
  /** Main → Renderer: the messaging channels state changed. */
  MessagingChannelsStateChanged: "orvlet:messaging-channels-state-changed",
  /** Renderer → Main: this window's messaging channels host is mounted and answers requests. */
  MessagingChannelsHostReady: "orvlet:messaging-channels-host-ready",
  /** Main → Renderer: a request from a chat for this window to carry out. */
  MessagingChannelsRequest: "orvlet:messaging-channels-request",
  /** Renderer → Main: the answer to a messaging channels request. */
  MessagingChannelsResponse: "orvlet:messaging-channels-response",
  /** Main → Renderer: the tasks whose replies stream to a chat. */
  MessagingChannelsWindowState: "orvlet:messaging-channels-window-state",
  /** Renderer → Main: the projection of a watched task. */
  MessagingChannelsTaskReport: "orvlet:messaging-channels-task-report",
  /** Renderer → Main: drag a local file out of the app (webContents.startDrag). */
  StartFileDrag: "orvlet:start-file-drag",
  /** Renderer → Main: read the operating system's Open at login state. */
  GetOpenAtLogin: "orvlet:get-open-at-login",
  /** Renderer → Main: register or remove the login item. */
  SetOpenAtLogin: "orvlet:set-open-at-login",
  /** Renderer → Main: Exporting the log (packing) ~/.orvlet/v2 and external agent The Diary zip and in Finder Showing in) */
  ExportLogs: "orvlet:export-logs",
  /** Renderer → Main: local support bundle (specs/support-bundle-row-1022.md); nothing is uploaded. */
  PickSupportBundleFiles: "orvlet:support-bundle-pick-files",
  PreviewSupportBundle: "orvlet:support-bundle-preview",
  SaveSupportBundle: "orvlet:support-bundle-save",
  OpenSupportBundle: "orvlet:support-bundle-open",
  SaveSupportBundleDraft: "orvlet:support-bundle-save-draft",
  /** Renderer → Main: a fresh redacted bundle for guided triage, written without a picker (row 3170). */
  ExportTriageSupportBundle: "orvlet:support-bundle-triage-export",
  GetPerformanceTraceState: "orvlet:performance-trace-state",
  ControlPerformanceTrace: "orvlet:performance-trace-control",
  PerformanceTraceStateChanged: "orvlet:performance-trace-state-changed",
  /** Renderer → Main: Remove the current window as a feedback attachment */
  CaptureBrowserGuestPage: "orvlet:capture-browser-guest-page",
  GetLocalBrowserPreviewResources: "orvlet:browser-local-preview-resources",
  LoadLocalBrowserPreview: "orvlet:browser-view-load-url",
  CaptureWindowScreenshot: "orvlet:capture-window-screenshot",
  /**
   * Renderer → Main: `<webview>` guest dom-ready The post report webContentsId,
   * main using BrowserGuestManager attach to be guest (fire-and-forget). CDP-on-guest pivot.
   */
  BrowserViewAttachGuest: "orvlet:browser-view-attach-guest",
  /** Renderer → Main: rebuilt `<webview>` The old starts to break guest of CDP. */
  BrowserViewDetachGuest: "orvlet:browser-view-detach-guest",
  /** Renderer → Main: User is clearly closed Browser tab. */
  BrowserViewCloseTabFromRenderer: "orvlet:browser-view-close-tab-from-renderer",
  /** Renderer → Main: Reported Browser tab residency/display facts. */
  BrowserViewReportResidency: "orvlet:browser-view-report-residency",
  /** Renderer → Main: designated generation of guest has been removed. */
  BrowserViewSuspendReady: "orvlet:browser-view-suspend-ready",
  /** Renderer → Main: User access suspended tab, Request for recovery. */
  BrowserViewRevealVerification: "orvlet:browser-view-reveal-verification",
  /** Main → Renderer: the masked credential prompt or its end (specs/browser-credential-fill-v153-row1376.md). */
  BrowserCredentialFillPrompt: "orvlet:browser-credential-fill-prompt",
  /** Main → Renderer: a tab's page observation paused or resumed after a credential fill. */
  BrowserCredentialGuard: "orvlet:browser-credential-guard",
  /** Renderer → Main, dedicated route: the user's Fill once value or Cancel. Never via the Host. */
  BrowserCredentialFillSubmit: "orvlet:browser-credential-fill-submit",
  /** Renderer → Main: saved account names for a pending fill's origin (never a password). */
  BrowserCredentialSavedAccounts: "orvlet:browser-credential-saved-accounts",
  /** Renderer → Main, dedicated route: fill a pending request with a saved password; Main reads it. */
  BrowserCredentialFillFromSaved: "orvlet:browser-credential-fill-from-saved",
  /** Renderer → Main: Settings → Browser → Saved passwords (source and per-origin grants). */
  BrowserPasswordsState: "orvlet:browser-passwords-state",
  BrowserPasswordsRevoke: "orvlet:browser-passwords-revoke",
  BrowserPasswordsSetManager: "orvlet:browser-passwords-set-manager",
  /** Renderer → Main: Settings → Browser → Extensions (unpacked extensions of the shared profile). */
  BrowserExtensionsList: "orvlet:browser-extensions-list",
  BrowserExtensionsAdd: "orvlet:browser-extensions-add",
  BrowserExtensionsSetEnabled: "orvlet:browser-extensions-set-enabled",
  BrowserExtensionsRemove: "orvlet:browser-extensions-remove",
  /** Attention supervision (specs/browser-use.md, row 1531): enroll or stop supervising a session. */
  BrowserAttentionEnroll: "orvlet:browser-attention-enroll",
  /** The human Resume control of a supervised session; names the pause and the displayed page. */
  BrowserAttentionResume: "orvlet:browser-attention-resume",
  /** Ask Main for the current supervision state (also pushed on every change). */
  BrowserAttentionQuery: "orvlet:browser-attention-query",
  /** Main → owner window: the supervision state changed (push). */
  BrowserAttentionState: "orvlet:browser-attention-state",
  /** Renderer → Main: the human Resume browser access control. */
  BrowserCredentialAccessResume: "orvlet:browser-credential-access-resume",
  BrowserViewEnsureResident: "orvlet:browser-view-ensure-resident",
  /** Renderer → Main: to read workspace/task ♪ The persistence ♪ logical shells. */
  BrowserViewRestoreTabs: "orvlet:browser-view-restore-tabs",
  /** Renderer → Main: open a temporary signed-out browser session (specs/browser-use.md). */
  BrowserViewOpenTemporarySession: "orvlet:browser-view-open-temporary-session",
  /** Renderer → Main: the last tab of a temporary session this window opened closed. */
  BrowserViewEndTemporarySession: "orvlet:browser-view-end-temporary-session",
  /** Renderer → Main: the separate explicit choice that copies a temporary session's sign-ins. */
  BrowserTemporarySessionPromote: "orvlet:browser-temporary-session-promote",
  /** Renderer → Main: The free size/Write the goal back guest viewport */
  BrowserViewUpdateViewport: "orvlet:browser-view-update-viewport",
  /** Renderer → Main: emulate prefers-color-scheme for one browser tab (null = system). */
  BrowserViewSetColorScheme: "orvlet:browser-view-set-color-scheme",
  /** Renderer → Main: pause/resume relayed agent Input.* while the user picks an element. */
  BrowserViewSetHumanPicking: "orvlet:browser-view-set-human-picking",
  /** Renderer → Main: toggle a local read-only preview for the selected attached agent browser tab. */
  BrowserViewTogglePictureInPicture: "orvlet:browser-view-toggle-picture-in-picture",
  /** Embedded Browser preload → Main: Origin on the website Dialog Sync requests for reliable system box before creating. */
  EmbeddedBrowserJavaScriptDialog: "orvlet:embedded-browser-javascript-dialog",
  /** Renderer → Main: Automatically detect local Chrome profile data for one-time import into embedded browser storage. */
  ImportChromeBrowserData: "orvlet:import-chrome-browser-data",
  /** Renderer → Main: Clean the built-in browser cache or all site data. */
  ClearEmbeddedBrowserData: "orvlet:clear-embedded-browser-data",
  /** Renderer → Main: after a deletion, rewrite the app's localStorage files so removed values leave the disk. */
  PurgeLocalStorageResidue: "orvlet:purge-local-storage-residue",
  /** Renderer → Main: read the status of the user's Chrome connection (specs/browser-use.md). */
  GetUserChromeStatus: "orvlet:get-user-chrome-status",
  /** Renderer → Main: start Chrome with Orvlet's dedicated profile and connect to it. */
  LaunchUserChrome: "orvlet:launch-user-chrome",
  /** Renderer → Main: connect to a Chrome the user started with a loopback debugging port. */
  ConnectUserChrome: "orvlet:connect-user-chrome",
  /** Renderer → Main: prepare a one-time local pairing code for the unpacked Chrome extension. */
  PrepareUserChromeExtension: "orvlet:prepare-user-chrome-extension",
  /** Renderer → Main: allow the agent to use one site (origin) in the user's Chrome. */
  GrantUserChromeSite: "orvlet:grant-user-chrome-site",
  /** Renderer → Main: withdraw the agent's access to one site in the user's Chrome. */
  RevokeUserChromeSite: "orvlet:revoke-user-chrome-site",
  /** Renderer → Main: close the connection to the user's Chrome (Chrome keeps running). */
  DisconnectUserChrome: "orvlet:disconnect-user-chrome",
  /** Renderer → Main: list the open tabs of the paired browser extension (user opened the mention panel). */
  ListUserBrowserTabs: "orvlet:list-user-browser-tabs",
  /** Renderer → Main: read the text of one open tab after the user chose "Include page text". */
  GetUserBrowserTabText: "orvlet:get-user-browser-tab-text",
  /** Main → Renderer: the user chose a page context-menu share in their browser. */
  UserBrowserPageShared: "orvlet:user-browser-page-shared",
  /** Main → Renderer: the user's Chrome connection status changed. */
  UserChromeStatusChanged: "orvlet:user-chrome-status-changed",
  /** Renderer → Main: Find out the number of sessions on the desktop */
  GetDesktopSessionActivity: "orvlet:get-desktop-session-activity",
  /** Renderer → Main: Read the current window page to shorten the archive */
  GetDesktopZoomLevel: "orvlet:get-desktop-zoom-level",
  /** Main → Renderer: Current window page shortened archive changes */
  DesktopZoomLevelChanged: "orvlet:desktop-zoom-level-changed",
  /** Renderer → Main: Read the development stdio tap proxy The connection state */
  GetOrvletStdioTapDevState: "orvlet:get-orvlet-stdio-tap-dev-state",
  /** Main → Renderer: local setting.json has been main Process Updates */
  SettingsChanged: "orvlet:settings-changed",
  /** Main → Renderer: The application language has been changed */
  ApplicationLocaleChanged: "orvlet:application-locale-changed",
  /** Renderer → Main: Read the host system language */
  GetSystemLocale: "orvlet:get-system-locale",
  /** Renderer → Main: Computer Use support and macOS permission state */
  GetComputerUseStatus: "orvlet:computer-use-status",
  /** Renderer → Main: show the system prompt for a Computer Use permission */
  RequestComputerUsePermission: "orvlet:computer-use-request-permission",
  /** Renderer → Main: open the System Settings pane for a Computer Use permission */
  OpenComputerUsePermissionSettings: "orvlet:computer-use-open-permission-settings",
  /** Renderer → Main: stop Computer Use immediately */
  StopComputerUse: "orvlet:computer-use-stop",
  /** Main → Renderer: Computer Use status changed (active app, permissions) */
  ComputerUseStatusChanged: "orvlet:computer-use-status-changed",
  /** Main → Renderer: a live preview frame of the window Computer Use acts on (specs/computer-use.md) */
  ComputerUsePreviewFrame: "orvlet:computer-use-preview-frame",
  /** Main → Renderer: the live preview state */
  ComputerUsePreviewState: "orvlet:computer-use-preview-state",
  /** Renderer → Main: read the live preview state */
  GetComputerUsePreviewState: "orvlet:computer-use-get-preview-state",
  /** Renderer → Main: whether this window shows the expanded preview panel */
  SetComputerUsePreviewWanted: "orvlet:computer-use-set-preview-wanted",
  /** Main → Renderer: an Appshot (or why none was taken) for the composer (specs/appshots.md) */
  AppshotDelivered: "orvlet:appshot-delivered",
  /** Renderer → Main: whether the Appshots shortcut is registered */
  GetAppshotStatus: "orvlet:appshot-status",
  /** Renderer → Main: capture the window in front for one voice utterance (specs/voice-screen-context.md) */
  CaptureVoiceScreenContext: "orvlet:voice-screen-context",
  /** Renderer → Main: pick a recording and transcribe it on this Mac (specs/meeting-notes.md) */
  IsMeetingCaptureActive: "orvlet:is-meeting-capture-active",
  StartMeetingCapture: "orvlet:start-meeting-capture",
  ReadMeetingCapture: "orvlet:read-meeting-capture",
  /** Main → Renderer: the menu bar's meeting transcript start/stop switch (specs/meetings.md, row 2524). */
  MeetingTranscriptCommand: "orvlet:meeting-transcript-command",
  TranscribeMeetingRecording: "orvlet:meeting-notes-transcribe",
  /** Renderer → Main: save a deleted chat as a task bundle file and move it to the Trash (specs/recoverable-deletes.md) */
  TrashTaskRecord: "orvlet:trash-task-record",
  /** Renderer → Main: move that recording to the Trash when the user asked for it */
  DiscardMeetingRecording: "orvlet:meeting-notes-discard",
  /** Renderer → Main: pick a recording, its transcript and an output file, then save word timings (specs/local-transcript-alignment.md) */
  AlignTranscriptFile: "orvlet:align-transcript-file",
  /** Renderer → Main: scan chosen document images to a searchable PDF (specs/document-scan-pdf.md) */
  ListDocumentScanCameras: "orvlet:document-scan-list-cameras",
  CaptureDocumentScanCamera: "orvlet:document-scan-capture-camera",
  ChooseDocumentScanImages: "orvlet:document-scan-choose",
  RunDocumentScan: "orvlet:document-scan-run",
  CancelDocumentScan: "orvlet:document-scan-cancel",
  SaveDocumentScan: "orvlet:document-scan-save",
  DiscardDocumentScan: "orvlet:document-scan-discard",
  /** Main → the requesting window: pages finished in a running scan */
  DocumentScanProgress: "orvlet:document-scan-progress",
  /** Renderer → Main: whether local Touch ID app lock can be used (specs/desktop-app-lock-v153-row-1025.md). */
  GetAppLockAvailability: "orvlet:app-lock-availability",
  /** Opens a reviewed trusted-contact draft in Mail or Messages (specs/trusted-contact.md). */
  PrepareTrustedContactDraft: "orvlet:trusted-contact-draft",
  /** Renderer → Main: the Touch ID gating SSH agent's state (specs/touch-id-ssh-auth.md) */
  GetSshTouchIdAgentStatus: "orvlet:ssh-touch-id-agent-status",
  GetOrvletPromptCacheEncryption: "orvlet:prompt-cache-encryption-status",
  RotateOrvletPromptCacheKey: "orvlet:prompt-cache-encryption-rotate",
  /** Renderer → Main: the loaded Flint model's retained prefill checkpoints (row 2161) */
  GetOrvletFlintCheckpoints: "orvlet:flint-checkpoints-status",
  SetOrvletFlintCheckpoints: "orvlet:flint-checkpoints-set",
  ListSshTouchIdAgentKeys: "orvlet:ssh-touch-id-agent-keys",
  /** Renderer → Main: list or create Secure Enclave SSH keys (specs/ssh-agent-secure-enclave-v153-row-1155.md) */
  ManageSshSecureEnclaveKeys: "orvlet:ssh-secure-enclave-keys",
  /** Renderer → Main: fetch a link preview card (specs/link-previews.md) */
  FetchLinkPreview: "orvlet:link-preview-fetch",
  /** Renderer → Main: fetch an approved remote image/audio/video URL through the media URL guard (specs/media-url-fetch-guard.md) */
  FetchMediaUrl: "orvlet:media-url-fetch",
  /** Renderer → Main: end every kept provider host (specs/persistent-provider-hosts.md) */
  EndAllProviderHosts: "orvlet:provider-hosts-end-all",
  /** Live session sharing (specs/collab.md). Renderer → Main: the host's state */
  CollabGetState: "orvlet:collab-get-state",
  /** Renderer → Main: start sharing a task */
  CollabStart: "orvlet:collab-start",
  /** Renderer → Main: stop sharing */
  CollabStop: "orvlet:collab-stop",
  /** Renderer → Main: let the guest send prompts (this session only) */
  CollabSetAllowPrompts: "orvlet:collab-set-allow-prompts",
  /** Renderer → Main: remove the guest */
  CollabRemoveGuest: "orvlet:collab-remove-guest",
  /** Renderer → Main: replace the pairing code */
  CollabRenewCode: "orvlet:collab-renew-code",
  /** Main → Renderer: the host's state changed */
  CollabStateChanged: "orvlet:collab-state-changed",
  /** Renderer → Main: the redacted projection of the shared task */
  CollabPublishTask: "orvlet:collab-publish-task",
  /** Main → Renderer: a prompt the guest asked to send */
  CollabGuestPrompt: "orvlet:collab-guest-prompt",
  /** Renderer → Main: what a guest prompt did */
  CollabGuestPromptResult: "orvlet:collab-guest-prompt-result",
  /** Renderer → Main: a file is open for co-editing (specs/collab-coediting.md) */
  CollabDocOpen: "orvlet:collab-doc-open",
  /** Renderer → Main: co-editing ended */
  CollabDocClose: "orvlet:collab-doc-close",
  /** Renderer → Main: the host's co-editing messages for the guest */
  CollabDocToGuest: "orvlet:collab-doc-to-guest",
  /** Main → Renderer: the guest's co-editing messages */
  CollabDocFromGuest: "orvlet:collab-doc-from-guest",
  /** Renderer → Main: set one guest's role (specs/collab-group-conversation-row1477.md) */
  CollabSetGuestRole: "orvlet:collab-set-guest-role",
  /** Renderer → Main: the host's message to the people thread */
  CollabPostHostMessage: "orvlet:collab-post-host-message",
  /** Renderer → Main: the text of a guest's attachment, for Copy */
  CollabAttachmentText: "orvlet:collab-attachment-text",
  /** Main → Renderer: one held guest-request upload (specs/collab-guest-inbox-row3155.md) */
  CollabInboxUpload: "orvlet:collab-inbox-upload",
  /** Main → Renderer: the guest disconnected; cancel that request if it was held */
  CollabInboxCancel: "orvlet:collab-inbox-cancel",
  /** Renderer → Main: what the task's inbox owner did with the upload */
  CollabInboxHoldResult: "orvlet:collab-inbox-hold-result",
  /** Renderer → Main: this Orvlet's join of another host's conversation */
  CollabPeerGetState: "orvlet:collab-peer-get-state",
  CollabPeerJoin: "orvlet:collab-peer-join",
  CollabPeerPost: "orvlet:collab-peer-post",
  CollabPeerAttachment: "orvlet:collab-peer-attachment",
  CollabPeerLeave: "orvlet:collab-peer-leave",
  /** Main → Renderer: the join's state changed */
  CollabPeerStateChanged: "orvlet:collab-peer-state-changed",
  /** Member-scoped shared projects (specs/project-share-members-row1478.md). Renderer → Main */
  ProjectShareGetState: "orvlet:project-share-get-state",
  ProjectShareStart: "orvlet:project-share-start",
  ProjectShareStop: "orvlet:project-share-stop",
  ProjectShareSetRole: "orvlet:project-share-set-role",
  ProjectShareRemoveMember: "orvlet:project-share-remove-member",
  ProjectShareRenewCode: "orvlet:project-share-renew-code",
  ProjectShareSetPerson: "orvlet:project-share-set-person",
  /** Renderer → Main: the projection of one shared task */
  ProjectSharePublishTask: "orvlet:project-share-publish-task",
  /** Renderer → Main: what a relayed member request did */
  ProjectShareResult: "orvlet:project-share-result",
  /** Main → Renderer */
  ProjectShareStateChanged: "orvlet:project-share-state-changed",
  ProjectShareRequest: "orvlet:project-share-request",
  /** LAN member relay for guardian links and lessons (specs/lan-member-relay.md). Renderer → Main */
  LanRelayGetState: "orvlet:lan-relay-get-state",
  LanRelayStart: "orvlet:lan-relay-start",
  LanRelayStop: "orvlet:lan-relay-stop",
  LanRelayIssueCode: "orvlet:lan-relay-issue-code",
  LanRelayRevoke: "orvlet:lan-relay-revoke",
  LanRelayNotify: "orvlet:lan-relay-notify",
  /** Renderer → Main: the Local Host's answer to a relayed member request */
  LanRelayResult: "orvlet:lan-relay-result",
  /** Main → Renderer */
  LanRelayStateChanged: "orvlet:lan-relay-state-changed",
  LanRelayRequest: "orvlet:lan-relay-request",
  /** Renderer → Main: voice input support, permissions and language availability (specs/voice-input.md) */
  GetVoiceStatus: "orvlet:voice-status",
  /** Renderer → Main: languages the on-device recognizer supports */
  ListVoiceLanguages: "orvlet:voice-languages",
  /** Renderer → Main: show the macOS prompt for the microphone or speech recognition (user click only) */
  RequestVoicePermission: "orvlet:voice-request-permission",
  /** Renderer → Main: open the System Settings privacy pane for a voice permission */
  OpenVoicePrivacySettings: "orvlet:voice-open-privacy-settings",
  /** Renderer → Main: ask macOS to download the on-device speech model for a language (user click only) */
  InstallVoiceLanguage: "orvlet:voice-install-language",
  /** Renderer → Main: start dictation; the calling window owns the session */
  StartVoiceDictation: "orvlet:voice-start",
  /** Renderer → Main: stop the caller's dictation and keep the final text */
  StopVoiceDictation: "orvlet:voice-stop",
  /** Renderer → Main: cancel the caller's dictation */
  CancelVoiceDictation: "orvlet:voice-cancel",
  /** Renderer → Main: effective voice language, punctuation and shortcuts (Quick Entry panel) */
  GetVoicePreferences: "orvlet:voice-preferences",
  /** Main → Renderer: transcript and end events of the session this window started */
  VoiceDictationEvent: "orvlet:voice-event",
  /** Renderer → Main: start voice conversation mode; the calling window owns it (specs/voice-conversation.md) */
  StartVoiceConversation: "orvlet:voice-conversation-start",
  /** Renderer → Main: end the caller's voice conversation (the mic closes) */
  StopVoiceConversation: "orvlet:voice-conversation-stop",
  /** Main → Renderer: activity, transcript, utterance and end events of the caller's conversation */
  VoiceConversationEvent: "orvlet:voice-conversation-event",
  /** Renderer → Main: grant this window a video-only camera lease for its active voice conversation (specs/voice-camera-context-v153-row-1216.md) */
  StartVoiceCamera: "orvlet:voice-camera-start",
  /** Renderer → Main: revoke the caller's voice camera lease (idempotent) */
  StopVoiceCamera: "orvlet:voice-camera-stop",
  /** Renderer → Main: the user's VRM voice avatar character, or null (specs/voice-avatar.md, "VRM 3D character from disk") */
  GetVoiceAvatarCharacter: "orvlet:voice-avatar-character-get",
  /** Renderer → Main: show the open dialog for a .vrm file; Main checks and copies it */
  ChooseVoiceAvatarCharacter: "orvlet:voice-avatar-character-choose",
  /** Renderer → Main: the copied character's bytes after a SHA-256 re-check, or null */
  ReadVoiceAvatarCharacter: "orvlet:voice-avatar-character-read",
  /** Renderer → Main: delete the copied character (the bundled face is shown again) */
  RemoveVoiceAvatarCharacter: "orvlet:voice-avatar-character-remove",
  /** Renderer → Main: whether the microphone is open and why, and the wake word state */
  GetVoiceMicState: "orvlet:voice-mic-state-get",
  /** Main → every window: the microphone state changed */
  VoiceMicState: "orvlet:voice-mic-state",
  /** Main → the focused (else last focused) window: "Hey Orvlet" was heard */
  VoiceWake: "orvlet:voice-wake",
  /** Renderer → Main: the connected microphones, listed by the voice helper (specs/voice-input.md) */
  ListVoiceInputDevices: "orvlet:voice-input-devices",
  /** Renderer → Main: the last dictations' final text, kept in Main's memory only */
  GetVoiceRecentDictations: "orvlet:voice-recent-dictations",
  /** Renderer → Main: forget the recent dictations */
  ClearVoiceRecentDictations: "orvlet:voice-clear-recent-dictations",
  /** Main → the front window: the system-wide voice mode shortcut was pressed (specs/voice-conversation.md) */
  VoiceModeToggle: "orvlet:voice-mode-toggle",
  /** Renderer → Main: whether the system-wide voice mode shortcut is registered */
  GetVoiceModeShortcutStatus: "orvlet:voice-mode-shortcut-status",
  /** Renderer → Main: whether the system-wide dictation shortcut is registered */
  GetGlobalDictationShortcutStatus: "orvlet:global-dictation-shortcut-status",
  /** Renderer → Main: installed Apple voices the Orvlet Engine speaks with (starts the engine; user action) */
  ListEngineVoices: "orvlet:engine-voices",
  GetPersonalVoiceAuthorization: "orvlet:engine-personal-voice-status",
  AuthorizePersonalVoice: "orvlet:engine-personal-voice-authorize",
  /** Renderer → Main: render one Read aloud chunk as WAV with an Orvlet Engine voice */
  SynthesizeEngineSpeech: "orvlet:engine-speech",
  /** Renderer → Main: cancel that window's in-flight local speech rendering. */
  CancelEngineSpeech: "orvlet:engine-speech-cancel",
  /** Renderer → Main: local speech routes run by `orvlet speech` (specs/local-speech-routes.md, "Desktop") */
  SynthesizeLocalSpeech: "orvlet:local-speech-say",
  CancelLocalSpeech: "orvlet:local-speech-cancel",
  ListKokoroVoices: "orvlet:local-speech-kokoro-voices",
  DiscoverOpenSpeechModels: "orvlet:local-speech-open-models",
  ListVoiceProfiles: "orvlet:voice-profiles-list",
  CreateVoiceProfile: "orvlet:voice-profiles-create",
  DeleteVoiceProfile: "orvlet:voice-profiles-delete",
  ChooseVoiceProfileClip: "orvlet:voice-profiles-choose-clip",
  StartVoiceProfileRecording: "orvlet:voice-profiles-record",
  /** Renderer → Main: designed voices (row 1636); a design is cancelled with CancelLocalSpeech. */
  DesignVoice: "orvlet:designed-voices-design",
  ListVoicePreviews: "orvlet:designed-voices-previews",
  ReadVoicePreviewSample: "orvlet:designed-voices-preview-sample",
  DiscardVoicePreview: "orvlet:designed-voices-discard",
  SaveDesignedVoice: "orvlet:designed-voices-save",
  ListDesignedVoices: "orvlet:designed-voices-list",
  RenameDesignedVoice: "orvlet:designed-voices-rename",
  DeleteDesignedVoice: "orvlet:designed-voices-delete",
  /** Renderer → Main: the neural speech model's state (starts the engine; Settings → Voice) */
  GetNeuralSpeechStatus: "orvlet:neural-speech-status",
  /** Renderer → Main: the user's Download action for the neural speech model */
  InstallNeuralSpeech: "orvlet:neural-speech-install",
  /** Renderer → Main: cancel the neural speech model download */
  CancelNeuralSpeechInstall: "orvlet:neural-speech-cancel",
  /** Renderer → Main: delete the installed neural speech model */
  RemoveNeuralSpeech: "orvlet:neural-speech-remove",
  /** Renderer → Main: the speaker diarization model's state (starts the engine; Settings → Voice) */
  GetSpeakerDiarizationStatus: "orvlet:speaker-diarization-status",
  /** Renderer → Main: the user's Download action for the speaker diarization model */
  InstallSpeakerDiarization: "orvlet:speaker-diarization-install",
  /** Renderer → Main: cancel the speaker diarization model download */
  CancelSpeakerDiarizationInstall: "orvlet:speaker-diarization-cancel",
  /** Renderer → Main: delete the speaker diarization model (voiceprints are kept) */
  RemoveSpeakerDiarization: "orvlet:speaker-diarization-remove",
  /** Renderer → Main: pick a recording and identify its speakers on this Mac */
  IdentifySpeakers: "orvlet:speaker-identify",
  /** Renderer → Main: stop the running speaker identification */
  CancelSpeakerIdentification: "orvlet:speaker-identify-cancel",
  /** Main → Renderer: streamed speakers and segments while a recording is analysed (row 2633) */
  SpeakerIdentificationProgress: "orvlet:speaker-identify-progress",
  /** Renderer → Main: the saved voiceprints (never their vectors) */
  ListVoiceprints: "orvlet:voiceprints-list",
  /** Renderer → Main: save a detected speaker as a voiceprint after the user confirmed consent */
  SaveVoiceprint: "orvlet:voiceprint-save",
  RenameVoiceprint: "orvlet:voiceprint-rename",
  /** Renderer → Main: delete one voiceprint, or all of them */
  DeleteVoiceprint: "orvlet:voiceprint-delete",
  /** Renderer → Main: Stop thinking for a task's running Orvlet Engine request (never starts the engine) */
  EndEngineReasoning: "orvlet:engine-end-reasoning",
  /** Renderer → Main: Settings → Model library → Train (specs/train-and-export.md); one validated request */
  TrainAndExport: "orvlet:train-and-export",
  /** Renderer → Main: Specialists tab (specs/specialist-workbench.md); append to or read the local per-turn routing log */
  SpecialistRouting: "orvlet:specialist-routing",
  /** Renderer → Main: the 3D panel (specs/orvlet-engine-row567-3d-generation.md): models, generate, list, read, reveal */
  EngineScenes3d: "orvlet:engine-scenes3d",
  EnginePromptEnhance: "orvlet:engine-prompt-enhance",
  /** Renderer → Main: per-mention token cost with the selected local model and its summary (specs/file-mention-modes.md, row 2781) */
  EngineFileMention: "orvlet:engine-file-mention",
  /** Renderer → Main: Images panel generation with the chosen image model (specs/orvlet-engine-images.md) */
  GenerateEngineImage: "orvlet:engine-image-generate",
  /** Renderer → Main: cancel the caller's image generation */
  CancelEngineImage: "orvlet:engine-image-cancel",
  /** Main → Renderer: progress of the caller's image generation */
  EngineImageProgress: "orvlet:engine-image-progress",
  /** Renderer → Main: the images in the engine's images folder */
  ListEngineImages: "orvlet:engine-image-list",
  /** Renderer → Main: one engine image as a data URL */
  ReadEngineImage: "orvlet:engine-image-read",
  /** Renderer → Main: save a copy of an engine image (save dialog) */
  SaveEngineImage: "orvlet:engine-image-save",
  /** Renderer → Main: copy an engine image to the clipboard */
  CopyEngineImage: "orvlet:engine-image-copy",
  /** Renderer → Main: show an engine image in Finder */
  RevealEngineImage: "orvlet:engine-image-reveal",
  /** Renderer → Main: image workspace history and reusable designs (specs/orvlet-engine-image-editing.md) */
  EngineImageWorkspace: "orvlet:engine-image-workspace",
  /** Renderer → Main: choose a ControlNet control PNG in the platform picker; Main keeps the bytes */
  PickEngineControlImage: "orvlet:engine-image-control-pick",
  /** Renderer → Main: choose reference images for conditioning (row 2691); Main keeps the bytes */
  PickEngineImageReferences: "orvlet:engine-image-references-pick",
  /** Renderer → Main: Apple data connector support and macOS privacy state (specs/apple-connectors.md) */
  GetAppleConnectorsStatus: "orvlet:apple-connectors-status",
  /** Renderer → Main: show the macOS privacy prompt for one Apple data connector */
  RequestAppleConnectorAccess: "orvlet:apple-connectors-request-access",
  /** Renderer → Main: open the System Settings privacy pane for one Apple data connector */
  OpenAppleConnectorPrivacySettings: "orvlet:apple-connectors-open-privacy-settings",
  OpenCalendarAccounts: "orvlet:open-calendar-accounts",
  /** Renderer → Main: running simulators and emulators for the device screen pane (specs/device-tools.md) */
  ListMobileDeviceScreens: "orvlet:mobile-device-screens-list",
  /** Renderer → Main: capture one device screen for the device screen pane */
  CaptureMobileDeviceScreen: "orvlet:mobile-device-screen-capture",
  /** Renderer → Main: the user's tap, swipe or key on an Android emulator in the device screen pane */
  SendMobileDeviceScreenInput: "orvlet:mobile-device-screen-input",
  /** Renderer → Main: start an iOS Simulator window stream owned by this renderer */
  StartMobileDeviceScreenStream: "orvlet:mobile-device-screen-stream-start",
  /** Renderer → Main: stop an iOS Simulator window stream owned by this renderer */
  StopMobileDeviceScreenStream: "orvlet:mobile-device-screen-stream-stop",
  /** Main → requesting renderer only: one iOS Simulator frame or stream error */
  MobileDeviceScreenStreamEvent: "orvlet:mobile-device-screen-stream-event",
  /** Renderer → Main: connect to a VNC server (specs/vnc-framebuffer-preview.md) */
  FramebufferConnect: "orvlet:framebuffer-connect",
  /** Renderer → Main: end a VNC session of this window */
  FramebufferDisconnect: "orvlet:framebuffer-disconnect",
  /** Renderer → Main: send the whole framebuffer of a session again */
  FramebufferRefresh: "orvlet:framebuffer-refresh",
  /** Renderer → Main (send): pointer input for a VNC session */
  FramebufferPointer: "orvlet:framebuffer-pointer",
  /** Renderer → Main (send): key input for a VNC session */
  FramebufferKey: "orvlet:framebuffer-key",
  /** Renderer → Main (send): the viewer drew the last frame (backpressure) */
  FramebufferAck: "orvlet:framebuffer-ack",
  /** Main → Renderer: framebuffer rectangles, resize and close of a VNC session */
  FramebufferEvent: "orvlet:framebuffer-event",
  /** Renderer → Main: the built-in browser download history (specs/browser-use.md) */
  BrowserDownloadsList: "orvlet:browser-downloads-list",
  BrowserDownloadsRemove: "orvlet:browser-downloads-remove",
  BrowserDownloadsClear: "orvlet:browser-downloads-clear",
  BrowserDownloadsReveal: "orvlet:browser-downloads-reveal",
  /** Main → Renderer: the download history changed */
  BrowserDownloadsChanged: "orvlet:browser-downloads-changed",
  /** Renderer → Main (invoke): the opt-in activity timeline: view, policy, delete (row 1829) */
  ActivityTimelineView: "orvlet:activity-timeline-view",
  ActivityTimelineSetPolicy: "orvlet:activity-timeline-set-policy",
  ActivityTimelineDelete: "orvlet:activity-timeline-delete",
  /** Main → Renderer: the timeline changed */
  ActivityTimelineChanged: "orvlet:activity-timeline-changed",
  /** Renderer → Main (invoke): simulator ownership events: booted, attached, detached, session archived (row 1808) */
  SimulatorLifecycleEvent: "orvlet:simulator-lifecycle-event",
  /** Renderer → Main: simulators with OS version and boot state for the device menu (row 1802) */
  SimulatorControlsMenu: "orvlet:simulator-controls-menu",
  /** Renderer → Main: a button, rotation, screenshot or recording request for one simulator (row 1802) */
  SimulatorControlsAction: "orvlet:simulator-controls-action",
  /** Renderer → Main (invoke): the user selects a screen region to attach (row 1844) */
  CaptureScreenRegion: "orvlet:capture-screen-region",
  /** Renderer → Main: the built-in browser's browsing history (row 1800) */
  BrowserHistoryList: "orvlet:browser-history-list",
  BrowserHistoryRecord: "orvlet:browser-history-record",
  BrowserHistorySetTitle: "orvlet:browser-history-set-title",
  BrowserHistoryRemove: "orvlet:browser-history-remove",
  BrowserHistoryClearRange: "orvlet:browser-history-clear-range",
  /** Main → Renderer: the browsing history changed */
  BrowserHistoryChanged: "orvlet:browser-history-changed",
  /** Renderer → Main: the built-in browser's "Keep cookies" option (row 1897) */
  BrowserKeepCookiesGet: "orvlet:browser-keep-cookies-get",
  BrowserKeepCookiesSet: "orvlet:browser-keep-cookies-set",
  /** Main → Renderer: the option changed (payload: boolean) */
  BrowserKeepCookiesChanged: "orvlet:browser-keep-cookies-changed",
  /** Renderer → Main: Chronicle status and deleting its entries (specs/chronicle-screen-memory.md) */
  ChronicleGetStatus: "orvlet:chronicle-status",
  ChronicleDeleteAll: "orvlet:chronicle-delete-all",
  /** Main → Renderer: Chronicle status changed */
  ChronicleStatusChanged: "orvlet:chronicle-status-changed",
  /** Renderer → Main: browser memory list, status and deletion (specs/browser-memory.md) */
  BrowserMemoryGetStatus: "orvlet:browser-memory-status",
  BrowserMemoryList: "orvlet:browser-memory-list",
  BrowserMemoryDeleteEntry: "orvlet:browser-memory-delete-entry",
  BrowserMemoryDeleteSite: "orvlet:browser-memory-delete-site",
  BrowserMemoryDeleteAll: "orvlet:browser-memory-delete-all",
  /** Main → Renderer: browser memory changed (status, entries) */
  BrowserMemoryStatusChanged: "orvlet:browser-memory-status-changed",
  /** Renderer → Main: the Ollama server Orvlet starts with chosen limits (specs/ollama-server-limits-row-626.md) */
  OllamaServerGetStatus: "orvlet:ollama-server-status",
  OllamaServerStart: "orvlet:ollama-server-start",
  OllamaServerStop: "orvlet:ollama-server-stop",
  /** Main → Renderer: that Ollama server's status changed */
  OllamaServerStatusChanged: "orvlet:ollama-server-status-changed",
  /** Renderer → Main: managed external engine installs (specs/managed-engine-installs-row-1631.md) */
  ManagedEnginesSetReleaseChannel: "orvlet:managed-engines-set-release-channel",
  ManagedEnginesResolveLatest: "orvlet:managed-engines-resolve-latest",
  ManagedEnginesRefreshExternal: "orvlet:managed-engines-refresh-external",
  ManagedEnginesPreviewExternal: "orvlet:managed-engines-preview-external",
  ManagedEnginesUpdateExternal: "orvlet:managed-engines-update-external",
  ManagedEnginesCheckUpdates: "orvlet:managed-engines-check-updates",
  ManagedEnginesGetStatus: "orvlet:managed-engines-status",
  ManagedEnginesPreview: "orvlet:managed-engines-preview",
  ManagedEnginesInstall: "orvlet:managed-engines-install",
  ManagedEnginesCancel: "orvlet:managed-engines-cancel",
  ManagedEnginesRollback: "orvlet:managed-engines-rollback",
  ManagedEnginesChooseModel: "orvlet:managed-engines-choose-model",
  ManagedEnginesStart: "orvlet:managed-engines-start",
  ManagedEnginesRemove: "orvlet:managed-engines-remove",
  ManagedEnginesStop: "orvlet:managed-engines-stop",
  ManagedEnginesOpenWebUi: "orvlet:managed-engines-open-web-ui",
  ManagedEnginesOpenLog: "orvlet:managed-engines-open-log",
  ManagedEnginesSetActive: "orvlet:managed-engines-set-active",
  ManagedEnginesInspectHealth: "orvlet:managed-engines-inspect-health",
  /** Main → Renderer: managed engines' status changed */
  ManagedEnginesStatusChanged: "orvlet:managed-engines-status-changed",
  /** Renderer → Main: in-app model acceleration component lifecycle (specs/acceleration-component-provenance-row3250.md) */
  AccelerationComponentsGetStatus: "orvlet:acceleration-components-status",
  AccelerationComponentsRecordConsent: "orvlet:acceleration-components-record-consent",
  AccelerationComponentsSetChannel: "orvlet:acceleration-components-set-channel",
  AccelerationComponentsPreview: "orvlet:acceleration-components-preview",
  AccelerationComponentsInstall: "orvlet:acceleration-components-install",
  AccelerationComponentsSelect: "orvlet:acceleration-components-select",
  AccelerationComponentsRollback: "orvlet:acceleration-components-rollback",
  AccelerationComponentsRemove: "orvlet:acceleration-components-remove",
  AccelerationComponentsInspectHealth: "orvlet:acceleration-components-inspect-health",
  /** Main → Renderer: acceleration components' status changed */
  AccelerationComponentsStatusChanged: "orvlet:acceleration-components-status-changed",
  /** Renderer → Main: the unified-memory lease broker (specs/unified-memory-lease-broker.md) */
  MemoryLeaseGetStatus: "orvlet:memory-lease-status",
  MemoryLeaseEnroll: "orvlet:memory-lease-enroll",
  MemoryLeaseUpdateEnrollment: "orvlet:memory-lease-update-enrollment",
  MemoryLeaseUnenroll: "orvlet:memory-lease-unenroll",
  MemoryLeaseUpdateSettings: "orvlet:memory-lease-update-settings",
  MemoryLeaseHold: "orvlet:memory-lease-hold",
  MemoryLeaseRelease: "orvlet:memory-lease-release",
  MemoryLeaseStartEngine: "orvlet:memory-lease-start-engine",
  /** Main → Renderer: the broker's status changed */
  MemoryLeaseStatusChanged: "orvlet:memory-lease-status-changed",
  /** Renderer → Main: record a demonstration (specs/demonstration-skill-recorder.md) */
  DemonstrationStart: "orvlet:demonstration-start",
  DemonstrationStop: "orvlet:demonstration-stop",
  DemonstrationNote: "orvlet:demonstration-note",
  DemonstrationGetStatus: "orvlet:demonstration-status",
  /** Renderer → Main: the latest finished recording, to attach it again */
  DemonstrationTakeLast: "orvlet:demonstration-take-last",
  /** Main → Renderer: recorder status, and a recording a limit ended */
  DemonstrationStatusChanged: "orvlet:demonstration-status-changed",
  DemonstrationFinished: "orvlet:demonstration-finished",
  /** Renderer → Main: take the MCP bundle files opened with the app (specs/mcp-bundles.md) */
  TakePendingMcpBundleFiles: "orvlet:mcp-bundle-take-pending-files",
  /** Main → Renderer: an MCP bundle file was opened with the app; take it with TakePendingMcpBundleFiles */
  McpBundleFilesOpened: "orvlet:mcp-bundle-files-opened",
  /** Main → Renderer (main window): files were opened with Orvlet; take them with TakeOpenedFiles (specs/dock-file-drop.md). */
  OpenedFilesAvailable: "orvlet:opened-files-available",
  /** Main → Renderer: run a selected-text Service action in this window's active workspace. */
  SelectedTextAiActionRequested: "orvlet:selected-text-ai-action-requested",
  /** Main → Renderer: cancel because the source Service disconnected or timed out. */
  SelectedTextAiActionCancelled: "orvlet:selected-text-ai-action-cancelled",
  /** Main → Renderer: whether a Replace selection was handed to the Service, or why not. */
  SelectedTextAiActionReplaceOutcome: "orvlet:selected-text-ai-action-replace-outcome",
  /** Renderer → Main: return bounded plain text to the requesting Services client. */
  CompleteSelectedTextAiAction: "orvlet:selected-text-ai-action-complete",
  /** Renderer → Main: the queued opened files (existing regular files only). */
  TakeOpenedFiles: "orvlet:opened-files-take",
  /** Renderer → Main: take the orvlet:// recipe and extension links addressed to this window (specs/orvlet-links.md) */
  TakePendingOrvletLinks: "orvlet:share-links-take-pending",
  /** Main → Renderer: an orvlet:// recipe or extension link arrived; take it with TakePendingOrvletLinks */
  OrvletLinksOpened: "orvlet:share-links-opened",
  /** Renderer → Main: Get the editor installed in the system/Terminal list (including icons) */
  GetInstalledEditors: "orvlet:get-installed-editors",
  /** Renderer → Main: Open the route with the specified editor */
  OpenInEditor: "orvlet:open-in-editor",
  /** Open / Reveal in Finder / Quick Look of a local file search result (specs/local-file-search.md). */
  LocalFileAction: "orvlet:local-file-action",
  TriggerHapticFeedback: "orvlet:trigger-haptic-feedback",
  /** Renderer → Main: edit the composer draft in the external editor (specs/external-editor.md) */
  EditTextInExternalEditor: "orvlet:edit-text-in-external-editor",
  /** Renderer → Main: Execute the desktop window level command */
  ExecuteDesktopCommand: "orvlet:execute-desktop-command",
  /** Renderer → Main: Synchronize the application menu language for rebuilding the original menu */
  SetApplicationLocale: "orvlet:set-application-locale",
  /** Renderer → Main: Synchronize the title bar bright dark for the original window control button coloring */
  SetTitleBarTheme: "orvlet:set-title-bar-theme",
  /** Renderer → Main: Bind/clear the macOS window document proxy path (MAC-04) */
  SetWindowRepresentedFilename: "orvlet:set-window-represented-filename",
  /** Renderer → Main: Open native print dialog for a printable document (MAC-09) */
  PrintDocument: "orvlet:print-document",
  /** Renderer → Main: Generate a bounded local Quick Look thumbnail (MAC-13) */
  GetLocalQuickLookThumbnail: "orvlet:get-local-quick-look-thumbnail",
  /** Main → Renderer: Open an indexed Spotlight collection, meeting note, or artifact (MAC-07) */
  SpotlightOpenContent: "orvlet:spotlight-open-content",
  /** Renderer → Main: Migration of the old version Common MCP configuration */
  MigrateLegacyCommonMcp: "orvlet:migrate-legacy-common-mcp",
} as const;

export type PlatformChannelName = (typeof PlatformChannels)[keyof typeof PlatformChannels];

// ============================================================================
// Inbounded WebView the channel — fixed guest preload ↔ embedder renderer
// ============================================================================

/** Electron `<webview>` of `sendToHost` / `ipc-message` The channel, not through main process. */
export const EmbeddedBrowserWebviewChannels = {
  /** Guest If you can’t continue to run in a direction, take the two-dimensional delta Transfer free size paintings. */
  WheelBoundary: "orvlet:embedded-browser-wheel-boundary",
} as const;

export interface EmbeddedBrowserWheelBoundaryPayload {
  deltaX: number;
  deltaY: number;
}

// ============================================================================
// Internal transmission channel — framework level communication
// ============================================================================
/** Internal transmission channels MessagePort Transmission of framework level communications. */
export const InternalChannels = {
  DatabaseStartupState: "orvlet:database-startup-state",
  DatabaseStartupControl: "orvlet:database-startup-control",
  /** main → renderer Transmitted MessagePort (through webContents.postMessage) */
  ServicePort: "orvlet:service-port",
  /** main → renderer sending the window Host of scoped MessagePort */
  ScopedServicePort: "orvlet:scoped-service-port",
  /** renderer → main: scoped MessagePort Registered and secure shift attachment */
  ScopedServicePortReady: "orvlet:scoped-service-port-ready",
  /** preload → renderer: The main process has confirmed the system notification display, renderer Can play a sound */
  TaskNotificationSound: "orvlet:task-notification-sound",
} as const;

/** @deprecated `/ws` The head has been ignored; the constant is reserved only for old client. */
export const ORVLET_RPC_CLIENT_MODE_HEADER = "x-orvlet-rpc-client-mode";
/** desktop Protected first HTTP endpoint Applications and again `/ws/host` Consumption of one-time hands. */
export const ORVLET_RPC_HOST_CAPABILITY_HEADER = "x-orvlet-rpc-host-capability";

// ============================================================================
// Type of process message — main ↔ host process between postMessage
// ============================================================================

/** main → host process the initialization message type */
export const HostMessageTypes = {
  CredentialCipherResult: "credential-cipher-result",
  AutomationWebhookSecretRequest: "automation-webhook-secret-request",
  /** scheduler → main → Local Host: one page of issues for a Linear label trigger (specs/linear-issue-tasks.md) */
  AutomationLinearIssuesRequest: "automation-linear-issues-request",
  /** main → host: result of an Orvlet Engine request (specs/orvlet-engine.md) */
  OrvletEngineResult: "orvlet-engine-result",
  /** Model Studio (row 2814): Main's answer to the agent's training plan or start request. */
  TrainingAgentResult: "training-agent-result",
  /** main to local Host: validated native power policy snapshot or clear */
  OrvletEnginePowerPolicy: "orvlet-engine-power-policy",
  DatabaseStartupControl: "database-startup-control",
  /** Initial local service */
  InitLocal: "init-local",
  /** main → window Host: Create a remote logical session in the current window */
  ConnectRemoteWorkspace: "connect-remote-workspace",
  /** main → window Host: Cancel unfinished remote connection */
  CancelRemoteWorkspaceConnect: "cancel-remote-workspace-connect",
  /** main → window Host: Bind canonical workspace identity to logical session */
  BindRemoteWorkspaceContext: "bind-remote-workspace-context",
  /** main → window Host: Release a remote logical session */
  DisposeRemoteWorkspaceSession: "dispose-remote-workspace-session",
  /** main → host: Recycling of existing services and new services RPC MessagePort Exposure Services */
  AttachServicePort: "attach-service-port",
  /** main → host: Exactly release one RPC MessagePort attachment */
  DetachServicePort: "detach-service-port",
  /** Window closed, resource cleansed */
  Dispose: "dispose",
  /** Transmission of Radio News */
  Broadcast: "broadcast",
  /** main → host: Atoms across the window claim Results */
  BroadcastClaimResult: "broadcast-claim-result",
  /** main → host: task realtime invalidation delivery */
  TaskRealtimeDeliver: "task-realtime-deliver",
  /** main → host: task run lease acquire result */
  TaskRunLeaseResult: "task-run-lease-result",
  /** main → host: owner or peer for a local project's agent runtime (peer: port attached) */
  LocalRuntimeOwnerResult: "local-runtime-owner-result",
  /** main → owner host: serve another window's Host on the attached port */
  LocalRuntimePeerAttach: "local-runtime-peer-attach",
  /** main → peer host: the owner of a local project's runtime went away */
  LocalRuntimeOwnerLost: "local-runtime-owner-lost",
  /** main → host: deliver owner-only task command */
  TaskOwnerCommandDeliver: "task-owner-command-deliver",
  /** main → host: deliver owner command result to requester */
  TaskOwnerCommandResult: "task-owner-command-result",
  /** main → host: the session message Submitted to that host the management objectives session */
  SessionMessageDeliver: "session-message-deliver",
  /** main → host: the session message Return to the source session */
  SessionMessageDeliveryResult: "session-message-delivery-result",
  /** main → host: Timed task to point dispatch;session within cron Recycled targetTaskId, History is not linked to a task session */
  CronRun: "cron-run",
  /** main → host: browser-use Results of the order ( CDP Finished with the return requestId Related to */
  BrowserExecuteResult: "browser-execute-result",
  /** main → host: trusted window/tab attention facts for supervised browser sessions (row 1531) */
  BrowserAttentionSignal: "browser-attention-signal",
  /** main → host: native window attention for every supervised session of that window (row 1531) */
  BrowserAttentionWindow: "browser-attention-window",
  /** main → host: the user's deliberate supervision control, with Main's live facts snapshot */
  BrowserAttentionControl: "browser-attention-control",
  /** main → host: result of one Computer Use command, correlated by requestId */
  ComputerUseExecuteResult: "computer-use-execute-result",
  /** main → host: the user stopped Computer Use; interrupt the acting turn */
  ComputerUseStop: "computer-use-stop",
  /** main → host: Local video canonical path Authorized results */
  ArtifactFileRegisterResult: "artifact-file-register-result",
  /** main → host: offscreen sandboxed visual-reply HTML preview result (specs/visual-replies.md) */
  HtmlPreviewResult: "html-preview-result",
  LocalMediaPreviewPathAuthorizeResult: "local-media-preview-path-authorize-result",
  /** main → host: Requirements Host Read local Source, and synchronized Remote Environment. */
  ProviderProvisioningExecute: "provider-provisioning-execute",
  /** main → host: Resource Manager Request Host The following processes ( Agent / MCP / The terminal CPU with memory */
  ResourceUsageSnapshotRequest: "resource-usage-snapshot-request",
  TaskWindowLookup: "task-window-lookup",
  ResourceUsageSnapshotCancel: "resource-usage-snapshot-cancel",
  /** main → host: the Mac woke from sleep (specs/interrupted-turns.md) */
  PowerResumed: "power-resumed",
  /** main → host: the system is restarting/shutting down, or the app quits (specs/agent-pane-restart-restore.md) */
  SystemEnding: "system-ending",
} as const;

/** host process → main process Type of feedback */
export const HostResponseTypes = {
  CredentialCipherRequest: "credential-cipher-request",
  AutomationWebhookSecretResult: "automation-webhook-secret-result",
  AutomationLinearIssuesResult: "automation-linear-issues-result",
  /** host → main: ask about, start, stop or load models in this instance's Orvlet Engine */
  OrvletEngineRequest: "orvlet-engine-request",
  TrainingAgentRequest: "training-agent-request",
  DatabaseStartupState: "database-startup-state",
  /** window Host → main: by requestId Reporting the remote connection process log */
  RemoteWorkspaceConnectionLog: "remote-workspace-connection-log",
  /** window Host → main: remote logical session has been established */
  RemoteWorkspaceConnected: "remote-workspace-connected",
  /** window Host → main: remote logical session Creating Failure */
  RemoteWorkspaceConnectFailed: "remote-workspace-connect-failed",
  /** window Host → main: Remote connected logical session closed */
  RemoteWorkspaceClosed: "remote-workspace-closed",
  /** host reporting process log */
  Log: "log",
  /** host spawned a new agent child process */
  AgentProcessSpawned: "agent-process-spawned",
  /** host agent process ready */
  AgentProcessReady: "agent-process-ready",
  /** host agent child process exited */
  AgentProcessExited: "agent-process-exited",
  /** host agent process startup error */
  AgentProcessError: "agent-process-error",
  AgentProcessException: "agent-process-exception",
  /** host → main: Resource management results */
  ResourceUsageSnapshotResult: "resource-usage-snapshot-result",
  TaskWindowLookupResult: "task-window-lookup-result",
  TaskWindowWorkspaceReady: "task-window-workspace-ready",
  /** Count of currently active agent sessions changed */
  AgentRunningTaskCountChanged: "agent-running-task-count-changed",
  /** Count of non-terminal tasks in designated workspace changed */
  WorkspaceRunningTaskCountChanged: "workspace-running-task-count-changed",
  /** host → main: workspace generation It is safe attach */
  RemoteWorkspaceAcquired: "remote-workspace-acquired",
  /** Radio News */
  Broadcast: "broadcast",
  /** host → main: Apply for a window atom claim */
  BroadcastClaimRequest: "broadcast-claim-request",
  /** host → main: Take the temporary claim reservation Submitted to Permanent claim */
  BroadcastClaimCommit: "broadcast-claim-commit",
  /** host → main: by token Release is not submitted claim reservation */
  BroadcastClaimRelease: "broadcast-claim-release",
  /** host → main: Published task realtime invalidation */
  TaskRealtimePublish: "task-realtime-publish",
  /** host → main: Published task stream mirror op */
  TaskStreamOpPublish: "task-stream-op-publish",
  /** host → main: Applications task run lease */
  TaskRunLeaseAcquire: "task-run-lease-acquire",
  /** host → main: which Host runs the agent for a local project */
  LocalRuntimeOwnerRequest: "local-runtime-owner-request",
  /** host → main: Released task run lease */
  TaskRunLeaseRelease: "task-run-lease-release",
  /** host → main: observer request owner Execution task command */
  TaskOwnerCommandRequest: "task-owner-command-request",
  /** host → main: owner return task command result */
  TaskOwnerCommandResult: "task-owner-command-result",
  /** host → main: Agent Request to another session sending messages */
  SessionMessageSendRequested: "session-message-send-requested",
  /** host → main: Declaration of one Orvlet Agent session Currently belonging to host */
  SessionRouteAnnounce: "session-route-announce",
  /** host → main: The goal host Complete local session message Submitted */
  SessionMessageDeliverResult: "session-message-deliver-result",
  /** host → main: Results of time-sending task (refund successfully) taskId/sessionId, The failure belt transient/permanent) */
  CronRunResult: "cron-run-result",
  /** host → main: a scheduled run started or ended; Main keeps the Mac awake meanwhile (specs/scheduled-tasks.md) */
  CronRunActivity: "cron-run-activity",
  /** host → main: manual run You have gotten up, please wake up immediately scheduler Recognition of the Message */
  CronSchedulerWakeRequest: "cron-scheduler-wake-request",
  /** host → main: the tasks index holds at least one automation, so Main may start the scheduler (specs/scheduled-tasks.md) */
  AutomationsPresent: "automations-present",
  /** host → main: executing one browser-use The Order ( main using WebContentsView+CDP implemented, according to requestId Related to */
  BrowserExecuteRequest: "browser-execute-request",
  /** host → main: supervised-session state (row 1531); Main relays it to the owner window */
  BrowserAttentionState: "browser-attention-state",
  /** host → main: tasks were archived or deleted; release their per-task browser profiles (specs/browser-use.md) */
  BrowserTaskProfilesRelease: "browser-task-profiles-release",
  /** host → main: execute one Computer Use command through the native helper */
  ComputerUseExecuteRequest: "computer-use-execute-request",
  /** host → main: Request for authorization Agent Exactly tested local video routes */
  ArtifactFileRegisterRequest: "artifact-file-register-request",
  /** host → main: render a self-contained HTML page offscreen in the artifact sandbox (specs/visual-replies.md) */
  HtmlPreviewRequest: "html-preview-request",
  LocalMediaPreviewPathAuthorizeRequest: "local-media-preview-path-authorize-request",
  /** host → main: local Provisioning Source Success is sustainable. */
  ProviderProvisioningSourceChanged: "provider-provisioning-source-changed",
  /** host → main: once Remote Environment Synchronization is completed. */
  ProviderProvisioningExecutionResult: "provider-provisioning-execution-result",
} as const;

// ============================================================================
// Platform channel type — request/response type of safety
// ============================================================================

/** Request for the platform channel/Type of response */
export interface PlatformChannelMap {
  [PlatformChannels.SelectedTextAiActionRequested]: {
    request: SelectedTextAiActionRequest;
    response: void;
  };
  [PlatformChannels.SelectedTextAiActionCancelled]: {
    request: string;
    response: void;
  };
  [PlatformChannels.SelectedTextAiActionReplaceOutcome]: {
    request: SelectedTextAiReplaceOutcome;
    response: void;
  };
  [PlatformChannels.CompleteSelectedTextAiAction]: {
    request: SelectedTextAiActionCompletion;
    response: void;
  };
  [PlatformChannels.SelectDirectory]: {
    request: void;
    response: string | null;
  };
  [PlatformChannels.EnsureFilesFolder]: {
    request: string;
    response: string;
  };
  [PlatformChannels.ListFilesFolder]: {
    request: string;
    response: import("./files-folder.js").FilesFolderListing;
  };
  [PlatformChannels.GetEncryptedModelVaults]: {
    request: void;
    response: PlatformEncryptedModelVaultList;
  };
  [PlatformChannels.GetTensorParallelState]: {
    request: void;
    response: import("./tensor-parallel.js").TensorParallelState;
  };
  [PlatformChannels.StartTensorParallel]: {
    request: import("./tensor-parallel.js").TensorParallelConfig;
    response: import("./tensor-parallel.js").TensorParallelState;
  };
  [PlatformChannels.StopTensorParallel]: {
    request: void;
    response: import("./tensor-parallel.js").TensorParallelState;
  };
  [PlatformChannels.SendTensorParallelPrompt]: {
    request: import("./tensor-parallel.js").TensorParallelPromptRequest;
    response: import("./tensor-parallel.js").TensorParallelPromptResult;
  };
  [PlatformChannels.RunTensorParallelBaseline]: {
    request: import("./tensor-parallel.js").TensorParallelConfig;
    response: import("./tensor-parallel.js").TensorParallelState;
  };
  [PlatformChannels.WeightSpace]: {
    request: import("./weight-space/index.js").WeightSpaceRequest;
    response: import("./weight-space/index.js").WeightSpaceResponse;
  };
  [PlatformChannels.GetBackgroundActivityRequest]: {
    request: void;
    response: import("./background-activity.js").BackgroundActivityRequest | null;
  };
  [PlatformChannels.BackgroundActivityRequestChanged]: { request: void; response: void };
  [PlatformChannels.GetIdleTaskSignals]: {
    request: void;
    response: import("./idle-time-tasks.js").IdleTaskSignals;
  };
  [PlatformChannels.GetSafeModeState]: {
    request: void;
    response: import("./safe-mode.js").SafeModeState;
  };
  [PlatformChannels.GetSandboxCertificateAuthority]: {
    request: void;
    response: import("./sandbox-ca.js").SandboxCertificateAuthorityStatus;
  };
  [PlatformChannels.InstallSandboxCertificateAuthority]: {
    request: void;
    response: import("./sandbox-ca.js").SandboxCertificateAuthorityChange;
  };
  [PlatformChannels.RotateSandboxCertificateAuthority]: {
    request: void;
    response: import("./sandbox-ca.js").SandboxCertificateAuthorityChange;
  };
  [PlatformChannels.RemoveSandboxCertificateTrust]: {
    request: void;
    response: import("./sandbox-ca.js").SandboxCertificateAuthorityChange;
  };
  [PlatformChannels.CreateEncryptedModelVault]: {
    request: { parentDirectory: string };
    response: PlatformEncryptedModelVaultSummary;
  };
  [PlatformChannels.UnlockEncryptedModelVault]: {
    request: { id: string };
    response: PlatformEncryptedModelVaultSummary;
  };
  [PlatformChannels.LockEncryptedModelVault]: {
    request: { id: string };
    response: PlatformEncryptedModelVaultSummary;
  };
  [PlatformChannels.RotateEncryptedModelVault]: {
    request: { id: string };
    response: PlatformEncryptedModelVaultSummary;
  };
  [PlatformChannels.SelectFile]: {
    request: void;
    response: string | null;
  };
  [PlatformChannels.SelectFiles]: {
    request: void;
    response: string[];
  };
  [PlatformChannels.CreateTempTextAttachment]: {
    request: CreateTempTextAttachmentRequest;
    response: CreateTempTextAttachmentResult;
  };
  [PlatformChannels.PrepareImageAttachment]: {
    request: PrepareImageAttachmentRequest;
    response: PrepareImageAttachmentResult;
  };
  [PlatformChannels.ProbeAttachmentAccess]: {
    request: import("./attachment-privacy.js").ProbeAttachmentAccessRequest;
    response: import("./attachment-privacy.js").AttachmentAccessProbe[];
  };
  [PlatformChannels.OpenPrivacyAndSecuritySettings]: {
    request: import("./attachment-privacy.js").OpenPrivacyAndSecuritySettingsRequest;
    response: boolean;
  };
  [PlatformChannels.ImportChromeBrowserData]: {
    request: import("./platform.js").BrowserDataImportRequest | undefined;
    response: import("./platform.js").ChromeBrowserDataImportResult;
  };
  [PlatformChannels.ClearEmbeddedBrowserData]: {
    request: "cache" | "all";
    response: import("./platform.js").EmbeddedBrowserDataClearResult;
  };
  [PlatformChannels.SaveFile]: {
    request: SaveFileRequest;
    response: SaveFileResult;
  };
  [PlatformChannels.PrintToPdf]: {
    request: void;
    response: PrintPageToPdfResult;
  };
  [PlatformChannels.GetAppLockAvailability]: {
    request: void;
    response: boolean;
  };
  [PlatformChannels.PrepareTrustedContactDraft]: {
    request: import("./trusted-contact.js").TrustedContactDraftRequest;
    response: import("./trusted-contact.js").TrustedContactDraftResult;
  };
  [PlatformChannels.RemoteConnectionLog]: {
    request: {
      label: string;
      requestId?: string;
      sessionId?: string;
      level: "info" | "warn" | "error";
      source: string;
      message: string;
      timestamp: string;
    };
    response: void;
  };
  [PlatformChannels.RemoteSessionClosed]: {
    request: RemoteSessionClosedEvent;
    response: void;
  };
  [PlatformChannels.ActivateOrSetWorkspace]: {
    request: string;
    response: { activated: boolean };
  };
  [PlatformChannels.OpenWorkspacePath]: {
    request: string;
    response: void;
  };
  [PlatformChannels.ConnectRemote]: {
    request: ConnectRemoteRequest;
    response: { success: boolean; error?: string; sessionId?: string };
  };
  [PlatformChannels.CancelPendingRemoteConnection]: {
    request: CancelPendingRemoteConnectionRequest;
    response: void;
  };
  [PlatformChannels.ForgetSshHostKey]: {
    request: { host: string; port: number };
    response: { removed: number };
  };
  [PlatformChannels.BindRemoteWorkspaceSessionContext]: {
    request: BindRemoteWorkspaceSessionContextRequest;
    response: void;
  };
  [PlatformChannels.DisposeRemoteSession]: {
    request: string;
    response: void;
  };
  [PlatformChannels.IsDockerAvailable]: {
    request: void;
    response: boolean;
  };
  [PlatformChannels.ListWSLDistros]: {
    request: void;
    response: WSLDistro[];
  };
  [PlatformChannels.ListDockerContainers]: {
    request: void;
    response: DockerContainerInfo[];
  };
  [PlatformChannels.ListSSHConfigAliases]: {
    request: void;
    response: SSHConfigAliasOption[];
  };
  [PlatformChannels.ResolveSshHostCommand]: {
    request: { command: string; username?: string };
    response: SshHostCommandResolution;
  };
  [PlatformChannels.LoadMcpFromUserDirectory]: {
    request: LoadCliMcpFromUserDirectoryRequest;
    response: LoadCliMcpFromUserDirectoryResult;
  };
  [PlatformChannels.ClaudeCodeMcpList]: {
    request: undefined;
    response: ClaudeCodeMcpServerInfo[];
  };
  [PlatformChannels.ClaudeCodeMcpSetEnabled]: {
    request: SetClaudeCodeMcpServerEnabledRequest;
    response: { success: boolean; error?: string };
  };
  [PlatformChannels.SaveMcpToUserDirectory]: {
    request: SaveCliMcpToUserDirectoryRequest;
    response: { success: boolean; error?: string };
  };
  [PlatformChannels.MigrateLegacyCommonMcp]: {
    request: MigrateLegacyCommonMcpRequest;
    response: MigrateLegacyCommonMcpResult;
  };
  [PlatformChannels.Log]: {
    request: { level: "info" | "warn" | "error"; args: unknown[] };
    response: void;
  };
  [PlatformChannels.SyncWindowUnreadCount]: {
    request: number;
    response: void;
  };
  [PlatformChannels.SyncAppSettings]: {
    request: Partial<AppSettings>;
    response: void;
  };
  [PlatformChannels.GetResourceUsageSnapshot]: {
    request: void;
    response: ResourceUsageSnapshot;
  };
  [PlatformChannels.SetResourceUsageSamplingActive]: {
    request: boolean;
    response: void;
  };
  [PlatformChannels.StorageStartScan]: {
    request: void;
    response: { jobId: string };
  };
  [PlatformChannels.StorageCancelScan]: {
    request: string;
    response: void;
  };
  [PlatformChannels.StorageGetSnapshot]: {
    request: void;
    response: StorageUsageSnapshot | null;
  };
  [PlatformChannels.StorageClean]: {
    request: StorageCleanRequest;
    response: StorageCleanResult;
  };
  [PlatformChannels.StoragePreviewCleanup]: {
    request: void;
    response: StorageCleanupPreview;
  };
  [PlatformChannels.StorageRunCleanup]: {
    request: StorageCleanupRunRequest;
    response: { runId: string };
  };
  [PlatformChannels.StorageCancelCleanup]: {
    request: string;
    response: void;
  };
  [PlatformChannels.StorageConsumeCleanupIntent]: {
    request: void;
    response: boolean;
  };
  [PlatformChannels.StorageRevealPath]: {
    request: string;
    response: void;
  };
  [PlatformChannels.OpenExternal]: {
    request: string;
    response: { opened: boolean };
  };
  [PlatformChannels.OpenBrowserUrl]: {
    request: EmbeddedBrowserOpenUrlRequest;
    response: void;
  };
  [PlatformChannels.BrowserViewReady]: {
    request: {
      workspaceKey: string;
      remoteSessionId?: string;
      sessionId: string;
      tabId: string;
      browserId: string;
      browserGeneration: number;
    };
    response: void;
  };
  [PlatformChannels.BrowserViewVisibility]: {
    request: {
      visible: boolean;
      intent?: "agent" | "human-reveal";
      verificationId?: string;
      workspaceKey: string;
      remoteSessionId: string | undefined;
      sessionId: string;
      tabId?: string;
      browserId: string;
      browserGeneration: number;
    };
    response: void;
  };
  [PlatformChannels.BrowserViewViewportChanged]: {
    request: BrowserViewViewportChangedPayload;
    response: void;
  };
  [PlatformChannels.BrowserViewScreenshotSurfacePrepare]: {
    request: BrowserViewScreenshotSurfacePreparePayload;
    response: void;
  };
  [PlatformChannels.BrowserViewScreenshotSurfaceReady]: {
    request: BrowserViewScreenshotSurfaceReadyPayload;
    response: void;
  };
  [PlatformChannels.BrowserViewScreenshotSurfaceRelease]: {
    request: BrowserViewScreenshotSurfaceReleasePayload;
    response: void;
  };
  [PlatformChannels.BrowserViewCloseTab]: {
    request: BrowserViewCloseTabNotification;
    response: void;
  };
  [PlatformChannels.BrowserViewSuspend]: {
    request: BrowserViewResidencyTransitionPayload;
    response: void;
  };
  [PlatformChannels.BrowserViewRestore]: {
    request: BrowserViewResidencyTransitionPayload;
    response: void;
  };
  [PlatformChannels.OpenInFileManager]: {
    request: string;
    response: { success: boolean; error?: string };
  };
  [PlatformChannels.OpenExternalFile]: {
    request: string;
    response: { success: boolean; error?: string };
  };
  [PlatformChannels.RendererReady]: {
    request: void;
    response: void;
  };
  [PlatformChannels.ShowTaskNotification]: {
    request: TaskNotificationPayload;
    response: void;
  };
  [PlatformChannels.ConfirmHighRiskApproval]: {
    request: HighRiskApprovalVerificationRequest;
    response: HighRiskApprovalVerificationResult;
  };
  [PlatformChannels.TaskNotificationSound]: {
    /** The bundled sound to play; absent means Default. */
    request: BundledNotificationSound | void;
    response: void;
  };
  [PlatformChannels.NotificationSoundOp]: {
    request: NotificationSoundRequest;
    response: NotificationSoundResponse;
  };
  [PlatformChannels.TaskNotificationClick]: {
    request: string;
    response: void;
  };
  [PlatformChannels.TaskNotificationAction]: {
    request: TaskNotificationAction;
    response: void;
  };
  [PlatformChannels.TaskNotificationActionResult]: {
    request: TaskNotificationActionResult;
    response: void;
  };
  [PlatformChannels.CompanionPetSendMessage]: {
    request: CompanionQuickChatRequest;
    response: CompanionQuickChatResult;
  };
  [PlatformChannels.SyncWindowTaskMenuSummary]: {
    request: WindowTaskMenuSummary;
    response: void;
  };
  [PlatformChannels.StartFileDrag]: {
    request: string;
    response: void;
  };
  [PlatformChannels.GetOpenAtLogin]: {
    request: void;
    response: OpenAtLoginState;
  };
  [PlatformChannels.SetOpenAtLogin]: {
    request: boolean;
    response: OpenAtLoginState;
  };
  [PlatformChannels.WindowFullscreenChanged]: {
    request: boolean;
    response: void;
  };
  [PlatformChannels.GetDesktopWindowChromeState]: {
    request: void;
    response: DesktopWindowChromeState;
  };
  [PlatformChannels.DesktopWindowChromeStateChanged]: {
    request: DesktopWindowChromeState;
    response: void;
  };
  [PlatformChannels.WindowControlsOverlayChanged]: {
    request: WindowControlsOverlayMetrics;
    response: void;
  };
  [PlatformChannels.WindowControlsOverlayReady]: {
    request: WindowControlsOverlayReadyPayload;
    response: void;
  };
  [PlatformChannels.ExportLogs]: {
    request: void;
    response: { success: boolean; path?: string; error?: string };
  };
  [PlatformChannels.CaptureBrowserGuestPage]: {
    request: import("./browser-use/local-preview.js").CaptureBrowserGuestPageRequest;
    response: import("./browser-use/local-preview.js").CaptureBrowserGuestPageResult;
  };
  [PlatformChannels.GetLocalBrowserPreviewResources]: {
    request: import("./browser-use/local-preview.js").BrowserPreviewResources;
    response: string[];
  };
  [PlatformChannels.LoadLocalBrowserPreview]: {
    request: import("./browser-use/local-preview.js").BrowserPreviewNavigation;
    response: void;
  };
  [PlatformChannels.CaptureWindowScreenshot]: {
    request: void;
    response: {
      dataBase64: string;
      filename: string;
      contentType: string;
      size: number;
    } | null;
  };
  // CDP-on-guest pivot: renderer `<webview>` Reported guest webContentsId → main attach.
  [PlatformChannels.BrowserViewAttachGuest]: {
    request: {
      key: string;
      webContentsId: number;
      active?: boolean;
      workspaceKey?: string;
      remoteSessionId?: string;
      sessionId?: string;
      residencyGeneration?: number;
    };
    response: void;
  };
  [PlatformChannels.BrowserViewDetachGuest]: {
    request: { key: string; webContentsId: number };
    response: boolean;
  };
  [PlatformChannels.BrowserViewCloseTabFromRenderer]: {
    request: BrowserViewCloseTabRequest;
    response: void;
  };
  [PlatformChannels.BrowserViewReportResidency]: {
    request: BrowserViewResidencyReportPayload;
    response: void;
  };
  [PlatformChannels.BrowserViewSuspendReady]: {
    request: { tabId: string; generation: number };
    response: void;
  };
  [PlatformChannels.BrowserViewRevealVerification]: {
    request: BrowserVerificationRevealRequest;
    response: BrowserVerificationRevealResult;
  };
  [PlatformChannels.BrowserCredentialFillSubmit]: {
    request: BrowserCredentialFillSubmitRequest;
    response: { filled: boolean };
  };
  [PlatformChannels.BrowserCredentialSavedAccounts]: {
    request: { requestId: string };
    response: BrowserSavedAccounts;
  };
  [PlatformChannels.BrowserCredentialFillFromSaved]: {
    request: BrowserCredentialFillFromSavedRequest;
    response: BrowserCredentialFillFromSavedResult;
  };
  [PlatformChannels.BrowserPasswordsState]: {
    request: void;
    response: BrowserPasswordsState;
  };
  [PlatformChannels.BrowserPasswordsRevoke]: {
    request: BrowserPasswordGrantRevokeRequest;
    response: BrowserPasswordsState;
  };
  [PlatformChannels.BrowserPasswordsSetManager]: {
    request: { id: string; enabled: boolean };
    response: BrowserPasswordsState;
  };
  [PlatformChannels.BrowserExtensionsList]: {
    request: void;
    response: BrowserExtensionsState;
  };
  [PlatformChannels.BrowserExtensionsAdd]: {
    request: void;
    response: BrowserExtensionsAddResult;
  };
  [PlatformChannels.BrowserExtensionsSetEnabled]: {
    request: { path: string; enabled: boolean };
    response: BrowserExtensionsState;
  };
  [PlatformChannels.BrowserExtensionsRemove]: {
    request: { path: string };
    response: BrowserExtensionsState;
  };
  [PlatformChannels.BrowserCredentialAccessResume]: {
    request: BrowserCredentialAccessResumeRequest;
    response: { resumed: boolean };
  };
  [PlatformChannels.BrowserAttentionEnroll]: {
    request: BrowserAttentionSupervisionEnrollRequest;
    response: BrowserAttentionSupervisionState;
  };
  [PlatformChannels.BrowserAttentionResume]: {
    request: BrowserAttentionSupervisionResumeRequest;
    response: { resumed: boolean; refusal?: string; state: BrowserAttentionSupervisionState };
  };
  [PlatformChannels.BrowserAttentionQuery]: {
    request: { sessionId: string; workspaceKey: string; workspaceIdentity?: string; remoteSessionId?: string };
    response: BrowserAttentionSupervisionState;
  };
  [PlatformChannels.BrowserViewEnsureResident]: {
    request: BrowserViewCloseTabRequest;
    response: void;
  };
  [PlatformChannels.BrowserViewRestoreTabs]: {
    request: BrowserViewRestoreTabsRequest;
    response: BrowserViewRestoredTabShell[];
  };
  [PlatformChannels.BrowserViewOpenTemporarySession]: {
    request: import("./browser-use/temporary-session.js").BrowserTemporarySessionOpenRequest;
    response: import("./browser-use/temporary-session.js").BrowserTemporarySessionOpenResult;
  };
  [PlatformChannels.BrowserViewEndTemporarySession]: {
    request: import("./browser-use/temporary-session.js").BrowserTemporarySessionEndRequest;
    response: import("./browser-use/temporary-session.js").BrowserTemporarySessionEndResult;
  };
  [PlatformChannels.BrowserTemporarySessionPromote]: {
    request: import("./browser-use/temporary-session.js").BrowserTemporarySessionPromoteRequest;
    response: import("./browser-use/temporary-session.js").BrowserTemporarySessionPromoteResult;
  };
  [PlatformChannels.BrowserViewUpdateViewport]: {
    request: { tabId: string; viewport: BrowserViewportSize | null };
    response: void;
  };
  [PlatformChannels.BrowserViewSetColorScheme]: {
    request: BrowserViewSetColorSchemeRequest;
    response: void;
  };
  [PlatformChannels.BrowserViewSetHumanPicking]: {
    request: import("./browser-use/human-picking.js").BrowserViewSetHumanPickingRequest;
    response: void;
  };
  [PlatformChannels.BrowserViewTogglePictureInPicture]: {
    request: BrowserPictureInPictureRequest;
    response: BrowserPictureInPictureToggleResult;
  };
  [PlatformChannels.EmbeddedBrowserJavaScriptDialog]: {
    request: {
      type: "alert" | "confirm";
      message: string;
    };
    response: {
      handled: boolean;
      value?: boolean;
    };
  };
  [PlatformChannels.SettingsChanged]: {
    request: void;
    response: void;
  };
  [PlatformChannels.ApplicationLocaleChanged]: {
    request: Locale;
    response: void;
  };
  [PlatformChannels.GetSystemLocale]: {
    request: void;
    response: Locale;
  };
  [PlatformChannels.GetComputerUseStatus]: {
    request: void;
    response: ComputerUseStatus;
  };
  [PlatformChannels.RequestComputerUsePermission]: {
    request: ComputerUsePermissionKind;
    response: ComputerUseStatus;
  };
  [PlatformChannels.OpenComputerUsePermissionSettings]: {
    request: ComputerUsePermissionKind;
    response: void;
  };
  [PlatformChannels.StopComputerUse]: {
    request: void;
    response: void;
  };
  [PlatformChannels.ComputerUseStatusChanged]: {
    request: ComputerUseStatus;
    response: void;
  };
  [PlatformChannels.GetVoiceStatus]: {
    request: { language?: string } | undefined;
    response: VoiceStatus;
  };
  [PlatformChannels.ListVoiceLanguages]: {
    request: void;
    response: VoiceLanguageOption[];
  };
  [PlatformChannels.RequestVoicePermission]: {
    request: VoicePermissionKind;
    response: VoiceStatus;
  };
  [PlatformChannels.OpenVoicePrivacySettings]: {
    request: VoicePermissionKind;
    response: void;
  };
  [PlatformChannels.InstallVoiceLanguage]: {
    request: { language: string };
    response: VoiceCommandResult;
  };
  [PlatformChannels.StartVoiceDictation]: {
    request: void;
    response: VoiceStartResult;
  };
  [PlatformChannels.StopVoiceDictation]: {
    request: VoiceSessionRequest;
    response: VoiceCommandResult;
  };
  [PlatformChannels.CancelVoiceDictation]: {
    request: VoiceSessionRequest;
    response: VoiceCommandResult;
  };
  [PlatformChannels.GetVoicePreferences]: {
    request: void;
    response: VoicePreferences;
  };
  [PlatformChannels.VoiceDictationEvent]: {
    request: VoiceEvent;
    response: void;
  };
  [PlatformChannels.StartVoiceConversation]: {
    request: void;
    response: VoiceConversationStartResult;
  };
  [PlatformChannels.StopVoiceConversation]: {
    request: VoiceSessionRequest;
    response: VoiceCommandResult;
  };
  [PlatformChannels.VoiceConversationEvent]: {
    request: VoiceConversationEvent;
    response: void;
  };
  [PlatformChannels.StartVoiceCamera]: {
    request: VoiceSessionRequest;
    response: VoiceCommandResult;
  };
  [PlatformChannels.StopVoiceCamera]: {
    request: VoiceSessionRequest;
    response: VoiceCommandResult;
  };
  [PlatformChannels.GetVoiceAvatarCharacter]: {
    request: void;
    response: VoiceAvatarCharacter | null;
  };
  [PlatformChannels.ChooseVoiceAvatarCharacter]: {
    request: void;
    response: VoiceAvatarCharacterChooseResult;
  };
  [PlatformChannels.ReadVoiceAvatarCharacter]: {
    request: void;
    response: Uint8Array | null;
  };
  [PlatformChannels.RemoveVoiceAvatarCharacter]: {
    request: void;
    response: void;
  };
  [PlatformChannels.GetVoiceMicState]: {
    request: void;
    response: VoiceMicState;
  };
  [PlatformChannels.VoiceMicState]: {
    request: VoiceMicState;
    response: void;
  };
  [PlatformChannels.VoiceWake]: {
    request: VoiceWakeEvent;
    response: void;
  };
  [PlatformChannels.MeetingTranscriptCommand]: {
    request: MeetingTranscriptCommand;
    response: void;
  };
  [PlatformChannels.ListVoiceInputDevices]: {
    request: void;
    response: VoiceInputDevicesResult;
  };
  [PlatformChannels.GetVoiceRecentDictations]: {
    request: void;
    response: VoiceRecentDictation[];
  };
  [PlatformChannels.ClearVoiceRecentDictations]: {
    request: void;
    response: void;
  };
  [PlatformChannels.VoiceModeToggle]: {
    request: VoiceModeToggleEvent;
    response: void;
  };
  [PlatformChannels.GetVoiceModeShortcutStatus]: {
    request: void;
    response: VoiceModeShortcutStatus;
  };
  [PlatformChannels.GetGlobalDictationShortcutStatus]: {
    request: void;
    response: QuickEntryStatus | null;
  };
  [PlatformChannels.ListEngineVoices]: {
    request: void;
    response: EngineVoicesResult;
  };
  [PlatformChannels.GetPersonalVoiceAuthorization]: {
    request: void;
    response: PersonalVoiceAuthorizationResult;
  };
  [PlatformChannels.AuthorizePersonalVoice]: {
    request: void;
    response: PersonalVoiceAuthorizationResult;
  };
  [PlatformChannels.SynthesizeEngineSpeech]: {
    request: EngineSpeechIpcRequest;
    response: EngineSpeechResult;
  };
  [PlatformChannels.CancelEngineSpeech]: {
    request: string;
    response: void;
  };
  [PlatformChannels.SynthesizeLocalSpeech]: {
    request: { request: LocalSpeechRequest; requestId: string };
    response: LocalSpeechResult;
  };
  [PlatformChannels.CancelLocalSpeech]: {
    request: string;
    response: void;
  };
  [PlatformChannels.ListKokoroVoices]: {
    request: void;
    response: KokoroVoicesResult;
  };
  [PlatformChannels.DiscoverOpenSpeechModels]: {
    request: void;
    response: OpenSpeechDiscoveryResult;
  };
  [PlatformChannels.ListVoiceProfiles]: {
    request: void;
    response: VoiceProfilesResult;
  };
  [PlatformChannels.CreateVoiceProfile]: {
    request: VoiceProfileCreateRequest;
    response: VoiceProfileResult;
  };
  [PlatformChannels.DeleteVoiceProfile]: {
    request: string;
    response: LocalSpeechActionResult;
  };
  [PlatformChannels.ChooseVoiceProfileClip]: {
    request: void;
    response: VoiceProfileClip | null;
  };
  [PlatformChannels.StartVoiceProfileRecording]: {
    request: void;
    response: VoiceStartResult;
  };
  [PlatformChannels.DesignVoice]: {
    request: { request: VoiceDesignRequest; requestId: string };
    response: VoiceDesignResult;
  };
  [PlatformChannels.ListVoicePreviews]: {
    request: void;
    response: VoicePreviewsResult;
  };
  [PlatformChannels.ReadVoicePreviewSample]: {
    request: VoicePreviewSampleRequest;
    response: VoicePreviewAudioResult;
  };
  [PlatformChannels.DiscardVoicePreview]: {
    request: string;
    response: LocalSpeechActionResult;
  };
  [PlatformChannels.SaveDesignedVoice]: {
    request: DesignedVoiceSaveRequest;
    response: DesignedVoiceResult;
  };
  [PlatformChannels.ListDesignedVoices]: {
    request: void;
    response: DesignedVoicesResult;
  };
  [PlatformChannels.RenameDesignedVoice]: {
    request: DesignedVoiceRenameRequest;
    response: DesignedVoiceResult;
  };
  [PlatformChannels.DeleteDesignedVoice]: {
    request: string;
    response: LocalSpeechActionResult;
  };
  [PlatformChannels.GetNeuralSpeechStatus]: {
    request: void;
    response: NeuralSpeechResult;
  };
  [PlatformChannels.InstallNeuralSpeech]: {
    request: NeuralSpeechInstallRequest | undefined;
    response: NeuralSpeechResult;
  };
  [PlatformChannels.CancelNeuralSpeechInstall]: {
    request: void;
    response: NeuralSpeechResult;
  };
  [PlatformChannels.RemoveNeuralSpeech]: {
    request: void;
    response: NeuralSpeechResult;
  };
  [PlatformChannels.GetSpeakerDiarizationStatus]: {
    request: void;
    response: SpeakerDiarizationStatusResult;
  };
  [PlatformChannels.InstallSpeakerDiarization]: {
    request: void;
    response: SpeakerDiarizationStatusResult;
  };
  [PlatformChannels.CancelSpeakerDiarizationInstall]: {
    request: void;
    response: SpeakerDiarizationStatusResult;
  };
  [PlatformChannels.RemoveSpeakerDiarization]: {
    request: void;
    response: SpeakerDiarizationStatusResult;
  };
  [PlatformChannels.IdentifySpeakers]: {
    request: IdentifySpeakersRequest;
    response: SpeakerIdentificationResult;
  };
  [PlatformChannels.CancelSpeakerIdentification]: {
    request: void;
    response: void;
  };
  [PlatformChannels.SpeakerIdentificationProgress]: {
    request: SpeakerIdentificationProgress;
    response: void;
  };
  [PlatformChannels.ListVoiceprints]: {
    request: void;
    response: VoiceprintsResult;
  };
  [PlatformChannels.SaveVoiceprint]: {
    request: SaveVoiceprintRequest;
    response: VoiceprintsResult;
  };
  [PlatformChannels.RenameVoiceprint]: {
    request: RenameVoiceprintRequest;
    response: VoiceprintsResult;
  };
  [PlatformChannels.DeleteVoiceprint]: {
    request: DeleteVoiceprintRequest;
    response: VoiceprintsResult;
  };
  [PlatformChannels.EndEngineReasoning]: {
    request: EngineReasoningEndRequest;
    response: EngineReasoningEndResult;
  };
  [PlatformChannels.SpecialistRouting]: {
    request: SpecialistRoutingRequest;
    response: SpecialistRoutingResult;
  };
  [PlatformChannels.TrainAndExport]: {
    request: TrainingRequest;
    response: TrainingResult;
  };
  [PlatformChannels.EngineScenes3d]: {
    request: EngineScene3dRequest;
    response: EngineScene3dResult;
  };
  [PlatformChannels.EnginePromptEnhance]: {
    request: PromptEnhanceRequest;
    response: PromptEnhanceResult;
  };
  [PlatformChannels.EngineFileMention]: {
    request: FileMentionLocalRequest;
    response: FileMentionLocalResult;
  };
  [PlatformChannels.GenerateEngineImage]: {
    request: EngineImageGenerateRequest;
    response: EngineImageGenerateResult;
  };
  [PlatformChannels.CancelEngineImage]: {
    request: string;
    response: void;
  };
  [PlatformChannels.EngineImageProgress]: {
    request: EngineImageProgress;
    response: void;
  };
  [PlatformChannels.ListEngineImages]: {
    request: void;
    response: EngineImageListResult;
  };
  [PlatformChannels.ReadEngineImage]: {
    request: string;
    response: EngineImageReadResult;
  };
  [PlatformChannels.SaveEngineImage]: {
    request: string;
    response: EngineImageActionResult;
  };
  [PlatformChannels.CopyEngineImage]: {
    request: string;
    response: EngineImageActionResult;
  };
  [PlatformChannels.RevealEngineImage]: {
    request: string;
    response: EngineImageActionResult;
  };
  [PlatformChannels.EngineImageWorkspace]: {
    request: ImageWorkspaceRequest;
    response: ImageWorkspaceResult;
  };
  [PlatformChannels.PickEngineControlImage]: {
    request: void;
    response: EngineImageControlPickResult;
  };
  [PlatformChannels.PickEngineImageReferences]: {
    request: void;
    response: EngineImageReferencePickResult;
  };
  [PlatformChannels.GetAppleConnectorsStatus]: {
    request: void;
    response: AppleConnectorsStatus;
  };
  [PlatformChannels.RequestAppleConnectorAccess]: {
    request: AppleConnectorId;
    response: AppleConnectorsStatus;
  };
  [PlatformChannels.OpenAppleConnectorPrivacySettings]: {
    request: AppleConnectorId;
    response: void;
  };
  [PlatformChannels.OpenCalendarAccounts]: {
    request: void;
    response: void;
  };
  [PlatformChannels.ListMobileDeviceScreens]: {
    request: void;
    response: MobileDeviceScreenList;
  };
  [PlatformChannels.CaptureMobileDeviceScreen]: {
    request: MobileDeviceScreenCaptureRequest;
    response: MobileDeviceScreenCapture;
  };
  [PlatformChannels.SendMobileDeviceScreenInput]: {
    request: MobileDeviceScreenInputRequest;
    response: MobileDeviceScreenInputResult;
  };
  [PlatformChannels.StartMobileDeviceScreenStream]: {
    request: MobileDeviceScreenStreamStartRequest;
    response: MobileDeviceScreenStreamResult;
  };
  [PlatformChannels.StopMobileDeviceScreenStream]: {
    request: { streamId: string };
    response: void;
  };
  [PlatformChannels.MobileDeviceScreenStreamEvent]: {
    request: MobileDeviceScreenStreamEvent;
    response: void;
  };
  [PlatformChannels.FramebufferConnect]: {
    request: FramebufferConnectRequest;
    response: FramebufferConnectResult;
  };
  [PlatformChannels.FramebufferDisconnect]: {
    request: string;
    response: void;
  };
  [PlatformChannels.FramebufferRefresh]: {
    request: string;
    response: void;
  };
  [PlatformChannels.FramebufferPointer]: {
    request: FramebufferPointerInput;
    response: void;
  };
  [PlatformChannels.FramebufferKey]: {
    request: FramebufferKeyInput;
    response: void;
  };
  [PlatformChannels.FramebufferAck]: {
    request: FramebufferAckInput;
    response: void;
  };
  [PlatformChannels.FramebufferEvent]: {
    request: FramebufferEvent;
    response: void;
  };
  [PlatformChannels.BrowserDownloadsList]: {
    request: void;
    response: BrowserDownloadEntry[];
  };
  [PlatformChannels.BrowserDownloadsRemove]: {
    request: string;
    response: void;
  };
  [PlatformChannels.BrowserDownloadsClear]: {
    request: void;
    response: void;
  };
  [PlatformChannels.BrowserDownloadsReveal]: {
    request: string;
    response: boolean;
  };
  [PlatformChannels.BrowserDownloadsChanged]: {
    request: void;
    response: void;
  };
  [PlatformChannels.ActivityTimelineView]: {
    request: { text?: string; limit?: number } | undefined;
    response: ActivityTimelineView;
  };
  [PlatformChannels.ActivityTimelineSetPolicy]: {
    request: Partial<ActivityPolicy>;
    response: ActivityTimelineState;
  };
  [PlatformChannels.ActivityTimelineDelete]: {
    request: ActivityDeleteScope;
    response: ActivityTimelineState;
  };
  [PlatformChannels.ActivityTimelineChanged]: {
    request: void;
    response: void;
  };
  [PlatformChannels.SimulatorLifecycleEvent]: {
    request: SimulatorLifecycleEvent;
    response: boolean;
  };
  [PlatformChannels.SimulatorControlsMenu]: {
    request: void;
    response: SimulatorMenuResult;
  };
  [PlatformChannels.SimulatorControlsAction]: {
    request: SimulatorControlRequest;
    response: SimulatorControlResult;
  };
  [PlatformChannels.CaptureScreenRegion]: {
    request: void;
    response: ScreenRegionResult;
  };
  [PlatformChannels.BrowserHistoryList]: {
    request: void;
    response: BrowserHistoryEntry[];
  };
  [PlatformChannels.BrowserHistoryRecord]: {
    request: { url: string; title?: string };
    response: void;
  };
  [PlatformChannels.BrowserHistorySetTitle]: {
    request: { url: string; title: string };
    response: void;
  };
  [PlatformChannels.BrowserHistoryRemove]: {
    request: string;
    response: void;
  };
  [PlatformChannels.BrowserHistoryClearRange]: {
    request: BrowserHistoryRange;
    response: void;
  };
  [PlatformChannels.BrowserHistoryChanged]: {
    request: void;
    response: void;
  };
  [PlatformChannels.BrowserKeepCookiesGet]: {
    request: void;
    response: boolean;
  };
  [PlatformChannels.BrowserKeepCookiesSet]: {
    request: boolean;
    response: boolean;
  };
  [PlatformChannels.BrowserKeepCookiesChanged]: {
    request: boolean;
    response: void;
  };
  [PlatformChannels.ChronicleGetStatus]: {
    request: void;
    response: ChronicleStatus;
  };
  [PlatformChannels.ChronicleDeleteAll]: {
    request: void;
    response: void;
  };
  [PlatformChannels.ChronicleStatusChanged]: {
    request: ChronicleStatus;
    response: void;
  };
  [PlatformChannels.BrowserMemoryGetStatus]: {
    request: void;
    response: BrowserMemoryStatus;
  };
  [PlatformChannels.BrowserMemoryList]: {
    request: void;
    response: BrowserMemoryEntry[];
  };
  [PlatformChannels.BrowserMemoryDeleteEntry]: {
    request: string;
    response: number;
  };
  [PlatformChannels.BrowserMemoryDeleteSite]: {
    request: string;
    response: number;
  };
  [PlatformChannels.BrowserMemoryDeleteAll]: {
    request: void;
    response: void;
  };
  [PlatformChannels.BrowserMemoryStatusChanged]: {
    request: BrowserMemoryStatus;
    response: void;
  };
  [PlatformChannels.OllamaServerGetStatus]: {
    request: OllamaServerStatusRequest | void;
    response: OllamaManagedServerStatus;
  };
  [PlatformChannels.OllamaServerStart]: {
    request: OllamaServerStartRequest;
    response: OllamaManagedServerStatus;
  };
  [PlatformChannels.OllamaServerStop]: {
    request: void;
    response: OllamaManagedServerStatus;
  };
  [PlatformChannels.OllamaServerStatusChanged]: {
    request: OllamaManagedServerStatus;
    response: void;
  };
  [PlatformChannels.ManagedEnginesSetReleaseChannel]: { request: {engine:string; channel:"stable"|"preview"|"nightly"}; response: ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesResolveLatest]: { request: ManagedEngineRequest; response: ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesRefreshExternal]: { request:void; response:ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesPreviewExternal]: { request:import("./managed-engine-installs.js").ExternalEngineRequest; response:import("./managed-engine-installs.js").ExternalEnginePreview };
  [PlatformChannels.ManagedEnginesUpdateExternal]: { request:import("./managed-engine-installs.js").ExternalEngineConfirm; response:ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesCheckUpdates]: { request: void; response: ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesGetStatus]: { request: void; response: ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesPreview]: { request: ManagedEngineRevisionRequest; response: ManagedEngineInstallPreview };
  [PlatformChannels.ManagedEnginesInstall]: { request: ManagedEngineRevisionRequest; response: ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesCancel]: { request: ManagedEngineRequest; response: ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesRollback]: { request: ManagedEngineRequest; response: ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesChooseModel]: { request: ManagedEngineRequest; response: ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesStart]: { request: ManagedEngineRequest; response: ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesRemove]: { request: ManagedEngineRequest; response: ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesStop]: { request: ManagedEngineRequest; response: ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesOpenWebUi]: { request: ManagedEngineRequest; response: { url: string } };
  [PlatformChannels.ManagedEnginesOpenLog]: { request: ManagedEngineRequest; response: void };
  [PlatformChannels.ManagedEnginesSetActive]: { request: ManagedEngineSetActiveRequest; response: ManagedEnginesStatus };
  [PlatformChannels.ManagedEnginesInspectHealth]: { request: ManagedEngineRequest; response: ManagedEngineHealthCheck };
  [PlatformChannels.ManagedEnginesStatusChanged]: { request: ManagedEnginesStatus; response: void };
  [PlatformChannels.AccelerationComponentsGetStatus]: { request: void; response: AccelerationComponentsStatus };
  [PlatformChannels.AccelerationComponentsRecordConsent]: { request: AccelerationComponentConsentRequest; response: AccelerationComponentsStatus };
  [PlatformChannels.AccelerationComponentsSetChannel]: { request: AccelerationComponentChannelRequest; response: AccelerationComponentsStatus };
  [PlatformChannels.AccelerationComponentsPreview]: { request: AccelerationComponentInstallRequest; response: AccelerationComponentInstallPreview };
  [PlatformChannels.AccelerationComponentsInstall]: { request: AccelerationComponentInstallRequest; response: AccelerationComponentsStatus };
  [PlatformChannels.AccelerationComponentsSelect]: { request: AccelerationComponentSelectRequest; response: AccelerationComponentsStatus };
  [PlatformChannels.AccelerationComponentsRollback]: { request: AccelerationComponentIdRequest; response: AccelerationComponentsStatus };
  [PlatformChannels.AccelerationComponentsRemove]: { request: AccelerationComponentIdRequest; response: AccelerationComponentsStatus };
  [PlatformChannels.AccelerationComponentsInspectHealth]: { request: AccelerationComponentIdRequest; response: AccelerationComponentHealthCheck };
  [PlatformChannels.AccelerationComponentsStatusChanged]: { request: AccelerationComponentsStatus; response: void };
  [PlatformChannels.MemoryLeaseGetStatus]: {
    request: void;
    response: MemoryLeaseStatus;
  };
  [PlatformChannels.MemoryLeaseEnroll]: {
    request: MemoryLeaseEnrollRequest;
    response: MemoryLeaseStatus;
  };
  [PlatformChannels.MemoryLeaseUpdateEnrollment]: {
    request: MemoryLeaseUpdateEnrollmentRequest;
    response: MemoryLeaseStatus;
  };
  [PlatformChannels.MemoryLeaseUnenroll]: {
    request: { id: string };
    response: MemoryLeaseStatus;
  };
  [PlatformChannels.MemoryLeaseUpdateSettings]: {
    request: MemoryLeaseUpdateSettingsRequest;
    response: MemoryLeaseStatus;
  };
  [PlatformChannels.MemoryLeaseHold]: {
    request: MemoryLeaseHoldRequest;
    response: MemoryLeaseStatus;
  };
  [PlatformChannels.MemoryLeaseRelease]: {
    request: { leaseId: string };
    response: MemoryLeaseStatus;
  };
  [PlatformChannels.MemoryLeaseStartEngine]: {
    request: { id: string };
    response: MemoryLeaseStatus;
  };
  [PlatformChannels.MemoryLeaseStatusChanged]: {
    request: MemoryLeaseStatus;
    response: void;
  };
  [PlatformChannels.DemonstrationStart]: {
    request: DemonstrationStartOptions | undefined;
    response: DemonstrationStartResult;
  };
  [PlatformChannels.DemonstrationStop]: {
    request: void;
    response: DemonstrationDocument | null;
  };
  [PlatformChannels.DemonstrationNote]: {
    request: string;
    response: boolean;
  };
  [PlatformChannels.DemonstrationTakeLast]: {
    request: void;
    response: DemonstrationDocument | null;
  };
  [PlatformChannels.DemonstrationGetStatus]: {
    request: void;
    response: DemonstrationStatus;
  };
  [PlatformChannels.DemonstrationStatusChanged]: {
    request: DemonstrationStatus;
    response: void;
  };
  [PlatformChannels.DemonstrationFinished]: {
    request: DemonstrationDocument;
    response: void;
  };
  [PlatformChannels.TakePendingMcpBundleFiles]: {
    request: void;
    response: string[];
  };
  [PlatformChannels.McpBundleFilesOpened]: {
    request: void;
    response: void;
  };
  [PlatformChannels.TakePendingOrvletLinks]: {
    request: void;
    response: PendingOrvletShareLink[];
  };
  [PlatformChannels.OrvletLinksOpened]: {
    request: void;
    response: void;
  };
  [PlatformChannels.GetDesktopSessionActivity]: {
    request: void;
    response: {
      runningAgentSessionCount: number;
    };
  };
  [PlatformChannels.GetDesktopZoomLevel]: {
    request: void;
    response: DesktopZoomState;
  };
  [PlatformChannels.DesktopZoomLevelChanged]: {
    request: DesktopZoomState;
    response: void;
  };
  [PlatformChannels.GetInstalledEditors]: {
    request: void;
    response: EditorInfo[];
  };
  [PlatformChannels.OpenInEditor]: {
    request: { editorId: string; path: string; options?: OpenInEditorOptions };
    response: { success: boolean; error?: string };
  };
  [PlatformChannels.TriggerHapticFeedback]: {
    request: "alignment" | "levelChange" | "generic";
    response: void;
  };
  [PlatformChannels.LocalFileAction]: {
    request: { action: "open" | "reveal" | "quick-look" | "share"; path: string };
    response: { ok: boolean; error?: string };
  };
  [PlatformChannels.EditTextInExternalEditor]: {
    request: { text: string; preferredEditorId?: string | null };
    response: ExternalEditorResult;
  };
  [PlatformChannels.CloseActiveContextRequest]: {
    request: void;
    response: void;
  };
  [PlatformChannels.ExecuteDesktopCommand]: {
    request: DesktopCommandId;
    // Resolves with the main-process handler result, matching the renderer's
    // IPlatformService.executeDesktopCommand Promise<unknown>.
    response: unknown;
  };
  [PlatformChannels.SetApplicationLocale]: {
    request: Locale;
    response: void;
  };
  [PlatformChannels.SetTitleBarTheme]: {
    request: DesktopTitleBarTheme;
    response: void;
  };
  [PlatformChannels.SetWindowRepresentedFilename]: {
    request: string | null;
    response: void;
  };
  [PlatformChannels.PrintDocument]: {
    request: PrintDocumentRequest | undefined;
    response: PrintDocumentResult;
  };
  [PlatformChannels.GetLocalQuickLookThumbnail]: {
    request: LocalQuickLookThumbnailRequest;
    response: LocalQuickLookThumbnailResult;
  };
  [PlatformChannels.SpotlightOpenContent]: {
    request: import("./shortcuts-spotlight.js").SpotlightContinuationTarget;
    response: void;
  };
}
