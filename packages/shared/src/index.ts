/* eslint-disable max-lines -- The shared package's public export surface is one flat list. */
export type {
  FileBinaryPreview,
  FileEntry,
  FileMediaPreview,
  FileStat,
  FileTextSlice,
  FileWatchEvent,
  WorkspaceFileEntry,
  SystemInfo,
  AppSettings,
  ElectronReleaseChannel,
  Locale,
  LocalePreference,
  OrvletInteractionBehavior,
  TabId,
  TabState,
  ResourceUsageCategory,
  ResourceUsageBaseGroupKey,
  ResourceUsageProcess,
  HostResourceUsageProcess,
  ResourceUsageGpuMemoryUnavailableReason,
  ResourceUsageGpuMemoryDevice,
  ResourceUsageGpuMemorySnapshot,
  ResourceUsageSnapshot,
  RemoteTargetSnapshot,
  DevContainerRemoteTargetSnapshot,
  RemoteWorkspaceSessionEntry,
  PersistedWorkspaceSessionEntry,
  ProjectIconSetting,
  ProjectPrefsEntry,
} from "./protocol.js";
export type { WorkspacePurpose } from "./workspacePurpose.js";
export { DEFAULT_LOCALE } from "./protocol.js";
export { ORVLET_VERSION, ORVLET_COMMIT, ORVLET_BUILD_TIME } from "./version.js";
export type { HelloMessage, HelloAckMessage, HelloAckRuntimeEnv, HelloAckRuntimeEnvKey } from "./handshake.js";
export { HELLO_ACK_RUNTIME_ENV_KEYS, sanitizeHelloAckRuntimeEnv } from "./handshake.js";
export type { OrvletEnv, OrvletProductFlavor } from "./env.js";
export type {
  RemoteResourcePackageId,
  RemoteResourcePackageSelection,
} from "./remoteResourcePackages.js";
export type {
  DevContainerConnectOptions,
  DockerConnectOptions,
  RemoteTarget,
  SSHConnectOptions,
  WSLConnectOptions,
} from "./remoteTarget.js";
export { stripRemoteTargetSecrets } from "./remoteTarget.js";
export { buildSshRemoteHostKey, ORVLET_SSH_KEEPER_ENV } from "./remoteSshHostKey.js";
export { buildRemoteEnvironmentKey } from "./remoteEnvironmentKey.js";
export type {
  ShortcutChannel,
  ShortcutCommandEntry,
  ShortcutCommandId,
  GoToTaskShortcutCommandId,
  ParsedShortcutBinding,
} from "./shortcutCommands.js";
export {
  GO_TO_TASK_SHORTCUT_COMMAND_IDS,
  SHORTCUT_COMMANDS,
  getDefaultShortcutBindings,
  goToTaskShortcutIndex,
  isValidShortcutBinding,
  isWindowShortcutCommandId,
  normalizeShortcutKey,
  parseShortcutBinding,
  serializeShortcutBinding,
} from "./shortcutCommands.js";
// View ▸ Split View commands (specs/desktop-windows.md).
export type { SplitViewShortcutCommandId } from "./shortcutCommands.js";
export type { TaskQuickActionShortcutCommandId } from "./shortcutCommands.js";
export { SPLIT_VIEW_SHORTCUT_COMMAND_IDS } from "./shortcutCommands.js";
export { SIDE_PANE_KEYBOARD_SHORTCUT_COMMAND_IDS } from "./shortcutCommands.js";
export type { SidePaneKeyboardShortcutCommandId } from "./shortcutCommands.js";
// Edit ▸ Find macOS menu accelerators (specs/native-desktop-edges.md).
export { MACOS_MENU_DEFAULT_BINDINGS, resolveMacosMenuDefaultBinding } from "./shortcutCommands.js";
export { COMPOSER_SEND_IN_BACKGROUND_WITH_MODIFIED_SEND } from "./shortcutCommands.js";
export { DICTATION_SHORTCUT_COMMAND_IDS } from "./shortcutCommands.js";
export type { DictationShortcutCommandId } from "./shortcutCommands.js";
export * from "./desktopWindows.js";
export * from "./quick-entry-presets.js";
export * from "./quick-quote.js";
export * from "./task-window-restore.js";
export * from "./desktop-main-windows.js";
export {
  ORVLET_ENV,
  ORVLET_PRODUCT_FLAVOR,
  ORVLET_APP_VERSION_ENV,
  ORVLET_BUILD_COMMIT_ID_ENV,
  RUNTIME_ORVLET_DEBUG,
  normalizeOrvletEnv,
  normalizeOrvletProductFlavor,
} from "./env.js";
export * from "./errors.js";
export type { SessionCreateSource } from "./sessionCreateSource.js";
export { resolveSafeEndpointHostname } from "./endpointHostname.js";
export * from "./validation.js";
export * from "./orvlet-engine.js";
export * from "./orvlet-engine-vision-residency.js";
export * from "./orvlet-engine-router-margin-row2544.js";
export * from "./orvlet-engine-monitor.js";
export * from "./orvlet-engine-lan.js";
export * from "./orvlet-engine-api-keys.js";
export * from "./engine-api-tools.js";
export * from "./engine-api-videos.js";
export * from "./orvlet-engine-log-format.js";
export * from "./orvlet-engine-runtime.js";
export * from "./orvlet-engine-relevance.js";
// Image generation with the Orvlet Engine (specs/orvlet-engine-images.md).
export * from "./engine-images.js";
export * from "./engine-image-alpha.js";
export * from "./engine-image-structured-caption.js";
export * from "./engine-image-families.js";
// Primitive-scene 3D generation in the 3D panel (specs/orvlet-engine-row567-3d-generation.md).
export * from "./engine-scenes3d.js";
export * from "./splat-ply.js";
export * from "./prompt-enhance.js";
// Media creation jobs, finishing, video projects and video storyboards on the Local Host (specs/media-creation-jobs.md, specs/video-storyboards-row2643.md).
export * from "./media-studio.js";
export * from "./video-storyboard.js";
export * from "./video-storyboard-plan.js";
export * from "./desktopNativeEdges.js";
export * from "./remoteControl.js";
export * from "./remoteControlCardSchemas.js";
export * from "./preview-tunnel.js";
export * from "./remoteControlArtifacts.js";
export * from "./taskShare.js";
export * from "./automation-runner-target.js";
export * from "./idle-time-tasks.js";
// Orvlet as an MCP server for other apps (specs/mcp-server-mode.md).
export * from "./mcp-bridge.js";
export * from "./cli-link.js";
export * from "./mcp-bonjour.js";
export * from "./mcp-bundled-servers.js";
export * from "./sidecars.js";
// What an IDE companion shares over the bridge (specs/ide-companion.md).
export * from "./ide-context.js";
export * from "./messaging-channels.js";
// Bot channel for WeChat and Feishu: protocol, bind codes and commands; wire protocols live in the bot-channel-wechat and bot-channel-feishu subpaths (specs/bot-channel.md).
export * from "./bot-channel.js";
// macOS privacy blocks on attached files (specs/attachment-privacy-blocks.md).
export * from "./attachment-privacy.js";
export * from "./archive-attachment-guard.js";
// Shortcuts actions and the opt-in Spotlight index (specs/shortcuts-and-spotlight.md).
export * from "./shortcuts-spotlight.js";
export * from "./terminal-settings-import.js";
export * from "./terminal-hibernation.js";
export * from "./terminalShellPreference.js";
// What's new: version, build and bundled release notes (specs/whats-new.md).
export * from "./whats-new.js";
export * from "./orvlet-protocol/index.js";
export * from "./account-provider-state.js";
// re-home: the old agreement weighs the survival document (consumers continue to go through the barrel, 0 perception).
export * from "./orvlet-protocol-legacy-types.js";
export * from "./orvlet-task-types-core.js";
export * from "./orvlet-task-tags.js";
export * from "./task-realtime-core.js";
export * from "./remote-workspace-identity.js";
export * from "./orvlet-api-retry-status.js";
export * from "./orvlet-network-debug-status.js";
export * from "./orvlet-session-visible-content.js";
export * from "./workspaceIdentityEnv.js";
export * from "./conversation-message-projection-policy.js";
export * from "./conversation-preview-artifacts.js";
export * from "./orvlet-session-task-status.js";
export * from "./orvlet-tool-projection-memory.js";
export * from "./orvlet-slash-command-help.js";
export * from "./orvlet-agent-policy.js";
export * from "./orvlet-media-policy.js";
export * from "./media-preview.js";
export * from "./plugin-display-name.js";
export * from "./orvlet-agent-runtime.js";
export * from "./runtimeEnv.js";
export * from "./private-state-write-policy.js";
export * from "./dynamic-workflow-feature.js";
export * from "./visual-workflow/index.js";
export * from "./markdown-artifact-images.js";
export * from "./serviceAuthority.js";
export * from "./server-remote.js";

export interface ICredentialStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export * from "./test-ids.js";
export * from "./test-ids-workflow.js";
export type {
  BrowserPreviewNavigation,
  BrowserPreviewResources,
  CaptureBrowserGuestPageClip,
  CaptureBrowserGuestPageError,
  CaptureBrowserGuestPdfOptions,
  CaptureBrowserGuestPageRequest,
  CaptureBrowserGuestPageResult,
} from "./browser-use/local-preview.js";
export * from "./channels.js";
// Trusted contact check-ins the user sends themselves (specs/trusted-contact.md, row 1514).
export * from "./trusted-contact.js";
export * from "./storage.js";
export * from "./personalization.js";
export * from "./git-workflow-settings.js";
export * from "./workspace-provider.js";
export * from "./provider-account-quota.js";
export * from "./taste-profile.js";
export * from "./taste-reply-attribution.js";
export * from "./git-agent-policy.js";
export * from "./git-remote-origin.js";
export * from "./pull-request-reference.js";
export * from "./linked-pull-requests.js";
export * from "./worktree-cleanup-policy.js";
export * from "./worktree-submodule-init.js";
export * from "./review-guide.js";
export * from "./recipes.js";
export * from "./recipe-extensions.js";
export * from "./task-walkthrough.js";
export * from "./compare-judge.js";
export * from "./auto-routing.js";
export * from "./attempts.js";
export * from "./task-fan-out.js";
export * from "./boost.js";
export * from "./revision-review.js";
export * from "./review-commit-link.js";
export * from "./flint-library.js";
export * from "./wisp-library.js";
export * from "./model-trio.js";
export * from "./model-watch-large-models.js";
export * from "./very-large-open-models.js";
export * from "./model-watch-oct-2026.js";
export * from "./model-watch-digest.js";
export * from "./family-health-board.js";
export * from "./local-model-fit.js";
export * from "./large-model-fit.js";
export * from "./roofline-simulator.js";
export * from "./concurrency-knee.js";
export * from "./train-and-export/index.js";
export * from "./project-knowledge.js";
export * from "./files-folder.js";
export * from "./skill-suggestions.js";
export * from "./desktopMenu.js";
export type { DesktopPreloadBridge } from "./desktopPreloadBridge.js";
export * from "./feedback.js";
export * from "./e2e-test-bridge.js";
export * from "./remoteResourcePackages.js";
export {
  BROWSER_SCREENSHOT_SURFACE_PREPARE_TIMEOUT_MS,
  BROWSER_VIEW_RESTORE_BOOTSTRAP_URL,
  LOCAL_MEDIA_PREVIEW_SCHEME,
  DesktopCommandIds,
  buildLocalMediaPreviewUrl,
  createOpenInEditorRemoteTarget,
} from "./platform.js";
export type { LaunchMarks } from "./launchMarks.js";
export { LAUNCH_MARKS_QUERY_KEY, parseLaunchMarks, serializeLaunchMarks } from "./launchMarks.js";
export type {
  RemoteWorkspaceConnectTrigger,
  CancelPendingRemoteConnectionRequest,
  BindRemoteWorkspaceSessionContextRequest,
  BrowserTabResidencyState,
  BrowserPictureInPictureRequest,
  BrowserPictureInPictureToggleResult,
  BrowserViewCloseTabNotification,
  BrowserViewCloseTabRequest,
  BrowserViewOperationPayload,
  BrowserViewResidencyReportPayload,
  BrowserViewResidencyTransitionPayload,
  BrowserViewRestoredTabShell,
  BrowserViewRestoreTabsRequest,
  BrowserViewScreenshotSurfacePreparePayload,
  BrowserViewScreenshotSurfaceReadyPayload,
  BrowserViewScreenshotSurfaceReleasePayload,
  BrowserViewViewportChangedPayload,
  BrowserCookieImportSource,
  BrowserDataImportRequest,
  ChromeBrowserDataImportError,
  ChromeBrowserDataImportResult,
  ConnectRemoteRequest,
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
  DesktopCommandId,
  DesktopWindowChromeState,
  DesktopZoomState,
  DesktopTitleBarTheme,
  DockerContainerInfo,
  EditorInfo,
  BrowserGuestAttachRejectReason,
  BrowserGuestAttachResult,
  EmbeddedBrowserDataClearResult,
  EmbeddedBrowserOpenUrlRequest,
  IPlatformService,
  EndAllProviderHostsResult,
  OpenInEditorRemoteTarget,
  OpenInEditorOptions,
  RemoteConnectionRuntimeLog,
  RemoteSessionClosedEvent,
  RemoteServiceSession,
  SSHConfigAliasOption,
  TaskNotificationPayload,
  HighRiskApprovalVerificationRequest,
  HighRiskApprovalVerificationResult,
  WSLDistro,
  WindowControlsOverlayMetrics,
  OrvletStdioTapDevState,
  MainSettingsSectionRequest,
  PlatformHardwareAccelerationProfile,
  PlatformMemoryPressureLevel,
  PlatformSystemTelemetry,
  RemoteMcpClientSummary,
} from "./platform.js";
export { BROWSER_COOKIE_IMPORT_SOURCES, MAIN_SETTINGS_SECTION_REQUESTS } from "./platform.js";
export type { OrvletTaskCreateResult } from "./orvlet-task-types.js";
export * from "./orvlet-task-types.js";
export * from "./automation-types.js";
export * from "./automation-rrule.js";
export * from "./task-read-receipt.js";
export * from "./automation-catch-up-notification.js";
export * from "./dots.js";
export * from "./automation-event-trigger.js";
export * from "./automation-github-webhook.js";
export * from "./automation-github-webhook-state.js";
export * from "./csv-table.js";
export * from "./markdown-outline.js";
export * from "./notebook-model.js";
export * from "./route-restore.js";
export * from "./terminal-replay.js";
export * from "./pdf-region.js";
export * from "./element-feedback.js";
export * from "./element-feedback-build.js";
export * from "./element-feedback-resolve.js";
export * from "./element-edit-schema.js";
export * from "./dotEditions.js";
export * from "./learning.js";
export * from "./scoped-models.js";
export * from "./pull-request-watch.js";
export * from "./pull-request-snooze.js";
export * from "./background-task-control-merge.js";
export * from "./background-task-controls.js";
export * from "./background-task-notifications.js";
export * from "./background-bash-jobs.js";
export * from "./orvlet-agent-model-state.js";
export * from "./task-realtime.js";
export { formatTimestamp, formatLogPrefix } from "./log-format.js";
export * from "./model-provider-types.js";
export * from "./provider-provisioning.js";
export * from "./custom-model-value.js";
export * from "./model-selection-types.js";
export * from "./model-selection-key.js";
export * from "./model-selection.js";
export * from "./model-display-name.js";
export * from "./oauth.js";
export * from "./skills-types.js";
export * from "./skill-sync.js";
export * from "./mcp-sync.js";
export * from "./plugin-sync.js";
export * from "./remote-sync.js";
export * from "./plugin-types.js";
export * from "./subagents-types.js";
export * from "./agent-provisioning.js";
export {
  AGENT_SPECULATION_MODES,
  adaptiveSpeculationDefault,
  agentGenerationDefaultsSchema,
  agentSpeculationLabel,
  describeAgentGenerationDefaults,
  engineSpeculationRequest,
  type AgentGenerationDefaults,
  type AgentSpeculationMode,
} from "./agent-profiles.js";
export * from "./settings-source.js";
export * from "./app-runtime-preferences.js";
export * from "./memory-runtime-preferences.js";
export * from "./auto-compact-preferences.js";
export * from "./model-library-folders.js";
export * from "./performance-trace.js";
export * from "./orvlet-engine-templates.js";
export * from "./command-types.js";
export * from "./plugin-marketplaces.js";
export * from "./plugin-suggested-sources.js";
export * from "./lineChangeStat.js";
export * from "./process-names.js";
export * from "./mcp.js";
export * from "./mcp-registry.js";
export * from "./mcp-presets.js";
export * from "./mcp-bundle.js";
export * from "./mcp-bundle-config.js";
export * from "./runtime-tool-runtime.js";
export * from "./git.js";
export * from "./git-ref-name.js";
export * from "./forge.js";
export * from "./git-repository-trust.js";
export * from "./git-reflog.js";
export * from "./git-tags.js";
export * from "./git-stashes.js";
export * from "./git-conflict-preview.js";
export * from "./skill-mcp-dependencies.js";
export * from "./git-conflicts.js";
export * from "./session-search.js";
export * from "./user-terminal.js";
// Knowledge collections (specs/knowledge-collections.md).
export * from "./knowledge.js";
export * from "./knowledge-inspection.js";
export * from "./knowledge-workbench.js";
// Code map: Tree-sitter symbol graph, repository map and code search (specs/code-map.md).
export * from "./code-map.js";
export * from "./code-map-packet-use.js";
export * from "./fim-comparison.js";
export * from "./review-feedback-memory.js";
export * from "./codeMapNextEdits.js";
// Files that may contain secrets, shared by the agent permission flow and the knowledge indexer.
export * from "./secret-file-paths.js";
export * from "./secret-value-patterns.js";
// /fresh, /clone and /handoff (specs/session-continuation-commands.md).
export * from "./task-continuation.js";
export * from "./private-composer-messages.js";
export * from "./conversation-branch-selection.js";
export * from "./file-mention-mode.js";
export * from "./file-mention-local.js";
export * from "./task-loops.js";
// Provider-independent web search (specs/web-search.md).
export * from "./web-search.js";
// Google Docs and Slides export keys and scopes (specs/google-docs-slides-export.md).
export { GOOGLE_WORKSPACE_CLIENT_SECRET_KEY, GOOGLE_WORKSPACE_CREDENTIAL_PREFIX, GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY, GOOGLE_WORKSPACE_SCOPE } from "./google-workspace.js";
export * from "./task-annotations.js";
// App control tools (specs/app-control-tools.md).
export * from "./app-control.js";
// Agent tools for editable motion (specs/editable-motion.md, "Agent tools").
export * from "./motion-agent.js";
export * from "./run-admission.js";
export * from "./lan-relay.js";
export * from "./app-control-workflow.js";
export * from "./plan-approval.js";
export * from "./review-feedback.js";
export * from "./plan-steps.js";
export * from "./gitReview.js";
export * from "./workspaceTextFileEdit.js";
export * from "./texCompile.js";
export * from "./workspaceFindReplace.js";
export * from "./assistant-message-parts.js";
export * from "./orvletPersistedMessageMerge.js";
export * from "./assistant-presentation.js";
export * from "./tool-call-summary.js";
export * from "./tool-identity.js";
export * from "./streaming-tool-input-preview.js";
export * from "./tool-plan-adapter.js";
export * from "./permission-request-preview.js";
export * from "./settings-sync.js";
export * from "./uuid.js";
export * from "./usage-stats.js";
export * from "./otlp-export.js";
export * from "./cliproxy-hub.js";
export * from "./hooks.js";
export * from "./workspaceSessionRestore.js";
export * from "./skill-scan-policy.js";
export * from "./browser-use/index.js";
export * from "./computerUse.js";
export * from "./browserLinkRouting.js";
export * from "./browserSitePermissions.js";
export * from "./appshots.js";
export * from "./meetingNotes.js";
export * from "./transcriptAlignmentFile.js";
export * from "./incrementalTranscription.js";
export * from "./timed-captions.js";
export * from "./speakerIdentification.js";
export * from "./document-scan.js";
export * from "./sshTouchIdAgent.js";
export * from "./sshSecureEnclave.js";
export * from "./orvlet-engine-prompt-cache-key.js";
export * from "./orvlet-engine-flint-checkpoints.js";
export * from "./computerUseRisk.js";
export * from "./linkPreview.js";
export * from "./mediaFetch.js";
export * from "./design-markup-edit.js";
export * from "./collab.js";
export * from "./collab-coedit.js";
export * from "./collab-inbox.js";
export * from "./projectShare.js";
export * from "./voiceInput.js";
export * from "./voiceDictationCleanup.js";
export * from "./imageAttachmentFormats.js";
export * from "./emojiShortcodes.js";
export * from "./voiceAvatarCharacter.js";
export * from "./localSpeech.js";
export * from "./open-speech-models.js";
export * from "./voiceConversation.js";
export * from "./appleConnectors.js";

export {
  parseSubagentMarkdownSelection,
  formatSubagentMarkdownModel,
} from "./subagent-markdown-selection.js";
export * from "./memoryDiagnostics.js";
export * from "./database-startup.js";
export * from "./execution-state.js";

export { bashOutputDisplaySchema } from "./bash-output-display.js";

export * from "./pluginStoreOrder.js";
export * from "./clientConfig.js";
export * from "./pluginStoreOrdering.js";
export * from "./session-debug.js";
export { redactFeedbackText } from "./feedbackPrivacy.js";

export type { BrowserViewSurfaceScaleMode, WindowControlsOverlayReadyPayload } from "./platform.js";

export type { AppSettingsPatch } from "./validationAppSettings.js";
export * from "./model-chat-profiles.js";
export * from "./stream-quality-guard.js";
export * from "./environments.js";
// Runner environments in Settings (specs/cloud-runner-environments-row944-v153.md): transport only.
export * from "./runner-environments.js";
// Runner tasks in the desktop (specs/cloud-runner-sessions.md, "Desktop: Runner tasks"): transport only.
export * from "./runner-tasks.js";
export * from "./repositoryTools.js";
export * from "./cloneLayout.js";
export * from "./externalEditor.js";
// orvlet:// sharing links, the extension allowlist, internal references and secret redaction
// (specs/orvlet-links.md, specs/extension-allowlist.md, specs/internal-references.md,
// specs/conversation-export.md).
export * from "./orvlet-links.js";
export * from "./orvlet-ssh-link.js";
export * from "./orvlet-new-link.js";
export * from "./extension-allowlist.js";
export * from "./internal-references.js";
export * from "./secret-text-redaction.js";
export * from "./reasoning-format.js";

export * from "./selection-filter.js";
// Pure logic kept for planned work; see each spec's status. Nothing here is mounted in the UI yet.
export * from "./browserShortcuts.js";
export * from "./taskHierarchy.js";
export * from "./contextualClips.js";
export * from "./shellRunbooks.js";
export * from "./terminalBlocks.js";
export * from "./terminalMultiDispatch.js";
export * from "./shellCommandEditor.js";
export * from "./folderSync.js";
export * from "./inlineCompletions.js";
export * from "./editorCompletions.js";
export * from "./editorEditSuggestions.js";
export * from "./editorEditFlow.js";
export * from "./visualInteractiveRebase.js";
export * from "./gitSubmodules.js";
export * from "./gitLfs.js";
export * from "./sshJumpHostRouting.js";
export * from "./sshWorktreeFolder.js";
export * from "./sshHostCommand.js";
export * from "./sshHostKeyPrompt.js";
export * from "./remoteFiles.js";
export * from "./remoteFilesRpc.js";
export * from "./experimental-features.js";
export * from "./mcp-sandbox.js";
export * from "./audit-log.js";
export * from "./audit-log-coverage.js";
export * from "./offline-mode.js";
export * from "./command-dry-run.js";
export * from "./git-history-workbench.js";
export * from "./git-commit-split.js";

export * from "./model-signatures.js";

export * from "./git-batch.js";
export * from "./git-default-branch-pull.js";
export * from "./worktree-branch-naming.js";
export * from "./merge-agent-credits.js";
export * from "./remote-environment-limit.js";

export { shellFileObservationsSchema, type ShellFileObservations } from "./shell-file-observations.js";

export * from "./gitBranchStacks.js";
export * from "./computerUseBatchBudget.js";

export * from "./worktree-readiness.js";
export * from "./worktree-parking.js";

export type { WorktreeParkingUseTarget, WorktreeParkingUsePermit, WorktreeParkingUseAdmission } from "./worktree-parking-admission.js";

export { parseJsonlTablePreview, type JsonlPreviewLimits, type JsonlTablePreview } from "./jsonlTablePreview.js";

export * from "./restored-integration-contracts.js";
export * from "./safe-mode.js";
export * from "./prompt-cache-idle.js";
export * from "./exact-head-merge-readiness.js";
export * from "./handoff-workspace-drift.js";
export * from "./quality-canons.js";
export * from "./engine-recall-cache.js";
export * from "./engine-reasoning-budget-loop-guard.js";
export * from "./engine-kernel-contract.js";
export * from "./lora-affine4-fold.js";
export * from "./phone-control.js";
export * from "./review-comment-reanchor.js";
export * from "./markdown-block-diff.js";
export * from "./browserHistory.js";
export * from "./screenRegion.js";
export * from "./whiteboardBoard.js";
export * from "./simulator-lifecycle.js";
export * from "./simulator-controls.js";
export * from "./youtube-transcript.js";
export * from "./activity-timeline.js";
export * from "./page-annotation-api.js";
export * from "./review-comment-resolve.js";
export * from "./task-record-trash.js";
export * from "./training-agent.js";

// Plugin-exposed searchable @ items (specs/plugin-mention-items.md).
export * from "./plugin-mention-items.js";
export * from "./background-sessions.js";
export * from "./background-session-summary.js";
export * from "./large-task.js";
// The board contract's canonical module is ./whiteboardBoard.js (also the
// "@orvlet/shared/whiteboard-board" subpath); ./whiteboard-board.js is not re-exported here.

export type { TraceSummaryResult, TraceSummary } from "./trace-summary.js";

export * from "./scheduled-delivery.js";
export * from "./acceleration-components.js";
export * from "./pr-ci-mcp.js";
export * from "./saved-views.js";
export * from "./lco-omni-embeddings.js";
export * from "./knowledge-rag-mcp.js";
export * from "./tool-protocol-eval.js";
export * from "./remote-engine-profiles.js";
export * from "./game-engine-extended-targets.js";
