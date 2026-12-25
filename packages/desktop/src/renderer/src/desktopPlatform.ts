import { createDesktopLocalTranscription } from "./desktopLocalTranscription.js";
/* eslint-disable max-lines -- The renderer's single desktop platform object keeps every bridge binding together. */
import {
  DesktopCommandIds,
  buildLocalMediaPreviewUrl,
  isWindowShortcutCommandId,
  type IPlatformService,
} from "@orvlet/shared";

import { desktopBrowserPlatformBridge } from "./desktopBrowserPlatformBridge.js";
import { desktopDocumentScanPlatformBridge } from "./desktopDocumentScanPlatformBridge.js";

import { withDesktopSupportBundle } from "./desktopSupportBundlePlatform.js";

export function createDesktopPlatform(options: {
  isLocalDevelopmentRuntime: boolean;
}): IPlatformService {
  return withDesktopSupportBundle({
    localFonts: window.orvlet.localFonts,
    writeClipboardText: (text) => navigator.clipboard.writeText(text),
    canSelectFilePath: true,
    createLocalMediaPreviewUrl: buildLocalMediaPreviewUrl,
    isLocalDevelopmentRuntime: options.isLocalDevelopmentRuntime,
    selectDirectory: () => window.orvlet.selectDirectory(),
    ensureFilesFolder: (setting) => window.orvlet.ensureFilesFolder(setting),
    listFilesFolder: (setting) => window.orvlet.listFilesFolder(setting),
    getEncryptedModelVaults: () => window.orvlet.getEncryptedModelVaults(),
    getIdleTaskSignals: () => window.orvlet.getIdleTaskSignals(),
    getBackgroundActivityRequest: () => window.orvlet.getBackgroundActivityRequest(),
    onBackgroundActivityRequestChanged: (callback) => window.orvlet.onBackgroundActivityRequestChanged(callback),
    getTensorParallelState: () => window.orvlet.getTensorParallelState(),
    startTensorParallel: (config) => window.orvlet.startTensorParallel(config),
    stopTensorParallel: () => window.orvlet.stopTensorParallel(),
    sendTensorParallelPrompt: (request) => window.orvlet.sendTensorParallelPrompt(request),
    runTensorParallelBaseline: (config) => window.orvlet.runTensorParallelBaseline(config),
    weightSpace: (request) => window.orvlet.weightSpace(request),
    getSafeModeState: () => window.orvlet.getSafeModeState(),
    getSandboxCertificateAuthority: () => window.orvlet.getSandboxCertificateAuthority(),
    installSandboxCertificateAuthority: () => window.orvlet.installSandboxCertificateAuthority(),
    rotateSandboxCertificateAuthority: () => window.orvlet.rotateSandboxCertificateAuthority(),
    removeSandboxCertificateTrust: () => window.orvlet.removeSandboxCertificateTrust(),
    createEncryptedModelVault: (parentDirectory) =>
      window.orvlet.createEncryptedModelVault(parentDirectory),
    unlockEncryptedModelVault: (id) => window.orvlet.unlockEncryptedModelVault(id),
    lockEncryptedModelVault: (id) => window.orvlet.lockEncryptedModelVault(id),
    rotateEncryptedModelVault: (id) => window.orvlet.rotateEncryptedModelVault(id),
    selectFile: () => window.orvlet.selectFile(),
    selectFiles: () => window.orvlet.selectFiles?.() ?? Promise.resolve([]),
    createTempTextAttachment: (payload) => window.orvlet.createTempTextAttachment(payload),
    prepareImageAttachment: (payload) => window.orvlet.prepareImageAttachment(payload),
    probeAttachmentAccess: (paths) => window.orvlet.probeAttachmentAccess(paths),
    openPrivacyAndSecuritySettings: (pane) => window.orvlet.openPrivacyAndSecuritySettings(pane),
    loadLmStudioCliModel: (request) => window.orvlet.loadLmStudioCliModel(request),
    onRemoteConnectionLog: (handler) => window.orvlet.onRemoteConnectionLog(handler),
    onRemoteSessionClosed: (handler) => window.orvlet.onRemoteSessionClosed(handler),
    activateOrSetWorkspace: (path) =>
      window.orvlet.activateOrSetWorkspace?.(path) ?? Promise.resolve({ activated: false }),
    listRemoteThreadsReadOnly: window.orvlet.listRemoteThreadsReadOnly
      ? (environmentId) => window.orvlet.listRemoteThreadsReadOnly(environmentId)
      : undefined,
    brokerPeerTransitivePairing: window.orvlet.brokerPeerTransitivePairing
      ? (request) => window.orvlet.brokerPeerTransitivePairing(request)
      : undefined,
    connectRemote: (remoteOptions, requestId, context) =>
      window.orvlet.connectRemote(remoteOptions, requestId, context),
    cancelPendingRemoteConnection: (requestId) =>
      window.orvlet.cancelPendingRemoteConnection?.(requestId) ?? Promise.resolve(),
    forgetSshHostKey: (host, port) =>
      window.orvlet.forgetSshHostKey?.(host, port) ?? Promise.resolve({ removed: 0 }),
    bindRemoteWorkspaceSessionContext: (context) =>
      window.orvlet.bindRemoteWorkspaceSessionContext?.(context) ?? Promise.resolve(),
    disposeRemoteSession: (sessionId) => window.orvlet.disposeRemoteSession(sessionId),
    isDockerAvailable: () => window.orvlet.isDockerAvailable(),
    listWSLDistros: () => window.orvlet.listWSLDistros(),
    listDockerContainers: () => window.orvlet.listDockerContainers(),
    listSSHConfigAliases: () => window.orvlet.listSSHConfigAliases(),
    resolveSshHostCommand: (request) => window.orvlet.resolveSshHostCommand(request),
    loadMcpFromUserDirectory: (payload) => window.orvlet.loadMcpFromUserDirectory(payload),
    listClaudeCodeMcpServers: () => window.orvlet.listClaudeCodeMcpServers(),
    setClaudeCodeMcpServerEnabled: (request) => window.orvlet.setClaudeCodeMcpServerEnabled(request),
    saveMcpToUserDirectory: (payload) => window.orvlet.saveMcpToUserDirectory(payload),
    migrateLegacyCommonMcp: (payload) => window.orvlet.migrateLegacyCommonMcp(payload),
    openExternal: (url) => window.orvlet.openExternal(url),
    openFeedback: async () => { await window.orvlet.executeDesktopCommand(DesktopCommandIds.OpenFeedback); },
    openInFileManager: (path) => window.orvlet.openInFileManager(path),
    openExternalFile: (path) => window.orvlet.openExternalFile(path),
    notificationSoundOp: (request) => window.orvlet.notificationSoundOp(request),
    notifyRendererReady: () => window.orvlet.notifyRendererReady(),
    showTaskNotification: (payload) => window.orvlet.showTaskNotification(payload),
    confirmHighRiskApproval: (request) =>
      window.orvlet.confirmHighRiskApproval?.(request) ??
      Promise.resolve({ approved: false, method: "unavailable" as const }),
    syncWindowTabs: (paths) => window.orvlet.syncWindowTabs(paths),
    syncWindowUnreadCount: (count) => window.orvlet.syncWindowUnreadCount(count),
    syncActiveTaskSession: (sessionId) => window.orvlet.syncActiveTaskSession(sessionId),
    syncAppSettings: (patch) => window.orvlet.syncAppSettings?.(patch),
    setShortcutRecordingActive: (active) => window.orvlet.setShortcutRecordingActive?.(active),
    setTemporaryChatCount: (count) => window.orvlet.setTemporaryChatCount?.(count),
    setTemporaryChatSessions: (sessionIds) => window.orvlet.setTemporaryChatSessions?.(sessionIds),
    onFocusTab: (handler) => window.orvlet.onFocusTab(handler),
    onNewTab: (handler) => window.orvlet.onNewTab(handler),
    onCloseActiveContextRequest: (handler) =>
      window.orvlet.onCloseActiveContextRequest?.(handler) ?? (() => {}),
    onOpenBrowserUrl: (handler) => window.orvlet.onOpenBrowserUrl?.(handler) ?? (() => {}),
    onBrowserViewScreenshotSurfacePrepare: (handler) =>
      window.orvlet.onBrowserViewScreenshotSurfacePrepare?.(handler) ?? (() => {}),
    onBrowserViewScreenshotSurfaceRelease: (handler) =>
      window.orvlet.onBrowserViewScreenshotSurfaceRelease?.(handler) ?? (() => {}),
    browserViewScreenshotSurfaceReady: (payload) =>
      window.orvlet.browserViewScreenshotSurfaceReady?.(payload),
    ...desktopBrowserPlatformBridge,
    ...desktopDocumentScanPlatformBridge,
    onNewTask: (handler) => window.orvlet.onNewTask(handler),
    onOpenWorkspace: (handler) => {
      // The old window after the development or upgrade may still run uncovered onOpenWorkspace of preload,
      // renderer Direct calls will collapse at the start. here and activateOrSetWorkspace The same is compatible,
      // Lack of it bridge When only disable the original menu reboot, it does not affect the application to continue to open.
      return window.orvlet.onOpenWorkspace?.(handler) ?? (() => {});
    },
    onOpenWorkspacePath: (handler) => window.orvlet.onOpenWorkspacePath?.(handler) ?? (() => {}),
    onWindowShortcutCommand: (handler) =>
      window.orvlet.onWindowShortcutCommand?.((commandId) => {
        if (isWindowShortcutCommandId(commandId)) handler(commandId);
      }) ?? (() => {}),
    onOpenFeedbackDialog: (handler) => window.orvlet.onOpenFeedbackDialog?.(handler) ?? (() => {}),
    onOpenTicketsPanel: (handler) => window.orvlet.onOpenTicketsPanel?.(handler) ?? (() => {}),
    onWindowFullscreenChanged: (handler) => window.orvlet.onWindowFullscreenChanged(handler),
    getDesktopWindowChromeState: window.orvlet.getDesktopWindowChromeState
      ? () => window.orvlet.getDesktopWindowChromeState!()
      : undefined,
    onDesktopWindowChromeStateChanged: window.orvlet.onDesktopWindowChromeStateChanged
      ? (handler) => window.orvlet.onDesktopWindowChromeStateChanged!(handler)
      : undefined,
    getWindowControlsOverlayMetrics: () => window.orvlet.getWindowControlsOverlayMetrics?.() ?? null,
    onWindowControlsOverlayChanged: (handler) =>
      window.orvlet.onWindowControlsOverlayChanged?.(handler) ?? (() => {}),
    getDesktopZoomLevel: () =>
      window.orvlet.getDesktopZoomLevel?.() ?? Promise.resolve({ zoomLevel: 0 }),
    onDesktopZoomLevelChanged: (handler) =>
      window.orvlet.onDesktopZoomLevelChanged?.(handler) ?? (() => {}),
    onTaskNotificationClick: (handler) => window.orvlet.onTaskNotificationClick(handler),
    onTaskNotificationAction: (handler) =>
      window.orvlet.onTaskNotificationAction?.(handler) ?? (() => {}),
    reportTaskNotificationActionResult: (result) =>
      window.orvlet.reportTaskNotificationActionResult?.(result),
    syncWindowTaskMenuSummary: (summary) => window.orvlet.syncWindowTaskMenuSummary?.(summary),
    listRemoteMcpClients: window.orvlet.listRemoteMcpClients
      ? () => window.orvlet.listRemoteMcpClients!()
      : undefined,
    getAppLockTotpStatus: window.orvlet.getAppLockTotpStatus ? () => window.orvlet.getAppLockTotpStatus!() : undefined,
    beginAppLockTotpEnrollment: window.orvlet.beginAppLockTotpEnrollment ? () => window.orvlet.beginAppLockTotpEnrollment!() : undefined,
    confirmAppLockTotpEnrollment: window.orvlet.confirmAppLockTotpEnrollment ? (code) => window.orvlet.confirmAppLockTotpEnrollment!(code) : undefined,
    disableAppLockTotp: window.orvlet.disableAppLockTotp ? (code) => window.orvlet.disableAppLockTotp!(code) : undefined,
    regenerateAppLockTotpBackupCodes: window.orvlet.regenerateAppLockTotpBackupCodes ? (code) => window.orvlet.regenerateAppLockTotpBackupCodes!(code) : undefined,
    checkAppLockTotp: window.orvlet.checkAppLockTotp ? () => window.orvlet.checkAppLockTotp!() : undefined,
    setRemoteMcpClientAccess: window.orvlet.setRemoteMcpClientAccess
      ? (grantId, access) => window.orvlet.setRemoteMcpClientAccess!(grantId, access)
      : undefined,
    revokeRemoteMcpClient: window.orvlet.revokeRemoteMcpClient
      ? (grantId) => window.orvlet.revokeRemoteMcpClient!(grantId)
      : undefined,
    getRemoteControlState: window.orvlet.getRemoteControlState
      ? () => window.orvlet.getRemoteControlState!()
      : undefined,
    configureRemoteControl: window.orvlet.configureRemoteControl
      ? (config) => window.orvlet.configureRemoteControl!(config)
      : undefined,
    getPeerEnvironmentsState: window.orvlet.getPeerEnvironmentsState
      ? () => window.orvlet.getPeerEnvironmentsState!()
      : undefined,
    peerEnvironmentsQuery: window.orvlet.peerEnvironmentsQuery
      ? (query) => window.orvlet.peerEnvironmentsQuery!(query)
      : undefined,
    peerEnvironmentsAct: window.orvlet.peerEnvironmentsAct
      ? (action) => window.orvlet.peerEnvironmentsAct!(action)
      : undefined,
    onPeerEnvironmentsStateChanged: (handler) =>
      window.orvlet.onPeerEnvironmentsStateChanged?.(handler) ?? (() => {}),
    listPeerPortForwards: window.orvlet.listPeerPortForwards
      ? () => window.orvlet.listPeerPortForwards!()
      : undefined,
    openPeerPortForward: window.orvlet.openPeerPortForward
      ? (request) => window.orvlet.openPeerPortForward!(request)
      : undefined,
    closePeerPortForward: window.orvlet.closePeerPortForward
      ? (request) => window.orvlet.closePeerPortForward!(request)
      : undefined,
    mapPeerPreviewUrl: window.orvlet.mapPeerPreviewUrl
      ? (request) => window.orvlet.mapPeerPreviewUrl!(request)
      : undefined,
    onPeerPortForwardsChanged: (handler) =>
      window.orvlet.onPeerPortForwardsChanged?.(handler) ?? (() => {}),
    startRemoteControlPairing: window.orvlet.startRemoteControlPairing
      ? (scopes, linkCeiling) => window.orvlet.startRemoteControlPairing!(scopes, linkCeiling)
      : undefined,
    setRemoteControlTailscaleHttps: window.orvlet.setRemoteControlTailscaleHttps
      ? (enabled: boolean) => window.orvlet.setRemoteControlTailscaleHttps!(enabled)
      : undefined,
    cancelRemoteControlPairing: window.orvlet.cancelRemoteControlPairing
      ? () => window.orvlet.cancelRemoteControlPairing!()
      : undefined,
    onRemoteControlPhoneOp: (handler) => window.orvlet.onRemoteControlPhoneOp?.(handler) ?? (() => {}),
    reportRemoteControlPhoneOpResult: (result) => window.orvlet.reportRemoteControlPhoneOpResult?.(result),
    setRemoteControlPhoneAccess: window.orvlet.setRemoteControlPhoneAccess
      ? (deviceId, access) => window.orvlet.setRemoteControlPhoneAccess!(deviceId, access)
      : undefined,
    revokeRemoteControlDevice: window.orvlet.revokeRemoteControlDevice
      ? (deviceId) => window.orvlet.revokeRemoteControlDevice!(deviceId)
      : undefined,
    onRemoteControlStateChanged: (handler) =>
      window.orvlet.onRemoteControlStateChanged?.(handler) ?? (() => {}),
    onRemoteControlWindowState: (handler) =>
      window.orvlet.onRemoteControlWindowState?.(handler) ?? (() => {}),
    publishRemoteControlTasks: (list) => window.orvlet.publishRemoteControlTasks?.(list),
    publishRemoteControlTaskDetail: (report) =>
      window.orvlet.publishRemoteControlTaskDetail?.(report),
    onRemoteControlAction: (handler) =>
      window.orvlet.onRemoteControlAction?.(handler) ?? (() => {}),
    reportRemoteControlActionResult: (result) =>
      window.orvlet.reportRemoteControlActionResult?.(result),
    setRemoteControlStartProjects: window.orvlet.setRemoteControlStartProjects
      ? (projects) => window.orvlet.setRemoteControlStartProjects!(projects)
      : undefined,
    onRemoteControlStart: (handler) => window.orvlet.onRemoteControlStart?.(handler) ?? (() => {}),
    reportRemoteControlStartResult: (result) => window.orvlet.reportRemoteControlStartResult?.(result),
    setRemoteControlArtifactShare: window.orvlet.setRemoteControlArtifactShare
      ? (share) => window.orvlet.setRemoteControlArtifactShare!(share)
      : undefined,
    revokeRemoteControlArtifactShare: window.orvlet.revokeRemoteControlArtifactShare
      ? (shareId) => window.orvlet.revokeRemoteControlArtifactShare!(shareId)
      : undefined,
    onRemoteControlArtifactRequest: (handler) => window.orvlet.onRemoteControlArtifactRequest?.(handler) ?? (() => {}),
    reportRemoteControlArtifactResult: (result) => window.orvlet.reportRemoteControlArtifactResult?.(result),
    getTaskShareState: window.orvlet.getTaskShareState
      ? () => window.orvlet.getTaskShareState!()
      : undefined,
    createTaskShare: window.orvlet.createTaskShare
      ? (input) => window.orvlet.createTaskShare!(input)
      : undefined,
    revokeTaskShare: window.orvlet.revokeTaskShare
      ? (shareId) => window.orvlet.revokeTaskShare!(shareId)
      : undefined,
    onTaskShareStateChanged: window.orvlet.onTaskShareStateChanged
      ? (handler) => window.orvlet.onTaskShareStateChanged!(handler)
      : undefined,
    onTaskShareReadRequest: window.orvlet.onTaskShareReadRequest
      ? (handler) => window.orvlet.onTaskShareReadRequest!(handler)
      : undefined,
    reportTaskShareReadResult: window.orvlet.reportTaskShareReadResult
      ? (result) => window.orvlet.reportTaskShareReadResult!(result)
      : undefined,
    getSidecarsState: window.orvlet.getSidecarsState ? () => window.orvlet.getSidecarsState!() : undefined,
    runSidecarsCommand: window.orvlet.runSidecarsCommand
      ? (command) => window.orvlet.runSidecarsCommand!(command)
      : undefined,
    onSidecarsStateChanged: (handler) => window.orvlet.onSidecarsStateChanged?.(handler) ?? (() => {}),
    browseLocalMcpServers: window.orvlet.browseLocalMcpServers
      ? () => window.orvlet.browseLocalMcpServers!()
      : undefined,
    listBundledMcpServers: window.orvlet.listBundledMcpServers
      ? () => window.orvlet.listBundledMcpServers!()
      : undefined,
    discoverOrvletEnginePeers: window.orvlet.discoverOrvletEnginePeers
      ? () => window.orvlet.discoverOrvletEnginePeers!()
      : undefined,
    getMlxRingState: window.orvlet.getMlxRingState ? () => window.orvlet.getMlxRingState!() : undefined,
    runMlxRingCommand: window.orvlet.runMlxRingCommand
      ? (command) => window.orvlet.runMlxRingCommand!(command)
      : undefined,
    onMlxRingStateChanged: (handler) => window.orvlet.onMlxRingStateChanged?.(handler) ?? (() => {}),
    discoverLocalInferenceEndpoints: window.orvlet.discoverLocalInferenceEndpoints
      ? () => window.orvlet.discoverLocalInferenceEndpoints!()
      : undefined,
    getCliLinkState: window.orvlet.getCliLinkState ? () => window.orvlet.getCliLinkState!() : undefined,
    installCliLink: window.orvlet.installCliLink ? (request) => window.orvlet.installCliLink!(request) : undefined,
    removeCliLink: window.orvlet.removeCliLink ? (request) => window.orvlet.removeCliLink!(request) : undefined,
    getMcpBridgeState: window.orvlet.getMcpBridgeState
      ? () => window.orvlet.getMcpBridgeState!()
      : undefined,
    configureMcpBridge: window.orvlet.configureMcpBridge
      ? (config) => window.orvlet.configureMcpBridge!(config)
      : undefined,
    onMcpBridgeStateChanged: (handler) =>
      window.orvlet.onMcpBridgeStateChanged?.(handler) ?? (() => {}),
    reportMcpBridgeHostReady: () => window.orvlet.reportMcpBridgeHostReady?.(),
    onMcpBridgeRequest: (handler) => window.orvlet.onMcpBridgeRequest?.(handler) ?? (() => {}),
    respondMcpBridgeRequest: (response) => window.orvlet.respondMcpBridgeRequest?.(response),
    reportApiToolHostReady: () => window.orvlet.reportApiToolHostReady?.(),
    onApiToolRequest: (handler) => window.orvlet.onApiToolRequest?.(handler) ?? (() => {}),
    onApiToolCancel: (handler) => window.orvlet.onApiToolCancel?.(handler) ?? (() => {}),
    respondApiToolRequest: (response) => window.orvlet.respondApiToolRequest?.(response),
    claimApiToolRequest: async (requestId) => (await window.orvlet.claimApiToolRequest?.(requestId)) === true,
    unclaimApiToolRequest: (requestId) => window.orvlet.unclaimApiToolRequest?.(requestId),
    reportApiVideoHostReady: () => window.orvlet.reportApiVideoHostReady?.(),
    onApiVideoRequest: (handler) => window.orvlet.onApiVideoRequest?.(handler) ?? (() => {}),
    respondApiVideoRequest: (response) => window.orvlet.respondApiVideoRequest?.(response),
    getMessagingChannelsState: window.orvlet.getMessagingChannelsState
      ? () => window.orvlet.getMessagingChannelsState!()
      : undefined,
    runMessagingChannelsCommand: window.orvlet.runMessagingChannelsCommand
      ? (command) => window.orvlet.runMessagingChannelsCommand!(command)
      : undefined,
    onMessagingChannelsStateChanged: (handler) =>
      window.orvlet.onMessagingChannelsStateChanged?.(handler) ?? (() => {}),
    reportMessagingChannelsHostReady: () => window.orvlet.reportMessagingChannelsHostReady?.(),
    onMessagingChannelsRequest: (handler) => window.orvlet.onMessagingChannelsRequest?.(handler) ?? (() => {}),
    respondMessagingChannelsRequest: (response) => window.orvlet.respondMessagingChannelsRequest?.(response),
    onMessagingChannelsWindowState: (handler) =>
      window.orvlet.onMessagingChannelsWindowState?.(handler) ?? (() => {}),
    reportMessagingChannelsTask: (report) => window.orvlet.reportMessagingChannelsTask?.(report),
    getWhatsNew: window.orvlet.getWhatsNew ? () => window.orvlet.getWhatsNew!() : undefined,
    scanOtherAgentUsage: window.orvlet.scanOtherAgentUsage ? (options: { sinceMs: number | null }) => window.orvlet.scanOtherAgentUsage!(options) : undefined,
    summarizeTraceFile: window.orvlet.summarizeTraceFile ? () => window.orvlet.summarizeTraceFile!() : undefined,
    listOpenSourceLicenses: window.orvlet.listOpenSourceLicenses ? () => window.orvlet.listOpenSourceLicenses!() : undefined,
    getOpenSourceLicenseDetail: window.orvlet.getOpenSourceLicenseDetail ? (id: string) => window.orvlet.getOpenSourceLicenseDetail!(id) : undefined,
    chooseCustomDockIcon: () => window.orvlet.chooseCustomDockIcon(),
    getBleBuddyState: () => window.orvlet.getBleBuddyState(),
    scanBleBuddy: () => window.orvlet.scanBleBuddy(),
    connectBleBuddy: (id) => window.orvlet.connectBleBuddy(id),
    disconnectBleBuddy: () => window.orvlet.disconnectBleBuddy(),
    getWakeSchedulerState: () => window.orvlet.getWakeSchedulerState(),
    scheduleWakeNow: () => window.orvlet.scheduleWakeNow(),
    removeScheduledWakes: () => window.orvlet.removeScheduledWakes(),
    getCompanionPetState: window.orvlet.getCompanionPetState
      ? () => window.orvlet.getCompanionPetState()
      : undefined,
    onCompanionPetState: window.orvlet.onCompanionPetState
      ? (handler) => window.orvlet.onCompanionPetState(handler)
      : undefined,
    activateCompanionPet: window.orvlet.activateCompanionPet
      ? (target) => window.orvlet.activateCompanionPet(target)
      : undefined,
    reportCompanionPet: (report) => window.orvlet.reportCompanionPet(report),
    chooseCustomCompanionPet: () => window.orvlet.chooseCustomCompanionPet(),
    getHardwareKeypadStatus: () => window.orvlet.getHardwareKeypadStatus(),
    // Explicit Office add-in setup (specs/office-addin-v153-row761.md); Main refuses honestly without Office.
    setupOfficeAddin: () => window.orvlet.setupOfficeAddin(),
    exportTrackedRevisionDocx: (input, fileName) => window.orvlet.exportTrackedRevisionDocx(input, fileName),
    getInstalledOfficeApps: () => window.orvlet.getInstalledOfficeApps(),
    openInOfficeApp: (path, appId) => window.orvlet.openInOfficeApp(path, appId),
    checkForUpdates: (channel) => window.orvlet.checkForUpdates(channel),
    downloadUpdate: (channel) => window.orvlet.downloadUpdate(channel),
    revealDownloadedUpdate: () => window.orvlet.revealDownloadedUpdate(),
    openDownloadedUpdate: () => window.orvlet.openDownloadedUpdate(),
    onQuitChordHint: (handler) => window.orvlet.onQuitChordHint?.(handler) ?? (() => {}),
    installDownloadedUpdate: () => window.orvlet.installDownloadedUpdate(),
    onUpdateAvailable: (handler) => window.orvlet.onUpdateAvailable?.(handler) ?? (() => {}),
    dismissUpdateNotice: (version) => window.orvlet.dismissUpdateNotice(version),
    onUpdateInstallProgress: (handler) => window.orvlet.onUpdateInstallProgress?.(handler) ?? (() => {}),
    consumeUpdateInstallResult: () => window.orvlet.consumeUpdateInstallResult(),
    onOpenSettingsSection: (handler) => window.orvlet.onOpenSettingsSection?.(handler) ?? (() => {}),
    getSpotlightState: window.orvlet.getSpotlightState ? () => window.orvlet.getSpotlightState!() : undefined,
    configureSpotlight: window.orvlet.configureSpotlight
      ? (config) => window.orvlet.configureSpotlight!(config)
      : undefined,
    onSpotlightStateChanged: (handler) => window.orvlet.onSpotlightStateChanged?.(handler) ?? (() => {}),
    reportSpotlightTasks: (report) => window.orvlet.reportSpotlightTasks?.(report),
    ...(window.orvlet.onSpotlightOpenContent
      ? { onSpotlightOpenContent: (handler) => window.orvlet.onSpotlightOpenContent!(handler) }
      : {}),
    onShortcutOpenSearch: (handler) => window.orvlet.onShortcutOpenSearch?.(handler) ?? (() => {}),
    startFileDrag: (absolutePath) => window.orvlet.startFileDrag?.(absolutePath),
    getOpenAtLogin: () =>
      window.orvlet.getOpenAtLogin?.() ??
      Promise.resolve({ supported: false, openAtLogin: false, requiresApproval: false }),
    setOpenAtLogin: (enabled) =>
      window.orvlet.setOpenAtLogin?.(enabled) ??
      Promise.resolve({ supported: false, openAtLogin: false, requiresApproval: false }),
    exportLogs: () => window.orvlet.exportLogs(),
    trashTaskRecord: window.orvlet.trashTaskRecord ? (request) => window.orvlet.trashTaskRecord(request) : undefined,
    purgeLocalStorageResidue: window.orvlet.purgeLocalStorageResidue ? () => window.orvlet.purgeLocalStorageResidue() : undefined,
    getPerformanceTraceState: window.orvlet.getPerformanceTraceState
      ? () => window.orvlet.getPerformanceTraceState()
      : undefined,
    controlPerformanceTrace: window.orvlet.controlPerformanceTrace
      ? (action) => window.orvlet.controlPerformanceTrace(action)
      : undefined,
    onPerformanceTraceStateChanged: window.orvlet.onPerformanceTraceStateChanged
      ? (listener) => window.orvlet.onPerformanceTraceStateChanged(listener)
      : undefined,
    captureWindowScreenshot: () =>
      window.orvlet.captureWindowScreenshot?.() ?? Promise.resolve(null),
    getDesktopSessionActivity: () =>
      window.orvlet.getDesktopSessionActivity?.() ??
      Promise.resolve({ runningAgentSessionCount: 0 }),
    getOrvletStdioTapDevState: () =>
      window.orvlet.getOrvletStdioTapDevState?.() ??
      Promise.resolve({ enabled: false, visible: false, logDir: "", statePath: "" }),
    onSettingsChanged: (callback) => window.orvlet.onSettingsChanged?.(callback) ?? (() => {}),
    onApplicationLocaleChanged: (callback) =>
      window.orvlet.onApplicationLocaleChanged?.(callback) ?? (() => {}),
    getInstalledEditors: () => window.orvlet.getInstalledEditors(),
    openInEditor: (editorId, path, editorOptions) =>
      window.orvlet.openInEditor(editorId, path, editorOptions),
    // Local file search result actions (specs/local-file-search.md).
    ...(window.orvlet.triggerHapticFeedback ? {
      triggerHapticFeedback: (pattern) => {
        if (document.documentElement.dataset.reduceMotion !== "reduce") window.orvlet.triggerHapticFeedback?.(pattern);
      },
    } : {}),
    ...(window.orvlet.previewLocalFile ? { previewLocalFile: (path) => window.orvlet.previewLocalFile!(path) } : {}),
    ...(window.orvlet.shareLocalFile ? { shareLocalFile: (path) => window.orvlet.shareLocalFile!(path) } : {}),
    ...(window.orvlet.setRepresentedFilename
      ? { setRepresentedFilename: (filePath) => window.orvlet.setRepresentedFilename!(filePath) }
      : {}),
    ...(window.orvlet.printDocument
      ? { printDocument: (request) => window.orvlet.printDocument!(request) }
      : {}),
    ...(window.orvlet.getLocalQuickLookThumbnail
      ? { getLocalQuickLookThumbnail: (request) => window.orvlet.getLocalQuickLookThumbnail!(request) }
      : {}),
    ...(window.orvlet.localFileAction
      ? { localFileAction: (action, path) => window.orvlet.localFileAction!(action, path) }
      : {}),
    ...(window.orvlet.editTextInExternalEditor
      ? { editTextInExternalEditor: (params) => window.orvlet.editTextInExternalEditor!(params) }
      : {}),
    executeDesktopCommand: (command) => window.orvlet.executeDesktopCommand(command),
    setApplicationLocale: (locale) => window.orvlet.setApplicationLocale(locale),
    getSystemLocale: () =>
      window.orvlet.getSystemLocale?.() ?? Promise.resolve("en-US"),
    getComputerUseStatus: () => window.orvlet.getComputerUseStatus(),
    requestComputerUsePermission: (kind) => window.orvlet.requestComputerUsePermission(kind),
    openComputerUsePermissionSettings: (kind) => window.orvlet.openComputerUsePermissionSettings(kind),
    stopComputerUse: () => window.orvlet.stopComputerUse(),
    onComputerUseStatusChanged: (callback) => window.orvlet.onComputerUseStatusChanged(callback),
    getComputerUsePreviewState: () => window.orvlet.getComputerUsePreviewState(),
    onComputerUsePreviewState: (callback) => window.orvlet.onComputerUsePreviewState(callback),
    onComputerUsePreviewFrame: (callback) => window.orvlet.onComputerUsePreviewFrame(callback),
    getAppshotStatus: () => window.orvlet.getAppshotStatus(),
    captureVoiceScreenContext: (voiceSessionId) => window.orvlet.captureVoiceScreenContext(voiceSessionId),
    isMeetingCaptureActive: () => window.orvlet.isMeetingCaptureActive(),
    startMeetingCapture: (request) => window.orvlet.startMeetingCapture(request),
    readMeetingCapture: (request) => window.orvlet.readMeetingCapture(request),
    onMeetingTranscriptCommand: (callback) => window.orvlet.onMeetingTranscriptCommand(callback),
    transcribeMeetingRecording: (taskId) => window.orvlet.transcribeMeetingRecording(taskId),
    alignTranscriptFile: () => window.orvlet.alignTranscriptFile(),
    getSshTouchIdAgentStatus: () => window.orvlet.getSshTouchIdAgentStatus(),
    listSshTouchIdAgentKeys: () => window.orvlet.listSshTouchIdAgentKeys(),
    manageSshSecureEnclaveKeys: (request) => window.orvlet.manageSshSecureEnclaveKeys(request),
    getOrvletPromptCacheEncryption: () => window.orvlet.getOrvletPromptCacheEncryption(),
    rotateOrvletPromptCacheKey: () => window.orvlet.rotateOrvletPromptCacheKey(),
    getOrvletFlintCheckpoints: () => window.orvlet.getOrvletFlintCheckpoints(),
    setOrvletFlintCheckpoints: (update) => window.orvlet.setOrvletFlintCheckpoints(update),
    ...(window.orvlet.getAppLockAvailability
      ? { getAppLockAvailability: () => window.orvlet.getAppLockAvailability!() }
      : {}),
    prepareTrustedContactDraft: (request) => window.orvlet.prepareTrustedContactDraft(request),
    discardMeetingRecording: (recordingId, options) => window.orvlet.discardMeetingRecording(recordingId, options),
    onAppshotDelivered: (callback) => window.orvlet.onAppshotDelivered(callback),
    setComputerUsePreviewWanted: (wanted) => window.orvlet.setComputerUsePreviewWanted(wanted),
    fetchLinkPreview: (url) => window.orvlet.fetchLinkPreview(url),
    fetchMediaUrl: (url) => window.orvlet.fetchMediaUrl(url),
    endAllProviderHosts: () => window.orvlet.endAllProviderHosts(),
    getCollabState: () => window.orvlet.getCollabState(),
    startCollab: (request) => window.orvlet.startCollab(request),
    stopCollab: () => window.orvlet.stopCollab(),
    setCollabAllowPrompts: (guestId, allow) => window.orvlet.setCollabAllowPrompts(guestId, allow),
    removeCollabGuest: (guestId) => window.orvlet.removeCollabGuest(guestId),
    renewCollabCode: () => window.orvlet.renewCollabCode(),
    onCollabStateChanged: (handler) => window.orvlet.onCollabStateChanged(handler),
    publishCollabTask: (report) => window.orvlet.publishCollabTask(report),
    onCollabGuestPrompt: (handler) => window.orvlet.onCollabGuestPrompt(handler),
    onCollabInboxUpload: (handler) => window.orvlet.onCollabInboxUpload(handler),
    onCollabInboxCancel: (handler) => window.orvlet.onCollabInboxCancel(handler),
    reportCollabInboxResult: (result) => window.orvlet.reportCollabInboxResult(result),
    reportCollabGuestPromptResult: (result) => window.orvlet.reportCollabGuestPromptResult(result),
    openCollabDoc: (request) => window.orvlet.openCollabDoc(request),
    closeCollabDoc: (request) => window.orvlet.closeCollabDoc(request),
    sendCollabDocMessages: (payload) => window.orvlet.sendCollabDocMessages(payload),
    onCollabDocFromGuest: (handler) => window.orvlet.onCollabDocFromGuest(handler),
    setCollabGuestRole: (guestId, role) => window.orvlet.setCollabGuestRole(guestId, role),
    postCollabHostMessage: (text) => window.orvlet.postCollabHostMessage(text),
    getCollabAttachmentText: (attachmentId) => window.orvlet.getCollabAttachmentText(attachmentId),
    getCollabPeerState: () => window.orvlet.getCollabPeerState(),
    joinCollabPeer: (invitation, name) => window.orvlet.joinCollabPeer(invitation, name),
    postCollabPeerMessage: (text, attachment) => window.orvlet.postCollabPeerMessage(text, attachment),
    getCollabPeerAttachment: (attachmentId) => window.orvlet.getCollabPeerAttachment(attachmentId),
    leaveCollabPeer: () => window.orvlet.leaveCollabPeer(),
    onCollabPeerStateChanged: (handler) => window.orvlet.onCollabPeerStateChanged(handler),
    getProjectShareState: () => window.orvlet.getProjectShareState(),
    startProjectShare: (request) => window.orvlet.startProjectShare(request),
    stopProjectShare: () => window.orvlet.stopProjectShare(),
    setProjectShareRole: (memberId, role) => window.orvlet.setProjectShareRole(memberId, role),
    removeProjectShareMember: (memberId) => window.orvlet.removeProjectShareMember(memberId),
    renewProjectShareCode: () => window.orvlet.renewProjectShareCode(),
    setProjectShareMemberPerson: (memberId, personId) => window.orvlet.setProjectShareMemberPerson(memberId, personId),
    onProjectShareStateChanged: (handler) => window.orvlet.onProjectShareStateChanged(handler),
    publishProjectShareTask: (report) => window.orvlet.publishProjectShareTask(report),
    onProjectShareRequest: (handler) => window.orvlet.onProjectShareRequest(handler),
    reportProjectShareResult: (result) => window.orvlet.reportProjectShareResult(result),
    getLanRelayState: () => window.orvlet.getLanRelayState(),
    startLanRelay: (request) => window.orvlet.startLanRelay(request),
    stopLanRelay: (feature) => window.orvlet.stopLanRelay(feature),
    issueLanRelayCode: (request) => window.orvlet.issueLanRelayCode(request),
    revokeLanRelayMembers: (request) => window.orvlet.revokeLanRelayMembers(request),
    notifyLanRelayMembers: (request) => window.orvlet.notifyLanRelayMembers(request),
    onLanRelayStateChanged: (handler) => window.orvlet.onLanRelayStateChanged(handler),
    onLanRelayRequest: (handler) => window.orvlet.onLanRelayRequest(handler),
    reportLanRelayResult: (result) => window.orvlet.reportLanRelayResult(result),
    localTranscription: createDesktopLocalTranscription(window.orvlet),
    getVoiceStatus: (language) => window.orvlet.getVoiceStatus(language),
    listVoiceLanguages: () => window.orvlet.listVoiceLanguages(),
    requestVoicePermission: (kind) => window.orvlet.requestVoicePermission(kind),
    openVoicePrivacySettings: (kind) => window.orvlet.openVoicePrivacySettings(kind),
    installVoiceLanguage: (language) => window.orvlet.installVoiceLanguage(language),
    startVoiceDictation: () => window.orvlet.startVoiceDictation(),
    stopVoiceDictation: (sessionId) => window.orvlet.stopVoiceDictation(sessionId),
    cancelVoiceDictation: (sessionId) => window.orvlet.cancelVoiceDictation(sessionId),
    getVoicePreferences: () => window.orvlet.getVoicePreferences(),
    onVoiceDictationEvent: (callback) => window.orvlet.onVoiceDictationEvent(callback),
    startVoiceConversation: () => window.orvlet.startVoiceConversation(),
    stopVoiceConversation: (sessionId) => window.orvlet.stopVoiceConversation(sessionId),
    startVoiceCamera: (sessionId) => window.orvlet.startVoiceCamera(sessionId),
    getVoiceAvatarCharacter: () => window.orvlet.getVoiceAvatarCharacter(),
    chooseVoiceAvatarCharacter: () => window.orvlet.chooseVoiceAvatarCharacter(),
    readVoiceAvatarCharacter: () => window.orvlet.readVoiceAvatarCharacter(),
    removeVoiceAvatarCharacter: () => window.orvlet.removeVoiceAvatarCharacter(),
    stopVoiceCamera: (sessionId) => window.orvlet.stopVoiceCamera(sessionId),
    onVoiceConversationEvent: (callback) => window.orvlet.onVoiceConversationEvent(callback),
    getVoiceMicState: () => window.orvlet.getVoiceMicState(),
    onVoiceMicState: (callback) => window.orvlet.onVoiceMicState(callback),
    onVoiceWake: (callback) => window.orvlet.onVoiceWake(callback),
    listVoiceInputDevices: () => window.orvlet.listVoiceInputDevices(),
    getVoiceRecentDictations: () => window.orvlet.getVoiceRecentDictations(),
    clearVoiceRecentDictations: () => window.orvlet.clearVoiceRecentDictations(),
    onVoiceModeToggle: (callback) => window.orvlet.onVoiceModeToggle(callback),
    getVoiceModeShortcutStatus: () => window.orvlet.getVoiceModeShortcutStatus(),
    getGlobalDictationShortcutStatus: () => window.orvlet.getGlobalDictationShortcutStatus(),
    engineFileMention: window.orvlet.engineFileMention
      ? (request) => window.orvlet.engineFileMention(request)
      : undefined,
    listEngineVoices: () => window.orvlet.listEngineVoices(),
    getPersonalVoiceAuthorization: () => window.orvlet.getPersonalVoiceAuthorization(),
    authorizePersonalVoice: () => window.orvlet.authorizePersonalVoice(),
    synthesizeEngineSpeech: (request, options) => {
      const signal = options?.signal;
      if (signal?.aborted) return Promise.resolve({ ok: false, message: "Speech rendering was cancelled.", cancelled: true });
      const requestId = crypto.randomUUID();
      const result = window.orvlet.synthesizeEngineSpeech(request, requestId);
      if (!signal) return result;
      const cancel = () => void window.orvlet.cancelEngineSpeech(requestId).catch(() => undefined);
      signal.addEventListener("abort", cancel, { once: true });
      return result.finally(() => signal.removeEventListener("abort", cancel));
    },
    synthesizeLocalSpeech: (request, options) => {
      const signal = options?.signal;
      if (signal?.aborted) return Promise.resolve({ ok: false, message: "Speech rendering was cancelled.", cancelled: true });
      const requestId = crypto.randomUUID();
      const result = window.orvlet.synthesizeLocalSpeech(request, requestId);
      if (!signal) return result;
      const cancel = () => void window.orvlet.cancelLocalSpeech(requestId).catch(() => undefined);
      signal.addEventListener("abort", cancel, { once: true });
      return result.finally(() => signal.removeEventListener("abort", cancel));
    },
    listKokoroVoices: () => window.orvlet.listKokoroVoices(),
    discoverOpenSpeechModels: () => window.orvlet.discoverOpenSpeechModels(),
    listVoiceProfiles: () => window.orvlet.listVoiceProfiles(),
    createVoiceProfile: (request) => window.orvlet.createVoiceProfile(request),
    deleteVoiceProfile: (profileId) => window.orvlet.deleteVoiceProfile(profileId),
    chooseVoiceProfileClip: () => window.orvlet.chooseVoiceProfileClip(),
    startVoiceProfileRecording: () => window.orvlet.startVoiceProfileRecording(),
    designVoice: (request, options) => {
      const signal = options?.signal;
      if (signal?.aborted) return Promise.resolve({ ok: false, message: "Voice design was cancelled.", cancelled: true });
      const requestId = crypto.randomUUID();
      const result = window.orvlet.designVoice(request, requestId);
      if (!signal) return result;
      const cancel = () => void window.orvlet.cancelLocalSpeech(requestId).catch(() => undefined);
      signal.addEventListener("abort", cancel, { once: true });
      return result.finally(() => signal.removeEventListener("abort", cancel));
    },
    listVoicePreviews: () => window.orvlet.listVoicePreviews(),
    readVoicePreviewSample: (request) => window.orvlet.readVoicePreviewSample(request),
    discardVoicePreview: (previewId) => window.orvlet.discardVoicePreview(previewId),
    saveDesignedVoice: (request) => window.orvlet.saveDesignedVoice(request),
    listDesignedVoices: () => window.orvlet.listDesignedVoices(),
    renameDesignedVoice: (request) => window.orvlet.renameDesignedVoice(request),
    deleteDesignedVoice: (voiceId) => window.orvlet.deleteDesignedVoice(voiceId),
    getNeuralSpeechStatus: () => window.orvlet.getNeuralSpeechStatus(),
    installNeuralSpeech: (acceptLicense?: string) => window.orvlet.installNeuralSpeech(acceptLicense),
    cancelNeuralSpeechInstall: () => window.orvlet.cancelNeuralSpeechInstall(),
    removeNeuralSpeech: () => window.orvlet.removeNeuralSpeech(),
    getSpeakerDiarizationStatus: () => window.orvlet.getSpeakerDiarizationStatus(),
    installSpeakerDiarization: () => window.orvlet.installSpeakerDiarization(),
    cancelSpeakerDiarizationInstall: () => window.orvlet.cancelSpeakerDiarizationInstall(),
    removeSpeakerDiarization: () => window.orvlet.removeSpeakerDiarization(),
    identifySpeakers: (request) => window.orvlet.identifySpeakers(request),
    onSpeakerIdentificationProgress: (callback) => window.orvlet.onSpeakerIdentificationProgress(callback),
    cancelSpeakerIdentification: () => window.orvlet.cancelSpeakerIdentification(),
    listVoiceprints: () => window.orvlet.listVoiceprints(),
    saveVoiceprint: (request) => window.orvlet.saveVoiceprint(request),
    renameVoiceprint: (request) => window.orvlet.renameVoiceprint(request),
    deleteVoiceprint: (request) => window.orvlet.deleteVoiceprint(request),
    endEngineReasoning: (request) => window.orvlet.endEngineReasoning(request),
    trainAndExport: (request) => window.orvlet.trainAndExport(request),
    specialistRouting: (request) => window.orvlet.specialistRouting(request),
    engineScenes3d: (request) => window.orvlet.engineScenes3d(request),
    enginePromptEnhance: (request) => window.orvlet.enginePromptEnhance(request),
    generateEngineImage: (request) => window.orvlet.generateEngineImage(request),
    cancelEngineImage: (requestId) => window.orvlet.cancelEngineImage(requestId),
    onEngineImageProgress: (callback) => window.orvlet.onEngineImageProgress(callback),
    listEngineImages: () => window.orvlet.listEngineImages(),
    readEngineImage: (id) => window.orvlet.readEngineImage(id),
    saveEngineImage: (id) => window.orvlet.saveEngineImage(id),
    copyEngineImage: (id) => window.orvlet.copyEngineImage(id),
    revealEngineImage: (id) => window.orvlet.revealEngineImage(id),
    engineImageWorkspace: (request) => window.orvlet.engineImageWorkspace(request),
    pickEngineControlImage: () => window.orvlet.pickEngineControlImage(),
    pickEngineImageReferences: () => window.orvlet.pickEngineImageReferences(),
    getAppleConnectorsStatus: () => window.orvlet.getAppleConnectorsStatus(),
    requestAppleConnectorAccess: (connector) => window.orvlet.requestAppleConnectorAccess(connector),
    openAppleConnectorPrivacySettings: (connector) => window.orvlet.openAppleConnectorPrivacySettings(connector),
    openCalendarAccounts: () => window.orvlet.openCalendarAccounts(),
    listMobileDeviceScreens: () => window.orvlet.listMobileDeviceScreens(),
    captureMobileDeviceScreen: (request) => window.orvlet.captureMobileDeviceScreen(request),
    sendMobileDeviceScreenInput: (request) => window.orvlet.sendMobileDeviceScreenInput(request),
    ...(window.orvlet.startMobileDeviceScreenStream
      ? { startMobileDeviceScreenStream: (request) => window.orvlet.startMobileDeviceScreenStream!(request) }
      : {}),
    ...(window.orvlet.stopMobileDeviceScreenStream
      ? { stopMobileDeviceScreenStream: (streamId) => window.orvlet.stopMobileDeviceScreenStream!(streamId) }
      : {}),
    ...(window.orvlet.onMobileDeviceScreenStreamEvent
      ? { onMobileDeviceScreenStreamEvent: (callback) => window.orvlet.onMobileDeviceScreenStreamEvent!(callback) }
      : {}),
    framebuffer: window.orvlet.framebuffer,
    browserDownloads: window.orvlet.browserDownloads,
    captureScreenRegion: () => window.orvlet.captureScreenRegion(),
    simulatorLifecycle: window.orvlet.simulatorLifecycle,
    simulatorControls: window.orvlet.simulatorControls,
    deviceHosts: window.orvlet.deviceHosts,
    activityTimeline: window.orvlet.activityTimeline,
    browserHistory: window.orvlet.browserHistory,
    browserKeepCookies: window.orvlet.browserKeepCookies,
    browserPasswords: window.orvlet.browserPasswords,
    browserExtensions: window.orvlet.browserExtensions,
    chronicle: window.orvlet.chronicle,
    browserMemory: window.orvlet.browserMemory,
    ollamaServer: window.orvlet.ollamaServer,
    managedEngines: window.orvlet.managedEngines,
    accelerationComponents: window.orvlet.accelerationComponents,
    // The unified-memory lease broker (row 1628) was exposed by preload but not mapped here.
    memoryLeases: window.orvlet.memoryLeases,
    demonstration: window.orvlet.demonstration,
    takePendingMcpBundleFiles: () => window.orvlet.takePendingMcpBundleFiles(),
    onMcpBundleFilesOpened: (callback) => window.orvlet.onMcpBundleFilesOpened(callback),
    takeOpenedFiles: () => window.orvlet.takeOpenedFiles(),
    onOpenedFilesAvailable: (callback) => window.orvlet.onOpenedFilesAvailable(callback),
    ...(window.orvlet.onSelectedTextAiActionRequested
      ? { onSelectedTextAiActionRequested: (callback) => window.orvlet.onSelectedTextAiActionRequested!(callback) }
      : {}),
    ...(window.orvlet.onSelectedTextAiActionCancelled
      ? { onSelectedTextAiActionCancelled: (callback) => window.orvlet.onSelectedTextAiActionCancelled!(callback) }
      : {}),
    ...(window.orvlet.completeSelectedTextAiAction
      ? { completeSelectedTextAiAction: (completion) => window.orvlet.completeSelectedTextAiAction!(completion) }
      : {}),
    ...(window.orvlet.onSelectedTextAiActionReplaceOutcome
      ? { onSelectedTextAiActionReplaceOutcome: (callback) => window.orvlet.onSelectedTextAiActionReplaceOutcome!(callback) }
      : {}),
    takePendingOrvletLinks: () => window.orvlet.takePendingOrvletLinks(),
    onOrvletLinksOpened: (callback) => window.orvlet.onOrvletLinksOpened(callback),
    syncSplitViewMenuState: (state) => window.orvlet.syncSplitViewMenuState?.(state),
    openTaskWindow: (request) => window.orvlet.openTaskWindow?.(request),
    onTaskWindowViewRequested: (handler) => window.orvlet.onTaskWindowViewRequested(handler),
    acknowledgeTaskWindowViewApplied: (request) => window.orvlet.acknowledgeTaskWindowViewApplied(request),
    getQuickEntryStatus: () => window.orvlet.getQuickEntryStatus(),
    syncQuickEntryTarget: (target) => window.orvlet.syncQuickEntryTarget?.(target),
    getQuickEntryTarget: () => window.orvlet.getQuickEntryTarget(),
    getQuickEntryPresets: () => window.orvlet.getQuickEntryPresets(),
    getQuickEntryContext: () => window.orvlet.getQuickEntryContext(),
    openQuickEntryWaiting: () => window.orvlet.openQuickEntryWaiting?.(),
    submitQuickEntry: (text) => window.orvlet.submitQuickEntry?.(text),
    closeQuickEntry: () => window.orvlet.closeQuickEntry?.(),
    takeQuickEntries: () => window.orvlet.takeQuickEntries(),
    getQuickEntryConversation: window.orvlet.getQuickEntryConversation
      ? () => window.orvlet.getQuickEntryConversation()
      : undefined,
    onQuickEntryConversation: window.orvlet.onQuickEntryConversation
      ? (callback) => window.orvlet.onQuickEntryConversation(callback)
      : undefined,
    quickEntryConversationAction: window.orvlet.quickEntryConversationAction
      ? (action) => window.orvlet.quickEntryConversationAction(action)
      : undefined,
    reportQuickEntryConversation: (report) => window.orvlet.reportQuickEntryConversation?.(report),
    onQuickEntryAvailable: (callback) => window.orvlet.onQuickEntryAvailable?.(callback) ?? (() => {}),
    setTitleBarTheme: (theme) => window.orvlet.setTitleBarTheme(theme),
  });
}
