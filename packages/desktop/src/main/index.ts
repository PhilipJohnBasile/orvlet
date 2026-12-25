import { createRemoteMcpMilestoneSource, windowMilestoneRoutes } from "./remoteMcp/remoteMcpMilestoneSource.js";
import type { ArtifactFileTickets } from "./artifacts/artifactFileTickets.js";
import type { VisualReplyPreviewService } from "./artifacts/visualReplyPreview.js";
/* eslint-disable max-lines */
import {
  createOfflineModeState,
  currentOfflineModeState,
  installNodeOfflineGuard,
  networkAuditFilePath,
} from "@orvlet/shared/offline-guard";
import {
  buildRuntimeProcessEnvPatch,
  captureLoginShellEnvSnapshot,
  createSettingService,
  getConversationWorkspaceDir,
  getOrvletDataRootDir,
  loadManagedPolicySettings,
  normalizeRuntimeProcessEnv,
  setDataBaseDir,
} from "@orvlet/services/node";
import { getTemporaryChatCount } from "./temporaryChatRegistry.js";
import {
  type AppQuitAction,
  confirmAppQuitWith,
  HostRunningTaskCounts,
  shouldConfirmAppQuit as shouldConfirmAppQuitForState,
} from "./appQuitGuard.js";
import { stopDesktopPerformanceTraceForShutdown } from "./desktopPerformanceTrace.js";
import {
  DEFAULT_LOCALE,
  DesktopCommandIds,
  formatModelDisplayName,
  HostMessageTypes,
  PlatformChannels,
  type AppSettings,
  type AppSettingsPatch,
  type Locale,
  type MainWindowDescriptor,
  BROWSER_BACKEND_DISCOVERY_ID,
  BROWSER_ATTENTION_PAUSED_CODE,
  BROWSER_ATTENTION_UNSUPPORTED_BACKEND_MESSAGE,
  recoverMainWindowDescriptors,
  applySshAuthSockGate,
  SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV,
} from "@orvlet/shared";
import { randomUUID } from "node:crypto";
import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  MessageChannelMain,
  nativeImage,
  nativeTheme,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  webContents,
} from "electron";
import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir, hostname, networkInterfaces, tmpdir } from "node:os";
import {
  resolveAppShutdownPolicy,
  selectAppShutdownPolicy,
  type AppShutdownKind,
} from "./appShutdownPolicy.js";
import { BroadcastHub } from "./broadcastHub.js";
import { createPowerResumeForwarder } from "./desktopPowerResume.js";
import { EMBEDDED_BROWSER_PARTITION } from "./browserDataManager.js";
import { buildBrowserViewCloseTabNotification } from "./browserView/browserCloseTabNotification.js";
import { BrowserGuestManager } from "./browserView/browserGuestManager.js";
import { setBrowserRecordingReleaser } from "./browserView/browserGuestManagerRegistry.js";
import { registerBrowserCredentialFillIpc, registerBrowserSavedPasswordsIpc } from "./browserView/browserCredentialFillIpc.js";
import { BrowserPasswordGrants, resolveSavedPasswordSource } from "./browserView/browserSavedPasswords.js";
import { createPasswordManagerRegistry, findOnePasswordCli, PasswordManagerChoice } from "./browserView/browserPasswordManagers.js";
import { BrowserExtensions } from "./browserView/browserExtensions.js";
import { registerBrowserExtensionsIpc } from "./browserView/browserExtensionsIpc.js";
import {
  browserOperationResetsResizeBaseline,
  resolveBrowserOperationTabId,
} from "./browserView/browserOperationIndicator.js";
import { installBrowserRestoreBootstrapProtocol } from "./browserView/browserRestoreBootstrapProtocol.js";
import { createDesktopBrowserScreenshotSurfaceCoordinator } from "./browserView/browserScreenshotSurfaceCoordinatorWiring.js";
import { createElectronBrowserWebmRecorder } from "./browserView/electronBrowserWebmRecorder.js";
import { createBrowserPictureInPictureController } from "./browserView/browserPictureInPicture.js";
import {
  configureDatabaseStartupQuit,
  onLocalDatabaseStartupReady,
} from "./databaseStartupRelay.js";
import {
  rebuildApplicationMenu,
  resolveSystemApplicationLocale,
  updateOrvletStdioTapDevMenuState,
} from "./desktopApplicationMenu.js";
// specs/desktop-windows.md: Split View menu state, task windows, Quick Entry and Handoff.
import {
  applySplitViewMenuState,
  getSplitViewMenuStateForWebContents,
  registerSplitViewMenuState,
} from "./desktopSplitViewMenu.js";
import {
  createTaskWindowManager,
  getTaskWindowTaskId,
  isTaskWindow,
  isTaskWindowAlwaysOnTop,
  listTaskWindows,
} from "./desktopTaskWindows.js";
import { taskWindowAlwaysOnTopMenuState } from "./desktopTaskWindowAlwaysOnTop.js";
import { createDesktopQuickEntry, type QuickEntrySettings } from "./desktopQuickEntry.js";
import { createDesktopAppshots, type DesktopAppshots, type DesktopAppshotsSettings } from "./appshots/desktopAppshots.js";
import { createVoiceScreenContextHandler } from "./appshots/voiceScreenContextIpc.js";
import { createActivityTimelineService, type ActivityTimelineService } from "./activityTimeline/activityTimelineService.js";
import { createActivityTimelineSampler } from "./activityTimeline/activityTimelineSampler.js";
import { broadcastActivityTimelineChanged, registerActivityTimelineIpc } from "./activityTimeline/activityTimelineIpc.js";
import { registerSimulatorLifecycleIpc } from "./mobileDevices/simulatorLifecycleIpc.js";
import { createSimctlControlPort, createSimulatorControls } from "./mobileDevices/simulatorControls.js";
import { registerSimulatorControlsIpc } from "./mobileDevices/simulatorControlsIpc.js";
import { createScreenRegionCapture, nodeScreenRegionRunner } from "./appshots/screenRegionCapture.js";
import { captureVoiceTestScreen, resolveVoiceTestScreen } from "./appshots/voiceTestScreen.js";
import { createVoiceModeShortcut, type VoiceModeShortcut } from "./voice/voiceModeShortcut.js";
import { createDesktopGlobalDictation } from "./voice/globalDictationMain.js";
import { isGlobalDictationTypingSuppressed } from "./voice/voiceTestMode.js";
import { inferenceSampleFromEngineStatus } from "./training/inferenceMemory.js";
import { registerMeetingsCaptureIpc } from "./meetingsCaptureMain.js";
import { registerMeetingNotesIpc } from "./meetingNotesMain.js";
import { registerTaskRecordTrashIpc } from "./taskRecordTrashIpc.js";
import { registerTranscriptAlignmentFileIpc } from "./transcriptAlignmentFileMain.js";
import { registerSpeakerIdentificationIpc } from "./speakerIdentificationMain.js";
import { registerDocumentScanIpc } from "./documentScanMain.js";
import { createDesktopSshTouchIdAgent, sshTouchIdAgentSocketPath } from "./sshTouchIdAgentMain.js";
import { installSshSecureEnclaveKeys } from "./sshSecureEnclaveMain.js";
import { appLockSettingsFromManagedPolicy, createDesktopAppLockV153Row1025 } from "./desktopAppLockV153Row1025.js";
import { createTrustedContactDraftHandler } from "./trustedContactMain.js";
import { createDeviceOwnerAuth, DeviceOwnerAuthError } from "./desktopDeviceOwnerAuth.js";
import type { GlobalDictationShortcut } from "./voice/globalDictation.js";
import { registerDesktopHandoff, type SpotlightContentContinuationTarget } from "./desktopHandoff.js";
import {
  readNativeWindowTabbingPreference,
  registerNativeWindowTabbingHandler,
  resolveNativeWindowTabbingEnabled,
} from "./desktopNativeWindowTabbing.js";
import { maybeWarnArchitectureMismatch } from "./desktopArchitectureGuard.js";
import { executeDesktopCommand } from "./desktopCommandHandlers.js";
import { attachMainWindowCrashRecovery } from "./desktopCrashCapture.js";
import { installMainProcessErrorHandling } from "./desktopCrashRecoveryMain.js";
import { loadLmStudioCliModel } from "./lmStudioSpeculativeLoad.js";
import {
  focusTaskNotificationWindow,
  openTaskFromNotification,
  relayTaskNotificationAction,
  setDesktopNotificationAppLock,
  setDesktopNotificationPreferences,
  setDesktopTimeSensitiveApprovalAlerts,
  setDesktopTimeAndFocus,
  disposeDesktopQuietHours,
  showCatchUpRunNotification,
} from "./desktopNotifications.js";
import { createDesktopBreakReminders } from "./desktopBreakReminders.js";
import { createDesktopMemoryWarning } from "./desktopMemoryWarning.js";
import {
  createWidgetSnapshotWriter,
  resolveWidgetAppGroup,
  widgetSnapshotPath,
} from "./desktopWidgetSnapshot.js";
import { companionSummaryForLock } from "./desktopAppLockSurfaces.js";
import { installAppLockTotp, type AppLockTotpInstallation } from "./desktopAppLockTotpMain.js";
import { installDesktopNativeEdges, type DesktopNativeEdges } from "./desktopNativeEdges.js";
import { installRemoteControl } from "./remoteControl/remoteControlMain.js";
import { installTaskShare } from "./taskShare/taskShareMain.js";
import { enforceManagedPolicyAtStartup } from "./managedPolicyStartup.js";
import { installPeerEnvironments } from "./peerEnvironments/peerEnvironmentsMain.js";
import { installCollab } from "./collab/collabMain.js";
import { installProjectShare } from "./projectShare/projectShareMain.js";
import { installLanRelay } from "./lanRelay/lanRelayMain.js";
import { installLinkPreviews } from "./linkPreview/linkPreviewMain.js";
import { installMediaFetch } from "./mediaFetch/mediaFetchMain.js";
import { installKeptEngineSupport } from "./providerHost/providerHostMain.js";
import { installMessagingChannels } from "./messagingChannels/channelsMain.js";
import { installMcpBridge, type McpBridgeInstallation } from "./mcpBridge/mcpBridgeMain.js";
import { installCliLink } from "./cliLink/cliLinkMain.js";
import { createExternalWebLinkRouter, isHttpUrlText, parseExternalWebTarget } from "./externalWebLinksMain.js";
import { McpBonjourBrowser } from "./mcpDiscovery/mcpBonjourBrowser.js";
import { listBundledMcpServers } from "./mcpBundledServers/bundledMcpServers.js";
import {
  OrvletEngineClusterDiscovery,
  orvletEngineClusterDiscoveryUnavailableResult,
} from "./orvletEngineClusterDiscovery.v153Row583.js";
import { LocalInferenceEndpointDiscovery } from "./localInferenceEndpointDiscovery.js";
import { localInferenceDiscoveryUnavailableResult } from "@orvlet/shared/local-inference-discovery";
import { installSidecars, type SidecarsInstallation } from "./sidecars/sidecarsMain.js";
import { installMlxRing, type MlxRingInstallation } from "./mlxRing/mlxRingMain.row1187.js";
import { installShortcutsAndSpotlight } from "./shortcuts/shortcutsSpotlightMain.js";
import { readWhatsNew, resolveReleaseNotesPath } from "./whatsNew.js";
import { createOpenSourceLicenses, resolveThirdPartyNoticesPath } from "./openSourceLicenses.js";
import { automaticUpdateSwitchDeps, createAutomaticUpdateCheck } from "./updates/automaticUpdateCheck.js";
import { createDesktopUpdates } from "./updates/desktopUpdates.js";
import { createInstallResultStore } from "./updates/installJourney.js";
import { createQuitChord } from "./quitChord.js";
import { removeSupersededApp, runInstall } from "./updates/installUpdate.js";
import { resolveDesktopReleaseFeedConfig } from "./updates/testBuildReleaseFeed.js";
import { updateFeedChannelSchema, type UpdateFileActionResult } from "@orvlet/shared/release-feed";
import { applyDockIconStyle, storeCustomDockIcon, storeCustomImage } from "./desktopDockIcon.js";
import { companionPetPagePath, createCompanionPetOverlay } from "./companionPetOverlay.js";
import { COMPANION_CUSTOM_MAX_BYTES } from "@orvlet/shared/companion-pet";
import { OfficeAddinMainV153Row761 } from "./officeAddinMainV153Row761.js";
import { listInstalledOfficeApps, openInOfficeApp } from "./desktopOfficeHandoff.js";
import {
  createHardwareKeypad,
  runKeypadAction,
  type KeypadActionDeps,
  type KeypadSettings,
} from "./desktopHardwareKeypad.js";
import { createWakeScheduler, readPmsetSchedule, runPrivilegedWithOsascript } from "./desktopWakeScheduler.js";
import { createBleBuddy } from "./desktopBleBuddy.js";
import { spawnBuddyProcess } from "./desktopBleBuddyProcess.js";
import { createAboutSnapshot, readBuildMetadata, resolveInstalledAppVersion } from "./about.js";
import { spawnCronScheduler, type CronSchedulerHandle } from "./desktopCronScheduler.js";
import { createCronSchedulerStartGate } from "./cronSchedulerStartGate.js";
import { parseLowPowerMode, readIdleTaskSignals, registerIdleTaskSignalsIpc } from "./idleTaskSignals.js";
import { readBackgroundActivityRequest, watchBackgroundActivityRequests } from "./backgroundActivityRequests.js";
import { applyDesktopSafeModeFromArgv, registerDesktopSafeModeIpc } from "./desktopSafeMode.js";
import { registerSandboxCertificateAuthorityIpc } from "./sandboxCertificateAuthorityIpc.js";
import { createScheduledRunKeepAwake } from "./desktopScheduledRunKeepAwake.js";
import type { ComputerUseController } from "./computerUse/computerUseController.js";
import { createDesktopComputerUse, registerComputerUseIpcHandlers } from "./computerUse/computerUseMain.js";
import { COMPUTER_USE_FORBIDDEN_BUNDLE_IDS } from "./computerUse/computerUseController.js";
import {
  createDesktopVoice,
  refreshVoiceWakeWord,
  registerVoiceIpcHandlers,
  startVoiceWakeWord,
} from "./voice/voiceMain.js";
import {
  createEngineDictationTranscriber,
  createMainOrvletEngineMedia,
  createEngineRealtimeTranscriptionOpener,
  registerOrvletEngineVoiceIpcHandlers,
} from "./orvletEngineVoice.js";
import { registerOrvletEngineReasoningIpcHandler } from "./orvletEngineReasoningIpc.js";
import { createDesktopLocalSpeech, localSpeechKeepDir, type DesktopLocalSpeech } from "./localSpeechIpc.js";
import { createOllamaManagedServer, type OllamaManagedServer } from "./ollamaManagedServer.js";
import { createLoginShellEnvironmentReader } from "./ollamaManagedServerSetup.js";
import { broadcastOllamaServerStatus, registerOllamaManagedServerIpc } from "./ollamaManagedServerIpc.js";
import { createManagedEngineManager, type ManagedEngineManager } from "./managedEngines/managedEngineManager.js";
import { broadcastManagedEnginesStatus, chooseGgufModelFile, registerManagedEngineIpc } from "./managedEngines/managedEngineIpc.js";
import { readDeveloperDirectory, readFreeBytes } from "./managedEngines/managedEngineHost.js";
import { createAccelerationComponentManager } from "./accelerationComponents/accelerationComponentManager.js";
import type { AccelerationComponentManager } from "./accelerationComponents/accelerationComponentContract.js";
import { broadcastAccelerationComponentsStatus, registerAccelerationComponentIpc } from "./accelerationComponents/accelerationComponentIpc.js";
import { installMemoryLeaseBroker } from "./memoryLease/memoryLeaseIpc.js";
import { setEngineBrokerNotificationSettings } from "./memoryLease/engineBrokerNotifier.js";
import type { MemoryLeaseBroker } from "./memoryLease/memoryLeaseBroker.js";
import { installTrainingSupport } from "./training/trainingIpc.js";
import { createTrainingAgentService } from "./training/trainingAgentService.js";
import { installSpecialistRoutingIpc } from "./specialistRoutingIpc.js";
import type { TrainingSupervisor } from "./training/trainingSupervisor.js";
import { registerOrvletEngineImageIpcHandlers } from "./orvletEngineImages.js";
import { registerOrvletEngineScenes3dIpcHandlers } from "./orvletEngineScenes3d.js";
import { registerOrvletEnginePromptEnhanceIpcHandlers } from "./orvletEnginePromptEnhance.js";
import { registerOrvletEngineFileMentionIpcHandlers } from "./orvletEngineFileMention.js";
import type { VoiceController } from "./voice/voiceController.js";
import { createDesktopAppleConnectors, registerAppleConnectorIpcHandlers } from "./appleData/appleDataMain.js";
import { createMobileDeviceScreens } from "./mobileDevices/mobileDeviceScreens.js";
import { createDeviceHosts } from "./mobileDevices/deviceSshHosts.js";
import { registerDeviceHostsIpc } from "./mobileDevices/deviceHostsIpc.js";
import { withDeviceHosts } from "./mobileDevices/mobileDeviceHostScreens.js";
import { registerMobileDeviceScreenIpcHandlers } from "./mobileDevices/mobileDeviceScreensIpc.js";
import { registerFramebufferIpcHandlers } from "./framebuffer/framebufferIpc.js";
import {
  applyChronicleSettings,
  chronicleWindowPolicy,
  createDesktopChronicle,
  watchScreenLock,
} from "./chronicle/chronicleMain.js";
import { isChronicleSettingsPatch } from "@orvlet/shared/chronicle";
import { createDesktopDemonstrationRecorder } from "./demonstration/demonstrationMain.js";
import type { DemonstrationRecorder } from "./demonstration/demonstrationRecorder.js";
import type { ChronicleService } from "./chronicle/chronicleService.js";
import { createDesktopBrowserMemory } from "./browserMemory/browserMemoryMain.js";
import { createBrowserDownloadHistory, type BrowserDownloadHistory } from "./browserView/browserDownloadHistory.js";
import { broadcastBrowserDownloadsChanged, registerBrowserDownloadsIpcHandlers } from "./browserView/browserDownloadsIpc.js";
import { createBrowserCookiePolicy, type BrowserCookiePolicy } from "./browserView/browserCookiePolicy.js";
import { broadcastBrowserKeepCookiesChanged, registerBrowserCookiePolicyIpcHandlers } from "./browserView/browserCookiePolicyIpc.js";
import { createBrowserHistoryStore } from "./browserView/browserHistoryStore.js";
import { broadcastBrowserHistoryChanged, registerBrowserHistoryIpcHandlers } from "./browserView/browserHistoryIpc.js";
import type { BrowserAttentionLease, BrowserSitePermissions } from "@orvlet/shared";
import { createBrowserAttentionCoordinator } from "./browserView/browserAttentionMain.js";
import {
  createSupervisedTabRecovery,
  setSupervisedTabRecovery,
  SUPERVISED_TAB_RECOVERY_FILE,
} from "./browserView/supervisedTabRecovery.js";
import {
  createMcpBundleOpenFileQueue,
  extractMcpBundlePathsFromArgv,
  isMcpBundleFilePath,
  registerMcpBundleOpenFileIpc,
} from "./mcpBundleOpenFile.js";
import { adoptSelectionFile, createSettingLatch } from "./openedFilesQueue.js";
import { createTempTextAttachment } from "./tempTextAttachment.js";
import {
  classifyOpenedPath,
  createOpenedFiles,
  registerOpenedFilesIpc,
  statOpenedPathKind,
} from "./openedFiles.js";
import {
  prepareFoundationModelsBridge,
  startFoundationModelsBridge,
  type FoundationModelsBridgeHandle,
} from "./foundationModelsBridge.js";
import {
  answerOrvletEngineRequest,
  buildOrvletEngineOptions,
  createOrvletEngineSupervisor,
  type OrvletEngineSupervisor,
} from "./orvletEngine.js";
import { createModelUpgradeScheduler, type ModelUpgradeScheduler } from "./orvletModelUpgradeScheduler.js";
import {
  encryptedModelVaultHelperPath,
  installEncryptedModelVaults,
  withVaultFolders,
} from "./encryptedModelVaultMain.js";
import { createTensorParallelServe, type TensorParallelServe } from "./tensorParallelServe.js";
import { registerTensorParallelIpcHandlers } from "./tensorParallelIpc.js";
import { registerWeightSpaceIpcHandlers } from "./weight-space/weightSpaceIpc.js";
import type { EncryptedModelVaultManager } from "./encryptedModelVaults.js";
import type { OrvletEnginePower } from "@orvlet/shared/orvlet-engine";
import {
  createDeepLinkSingleInstanceData,
  extractDeepLinkUrlFromArgs,
  extractOpenWorkspacePathFromArgs,
  extractWorkspaceOpenPath,
  isWorkspaceOpenUrl,
} from "./desktopDeepLinkUrl.js";
import { hardwareAccelerationEnabledAtStartup } from "./desktopEarlyChromiumHardwareAccelerationBootstrap.js";
import {
  applyMacOsChromiumRuntimeFlags,
  shouldHoldAppSuspensionBlocker,
} from "./macosChromiumRuntimeFlags.js";
import { installDesktopGpuCrashRecovery } from "./desktopGpuCrashRecovery.js";
import "./desktopEarlyDataBaseDirBootstrap.js";
// Local-only crash capture; must follow the data-directory bootstrap (specs/standalone-desktop.md).
import "./appCrashCaptureBootstrap.js";
import { installFinderOpenFolderWorkflow } from "./desktopFinderOpenFolderWorkflow.js";
import { installSendToOrvletServices, removeSendToOrvletServices } from "./desktopSendToOrvletServices.js";
import {
  createSelectedTextAiMain,
  type SelectedTextAiMain,
  type SelectedTextAiTargetWindow,
} from "./selectedTextAiMain.js";
import {
  disposeHostProcess,
  disposeHostProcessAndWait,
  listDisposingHostProcesses,
  pdfTextHelperCandidatePath,
  spawnHostProcess,
} from "./desktopHostProcess.js";
import { markMainLaunchAppReady } from "./desktopLaunchMarks.js";
import { resolveDesktopSettingsFilePath } from "./desktopSettingsPath.js";
import { createOrvletEngineLanSharing, localHostLabel, type OrvletEngineLanSharingService } from "./orvletEngineLanSharing.js";
import { PasskeySharedAccess } from "./passkeySharedAccess.row1515.js";
import { createOrvletEngineUsageReader, type OrvletEngineUsageReader } from "./orvletEngineUsage.js";
import { createOrvletEngineApiKeys, type OrvletEngineApiKeys } from "./orvletEngineApiKeys.js";
import { createOrvletEngineAgentKeys, type OrvletEngineAgentKeys } from "./orvletEngineAgentKeys.js";
import type { OrvletEnginePromptCacheKey } from "./orvletEnginePromptCacheKey.js";
import { createDesktopPromptCacheKey } from "./orvletEnginePromptCacheKeyMain.js";
import { registerFlintCheckpointsIpc } from "./orvletEngineFlintCheckpointsMain.js";
import { ORVLET_AGENT_KEYS_FILE_NAME } from "@orvlet/shared/orvlet-engine-agent-keys";
import { installOrvletEngineApiTools } from "./orvletEngineApiToolsMain.js";
import { installOrvletEngineApiVideos } from "./orvletEngineApiVideosMain.js";
import { createDesktopCredentialEncryption } from "./desktopCredentialEncryption.js";
import { registerFontLibraryIpc } from "./fontLibraryIpc.js";
import { registerPlatformIpcHandlers } from "./desktopMainIpcPlatform.js";
import { openDesktopPath } from "./file-open-apps/openDesktopPath.js";
import { createMacOwnerVerification } from "./highRiskApprovalVerificationPolicy.js";
import { registerHighRiskApprovalVerificationIpc } from "./desktopHighRiskApprovalVerification.js";
import { registerDesktopHaptics, setDesktopHapticFeedback } from "./desktopHaptics.js";
import { desktopMacHelperPath, deviceOwnerAuthHelperPath } from "./desktopMacHelperPath.js";
import { createRepresentedFilenameController } from "./desktopRepresentedFilename.js";
import { registerDesktopPrintDocumentIpcHandler } from "./desktopPrintDocument.js";
import {
  createMacQuickLookBridge,
  requestLocalQuickLookThumbnail,
} from "./macQuickLookBridge.js";
import { createDesktopSecureEnclave, SECURE_ENCLAVE_PROOF_ENV } from "./desktopSecureEnclave.js";
import { registerRemoteIpcHandlers } from "./desktopMainIpcRemote.js";
import { resolveSshHostCommand } from "./sshHostCommandRunner.js";
import {
  applyDesktopChromiumNetworkPolicies,
  applyEmbeddedBrowserPartitionNetworkPolicy,
} from "./desktopNetworkPolicy.js";
import { UserChromeBackend } from "./realChrome/userChromeBackend.js";
import { createEnvironmentTabsBrowserBackend } from "./browserTabs/environmentTabsBrowserBackend.js";
import { registerUserChromeIpc } from "./realChrome/userChromeIpc.js";
import { UserChromeSiteGrants } from "./realChrome/userChromeSiteGrants.js";
import { userChromeProfileDirectory } from "./realChrome/userChromeLauncher.js";
import {
  UserChromeExtensionBridge,
  userChromeExtensionDirectory,
} from "./realChrome/userChromeExtensionBridge.js";
import { resolveChromeExecutablePath } from "./chromeExecutableDiscovery.js";
import {
  BrowserTaskProfiles,
  getBrowserTaskProfiles,
  setBrowserTaskProfiles,
} from "./browserTaskProfiles.js";
import {
  BrowserTemporarySessions,
  getBrowserTemporarySessions,
  setBrowserTemporarySessions,
} from "./browserTemporarySessions.js";
import {
  clearDeepLinkRoutesForWindow,
  handleDeepLink,
  handleOpenWorkspacePath,
  registerDeepLinkProtocol,
  resolveExternalWorkspaceOpenDialogCopy,
  setShortcutUrlHandler,
} from "./desktopDeepLink.js";
import { resolveOrvletBuiltinProviderConfigFilePath } from "./desktopProviderConfig.js";
import { createRemoteWorkspaceSessionManager } from "./desktopRemoteSessions.js";
import {
  getCredentialsDir,
  isDockerDaemonAvailable,
  listAvailableDockerContainers,
  listAvailableWSLDistros,
  listSSHConfigAliases,
  resolveRemoteAssetDirs,
  runtimeApplicationName,
  runtimeBackgroundAcceptance,
  runtimeHomePath,
  runtimeSessionDataPath,
  runtimeUserDataPath,
  shouldUseElectronDefaultUserDataPath,
} from "./desktopRuntimeEnv.js";
import { handleSecondInstanceWorkspaceRequest } from "./desktopSecondInstanceDeepLink.js";
import { createOrvletShareLinkRouter, registerOrvletShareLinkIpc } from "./orvletShareLinks.js";
import {
  isDesktopAppUrl,
  restrictAppWindowNavigation,
} from "./desktopWindowChrome.js";
import { BROWSER_LOCAL_PREVIEW_PRIVILEGES } from "./browser-local-preview/index.js";
import { installArtifactSandbox, withArtifactSchemePrivilege } from "./artifacts/index.js";
import { installDesktopSessionPermissionPolicy } from "./desktopRendererSecurityPolicy.js";
import {
  createWindow,
  focusWorkspaceInExistingWindow,
  showCurrentWindowFromDock,
  syncApplicationUnreadBadge,
} from "./desktopWindowLifecycle.js";
import type { DesktopWindowSize } from "./desktopWindowSize.js";
import { cascadeDesktopWindowPlacement } from "./desktopWindowPlacement.js";
import {
  createMainWindowFocusHistory,
  isFloatingPreviewWindow,
  pickMainCommandWindow,
  setFloatingPreviewWindowPredicate,
  setMainCommandWindowResolver,
  withoutFloatingPreview,
} from "./desktopMainWindowFocus.js";
import { resolveCanonicalWslTarget } from "./desktopWslTargetResolver.js";
import { clampDesktopZoomLevel, resolveDesktopZoomLevelFromFactor } from "./desktopZoom.js";
import { flushMainE2ECoverage } from "./e2eCoverage.js";
import { EmbeddedBrowserJavaScriptDialogController } from "./embeddedBrowserJavaScriptDialog.js";
import {
  createLocalMediaPreviewPathRegistry,
  installLocalMediaPreviewProtocol,
  registerLocalMediaPreviewScheme,
} from "./localMediaPreviewProtocol.js";
import { installAppIpcSenderGate } from "./desktopIpcSenderGate.js";
import { flushMainLogSync, getLogDir, logger } from "./logger.js";
import { activateMainWindow, createPrimaryWindowCoordinator } from "./primaryWindowCoordinator.js";
import {
  createMainWindowTracker,
  resolveRestoredMainWindowPlacements,
  type MainWindowTracker,
} from "./desktopMainWindows.js";
import { setBrowserUseGuestWebContentsIdsProvider, setEngineProcessProvider } from "./resourceManagerWindow.js";
import { resolveStartupWindowBootstrap, type StartupWindowBootstrap } from "./startupWorkspace.js";
import {
  createStartupDeepLinkConsumptionGate,
  resolveExplicitStartupWorkspaceBootstrap,
  type ExplicitStartupWorkspaceRequest,
} from "./startupWorkspaceDeepLinkGate.js";
import { TaskRealtimeBus } from "./taskRealtimeBus.js";
import { LocalRuntimeOwners } from "./localRuntimeOwners.js";

// One privileged-scheme registration covers orvlet-media and the artifact sandbox (specs/artifacts.md).
registerLocalMediaPreviewScheme(withArtifactSchemePrivilege({
  registerSchemesAsPrivileged: schemes =>
    protocol.registerSchemesAsPrivileged([...schemes, BROWSER_LOCAL_PREVIEW_PRIVILEGES]),
}));
// Safe mode (specs/safe-mode.md) is decided from this launch's arguments before any Host or agent
// process starts, so each inherits ORVLET_SAFE_MODE.
applyDesktopSafeModeFromArgv();
const localMediaPreviewPathRegistry = createLocalMediaPreviewPathRegistry();
let artifactFileTickets: ArtifactFileTickets | undefined;
let visualReplyPreviewService: VisualReplyPreviewService | undefined;

// Every IPC channel answers only the main frame of an Orvlet window showing the interface. It is
// installed before any channel is registered. The embedded browser's dialog channel comes from a
// guest page by design and validates its own sender (specs/standalone-desktop.md).
installAppIpcSenderGate(ipcMain, {
  isAppUrl: isDesktopAppUrl,
  exemptChannels: new Set([PlatformChannels.EmbeddedBrowserJavaScriptDialog]),
  onRejected: (channel, facts) =>
    logger.warn(
      `[ipc] refused ${channel} from a ${facts.senderType ?? "unknown"} ${facts.isMainFrame ? "main frame" : "subframe"}`,
    ),
});

applyMacOsChromiumRuntimeFlags(app, {
  hardwareAccelerationEnabled: hardwareAccelerationEnabledAtStartup,
});

// e2e uses Chromedriver to manage the remote debugging port; if it is still hardcoded to 9229 here,
// both dev builds would open the Orvlet Dev port, causing WebDriver session creation to time out with a white screen.
// Only local development runs open the remote debugging port by default and allow e2e to take over via the Chromedriver environment variable.
if (!app.isPackaged && !runtimeBackgroundAcceptance && process.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT !== "1") {
  app.commandLine.appendSwitch("remote-debugging-port", "9229");
}

app.setName(runtimeApplicationName);
if (runtimeBackgroundAcceptance) {
  if (process.platform === "darwin") app.setActivationPolicy("accessory");
  logger.info("[acceptance-mode] isolated background renderer/service launch; native focus/clipboard coverage excluded");
}
if (runtimeHomePath) {
  app.setPath("home", runtimeHomePath);
}
if (!shouldUseElectronDefaultUserDataPath) {
  if (!runtimeUserDataPath || !runtimeSessionDataPath) {
    throw new Error(
      "Desktop runtime data paths are required when Electron default userData is disabled",
    );
  }
  app.setPath("userData", runtimeUserDataPath);
  app.setPath("sessionData", runtimeSessionDataPath);
}
process.title = runtimeApplicationName;

// Main process errors are recorded locally (scrubbed); an uncaught exception also gets one prompt
// with Restart Orvlet (normal quit path) and Keep Running (specs/standalone-desktop.md).
installMainProcessErrorHandling({
  logger,
  isQuitting: () => forceQuitRef.current || hasPreparedAppQuit || appQuitPreparationInFlight !== null,
  confirmRestart: () => !shouldConfirmAppQuit() || confirmAppQuit(),
  prepareRestart: () => prepareAppQuit("main-process-error-restart"),
  listMainWindows: getMainApplicationWindows,
});

const iconPath = app.isPackaged
  ? join(process.resourcesPath, "icon.png")
  : join(import.meta.dirname, "../../build/icon.png");
let currentApplicationLocale: Locale = DEFAULT_LOCALE;
/** Dock menu, menu bar extra and related native edges; installed once the app is ready. */
let nativeEdges: DesktopNativeEdges | null = null;
/** Row 2524: Main's meeting capture lease, shared by IPC and the menu-bar switch. */
let meetingsCapture: ReturnType<typeof registerMeetingsCaptureIpc> | null = null;
/** The window that answered the menu-bar meeting transcript confirmation (its renderer owns the lease). */
let meetingTranscriptWindow: BrowserWindow | null = null;
let remoteControl: ReturnType<typeof installRemoteControl> | null = null;
let taskShare: { shutdown(): Promise<void> } | null = null;
let peerEnvironments: ReturnType<typeof installPeerEnvironments> | null = null;
let collab: { shutdown(): Promise<void> } | null = null;
let projectShare: { shutdown(): Promise<void> } | null = null;
let lanRelay: { shutdown(): Promise<void> } | null = null;
let keptEngine: ReturnType<typeof installKeptEngineSupport> | null = null;
let linkPreviews: { applySettingsPatch(patch: AppSettingsPatch): void } | null = null;
let messagingChannels: { shutdown(): Promise<void> } | null = null;
let mcpBridge: McpBridgeInstallation | null = null;
let mcpBonjourBrowser: McpBonjourBrowser | null = null;
let orvletEngineClusterDiscovery: OrvletEngineClusterDiscovery | null = null;
let localInferenceEndpointDiscovery: LocalInferenceEndpointDiscovery | null = null;
let sidecars: SidecarsInstallation | null = null;
let mlxRing: MlxRingInstallation | null = null;
/** A task continued (Handoff, Spotlight, a shortcut) while no main window existed yet. */
let pendingHandoffTaskId: string | null = null;
/** A non-task Spotlight item (collection, meeting note, artifact) continued before a main window existed. */
let pendingSpotlightContent: SpotlightContentContinuationTarget | null = null;
/** macOS opt-in native window tabbing preference (MAC-15, default false). */
let currentNativeWindowTabbing = false;
// keep-awake: keepAwakeWhileRunning for the whole connection. Enables the postmaster process
// powerSaveBlocker("prevent-app-suspension") stops the system from sleeping (it cannot prevent lid close / manual sleep).
// No longer tied to the active task count -- the page's "Regular" and Automations entry points mirror the same configuration.
// On-device Apple Foundation Models provider helper; started asynchronously after app ready
// without blocking first window creation (specs/foundation-models-supervision.md).
const foundationModelsAbortController = new AbortController();
let foundationModelsBridgeStart: Promise<FoundationModelsBridgeHandle | null> | null = null;
// Computer Use controller (specs/computer-use.md); created after app ready, helper started lazily.
let computerUseStart: Promise<ComputerUseController> | null = null;
// Voice input controller (specs/voice-input.md); created after app ready, helper started lazily.
let voiceStart: Promise<VoiceController> | null = null;
// Orvlet Engine supervisor (specs/orvlet-engine.md); created after app ready, engine started on demand.
let orvletEngine: OrvletEngineSupervisor | null = null;
/** Row 2666: the first-run background upgrade check for downloaded models. */
let orvletModelUpgrades: ModelUpgradeScheduler | null = null;
// Encrypted model vaults (specs/encrypted-model-vaults.md); macOS only, locked at every start.
let encryptedModelVaults: EncryptedModelVaultManager | null = null;
/** Row 1633: the tensor-parallel rank 0 process; nothing starts until the person presses Start serving. */
let tensorParallelServe: TensorParallelServe | null = null;
let currentOrvletEnginePowerPolicy: OrvletEnginePower | undefined;
/** Train and export jobs (specs/train-and-export.md); created after app ready. */
let trainingSupervisor: TrainingSupervisor | null = null;
let trainingAgentService: ReturnType<typeof createTrainingAgentService> | null = null;
/** The `ollama serve` the user started with chosen limits (specs/ollama-server-limits-row-626.md); never at launch. */
let ollamaManagedServer: OllamaManagedServer | null = null;
/** Managed external engine installs (specs/managed-engine-installs-row-1631.md); nothing runs at launch. */
let managedEngineManager: ManagedEngineManager | null = null;
/** Managed model acceleration components (specs/acceleration-component-provenance-row3250.md); nothing runs at launch. */
let accelerationComponentManager: AccelerationComponentManager | null = null;
let memoryLeaseBrokerStart: Promise<MemoryLeaseBroker | null> = Promise.resolve(null);
/** Local speech routes run by `orvlet speech` (specs/local-speech-routes.md, "Desktop"). */
let localSpeech: DesktopLocalSpeech | null = null;
/** Phone dictation reuses the Mac's own transcribers (row 3157); set where voice is created. */
let phoneDictationTranscribers: {
  transcribe: ReturnType<typeof createEngineDictationTranscriber>;
  transcribeSenseVoice: DesktopLocalSpeech["transcribeSenseVoice"];
} | null = null;
/** The simulator/emulator screens, shared with the phone page's view-only stream (row 3162). */
let phoneDeviceScreens: ReturnType<typeof createMobileDeviceScreens> | null = null;
/** LAN model sharing (specs/orvlet-engine-lan-sharing.md); off until the user turns it on. */
let orvletEngineLanSharing: OrvletEngineLanSharingService | null = null;
/** Requests per hour from the engine log (Model library → Engine, Usage). */
let orvletEngineUsage: OrvletEngineUsageReader | undefined;
/** Named API keys for other programs on this Mac (specs/orvlet-engine-api-keys.md). */
let orvletEngineApiKeys: OrvletEngineApiKeys | null = null;
/** Sealed, target-scoped inference keys for the built-in agent launchers. */
let orvletEngineAgentKeys: OrvletEngineAgentKeys | null = null;
let orvletEnginePromptCacheKey: OrvletEnginePromptCacheKey | null = null;
let keepAwakeWhileRunning = false;
/** While the remote-control listener runs, a paired phone must find the Mac awake (row 2605). */
let remoteControlListening = false;
let activeBrowserRecordingCount = 0;
let activeTrainingCount = 0;
let powerSaveBlockerId: number | null = null;
// A scheduled run in flight also keeps the Mac awake (specs/scheduled-tasks.md).
const scheduledRunKeepAwake = createScheduledRunKeepAwake(() => reconcileKeepAwakeBlocker());
function currentActiveRecordingCount(): number {
  return (
    activeBrowserRecordingCount +
    (meetingsCapture?.isActive() ? 1 : 0) +
    (demonstrationRecorder?.status().state === "recording" ? 1 : 0)
  );
}
function reconcileKeepAwakeBlocker(): void {
  const shouldBlock = shouldHoldAppSuspensionBlocker({
    keepAwakeSetting: keepAwakeWhileRunning,
    activeTaskCount: hostRunningTaskCounts.total(),
    activeTrainingCount,
    activeRecordingCount: currentActiveRecordingCount(),
    scheduledRunActive: scheduledRunKeepAwake.isActive(),
    remoteControlListening,
  });
  if (shouldBlock && powerSaveBlockerId === null) {
    powerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    logger.info(`[keep-awake] powerSaveBlocker started id=${powerSaveBlockerId}`);
  } else if (!shouldBlock && powerSaveBlockerId !== null) {
    try {
      powerSaveBlocker.stop(powerSaveBlockerId);
    } catch {
      // Ignored by: id It may have failed.
    }
    logger.info(`[keep-awake] powerSaveBlocker stopped id=${powerSaveBlockerId}`);
    powerSaveBlockerId = null;
  }
}

const embeddedBrowserDialogController = new EmbeddedBrowserJavaScriptDialogController({
  iconPath,
  getLocale: () => currentApplicationLocale,
  logger,
});
ipcMain.on(PlatformChannels.EmbeddedBrowserJavaScriptDialog, (event, payload: unknown) => {
  event.returnValue = embeddedBrowserDialogController.handleDialogRequest(
    event.sender.id,
    event.senderFrame?.url ?? "",
    payload,
  );
});
// browser-use CDP-on-guest pivot: main The process according to key management `<webview>` guest of
// webContents + CDP, for executor provided ControlledView. all execute/attach The exit goes here.
// BrowserGuestManager Although main singleton, but tab owner with window/workspace/session/generation;
// create/close Only submitted owner window, Forbidden old full window broadcasting causes through windows attach.
const browserScreenshotSurfaceCoordinator = createDesktopBrowserScreenshotSurfaceCoordinator({
  fromId: (windowId) => BrowserWindow.fromId(windowId),
  fromWebContentsId: (webContentsId) => webContents.fromId(webContentsId) ?? null,
  log: (message) => logger.debug(message),
  warn: (message) => logger.warn(message),
});
let browserPictureInPicture: ReturnType<typeof createBrowserPictureInPictureController> | null = null;
// Supervised browser sessions (specs/browser-use.md, "Attention supervision (row 1531)"): Main
// produces trusted window/tab/document facts for each window's Local Host owner and relays its
// state to the renderer. Main keeps no supervision state; it only records the agent tabs of
// supervised sessions so they survive a restart (supervisedTabRecovery.ts).
const supervisedTabRecovery = createSupervisedTabRecovery({
  filePath: () => join(app.getPath("userData"), SUPERVISED_TAB_RECOVERY_FILE),
  isTemporaryTask: (sessionId) =>
    // partitionForAgentTab answers null (never undefined) for a task without one.
    Boolean(getBrowserTemporarySessions()?.partitionForAgentTab(sessionId)),
  warn: (message, error) => logger.warn(message, error),
});
// Clear all browser data and the task release (archive/delete) drop these records too.
setSupervisedTabRecovery(supervisedTabRecovery);
const browserAttention = createBrowserAttentionCoordinator({
  onOwnerState: (state) => {
    void supervisedTabRecovery.noteState(state).then((change) => {
      if (change === "enrolled") {
        return browserGuestManager.persistSessionTabsForRecovery({
          ...(state.remoteSessionId ? { remoteSessionId: state.remoteSessionId } : {}),
          sessionId: state.sessionId,
        });
      }
      return undefined;
    });
  },
  onUnenrolled: (scope) => void supervisedTabRecovery.forget(scope),
  guestManager: () => browserGuestManager,
  postToHost: (windowId, message) => {
    const child = windowHostProcessMap.get(windowId);
    if (!child) throw new Error(`no Local Host for window ${windowId}`);
    child.postMessage(message);
  },
  logger: {
    debug: (message) => logger.debug(message),
    warn: (message, error) => logger.warn(message, error),
  },
});
// Main decides the tab's browser profile once (specs/browser-use.md, "Browser profiles"). A task
// with a temporary signed-out session shares it with its agent tabs; never a fallback.
function browserTabPartition(
  tabId: string,
  owner: Parameters<NonNullable<ReturnType<typeof getBrowserTaskProfiles>>["partitionForTab"]>[0],
): string {
  return (browserGuestManager.getTabOrigin(tabId) ?? "agent") === "agent"
    ? (getBrowserTemporarySessions()?.partitionForAgentTab(owner.sessionId) ??
        getBrowserTaskProfiles()?.partitionForTab(owner, "agent") ??
        EMBEDDED_BROWSER_PARTITION)
    : (getBrowserTaskProfiles()?.partitionForTab(owner, "user") ?? EMBEDDED_BROWSER_PARTITION);
}
const browserGuestManager = new BrowserGuestManager(
  (msg) => logger.debug(msg),
  undefined,
  (tabId, owner) => {
    browserPictureInPicture?.closeForTab(tabId, owner?.windowId);
    const win = owner ? BrowserWindow.fromId(owner.windowId) : null;
    if (win && !win.isDestroyed()) {
      win.webContents.send(
        PlatformChannels.BrowserViewCloseTab,
        buildBrowserViewCloseTabNotification(tabId, owner),
      );
    }
  },
  (tabId, owner) => {
    const win = BrowserWindow.fromId(owner.windowId);
    if (win && !win.isDestroyed()) {
      const partition = browserTabPartition(tabId, owner);
      win.webContents.send(PlatformChannels.BrowserViewReady, {
        workspaceKey: owner.workspaceKey,
        ...(owner.remoteSessionId ? { remoteSessionId: owner.remoteSessionId } : {}),
        sessionId: owner.sessionId,
        tabId,
        browserId: owner.browserId,
        browserGeneration: owner.browserGeneration,
        partition,
      });
    }
  },
  (visible, owner, tabId, intent = "agent", verificationId) => {
    const win = BrowserWindow.fromId(owner.windowId);
    if (win && !win.isDestroyed()) {
      win.webContents.send(PlatformChannels.BrowserViewVisibility, {
        visible,
        intent,
        ...(verificationId ? { verificationId } : {}),
        workspaceKey: owner.workspaceKey,
        remoteSessionId: owner.remoteSessionId,
        sessionId: owner.sessionId,
        ...(tabId ? { tabId } : {}),
        browserId: owner.browserId,
        browserGeneration: owner.browserGeneration,
      });
    }
  },
  (viewport, owner, tabId) => {
    const win = BrowserWindow.fromId(owner.windowId);
    if (win && !win.isDestroyed()) {
      win.webContents.send(PlatformChannels.BrowserViewViewportChanged, {
        workspaceKey: owner.workspaceKey,
        ...(owner.remoteSessionId ? { remoteSessionId: owner.remoteSessionId } : {}),
        sessionId: owner.sessionId,
        tabId,
        browserId: owner.browserId,
        browserGeneration: owner.browserGeneration,
        viewport,
      });
    }
  },
  (base64Png, target) => {
    const source = nativeImage.createFromBuffer(Buffer.from(base64Png, "base64"));
    if (source.isEmpty()) return undefined;
    const resized = source.resize({
      width: target.width,
      height: target.height,
      quality: "best",
    });
    if (resized.isEmpty()) return undefined;
    return resized.toPNG().toString("base64");
  },
  browserScreenshotSurfaceCoordinator,
  {
    // Only agent tabs of supervised sessions keep a recovery record, so they survive a restart
    // (specs/browser-use.md, "Attention supervision (row 1531)"); every other tab starts fresh.
    // Temporary signed-out sessions never leave a recovery trace, so an abrupt restart starts
    // fresh instead of resurrecting their URLs (specs/browser-use.md, "Temporary signed-out
    // sessions").
    recoveryStore: supervisedTabRecovery.recoveryStore,
    shouldPersistForRecovery: (tab) => supervisedTabRecovery.shouldPersistForRecovery(tab),
    isSharedGuestSession: (candidate) => candidate === session.fromPartition(EMBEDDED_BROWSER_PARTITION),
    isTemporaryGuestSession: (session) =>
      getBrowserTemporarySessions()?.partitionOfSession(session) !== undefined,
    onSuspendTabRequested: (payload) => {
      const tabOwner = browserGuestManager.getTabOwner(payload.tabId);
      const win = tabOwner ? BrowserWindow.fromId(tabOwner.windowId) : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(PlatformChannels.BrowserViewSuspend, payload);
      }
    },
    onRestoreTabRequested: (payload) => {
      const tabOwner = browserGuestManager.getTabOwner(payload.tabId);
      const win = tabOwner ? BrowserWindow.fromId(tabOwner.windowId) : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(PlatformChannels.BrowserViewRestore, payload);
      }
    },
    onResidencyChanged: (payload) => {
      const tabOwner = browserGuestManager.getTabOwner(payload.tabId);
      const win = tabOwner ? BrowserWindow.fromId(tabOwner.windowId) : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(PlatformChannels.BrowserViewRestore, payload);
      }
    },
    onRecoveryOrphanCloseRequested: ({ tabId, reason }) => {
      const tabOwner = browserGuestManager.getTabOwner(tabId);
      const win = tabOwner ? BrowserWindow.fromId(tabOwner.windowId) : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(PlatformChannels.BrowserViewCloseTab, {
          tabId,
          reason,
        });
      }
    },
    warn: (message) => logger.warn(message),
    recording: {
      createRecorder: async (input) => {
        activeBrowserRecordingCount += 1;
        reconcileKeepAwakeBlocker();
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          activeBrowserRecordingCount = Math.max(0, activeBrowserRecordingCount - 1);
          reconcileKeepAwakeBlocker();
        };
        try {
          const session = await createElectronBrowserWebmRecorder(input, (message) => logger.debug(message));
          return {
            stop: async () => {
              try {
                await session.stop();
              } finally {
                release();
              }
            },
            cancel: async () => {
              try {
                await session.cancel();
              } finally {
                release();
              }
            },
          };
        } catch (error) {
          release();
          throw error;
        }
      },
    },
  },
  // Transparency of hidden window screens presentation: capture during showInactive + opacity 0 Initiative is to be.
  (windowId) => BrowserWindow.fromId(windowId),
  undefined,
  // Attention supervision (row 1531): trusted tab/document facts for the Local Host owner.
  browserAttention.observer,
);
setBrowserRecordingReleaser({
  forgetTaskRecordings: (taskIds) => browserGuestManager.forgetTaskRecordings(taskIds),
});
browserPictureInPicture = createBrowserPictureInPictureController({
  resolveSource: (request) => browserGuestManager.resolvePictureInPictureSource(request),
  isSourceCurrent: (source) => browserGuestManager.isPictureInPictureSourceCurrent(source),
  acquireResidency: (source, leaseId) =>
    browserGuestManager.acquirePictureInPictureResidency(source, leaseId),
  releaseResidency: (source, leaseId) =>
    browserGuestManager.releasePictureInPictureResidency(source, leaseId),
  captureFrame: async (source, signal) => {
    const png = await browserGuestManager.capturePictureInPictureFrame(source, signal);
    if (!png) return null;
    const image = nativeImage.createFromBuffer(png);
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize();
    if (width <= 0 || height <= 0) return null;
    const scale = Math.min(1, 640 / width, 360 / height);
    const resized = image.resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: "good",
    });
    if (resized.isEmpty()) return null;
    return resized.toJPEG(75).toString("base64");
  },
  resolveOwnerWindow: (windowId) => {
    const win = BrowserWindow.fromId(windowId);
    return win && !win.isDestroyed() && isHostOwningWebContents(win.webContents.id) ? win : null;
  },
  createWindow: (options) => new BrowserWindow(options),
  workArea: (ownerWindow) => screen.getDisplayMatching(ownerWindow.getBounds()).workArea,
  focusTask: (source) => {
    const ownerWindow = BrowserWindow.fromId(source.windowId);
    if (
      !ownerWindow ||
      ownerWindow.isDestroyed() ||
      !isHostOwningWebContents(ownerWindow.webContents.id)
    ) {
      return;
    }
    if (ownerWindow.isMinimized()) ownerWindow.restore();
    ownerWindow.show();
    ownerWindow.focus();
    ownerWindow.webContents.send(PlatformChannels.TaskNotificationClick, source.sessionId);
  },
  createLeaseId: () => randomUUID(),
  logger: { warn: (message) => logger.warn(message) },
});
// The floating preview is not a main window (specs/browser-picture-in-picture.md, Lifecycle 8).
setFloatingPreviewWindowPredicate((window) => browserPictureInPicture?.isPreviewWindow(window) === true);
setBrowserUseGuestWebContentsIdsProvider(() => browserGuestManager.listGuestWebContentsIds());
// The masked credential prompt and its dedicated routes (specs/browser-credential-fill-v153-row1376.md).
registerBrowserCredentialFillIpc(ipcMain, browserGuestManager);
// The user's supervision controls (enroll, resume, query); Main validates and forwards them.
browserAttention.registerIpc(ipcMain);

// browser-use: Diagnosed in a Diagnostic Log browser Commandment (Two Places) spawnHostProcess wiring to share).
// to the entrance/Export is easy to locate the card point (such as navigate loadURL to hang, CDP Reporting a mistake).
// CDP-on-guest pivot: execute go to browserGuestManager (no more transmission win — guest has been attachGuest of connection).
// The user's Chrome over CDP (specs/browser-use.md, "Your Chrome"); Main owns the one connection.
const userChromeSiteGrants = new UserChromeSiteGrants(
  userChromeProfileDirectory(app.getPath("userData")),
);
const userChromeBackend = new UserChromeBackend({ logger, grants: userChromeSiteGrants });
let userChromeExtensionBridge: UserChromeExtensionBridge | null = null;
// The environment-owned tabs as a Browser tool backend (specs/environment-browser-tabs.md, row 3028):
// the registry lives with the remote-control host on this Mac, and the in-task Browser tool drives
// those same pages instead of opening a browser of its own.
const environmentTabsBackend = createEnvironmentTabsBrowserBackend(() => remoteControl?.browserTabs?.tabs);

async function runBrowserCommandOnView(params: {
  win: BrowserWindow;
  requestId: string;
  browserId?: string;
  browserGeneration?: number;
  browserTaskScope?: { tabIds: string[]; activeTabId?: string };
  sessionId: string;
  turnId?: string;
  workspaceKey?: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  clientMode?: "desktop-continuous" | "web-remote-replayable";
  sessionContext?: "live" | "cached";
  command: unknown;
  accountActionApproval?: { challengeId: string };
  attentionLease?: BrowserAttentionLease;
}): Promise<{ ok: boolean; [k: string]: unknown }> {
  // Backend discovery from the Local Host: the in-app browser is the Host's own descriptor; Main
  // adds the user's Chrome while it is connected, and the environment tabs while the remote-control
  // host owns them (specs/environment-browser-tabs.md, row 3028).
  if (params.browserId === BROWSER_BACKEND_DISCOVERY_ID) {
    return {
      ok: true,
      value: { browsers: [...userChromeBackend.descriptors(), ...environmentTabsBackend.descriptors()] },
      elapsedMs: 0,
    };
  }
  if (userChromeBackend.owns(params.browserId)) {
    if (params.attentionLease) {
      // Attention supervision (row 1531): Main has no window/tab/document facts for the user's
      // Chrome, so a leased step can never be verified there. Fail closed, no side effect.
      return {
        ok: false,
        error: {
          code: BROWSER_ATTENTION_PAUSED_CODE,
          message: BROWSER_ATTENTION_UNSUPPORTED_BACKEND_MESSAGE,
          sideEffect: "none",
        },
        elapsedMs: 0,
      };
    }
    return userChromeBackend.execute({
      browserId: params.browserId!,
      ...(params.browserGeneration !== undefined ? { browserGeneration: params.browserGeneration } : {}),
      ...(params.browserTaskScope ? { taskScope: params.browserTaskScope } : {}),
      sessionId: params.sessionId,
      command: params.command as Parameters<typeof userChromeBackend.execute>[0]["command"],
      ...(params.accountActionApproval ? { accountActionApproval: params.accountActionApproval } : {}),
    });
  }
  // Environment-owned tabs (specs/environment-browser-tabs.md, row 3028): the same registry the
  // paired devices see, driven from the running task. Attention supervision fails closed here too:
  // Main has no window/tab/document facts for the shared pages, so a leased step cannot be verified.
  if (environmentTabsBackend.owns(params.browserId)) {
    if (params.attentionLease) {
      return {
        ok: false,
        error: {
          code: BROWSER_ATTENTION_PAUSED_CODE,
          message: BROWSER_ATTENTION_UNSUPPORTED_BACKEND_MESSAGE,
          sideEffect: "none",
        },
        elapsedMs: 0,
      };
    }
    return environmentTabsBackend.execute({
      browserId: params.browserId!,
      ...(params.browserGeneration !== undefined ? { browserGeneration: params.browserGeneration } : {}),
      sessionId: params.sessionId,
      command: params.command as Parameters<typeof environmentTabsBackend.execute>[0]["command"],
    });
  }
  const endDialogAutomation = embeddedBrowserDialogController.beginAutomation(params.win.id);
  const command = params.command as { method?: string; tabId?: unknown } | null;
  const method = command?.method ?? "?";
  const workspaceKey =
    params.workspaceIdentity?.trim() ||
    params.workspaceKey ||
    params.workspacePath ||
    params.sessionId;
  const requestedTabId = resolveBrowserOperationTabId(command);
  const resetsResizeBaseline = browserOperationResetsResizeBaseline(command);
  const sendOperation = (tabId: string) => {
    if (params.win.isDestroyed()) return;
    params.win.webContents.send(PlatformChannels.BrowserViewOperation, {
      workspaceKey,
      ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
      sessionId: params.sessionId,
      tabId,
      browserId: params.browserId ?? "legacy-iab",
      browserGeneration: params.browserGeneration ?? 0,
      resetsResizeBaseline,
    });
  };
  // Interaction: The vast majority Tab API It is clearly carried tabId, It is possible to light the operating icon before the command is actually executed;
  // newTab / default-tab Compatibility calls to wait manager Return to Reality meta.tabId Remove it, and avoid guessing tab identity.
  if (requestedTabId) sendOperation(requestedTabId);
  logger.debug(
    `[browser-use] execute start browserId=${params.browserId ?? "legacy-iab"} sessionId=${params.sessionId} method=${method}`,
  );
  try {
    const result = await browserGuestManager.execute(
      {
        requestId: params.requestId,
        browserId: params.browserId ?? "legacy-iab",
        browserGeneration: params.browserGeneration ?? 0,
        windowId: params.win.id,
        workspaceKey,
        sessionId: params.sessionId,
        ...(params.turnId ? { turnId: params.turnId } : {}),
        ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
        clientMode: params.clientMode ?? "desktop-continuous",
        ...(params.accountActionApproval ? { accountActionApproval: params.accountActionApproval } : {}),
        // Attention supervision (row 1531): the binding Main rechecks at actuation.
        ...(params.workspaceIdentity?.trim() ? { workspaceIdentity: params.workspaceIdentity.trim() } : {}),
        ...(params.attentionLease ? { attentionLease: params.attentionLease } : {}),
      },
      params.command as Parameters<typeof browserGuestManager.execute>[1],
    );
    logger.debug(
      `[browser-use] execute done sessionId=${params.sessionId} method=${method} ok=${result.ok} elapsedMs=${(result as { elapsedMs?: number }).elapsedMs ?? "?"}`,
    );
    if (!requestedTabId) {
      const resolvedTabId = resolveBrowserOperationTabId(command, result);
      if (resolvedTabId) sendOperation(resolvedTabId);
    }
    return result;
  } catch (error) {
    logger.error(
      `[browser-use] execute threw sessionId=${params.sessionId} method=${method}:`,
      error,
    );
    throw error;
  } finally {
    endDialogAutomation();
  }
}
let currentDesktopZoomLevel = 0;
let currentDesktopWindowSize: DesktopWindowSize | undefined;
const preloadPath = join(import.meta.dirname, "../preload/index.cjs");
const settingsFile = resolveDesktopSettingsFilePath(runtimeHomePath);
// Work offline (specs/offline-mode.md): Main follows the settings file like every Orvlet process.
// Turning it on stops LAN sharing and pauses Engine downloads; nothing is retried afterwards.
const offlineModeState = installNodeOfflineGuard({
  state: createOfflineModeState({ settingsFile }),
  processLabel: "main",
  auditFile: networkAuditFilePath(settingsFile),
});
offlineModeState.onChange((offline) => {
  logger.info(`[offline-mode] ${offline ? "working offline" : "back online"}`);
  rebuildMenu();
  if (!offline) return;
  void orvletEngineLanSharing?.stop().catch(() => undefined);
  void orvletEngine?.pauseAllDownloads().catch(() => undefined);
});
let activeAppShutdownPolicy = resolveAppShutdownPolicy("normal");
let activeAppShutdownKind: AppShutdownKind | null = null;

const broadcastHub = new BroadcastHub();
const taskRealtimeBus = new TaskRealtimeBus({ logger });
const localRuntimeOwners = new LocalRuntimeOwners({
  createChannel: () => new MessageChannelMain(),
  log: (message, details) => logger.info(message, details),
});
interface RuntimeProcessEnvPreparation {
  patchPromise: Promise<Record<string, string>>;
  fallbackPatch: Record<string, string>;
}

let runtimeProcessEnvPrewarmSequence = 0;
function createRuntimeProcessEnvPreparation(): RuntimeProcessEnvPreparation {
  const prewarmId = ++runtimeProcessEnvPrewarmSequence;
  const startedAt = Date.now();
  const baseEnv = normalizeRuntimeProcessEnv({ ...process.env });
  // Main's environment carries no ORVLET_RUNTIME_ENV, so the packaging decision is passed explicitly:
  // a packaged app never takes rg/bfs/ugrep from its working directory (specs/standalone-desktop.md).
  const toolLookup = { workingDirectoryDiscovery: !app.isPackaged };
  const fallbackPatch = buildRuntimeProcessEnvPatch(baseEnv, null, toolLookup);
  const patchPromise = captureLoginShellEnvSnapshot({ baseEnv }).then(
    (snapshot) => {
      const patch = buildRuntimeProcessEnvPatch(baseEnv, snapshot, toolLookup);
      if (!snapshot) {
        logger.warn(
          `[startup] login shell env unavailable id=${prewarmId}; using shell-free fallback after ${Date.now() - startedAt}ms`,
        );
        return patch;
      }
      logger.info(
        `[startup] runtime process env prepared asynchronously id=${prewarmId} in ${Date.now() - startedAt}ms`,
      );
      return patch;
    },
    (error) => {
      logger.warn(
        `[startup] runtime process env prewarm failed id=${prewarmId}; using shell-free fallback`,
        error,
      );
      return fallbackPatch;
    },
  );
  return { patchPromise, fallbackPatch };
}

// The window is Main import The time begins to collect; the subsequent window is updated each by another, to avoid the start of the permanent recycling process shell snapshot.
let initialRuntimeProcessEnvPreparation: RuntimeProcessEnvPreparation | null =
  createRuntimeProcessEnvPreparation();
function takeRuntimeProcessEnvPreparation(): RuntimeProcessEnvPreparation {
  const initialPreparation = initialRuntimeProcessEnvPreparation;
  if (initialPreparation) {
    initialRuntimeProcessEnvPreparation = null;
    return initialPreparation;
  }
  return createRuntimeProcessEnvPreparation();
}
const forceQuitRef = { current: false };
const explicitQuitRef = { current: false };
let appQuitPreparationInFlight: Promise<void> | null = null;
let hasPreparedAppQuit = false;
const windowWorkspaceMap = new Map<number, Set<string>>();
let officeAddin: OfficeAddinMainV153Row761 | null = null;
const windowTaskRealtimeHostIdMap = new Map<number, string>();
const windowUnreadCountMap = new Map<number, number>();
const windowHostProcessMap = new Map<number, ElectronUtilityProcess>();
/** How long a system shutdown is delayed so Local Hosts can write their restore records. */
const SYSTEM_ENDING_SAVE_MS = 1_500;
let systemShutdownPosted = false;
function postSystemEnding(reason: "shutdown" | "quit"): void {
  // The quit that follows a system shutdown keeps the records' "shutdown" reason.
  if (reason === "quit" && systemShutdownPosted) return;
  if (reason === "shutdown") systemShutdownPosted = true;
  for (const host of windowHostProcessMap.values()) {
    try {
      host.postMessage({ type: HostMessageTypes.SystemEnding, reason });
    } catch (error) {
      logger.warn("[power] a host could not take the system-ending message:", error);
    }
  }
}
function publishOrvletEnginePowerPolicy(policy: OrvletEnginePower | undefined): void {
  currentOrvletEnginePowerPolicy = policy;
  const message = { type: HostMessageTypes.OrvletEnginePowerPolicy, policy: policy ?? null };
  for (const child of windowHostProcessMap.values()) {
    try {
      child.postMessage(message);
    } catch {
      // The Host may be closing; its next startup receives the current snapshot.
    }
  }
}
/** Main windows by most recent focus, for menu commands without a sender window. */
const mainWindowFocusHistory = createMainWindowFocusHistory();
const hostRunningTaskCounts = new (class extends HostRunningTaskCounts<ElectronUtilityProcess> {
  override report(host: ElectronUtilityProcess, runningTaskCount: number, runningTaskTitles?: readonly string[]): void {
    super.report(host, runningTaskCount, runningTaskTitles);
    reconcileKeepAwakeBlocker();
  }
  override forget(host: ElectronUtilityProcess): void {
    super.forget(host);
    reconcileKeepAwakeBlocker();
  }
})();
// Settings → General "Ask before closing while tasks run" (specs/desktop-windows.md §5); on by default.
let confirmQuitWhileRunning = true;
// Local tasks with a running turn in each window's Host (specs/dots.md, "Only while you are away").
const hostLocalTurnCounts = new HostRunningTaskCounts<ElectronUtilityProcess>();
// specs/desktop-windows.md. Task windows attach to their owner's Host; Quick Entry is created at ready.
let quickEntry: ReturnType<typeof createDesktopQuickEntry> | null = null;
let taskWindowManager: ReturnType<typeof createTaskWindowManager> | null = null;
// Break reminders (specs/time-and-focus.md); the minute timer exists only while they are on.
const breakReminders = createDesktopBreakReminders(logger);
// Critical-memory warning (specs/memory-pressure-warning.md): one minute timer reading memory counters only.
const memoryWarning = createDesktopMemoryWarning(logger, {
  loaded: () => {
    const status = orvletEngine?.state().status;
    const model = status?.model;
    if (!model) return null;
    return {
      modelId: model.id,
      modelName: model.name,
      weightsBytes: model.weightsBytes,
      kvCacheBytes: status?.memory.kvCacheBytes ?? 0,
      contextTokens: model.contextTokens,
    };
  },
  unload: async () => orvletEngine?.unload(),
  reload: async (modelId, contextTokens) => orvletEngine?.load(modelId, contextTokens),
});
// macOS widgets (specs/macos-widgets.md): null unless this build carries an app group.
const widgetAppGroup =
  process.platform === "darwin" ? resolveWidgetAppGroup({ env: process.env, resourcesPath: process.resourcesPath }) : null;
const widgetSnapshotWriter = widgetAppGroup
  ? createWidgetSnapshotWriter({ path: widgetSnapshotPath(app.getPath("home"), widgetAppGroup), logger })
  : null;
// New Windows restored after relaunch (specs/desktop-windows.md, "Restore New Windows").
let mainWindowTracker: MainWindowTracker | null = null;
let pendingMainWindowRestore: MainWindowDescriptor[] = [];
let quickEntrySettings: QuickEntrySettings = { enabled: false };
/** Hardware keypad shortcuts (specs/hardware-keypad-adapter.md). */
let hardwareKeypad: ReturnType<typeof createHardwareKeypad> | null = null;
let keypadSettings: KeypadSettings = { enabled: false, bindings: [] };
/** Companion pet overlay (specs/companion-pet-overlay.md). */
let companionPet: ReturnType<typeof createCompanionPetOverlay> | null = null;
let companionPetSettings: { enabled: boolean; pet: unknown } = { enabled: false, pet: "orb" };
/** Hardware buddy over Bluetooth LE (specs/ble-hardware-buddy.md). */
let bleBuddy: ReturnType<typeof createBleBuddy> | null = null;
let bleBuddySettings: { enabled: boolean; deviceId: string | null } = { enabled: false, deviceId: null };
/** Waking the Mac for scheduled tasks (specs/scheduled-tasks.md, "Waking the Mac"). */
const wakeScheduler = createWakeScheduler({
  runPrivileged: runPrivilegedWithOsascript,
  readSchedule: readPmsetSchedule,
  persist: async (wakes) => {
    await mainSettingService.update({ scheduledWakes: wakes });
  },
  logger,
});
// specs/appshots.md: optional global shortcut, off by default.
let appshots: DesktopAppshots | null = null;
let appshotSettings: DesktopAppshotsSettings = { enabled: false };
/**
 * Installs or removes the Send Files / Send Text services (specs/dock-file-drop.md). The setting is
 * known once the startup settings are read; open-file before that waits (cold start).
 */
const sendToOrvletServicesSetting = createSettingLatch<boolean>();
function applySendToOrvletServices(enabled: boolean): void {
  sendToOrvletServicesSetting.set(enabled);
  const options = { platform: process.platform, execPath: process.execPath, homeDir: app.getPath("home"), logger };
  void (enabled ? installSendToOrvletServices(options) : removeSendToOrvletServices(options)).catch((error: unknown) =>
    logger.warn("[send-to-orvlet] updating the services failed", error),
  );
}
/**
 * Selected-text AI actions (specs/selected-text-ai-actions-v153-row-1409.md): Main owns the private
 * Services socket and request correlation; created once the primary window exists.
 */
let selectedTextAi: SelectedTextAiMain | null = null;
function selectedTextAiTargetWindow(): SelectedTextAiTargetWindow | null {
  const win = resolveMainCommandWindow();
  if (!win || win.isDestroyed() || !isHostOwningWebContents(win.webContents.id)) return null;
  const contents = win.webContents;
  return {
    webContentsId: contents.id,
    isDestroyed: () => win.isDestroyed() || contents.isDestroyed(),
    send: (channel, payload) => {
      if (!contents.isDestroyed()) contents.send(channel, payload);
    },
    reveal: () => {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      app.focus({ steal: true });
    },
    onGone: (listener) => {
      const gone = () => listener();
      win.once("closed", gone);
      contents.once("render-process-gone", gone);
      contents.once("did-navigate", gone);
      return () => {
        win.removeListener("closed", gone);
        if (!contents.isDestroyed()) {
          contents.removeListener("render-process-gone", gone);
          contents.removeListener("did-navigate", gone);
        }
      };
    },
  };
}
function refreshSelectedTextAiSettings(patch: AppSettingsPatch = {}): void {
  if (!selectedTextAi) return;
  void mainSettingService
    .get()
    .then((settings) => selectedTextAi?.applySettings({ ...settings, ...patch }))
    .catch((error: unknown) =>
      logger.warn("[selected-text-ai] applying settings failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
}
/** Dock icon style from settings (specs/dock-icon-customization.md). */
let dockIconStyle: unknown = "default";
function applyCurrentDockIcon(): void {
  void applyDockIconStyle({
    style: dockIconStyle,
    bundledIconPath: iconPath,
    userDataDir: app.getPath("userData"),
    electron: {
      dock: app.dock,
      createFromPath: (path) => nativeImage.createFromPath(path),
      createFromBitmap: (buffer, options) => nativeImage.createFromBitmap(buffer, options),
      createFromBuffer: (buffer) => nativeImage.createFromBuffer(buffer),
    },
  })
    .then((result) => logger.info(`[dock-icon] ${String(dockIconStyle)}: ${result}`))
    .catch((error: unknown) => logger.warn("[dock-icon] applying the Dock icon failed", error));
}
// specs/voice-conversation.md: optional system-wide voice mode shortcut, off by default.
let voiceModeShortcut: VoiceModeShortcut | null = null;
let voiceModeShortcutSettings: QuickEntrySettings = { enabled: false };
// Dictate into any app (specs/global-transcription-hotkey.md); off until turned on.
let globalDictationShortcut: GlobalDictationShortcut | null = null;
let globalDictationSettings: QuickEntrySettings = { enabled: false };
// Touch ID for SSH keys (specs/touch-id-ssh-auth.md); off until turned on.
let sshTouchIdAgent: ReturnType<typeof createDesktopSshTouchIdAgent> | null = null;
let sshTouchIdAgentEnabled = false;
let sshTouchIdAgentKeyScope: { scope?: "all" | "selected"; keys?: string[] } = {};
// Secure Enclave SSH keys (specs/ssh-agent-secure-enclave-v153-row-1155.md); agent started at launch.
let sshSecureEnclaveKeys: ReturnType<typeof installSshSecureEnclaveKeys> | null = null;
let resolveSshSecureEnclaveStarted: () => void = () => undefined;
const sshSecureEnclaveStarted = new Promise<void>((resolve) => {
  resolveSshSecureEnclaveStarted = resolve;
});
let desktopAppLock: ReturnType<typeof createDesktopAppLockV153Row1025> | null = null;
/** The optional second factor of the app lock (row 3238); installed with the IPC handlers. */
let appLockTotp: AppLockTotpInstallation | null = null;
let resolveDesktopAppLockBootstrapReady: () => void = () => undefined;
const desktopAppLockBootstrapReady = new Promise<void>((resolve) => {
  resolveDesktopAppLockBootstrapReady = resolve;
});
/** The single app lock state every surface outside windows reads (specs/desktop-app-lock-v153-row-1025.md). */
const isDesktopAppLocked = () => desktopAppLock?.isLocked() === true;
// The newest companion summary, so the BLE buddy gets its full status back after unlock.
let lastCompanionSummary: Parameters<typeof companionSummaryForLock>[0] | null = null;
setDesktopNotificationAppLock({
  isLocked: isDesktopAppLocked,
  requestUnlock: () => desktopAppLock?.requestUnlock(),
});
let resolveSshTouchIdGateStarted: () => void = () => undefined;
/** Resolves once the gate has been started or left off for the saved setting at launch. */
const sshTouchIdGateStarted = new Promise<void>((resolve) => {
  resolveSshTouchIdGateStarted = resolve;
});
const SSH_TOUCH_ID_GATE_WAIT_MS = 3_000;
/**
 * A Local Host's environment gets the gate's state when the Host spawns, not when the environment
 * was prepared (the first window's is prepared at import, before the gate starts).
 */
async function finalizeHostRuntimeEnvPatch(patch: Record<string, string>): Promise<Record<string, string>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all([sshTouchIdGateStarted.then(() => sshTouchIdAgent?.settled()), sshSecureEnclaveStarted]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SSH_TOUCH_ID_GATE_WAIT_MS);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
  const gated = applySshAuthSockGate(patch, process.env, sshTouchIdAgentSocketPath());
  // The Host inherits Main's environment; a prepared value must never outlive the agent.
  if (!sshSecureEnclaveKeys?.running()) delete gated[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV];
  return gated;
}
/** A window that owns a Local Host (not a task window, the Quick Entry panel or an auxiliary window). */
function isHostOwningWebContents(webContentsId: number): boolean {
  return windowHostProcessMap.has(webContentsId);
}
function applySplitViewMenuStateToFocusedWindow(): void {
  applySplitViewMenuState(
    Menu.getApplicationMenu(),
    getSplitViewMenuStateForWebContents(BrowserWindow.getFocusedWindow()?.webContents.id),
  );
}

// permanently cron scheduler Process handle; app ready Then he lifts up and defeats before he goes.
let cronScheduler: CronSchedulerHandle | null = null;
// host → main The time-to-time task sends the results, transferred to scheduler Transfer by module variable to avoid spawn The order coincides.
function forwardCronRunResult(
  result: Parameters<CronSchedulerHandle["handleCronRunResult"]>[0],
): void {
  cronScheduler?.handleCronRunResult(result);
}
function wakeCronScheduler(automationId: string): void {
  cronScheduler?.wake(automationId);
}
// The scheduler process starts only when the tasks database is ready and automations exist
// (specs/scheduled-tasks.md, "When the scheduler process starts"); the start itself is set at app ready.
let startCronScheduler: () => void = () => undefined;
const cronSchedulerStartGate = createCronSchedulerStartGate(() => startCronScheduler());
// Choose a local host Execution: Current Local workspace by any local window host of createTask by path lift up/Recycled agent.
function resolveCronDispatchHost(): ElectronUtilityProcess | null {
  const first = windowHostProcessMap.values().next();
  return first.done ? null : first.value;
}
const disposingHostProcessTimers = new WeakMap<
  ElectronUtilityProcess,
  ReturnType<typeof setTimeout>
>();
const mainSettingService = createSettingService();
const gpuCrashRecovery = installDesktopGpuCrashRecovery({
  enabledAtStartup: hardwareAccelerationEnabledAtStartup,
  settingService: mainSettingService,
  getParent: resolveMainCommandWindow,
  preferenceSaved: rebuildMenu,
  isQuitting: () => forceQuitRef.current,
  logger,
  relaunch: async () => {
    await prepareAppQuit("gpu-crash-recovery");
    app.relaunch();
    app.quit();
  },
});
/**
 * Desktop presentation guidance describes local capabilities and needs no vendor rollout.
 * User prompt overrides and all tool approvals retain their existing authority.
 */
function resolveDesktopContextPromptEnabledForHost(): boolean {
  return true;
}

// The first Host spawn awaits this latch. With no remote rollout decision to wait for (the vendor
// rollout was removed), it resolves at once and every later spawn reuses the resolved promise.
let firstHostSpawnDecisionPromise: Promise<void> | null = null;
function awaitFirstHostSpawnDecision(): Promise<void> {
  if (firstHostSpawnDecisionPromise) {
    return firstHostSpawnDecisionPromise;
  }
  firstHostSpawnDecisionPromise = (async () => {
    return;
  })();
  return firstHostSpawnDecisionPromise;
}
app.on("browser-window-focus", (_event, win) => {
  if (isMainCommandCandidate(win)) mainWindowFocusHistory.noteFocus(win.id);
  rebuildMenu();
});

const remoteSessionManager = createRemoteWorkspaceSessionManager({
  logger,
  windowHostProcessMap,
  resolveRemoteAssetDirs: () =>
    resolveRemoteAssetDirs({ locale: currentApplicationLocale }),
  resolveWslTarget: resolveCanonicalWslTarget,
});


function extractOpenWorkspacePathFromDeepLinkUrl(url: string): string | null {
  try {
    const parsedUrl = new URL(url);
    return isWorkspaceOpenUrl(parsedUrl) ? extractWorkspaceOpenPath(parsedUrl) : null;
  } catch {
    return null;
  }
}

const startupOpenWorkspaceArgPath = extractOpenWorkspacePathFromArgs(process.argv);
const startupProtocolUrl = extractDeepLinkUrlFromArgs(process.argv);
const startupDeepLinkWorkspacePath = startupOpenWorkspaceArgPath
  ? null
  : extractOpenWorkspacePathFromDeepLinkUrl(startupProtocolUrl ?? "");
const startupDeepLinkConsumptionGate = createStartupDeepLinkConsumptionGate(startupProtocolUrl);
let startupOpenWorkspaceRequest: ExplicitStartupWorkspaceRequest | null =
  startupOpenWorkspaceArgPath
    ? { path: startupOpenWorkspaceArgPath, source: "open-workspace-arg" }
    : startupDeepLinkWorkspacePath
      ? { path: startupDeepLinkWorkspacePath, source: "deep-link" }
      : null;

function resolveExternalWorkspaceConfirmationCopy() {
  const effectiveLocale =
    currentApplicationLocale === DEFAULT_LOCALE && app.isReady()
      ? resolveSystemApplicationLocale()
      : currentApplicationLocale;
  return resolveExternalWorkspaceOpenDialogCopy(effectiveLocale);
}

const primaryWindowCoordinator = createPrimaryWindowCoordinator({
  backgroundAcceptance: runtimeBackgroundAcceptance,
  listWindows: getMainApplicationWindows,
  resolveStartupWindowBootstrap: async () => {
    await desktopAppLockBootstrapReady;
    if (startupOpenWorkspaceRequest) {
      const request = startupOpenWorkspaceRequest;
      startupOpenWorkspaceRequest = null;
      startupDeepLinkConsumptionGate.markStartupRequestConsumed(request);
      const explicitBootstrap = resolveExplicitStartupWorkspaceBootstrap(request, {
        confirmationCopy: resolveExternalWorkspaceConfirmationCopy(),
        logger,
      });
      if (explicitBootstrap) {
        return Promise.resolve(explicitBootstrap);
      }
    }

    return resolveStartupWindowBootstrap({
      settingsFile,
      // dataBaseDir Maybe in bootstrap The setting phase is overwritten and values must be retrieved when you really parse workspace to start.
      conversationWorkspaceDir: getConversationWorkspaceDir(),
      logger,
    });
  },
  createWindow: (startupBootstrap) => {
    createWindowInstance(startupBootstrap);
  },
  logger,
});

function markForceQuit(reason: string) {
  if (forceQuitRef.current) {
    return;
  }

  forceQuitRef.current = true;
  logger.info(`[app-quit] forceQuit enabled (${reason})`);
}

function markExplicitQuit(reason: string) {
  explicitQuitRef.current = true;
  logger.info(`[app-quit] explicit quit requested (${reason})`);
}

// The user's built-in browser site permissions, read by the shared profile's permission handlers
// (specs/browser-use.md, "Site permissions"); loaded at start and updated from settings patches.
let currentBrowserSitePermissions: BrowserSitePermissions = {};
/** The user's site settings for a guest only when the user controls it (specs/browser-use.md). */
function userSitePermissionsFor(contents: { id: number } | null): BrowserSitePermissions | undefined {
  return contents && browserGuestManager.isUserControlledGuest(contents.id) ? currentBrowserSitePermissions : undefined;
}
// Chronicle, local screen memory (specs/chronicle-screen-memory.md): created when Computer Use is.
let chronicle: ChronicleService | null = null;
// Browser memory of the built-in browser (specs/browser-memory.md): off until the user turns it on.
const browserMemory = createDesktopBrowserMemory({
  dataRoot: () => getOrvletDataRootDir(),
  owners: () => browserGuestManager,
  logger: { warn: (message) => logger.warn(message) },
});
app.on("web-contents-created", (_event, contents) => {
  // Built-in browser pages are webview guests; the service keeps only user tabs on selected sites.
  if (contents.getType() === "webview") browserMemory.observeGuest(contents);
});
// Demonstration recorder (specs/demonstration-skill-recorder.md).
let demonstrationRecorder: DemonstrationRecorder | null = null;
// Download history of the built-in browser (specs/browser-use.md, "Download history").
let browserDownloadHistory: BrowserDownloadHistory | null = null;
let browserCookiePolicy: BrowserCookiePolicy | null = null;
let browserCookiePolicyPromise: Promise<BrowserCookiePolicy> | null = null;
let activityTimeline: ActivityTimelineService | null = null;
let activityTimelinePromise: Promise<ActivityTimelineService> | null = null;
let activityTimelineSampler: ReturnType<typeof createActivityTimelineSampler> | null = null;
let screenLocked = false;
let simulatorLifecycle: ReturnType<typeof registerSimulatorLifecycleIpc> | null = null;
let simulatorControls: ReturnType<typeof createSimulatorControls> | null = null;

/** Rebuilds what the surfaces outside windows show after the app lock state changed. */
function refreshAppLockedSurfaces() {
  nativeEdges?.refreshMenus();
  if (lastCompanionSummary) {
    bleBuddy?.pushSummary(companionSummaryForLock(lastCompanionSummary, isDesktopAppLocked()));
  }
}

/**
 * Touch ID or the Mac login password for the app lock, through the LocalAuthentication helper
 * (specs/desktop-app-lock-v153-row-1025.md). Without the helper the lock uses Electron's Touch ID.
 */
const deviceOwnerAuth = createDeviceOwnerAuth({
  helperPath: deviceOwnerAuthHelperPath,
  pathExists: (path) => access(path, fsConstants.F_OK).then(() => true, () => false),
  spawn: (command, args) => spawn(command, [...args], { stdio: ["ignore", "pipe", "ignore"] }),
  setTimeout: (handler, ms) => setTimeout(handler, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
});

const secureEnclave = createDesktopSecureEnclave(deviceOwnerAuthHelperPath);
const mayPromptForDesktopOwner = () => !runtimeBackgroundAcceptance && !isDesktopAppLocked();
const macOwnerVerification = createMacOwnerVerification({
  auth: deviceOwnerAuth,
  mayPrompt: mayPromptForDesktopOwner,
  isPackaged: () => app.isPackaged,
  canPromptTouchID: canPromptElectronTouchID,
  promptTouchID: (reason) => systemPreferences.promptTouchID(reason),
  ...(process.env[SECURE_ENCLAVE_PROOF_ENV] === "1" ? {
    hardwareProof: { verify: secureEnclave.verifyOwnerPresence, cancel: secureEnclave.cancelOwnerProof },
  } : {}),
});

function canPromptElectronTouchID(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    return systemPreferences.canPromptTouchID();
  } catch {
    return false;
  }
}

/** The authenticator the app lock uses: the helper when it can ask, otherwise Electron's Touch ID. */
async function appLockAuthenticator(): Promise<"helper" | "touch-id" | null> {
  if (process.platform !== "darwin") return null;
  if ((await deviceOwnerAuth.status())?.available) return "helper";
  return canPromptElectronTouchID() ? "touch-id" : null;
}

function createDesktopAppLockController(initialSettings: Partial<AppSettings>) {
  const controller = createDesktopAppLockControllerWithDependencies(initialSettings);
  controller.onLockStateChange(() => refreshAppLockedSurfaces());
  return controller;
}

function createDesktopAppLockControllerWithDependencies(initialSettings: Partial<AppSettings>) {
  const onWindowCreated = (handler: (window: BrowserWindow) => void) => {
    const listener = (_event: Electron.Event, window: BrowserWindow) => handler(window);
    app.on("browser-window-created", listener);
    return () => app.removeListener("browser-window-created", listener);
  };
  return createDesktopAppLockV153Row1025(
    {
      platform: process.platform,
      windows: () => BrowserWindow.getAllWindows(),
      onWindowCreated,
      onWindowShow: (target, handler) => {
        const window = target as BrowserWindow;
        window.on("show", handler);
        return () => window.removeListener("show", handler);
      },
      onWindowClosed: (target, handler) => {
        const window = target as BrowserWindow;
        window.on("closed", handler);
        return () => window.removeListener("closed", handler);
      },
      onActivate: (handler) => {
        app.on("activate", handler);
        return () => app.removeListener("activate", handler);
      },
      onScreenLocked: (handler) => {
        powerMonitor.on("lock-screen", handler);
        return () => powerMonitor.removeListener("lock-screen", handler);
      },
      onScreenUnlocked: (handler) => {
        powerMonitor.on("unlock-screen", handler);
        return () => powerMonitor.removeListener("unlock-screen", handler);
      },
      canAuthenticate: async () => (await appLockAuthenticator()) !== null,
      authenticate: async (reason) => {
        const authenticator = await appLockAuthenticator();
        if (!authenticator) throw new Error("Owner authentication is unavailable");
        try {
          await (authenticator === "helper"
            ? deviceOwnerAuth.authenticate(reason)
            : systemPreferences.promptTouchID(reason));
          logger.info(`[app-lock] owner authentication: success (${authenticator})`);
          // The optional second factor (row 3238): only after the operating system authenticated the owner.
          await appLockTotp?.requireSecondFactor();
        } catch (error) {
          // Only the safe outcome category is logged (specs/desktop-app-lock-v153-row-1025.md).
          const category = error instanceof DeviceOwnerAuthError ? error.result : "not-completed";
          logger.info(`[app-lock] owner authentication: ${category} (${authenticator})`);
          throw error;
        }
      },
      cancelAuthentication: () => deviceOwnerAuth.cancel(),
      // Background acceptance never shows a native confirmation; the lock stays engaged.
      mayPromptTouchID: () => !runtimeBackgroundAcceptance,
      systemIdleSeconds: () => powerMonitor.getSystemIdleTime(),
      setInterval: (handler, intervalMs) => setInterval(handler, intervalMs),
      clearInterval: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
      now: () => Date.now(),
      logger: {
        info: (message) => logger.info(message),
        warn: (message) => logger.warn(message),
      },
    },
    initialSettings,
  );
}

/** The broker notifier's pair, resolved the same at startup and on a patch (row 2699). */
function applyEngineBrokerNotificationSettings(settings: {
  orvletEngineBrokerNotifications?: boolean;
  orvletEngineBrokerNotificationsIncludeRoutine?: boolean;
}): void {
  setEngineBrokerNotificationSettings({
    enabled: settings.orvletEngineBrokerNotifications !== false,
    includeRoutine: settings.orvletEngineBrokerNotificationsIncludeRoutine === true,
  });
}

function syncImmediateAppSettings(patch: AppSettingsPatch) {
  if (typeof patch.hapticFeedback === "boolean") setDesktopHapticFeedback(patch.hapticFeedback);
  if (typeof patch.timeSensitiveApprovalAlerts === "boolean") {
    setDesktopTimeSensitiveApprovalAlerts(patch.timeSensitiveApprovalAlerts);
  }
  if (patch.confirmQuitWhileRunning !== undefined) {
    confirmQuitWhileRunning = patch.confirmQuitWhileRunning;
  }
  if (patch.appLockEnabled !== undefined || patch.appLockIdleMinutes !== undefined) {
    // Re-read effective settings so an administrator-managed value wins over a renderer patch.
    void mainSettingService
      .get()
      .then((settings) =>
        desktopAppLock?.applySettings({
          appLockEnabled: settings.appLockEnabled === true,
          ...(settings.appLockIdleMinutes !== undefined
            ? { appLockIdleMinutes: settings.appLockIdleMinutes }
            : {}),
        }),
      )
      .catch(() => logger.warn("[app-lock] could not read the effective settings"));
  }
  if (patch.browserSitePermissions !== undefined) {
    currentBrowserSitePermissions = patch.browserSitePermissions;
  }
  if (isChronicleSettingsPatch(patch)) {
    // Read the whole saved state so a partial patch keeps the other Chronicle settings.
    void mainSettingService
      .get()
      .then((settings) => applyChronicleSettings(chronicle, { ...settings, ...patch }))
      .catch((error: unknown) => logger.warn("[chronicle] applying settings failed", error));
  }
  if (
    patch.orvletEngineBrokerNotifications !== undefined ||
    patch.orvletEngineBrokerNotificationsIncludeRoutine !== undefined
  ) {
    // Broker desktop notifications (row 2699): re-read so a one-field patch keeps the other switch.
    void mainSettingService
      .get()
      .then((settings) => applyEngineBrokerNotificationSettings({ ...settings, ...patch }))
      .catch((error: unknown) => logger.warn("[broker-notifications] applying settings failed", error));
  }
  if (
    patch.browserMemoryEnabled !== undefined ||
    patch.browserMemorySites !== undefined ||
    patch.browserMemoryRetentionDays !== undefined
  ) {
    // Read the whole saved state so a partial patch keeps the other browser memory settings.
    void mainSettingService
      .get()
      .then((settings) => browserMemory.applySettings({ ...settings, ...patch }))
      .catch((error: unknown) => logger.warn("[browser-memory] applying settings failed", error));
  }
  if (patch.browserUseChromeEnabled === false) {
    // Turning "Use my Chrome" off disconnects; Chrome keeps running.
    userChromeExtensionBridge?.disconnect();
    userChromeBackend.disconnect();
  }
  if (patch.embeddedBrowserSharedProfileProjects !== undefined) {
    // Applies to agent tabs opened afterwards (specs/browser-use.md, "Browser profiles").
    getBrowserTaskProfiles()?.setSharedProfileProjects(patch.embeddedBrowserSharedProfileProjects);
  }
  if (typeof patch.showInMenuBar === "boolean") {
    nativeEdges?.setMenuBarExtraEnabled(patch.showInMenuBar);
  }
  if (typeof patch.sendToOrvletServices === "boolean") {
    applySendToOrvletServices(patch.sendToOrvletServices);
  }
  if (patch.sendToOrvletServices !== undefined || patch.selectedTextAiActions !== undefined) {
    refreshSelectedTextAiSettings(patch);
  }
  if (patch.dockIcon !== undefined) {
    dockIconStyle = patch.dockIcon;
    applyCurrentDockIcon();
  }
  const wakeCaptureChanged =
    Object.hasOwn(patch, "voiceLanguage") ||
    Object.hasOwn(patch, "selectedMicrophone") ||
    Object.hasOwn(patch, "voiceDictationEngine") ||
    Object.hasOwn(patch, "voiceProcessingEnabled") ||
    Object.hasOwn(patch, "voiceWhisperModelPath") ||
    Object.hasOwn(patch, "voiceSileroVadModelPath");
  if (patch.voiceWakeWordEnabled !== undefined || wakeCaptureChanged) {
    refreshVoiceWakeWord(wakeCaptureChanged);
  }
  // Link preview policy applies at once (specs/link-previews.md).
  linkPreviews?.applySettingsPatch(patch);
  // Whether quitting leaves a kept engine running (specs/persistent-provider-hosts.md).
  keptEngine?.applySettingsPatch(patch);
  if (patch.orvletEnginePowerMode !== undefined) {
    const engineProcess = orvletEngine?.state().process;
    trainingSupervisor?.applySavedPowerMode(patch.orvletEnginePowerMode, engineProcess === "running" || engineProcess === "starting");
  }
  if (
    Object.hasOwn(patch, "orvletEngineMemoryLimitBytes") ||
    Object.hasOwn(patch, "orvletEngineCacheLimitBytes") ||
    Object.hasOwn(patch, "orvletEngineWiredLimitBytes") ||
    Object.hasOwn(patch, "orvletEngineFreeMemoryMarginBytes") ||
    patch.orvletEngineBackgroundResponseTTLSeconds !== undefined ||
    Object.hasOwn(patch, "orvletEngineMetricsFile") ||
    Object.hasOwn(patch, "orvletEngineApiCompaction") ||
    Object.hasOwn(patch, "orvletEngineApiResearch") ||
    Object.hasOwn(patch, "orvletEngineApiResearchProvider") ||
    Object.hasOwn(patch, "orvletEngineApiResearchEndpoint") ||
    Object.hasOwn(patch, "webSearch") ||
    Object.hasOwn(patch, "huggingFaceMirror") ||
    Object.hasOwn(patch, "httpProxy") ||
    Object.hasOwn(patch, "httpProxyNoProxy") ||
    Object.hasOwn(patch, "httpProxyCaCertPath") ||
    // Row 2637: the image pixel ceiling applies to the next request of a running engine.
    patch.orvletEngineImageMaxPixels !== undefined ||
    patch.orvletModelsDirectory !== undefined ||
    patch.orvletModelLibraryFolders !== undefined ||
    patch.orvletEnginePowerMode !== undefined ||
    patch.orvletEmbeddingModel !== undefined ||
    patch.orvletEnginePresets !== undefined ||
    // Trusted browser origins (row 2375) reach a running engine through configure.
    patch.orvletEngineTrustedOrigins !== undefined ||
    // The engine-wide default thinking budget (row 3085) applies from the next request.
    patch.orvletEngineDefaultThinkingBudget !== undefined ||
    // Row 2765: toggling idle draft-head self-training reaches a running engine at once.
    patch.orvletEngineDraftHeadSelfTraining !== undefined ||
    patch.orvletEngineW4a8Prefill !== undefined ||
    patch.orvletEngineVisionResidency !== undefined ||
    // Hybrid ANE + GPU accelerator settings apply to a running engine without restarting it.
    patch.orvletEngineHybridAcceleration !== undefined ||
    patch.orvletImageModel !== undefined ||
    // Turning cold-tier persistence off erases the tier at once (specs/orvlet-engine-cache-and-reasoning.md).
    patch.orvletAutomaticPromptCachePersistence !== undefined ||
    patch.orvletAutomaticPromptCacheMaxGB !== undefined ||
    patch.orvletRecurrentStateBF16 !== undefined ||
    patch.orvletEnginePleRowCacheMiB !== undefined ||
    patch.readAloudAllowPersonalVoice !== undefined
  ) {
    // Settings → Model library → Models folder, Use for embeddings and Use for images, and Local
    // models → Presets, apply to a running engine at once.
    void orvletEngine?.reconfigure();
  }
  // Encrypt saved prompt caches: the key is created, handed over or erased in order with the engine's configure.
  if (patch.orvletPromptCacheEncryption !== undefined) {
    void orvletEnginePromptCacheKey?.setEnabled(patch.orvletPromptCacheEncryption);
  }
  if (typeof patch.desktopChromiumHardwareAccelerationEnabled === "boolean") {
    gpuCrashRecovery.preferenceChanged();
    // Help ▸ Troubleshooting labels its GPU item from the setting.
    rebuildMenu();
  }
  if (patch.notificationPreferences !== undefined) {
    setDesktopNotificationPreferences(patch.notificationPreferences);
  }
  if (patch.timeAndFocus !== undefined) {
    setDesktopTimeAndFocus(patch.timeAndFocus);
    breakReminders.setPreferences(patch.timeAndFocus);
  }

  if (typeof patch.keepAwakeWhileRunning === "boolean") {
    keepAwakeWhileRunning = patch.keepAwakeWhileRunning;
    reconcileKeepAwakeBlocker();
  }

  if (
    patch.quickEntryEnabled !== undefined ||
    patch.quickEntryShortcut !== undefined ||
    patch.quickEntryPresets !== undefined
  ) {
    quickEntrySettings = {
      enabled: patch.quickEntryEnabled ?? quickEntrySettings.enabled,
      shortcut: patch.quickEntryShortcut ?? quickEntrySettings.shortcut,
      presets: patch.quickEntryPresets ?? quickEntrySettings.presets ?? [],
    };
    quickEntry?.applySettings(quickEntrySettings);
    // The menu bar extra and View ▸ Quick Entry… show only while it is on.
    nativeEdges?.refreshMenus();
    rebuildMenu();
  }

  if (typeof patch.bleBuddyEnabled === "boolean" && process.platform === "darwin") {
    bleBuddySettings = { ...bleBuddySettings, enabled: patch.bleBuddyEnabled };
    bleBuddy?.applySettings(bleBuddySettings);
  }
  if (patch.companionPetEnabled !== undefined || patch.companionPet !== undefined) {
    companionPetSettings = {
      enabled: patch.companionPetEnabled ?? companionPetSettings.enabled,
      pet: patch.companionPet ?? companionPetSettings.pet,
    };
    void companionPet?.applySettings(companionPetSettings);
  }
  if (patch.hardwareKeypadEnabled !== undefined || patch.hardwareKeypadBindings !== undefined) {
    keypadSettings = {
      enabled: patch.hardwareKeypadEnabled ?? keypadSettings.enabled,
      bindings: patch.hardwareKeypadBindings ?? keypadSettings.bindings,
    };
    hardwareKeypad?.apply(keypadSettings);
  }

  if (
    patch.appshotEnabled !== undefined ||
    patch.appshotShortcut !== undefined ||
    patch.appshotIncludeAppText !== undefined
  ) {
    appshotSettings = {
      enabled: patch.appshotEnabled ?? appshotSettings.enabled,
      shortcut: patch.appshotShortcut ?? appshotSettings.shortcut,
      includeAppText: patch.appshotIncludeAppText ?? appshotSettings.includeAppText,
    };
    appshots?.applySettings(appshotSettings);
  }

  if (patch.voiceModeGlobalShortcutEnabled !== undefined || patch.voiceModeGlobalShortcut !== undefined) {
    voiceModeShortcutSettings = {
      enabled: patch.voiceModeGlobalShortcutEnabled ?? voiceModeShortcutSettings.enabled,
      shortcut: patch.voiceModeGlobalShortcut ?? voiceModeShortcutSettings.shortcut,
    };
    voiceModeShortcut?.applySettings(voiceModeShortcutSettings);
  }

  if (patch.sshTouchIdAgentKeyScope !== undefined || patch.sshTouchIdAgentKeys !== undefined) {
    sshTouchIdAgentKeyScope = {
      scope: patch.sshTouchIdAgentKeyScope ?? sshTouchIdAgentKeyScope.scope,
      keys: patch.sshTouchIdAgentKeys ?? sshTouchIdAgentKeyScope.keys,
    };
    sshTouchIdAgent?.setKeyScope(sshTouchIdAgentKeyScope.scope, sshTouchIdAgentKeyScope.keys);
  }
  if (patch.sshTouchIdAgentEnabled !== undefined) {
    sshTouchIdAgentEnabled = patch.sshTouchIdAgentEnabled;
    void sshTouchIdAgent?.apply(sshTouchIdAgentEnabled);
  }

  if (patch.globalDictationShortcutEnabled !== undefined || patch.globalDictationShortcut !== undefined) {
    globalDictationSettings = {
      enabled: patch.globalDictationShortcutEnabled ?? globalDictationSettings.enabled,
      shortcut: patch.globalDictationShortcut ?? globalDictationSettings.shortcut,
    };
    globalDictationShortcut?.applySettings(globalDictationSettings);
  }

  if (patch.shortcutBindings !== undefined) {
    // The quick switch:
    // The work is completed ( useSettings.update first await settingService.update Go to the corridor again,
    // Here is the application menu rebuilt accelerator, and notify all windows to update the setup — other windows
    // useAppKeyboard Input tables and setup pages follow upgrades. precedent: SettingsChanged is broadcast to every window.
    rebuildMenu();
    for (const win of [...getMainApplicationWindows(), ...listTaskWindows()]) {
      if (!win.isDestroyed()) {
        win.webContents.send(PlatformChannels.SettingsChanged);
      }
    }
  }
}

async function prepareAppQuit(reason: string, kind: AppShutdownKind = "normal"): Promise<void> {
  const selection = selectAppShutdownPolicy(activeAppShutdownKind, kind);
  activeAppShutdownKind = selection.kind;
  activeAppShutdownPolicy = selection.policy;
  if (selection.upgraded && (hasPreparedAppQuit || appQuitPreparationInFlight)) {
    // Update requests may be later than normal removal barrier 4s timer It is not possible to extend the strategy by changing the overall strategy;
    // Clearly retain the existing budget and allow updates to continue to enter fail-open Resource scanning and installation.
    logger.warn(
      `[app-quit] update install joined an existing normal shutdown barrier (${reason}); existing timers keep their original budget`,
    );
  }
  if (hasPreparedAppQuit) {
    return;
  }
  if (appQuitPreparationInFlight) {
    await appQuitPreparationInFlight;
    return;
  }

  markForceQuit(reason);
  gpuCrashRecovery.dispose();
  foundationModelsAbortController.abort();
  browserScreenshotSurfaceCoordinator.dispose();

  cronSchedulerStartGate.close();
  const cronSchedulerToDispose = cronScheduler;
  cronScheduler = null;

  const hostProcesses = [
    ...new Set([...windowHostProcessMap.values(), ...listDisposingHostProcesses()]),
  ];
  logger.info(
    `[app-quit] waiting for host process cleanup (${reason}), kind=${activeAppShutdownKind}, hosts=${hostProcesses.length}, forceKillDelayMs=${activeAppShutdownPolicy.forceKillDelayMs}, waitTimeoutMs=${activeAppShutdownPolicy.waitTimeoutMs}`,
  );

  appQuitPreparationInFlight = Promise.all([
    taskWindowManager?.prepareQuit().catch(() => {
      logger.warn("[app-quit] task window restoration could not be saved");
    }),
    stopDesktopPerformanceTraceForShutdown().catch((error: unknown) => {
      logger.warn(`[app-quit] performance trace cleanup failed (${reason}):`, error);
    }),
    foundationModelsBridgeStart?.then((handle) => handle?.stop()).catch((error: unknown) => {
      logger.warn(`[app-quit] foundation models helper cleanup failed (${reason}):`, error);
    }),
    Promise.resolve(chronicle?.dispose()),
    Promise.resolve(browserMemory.service.dispose()),
    // The opt-in activity timeline is written before the app exits (row 1829).
    Promise.resolve(activityTimelineSampler?.stop()),
    (activityTimelinePromise ?? Promise.resolve(activityTimeline))
      .then((timeline) => timeline?.flush())
      .catch((error: unknown) => {
        logger.warn(`[app-quit] activity timeline flush failed (${reason}):`, error);
      }),
    // Simulators the app booted shut down with the app (row 1808); user-booted ones stay.
    simulatorLifecycle?.shutdownForQuit().then(() => undefined).catch((error: unknown) => {
      logger.warn(`[app-quit] simulator shutdown failed (${reason}):`, error);
    }),
    // A simulator recording in progress is finished before the app exits (row 1802).
    simulatorControls?.dispose().catch((error: unknown) => {
      logger.warn(`[app-quit] simulator recording cleanup failed (${reason}):`, error);
    }),
    // "Keep cookies" off: the built-in browser's cookies do not survive the quit (row 1897).
    (browserCookiePolicyPromise ?? Promise.resolve(browserCookiePolicy))
      .then((policy) => policy?.enforce())
      .catch((error: unknown) => {
        logger.warn(`[app-quit] browser cookie cleanup failed (${reason}):`, error);
      }),
    Promise.resolve(demonstrationRecorder?.dispose()),
    computerUseStart?.then((controller) => controller.dispose()).catch((error: unknown) => {
      logger.warn(`[app-quit] computer use helper cleanup failed (${reason}):`, error);
    }),
    voiceStart?.then((controller) => controller.dispose()).catch((error: unknown) => {
      logger.warn(`[app-quit] voice helper cleanup failed (${reason}):`, error);
    }),
    (async () => {
      nativeEdges?.clearDockProgress();
      // Mounted encrypted vaults: stop the engine (even a kept one) before ejecting them.
      if (encryptedModelVaults?.isMounted()) {
        await encryptedModelVaults.shutdown(async () => orvletEngine?.stop()).catch((error: unknown) => {
          logger.warn(`[app-quit] encrypted model vault eject failed (${reason}):`, error);
        });
      }
      await orvletEngine?.dispose();
    })().catch((error: unknown) => {
      logger.warn(`[app-quit] Orvlet Engine cleanup failed (${reason}):`, error);
    }),
    memoryLeaseBrokerStart.then((broker) => broker?.dispose()).catch((error: unknown) => {
      logger.warn(`[app-quit] memory lease broker cleanup failed (${reason}):`, error);
    }),
    tensorParallelServe?.dispose().catch((error: unknown) => {
      logger.warn(`[app-quit] tensor-parallel cleanup failed (${reason}):`, error);
    }),
    ollamaManagedServer?.dispose().catch((error: unknown) => {
      logger.warn(`[app-quit] Ollama server cleanup failed (${reason}):`, error);
    }),
    managedEngineManager?.dispose().catch((error: unknown) => {
      logger.warn(`[app-quit] managed engine cleanup failed (${reason}):`, error);
    }),
    accelerationComponentManager?.dispose().catch((error: unknown) => {
      logger.warn(`[app-quit] acceleration component cleanup failed (${reason}):`, error);
    }),
    trainingSupervisor?.dispose().catch((error: unknown) => {
      logger.warn(`[app-quit] Train and export cleanup failed (${reason}):`, error);
    }),
    // After the removal of the barrier ends, then start the window size to write, which may app.exit Stay ahead setting.json.lock.
    // The size is already resize Anti-trembling or maximizing state changes when saved, withdrawal barrier no longer creates new sizes of writing.
    // The old process is waiting Cron of 1.5s deadline, Start again Host timer, resulting in a statement
    // 4.5s/9s The total budget is increased in a row owner No shutdown of dependence, unified parallel into the same barrier.
    (async () => {
      try {
        await cronSchedulerToDispose?.dispose();
      } catch (error) {
        logger.warn(`[app-quit] cron scheduler dispose failed (${reason}):`, error);
      }
    })(),
    // remote session, attachment and transport All from the window Host First to clean; first to clean
    // Main The request is linked, then from the bottom to each window only Host of shutdown barrier Release a real connection with Agent.
    remoteSessionManager.disposeAllAndWaitForAppShutdown(reason),
    ...hostProcesses.map((child, index) =>
      disposeHostProcessAndWait(
        child,
        `${reason}-${index + 1}`,
        disposingHostProcessTimers,
        logger,
        {
          forceKillDelayMs: activeAppShutdownPolicy.forceKillDelayMs,
          waitTimeoutMs: activeAppShutdownPolicy.waitTimeoutMs,
        },
      ),
    ),
  ])
    .then(() => {
      logger.info(`[app-quit] host process cleanup completed (${reason})`);
    })
    .catch((error) => {
      logger.error(`[app-quit] host process cleanup failed (${reason}):`, error);
    })
    .finally(() => {
      // before-quit It is a synchronous event Dispose Continue to withdraw main If that,
      // host Not waiting yet agent The Process Tree SIGTERM/SIGKILL The cover is finished and taken away orvlet-cli will be init The process is overtaken to the rest.
      // First time to stop, wait host Clean up for the second time app.quit.
      hasPreparedAppQuit = true;
      appQuitPreparationInFlight = null;
    });

  await appQuitPreparationInFlight;
}

function exitPreparedApp(reason: string): never | void {
  logger.info(`[app-quit] exiting prepared app (${reason})`);
  if (process.env.ORVLET_E2E_RUN_ID?.trim()) {
    flushMainE2ECoverage((error) => {
      logger.warn("[e2e-coverage] main coverage flush failed", error);
    });
    // ChromeDriver is implemented deleteSession The time, Electron app.exit(0)
    // and within the process process.kill All may be Electron The life cycle is burning. here is only E2E
    // run Identification is clear, and prepareAppQuit Completed host/agent After recycling, start the independent system
    // Order to terminate the current PID; It is not scanned by name, nor will it affect the product’s output or the next round session.
    flushMainLogSync();
    const killer = spawn("kill", ["-9", String(process.pid)], {
      detached: true,
      stdio: "ignore",
    });
    killer.unref();
    return;
  }
  flushMainLogSync();
  app.exit(0);
}

function getRunningAgentSessionCount() {
  // Each Host reports remote workspace tasks, untracked prompt turns and local task-index turns
  // together; a local turn is counted once by the Host.
  return hostRunningTaskCounts.total();
}

function readAppQuitState() {
  return {
    runningAgentSessionCount: getRunningAgentSessionCount(),
    runningTaskTitles: hostRunningTaskCounts.titles(),
    temporaryChatCount: getTemporaryChatCount(),
    confirmWhileRunning: confirmQuitWhileRunning,
  };
}

function shouldConfirmAppQuit() {
  return shouldConfirmAppQuitForState(readAppQuitState());
}

function confirmAppQuit(
  originWindow?: BrowserWindow | null,
  action: AppQuitAction = "quit",
  state = readAppQuitState(),
) {
  // A close only asks about running work; temporary chats are discarded only by quitting.
  if (action === "close") state.temporaryChatCount = 0;
  if (!shouldConfirmAppQuitForState(state)) {
    logger.info(`[app-quit] ${action} confirmation skipped: nothing would be interrupted`);
    return true;
  }
  const targetWindow =
    originWindow && !originWindow.isDestroyed()
      ? originWindow
      : (BrowserWindow.getFocusedWindow() ??
        getMainApplicationWindows()[0] ??
        null);
  return confirmAppQuitWith(state, (options) => {
    const dialogOptions = { ...options, icon: nativeImage.createFromPath(iconPath) };
    return targetWindow
      ? dialog.showMessageBoxSync(targetWindow, dialogOptions)
      : dialog.showMessageBoxSync(dialogOptions);
  }, action);
}

function confirmMainWindowClose(win: BrowserWindow, otherVisible: boolean): boolean {
  if (forceQuitRef.current || !confirmQuitWhileRunning || process.platform !== "darwin") return true;
  if (!otherVisible) return confirmAppQuit(win, "close");
  const child = windowHostProcessMap.get(win.webContents.id);
  if (!child) return true;
  const report = hostRunningTaskCounts.forHost(child);
  if (!report.runningTaskCount) return true;
  return confirmAppQuit(win, "close-host", {
    runningAgentSessionCount: report.runningTaskCount,
    runningTaskTitles: [...report.runningTaskTitles],
    temporaryChatCount: 0,
    confirmWhileRunning: confirmQuitWhileRunning,
  });
}

async function executeDesktopCommandForApp(
  command: Parameters<typeof executeDesktopCommand>[0]["command"],
  senderWindow?: BrowserWindow | null,
) {
  if (command === DesktopCommandIds.NewWindow) {
    // File ▸ New Window (specs/desktop-windows.md): another main window with its own Local Host,
    // cascaded from the window it was opened from instead of on top of it.
    logger.info("[desktop-command] execute newWindow");
    const source = resolveMainCommandWindow();
    const sourceBounds =
      source && !source.isDestroyed() && !source.isMinimized() && !source.isFullScreen()
        ? source.getNormalBounds()
        : null;
    const placement = sourceBounds
      ? cascadeDesktopWindowPlacement(sourceBounds, screen.getDisplayMatching(sourceBounds).workArea)
      : null;
    createWindowInstance(
      { restoreSession: false, mainWindowKey: randomUUID() },
      placement ? { ...placement, maximized: false } : undefined,
    );
    return;
  }
  if (command === DesktopCommandIds.ToggleTaskWindowAlwaysOnTop) {
    // Window ▸ Always on Top (specs/desktop-windows.md): only a task window; never focuses it.
    const target = senderWindow ?? BrowserWindow.getFocusedWindow();
    taskWindowManager?.toggleAlwaysOnTop(target);
    rebuildMenu();
    return;
  }
  return executeDesktopCommand({
    command,
    senderWindow,
    logger,
    updateOrvletStdioTapDevMenuState,
    onDesktopZoomChanged: (zoomLevel) => {
      currentDesktopZoomLevel = clampDesktopZoomLevel(zoomLevel);
      rebuildMenu();
    },
    settingService: mainSettingService,
    onGpuAccelerationPreferenceChangeStarted: () => gpuCrashRecovery.preferenceChanged(),
    onRelaunchApp: async () => {
      await prepareAppQuit("desktop-command-relaunch");
      app.relaunch();
      app.quit();
    },
    credentialsDir: getCredentialsDir(),
    currentApplicationLocale,
  });
}



/** Quick key to set page recording ( renderer by SetShortcutRecordingActive and synchronize); true Time menu removal can be configured accelerator. */
let shortcutRecordingActive = false;
/** Started the recording webContents id; The window is closed/When the collapse renderer Not to regain IPC, main The side of this. */
let shortcutRecordingOwnerWebContentsId: number | null = null;

function setShortcutRecordingActive(active: boolean, ownerWebContentsId: number | null = null) {
  // Recording a shortcut must receive the keys, so the Quick Entry global shortcut is suspended.
  quickEntry?.setSuspended(active);
  appshots?.setSuspended(active);
  hardwareKeypad?.setSuspended(active);
  voiceModeShortcut?.setSuspended(active);
  globalDictationShortcut?.setSuspended(active);
  if (active) {
    shortcutRecordingOwnerWebContentsId = ownerWebContentsId;
  }
  if (shortcutRecordingActive === active) {
    return;
  }
  shortcutRecordingActive = active;
  if (!active) {
    shortcutRecordingOwnerWebContentsId = null;
  }
  rebuildMenu();
}

/**
 * The recording mode is a temporary global state of the process, the receipt cannot depend on it renderer cooperation — closing the recording window
 * or when the rendering process collapses React cleanup with reposition IPC Not to be done, the sign will be permanent true, After all
 * rebuildMenu (Cut the language/zoom/Setup sync) all built no accelerator The menu and affects the entire window.
 * Starting with the window destroying webContents The reposition.
 */
function resetShortcutRecordingForWebContents(webContentsId: number) {
  if (!shortcutRecordingActive || shortcutRecordingOwnerWebContentsId !== webContentsId) {
    return;
  }
  shortcutRecordingOwnerWebContentsId = null;
  shortcutRecordingActive = false;
  quickEntry?.setSuspended(false);
  appshots?.setSuspended(false);
  hardwareKeypad?.setSuspended(false);
  voiceModeShortcut?.setSuspended(false);
  globalDictationShortcut?.setSuspended(false);
  rebuildMenu();
}

function rebuildMenu() {
  // Initial settings can enable Work offline before Electron exposes Chromium sessions.
  if (!app.isReady()) return;
  void mainSettingService.get().then(
    (settings) => {
      rebuildApplicationMenu({
        currentApplicationLocale,
        executeDesktopCommand: executeDesktopCommandForApp,
        currentZoomLevel: resolveFocusedDesktopZoomLevel(),
        // The menu accelerator Follow the user’s quick key setup ( shortcutBindings User coverage)
        shortcutBindings: settings.shortcutBindings,
        gpuAccelerationEnabled: settings.desktopChromiumHardwareAccelerationEnabled ?? true,
        offlineMode: settings.offlineMode === true,
        taskWindowAlwaysOnTop: taskWindowAlwaysOnTopMenuState({
          focusedIsTaskWindow: isTaskWindow(BrowserWindow.getFocusedWindow()),
          focusedAlwaysOnTop: isTaskWindowAlwaysOnTop(BrowserWindow.getFocusedWindow()),
        }),
        // Quick key recording mode: remove configurable accelerator, Preventing the recording menu When the channel commands, the key directly triggers the original command
        // (macOS The system menu first renderer Eat the key, renderer Side of preventDefault I can’t stop).
        disableShortcutAccelerators: shortcutRecordingActive,
        quickEntryEnabled: quickEntrySettings.enabled,
        showQuickEntry: () => quickEntry?.show(),
      });
    },
  );
}

function resolveFocusedDesktopZoomLevel(): number {
  const focused = BrowserWindow.getFocusedWindow();
  // Zoom commands given while the floating preview has focus go to the main command window.
  const focusedWindow = isFloatingPreviewWindow(focused) ? resolveMainCommandWindow() : focused;
  if (!focusedWindow || focusedWindow.isDestroyed()) {
    return 0;
  }
  return resolveDesktopZoomLevelFromFactor(focusedWindow.webContents.getZoomFactor());
}

/** A main window: it owns a Local Host (Resource Manager, About and panels do not). */
function isMainCommandCandidate(win: BrowserWindow): boolean {
  return !win.isDestroyed() && isHostOwningWebContents(win.webContents.id);
}

/** Target of window-level menu commands: the focused main window, else the most recently focused one. */
function resolveMainCommandWindow(): BrowserWindow | null {
  const hostOwning = getMainApplicationWindows().filter(isMainCommandCandidate);
  return pickMainCommandWindow({
    focused: BrowserWindow.getFocusedWindow(),
    mainWindows: hostOwning.length > 0 ? hostOwning : getMainApplicationWindows(),
    recentMainWindowIds: mainWindowFocusHistory.recent(),
  });
}
setMainCommandWindowResolver(resolveMainCommandWindow);

/** Opens a task in the front main window, creating one first when none exists. */
function openTaskInMainWindow(taskId: string): void {
  const target = getMainApplicationWindows().find((win) => isHostOwningWebContents(win.webContents.id));
  if (!target) {
    pendingHandoffTaskId = taskId;
    void primaryWindowCoordinator.ensurePrimaryWindow("handoff");
    return;
  }
  if (!runtimeBackgroundAcceptance) {
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
  }
  target.webContents.send(PlatformChannels.TaskNotificationClick, taskId);
}

/** Opens an indexed local Spotlight collection, meeting note, or artifact in the front main window. */
function openSpotlightContentInMainWindow(target: SpotlightContentContinuationTarget): void {
  const win = getMainApplicationWindows().find((candidate) => isHostOwningWebContents(candidate.webContents.id));
  if (!win) {
    pendingSpotlightContent = target;
    void primaryWindowCoordinator.ensurePrimaryWindow("handoff");
    return;
  }
  if (!runtimeBackgroundAcceptance) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  win.webContents.send(PlatformChannels.SpotlightOpenContent, target);
}

function getMainApplicationWindows(): BrowserWindow[] {
  // Task windows, the Quick Entry panel and the floating browser preview are not main windows
  // (specs/desktop-windows.md, specs/browser-picture-in-picture.md).
  return BrowserWindow.getAllWindows().filter(
    (win) =>
      !win.isDestroyed() &&
      !isTaskWindow(win) &&
      !quickEntry?.isPanel(win) &&
      !companionPet?.isOverlay(win.webContents.id) &&
      !isFloatingPreviewWindow(win),
  );
}

function createWindowInstance(
  startupBootstrap: StartupWindowBootstrap = {},
  initialWindowPlacement?: DesktopWindowSize,
) {
  const runtimeProcessEnvPreparation = takeRuntimeProcessEnvPreparation();
  const win = createWindow({
    iconPath,
    preloadPath,
    logger,
    forceQuitRef,
    windowHostProcessMap,
    confirmWindowClose: confirmMainWindowClose,
    awaitFirstHostSpawnDecision,
    spawnHostProcess: (win, label, initMessage, spawnOptions) =>
      spawnHostProcess(
        win,
        label,
        {
          ...initMessage,
          orvletEnginePowerPolicy: currentOrvletEnginePowerPolicy ?? null,
          orvletBuiltinProviderConfigFilePath: resolveOrvletBuiltinProviderConfigFilePath({
            env: process.env,
          }),
        },
        {
          desktopContextPromptEnabled: resolveDesktopContextPromptEnabledForHost,
          logger,
          broadcastHub,
          taskRealtimeBus,
          localRuntimeOwners,
          windowHostProcessMap,
          hostRunningTaskCounts,
          hostLocalTurnCounts,
          onCronRunResult: forwardCronRunResult,
          onAutomationWebhookSecretResult: (host, result) => cronScheduler?.handleWebhookSecretResult(host, result),
          onAutomationLinearIssuesResult: (host, result) => cronScheduler?.handleLinearIssuesResult(host, result),
          onCronRunActivity: (activity) => scheduledRunKeepAwake.report(activity),
          onCronRunHostExited: (hostKey) => scheduledRunKeepAwake.clearHost(hostKey),
          onCronSchedulerWakeRequested: wakeCronScheduler,
          onAutomationsPresent: () => cronSchedulerStartGate.automationsPresent(),
          authorizeLocalMediaPreviewPath: localMediaPreviewPathRegistry.authorize,
          registerArtifactFileMount: (source, current) => {
            if (!artifactFileTickets) throw new Error("Artifact sandbox is unavailable");
            return artifactFileTickets.register(win.webContents.id, current, source);
          },
          // browser-use: main using WebContentsView+CDP Execution of orders.
          handleBrowserExecuteRequest: ({ win: browserWin, ...request }) =>
            runBrowserCommandOnView({ win: browserWin, ...request }),
          // Supervised browser sessions (row 1531): the owner's state for this window.
          handleBrowserAttentionState: (stateWin, response) =>
            browserAttention.relayHostState(stateWin.id, response),
          handleComputerUseExecuteRequest: async (request) =>
            computerUseStart
              ? (await computerUseStart).execute(request)
              : { ok: false, error: { code: "not_supported", message: "Computer Use is starting." } },
          handleTrainingAgentRequest: async (request) => {
            if (!trainingAgentService) return { ok: false, error: "Training is starting." };
            activeTrainingCount += 1;
            reconcileKeepAwakeBlocker();
            try {
              return await trainingAgentService.handle(request);
            } finally {
              activeTrainingCount = Math.max(0, activeTrainingCount - 1);
              reconcileKeepAwakeBlocker();
            }
          },
          handleHtmlPreviewRequest: async (request) => {
            if (!visualReplyPreviewService) {
              return { ok: false, error: "HTML preview sandbox is starting." };
            }
            const preview = await visualReplyPreviewService.preview({
              html: request.html,
              width: request.width,
              appearance: request.appearance,
            });
            return { ok: true, preview };
          },
          handleOrvletEngineRequest: async (request) =>
            orvletEngine
              ? answerOrvletEngineRequest(orvletEngine, request, orvletEngineLanSharing ?? undefined, orvletEngineUsage, orvletEngineApiKeys ?? undefined, orvletEngineAgentKeys ?? undefined, (await memoryLeaseBrokerStart) ?? undefined, orvletModelUpgrades ?? undefined)
              : { ok: false, error: "The Orvlet Engine is starting." },
        },
        {
          ...spawnOptions,
          taskRealtime: {
            workspaceKeys: windowWorkspaceMap.get(win.id) ?? [],
            onHostId: (hostId) => {
              windowTaskRealtimeHostIdMap.set(win.id, hostId);
            },
          },
        },
      ),
    disposeHostProcess: (child, label, forceKillDelayMs) => {
      // A closing owner's projects stop being handed out now and drain until its agents exit (row 3366).
      localRuntimeOwners.releaseHostProcess(child);
      disposeHostProcess(
        child,
        label,
        disposingHostProcessTimers,
        logger,
        label.includes("window-closed")
          ? activeAppShutdownPolicy.forceKillDelayMs
          : forceKillDelayMs,
      );
    },
    disposeRemoteWorkspaceSessionsForWindow:
      remoteSessionManager.disposeRemoteWorkspaceSessionsForWindow,
    reattachRemoteWorkspaceSessionsForWindow:
      remoteSessionManager.reattachRemoteWorkspaceSessionsForWindow,
    bootstrap: {
      restoreSession: startupBootstrap.restoreSession,
      ...(startupBootstrap.mainWindowKey ? { mainWindowKey: startupBootstrap.mainWindowKey } : {}),
      initialWorkspacePath: startupBootstrap.initialWorkspacePath,
      initialWorkspacePurpose: startupBootstrap.initialWorkspacePurpose,
      unavailableWorkspacePath: startupBootstrap.unavailableWorkspacePath,
    },
    agentWarmupTargets: startupBootstrap.agentWarmupTargets,
    // startupBootstrap Only mark active workspace It is unavailable, but local Host will be for all
    // has been recovered workspace Create the background index. always injected canonical fallback, Can cover the active History directory has been deleted.
    agentSpawnFallbackCwd: getConversationWorkspaceDir(),
    runtimeProcessEnvPatchPromise: runtimeProcessEnvPreparation.patchPromise,
    runtimeProcessEnvFallbackPatch: runtimeProcessEnvPreparation.fallbackPatch,
    finalizeRuntimeProcessEnvPatch: finalizeHostRuntimeEnvPatch,
    initialDesktopZoomLevel: currentDesktopZoomLevel,
    initialWindowSize: initialWindowPlacement ?? currentDesktopWindowSize,
    nativeWindowTabbing: resolveNativeWindowTabbingEnabled({
      nativeWindowTabbing: currentNativeWindowTabbing,
    }),
    currentApplicationLocale: () => currentApplicationLocale,
    resolveBrowserViewOwner: (webContentsId) =>
      browserGuestManager.getTabOwnerByWebContentsId(webContentsId) ?? undefined,
    reservePopupTab: (openerWebContentsId) => browserGuestManager.reservePopupTab(openerWebContentsId),
    persistWindowSize: async (state) => {
      currentDesktopWindowSize = state;
      await mainSettingService.update({ desktopWindowSize: state });
    },
  });
  if (startupBootstrap.mainWindowKey) mainWindowTracker?.track(win, startupBootstrap.mainWindowKey);
  // Trusted native window attention for supervised browser sessions (row 1531).
  browserAttention.watchWindow(win);
  // Offer crash recovery only on main business windows (never auxiliary windows or webview guests).
  attachMainWindowCrashRecovery({
    window: win,
    isQuitting: () =>
      forceQuitRef.current || hasPreparedAppQuit || appQuitPreparationInFlight !== null,
    hasHealthySiblingMainWindow: () =>
      getMainApplicationWindows().some(
        (candidate) =>
          candidate !== win &&
          !candidate.isDestroyed() &&
          isHostOwningWebContents(candidate.webContents.id) &&
          !candidate.webContents.isCrashed(),
      ),
    logger,
  });
  return win;
}

/** Opens the New Windows of the previous run once, after the first window (specs/desktop-windows.md). */
function restorePreviousMainWindows(): void {
  const pending = pendingMainWindowRestore;
  pendingMainWindowRestore = [];
  if (pending.length === 0) return;
  const workAreas = screen.getAllDisplays().map((display) => display.workArea);
  for (const { windowKey, placement } of resolveRestoredMainWindowPlacements(
    pending,
    workAreas,
    screen.getPrimaryDisplay().workArea,
  )) {
    logger.info("[desktop-windows] restore a New Window");
    createWindowInstance({ restoreSession: false, mainWindowKey: windowKey }, placement);
  }
}

registerDeepLinkProtocol(logger);
// orvlet://recipe and orvlet://extension/install links (specs/orvlet-links.md): validated here,
// queued for the target main window, and shown there in a confirmation sheet.
const orvletShareLinks = createOrvletShareLinkRouter({
  resolveTargetWindow: () => resolveMainCommandWindow(),
  logger,
});
const receiveShareLink = (url: string): void => {
  orvletShareLinks.receive(url);
  if (app.isReady() && getMainApplicationWindows().length === 0) {
    void primaryWindowCoordinator.ensurePrimaryWindow("open-url-share-link");
  }
};
// MCP bundle files opened with the app (specs/mcp-bundles.md): queued until a window takes them.
const mcpBundleOpenFiles = createMcpBundleOpenFileQueue();
mcpBundleOpenFiles.enqueue(extractMcpBundlePathsFromArgv(process.argv));
// Any other file opened with Orvlet (Finder Open With, a Dock drop, another app) becomes a new task
// with the file attached; a folder opens as a project (specs/dock-file-drop.md).
const openedFiles = createOpenedFiles(() => resolveMainCommandWindow());
// Links and HTML files other apps hand to Orvlet when the user made it their default web browser (specs/default-web-browser.md).
const routeExternalWebLink = createExternalWebLinkRouter({
  logger,
  resolveWindow: () => resolveMainCommandWindow() ?? getMainApplicationWindows()[0] ?? null,
  ensureWindow: async () => {
    if (app.isReady()) await primaryWindowCoordinator.ensurePrimaryWindow("open-url-web-link");
  },
  readMode: async () => (await mainSettingService.get()).externalWebLinkMode ?? "tab",
  activate: (window) => activateMainWindow(window, runtimeBackgroundAcceptance, () => app.show()),
});
async function routeOpenedPath(path: string): Promise<void> {
  const kind = await classifyOpenedPath(path, statOpenedPathKind);
  if (kind === "missing") {
    logger.warn("[open-file] ignored a path that is not a file or folder");
    return;
  }
  if (kind === "folder") {
    if (getMainApplicationWindows().length === 0) {
      startupOpenWorkspaceRequest = { path, source: "deep-link" };
      if (app.isReady()) void primaryWindowCoordinator.ensurePrimaryWindow("open-file-folder");
      return;
    }
    handleOpenWorkspacePath(path, logger, {
      allowWithoutReadyWindow: true,
      resolveApplicationWindow: () => resolveMainCommandWindow(),
    });
    return;
  }
  // An HTML file opened from Finder shows as a browser page (row 3189), like a link when Orvlet is
  // the default browser; every other file keeps the attach-to-a-new-task behavior below.
  const webTarget = parseExternalWebTarget(path);
  if (webTarget.ok && webTarget.kind === "file") {
    await routeExternalWebLink(path);
    return;
  }
  // Send Text to Orvlet: copy the selection into Orvlet's own attachments and delete the temp folder.
  const adopted = await adoptSelectionFile(
    path,
    async (text) => (await createTempTextAttachment({ text, filename: "Selected text.txt" })).localPath,
    { servicesEnabled: await sendToOrvletServicesSetting.get(), tmpDir: tmpdir(), uid: process.getuid?.() ?? -1 },
  );
  if (!adopted) return;
  openedFiles.enqueue([adopted]);
  if (app.isReady() && getMainApplicationWindows().length === 0) {
    void primaryWindowCoordinator.ensurePrimaryWindow("open-file");
  }
}
app.on("open-file", (event, path) => {
  event.preventDefault();
  if (!isMcpBundleFilePath(path)) {
    void routeOpenedPath(path);
    return;
  }
  mcpBundleOpenFiles.enqueue([path]);
  if (app.isReady() && getMainApplicationWindows().length === 0) {
    void primaryWindowCoordinator.ensurePrimaryWindow("open-mcp-bundle");
  }
});
app.on("open-url", (event, url) => {
  event.preventDefault();
  if (isHttpUrlText(url)) {
    void routeExternalWebLink(url);
    return;
  }
  const workspacePath = extractOpenWorkspacePathFromDeepLinkUrl(url);
  if (workspacePath && getMainApplicationWindows().length === 0) {
    // macOS Cold start Finder Service It will first trigger open-url, Create the first window again.
    // Set the target catalogue deep link Source records, first window bootstrap I have to confirm before gate.
    startupOpenWorkspaceRequest = { path: workspacePath, source: "deep-link" };
    if (app.isReady()) {
      void primaryWindowCoordinator.ensurePrimaryWindow("open-url-workspace");
    }
    return;
  }
  handleDeepLink(url, logger, {
    confirmationCopy: resolveExternalWorkspaceConfirmationCopy(),
    resolveApplicationWindow: () => getMainApplicationWindows()[0] ?? null,
    onShareLink: receiveShareLink,
  });
});
const gotTheLock = app.requestSingleInstanceLock(createDeepLinkSingleInstanceData(process.argv));
if (!gotTheLock) {
  app.quit();
}
app.on("second-instance", (_event, argv, _workingDirectory, additionalData) => {
  const openedBundles = extractMcpBundlePathsFromArgv(argv);
  if (openedBundles.length > 0) {
    mcpBundleOpenFiles.enqueue(openedBundles);
    return;
  }
  if (
    handleSecondInstanceWorkspaceRequest({
      additionalData,
      argv,
      handleDeepLink: (url, options) => handleDeepLink(url, logger, { ...options, onShareLink: receiveShareLink }),
      handleOpenWorkspacePath: (path, options) =>
        handleOpenWorkspacePath(path, logger, {
          allowWithoutReadyWindow: true,
          ...options,
          resolveApplicationWindow:
            options?.resolveApplicationWindow ??
            (() => getMainApplicationWindows()[0] ?? null),
        }),
      resolveApplicationWindow: () => getMainApplicationWindows()[0] ?? null,
      workspaceConfirmationCopy: resolveExternalWorkspaceConfirmationCopy(),
    })
  ) {
    return;
  }

  const win = getMainApplicationWindows()[0];
  if (win) activateMainWindow(win, runtimeBackgroundAcceptance);
});

app.whenReady().then(async () => {
  // A managed policy that cannot be enforced stops startup and names its file (specs/managed-policy.md).
  if (
    !(await enforceManagedPolicyAtStartup({
      writeStderr: (text) => process.stderr.write(text),
      // An unpackaged acceptance run has nobody to dismiss a modal box; the message is on stderr.
      showRefusal: (message) => {
        if (app.isPackaged || process.env.ORVLET_TEST_NO_POLICY_DIALOG !== "1") dialog.showErrorBox("Orvlet cannot start", message);
      },
      exit: (code) => app.exit(code),
      logger,
    }))
  ) {
    return;
  }
  ipcMain.handle(PlatformChannels.GetAppLockAvailability, async () => (await appLockAuthenticator()) !== null);
  appLockTotp = installAppLockTotp({ logger });
  // Trusted contact drafts (specs/trusted-contact.md): the contact comes from stored settings only.
  ipcMain.handle(
    PlatformChannels.PrepareTrustedContactDraft,
    createTrustedContactDraftHandler({
      isTrustedWindowSender: (event) =>
        Boolean(event && typeof event === "object" && "sender" in event && BrowserWindow.fromWebContents((event as Electron.IpcMainInvokeEvent).sender) !== null),
      readTrustedContact: async () => (await mainSettingService.get()).trustedContact ?? null,
      openExternal: (url) => shell.openExternal(url),
      writeClipboard: (text) => clipboard.writeText(text),
      warn: (message) => logger.warn(message),
    }),
  );
  // Read startup settings once and share the promise across lock, prompt-cache encryption, and
  // bootstrap configuration so we do not hit disk three times before the first window opens.
  const startupSettingsPromise = mainSettingService.get();
  // Prepare the Foundation Models loopback state file concurrently with startup settings so
  // Local Hosts inherit ORVLET_FOUNDATION_MODELS_STATE_FILE as soon as the first window spawns
  // without adding a serial wait before primaryWindowCoordinator.ensurePrimaryWindow("app-ready")
  // (specs/foundation-models-supervision.md, "Port and endpoint").
  const foundationModelsLogger = {
    info: (message: string) => logger.info(message),
    warn: (message: string) => logger.warn(message),
  };
  const foundationModelsPlanPromise = prepareFoundationModelsBridge({
    env: process.env,
    logger: foundationModelsLogger,
  }).catch((error: unknown) => {
    logger.warn(
      `[foundation-models] bridge port selection failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  });
  // Resolve lock settings before any activation path may create the first visible window.
  void startupSettingsPromise
    .then((settings) => {
      desktopAppLock = createDesktopAppLockController(settings);
    })
    .catch(async () => {
      // The administrator's managed policy is read separately from setting.json, so a managed lock
      // still applies when the user's settings cannot be read (specs/desktop-app-lock-v153-row-1025.md).
      const managedLock = appLockSettingsFromManagedPolicy(
        await mainSettingService.getManagedSettings().catch(() => ({})),
      );
      logger.warn(
        managedLock.appLockEnabled === true
          ? "[app-lock] startup settings are unavailable; applying the administrator-managed app lock"
          : "[app-lock] startup settings are unavailable; app lock follows only administrator-managed values",
      );
      desktopAppLock = createDesktopAppLockController(managedLock);
    })
    .finally(() => resolveDesktopAppLockBootstrapReady());
  markMainLaunchAppReady();
  logger.info("[startup-timing] main:app-ready");
  computerUseStart = createDesktopComputerUse({
    // "Unhide apps when finished" (row 1885), read when a foreground run ends.
    unhideAppsWhenFinished: async () => (await mainSettingService.get()).computerUseUnhideApps !== false,
    logger: {
      info: (message) => logger.info(message),
      warn: (message) => logger.warn(message),
    },
  });
  registerComputerUseIpcHandlers(computerUseStart);
  chronicle = createDesktopChronicle({
    controller: computerUseStart,
    dataRoot: () => getOrvletDataRootDir(),
    logger: { info: (message) => logger.info(message), warn: (message) => logger.warn(message) },
  });
  const rawDemonstrationRecorder = createDesktopDemonstrationRecorder({
    controller: computerUseStart,
    windowPolicy: chronicleWindowPolicy,
    logger: { warn: (message) => logger.warn(message) },
  });
  demonstrationRecorder = {
    ...rawDemonstrationRecorder,
    start: async (startOptions) => {
      try {
        return await rawDemonstrationRecorder.start(startOptions);
      } finally {
        reconcileKeepAwakeBlocker();
      }
    },
    stop: async () => {
      try {
        return await rawDemonstrationRecorder.stop();
      } finally {
        reconcileKeepAwakeBlocker();
      }
    },
    dispose: async () => {
      try {
        await rawDemonstrationRecorder.dispose();
      } finally {
        reconcileKeepAwakeBlocker();
      }
    },
  };
  // Nothing is captured while the Mac is locked or asleep (specs/chronicle-screen-memory.md).
  if (process.platform === "darwin") watchScreenLock([chronicle, demonstrationRecorder]);
  const appshotCapture = computerUseStart;
  appshots = createDesktopAppshots({
    platform: process.platform,
    globalShortcut,
    // Status only; never askForMediaAccess (specs/appshots.md).
    screenAccessStatus: () =>
      process.platform === "darwin" ? systemPreferences.getMediaAccessStatus("screen") : "unknown",
    captureFrontmostWindow: async (options) => (await appshotCapture).captureFrontmostWindow(options),
    targetWindow: () => resolveMainCommandWindow(),
    channel: PlatformChannels.AppshotDelivered,
    logger,
  });
  ipcMain.handle(PlatformChannels.GetAppshotStatus, () => appshots?.status() ?? null);
  // iOS Simulator ownership (row 1808): simulators the app booted shut down on quit, archive and
  // 10 minutes after detach; ones the user booted are never shut down.
  simulatorLifecycle = registerSimulatorLifecycleIpc({
    allowedSenderIds: () =>
      new Set(
        [...getMainApplicationWindows().filter(isMainCommandCandidate), ...listTaskWindows()]
          .filter((window) => !window.isDestroyed())
          .map((window) => window.webContents.id),
      ),
    logger,
  });
  // Simulator device menu, buttons, screenshots and recordings (row 1802).
  simulatorControls = createSimulatorControls({ port: createSimctlControlPort(), logger: { warn: (message) => logger.warn(message) } });
  registerSimulatorControlsIpc({
    controls: simulatorControls,
    allowedSenderIds: () =>
      new Set(
        [...getMainApplicationWindows().filter(isMainCommandCandidate), ...listTaskWindows()]
          .filter((window) => !window.isDestroyed())
          .map((window) => window.webContents.id),
      ),
  });
  // Screen region as visual context (specs/appshots.md, row 1844): macOS's own region selection,
  // started only by a composer in a main or task window; Main never prompts for the permission.
  const captureScreenRegion = createScreenRegionCapture({
    platform: process.platform,
    screenAccessStatus: () =>
      process.platform === "darwin" ? systemPreferences.getMediaAccessStatus("screen") : "unknown",
    runner: nodeScreenRegionRunner,
  });
  ipcMain.handle(PlatformChannels.CaptureScreenRegion, async (event) => {
    const allowed = new Set(
      [...getMainApplicationWindows().filter(isMainCommandCandidate), ...listTaskWindows()]
        .filter((window) => !window.isDestroyed())
        .map((window) => window.webContents.id),
    );
    if (!allowed.has(event.sender.id)) return { ok: false, code: "not_supported" };
    return captureScreenRegion();
  });
  // Screen context for voice mode (specs/voice-screen-context.md): only active conversation
  // owners in top-level main/task renderers can request a capture; Main never prompts.
  const voiceTestScreen = resolveVoiceTestScreen({ isPackaged: app.isPackaged, env: process.env, readFile }).then((screen) => {
    if (screen) logger.warn(`[voice] test mode: screen context returns a test image after ${screen.delayMs} ms, not the screen`);
    return screen;
  });
  const captureVoiceScreenContext = createVoiceScreenContextHandler({
    allowedSenderIds: () =>
      new Set(
        [
          ...getMainApplicationWindows().filter(isMainCommandCandidate),
          ...listTaskWindows(),
        ].filter((window) => !window.isDestroyed()).map((window) => window.webContents.id),
      ),
    enabled: async () => (await mainSettingService.get()).voiceScreenContextEnabled === true,
    ownsActiveConversation: async (ownerId, sessionId) => {
      const controller = voiceStart;
      return controller ? (await controller).ownsActiveConversation(ownerId, sessionId) : false;
    },
    captureFrontmostWindow: async () => {
      // Unpackaged voice test mode only (specs/voice-screen-context.md, "Verification").
      const testScreen = await voiceTestScreen;
      if (testScreen) return captureVoiceTestScreen(testScreen);
      return (await appshotCapture).captureFrontmostWindow();
    },
  });
  ipcMain.handle(PlatformChannels.CaptureVoiceScreenContext, captureVoiceScreenContext);
  voiceModeShortcut = createVoiceModeShortcut({
    platform: process.platform,
    globalShortcut,
    targetWindow: () => resolveMainCommandWindow(),
    channel: PlatformChannels.VoiceModeToggle,
    logger,
  });
  ipcMain.handle(PlatformChannels.GetVoiceModeShortcutStatus, () => voiceModeShortcut?.status() ?? null);
  ipcMain.handle(PlatformChannels.GetGlobalDictationShortcutStatus, () => globalDictationShortcut?.status() ?? null);
  // Engine speech for engine-mode dictation and Read aloud; resolves the engine per call.
  const engineMedia = createMainOrvletEngineMedia(() => orvletEngine);
  // Meeting notes from a recording (specs/meeting-notes.md).
  registerMeetingNotesIpc(engineMedia, () => mainSettingService.get());
  registerTaskRecordTrashIpc();
  meetingsCapture = registerMeetingsCaptureIpc(engineMedia, () => mainSettingService.get(), { info: (message) => logger.info(message), warn: (message) => logger.warn(message) },
    () => {
      if (!meetingsCapture?.isActive()) meetingTranscriptWindow = null;
      nativeEdges?.refreshMenus();
      reconcileKeepAwakeBlocker();
    });
  // `/align-transcript`: supplied-transcript word timings (specs/local-transcript-alignment.md).
  registerTranscriptAlignmentFileIpc(engineMedia, () => mainSettingService.get());
  // Settings → Voice → Speaker identification (specs/speakerkit-voiceprint-diarization-v153-row-1190.md).
  registerSpeakerIdentificationIpc(engineMedia, () => mainSettingService.get());
  registerDocumentScanIpc(pdfTextHelperCandidatePath);
  // Kokoro, voice profiles and SenseVoice through `orvlet speech` (specs/local-speech-routes.md, "Desktop").
  localSpeech = createDesktopLocalSpeech({
    readSettings: () => mainSettingService.get(),
    keepDir: localSpeechKeepDir({ isPackaged: app.isPackaged, env: process.env }),
    logger: { info: (message) => logger.info(message), warn: (message) => logger.warn(message) },
  });
  localSpeech.register();
  phoneDictationTranscribers = { transcribe: createEngineDictationTranscriber(engineMedia), transcribeSenseVoice: localSpeech.transcribeSenseVoice };
  voiceStart = createDesktopVoice({
    logger: {
      info: (message) => logger.info(message),
      warn: (message) => logger.warn(message),
    },
    readSettings: () => mainSettingService.get(),
    transcribe: createEngineDictationTranscriber(engineMedia),
    openRealtimeTranscription: createEngineRealtimeTranscriptionOpener(() => orvletEngine),
    transcribeSenseVoice: localSpeech.transcribeSenseVoice,
    saveProfileClip: localSpeech.saveProfileClip,
  });
  registerOrvletEngineVoiceIpcHandlers(engineMedia);
  // Stop thinking for tasks on the Orvlet Engine; never starts the engine.
  registerOrvletEngineReasoningIpcHandler(() => orvletEngine);
  // Settings → Local models → Start with limits: Main owns that one `ollama serve` (specs/ollama-server-limits-row-626.md).
  // Its environment is the login shell's (as `ollama serve` in Terminal would see): captured on first
  // use, again for each Start and Refresh, and never kept after a failed capture.
  ollamaManagedServer = createOllamaManagedServer({
    logger: { info: (message) => logger.info(message), warn: (message) => logger.warn(message) },
    homeDirectory: app.getPath("home"),
    readEnvironment: createLoginShellEnvironmentReader({
      capture: () => captureLoginShellEnvSnapshot({ baseEnv: process.env }),
      base: () => process.env,
    }),
    onStatus: broadcastOllamaServerStatus,
  });
  registerOllamaManagedServerIpc(ollamaManagedServer);
  // Settings → Local models → Managed engines (specs/managed-engine-installs-row-1631.md): Main owns
  // the install records under <data>/engines and the engine process it starts. Installing, updating,
  // rolling back and starting are explicit user actions; the source fetch is refused while offline.
  managedEngineManager = createManagedEngineManager({
    root: join(getOrvletDataRootDir(), "engines"),
    logger: { info: (message) => logger.info(message), warn: (message) => logger.warn(message) },
    readEnvironment: createLoginShellEnvironmentReader({
      capture: () => captureLoginShellEnvSnapshot({ baseEnv: process.env }),
      base: () => process.env,
    }),
    isOffline: () => offlineModeState.isOffline(),
    freeBytes: readFreeBytes,
    developerDir: readDeveloperDirectory,
    chooseModelFile: chooseGgufModelFile,
    modelLibraryRoots: async () => {
      const options = buildOrvletEngineOptions(await mainSettingService.get(), getOrvletDataRootDir(), homedir());
      return [options.modelsDirectory ?? join(getOrvletDataRootDir(), "models"), ...(options.libraryFolders ?? []).map((folder) => folder.path)];
    },
    onStatus: (status) => {
      broadcastManagedEnginesStatus(status);
      void memoryLeaseBrokerStart.then((broker) => broker?.refreshStartCommands());
    },
    // Open web UI: the manager passes only its own running engine's loopback address.
    openExternal: (url) => shell.openExternal(url),
    openPath: openDesktopPath,
  });
  registerManagedEngineIpc(managedEngineManager);
  accelerationComponentManager = createAccelerationComponentManager({
    root: join(getOrvletDataRootDir(), "acceleration-components"),
    logger: { info: (message) => logger.info(message), warn: (message) => logger.warn(message) },
    isOffline: () => offlineModeState.isOffline(),
    freeBytes: readFreeBytes,
    installedModels: async () => {
      const listed = await orvletEngine?.listModelsIfRunning();
      return listed?.map((m) => ({ id: m.id, name: m.name, format: m.format, kind: m.kind, mtp: m.mtp }));
    },
    loadedModelId: async () => orvletEngine?.state().status?.model?.id,
    onStatus: broadcastAccelerationComponentsStatus,
  });
  registerAccelerationComponentIpc(accelerationComponentManager);
  // Images panel (specs/orvlet-engine-images.md): the engine's own images folder under its state folder.
  registerOrvletEngineImageIpcHandlers(engineMedia, () => join(getOrvletDataRootDir(), "engine", "images"), {
    imageModel: async () => (await mainSettingService.get()).orvletImageModel,
    catalog: async () => (orvletEngine ? orvletEngine.listModels(false) : []),
    // Each conditioned generation's ordered assets and manifest (specs/media-conditioning-row1572.md).
    retainRoot: () => join(getOrvletDataRootDir(), "engine", "image-conditioning"),
  });
  // The 3D panel reads the folder the engine writes `url` scenes to ({stateDirectory}/scenes3d).
  registerOrvletEngineScenes3dIpcHandlers(engineMedia, () => join(getOrvletDataRootDir(), "engine", "scenes3d"));
  registerOrvletEnginePromptEnhanceIpcHandlers(engineMedia);
  registerOrvletEngineFileMentionIpcHandlers(engineMedia);
  registerVoiceIpcHandlers(voiceStart, () => mainSettingService.get(), mainSettingService);
  globalDictationShortcut = createDesktopGlobalDictation({
    voice: voiceStart,
    computerUse: computerUseStart,
    hermetic: isGlobalDictationTypingSuppressed({ isPackaged: app.isPackaged, env: process.env }),
    logger,
  });
  // "Hey Orvlet" (specs/voice-conversation.md): off unless the user turned it on.
  startVoiceWakeWord({
    controllerPromise: voiceStart,
    readSettings: () => mainSettingService.get(),
    appWindows: () => [...getMainApplicationWindows(), ...listTaskWindows()],
    targetWindow: () => {
      const focused = withoutFloatingPreview(BrowserWindow.getFocusedWindow());
      if (focused && !focused.isDestroyed() && !quickEntry?.isPanel(focused)) return focused;
      return resolveMainCommandWindow();
    },
    logger: {
      info: (message) => logger.info(message),
      warn: (message) => logger.warn(message),
    },
  });
  // A kept engine (specs/persistent-provider-hosts.md) is reattached or started through its keeper;
  // with the setting off and nothing kept, the engine starts directly as before.
  keptEngine = installKeptEngineSupport({
    settingsFile,
    readSettings: () => mainSettingService.get(),
    logger: { info: (message) => logger.info(message), warn: (message) => logger.warn(message) },
    stopCurrentEngine: async () => orvletEngine?.stop(),
  });
  // The engine starts only when a model request, the Local models page or the menu bar asks for it.
  orvletEngine = createOrvletEngineSupervisor({
    startProcess: keptEngine.startProcess,
    keepRunningOnQuit: keptEngine.keepRunningOnQuit,
    executablePath:
      process.platform === "darwin"
        ? app.isPackaged
          ? join(process.resourcesPath, "orvlet-engine", "orvlet-engine")
          : join(app.getAppPath(), "resources", "orvlet-engine", "orvlet-engine")
        : null,
    env: process.env,
    logger: {
      info: (message) => logger.info(message),
      warn: (message) => logger.warn(message),
    },
    engineOptions: async () => {
      const engineOptions = buildOrvletEngineOptions(await mainSettingService.get(), getOrvletDataRootDir(), homedir());
      // Unlocked encrypted vaults join the read-only library folders for this run only.
      const vaultFolders = (await encryptedModelVaults?.folders().catch(() => [])) ?? [];
      return vaultFolders.length === 0
        ? engineOptions
        : { ...engineOptions, libraryFolders: withVaultFolders(engineOptions.libraryFolders ?? [], vaultFolders) };
    },
    // Metal GPU capture (row 1346): read at each engine start; off unless the user turned it on.
    gpuCaptureEnabled: async () => (await mainSettingService.get()).orvletEngineGpuCapture === true,
    artifactRegistry: join(getOrvletDataRootDir(), "neural-engine-artifacts"),
  });
  // Row 2666: one background check per runtime version; an older downloaded model is upgraded with a kept backup.
  orvletModelUpgrades = createModelUpgradeScheduler({
    supervisor: orvletEngine,
    dataRoot: getOrvletDataRootDir(),
    runtimeVersion: `${app.getVersion()}+${process.arch}`,
    log: { info: (message) => logger.info(message), warn: (message, detail) => logger.warn(message, detail) },
    ...(process.env.ORVLET_MODEL_UPGRADE_DELAY_MS
      ? { firstRunDelayMs: Number(process.env.ORVLET_MODEL_UPGRADE_DELAY_MS) }
      : {}),
  });

  // Row 1633: tensor-parallel serving through the MLX ring, started only by the person.
  tensorParallelServe = createTensorParallelServe({
    executablePath:
      process.platform === "darwin"
        ? app.isPackaged
          ? join(process.resourcesPath, "orvlet-engine", "orvlet-engine")
          : join(app.getAppPath(), "resources", "orvlet-engine", "orvlet-engine")
        : null,
    env: process.env,
    logger: { info: (message) => logger.info(message), warn: (message) => logger.warn(message) },
  });
  registerTensorParallelIpcHandlers(tensorParallelServe);
  // Ledger row 3016: Weight-Space Programming. Reads and edits named local weight files only.
  registerWeightSpaceIpcHandlers();
  // Unified-memory lease broker (specs/unified-memory-lease-broker.md): Main-owned, local state only.
  memoryLeaseBrokerStart = installMemoryLeaseBroker({
    managedEngines: managedEngineManager,
    dataRoot: getOrvletDataRootDir(),
    supervisor: orvletEngine,
    logger: { warn: (message) => logger.warn(message) },
  }).catch((error: unknown) => {
    logger.warn("[memory-leases] the broker is unavailable; local engines run unprotected:", error);
    return null;
  });
  if (process.platform === "darwin") {
    encryptedModelVaults = installEncryptedModelVaults({
      settingsFile,
      helperPath: encryptedModelVaultHelperPath(app),
      engine: () => orvletEngine,
      logger: { warn: (message) => logger.warn(message) },
    });
  }
  orvletEngineUsage = createOrvletEngineUsageReader(join(getOrvletDataRootDir(), "engine", "logs", "engine.log"));
  const lanSharingEncryption = createDesktopCredentialEncryption({ whenReady: () => app.whenReady(), safeStorage });
  const lanPasskeyHost = localHostLabel(hostname());
  orvletEngineLanSharing = createOrvletEngineLanSharing({
    engine: orvletEngine,
    filePath: join(dirname(settingsFile), "engine-lan-sharing.json"),
    // Passkey gating (row 1515): off by default; credentials belong to this Mac's local profile.
    passkey: new PasskeySharedAccess({
      filePath: join(dirname(settingsFile), "passkey-shared-access.json"),
      encryption: lanSharingEncryption,
      rpId: lanPasskeyHost ? `${lanPasskeyHost}.local` : "localhost",
      rpName: "Orvlet",
      origins: ["https://localhost", ...(lanPasskeyHost ? [`https://${lanPasskeyHost}.local`] : [])],
      profileId: "local-profile",
      profileName: "This Mac",
    }),
    encryption: lanSharingEncryption,
    networkInterfaces: () => networkInterfaces(),
    hostName: () => hostname(),
    logger: {
      info: (message) => logger.info(message),
      warn: (message) => logger.warn(message),
    },
  });
  orvletEngineApiKeys = createOrvletEngineApiKeys({
    engine: orvletEngine,
    filePath: join(dirname(settingsFile), "engine-api-keys.json"),
    logger: {
      info: (message) => logger.info(message),
      warn: (message) => logger.warn(message),
    },
  });
  orvletEngineAgentKeys = createOrvletEngineAgentKeys({
    filePath: join(dirname(settingsFile), ORVLET_AGENT_KEYS_FILE_NAME),
    encryption: createDesktopCredentialEncryption({ whenReady: () => app.whenReady(), safeStorage }),
    onChange: async (agentKeys) => {
      await orvletEngine?.apiKeys("agentKeysSet", { agentKeys });
    },
  });
  // Encrypted prompt caches (specs/orvlet-engine-cache-and-reasoning.md): the sealing key lives beside the settings.
  const engineForKey = orvletEngine;
  orvletEnginePromptCacheKey = createDesktopPromptCacheKey({
    settingsFile,
    engine: { setPromptCacheKey: (key) => engineForKey.setPromptCacheKey(key), reconfigure: () => engineForKey.reconfigure() },
    logger,
  });
  void startupSettingsPromise
    .then((saved) => orvletEnginePromptCacheKey?.setEnabled(saved.orvletPromptCacheEncryption === true))
    .catch(() => undefined);
  registerFlintCheckpointsIpc(engineForKey);
  // The engine keeps its key table in memory only: every start or reattach gets it again.
  orvletEngine.onRunning(() => {
    void orvletEnginePromptCacheKey?.onEngineRunning();
    void orvletEngineApiKeys?.push();
    void (async () => {
      const agentKeys = await orvletEngineAgentKeys?.engineParams();
      if (agentKeys) await orvletEngine?.apiKeys("agentKeysSet", { agentKeys });
    })().catch(() => logger.warn("[orvlet-engine] agent key hashes could not be restored"));
  });
  orvletEngine.onKeyUsed((id) => void orvletEngineApiKeys?.markUsed(id).catch(() => undefined));
  installSpecialistRoutingIpc(getOrvletDataRootDir());
  // Train and export (specs/train-and-export.md): Main owns the jobs; nothing starts until the user acts.
  trainingSupervisor = installTrainingSupport({
    dataRoot: getOrvletDataRootDir(),
    engineExecutable:
      process.platform === "darwin"
        ? app.isPackaged
          ? join(process.resourcesPath, "orvlet-engine", "orvlet-engine")
          : join(app.getAppPath(), "resources", "orvlet-engine", "orvlet-engine")
        : null,
    engineEndpoint: async () => {
      if (!orvletEngine) throw new Error("The local Orvlet Engine is not available in this window.");
      return orvletEngine.endpoint();
    },
    models: async () => (orvletEngine ? orvletEngine.listModels(false) : []),
    modelsDirectory: async () =>
      buildOrvletEngineOptions(await mainSettingService.get(), getOrvletDataRootDir(), homedir()).modelsDirectory ??
      join(getOrvletDataRootDir(), "models"),
    settings: () => mainSettingService.get(),
    externalTrainingEncryption: createDesktopCredentialEncryption({ whenReady: () => app.whenReady(), safeStorage }),
    logger: { info: (message) => logger.info(message), warn: (message) => logger.warn(message) },
    // Row 2809: seconds since the user's last input; background fine-tunes run only while the Mac is idle.
    // Memory profiler (specs/train-and-export.md): reads a running Engine only; never starts it.
    sampleIdleSeconds: () => {
      try { return powerMonitor.getSystemIdleTime(); } catch { return undefined; }
    },
    sampleInferenceMemory: async () => {
      if (!orvletEngine || orvletEngine.state().process !== "running") return undefined;
      const { snapshot } = await orvletEngine.monitor(0);
      return inferenceSampleFromEngineStatus(snapshot?.status);
    },
  });
  // Model Studio (row 2814): the agent's training tools reach the supervisor only through signed, user-approved plans.
  trainingAgentService = createTrainingAgentService({
    handle: (request) => trainingSupervisor!.handle(request),
    now: Date.now,
    models: async () => (orvletEngine ? orvletEngine.listModels(false) : []),
  });
  orvletEngine.onPower?.((policy) => {
    publishOrvletEnginePowerPolicy(policy);
    trainingSupervisor?.applyPowerPolicy(policy);
  });
  orvletEngine.onStateChange(() => {
    if (orvletEngine?.state().process !== "running" && currentOrvletEnginePowerPolicy !== undefined) {
      publishOrvletEnginePowerPolicy(undefined);
    }
    nativeEdges?.refreshMenus();
  });
  // The engine's row in the Resource Manager (specs/orvlet-engine.md, Resource Manager).
  setEngineProcessProvider(() => {
    const state = orvletEngine?.state();
    if (state?.process !== "running" || !state.pid) return undefined;
    const footprint = state.status?.memory.processFootprintBytes;
    return { pid: state.pid, ...(typeof footprint === "number" ? { footprintBytes: footprint } : {}) };
  });
  orvletEngine.onActivity((activity) => nativeEdges?.setEngineActivity(activity));
  registerAppleConnectorIpcHandlers(
    createDesktopAppleConnectors({
      logger: {
        info: (message) => logger.info(message),
        warn: (message) => logger.warn(message),
      },
    }),
  );
  // Device screen pane: list running simulators/emulators and capture one screen (specs/device-tools.md).
  // The iOS live view helper is optional (specs/ios-simulator-stream.md, "Helper location"); Main
  // checks before each start that it is installed and otherwise the pane shows simctl screenshots.
  const knownHostsPath = join(getOrvletDataRootDir(), "ssh", "known_hosts");
  const deviceHosts = createDeviceHosts({
    filePath: join(dirname(resolveDesktopSettingsFilePath()), "device-hosts.json"),
    knownHostsPath,
    trustKey: async (host, key) => {
      const { SshKnownHosts } = await import("@orvlet/shared/node");
      await new SshKnownHosts({ orvletStorePath: knownHostsPath }).trust(host.alias, host.port, key.keyType, key.keyBase64);
    },
  });
  phoneDeviceScreens = withDeviceHosts(
    createMobileDeviceScreens({
      logger: { warn: (message) => logger.warn(message) },
      viewerPath: app.isPackaged
        ? join(process.resourcesPath, "ios-simulator-viewer", "orvlet-ios-simulator-viewer")
        : join(app.getAppPath(), "resources", "ios-simulator-viewer", "orvlet-ios-simulator-viewer"),
    }),
    deviceHosts,
  );
  registerDeviceHostsIpc({
    hosts: deviceHosts,
    allowedSenderIds: () =>
      new Set(
        [...getMainApplicationWindows().filter(isMainCommandCandidate), ...listTaskWindows()]
          .filter((window) => !window.isDestroyed())
          .map((window) => window.webContents.id),
      ),
  });
  registerMobileDeviceScreenIpcHandlers(phoneDeviceScreens);
  // VNC framebuffer preview: Main-owned RFB connections per window (specs/vnc-framebuffer-preview.md).
  registerFramebufferIpcHandlers({ logger: { info: (message) => logger.info(message) } });
  registerMcpBundleOpenFileIpc(mcpBundleOpenFiles);
  registerOpenedFilesIpc(openedFiles, isHostOwningWebContents);
  registerOrvletShareLinkIpc(orvletShareLinks);
  installLocalMediaPreviewProtocol(session.defaultSession.protocol, {
    isPathAuthorized: localMediaPreviewPathRegistry.isAuthorized,
  });
  // Protocol handlers can only be installed after app ready. Register the embedded browser's restore
  // bootstrap scheme before any window can restore a browser tab.
  installBrowserRestoreBootstrapProtocol(
    session.fromPartition(EMBEDDED_BROWSER_PARTITION).protocol,
  );
  // Default-deny permission handlers before any window or embedded browser guest is created
  // (specs/standalone-desktop.md, "Renderer security").
  installDesktopSessionPermissionPolicy(session.defaultSession, {
    surface: "app",
    isAppUrl: isDesktopAppUrl,
    logger,
  });
  installDesktopSessionPermissionPolicy(session.fromPartition(EMBEDDED_BROWSER_PARTITION), {
    surface: "embedded-browser",
    isAppUrl: isDesktopAppUrl,
    logger,
    // Site settings apply only to tabs the user controls, decided by owner (not by profile).
    sitePermissions: userSitePermissionsFor,
  });
  // Load non-window-blocking browser and activity stores concurrently while registering their IPC
  // handlers synchronously so early renderer calls await the store without blocking window creation
  // (specs/standalone-desktop.md, "Startup").
  const browserDownloadHistoryPromise = createBrowserDownloadHistory({
    filePath: join(app.getPath("userData"), "browser-downloads.json"),
    onChanged: () => broadcastBrowserDownloadsChanged(),
    logger: { warn: (message) => logger.warn(message) },
    isUserControlledWebContents: (webContentsId) => browserGuestManager.isUserControlledGuest(webContentsId),
  }).then((history) => {
    browserDownloadHistory = history;
    history.attach(session.fromPartition(EMBEDDED_BROWSER_PARTITION), { agentProfile: false });
    return history;
  });
  void browserDownloadHistoryPromise.catch((error: unknown) => {
    logger.warn("[browser-downloads] initializing download history failed:", error);
  });
  registerBrowserDownloadsIpcHandlers(browserDownloadHistoryPromise);
  // "Keep cookies" (row 1897): off removes the shared profile's cookies at quit, and now in case the
  // last run did not quit cleanly.
  browserCookiePolicyPromise = createBrowserCookiePolicy({
    filePath: join(app.getPath("userData"), "browser-cookie-policy.json"),
    session: session.fromPartition(EMBEDDED_BROWSER_PARTITION),
    onChanged: broadcastBrowserKeepCookiesChanged,
    logger: { warn: (message) => logger.warn(message) },
  });
  registerBrowserCookiePolicyIpcHandlers(browserCookiePolicyPromise);
  void browserCookiePolicyPromise
    .then((policy) => {
      browserCookiePolicy = policy;
      return policy.enforce();
    })
    .catch((error: unknown) => {
      logger.warn("[browser-cookies] startup cookie policy enforcement failed:", error);
    });
  // Opt-in activity timeline (row 1829): nothing is recorded until the user turns it on and includes apps or sites.
  activityTimelinePromise = createActivityTimelineService({
    filePath: join(app.getPath("userData"), "activity-timeline.json"),
    onChanged: broadcastActivityTimelineChanged,
    logger: { warn: (message) => logger.warn(message) },
  });
  registerActivityTimelineIpc(activityTimelinePromise, () => new Set(
    [...getMainApplicationWindows().filter(isMainCommandCandidate), ...listTaskWindows()]
      .filter((window) => !window.isDestroyed())
      .map((window) => window.webContents.id),
  ));
  void activityTimelinePromise
    .then((timelineService) => {
      activityTimeline = timelineService;
      // The app in front, for the apps the user included; macOS only, no permission needed (row 1829).
      if (process.platform === "darwin" && !hasPreparedAppQuit) {
        let timelineController: ComputerUseController | null = null;
        const sampler = createActivityTimelineSampler({
          service: timelineService,
          readFrontmost: async () => (await timelineController?.frontmostAppForDictation()) ?? null,
          hostPids: [process.pid],
          isForbidden: (front) => Boolean(front.bundleId && COMPUTER_USE_FORBIDDEN_BUNDLE_IDS.includes(front.bundleId.toLowerCase())),
          hasOpenWindows: () => [...getMainApplicationWindows(), ...listTaskWindows()].some((window) => !window.isDestroyed()),
          // Until the controller exists the lock state is unknown: nothing is sampled.
          isScreenLocked: () => screenLocked || (timelineController?.isScreenLocked() ?? true),
        });
        activityTimelineSampler = sampler;
        sampler.start();
        void computerUseStart?.then(
          (controller) => {
            timelineController = controller;
            sampler.sync();
          },
          () => undefined,
        );
      }
    })
    .catch((error: unknown) => {
      logger.warn("[activity-timeline] initializing timeline failed:", error);
    });
  const browserHistoryStorePromise = createBrowserHistoryStore({
    filePath: join(app.getPath("userData"), "browser-history.json"),
    onChanged: () => broadcastBrowserHistoryChanged(),
    logger: { warn: (message) => logger.warn(message) },
  });
  void browserHistoryStorePromise.catch((error: unknown) => {
    logger.warn("[browser-history] initializing history store failed:", error);
  });
  registerBrowserHistoryIpcHandlers(
    browserHistoryStorePromise,
    // Pages visited in the user's own tabs on included sites feed the timeline.
    {
      onVisit: (visit) => {
        void activityTimelinePromise?.then((timeline) => timeline.recordSiteVisit(visit)).catch(() => undefined);
      },
    },
  );
  // Saved passwords for the credential fill: the login keychain through the native helper, or the
  // synthetic test store of an unpackaged acceptance run (specs/browser-credential-fill-v153-row1376.md).
  const savedPasswordSourcePromise = resolveSavedPasswordSource({
    isPackaged: app.isPackaged,
    env: process.env,
    platform: process.platform,
    helperPath: app.isPackaged
      ? join(process.resourcesPath, "browser-passwords", "orvlet-browser-passwords")
      : join(app.getAppPath(), "resources", "browser-passwords", "orvlet-browser-passwords"),
  })
    .then((source) => {
      if (source?.info.kind === "test-store") logger.warn("[browser-passwords] test mode: saved passwords come from the test store");
      return source;
    })
    .catch((error: unknown) => {
      logger.warn("[browser-passwords] resolving saved password source failed:", error);
      return null;
    });
  registerBrowserSavedPasswordsIpc(ipcMain, browserGuestManager, {
    source: savedPasswordSourcePromise,
    grants: new BrowserPasswordGrants(join(app.getPath("userData"), "browser-password-grants.json")),
    // Password managers the user turned on in Settings; each reveals a password only through its own approval (row 2596).
    managers: createPasswordManagerRegistry({
      choice: new PasswordManagerChoice(join(app.getPath("userData"), "browser-password-managers.json")),
      findOnePassword: () => findOnePasswordCli({ isPackaged: app.isPackaged, env: process.env, platform: process.platform }),
      home: app.getPath("home"),
    }),
  });
  // Unpacked extensions load into the shared built-in profile only (specs/browser-use.md).
  const browserExtensions = new BrowserExtensions({
    filePath: join(app.getPath("userData"), "browser-extensions.json"),
    session: session.fromPartition(EMBEDDED_BROWSER_PARTITION).extensions,
    logger: { warn: (message) => logger.warn(message) },
  });
  registerBrowserExtensionsIpc(ipcMain, browserExtensions);
  // Per-task browser profiles and temporary signed-out sessions get the same policies before
  // their first guest attaches.
  const prepareEmbeddedBrowserProfileSession = (partition: string) => {
    const target = session.fromPartition(partition);
    installBrowserRestoreBootstrapProtocol(target.protocol);
    installDesktopSessionPermissionPolicy(target, {
      surface: "embedded-browser",
      isAppUrl: isDesktopAppUrl,
      logger,
      sitePermissions: userSitePermissionsFor,
    });
    // A temporary window session is the user's own browsing; the task-scoped kinds follow the
    // task profiles' agent default (overridden per guest by isUserControlledWebContents).
    const attachOptions = {
      agentProfile: !partition.includes("orvlet-browser-temporary-user-"),
    };
    if (browserDownloadHistory) {
      browserDownloadHistory.attach(target, attachOptions);
    } else {
      void browserDownloadHistoryPromise
        .then((history) => history.attach(target, attachOptions))
        .catch(() => undefined);
    }
    void applyEmbeddedBrowserPartitionNetworkPolicy(target, logger).catch((error: unknown) => {
      logger.warn("[browser-profiles] profile network policy failed", error);
    });
  };
  const browserTaskProfiles = new BrowserTaskProfiles({
    // Partition folders live under Electron's session data folder, not its user data folder.
    sessionDataPath: app.getPath("sessionData"),
    fromPartition: (partition) => session.fromPartition(partition),
    prepareSession: prepareEmbeddedBrowserProfileSession,
    logger,
  });
  setBrowserTaskProfiles(browserTaskProfiles);
  // Temporary signed-out sessions are memory-only partitions (no `persist:` prefix): ending one
  // or quitting discards everything, and an abrupt restart starts fresh.
  const browserTemporarySessions = new BrowserTemporarySessions({
    fromPartition: (partition) => session.fromPartition(partition),
    prepareSession: prepareEmbeddedBrowserProfileSession,
    logger,
  });
  setBrowserTemporarySessions(browserTemporarySessions);
  userChromeExtensionBridge = new UserChromeExtensionBridge({
    extensionDirectory: userChromeExtensionDirectory({
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
      isPackaged: app.isPackaged,
    }),
    onConnection: (connection, version) => userChromeBackend.connectExtension(connection, version),
    onDisconnect: (reason) => userChromeBackend.disconnect(reason),
  });
  registerUserChromeIpc({
    backend: userChromeBackend,
    extensionBridge: userChromeExtensionBridge,
    grants: userChromeSiteGrants,
    userDataPath: app.getPath("userData"),
    resolveExecutable: () => resolveChromeExecutablePath(),
    isEnabled: async () => (await mainSettingService.get()).browserUseChromeEnabled === true,
    logger,
  });
  // Artifact and MCP App sandbox: own partition, default-deny, scheme-only network (specs/artifacts.md).
  // Protocol & permission registration is synchronous; stale mount directory cleanup runs asynchronously
  // at the head of ArtifactMountStore's serial queue so mounts still observe a clean slate.
  const installedArtifacts = installArtifactSandbox({
    userDataPath: app.getPath("userData"),
    isAppUrl: isDesktopAppUrl,
    resolveInitialTheme: () => (nativeTheme.shouldUseDarkColors ? "dark" : "light"),
    logger: { info: (message) => logger.info(message), warn: (message) => logger.warn(message) },
  });
  artifactFileTickets = installedArtifacts.tickets;
  visualReplyPreviewService = installedArtifacts.visualReplyPreview;
  // Bootstrap: Read the custom data directory from the setup file, in all host Entry into force before the start of the process
  let loadedBootstrapLocale = false;
  let bootstrapSettings: AppSettings | undefined;
  const [settingsResult, foundationModelsPlan] = await Promise.all([
    startupSettingsPromise.then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const }),
    ),
    foundationModelsPlanPromise,
  ]);
  if (settingsResult.ok) {
    bootstrapSettings = settingsResult.value;
    browserTaskProfiles.setSharedProfileProjects(
      bootstrapSettings.embeddedBrowserSharedProfileProjects,
    );
    currentBrowserSitePermissions = bootstrapSettings.browserSitePermissions ?? {};
    applyChronicleSettings(chronicle, bootstrapSettings);
    browserMemory.applySettings(bootstrapSettings);
    if (bootstrapSettings.dataBaseDir && !runtimeBackgroundAcceptance) {
      setDataBaseDir(bootstrapSettings.dataBaseDir);
    }
    if (bootstrapSettings.locale) {
      loadedBootstrapLocale = true;
      currentApplicationLocale = bootstrapSettings.locale;
    }
    keepAwakeWhileRunning = bootstrapSettings.keepAwakeWhileRunning ?? false;
    confirmQuitWhileRunning = bootstrapSettings.confirmQuitWhileRunning !== false;
    // Wakes set by an earlier run, so they can be removed (nothing is asked at startup).
    wakeScheduler.restore(bootstrapSettings.scheduledWakes);
    bleBuddySettings = {
      enabled: process.platform === "darwin" && bootstrapSettings.bleBuddyEnabled === true,
      deviceId: bootstrapSettings.bleBuddyDeviceId ?? null,
    };
    companionPetSettings = {
      enabled: bootstrapSettings.companionPetEnabled ?? false,
      pet: bootstrapSettings.companionPet ?? "orb",
    };
    keypadSettings = {
      enabled: bootstrapSettings.hardwareKeypadEnabled ?? false,
      bindings: bootstrapSettings.hardwareKeypadBindings ?? [],
    };
    dockIconStyle = bootstrapSettings.dockIcon ?? "default";
    quickEntrySettings = {
      enabled: bootstrapSettings.quickEntryEnabled ?? false,
      shortcut: bootstrapSettings.quickEntryShortcut,
      presets: bootstrapSettings.quickEntryPresets ?? [],
    };
    appshotSettings = {
      enabled: bootstrapSettings.appshotEnabled ?? false,
      shortcut: bootstrapSettings.appshotShortcut,
      includeAppText: bootstrapSettings.appshotIncludeAppText ?? false,
    };
    voiceModeShortcutSettings = {
      enabled: bootstrapSettings.voiceModeGlobalShortcutEnabled ?? false,
      shortcut: bootstrapSettings.voiceModeGlobalShortcut,
    };
    globalDictationSettings = {
      enabled: bootstrapSettings.globalDictationShortcutEnabled ?? false,
      shortcut: bootstrapSettings.globalDictationShortcut,
    };
    sshTouchIdAgentEnabled = bootstrapSettings.sshTouchIdAgentEnabled ?? false;
    sshTouchIdAgentKeyScope = { scope: bootstrapSettings.sshTouchIdAgentKeyScope, keys: bootstrapSettings.sshTouchIdAgentKeys };
    setDesktopHapticFeedback(bootstrapSettings.hapticFeedback !== false);
    setDesktopTimeSensitiveApprovalAlerts(bootstrapSettings.timeSensitiveApprovalAlerts === true);
    setDesktopNotificationPreferences(bootstrapSettings.notificationPreferences);
    applyEngineBrokerNotificationSettings(bootstrapSettings);
    setDesktopTimeAndFocus(bootstrapSettings.timeAndFocus);
    breakReminders.setPreferences(bootstrapSettings.timeAndFocus);
    memoryWarning.start();
    currentDesktopZoomLevel = clampDesktopZoomLevel(bootstrapSettings.desktopZoomLevel ?? 0);
    currentDesktopWindowSize = bootstrapSettings.desktopWindowSize;
    // The whole keep-awake: If the setting is open at the start, keep it immediately powerSaveBlocker, There is no need to wait to set a change event.
    reconcileKeepAwakeBlocker();
  }
  await desktopAppLockBootstrapReady;
  if (bootstrapSettings) {
    desktopAppLock?.applySettings({
      appLockEnabled: bootstrapSettings.appLockEnabled === true,
      ...(bootstrapSettings.appLockIdleMinutes !== undefined
        ? { appLockIdleMinutes: bootstrapSettings.appLockIdleMinutes }
        : {}),
    });
  }

  logger.info("[startup-timing] main:settings-read");
  // scheduler It will also open tasks-index; Wait Host Complete the unified preparation, and avoid moving before the start page appears.
  configureDatabaseStartupQuit(() => {
    markExplicitQuit("database-startup-exit");
    app.quit();
  });
  // Missed schedules are handled right after the Mac wakes, not at the next poll (specs/scheduled-tasks.md).
  for (const eventName of ["resume", "unlock-screen"] as const) {
    powerMonitor.on(eventName as "resume", () => {
      logger.info(`[cron-scheduler] power ${eventName}: waking the scheduler`);
      wakeCronScheduler(`power-${eventName}`);
    });
  }
  // Turns stalled by sleep are detected by the agents that own them (specs/interrupted-turns.md).
  const powerResumeForwarder = createPowerResumeForwarder({
    listHosts: () => windowHostProcessMap.values(),
    onPostFailed: (error) => logger.warn("[power] forwarding the wake to a host failed:", error),
  });
  // Restart, shut down and log out (specs/agent-pane-restart-restore.md): every window's Local Host
  // saves its coding-agent pane restore records, then the app quits without asking.
  // Electron passes an event whose preventDefault delays the shutdown (its typings omit it).
  powerMonitor.on("shutdown", (...args: unknown[]) => {
    logger.info("[power] shutdown: saving agent pane restore records");
    (args[0] as { preventDefault?: () => void } | undefined)?.preventDefault?.();
    postSystemEnding("shutdown");
    setTimeout(() => {
      markExplicitQuit("system-shutdown");
      forceQuitRef.current = true;
      app.quit();
    }, SYSTEM_ENDING_SAVE_MS).unref?.();
  });
  powerMonitor.on("suspend", () => {
    logger.info("[power] suspend");
    powerResumeForwarder.onSuspend();
    activityTimelineSampler?.setSuspended(true);
  });
  powerMonitor.on("resume", () => {
    const message = powerResumeForwarder.onResume();
    logger.info(`[power] resume: ${message ? "forwarded to hosts" : "no host"}`);
    activityTimelineSampler?.setSuspended(false);
    trainingSupervisor?.onSystemResume();
  });
  // Bot research (specs/dots.md) and idle-time tasks (specs/idle-time-tasks.md) start only while this
  // Mac is free; local signals only.
  // Background activity profile (specs/background-activity.md): lock state from powerMonitor events, Low
  // Power Mode from `pmset -g`, refreshed every minute. Local only.
  powerMonitor.on("lock-screen", () => {
    screenLocked = true;
    activityTimelineSampler?.sync();
  });
  powerMonitor.on("unlock-screen", () => {
    screenLocked = false;
    activityTimelineSampler?.sync();
  });
  let lowPowerMode: boolean | undefined;
  const refreshLowPowerMode = () => {
    if (process.platform !== "darwin") return;
    execFile("/usr/bin/pmset", ["-g"], { timeout: 3_000 }, (error, stdout) => {
      if (!error) lowPowerMode = parseLowPowerMode(stdout);
    });
  };
  const readLocalIdleTaskSignals = () =>
    readIdleTaskSignals({
      powerMonitor,
      runningTaskCount: () => getRunningAgentSessionCount(),
      isLowPowerMode: () => lowPowerMode,
      isScreenLocked: () => screenLocked,
    });
  registerIdleTaskSignalsIpc(ipcMain, readLocalIdleTaskSignals);
  const environmentPreferences = join(dirname(settingsFile), "environment-preferences.json");
  ipcMain.handle(PlatformChannels.GetBackgroundActivityRequest, () => readBackgroundActivityRequest(environmentPreferences));
  const stopWatchingPreferences = watchBackgroundActivityRequests(environmentPreferences, () => {
    for (const win of [...getMainApplicationWindows(), ...listTaskWindows()]) {
      if (!win.isDestroyed()) win.webContents.send(PlatformChannels.BackgroundActivityRequestChanged);
    }
  });
  app.once("will-quit", stopWatchingPreferences);
  registerDesktopSafeModeIpc(ipcMain);
  registerSandboxCertificateAuthorityIpc(ipcMain);
  startCronScheduler = () => {
    try {
      logger.info("[cron-scheduler] automations exist and storage is ready: starting the scheduler");
      cronScheduler = spawnCronScheduler({
        logger,
        resolveDispatchHost: resolveCronDispatchHost,
        readUserActivity: readLocalIdleTaskSignals,
        onUpcomingRuns: (runs) => wakeScheduler.setUpcomingRuns(runs),
        onCatchUpStarted: (run) => showCatchUpRunNotification(run, logger),
        // keep-awake Changed to pure setup drive; counting reports are retained for subsequent diagnosis/Use of quota, no longer connected blocker.
      });
    } catch (error) {
      logger.error("[cron-scheduler] failed to spawn scheduler process:", error);
    }
  };
  onLocalDatabaseStartupReady(() => cronSchedulerStartGate.storageReady());

  if (!loadedBootstrapLocale) {
    currentApplicationLocale = resolveSystemApplicationLocale();
  }
  // Services ▸ Send Files / Send Text to Orvlet, only while the user turned them on (specs/dock-file-drop.md).
  // Publish the boolean latch before window creation so cold-start open-file handling never waits,
  // and defer filesystem workflow synchronization until after the primary window is created.
  const shouldSyncSendToOrvletServices = bootstrapSettings?.sendToOrvletServices === true || app.isPackaged;
  sendToOrvletServicesSetting.set(bootstrapSettings?.sendToOrvletServices === true);
  try {
    await applyDesktopChromiumNetworkPolicies(session, bootstrapSettings ?? {}, logger);
  } catch (error) {
    logger.warn("[desktop-network] Chromium network policy bootstrap failed:", error);
  }

  logger.info("[startup-timing] main:network-policies");

  rebuildMenu();
  installDesktopWindowFeatures(bootstrapSettings?.desktopTaskWindows ?? []);
  pendingMainWindowRestore = recoverMainWindowDescriptors(bootstrapSettings?.desktopMainWindows ?? []);
  mainWindowTracker = createMainWindowTracker({
    initial: pendingMainWindowRestore,
    persist: async (descriptors) => {
      await mainSettingService.update({ desktopMainWindows: descriptors });
    },
    isQuitting: () => forceQuitRef.current,
    onError: (error) => logger.warn("[desktop-windows] saving New Windows failed", error),
  });
  // Dock menu, menu bar extra, drag-out, Open at login and notification action results
  // (specs/native-desktop-edges.md).
  const startMeetingTranscriptFromMenu = () => {
    void primaryWindowCoordinator
      .ensurePrimaryWindow("menu-bar-meeting-transcript")
      .then(async () => {
        const windows = getMainApplicationWindows().filter((window) => !window.isDestroyed());
        const focused = BrowserWindow.getFocusedWindow();
        const target = windows.find((window) => window === focused) ?? windows[0];
        if (!target) return;
        // The consent confirmation belongs to the person, not to a stored preference. TCC and the
        // voice helper's own microphone check still run in Main when the renderer starts capture.
        const answer = await dialog.showMessageBox(target, {
          type: "question",
          buttons: ["Start transcript", "Cancel"],
          defaultId: 0,
          cancelId: 1,
          message: "Start a meeting transcript?",
          detail: "Only record when participants have been informed and any required consent has been obtained. The microphone and, if chosen, this Mac's audio are transcribed locally; audio is discarded after transcription.",
          checkboxLabel: "Include this Mac's audio",
          checkboxChecked: true,
        });
        if (answer.response !== 0) return;
        focusTaskNotificationWindow(target);
        meetingTranscriptWindow = target;
        target.webContents.send(PlatformChannels.MeetingTranscriptCommand, {
          action: "start",
          includeSystemAudio: answer.checkboxChecked,
        });
        logger.info("[meeting-transcript] menu start confirmed");
      })
      .catch((error: unknown) => logger.warn("[meeting-transcript] menu start failed", error));
  };
  const stopMeetingTranscriptFromMenu = () => {
    // Stop the window whose confirmation started the lease; the focused window may be another one.
    const owner = meetingTranscriptWindow && !meetingTranscriptWindow.isDestroyed() ? meetingTranscriptWindow : null;
    const windows = getMainApplicationWindows().filter((window) => !window.isDestroyed());
    const focused = BrowserWindow.getFocusedWindow();
    const target = owner ?? windows.find((window) => window === focused) ?? windows[0];
    if (!target) {
      void meetingsCapture?.ownerGone();
      return;
    }
    target.webContents.send(PlatformChannels.MeetingTranscriptCommand, { action: "stop" });
    logger.info("[meeting-transcript] menu stop requested");
  };
  nativeEdges = installDesktopNativeEdges({
    logger,
    getLocale: () => currentApplicationLocale,
    newTask: () => {
      void primaryWindowCoordinator
        .ensurePrimaryWindow("task-menu-new-task")
        .then(() => {
          const target =
            withoutFloatingPreview(BrowserWindow.getFocusedWindow()) ?? getMainApplicationWindows()[0];
          if (!target) return;
          focusTaskNotificationWindow(target);
          return executeDesktopCommandForApp(DesktopCommandIds.NewTask, target);
        })
        .catch((error: unknown) => logger.warn("[task-menu] New Task failed", error));
    },
    showApp: () => {
      showCurrentWindowFromDock(primaryWindowCoordinator);
      // Open Orvlet while locked keeps windows hidden and asks for Touch ID.
      if (isDesktopAppLocked()) desktopAppLock?.requestUnlock();
    },
    quit: () => {
      markExplicitQuit("menu-bar-quit");
      app.quit();
    },
    appIconPath: iconPath,
    isAppLocked: isDesktopAppLocked,
    listMainWindows: getMainApplicationWindows,
    // macOS widgets (specs/macos-widgets.md): only a build with an app group writes the snapshot.
    ...(widgetSnapshotWriter
      ? {
          onTaskSummaryChanged: (summary, locked, limits) =>
            widgetSnapshotWriter?.update({ summary, locked, limits }),
        }
      : {}),
    ...(orvletEngine ? { engine: orvletEngine } : {}),
    // Quick Entry… in the menu bar extra while Quick Entry is on (specs/desktop-windows.md, section 3).
    quickEntry: {
      enabled: () => quickEntrySettings.enabled,
      show: () => quickEntry?.show(),
    },
    // Row 2524: the menu bar's meeting transcript switch.
    meetingTranscript: {
      active: () => meetingsCapture?.isActive() === true,
      start: startMeetingTranscriptFromMenu,
      stop: stopMeetingTranscriptFromMenu,
    },
    // Engine Monitor… and Local Models Settings… in the menu bar extra (specs/orvlet-engine.md).
    openSettingsSection: (section) => {
      void primaryWindowCoordinator
        .ensurePrimaryWindow("menu-bar-engine-settings")
        .then(() => {
          const windows = getMainApplicationWindows().filter((window) => !window.isDestroyed());
          const focused = BrowserWindow.getFocusedWindow();
          const target = windows.find((window) => window === focused) ?? windows[0];
          if (!target) return;
          focusTaskNotificationWindow(target);
          target.webContents.send(PlatformChannels.OpenSettingsSection, section);
        })
        .catch((error: unknown) => logger.warn("[menu-bar] opening engine settings failed", error));
    },
  });
  nativeEdges.setMenuBarExtraEnabled(bootstrapSettings?.showInMenuBar === true);
  // Saved peer environments with ordered routes; nothing connects until one is saved (specs/peer-environments.md).
  peerEnvironments = installPeerEnvironments({ logger, listMainWindows: getMainApplicationWindows });
  // Read-only task links, created only from a task menu on this Mac (specs/task-share-read-only-link-row3152.md).
  taskShare = installTaskShare({ logger, listMainWindows: getMainApplicationWindows });
  // Remote control from a phone or another browser, off by default (specs/remote-control.md).
  remoteControl = installRemoteControl({
    remoteMcpMilestones: {
      available: () => windowHostProcessMap.size > 0,
      source: createRemoteMcpMilestoneSource(
        () => windowMilestoneRoutes(getMainApplicationWindows(), windowHostProcessMap, windowWorkspaceMap),
        () => new MessageChannelMain(),
      ),
    },
    logger,
    verifySettingsPairing: async () => {
      const { approved, method, hardwareProof } = await macOwnerVerification.verify("create an Orvlet remote pairing code");
      logger.info("[remote-pairing-verification] finished", { approved, method, hardwareProof });
      return approved;
    },
    listMainWindows: getMainApplicationWindows,
    linksEnabled: () => peerEnvironments?.service.linksEnabled() === true,
    readSettings: () => mainSettingService.get(),
    settings: {
      read: async () => (await mainSettingService.get()) as unknown as Record<string, unknown>,
      update: (patch) => mainSettingService.update(patch as never),
      lockedKeys: async () => (await loadManagedPolicySettings()).managedKeys,
    },
    logDir: () => getLogDir(),
    transcribers: () => phoneDictationTranscribers,
    deviceScreens: () => phoneDeviceScreens,
    browserPreview: () => ({
      list: () => browserGuestManager.listPhonePreviewTabs(),
      capture: (tabId, ownerKey) => browserGuestManager.capturePhonePreviewTab(tabId, ownerKey),
    }),
    ...(peerEnvironments ? { peer: peerEnvironments.hostHooks(), peerHosts: peerEnvironments.phoneHosts() } : {}),
    // The remote MCP endpoint reaches the MCP bridge installed just below (row 3060).
    remoteMcpBridge: () => (mcpBridge ? (method, params, client, signal, options) => mcpBridge!.handleRemote(method, params, client, signal, options) : null),
    onListenerState: (running) => {
      remoteControlListening = running;
      reconcileKeepAwakeBlocker();
    },
  });
  // Orvlet as an MCP server for other apps on this Mac, off by default (specs/mcp-server-mode.md).
  mcpBridge = installMcpBridge({ logger, listMainWindows: getMainApplicationWindows, previewHtml: (input) => visualReplyPreviewService ? visualReplyPreviewService.preview(input) : Promise.reject(new Error("HTML preview sandbox is unavailable.")), remotePairing: (scopes) => remoteControl?.startPairing(scopes) ?? Promise.reject(new Error("Remote control is not available.")) });
  // Settings → About → Command line: the `orvlet` launcher in a PATH folder, installed after a confirmation (specs/project-theme-cli.md).
  installCliLink({ logger });
  // Local MCP server discovery with Bonjour, only when the user searches (specs/bonjour-mcp-discovery.md).
  mcpBonjourBrowser = new McpBonjourBrowser({ logger });
  ipcMain.handle(PlatformChannels.McpDiscoveryBrowse, () => mcpBonjourBrowser?.browse() ?? null);
  // Servers shipped inside the app are listed only; the user saves one from Settings → MCP (specs/media-edit-mcp.md).
  ipcMain.handle(PlatformChannels.McpBundledServers, () =>
    listBundledMcpServers({
      resourcesDir: app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "resources"),
      execPath: process.execPath,
      fileExists: (path) => access(path, fsConstants.R_OK).then(() => true, () => false),
    }),
  );
  // Peer discovery is explicit and offline-mode gated; it does not contact discovered devices.
  orvletEngineClusterDiscovery = new OrvletEngineClusterDiscovery();
  ipcMain.handle(PlatformChannels.OrvletEngineClusterDiscoveryBrowse, () => {
    if (offlineModeState.isOffline()) {
      return orvletEngineClusterDiscoveryUnavailableResult("Peer discovery is disabled while Work offline is on.");
    }
    return orvletEngineClusterDiscovery?.browse() ?? orvletEngineClusterDiscoveryUnavailableResult("Peer discovery is not available.");
  });
  // Local inference endpoint discovery (specs/ollama-endpoint-pools.md): explicit, bounded, offline-gated.
  localInferenceEndpointDiscovery = new LocalInferenceEndpointDiscovery();
  ipcMain.handle(PlatformChannels.LocalInferenceDiscoveryBrowse, () => {
    if (offlineModeState.isOffline()) {
      return localInferenceDiscoveryUnavailableResult("Endpoint discovery is disabled while Work offline is on.");
    }
    return localInferenceEndpointDiscovery?.browse() ?? localInferenceDiscoveryUnavailableResult("Endpoint discovery is not available.");
  });
  // Programs the user added in Settings → Sidecars; none by default (specs/sidecars.md).
  sidecars = installSidecars({ logger, listMainWindows: getMainApplicationWindows });
  // Ring groups: explicit setup in Settings; no rank starts until Start (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md).
  mlxRing = installMlxRing({
    logger,
    listMainWindows: getMainApplicationWindows,
    executablePath:
      process.platform === "darwin"
        ? app.isPackaged
          ? join(process.resourcesPath, "orvlet-engine", "orvlet-engine")
          : join(app.getAppPath(), "resources", "orvlet-engine", "orvlet-engine")
        : null,
    isOffline: () => offlineModeState.isOffline(),
  });
  // MCP tools through the Engine API: asked by named keys, approved in a window (specs/engine-api-mcp-tools.md).
  if (orvletEngine && orvletEngineApiKeys) {
    installOrvletEngineApiTools({
      logger,
      engine: orvletEngine,
      keys: orvletEngineApiKeys,
      listMainWindows: getMainApplicationWindows,
      isAppLocked: isDesktopAppLocked,
    });
    // Videos on the engine port, made by the key's project's media jobs (row 1630).
    installOrvletEngineApiVideos({ logger, engine: orvletEngine, keys: orvletEngineApiKeys, listMainWindows: getMainApplicationWindows });
  }
  // Live session sharing with one guest, started only by /collab (specs/collab.md).
  collab = installCollab({ logger, listMainWindows: getMainApplicationWindows });
  // Member-scoped shared projects, started only from "Share this project…" (specs/project-share-members-row1478.md).
  projectShare = installProjectShare({ logger, listMainWindows: getMainApplicationWindows });
  // Guardian links and lessons on the user's network, started only from their dialogs (specs/lan-member-relay.md).
  lanRelay = installLanRelay({ logger, listMainWindows: getMainApplicationWindows });
  // Approved remote media goes through the URL guard (specs/media-url-fetch-guard.md).
  installMediaFetch();
  // Link preview cards, off by default (specs/link-previews.md).
  linkPreviews = installLinkPreviews({
    initialSettings: bootstrapSettings,
    notifySettingsChanged: () => {
      for (const win of [...getMainApplicationWindows(), ...listTaskWindows()]) {
        if (!win.isDestroyed()) win.webContents.send(PlatformChannels.SettingsChanged);
      }
    },
  });
  // Telegram, Slack and Discord bots of the user's own, off by default (specs/messaging-channels.md).
  messagingChannels = installMessagingChannels({
    logger,
    listMainWindows: getMainApplicationWindows,
    // Watched Slack channel posts start saved automations through the scheduler only
    // (specs/automation-mail-slack-triggers-v153-row-1406.md); a post before it runs is dropped.
    onSlackChannelPost: (post) => cronScheduler?.notifySlackChannelMessage(post),
  });
  // Shortcuts actions and the opt-in Spotlight index (specs/shortcuts-and-spotlight.md).
  const bridgeForShortcuts = mcpBridge;
  const shortcutsAndSpotlight = installShortcutsAndSpotlight({
    logger,
    bridge: bridgeForShortcuts,
    listMainWindows: getMainApplicationWindows,
    readyWindowIds: () => bridgeForShortcuts.relay.windows(),
    ensureWindow: () => {
      void primaryWindowCoordinator.ensurePrimaryWindow("shortcut");
    },
    openTask: openTaskInMainWindow,
    openQuickEntry: () => {
      if (runtimeBackgroundAcceptance || isDesktopAppLocked() || !quickEntrySettings.enabled || !quickEntry) return false;
      quickEntry.show();
      return true;
    },
  });
  setShortcutUrlHandler((url) => shortcutsAndSpotlight.handleUrl(url));
  const openSourceLicenses = createOpenSourceLicenses(() =>
    resolveThirdPartyNoticesPath({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, mainDirectory: import.meta.dirname }),
  );
  // Open source licences: the notices bundled with the app, read locally (specs/open-source-licenses.md).
  ipcMain.handle(PlatformChannels.OpenSourceLicensesList, () => openSourceLicenses.list());
  ipcMain.handle(PlatformChannels.OpenSourceLicenseDetail, (_event, id: unknown) =>
    typeof id === "string" && id.length <= 400 ? openSourceLicenses.detail(id) : null,
  );
  // What's new: version, build and the bundled release notes; no network (specs/whats-new.md).
  ipcMain.handle(PlatformChannels.WhatsNewGet, async () => {
    // The build metadata names the Orvlet version; an unpackaged run's app.getVersion() is
    // Electron's own version, because packages/desktop/package.json has none.
    const buildMetadata = readBuildMetadata();
    const snapshot = createAboutSnapshot({
      appVersion: resolveInstalledAppVersion(app.getVersion(), buildMetadata),
      buildMetadata,
    });
    return readWhatsNew(
      {
        version: snapshot.appVersion,
        commit: snapshot.buildCommitId,
        buildTime: snapshot.buildTime,
        electronVersion: snapshot.electronVersion,
        chromiumVersion: snapshot.chromiumVersion,
        nodeVersion: snapshot.nodeVersion,
      },
      resolveReleaseNotesPath({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        mainDirectory: import.meta.dirname,
      }),
    );
  });

  // Manual updates (specs/manual-in-app-updates.md): one check or download per click; never installs.
  const desktopUpdates = createDesktopUpdates({
    currentVersion: () => resolveInstalledAppVersion(app.getVersion()),
    // Node's global fetch (undici), never Electron's net.fetch: release requests must not share the
    // browser session's cookies or proxy credentials, and `redirect: "manual"` must return the real
    // 3xx status and Location header for the trusted-redirect check.
    fetch: (url, init) => globalThis.fetch(url, init),
    downloadsDirectory: () => app.getPath("downloads"),
    openCopyDirectory: () => join(app.getPath("userData"), "update-open"),
    // A packaged app trusts only the key built into it (or, in a test build, a loopback test feed).
    allowOverrides: !app.isPackaged,
    resolveConfig: () => resolveDesktopReleaseFeedConfig({ isPackaged: app.isPackaged, env: process.env }),
    // The administrator may lock update checks off or point them at an https mirror of the signed
    // feed (specs/managed-policy.md, row 3126); only the managed-settings file counts, never setting.json.
    managed: async () => {
      const managed = await mainSettingService.getManagedSettings();
      return {
        checkOff: managed.automaticUpdateCheckEnabled === false,
        ...(typeof managed.updateFeedUrl === "string" ? { mirrorUrl: managed.updateFeedUrl } : {}),
      };
    },
    logger,
  });
  ipcMain.handle(PlatformChannels.UpdatesCheck, (_event, input: unknown) =>
    desktopUpdates.check(updateFeedChannelSchema.parse(input)),
  );
  // Automatic check (specs/manual-in-app-updates.md, "Automatic check"): on by default with an off switch,
  // suppressed by Work offline, never retried before its next scheduled time, never downloads or installs.
  const automaticUpdateCheck = createAutomaticUpdateCheck({
    check: async () => {
      const settings = await mainSettingService.get();
      return desktopUpdates.check(settings.updateChannel ?? "stable");
    },
    // Fail closed (specs/standalone-desktop.md, "Network policy"): an unreadable setting.json never turns it on.
    // The file status is read once per scheduled time, before the switch.
    ...automaticUpdateSwitchDeps(mainSettingService),
    offline: () => currentOfflineModeState()?.isOffline() === true,
    onAvailable: (notice) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send(PlatformChannels.UpdatesAvailable, notice);
      }
    },
    logger,
    ...(process.env.ORVLET_TEST_AUTOMATIC_UPDATE_FIRST_DELAY_MS && !app.isPackaged
      ? { firstDelayMs: Math.max(0, Number(process.env.ORVLET_TEST_AUTOMATIC_UPDATE_FIRST_DELAY_MS) || 0), intervalMs: Math.max(1_000, Number(process.env.ORVLET_TEST_AUTOMATIC_UPDATE_INTERVAL_MS) || 86_400_000) }
      : {}),
  });
  ipcMain.handle(PlatformChannels.UpdatesDismiss, (_event, version: unknown) => {
    if (typeof version === "string" && version.length <= 64) automaticUpdateCheck.dismiss(version);
  });
  app.once("before-quit", () => automaticUpdateCheck.stop());
  // Waking the Mac for scheduled tasks: the state and the user's "Schedule wake now" click.
  // Waking uses pmset, which exists only on macOS; elsewhere every call reports "unsupported".
  const unsupportedWakeState = { supported: false, upcomingRuns: [], scheduledWakes: [] };
  ipcMain.handle(PlatformChannels.WakeSchedulerGetState, () =>
    process.platform === "darwin" ? wakeScheduler.state() : unsupportedWakeState,
  );
  // Only these two user clicks ever show the administrator dialog.
  ipcMain.handle(PlatformChannels.WakeSchedulerScheduleNow, () =>
    process.platform === "darwin" ? wakeScheduler.scheduleWakes() : unsupportedWakeState,
  );
  ipcMain.handle(PlatformChannels.WakeSchedulerRemove, () =>
    process.platform === "darwin" ? wakeScheduler.removeWakes() : unsupportedWakeState,
  );
  // The opt-in Office pane uses the existing confirmed window relay; Main owns no task state.
  officeAddin = new OfficeAddinMainV153Row761({
    userDataDirectory: app.getPath("userData"), homeDirectory: app.getPath("home"),
    assetDirectory: app.isPackaged
      ? join(process.resourcesPath, "office-addin-v153-row761")
      : join(import.meta.dirname, "../../resources/office-addin-v153-row761"),
    listInstalledApps: () => listInstalledOfficeApps(), bridge: bridgeForShortcuts,
    openTask: (windowId, taskId) => {
      const target = getMainApplicationWindows().find((win) => win.id === windowId && isMainCommandCandidate(win));
      if (!target || target.webContents.isDestroyed()) return false;
      if (!runtimeBackgroundAcceptance) {
        if (target.isMinimized()) target.restore();
        target.show();
        target.focus();
      }
      target.webContents.send(PlatformChannels.TaskNotificationClick, taskId);
      return true;
    }, logger,
  });
  ipcMain.handle(PlatformChannels.OfficeAddinSetup, () => officeAddin?.setup() ??
    { ok: false, problem: "Office add-in setup is not available. Reopen Orvlet." });
  // Tracked-revision DOCX export (specs/docx-tracked-revisions-row1480.md): the shared schema in
  // the writer refuses invalid input before any bytes are written; failures answer as a problem.
  ipcMain.handle(PlatformChannels.OfficeTrackedRevisionExport, (_event, payload: unknown) => {
    const request = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
    if (!officeAddin) return { ok: false, problem: "Document export is not available. Reopen Orvlet." };
    return officeAddin.exportTrackedRevisionDocx(
      request["input"] as Parameters<typeof officeAddin.exportTrackedRevisionDocx>[0],
      typeof request["fileName"] === "string" ? request["fileName"] : "",
    );
  });
  // Office handoff (specs/office-document-bridge.md): open a local document in an installed Office app.
  ipcMain.handle(PlatformChannels.OfficeAppsInstalled, () => listInstalledOfficeApps());
  ipcMain.handle(PlatformChannels.OfficeOpenDocument, (_event, payload: unknown) => {
    const request = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
    return openInOfficeApp({ path: request["path"], appId: request["appId"] });
  });
  // Dock icon choice: pick an image, validated and copied into the data folder.
  ipcMain.handle(PlatformChannels.DockIconChooseCustom, async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options = {
      title: "Choose a Dock icon image",
      properties: ["openFile" as const],
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "icns"] }],
    };
    const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    const sourcePath = picked.canceled ? undefined : picked.filePaths[0];
    if (!sourcePath) return { ok: false, problem: "cancelled" };
    const result = await storeCustomDockIcon({
      sourcePath,
      userDataDir: app.getPath("userData"),
      electron: { createFromBuffer: (buffer) => nativeImage.createFromBuffer(buffer) },
    });
    if (result.ok && dockIconStyle === "custom") applyCurrentDockIcon();
    return result;
  });
  ipcMain.handle(PlatformChannels.UpdatesDownload, (_event, input: unknown) =>
    desktopUpdates.download(updateFeedChannelSchema.parse(input)),
  );
  // Show in Finder and Open disk image hash the saved file again first: a file changed after the
  // download is never shown or opened (specs/manual-in-app-updates.md).
  ipcMain.handle(PlatformChannels.UpdatesReveal, async (): Promise<UpdateFileActionResult> => {
    const saved = await desktopUpdates.verifiedDownload();
    if (!saved.ok) return saved;
    shell.showItemInFolder(saved.path);
    return { ok: true };
  });
  ipcMain.handle(PlatformChannels.UpdatesOpen, async (): Promise<UpdateFileActionResult> => {
    // Opens a private copy made from the verified bytes, never the user's file by path.
    const saved = await desktopUpdates.openableDownload();
    if (!saved.ok) return saved;
    const problem = await openDesktopPath(saved.path);
    if (problem) {
      logger.warn(`[updates] opening the download failed: ${problem}`);
      return { ok: false, problem: `The disk image could not be opened: ${problem}` };
    }
    return { ok: true };
  });

  // Install & Restart (specs/manual-in-app-updates.md): one click on a verified download. The app is replaced
  // only from the private verified copy; the result is stored before the restart and reported once by the new process.
  const installResultStore = createInstallResultStore(join(app.getPath("userData"), "update-install-result.json"));
  let installRunning = false;
  ipcMain.handle(PlatformChannels.UpdatesInstallResult, () => installResultStore.consume());
  ipcMain.handle(PlatformChannels.UpdatesInstall, async (event) => {
    if (process.platform !== "darwin") return { ok: false, problem: "Install & Restart is available on macOS. Open the disk image instead." };
    if (installRunning) return { ok: false, problem: "An update is already being installed." };
    // A packaged app replaces its own bundle (…/Orvlet.app); an unpackaged run may name a bundle only for acceptance tests.
    const targetApp = app.isPackaged
      ? dirname(dirname(dirname(process.execPath)))
      : process.env.ORVLET_UPDATE_INSTALL_TARGET_APP?.trim() || "";
    if (!targetApp || !targetApp.endsWith(".app")) {
      return { ok: false, problem: "Install & Restart is available in the installed app. Open the disk image instead." };
    }
    const saved = await desktopUpdates.openableDownload();
    if (!saved.ok) return saved;
    const toVersion = desktopUpdates.downloadedVersion() ?? "";
    installRunning = true;
    const sender = event.sender;
    void runInstall({
      imagePath: saved.path,
      targetApp,
      workDirectory: join(app.getPath("userData"), "update-install"),
      fromVersion: resolveInstalledAppVersion(app.getVersion()),
      toVersion,
      store: installResultStore,
      publish: (journey) => {
        if (!sender.isDestroyed()) sender.send(PlatformChannels.UpdatesInstallProgress, journey);
      },
      ports: {
        run: (file, args) =>
          new Promise((resolve) => {
            execFile(file, args, { maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) =>
              resolve({ code: error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1) : 0, stdout, stderr }),
            );
          }),
        relaunch: async () => {
          // Give the installer window a moment to show the last step before the process goes away.
          await new Promise((resolve) => setTimeout(resolve, 800));
          // The new process inherits this one's working directory; one inside the replaced (soon removed) bundle would make
          // process.cwd() fail there, so leave it first.
          process.chdir(app.getPath("userData"));
          app.relaunch();
          app.exit(0);
        },
        now: () => new Date(),
      },
    })
      .then((result) => logger.info(`[updates] install ${result.status}${result.status === "failed" ? ` at ${result.step}: ${result.cause}` : ""}`))
      .finally(() => {
        installRunning = false;
      });
    return { ok: true };
  });

  registerFontLibraryIpc((window) => isHostOwningWebContents(window.webContents.id) || isTaskWindow(window));
  registerPlatformIpcHandlers({
    logger,
    runLmStudioCliLoad: (request, signal) =>
      loadLmStudioCliModel(request, { homeDirectory: app.getPath("home"), environment: process.env, signal }),
    // CDP-on-guest pivot: renderer `<webview>` dom-ready Reported guest webContentsId → attach.
    attachBrowserGuest: (key, webContentsId, options) => {
      const result = browserGuestManager.attachGuest(key, webContentsId, options);
      if (result.ok && options?.windowId !== undefined) {
        embeddedBrowserDialogController.bindGuest(key, webContentsId, options.windowId);
      }
      return result;
    },
    updateBrowserGuestViewport: (tabId, viewport, windowId, desktopZoomFactor) =>
      browserGuestManager.updateViewportFromRenderer(tabId, viewport, windowId, desktopZoomFactor),
    reportBrowserScreenshotSurfaceReady: (windowId, senderWebContentsId, payload) => {
      logger.debug("[browser-screenshot-surface] renderer ready", {
        windowId,
        senderWebContentsId,
        requestId: payload.requestId,
        tabId: payload.tabId,
        webContentsId: payload.webContentsId,
        viewport: payload.viewport,
        surfaceScale: payload.surfaceScale,
      });
      browserScreenshotSurfaceCoordinator.handleReady({
        windowId,
        senderWebContentsId,
        payload,
      });
    },
    browserViewResidencyHandlers: {
      revealBrowserVerification: (payload) => browserGuestManager.revealVerificationFromRenderer(payload),
      detachBrowserGuest: (key, webContentsId, windowId) =>
        browserGuestManager.detachGuestBeforeReplacement(key, webContentsId, windowId),
      closeBrowserTab: (payload) => {
        browserPictureInPicture?.closeForTab(payload.tabId, payload.windowId);
        return browserGuestManager.closeTabFromRenderer(payload);
      },
      reportBrowserTabResidency: (payload) => browserGuestManager.reportResidency(payload),
      acknowledgeBrowserTabSuspend: (payload) => browserGuestManager.acknowledgeSuspend(payload),
      ensureBrowserTabResident: (payload) =>
        browserGuestManager.ensureResidentFromRenderer(payload),
      // Recovered shells carry the profile Main decides, as a new tab's ready event does.
      restoreBrowserTabs: async (payload) =>
        (await browserGuestManager.restoreTabs(payload)).map((shell) => ({
          ...shell,
          partition: browserTabPartition(shell.tabId, shell),
        })),
      setBrowserTabColorScheme: (payload) =>
        browserGuestManager.setColorSchemeFromRenderer(payload.tabId, payload.scheme, payload.windowId),
      setBrowserTabHumanPicking: (payload) =>
        browserGuestManager.setHumanPickingFromRenderer(payload.tabId, payload.picking, payload.windowId),
      toggleBrowserPictureInPicture: (payload) =>
        browserPictureInPicture?.toggle(payload) ?? "unavailable",
    },
    applyApplicationLocale: async (locale) => {
      currentApplicationLocale = locale;
      rebuildMenu();
      for (const win of [...getMainApplicationWindows(), ...listTaskWindows()]) {
        if (!win.isDestroyed()) {
          win.webContents.send(PlatformChannels.ApplicationLocaleChanged, currentApplicationLocale);
        }
      }
      installFinderOpenFolderWorkflow({
        platform: process.platform,
        locale: currentApplicationLocale,
        homeDir: app.getPath("home"),
        logger,
      });
      nativeEdges?.refreshMenus();
    },
    focusWorkspaceInExistingWindow: (path, extra) =>
      focusWorkspaceInExistingWindow(path, windowWorkspaceMap, extra),
    windowWorkspaceMap,
    windowUnreadCountMap,
    resolveSystemLocale: resolveSystemApplicationLocale,
    executeDesktopCommand: executeDesktopCommandForApp,
    syncTaskRealtimeWorkspaceKeys: (windowId, workspaceKeys) => {
      const hostId = windowTaskRealtimeHostIdMap.get(windowId);
      if (hostId) {
        taskRealtimeBus.updateHostWorkspaceKeys(hostId, workspaceKeys);
      }
    },
    getDesktopSessionActivity: () => ({
      runningAgentSessionCount: getRunningAgentSessionCount(),
    }),
    syncAppSettings: syncImmediateAppSettings,
    setShortcutRecordingActive,
    completeSelectedTextAiAction: (completion, senderWebContentsId) => {
      selectedTextAi?.complete(completion, senderWebContentsId);
    },
  });

  if (process.platform === "darwin") powerMonitor.on("lock-screen", () => macOwnerVerification.cancel());
  registerDesktopHaptics(mayPromptForDesktopOwner);
  registerDesktopPrintDocumentIpcHandler(logger);
  const representedFilenameController = createRepresentedFilenameController();
  app.on("browser-window-created", (_event, window) => {
    const windowId = window.id;
    window.once("closed", () => representedFilenameController.forgetWindow(windowId));
  });
  ipcMain.handle(PlatformChannels.SetWindowRepresentedFilename, async (event, filePath: unknown) => {
    if (event.sender.isDestroyed()) return;
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (
      !senderWindow ||
      senderWindow.isDestroyed() ||
      senderWindow.webContents !== event.sender ||
      !isHostOwningWebContents(event.sender.id) ||
      !getMainApplicationWindows().includes(senderWindow)
    ) {
      return;
    }
    await representedFilenameController.setForWindow(senderWindow, filePath);
  });
  const macQuickLookBridge = createMacQuickLookBridge({
    helperPath: desktopMacHelperPath("mac-kit", "orvlet-mac-kit"),
  });
  ipcMain.handle(PlatformChannels.GetLocalQuickLookThumbnail, async (event, payload: unknown) => {
    if (event.sender.isDestroyed()) {
      return { ok: false, error: "Window unavailable." };
    }
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (!senderWindow || senderWindow.isDestroyed()) {
      return { ok: false, error: "Window unavailable." };
    }
    return requestLocalQuickLookThumbnail(macQuickLookBridge, payload);
  });
  registerHighRiskApprovalVerificationIpc(logger, macOwnerVerification, mayPromptForDesktopOwner);
  registerRemoteIpcHandlers({
    logger,
    createRemoteWorkspaceSession: remoteSessionManager.createRemoteWorkspaceSession,
    disposeRemoteWorkspaceSession: remoteSessionManager.disposeRemoteWorkspaceSession,
    cancelPendingRemoteWorkspaceSessionsForWindow:
      remoteSessionManager.cancelPendingRemoteWorkspaceSessionsForWindow,
    bindRemoteWorkspaceSessionContext: remoteSessionManager.bindRemoteWorkspaceSessionContext,
    confirmRendererAttachmentReady: remoteSessionManager.confirmRendererAttachmentReady,
    isDockerDaemonAvailable,
    listAvailableWSLDistros,
    listAvailableDockerContainers,
    listSSHConfigAliases,
    resolveSshHostCommand,
  });

  // Hosts inherit ORVLET_FOUNDATION_MODELS_STATE_FILE immediately and read the live loopback
  // endpoint/token once the helper reports readiness, so window creation never stalls on it
  // (specs/foundation-models-supervision.md, "Port and endpoint").
  logger.info("[startup] Create the main window");
  await primaryWindowCoordinator.ensurePrimaryWindow("app-ready");
  logger.info("[startup-timing] main:window-created");
  restorePreviousMainWindows();
  // Non-window-blocking background supervision, cleanup, and OS workflow updates run after the
  // primary window and its Local Host have been started (specs/standalone-desktop.md, "Startup").
  foundationModelsBridgeStart = (
    foundationModelsPlan && !foundationModelsAbortController.signal.aborted
      ? startFoundationModelsBridge({
          plan: foundationModelsPlan,
          env: process.env,
          signal: foundationModelsAbortController.signal,
          logger: foundationModelsLogger,
        })
      : Promise.resolve(null)
  ).catch((error) => {
    logger.warn(
      `[foundation-models] bridge supervision failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  });
  void browserTaskProfiles.removeReleasedAtStartup().catch((error: unknown) => {
    logger.warn("[browser-profiles] removing released task profiles failed", error);
  });
  void browserExtensions.initialize().catch(() => {
    logger.warn("[browser-extensions] could not load the saved extensions");
  });
  void managedEngineManager?.start().catch((error: unknown) => {
    logger.warn("[managed-engines] removing incomplete builds failed:", error);
  });
  void accelerationComponentManager?.start().catch((error: unknown) => {
    logger.warn("[acceleration-components] loading persisted state failed:", error);
  });
  orvletModelUpgrades?.scheduleFirstRun();
  void officeAddin?.initialize();
  automaticUpdateCheck.start();
  refreshLowPowerMode();
  setInterval(refreshLowPowerMode, 60_000).unref();
  if (process.platform === "darwin") {
    // The previous install set the old bundle aside; this process, running from the new one, removes it.
    const installedApp = app.isPackaged ? dirname(dirname(dirname(process.execPath))) : process.env.ORVLET_UPDATE_INSTALL_TARGET_APP?.trim() || "";
    if (installedApp.endsWith(".app")) void removeSupersededApp(installedApp);
  }
  if (process.platform === "darwin") {
    selectedTextAi = createSelectedTextAiMain({
      platform: process.platform,
      tempDir: app.getPath("temp"),
      userDataDir: app.getPath("userData"),
      homeDir: app.getPath("home"),
      execPath: process.execPath,
      uid: process.getuid?.() ?? -1,
      isPackaged: app.isPackaged,
      backgroundAcceptance: runtimeBackgroundAcceptance,
      resolveTargetWindow: selectedTextAiTargetWindow,
      isHostOwner: isHostOwningWebContents,
      // Replace selection only while the reviewed selection is current (Computer Use helper, read only).
      readFocusedSelection: async (target) =>
        computerUseStart
          ? (await computerUseStart).readFocusedSelection(target)
          : { kind: "unavailable", reason: "helper_unavailable" },
      logger: {
        info: (message, details) => logger.info(message, details ?? {}),
        warn: (message, details) => logger.warn(message, details ?? {}),
      },
    });
    const startedSelectedTextAi = selectedTextAi;
    void startedSelectedTextAi.start().catch((error: unknown) =>
      logger.warn("[selected-text-ai] the private Services socket did not start", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    void startedSelectedTextAi.applySettings(bootstrapSettings ?? {}).catch((error: unknown) =>
      logger.warn("[selected-text-ai] applying settings failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  // Decoding the Dock icon and synchronizing OS Finder/Services workflows are not needed for the
  // first frame, so they run on the next macrotask after the window and Local Host have started.
  setTimeout(() => {
    applyCurrentDockIcon();
    installFinderOpenFolderWorkflow({
      platform: process.platform,
      locale: currentApplicationLocale,
      homeDir: app.getPath("home"),
      logger,
    });
    if (shouldSyncSendToOrvletServices) {
      applySendToOrvletServices(bootstrapSettings?.sendToOrvletServices === true);
    }
    app.clearRecentDocuments();
  }, 0);

  const primaryWindow = getMainApplicationWindows()[0];
  if (primaryWindow) {
  }

  // Inspection after launch CPU The structure is compatible (such as Apple The chip is wrong x64 The version Rosetta translation of work,
  // The after-fate exhaust box suggests installing the original architectural version, not blocking the main interface.
  void maybeWarnArchitectureMismatch({
    locale: currentApplicationLocale,
    logger,
    parentWindow: getMainApplicationWindows()[0] ?? null,
    icon: nativeImage.createFromPath(iconPath),
  }).catch((error) => {
    logger.warn("[architecture] Architecture detection box failed:", error);
  });

  const protocolUrl = extractDeepLinkUrlFromArgs(process.argv);
  if (protocolUrl && startupDeepLinkConsumptionGate.shouldHandleReadyProtocolUrl(protocolUrl)) {
    handleDeepLink(protocolUrl, logger, {
      confirmationCopy: resolveExternalWorkspaceConfirmationCopy(),
      resolveApplicationWindow: () => getMainApplicationWindows()[0] ?? null,
      onShareLink: receiveShareLink,
    });
  }
});

// Confirmed quit chord (specs/desktop-quit-chord.md): Command+Q quits when held 1.2 s or pressed twice within 0.5 s.
const quitChord = createQuitChord({
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  onQuit: () => app.quit(),
  onHint: () => {
    for (const target of getMainApplicationWindows()) {
      if (!target.webContents.isDestroyed()) target.webContents.send(PlatformChannels.QuitChordHint);
    }
  },
});

app.on("browser-window-created", (_, win) => {
  activityTimelineSampler?.sync();
  // Multiple modular main-process subsystems each attach a single `closed` cleanup hook per window.
  win.setMaxListeners(Math.max(win.getMaxListeners(), 32));
  const windowWebContentsId = win.webContents.id;
  if (process.platform === "darwin") {
    win.webContents.on("before-input-event", (event, input) => {
      if (input.key.toLowerCase() !== "q" || !input.meta || input.control || input.alt || input.shift) {
        if (input.type === "keyUp" && input.key.toLowerCase() === "q") quitChord.keyUp();
        return;
      }
      event.preventDefault();
      if (input.type === "keyDown") quitChord.keyDown(input.isAutoRepeat);
      else quitChord.keyUp();
    });
  }
  const windowId = win.id;
  win.on("closed", () => {
    mainWindowFocusHistory.forget(windowId);
    browserPictureInPicture?.closeForOwnerWindow(windowId);
    browserScreenshotSurfaceCoordinator.handleWindowDestroyed(win.id);
    browserGuestManager.closeWindow(win.id);
    windowWorkspaceMap.delete(win.id);
    windowTaskRealtimeHostIdMap.delete(win.id);
    if (windowUnreadCountMap.delete(win.id)) {
      syncApplicationUnreadBadge(windowUnreadCountMap);
    }
    // Electron entered closed in the callback, win.webContents It may have been destroyed.
    // Now here before win.webContents.id, The window will be closed at the end stage "Object has been destroyed".
    // Change to cache when the window is created webContents id, Ensure cleaning OAuth No longer access to destroyed objects.
    clearDeepLinkRoutesForWindow(windowWebContentsId);
    orvletShareLinks.clearWindow(windowWebContentsId);
    // Closing the recording window/When the collapse renderer Not to regain IPC, Starting here webContents The recording system,
    // Preventing the menu accelerator are permanently removed.
    resetShortcutRecordingForWebContents(windowWebContentsId);
    activityTimelineSampler?.sync();
  });
  // Rendering process collapses but the window survives closed It does not trigger, the collapse path is the same owner The reposition
  // (owner It does not match natural cranes and so on).
  win.webContents.on("render-process-gone", () => {
    resetShortcutRecordingForWebContents(windowWebContentsId);
  });
});
app.on("window-all-closed", () => {
  activityTimelineSampler?.sync();
  // macOS keeps the app running when all windows are closed. Linux has no Dock to reopen a window
  // from, so the app quits like other Linux desktop apps.
  if (process.platform !== "darwin") app.quit();
});
app.on("before-quit", (event) => {
  // Cmd+Q / Menu quit does not go through the window close confirmation, so confirm here in before-quit.
  if (!forceQuitRef.current && shouldConfirmAppQuit() && !confirmAppQuit()) {
    event.preventDefault();
    // Explicit quit, such as menu quit: if confirmation is canceled, clear explicitQuit.
    explicitQuitRef.current = false;
    return;
  }

  if (!hasPreparedAppQuit) {
    postSystemEnding("quit");
    localMediaPreviewPathRegistry.clear();
    event.preventDefault();
    void prepareAppQuit("app-before-quit").finally(() => {
      const remainingWindows = getMainApplicationWindows();
      logger.info(
        `[app-quit] preparation finished, resuming quit with windows=${remainingWindows.length}`,
      );
      // When ChromeDriver closes the last renderer and triggers app.quit,
      // the initial before-quit is intercepted while host cleanup proceeds.
      // By the time cleanup completes, the window may still be in the closing state, in which case Electron ignores app.quit.
      // Rather than guessing with timeouts, listen for the actual 'closed' event on remaining windows.
      if (remainingWindows.length === 0) {
        exitPreparedApp("no-windows-after-preparation");
        return;
      }

      let exitRequested = false;
      const exitAfterLastWindowClosed = () => {
        if (exitRequested || getMainApplicationWindows().length > 0) {
          return;
        }
        exitRequested = true;
        logger.info("[app-quit] all windows closed after preparation, exiting app");
        exitPreparedApp("all-windows-closed-after-preparation");
      };
      for (const win of remainingWindows) {
        win.once("closed", exitAfterLastWindowClosed);
      }
      app.quit();
    });
  }
});
app.on("activate", () => {
  void primaryWindowCoordinator.ensurePrimaryWindow("app-activate");
});
app.on("will-quit", () => {
  // Voice profile recordings not used for a profile are removed.
  void localSpeech?.dispose();
  browserPictureInPicture?.dispose();
  userChromeExtensionBridge?.dispose();
  userChromeBackend.disconnect();
  // Never leave the Quick Entry global shortcut registered (specs/desktop-windows.md).
  quickEntry?.dispose();
  appshots?.dispose();
  // specs/time-and-focus.md: no reminder timer or held notification outlives the app.
  breakReminders.dispose();
  memoryWarning.dispose();
  disposeDesktopQuietHours();
  // Close the selected-text Services socket; a waiting Service gets no replacement.
  void selectedTextAi?.dispose();
  companionPet?.dispose();
  bleBuddy?.dispose();
  hardwareKeypad?.dispose();
  voiceModeShortcut?.dispose();
  globalDictationShortcut?.dispose();
  desktopAppLock?.dispose();
  void sshTouchIdAgent?.dispose();
  void sshSecureEnclaveKeys?.close();
  // Close the remote control listener and every device connection (specs/remote-control.md).
  void remoteControl?.shutdown();
  // Close every read-only task link listener (specs/task-share-read-only-link-row3152.md).
  void taskShare?.shutdown();
  void peerEnvironments?.shutdown();
  // Close the MCP bridge socket and remove its bridge file (specs/mcp-server-mode.md).
  void officeAddin?.shutdown();
  void mcpBridge?.shutdown();
  mcpBonjourBrowser?.dispose();
  orvletEngineClusterDiscovery?.dispose();
  localInferenceEndpointDiscovery?.dispose();
  void sidecars?.shutdown();
  void mlxRing?.shutdown();
  // Sharing sessions end on quit (specs/collab.md).
  void collab?.shutdown();
  void projectShare?.shutdown();
  void lanRelay?.shutdown();
  // Close every messaging channel connection (specs/messaging-channels.md).
  void messagingChannels?.shutdown();
});

/** Split View menu state, task windows, Quick Entry and Handoff (specs/desktop-windows.md). */
function installDesktopWindowFeatures(initialTaskWindows: NonNullable<AppSettings["desktopTaskWindows"]>): void {
  registerSplitViewMenuState({
    ipcMain,
    fromWebContentsId: (webContentsId) => {
      const contents = webContents.fromId(webContentsId);
      return contents ? BrowserWindow.fromWebContents(contents) : null;
    },
    isMainWindow: isHostOwningWebContents,
    applyToFocusedWindow: applySplitViewMenuStateToFocusedWindow,
    logger,
  });
  app.on("browser-window-focus", () => applySplitViewMenuStateToFocusedWindow());

  taskWindowManager = createTaskWindowManager({
    iconPath,
    preloadPath,
    logger,
    getWindowHost: (webContentsId) => windowHostProcessMap.get(webContentsId),
    isMainWindow: (win) => isHostOwningWebContents(win.webContents.id),
    initialDesktopZoomLevel: () => currentDesktopZoomLevel,
    currentApplicationLocale: () => currentApplicationLocale,
    conversationWorkspaceDir: getConversationWorkspaceDir,
    initialDescriptors: initialTaskWindows,
    persistDescriptors: async (descriptors) => { await mainSettingService.update({ desktopTaskWindows: descriptors }); },
    localWorkspacePaths: (windowId) => windowWorkspaceMap.get(windowId) ?? new Set(),
    resolveBrowserViewOwner: (webContentsId) =>
      browserGuestManager.getTabOwnerByWebContentsId(webContentsId) ?? undefined,
    reservePopupTab: (openerWebContentsId) => browserGuestManager.reservePopupTab(openerWebContentsId),
  });
  taskWindowManager.register(ipcMain);

  quickEntry = createDesktopQuickEntry({
    electron: {
      BrowserWindow,
      screen,
      ipcMain,
      nativeTheme,
      globalShortcut,
      isPackaged: app.isPackaged,
    },
    preloadPath,
    logger,
    restrictNavigation: (win) => restrictAppWindowNavigation(win.webContents, logger),
    listMainWindows: () =>
      getMainApplicationWindows().filter((win) => isHostOwningWebContents(win.webContents.id)),
    isMainWindow: isHostOwningWebContents,
    ensureMainWindow: () => {
      void primaryWindowCoordinator.ensurePrimaryWindow("quick-entry");
    },
    // Open in Orvlet from a panel conversation (specs/desktop-windows.md, section 3).
    openTask: (window, taskId) => openTaskFromNotification(window, taskId),
    getStatusContext: () => {
      const waiting = nativeEdges?.getWaitingTasks() ?? [];
      const engineState = orvletEngine?.state();
      const loadedModel = engineState?.process === "running" ? engineState.status?.model : undefined;
      return {
        waitingCount: waiting.length,
        ...(waiting[0]?.title ? { firstWaitingTitle: waiting[0].title } : {}),
        ...(loadedModel?.id
          ? {
              loadedLocalModel: {
                name: formatModelDisplayName(loadedModel.name || loadedModel.id),
                ...(typeof loadedModel.weightsBytes === "number" && loadedModel.weightsBytes > 0
                  ? { weightsBytes: loadedModel.weightsBytes }
                  : {}),
              },
            }
          : {}),
      };
    },
    openFirstWaitingTask: () => {
      const first = nativeEdges?.getWaitingTasks()[0];
      if (!first) return;
      nativeEdges?.openTask(first);
    },
  });
  quickEntry.register();
  quickEntry.applySettings(quickEntrySettings);
  // Hardware keypad keys (specs/hardware-keypad-adapter.md): off until the user binds keys.
  const keypadActionDeps = (): KeypadActionDeps => ({
        isOrvletFocused: () => {
          const focused = BrowserWindow.getFocusedWindow();
          return Boolean(focused && isHostOwningWebContents(focused.webContents.id));
        },
        showOrvlet: () => showCurrentWindowFromDock(primaryWindowCoordinator),
        newTask: () => {
          void primaryWindowCoordinator
            .ensurePrimaryWindow("keypad-new-task")
            .then(() => {
              const target = resolveMainCommandWindow();
              if (!target) return;
              focusTaskNotificationWindow(target);
              return executeDesktopCommandForApp(DesktopCommandIds.NewTask, target);
            })
            .catch((error: unknown) => logger.warn("[keypad] New Task failed", error));
        },
        toggleQuickEntry: () => quickEntry?.toggle(),
        sendWindowCommand: (commandId) => {
          const target = resolveMainCommandWindow();
          if (target && !target.isDestroyed()) {
            target.webContents.send(PlatformChannels.RunWindowShortcutCommand, commandId);
          }
        },
  });
  hardwareKeypad = createHardwareKeypad({
    globalShortcut,
    logger,
    run: (action) => runKeypadAction(action, keypadActionDeps()),
  });
  hardwareKeypad.apply(keypadSettings);

  // Hardware buddy over Bluetooth LE (specs/ble-hardware-buddy.md): off until the user turns it on.
  const bleHelperCandidate = app.isPackaged
    ? join(process.resourcesPath, "ble-buddy", "orvlet-ble-buddy")
    : join(app.getAppPath(), "resources", "ble-buddy", "orvlet-ble-buddy");
  let bleHelperPath: string | null = null;
  void access(bleHelperCandidate, fsConstants.X_OK).then(
    () => {
      bleHelperPath = bleHelperCandidate;
      bleBuddy?.applySettings(bleBuddySettings);
    },
    () => undefined,
  );
  bleBuddy = createBleBuddy({
    helperPath: () => bleHelperPath,
    spawn: (path) => spawnBuddyProcess(path),
    // Never approve or deny from an unauthenticated device (specs/ble-hardware-buddy.md).
    onButton: (action) => runKeypadAction(action === "open" ? "next-attention-task" : "show-orvlet", keypadActionDeps()),
    onDeviceChosen: (id) => {
      bleBuddySettings = { ...bleBuddySettings, deviceId: id };
      void mainSettingService.update({ bleBuddyDeviceId: id }).catch((error: unknown) => logger.warn("[ble-buddy] saving the device failed", error));
    },
    logger,
  });
  bleBuddy.applySettings(bleBuddySettings);
  ipcMain.handle(PlatformChannels.BleBuddyGetState, () => bleBuddy?.state() ?? null);
  ipcMain.handle(PlatformChannels.BleBuddyScan, () => bleBuddy?.scan() ?? null);
  ipcMain.handle(PlatformChannels.BleBuddyConnect, (_event, id: unknown) => (typeof id === "string" ? bleBuddy?.connect(id) : bleBuddy?.state()) ?? null);
  ipcMain.handle(PlatformChannels.BleBuddyDisconnect, () => bleBuddy?.disconnect() ?? null);

  // Companion pet overlay (specs/companion-pet-overlay.md): off until the user turns it on.
  const companionCustomPath = () => join(app.getPath("userData"), "companion-pet", "custom.png");
  companionPet = createCompanionPetOverlay({
    createWindow: (options) => new BrowserWindow(options),
    workArea: () => screen.getPrimaryDisplay().workArea,
    loadPage: (win) => {
      const rendererUrl = process.env["ELECTRON_RENDERER_URL"];
      if (!app.isPackaged && rendererUrl) void win.loadURL(`${rendererUrl}/companion-pet.html`);
      else void win.loadFile(companionPetPagePath(import.meta.dirname));
    },
    preloadPath,
    restrictNavigation: (win) => restrictAppWindowNavigation(win.webContents, logger),
    readCustomImage: async () => {
      const bytes = await readFile(companionCustomPath()).catch(() => null);
      if (!bytes) return null;
      const image = nativeImage.createFromBuffer(bytes);
      return image.isEmpty() ? null : image.toDataURL();
    },
    openTask: (focus, windowId) => {
      const target = windowId === undefined ? undefined : webContents.fromId(windowId);
      const win = target ? BrowserWindow.fromWebContents(target) : null;
      if (!win || win.isDestroyed()) {
        openTaskInMainWindow(focus.taskId);
        return;
      }
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send(PlatformChannels.TaskNotificationClick, focus.taskId);
    },
    sendQuickChat: async (reply, windowId, text) => {
      const sender = windowId === undefined ? null : webContents.fromId(windowId);
      const target = sender ? BrowserWindow.fromWebContents(sender) : null;
      if (!target || target.isDestroyed()) {
        openTaskInMainWindow(reply.taskId);
        return "task-opened";
      }
      const outcome = await relayTaskNotificationAction(
        target,
        { taskId: reply.taskId, action: "reply", text },
        logger,
      );
      return outcome === "done" ? "sent" : outcome === "stale" ? "stale" : "task-opened";
    },
    showOrvlet: () => showCurrentWindowFromDock(primaryWindowCoordinator),
    onSummaryChange: (summary) => {
      lastCompanionSummary = summary;
      // While locked the buddy shows the mood and counts without a task title.
      bleBuddy?.pushSummary(companionSummaryForLock(summary, isDesktopAppLocked()));
    },
    logger,
  });
  const companionReporters = new Set<number>();
  ipcMain.on(PlatformChannels.CompanionPetReport, (event, payload: unknown) => {
    const id = event.sender.id;
    if (!isHostOwningWebContents(id)) return;
    if (!companionReporters.has(id)) {
      companionReporters.add(id);
      event.sender.once("destroyed", () => {
        companionReporters.delete(id);
        companionPet?.windowClosed(id);
      });
    }
    companionPet?.report(id, payload);
  });
  ipcMain.on(PlatformChannels.CompanionPetActivate, (event, target: unknown) => {
    if (!companionPet?.isOverlay(event.sender.id)) return;
    if (target === "reply") companionPet.openReply();
    else companionPet.activate();
  });
  ipcMain.handle(PlatformChannels.CompanionPetGetState, (event) =>
    companionPet?.isOverlay(event.sender.id) ? companionPet.state() : null,
  );
  ipcMain.handle(PlatformChannels.CompanionPetSendMessage, (event, payload: unknown) =>
    companionPet?.isOverlay(event.sender.id) ? companionPet.sendQuickChat(payload) : "failed",
  );
  ipcMain.handle(PlatformChannels.CompanionPetChooseCustom, async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options = {
      title: "Choose a pet image",
      properties: ["openFile" as const],
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif"] }],
    };
    const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    const sourcePath = picked.canceled ? undefined : picked.filePaths[0];
    if (!sourcePath) return { ok: false, problem: "cancelled" };
    const result = await storeCustomImage({
      sourcePath,
      targetPath: companionCustomPath(),
      maxBytes: COMPANION_CUSTOM_MAX_BYTES,
      maxSide: 256,
      electron: { createFromBuffer: (buffer) => nativeImage.createFromBuffer(buffer) },
    });
    if (result.ok) void companionPet?.applySettings(companionPetSettings);
    return result;
  });
  void companionPet.applySettings(companionPetSettings);
  ipcMain.handle(PlatformChannels.HardwareKeypadStatus, () => hardwareKeypad?.status() ?? null);
  appshots?.applySettings(appshotSettings);
  voiceModeShortcut?.applySettings(voiceModeShortcutSettings);
  globalDictationShortcut?.applySettings(globalDictationSettings);
  sshTouchIdAgent = createDesktopSshTouchIdAgent({ logger });
  sshTouchIdAgent.setKeyScope(sshTouchIdAgentKeyScope.scope, sshTouchIdAgentKeyScope.keys);
  void sshTouchIdAgent.apply(sshTouchIdAgentEnabled).finally(() => resolveSshTouchIdGateStarted());
  sshSecureEnclaveKeys = installSshSecureEnclaveKeys({ app, logger });
  void sshSecureEnclaveKeys.start().finally(() => resolveSshSecureEnclaveStarted());

  registerDesktopHandoff({
    app,
    ipcMain,
    fromWebContentsId: (webContentsId) => {
      const contents = webContents.fromId(webContentsId);
      const win = contents ? BrowserWindow.fromWebContents(contents) : null;
      // The first report of a new window's renderer opens a task or Spotlight item continued while no window existed.
      if (win && isHostOwningWebContents(webContentsId)) {
        if (pendingHandoffTaskId) {
          const taskId = pendingHandoffTaskId;
          pendingHandoffTaskId = null;
          setTimeout(() => {
            if (!win.isDestroyed()) win.webContents.send(PlatformChannels.TaskNotificationClick, taskId);
          }, 0);
        }
        if (pendingSpotlightContent) {
          const spotlightTarget = pendingSpotlightContent;
          pendingSpotlightContent = null;
          setTimeout(() => {
            if (!win.isDestroyed()) win.webContents.send(PlatformChannels.SpotlightOpenContent, spotlightTarget);
          }, 0);
        }
      }
      return win;
    },
    getFocusedWindow: () => BrowserWindow.getFocusedWindow(),
    taskWindowTaskId: (windowId) => getTaskWindowTaskId(BrowserWindow.fromId(windowId)),
    isMainWindow: (win) => isHostOwningWebContents(win.webContents.id),
    openTaskInMainWindow,
    openSpotlightContent: openSpotlightContentInMainWindow,
    logger,
  });

  void readNativeWindowTabbingPreference()
    .then((enabled) => {
      currentNativeWindowTabbing = enabled;
    })
    .catch((error) => {
      logger.warn("[desktop-window] failed to read nativeWindowTabbing preference", error);
    });

  registerNativeWindowTabbingHandler({
    app,
    isEnabled: () => resolveNativeWindowTabbingEnabled({ nativeWindowTabbing: currentNativeWindowTabbing }),
    isQuitting: () => forceQuitRef.current || hasPreparedAppQuit || appQuitPreparationInFlight !== null,
    isAppLocked: isDesktopAppLocked,
    resolveSourceWindow: () => {
      const focused = BrowserWindow.getFocusedWindow();
      if (focused && !focused.isDestroyed() && isHostOwningWebContents(focused.webContents.id) && !isTaskWindow(focused)) {
        return focused;
      }
      return getMainApplicationWindows().find((candidate) => isHostOwningWebContents(candidate.webContents.id)) ?? null;
    },
    getWorkAreaForBounds: (bounds) =>
      bounds ? screen.getDisplayMatching(bounds).workArea : screen.getPrimaryDisplay().workArea,
    getAllWorkAreas: () => screen.getAllDisplays().map((display) => display.workArea),
    fallbackWindowSize: () => currentDesktopWindowSize,
    createMainWindow: (request) =>
      createWindowInstance(
        { restoreSession: request.restoreSession, mainWindowKey: request.mainWindowKey },
        request.placement,
      ),
    logger,
  });
}
