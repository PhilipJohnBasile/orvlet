import type { LocalFontLibrary } from "./open-weight-fonts.js";
import type { LocalTranscriptionPort } from "./local-transcription.js";
/* eslint-disable max-lines -- shared platform contract: centralized declaration of renderer capabilities; browser lifecycle must be kept consistent across desktop/web contract types. */
import type { SshHostCommandResolution } from "./sshHostCommand.js";
import type {
  ClientTransitivePairingRequest,
  ClientTransitivePairingResult,
  PeerEnvironmentsAction,
  PeerEnvironmentsQuery,
  PeerEnvironmentsQueryResult,
  PeerEnvironmentsState,
  RemoteThreadsReadOnlyResult,
} from "./peer-environments.js";
import type {
  ClosePeerPortForwardRequest,
  MapPeerPreviewUrlRequest,
  MapPeerPreviewUrlResult,
  OpenPeerPortForwardRequest,
  PeerPortForward,
} from "./preview-tunnel.js";
import type { MeetingCaptureRead } from "./meetings.js";
import type { TrackedRevisionInput } from "./docx-tracked-revisions.js";
import type {
  DevContainerConnectOptions,
  DockerConnectOptions,
  RemoteTarget,
  SSHConnectOptions,
  WSLConnectOptions,
} from "./remoteTarget.js";
import type {
  LoadCliMcpFromUserDirectoryRequest,
  LoadCliMcpFromUserDirectoryResult,
  MigrateLegacyCommonMcpRequest,
  MigrateLegacyCommonMcpResult,
  SaveCliMcpToUserDirectoryRequest,
  ClaudeCodeMcpServerInfo,
  SetClaudeCodeMcpServerEnabledRequest,
} from "./mcp.js";
import type { AppSettingsPatch } from "./validationAppSettings.js";
import type { FilesFolderListing } from "./files-folder.js";
import type { VoiceAvatarCharacter, VoiceAvatarCharacterChooseResult } from "./voiceAvatarCharacter.js";
import type { Locale } from "./protocol.js";
import type { NotificationSoundRequest, NotificationSoundResponse } from "./notification-sounds.js";
import type {
  SelectedTextAiActionCompletion,
  SelectedTextAiActionRequest,
  SelectedTextAiReplaceOutcome,
} from "./selected-text-ai-actions.js";
import type { BrowserVerificationRevealRequest, BrowserVerificationRevealResult } from "./browser-use/verification.js";
import type { BrowserViewportSize } from "./browser-use/command-metadata.js";
import type { BrowserViewSetColorSchemeRequest } from "./browser-use/color-scheme.js";
import type {
  UserChromeExtensionPairing,
  UserChromeStatus,
} from "./browser-use/user-chrome.js";
import type {
  ComputerUsePermissionKind,
  ComputerUsePreviewFrame,
  ComputerUsePreviewState,
  ComputerUseStatus,
} from "./computerUse.js";
import type { LinkPreviewResult } from "./linkPreview.js";
import type { MediaFetchResult } from "./mediaFetch.js";
import type { SshAgentKeyList, SshTouchIdAgentStatus } from "./sshTouchIdAgent.js";
import type { SshSecureEnclaveKeyAction, SshSecureEnclaveKeysResult } from "./sshSecureEnclave.js";
import type { OrvletPromptCacheEncryptionStatus } from "./orvlet-engine-prompt-cache-key.js";
import type { OrvletEngineFlintCheckpoints, OrvletFlintCheckpointsUpdate } from "./orvlet-engine-flint-checkpoints.js";
import type { MeetingNotesDiscardResult, MeetingNotesTranscribeResult } from "./meetingNotes.js";
import type { TrashTaskRecordRequest, TrashTaskRecordResult } from "./task-record-trash.js";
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
import type { TranscriptAlignmentFileResult } from "./transcriptAlignmentFile.js";
import type {
  DocumentScanCameraCaptureRequest,
  DocumentScanCameraCaptureResult,
  DocumentScanCameraListResult,
  DocumentScanChooseRequest,
  DocumentScanChooseResult,
  DocumentScanDiscardRequest,
  DocumentScanProgress,
  DocumentScanRunRequest,
  DocumentScanRunResult,
  DocumentScanSaveResult,
} from "./document-scan.js";
import type { AppshotDelivery } from "./appshots.js";
import type {
  CollabAttachment,
  CollabGuestPrompt,
  CollabGuestPromptResult,
  CollabGuestRole,
  CollabPeerPostResult,
  CollabPeerState,
  CollabStartRequest,
  CollabState,
  CollabTaskReport,
} from "./collab.js";
import type { CollabDocClose, CollabDocMessages, CollabDocOpen } from "./collab-coedit.js";
import type { CollabInboxCancel, CollabInboxHoldResult, CollabInboxUpload } from "./collab-inbox.js";
import type {
  LanRelayFeature,
  LanRelayIssueCodeRequest,
  LanRelayNotifyRequest,
  LanRelayRequest,
  LanRelayResult,
  LanRelayRevokeRequest,
  LanRelayStartRequest,
  LanRelayState,
} from "./lan-relay.js";
import type {
  ProjectShareRequest,
  ProjectShareResult,
  ProjectShareRole,
  ProjectShareStartRequest,
  ProjectShareState,
  ProjectShareTaskReport,
} from "./projectShare.js";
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
  EngineSpeechRequest,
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
  VoiceStartResult,
  VoiceStatus,
} from "./voiceInput.js";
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
import type {
  VoiceConversationEvent,
  VoiceConversationStartResult,
  VoiceMicState,
  VoiceModeShortcutStatus,
  VoiceModeToggleEvent,
  VoiceWakeEvent,
} from "./voiceConversation.js";
import type { AppleConnectorId, AppleConnectorsStatus } from "./appleConnectors.js";
import type { ExternalEditorResult } from "./externalEditor.js";
import type { EngineReasoningEndRequest, EngineReasoningEndResult } from "./orvlet-engine.js";
import type { TrainingRequest, TrainingResult } from "./train-and-export/index.js";
import type { SpecialistRoutingRequest, SpecialistRoutingResult } from "./specialist-workbench.js";
import type { PendingOrvletShareLink } from "./orvlet-links.js";
import type {
  MobileDeviceScreenCapture,
  MobileDeviceScreenCaptureRequest,
  MobileDeviceScreenInputRequest,
  MobileDeviceScreenInputResult,
  MobileDeviceScreenList,
  MobileDeviceScreenStreamEvent,
  MobileDeviceScreenStreamResult,
  MobileDeviceScreenStreamStartRequest,
} from "./mobile-devices.js";
import type {
  FramebufferConnectRequest,
  FramebufferConnectResult,
  FramebufferEvent,
  FramebufferKeyInput,
  FramebufferPointerInput,
} from "./framebuffer.js";
import type { BrowserDownloadEntry } from "./browserSitePermissions.js";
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
import type { DemonstrationDocument, DemonstrationStartOptions, DemonstrationStartResult, DemonstrationStatus } from "./demonstration.js";
import type { ShortcutCommandId } from "./shortcutCommands.js";
import type {
  OpenTaskWindowRequest,
  PendingQuickEntry,
  QuickEntryConversationAction,
  QuickEntryConversationReport,
  QuickEntryConversationView,
  QuickEntryImage,
  QuickEntryPreset,
  QuickEntryStatus,
  QuickEntryStatusContext,
  QuickEntryTarget,
  SplitViewMenuState,
  TaskWindowViewRequest,
} from "./desktopWindows.js";
import type {
  OpenAtLoginState,
  TaskNotificationAction,
  TaskNotificationActionResult,
  TaskNotificationActions,
  WindowTaskMenuSummary,
} from "./desktopNativeEdges.js";
import type {
  RemoteControlAction,
  RemoteControlActionResult,
  RemoteControlConfig,
  RemoteControlStart,
  RemoteControlStartProjectInput,
  RemoteControlStartResult,
  RemoteControlState,
  RemoteControlTaskDetailReport,
  RemoteControlTaskList,
  RemoteControlWindowState,
} from "./remoteControl.js";
import type { RemoteArtifactShareInput, RemoteControlArtifactRequest, RemoteControlArtifactResult } from "./remoteControlArtifacts.js";
import type { TaskShareCreateInput, TaskShareReadRequest, TaskShareReadResult, TaskShareState } from "./taskShare.js";
import type {
  McpBridgeConfig,
  McpBridgeState,
  McpBridgeWindowRequest,
  McpBridgeWindowResponse,
} from "./mcp-bridge.js";
import type { CliLinkRequest, CliLinkResult, CliLinkState } from "./cli-link.js";
import type { McpBonjourBrowseResult } from "./mcp-bonjour.js";
import type { BundledMcpServer } from "./mcp-bundled-servers.js";
import type { OrvletEngineClusterDiscoveryResult } from "./orvlet-engine-cluster-discovery.js";
import type { MlxRingCommand, MlxRingCommandResult, MlxRingState } from "./orvlet-engine-mlx-ring.js";
import type { LocalInferenceDiscoveryResult } from "./local-inference-discovery.js";
import type { SidecarsCommand, SidecarsCommandResult, SidecarsState } from "./sidecars.js";
import type { ApiToolWindowRequest, ApiToolWindowResponse } from "./engine-api-tools.js";
import type { ApiVideoWindowRequest, ApiVideoWindowResponse } from "./engine-api-videos.js";
import type {
  MessagingChannelsCommand,
  MessagingChannelsCommandResult,
  MessagingChannelsState,
  MessagingChannelsTaskReport,
  MessagingChannelsWindowRequest,
  MessagingChannelsWindowResponse,
  MessagingChannelsWindowState,
} from "./messaging-channels.js";
import type {
  ShortcutSearchRequest,
  SpotlightConfig,
  SpotlightState,
  SpotlightTaskReport,
} from "./shortcuts-spotlight.js";
import type { WhatsNewInfo } from "./whats-new.js";
import type { TraceSummaryResult } from "./trace-summary.js";
import type { OtherAgentScanResult } from "./other-agent-usage.js";
import type { OpenSourceLicenseDetail, OpenSourceLicenseList } from "./open-source-licenses.js";
import type { UpdateCheckResult, UpdateDownloadResult, UpdateFeedChannel, UpdateFileActionResult } from "./release-feed.js";
import type { KeypadStatus } from "./hardware-keypad.js";
import type { WakeSchedulerState } from "./wake-scheduler.js";
import type { BleBuddyState } from "./ble-buddy.js";
import type { CompanionPetState, CompanionReport } from "./companion-pet.js";
import type { PerformanceTraceAction, PerformanceTraceState } from "./performance-trace.js";
import type {
  SupportBundleDraftSaveRequest,
  SupportBundleDraftSaveResult,
  SupportBundleOpenResult,
  SupportBundlePickedFiles,
  SupportBundlePreview,
  SupportBundlePreviewRequest,
  SupportBundleSaveRequest,
  SupportBundleSaveResult,
  SupportBundleTriageExport,
} from "./support-bundle.js";
import type { LmStudioCliLoadRequest } from "./lmStudioSpeculativeLoad.js";
import type { NotificationSoundChoice } from "./notification-sounds.js";

export interface TaskNotificationPayload {
  taskId: string;
  status: "completed" | "failed" | "permission_request" | "elicitation_request" | "feedback_update";
  requestId?: string;
  title: string;
  body: string;
  /** Optional small PNG/JPEG data URL for native alerts. */
  thumbnail?: string;
  /** Buttons and reply the notification offers (macOS); see specs/native-desktop-edges.md. */
  actions?: TaskNotificationActions;
  /** Resolved per-event delivery preferences for native shells that do not read settings directly. */
  deliverWhenActive?: boolean;
  playSound?: boolean;
  soundChoice?: NotificationSoundChoice;
  dockBounce?: boolean;
}

/** Renderer → Main: ask the user to verify before a high-risk approval. */
export interface HighRiskApprovalVerificationRequest {
  /** Completes "Orvlet wants to …" in the Touch ID prompt, e.g. "approve a shell command". */
  reason: string;
}

export interface HighRiskApprovalVerificationResult {
  approved: boolean;
  /** How the user was verified; `unavailable` when no window could show a confirmation. */
  method: "touch-id" | "biometrics-or-companion" | "device-owner" | "confirm" | "unavailable";
  hardwareProof?: "disabled" | "unavailable" | "failed" | "local-signature-verified";
}

/** Main looks up the tab for a given browser-use site and delivers operations to its origin renderer. */
export interface BrowserViewOperationPayload {
  workspaceKey: string;
  remoteSessionId?: string;
  sessionId: string;
  tabId: string;
  browserId: string;
  browserGeneration: number;
  /** When the current model command opens, activates, or switches the browser layout, the renderer must rebuild its resize observation baseline. */
  resetsResizeBaseline?: boolean;
}

export type BrowserTabResidencyState =
  | "live-visible"
  | "live-background"
  | "suspend-pending"
  | "suspended"
  | "restoring";

/** Only for restoring the guest's initial residence on the first navigation entry that has not yet been committed. */
export const BROWSER_VIEW_RESTORE_BOOTSTRAP_URL = "orvlet-browser-restore://pending";

/** Renderer-reported tab shell evidence; windowId must be connected by main to a reliable IPC sender. */
export interface BrowserViewResidencyReportPayload {
  tabId: string;
  workspaceKey: string;
  remoteSessionId?: string;
  sessionId: string;
  selected: boolean;
  visible: boolean;
  currentTask: boolean;
  loading: boolean;
  restoreUrl?: string | null;
  title?: string | null;
  faviconUrl?: string | null;
}

export interface BrowserViewResidencyTransitionPayload {
  tabId: string;
  workspaceKey: string;
  remoteSessionId: string | undefined;
  sessionId: string;
  browserId: string;
  browserGeneration: number;
  generation: number;
  residency: Extract<
    BrowserTabResidencyState,
    "live-visible" | "live-background" | "suspended" | "restoring"
  >;
}

/** Narrow request for a temporary floating preview of the selected attached agent browser tab. */
export interface BrowserPictureInPictureRequest {
  tabId: string;
  workspaceKey: string;
  remoteSessionId?: string;
  sessionId: string;
}

export type BrowserPictureInPictureToggleResult = "opened" | "closed" | "unavailable";

export interface BrowserViewCloseTabRequest {
  tabId: string;
  workspaceKey: string;
  remoteSessionId?: string;
  sessionId: string;
}

export const LOCAL_MEDIA_PREVIEW_SCHEME = "orvlet-media";

export function buildLocalMediaPreviewUrl(path: string): string {
  const url = new URL(`${LOCAL_MEDIA_PREVIEW_SCHEME}://local/preview`);
  url.searchParams.set("path", path);
  return url.toString();
}

/**
 * main→renderer close notification.
 *
 * The previous payload had only tabId, so the renderer looked only in the side pane of the "active" workspace;
 * if the user switched to another workspace, the notification was silently dropped, leaving a persistent tab that could not be closed in that workspace.
 * After adding owner scope, the renderer can go directly to the corresponding workspace's side pane and remove the tab there.
 * scope field default: for a recovery orphan, only tabId is routed internally, and the renderer falls back to the "current workspace" behavior.
 */
export interface BrowserViewCloseTabNotification {
  tabId: string;
  workspaceKey?: string;
  remoteSessionId?: string;
  sessionId?: string;
  reason?: "recovery-orphan";
}

/** Recovering the first logical shell; the renderer does not mount every guest at startup. */
export interface BrowserViewRestoredTabShell {
  tabId: string;
  workspaceKey: string;
  remoteSessionId?: string;
  sessionId: string;
  browserId: string;
  browserGeneration: number;
  origin: "agent" | "user";
  restoreUrl: string | null;
  title: string | null;
  faviconUrl: string | null;
  openedAt: number;
  lastSelectedAt: number | null;
  /** The browser profile Main decides for the tab, as a new tab's ready event carries it. */
  partition?: string;
}

export interface BrowserViewRestoreTabsRequest {
  workspaceKey: string;
  remoteSessionId?: string;
  sessionId?: string;
}

/** Main forwards agent viewport changes to the origin renderer of the target tab. */
export interface BrowserViewViewportChangedPayload extends BrowserViewOperationPayload {
  viewport: BrowserViewportSize | null;
}

// The old 1500ms budget is not enough on slow machines or background windows to wait for continuous stability; main and renderer
// Share this default value and pass the actual coverage value in the prepare payload, so both ends don't shift the deadline again.
export const BROWSER_SCREENSHOT_SURFACE_PREPARE_TIMEOUT_MS = 3_000;

/** The image/recording preview ratio requested by the renderer; when missing, the user's current preview ratio is followed. */
export type BrowserViewSurfaceScaleMode = "current" | "unscaled";

/** Main request owner renderer preparing the backdrop before screening the synthesized guest surface. */
export interface BrowserViewScreenshotSurfacePreparePayload extends BrowserViewOperationPayload {
  requestId: string;
  /** Main-derived original human shell owner; execution sessionId remains unchanged. */
  surfaceOwnerSessionId?: string;
  webContentsId: number;
  viewport: BrowserViewportSize;
  /** Guest viewport metrics are unused; the planned compensation preserves the original real behavior when absent (including recording). */
  viewportMode?: "natural" | "emulated";
  /** `unscaled` only when the lease keeps the surface at 100% throughout its lifecycle; do not write back a fit/fixed ratio to users. */
  surfaceScaleMode?: BrowserViewSurfaceScaleMode;
  /** The preparation time actually used; when the old-time payload has no renderer, fall back to the shared default value. */
  timeoutMs?: number;
}

/** The owner renderer confirms that the target guest's logical viewport keeps a stable ratio to the original preview surface. */
export interface BrowserViewScreenshotSurfaceReadyPayload extends BrowserViewScreenshotSurfacePreparePayload {
  surfaceScale: number;
}

/** Main Notification owner renderer Release the temporary background screenshots of the synthetic surface. */
export type BrowserViewScreenshotSurfaceReleasePayload = Omit<
  BrowserViewScreenshotSurfacePreparePayload,
  "viewport" | "viewportMode" | "surfaceScaleMode" | "timeoutMs"
>;

export type BrowserGuestAttachRejectReason =
  | "not-found"
  | "destroyed"
  | "not-webview"
  | "closed"
  | "window-mismatch"
  | "workspace-mismatch"
  | "session-mismatch"
  | "remote-session-mismatch"
  | "residency-suspended"
  | "residency-generation-mismatch";

/** Renderer Reported guest after main Returning linked results; refusal cannot be more concealed as unreturn ready timeout. */
export type BrowserGuestAttachResult =
  | { ok: true; guestGeneration: number }
  | { ok: false; reason: BrowserGuestAttachRejectReason; recoveryRequested: boolean };

/** Installed Editor/Terminal Information */
export interface EditorInfo {
  /** The Editor Identification (e.g. "vscode", "zed", "terminal") */
  id: string;
  /** Showing the name */
  name: string;
  /** The symbol base64 data URL */
  iconDataUrl: string;
}

export type OpenInEditorRemoteTarget =
  | Pick<SSHConnectOptions, "kind" | "host" | "port" | "username" | "sshConfigAlias">
  | Pick<WSLConnectOptions, "kind" | "distro" | "user">
  | Pick<DockerConnectOptions, "kind" | "container">
  | Pick<DevContainerConnectOptions, "kind" | "workspaceFolder">;

export interface OpenInEditorOptions {
  remoteTarget?: OpenInEditorRemoteTarget;
  workspaceIdentity?: string;
  pathKind?: "file" | "directory";
  /** 1-based line of a file to open at, for editors that support it (specs/external-editor.md). */
  line?: number;
  /** 1-based column, used only with `line`. */
  column?: number;
}

export interface CreateTempTextAttachmentRequest {
  text: string;
  filename?: string;
  /** Row 3142: when set, the file holds these bytes (base64) instead of `text`, and keeps the filename extension. */
  base64?: string;
  mimeType?: string;
}

export interface CreateTempTextAttachmentResult {
  filename: string;
  localPath: string;
  mimeType: string;
  sizeBytes: number;
}

/** Row 3133: the host converts a HEIC/HEIF image to JPEG, or downscales an oversize image, into a temp file. */
export interface PrepareImageAttachmentRequest {
  sourcePath: string;
  /** The image size limit in bytes; a larger image is downscaled until it fits. */
  maxBytes: number;
  /** Convert even when the image is small enough (HEIC/HEIF). */
  forceJpeg?: boolean;
}

export interface PrepareImageAttachmentResult {
  filename: string;
  localPath: string;
  mimeType: "image/jpeg" | "image/png";
  sizeBytes: number;
  width: number;
  height: number;
  /** What the host did, for the composer notice. */
  action: "converted" | "downscaled" | "unchanged";
  originalWidth: number;
  originalHeight: number;
}

export type SaveFileRequest =
  | {
      data: ArrayBuffer;
      sourceUrl?: never;
      suggestedName: string;
    }
  | {
      data?: never;
      sourceUrl: string;
      suggestedName: string;
    };

export interface SaveFileResult {
  canceled?: boolean;
  error?: string;
  path?: string;
  success: boolean;
}

export interface PrintPageToPdfResult {
  success: boolean;
  /** PDF byte ; success The time exists */
  data?: ArrayBuffer;
  /** "print_in_progress" | "print_failed" */
  error?: string;
}

export interface PrintDocumentRequest {
  /** Optional title for the print job. */
  title?: string;
  /** Optional print-only HTML document; when omitted, prints the current printable surface. */
  html?: string;
}

export interface PrintDocumentResult {
  success: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface LocalQuickLookThumbnailRequest {
  path: string;
  maxEdgePx?: number;
}

export interface LocalQuickLookThumbnailResult {
  ok: boolean;
  dataUrl?: string;
  width?: number;
  height?: number;
  error?: string;
}

export function createOpenInEditorRemoteTarget(target: RemoteTarget): OpenInEditorRemoteTarget {
  switch (target.kind) {
    case "ssh":
      // openInEditor Only need to build VS Code Remote-SSH URI the connection identification,
      // Shouldn’t take password/privateKeyPassphrase The field continues to pass renderer/preload/main IPC.
      return {
        kind: "ssh",
        host: target.host,
        port: target.port,
        username: target.username,
        ...(target.sshConfigAlias?.trim() ? { sshConfigAlias: target.sshConfigAlias.trim() } : {}),
      };
    case "wsl": {
      const user = target.user?.trim();
      return {
        kind: "wsl",
        distro: target.distro,
        ...(user ? { user } : {}),
      };
    }
    case "docker":
      return {
        kind: "docker",
        container: target.container,
      };
    case "devcontainer":
      return {
        kind: "devcontainer",
        workspaceFolder: target.workspaceFolder,
      };
  }
}

export interface WSLDistro {
  name: string;
  isDefault: boolean;
  state: string;
  version: 1 | 2 | null;
}

export interface DockerContainerInfo {
  id: string;
  image: string;
  name: string;
  state: string;
  status: string;
}

export interface SSHConfigAliasOption {
  alias: string;
  host?: string;
  port?: number;
  username?: string;
  privateKeyPath?: string;
  /** The alias's ProxyJump value from ~/.ssh/config, when set (read-only). */
  proxyJump?: string;
  source?: string;
}

export interface OrvletStdioTapDevState {
  enabled: boolean;
  visible: boolean;
  logDir: string;
  statePath: string;
}

export type DesktopTitleBarTheme = "light" | "dim" | "dark" | "system";

export interface WindowScreenshotResult {
  dataBase64: string;
  filename: string;
  contentType: string;
  size: number;
}

export type BrowserCookieImportSource = "chromium" | "safari" | "firefox";

export const BROWSER_COOKIE_IMPORT_SOURCES: readonly BrowserCookieImportSource[] = [
  "chromium",
  "safari",
  "firefox",
];

export interface BrowserDataImportRequest {
  source?: BrowserCookieImportSource;
}

export type ChromeBrowserDataImportError =
  | "chrome_import_blocked_by_administrator"
  | "chrome_profile_not_found"
  | "chrome_profile_ambiguous"
  | "chrome_executable_not_found"
  | "chrome_cookie_access_denied"
  | "chrome_cookie_protection_unsupported"
  | "chrome_profile_locked"
  | "chrome_local_storage_import_failed"
  | "chrome_import_not_supported"
  | "chrome_browser_data_import_unavailable"
  | "chrome_data_import_failed"
  | "chrome_default_profile_not_found"
  | "safari_cookies_not_found"
  | "safari_import_not_supported"
  | "firefox_profile_not_found"
  | "firefox_profile_ambiguous"
  | "firefox_profile_locked"
  | "browser_import_full_disk_access_required"
  | "browser_import_windows_unsupported";

/** Browser data import returns only aggregate counts and status; cookie/LocalStorage values and secrets never cross IPC. */
export interface ChromeBrowserDataImportResult {
  success: boolean;
  source?: BrowserCookieImportSource;
  cookies: {
    imported: number;
    skipped: number;
    failed: number;
    /** Row 3215: count of skipped partitioned cookies (included in `skipped`). */
    partitionedSkipped?: number;
  };
  localStorage: {
    originsImported: number;
    entriesImported: number;
    originsSkipped: number;
    originsFailed: number;
    error?: ChromeBrowserDataImportError;
  };
  /** Non-fatal warnings; never includes absolute profile paths or site data. */
  issues?: ChromeBrowserDataImportError[];
  error?: ChromeBrowserDataImportError;
}

export interface EmbeddedBrowserDataClearResult {
  success: boolean;
  error?: string;
}

export interface WindowControlsOverlayMetrics {
  leftPaddingPx?: number;
  rightPaddingPx?: number;
  titleBarHeightPx?: number;
}

export interface WindowControlsOverlayReadyPayload {
  zoomLevel: number;
  metrics: WindowControlsOverlayMetrics;
}

export interface DesktopZoomState {
  zoomLevel: number;
}

export interface DesktopWindowChromeState {
  isMaximized: boolean;
  /** Local host macOS major version, or null if not macOS or unavailable. */
  macOSMajorVersion?: number | null;
  supportsNativeRoundedCorners: boolean;
}

export interface RemoteServiceSession {
  sessionId: string;
}

export interface RemoteConnectionRuntimeLog {
  label: string;
  requestId?: string;
  sessionId?: string;
  level: "info" | "warn" | "error";
  source: string;
  message: string;
  timestamp: string;
  /**
   * Set once per SSH connection that runs a remote keeper: whether it rejoined a server that kept
   * running (`resumed`) or started a new one (specs/ssh-remote-workspaces.md).
   */
  keeper?: { resumed: boolean; detachedMs?: number };
}

export interface RemoteSessionClosedEvent {
  sessionId: string;
  reason: "host-exit";
  exitCode: number | null;
  signal: string | null;
}

export interface EmbeddedBrowserOpenUrlRequest {
  url: string;
  disposition: "default" | "foreground-tab" | "background-tab" | "new-window" | "other";
  /** to provoke popup of browser-use tab The old version of the event is missing renderer according to the current scope compatible with treatment. */
  workspaceKey?: string;
  remoteSessionId?: string;
  sessionId?: string;
  browserId?: string;
  browserGeneration?: number;
  sourceTabId?: string;
  /**
   * Set by Main when the opener is not a tab the user controls (an agent tab, a claimed user tab):
   * the id the new tab must use, so it inherits the opener's owner (specs/browser-use.md, "Popups
   * inherit their opener's owner").
   */
  popupTabId?: string;
  /**
   * Set by Main when the opener's guest runs in a temporary signed-out session: the nonpersistent
   * partition the popup tab must use, so a popup never falls back to a shared or persistent profile
   * (specs/browser-use.md, "Temporary signed-out sessions").
   */
  partition?: string;
}

export interface ConnectRemoteRequest {
  target: RemoteTarget;
  requestId?: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  connectTrigger?: RemoteWorkspaceConnectTrigger;
}

export interface CancelPendingRemoteConnectionRequest {
  requestId?: string;
}

export interface BindRemoteWorkspaceSessionContextRequest {
  remoteSessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export const DesktopCommandIds = {
  NewTask: "newTask",
  OpenWorkspace: "openWorkspace",
  CloseActiveContext: "closeActiveContext",
  CloseWindow: "closeWindow",
  MinimizeWindow: "minimizeWindow",
  ToggleMaximizeWindow: "toggleMaximizeWindow",
  ToggleFullScreen: "toggleFullScreen",
  ResetWindowSize: "resetWindowSize",
  ResetZoom: "resetZoom",
  ZoomIn: "zoomIn",
  ZoomOut: "zoomOut",
  ShowAbout: "showAbout",
  OpenChangelog: "openChangelog",
  RelaunchApp: "relaunchApp",
  /** Emergency restart after a renderer crash or root error boundary (row 3318). */
  RestartAfterCrash: "restartAfterCrash",
  OpenFeedback: "openFeedback",
  ExportLogs: "exportLogs",
  ToggleDevTools: "toggleDevTools",
  OpenResourceManager: "openResourceManager",
  /** Opens the Resource Manager's Storage tab with the cleanup preview (specs/storage-cleanup.md). */
  OpenStorageCleanup: "openStorageCleanup",
  /** Help ▸ Troubleshooting (specs/native-desktop-edges.md). */
  ShowLogsFolder: "showLogsFolder",
  GenerateDiagnosticReport: "generateDiagnosticReport",
  ToggleGpuAcceleration: "toggleGpuAcceleration",
  /** App menu ▸ Work Offline (specs/offline-mode.md). */
  ToggleOfflineMode: "toggleOfflineMode",
  ClearCacheAndRestart: "clearCacheAndRestart",
  /** Help ▸ Troubleshooting ▸ Restart in Safe Mode / Restart Normally (specs/safe-mode.md). */
  RestartInSafeMode: "restartInSafeMode",
  RestartNormally: "restartNormally",
  ToggleOrvletStdioTapDevProxy: "toggleOrvletStdioTapDevProxy",
  ClearAllData: "clearAllData",
  /** File ▸ New Window (specs/desktop-windows.md). */
  NewWindow: "newWindow",
  /** Window ▸ Always on Top for a popped-out task window (specs/desktop-windows.md). */
  ToggleTaskWindowAlwaysOnTop: "toggleTaskWindowAlwaysOnTop",
} as const;

export type DesktopCommandId = (typeof DesktopCommandIds)[keyof typeof DesktopCommandIds];

/**
 * Platform operating interface — alternative direct access window.orvlet
 *
 * Requirements for the accommodation environment ( Electron main / Web server)involvement of operations.
 * Desktop and Web each of them offers different achievements, UI The layer consumes through this interface.
 *
 * Design principle: only put on"It must cross the boundaries of the process and is not suitable for doing it RPC service"The operation,
 * for example native dialog, Window life cycle control.
 * Business services (documents, terminals, certificates, etc.) IServiceAccessor of RPC The canal.
 */
/** Why a remote workspace connection was requested; carried by the connect request itself. */
export type RemoteWorkspaceConnectTrigger = "new" | "reconnect" | "restore";

/** The outcome of End all (Settings → Orvlet Engine). */
export interface EndAllProviderHostsResult {
  /** Kept engines and kept external agents ended. */
  ended: number;
  /** Kept external agents still running afterwards (busy, or not ending); End all can be tried again. */
  agentsStillRunning: number;
}

export type PlatformEncryptedModelVaultState = "locked" | "mounted" | "unavailable";

export interface PlatformEncryptedModelVaultSummary {
  readonly id: string;
  readonly imagePath: string;
  readonly state: PlatformEncryptedModelVaultState;
  readonly mountPath?: string;
  readonly detail?: string;
}

export interface PlatformEncryptedModelVaultList {
  readonly available: boolean;
  readonly vaults: readonly PlatformEncryptedModelVaultSummary[];
}

/** One approved remote MCP client as Settings shows it (specs/remote-mcp-oauth.md). */
export interface RemoteMcpClientSummary {
  grantId: string;
  clientName: string;
  returnOrigin: string;
  redirectUri: string;
  approvedBy: { kind: "pairingCode" } | { kind: "browserSession"; deviceName: string };
  approvedAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  /** Access mode and scope the user chose (row 3061). Read-only until the user changes it. */
  access: { mode: "read" | "supervised" | "full"; workspaces: string[]; launched: string[] };
}

/** The app lock's optional second factor (specs/app-lock-totp.md, row 3238). */
export interface AppLockTotpStatusView {
  enrolled: boolean;
  pending: boolean;
  backupCodesRemaining: number;
  lockedUntil: number;
}
export interface AppLockTotpEnrollment {
  secret: string;
  groupedSecret: string;
  uri: string;
}

/** What the user picks for one client. */
export interface RemoteMcpAccessChoice {
  mode: "read" | "supervised" | "full";
  workspaces: string[];
}

/** Memory pressure levels emitted by native macOS shells (specs/macos-native-swiftui-wkwebview-shell.md). */
export type PlatformMemoryPressureLevel = "warning" | "critical";

/** Apple Silicon hardware acceleration profile reported by native macOS shells. */
export interface PlatformHardwareAccelerationProfile {
  chipBrand: string;
  chipGeneration: string;
  chipTier: string;
  isM5Max128GBFlagship: boolean;
  wiredMemoryBudgetBytes: number;
  primaryModelBudgetBytes: number;
  fimSidecarBudgetBytes: number;
  warmKvCacheRamBytes: number;
  enableMetalIO: boolean;
  enableApple10NAX: boolean;
  enableANEOffload: boolean;
  enablePromptCacheInRAM: boolean;
  prefillChunkSize: number;
  maxSpeculativeDraftTokens: number;
  residencyRefreshIntervalMs: number;
}

/** Local system telemetry snapshot reported by native macOS shells; never uploaded. */
export interface PlatformSystemTelemetry {
  thermalState: "nominal" | "fair" | "serious" | "critical" | "unknown";
  isLowPowerModeEnabled: boolean;
  physicalMemoryBytes: number;
  availableMemoryBytes: number;
  activeProcessorCount: number;
  hardwareProfile?: PlatformHardwareAccelerationProfile;
}

export interface IPlatformService {
  /** Machine-local font library, available in native desktop windows. */
  localFonts?: LocalFontLibrary;

  /** Explicit user copy; rejects if the platform clipboard is unavailable. */
  writeClipboardText?(text: string): Promise<void>;
  /** Can the file selection box of the current platform be returned? agent Available local absolute route */
  canSelectFilePath?: boolean;

  /** Open the system directory selections box, return the selective route or null */
  selectDirectory(): Promise<string | null>;

  /**
   * Desktop: the Files folder setting resolved to an absolute path (empty or relative means the
   * default `~/Documents/Orvlet Files`), created when missing (specs/files-folder.md, row 2517).
   */
  ensureFilesFolder?(setting: string): Promise<string>;
  /** Desktop: the resolved Files folder and its regular files, newest first. */
  listFilesFolder?(setting: string): Promise<FilesFolderListing>;

  /** Desktop: list sanitized encrypted model vault state (specs/encrypted-model-vaults.md). */
  getEncryptedModelVaults?(): Promise<PlatformEncryptedModelVaultList>;
  /** Desktop: create a protected AES-256 APFS vault in a user-selected directory. */
  createEncryptedModelVault?(parentDirectory: string): Promise<PlatformEncryptedModelVaultSummary>;
  /** Desktop: unlock a vault after Touch ID or the Mac password (Secure Enclave key with user presence). */
  unlockEncryptedModelVault?(id: string): Promise<PlatformEncryptedModelVaultSummary>;
  /** Desktop: stop the Orvlet Engine's access and eject an unlocked vault. */
  lockEncryptedModelVault?(id: string): Promise<PlatformEncryptedModelVaultSummary>;
  /** Desktop: authenticate and rotate the key and passphrase of a locked vault. */
  rotateEncryptedModelVault?(id: string): Promise<PlatformEncryptedModelVaultSummary>;
  /**
   * Desktop: row 1633's tensor-parallel serving (specs/orvlet-engine-distributed-tensor-parallel-row-1633.md,
   * "Settings surface"). Main owns rank 0; nothing starts until `startTensorParallel`.
   */
  getTensorParallelState?(): Promise<import("./tensor-parallel.js").TensorParallelState>;
  startTensorParallel?(config: import("./tensor-parallel.js").TensorParallelConfig): Promise<import("./tensor-parallel.js").TensorParallelState>;
  stopTensorParallel?(): Promise<import("./tensor-parallel.js").TensorParallelState>;
  /** One non-streaming chat completion through the serving rank 0. */
  sendTensorParallelPrompt?(request: import("./tensor-parallel.js").TensorParallelPromptRequest): Promise<import("./tensor-parallel.js").TensorParallelPromptResult>;
  /** The layer-sharded baseline (`mlx-ring-generate --placement planner`, rank 0) while serving is stopped. */
  runTensorParallelBaseline?(config: import("./tensor-parallel.js").TensorParallelConfig): Promise<import("./tensor-parallel.js").TensorParallelState>;
  /**
   * Desktop: the Weight-Space Programming workspace (ledger row 3016) — inspect a local weight file,
   * preview or apply a tensor edit, run the bounded Python kernel, save a trace and verify a receipt.
   */
  weightSpace?(request: import("./weight-space/index.js").WeightSpaceRequest): Promise<import("./weight-space/index.js").WeightSpaceResponse>;
  /** Desktop: this Mac's local signals for idle-time tasks, read by Main from powerMonitor (specs/idle-time-tasks.md). */
  getIdleTaskSignals?(): Promise<import("./idle-time-tasks.js").IdleTaskSignals>;
  getBackgroundActivityRequest?(): Promise<import("./background-activity.js").BackgroundActivityRequest | null>;
  onBackgroundActivityRequestChanged?(callback: () => void): () => void;
  /** Desktop: whether this launch is in safe mode and what it skipped (specs/safe-mode.md). */
  getSafeModeState?(): Promise<import("./safe-mode.js").SafeModeState>;
  /**
   * Desktop (macOS local workspaces): read or change Sandbox CA Keychain trust from Electron Main
   * so macOS SecurityAgent / Touch ID authorization prompts present reliably (specs/command-sandbox.md, row 2710).
   */
  getSandboxCertificateAuthority?(): Promise<import("./sandbox-ca.js").SandboxCertificateAuthorityStatus>;
  installSandboxCertificateAuthority?(): Promise<import("./sandbox-ca.js").SandboxCertificateAuthorityChange>;
  rotateSandboxCertificateAuthority?(): Promise<import("./sandbox-ca.js").SandboxCertificateAuthorityChange>;
  removeSandboxCertificateTrust?(): Promise<import("./sandbox-ca.js").SandboxCertificateAuthorityChange>;

  /** Open the system file selection box, return the file path in the select or null */
  selectFile(): Promise<string | null>;

  /** Open the system multi-file selection box, return the file route selected; return the empty set when cancelled */
  selectFiles?(): Promise<string[]>;

  /** Use the host’s original reserve to write the file in the dialog box; Web The end is not achieved */
  saveFileGuarded?(payload: { data: ArrayBuffer; suggestedName: string }, isCurrent: () => boolean | Promise<boolean>): Promise<SaveFileResult>;
  saveFile?(payload: SaveFileRequest): Promise<SaveFileResult>;

  /**
   * using Chromium The engine is present webContents of print The media output is PDF (The Vector Text).
   * Page size is renderer Injected @page CSS The decision ( preferCSSPageSize); only Desktop to realize.
   */
  printPageToPdf?(): Promise<PrintPageToPdfResult>;

  /** Artifact and MCP App sandbox (specs/artifacts.md); only Desktop implements it. */
  artifacts?: import("./artifacts.js").IArtifactPlatform;

  /**
   * From the browser File The objects analyze the host local route; only Desktop preload can be safely implemented.
   * Web/The phone returns null, avoid UI level dependence Electron The non-standard File.path.
   */
  getPathForFile?(file: unknown): string | null;

  /** Converts authorized local media file paths to host URLs for preview rendering. */
  createLocalMediaPreviewUrl?(path: string): string;

  /**
   * Creates a temporary text attachment file in the host ~/.orvlet temporary directory.
   * Write temporary text attachment to the host filesystem via platform proxy, avoiding large text in prompt payloads.
   */
  createTempTextAttachment?(
    payload: CreateTempTextAttachmentRequest,
  ): Promise<CreateTempTextAttachmentResult>;

  /** Row 3133: converts HEIC/HEIF to JPEG and downscales an image over the limit; rejects when it cannot decode. */
  prepareImageAttachment?(payload: PrepareImageAttachmentRequest): Promise<PrepareImageAttachmentResult>;

  /** Checks attached local paths for macOS privacy blocks (specs/attachment-privacy-blocks.md). */
  probeAttachmentAccess?(
    paths: string[],
  ): Promise<import("./attachment-privacy.js").AttachmentAccessProbe[]>;

  /** Opens System Settings ▸ Privacy & Security (Files and Folders by default, or Full Disk Access); only after a user click. */
  openPrivacyAndSecuritySettings?(
    pane?: import("./attachment-privacy.js").PrivacySettingsPane,
  ): Promise<boolean>;

  /** Explicit local LM Studio load using its installed CLI; Electron Main owns the process. */
  loadLmStudioCliModel?(request: LmStudioCliLoadRequest): Promise<void>;

  /** Subscribes to remote connection process logs in the current window, returning a disposer */
  onRemoteConnectionLog(handler: (entry: RemoteConnectionRuntimeLog) => void): () => void;

  /** Subscribes to remote workspace session closed events, returning a disposer */
  onRemoteSessionClosed(handler: (event: RemoteSessionClosedEvent) => void): () => void;

  /** Checks if the directory is open in other windows; if so, activates the window and switches to the tab */
  activateOrSetWorkspace(path: string): Promise<{ activated: boolean }>;

  /** Connects to a remote target (Desktop: in-window remote session; Web: HTTP API) */
  connectRemote(
    options: RemoteTarget,
    requestId?: string,
    context?: {
      workspacePath: string;
      workspaceIdentity?: string;
      connectTrigger?: RemoteWorkspaceConnectTrigger;
    },
  ): Promise<{ success: boolean; error?: string; sessionId?: string }>;

  /** Cancels a pending remote connection in the current window */
  cancelPendingRemoteConnection?(requestId?: string): Promise<void>;

  /**
   * Removes a host's keys from Orvlet's own SSH known_hosts store after an explicit user choice
   * (specs/ssh-host-key-verification.md). Never touches ~/.ssh.
   */
  forgetSshHostKey?(host: string, port: number): Promise<{ removed: number }>;

  /** Binds canonical workspace identity to the created remote logical session. */
  bindRemoteWorkspaceSessionContext?(
    context: BindRemoteWorkspaceSessionContextRequest,
  ): Promise<void>;

  /** Disposes a remote session created in the current window */
  disposeRemoteSession(sessionId: string): Promise<void>;

  /** Checks whether the local Docker daemon is available */
  isDockerAvailable(): Promise<boolean>;

  /** Lists available local WSL distributions */
  listWSLDistros(): Promise<WSLDistro[]>;

  /** Lists accessible Docker containers */
  listDockerContainers(): Promise<DockerContainerInfo[]>;

  /** Lists SSH config host aliases from the local machine */
  listSSHConfigAliases(): Promise<SSHConfigAliasOption[]>;

  /** Runs the SSH form's Host command on this machine and returns the host its output names (row 1931). */
  resolveSshHostCommand?(request: { command: string; username?: string }): Promise<SshHostCommandResolution>;

  /** Reads MCP configuration from the user directory in the host environment. */
  loadMcpFromUserDirectory?(
    payload?: LoadCliMcpFromUserDirectoryRequest,
  ): Promise<LoadCliMcpFromUserDirectoryResult>;

  /** Desktop: MCP servers configured for the terminal Claude Code, read only (specs/mcp-claude-code-reuse.md). */
  listClaudeCodeMcpServers?(): Promise<ClaudeCodeMcpServerInfo[]>;

  /** Desktop: copy one Claude Code MCP server into the Orvlet user config (on) or remove it again (off). */
  setClaudeCodeMcpServerEnabled?(
    request: SetClaudeCodeMcpServerEnabledRequest,
  ): Promise<{ success: boolean; error?: string }>;

  /** Saves MCP user directory configuration in the host environment. */
  saveMcpToUserDirectory?(
    payload: SaveCliMcpToUserDirectoryRequest,
  ): Promise<{ success: boolean; error?: string }>;

  /** Migration of the old version Common MCP Configuration; Only host environment can be performed, mobile remote control passes desktop attachment to send. */
  migrateLegacyCommonMcp?(
    payload?: MigrateLegacyCommonMcpRequest,
  ): Promise<MigrateLegacyCommonMcpResult>;

  /** Open a URL externally; `opened` acknowledges the platform opener, not page-load completion. */
  openExternal(url: string): Promise<{ opened: boolean }>;

  /** Open the feedback entrance, and the platform itself analyzes the final address */
  openFeedback(): Promise<void>;

  /** Subscribe to main The process opens the built-in feedback dialog box event ( Desktop) */
  onOpenFeedbackDialog?(handler: () => void): () => void;

  /** Subscribe to main The process opened my work panel event ( Desktop) */
  onOpenTicketsPanel?(handler: () => void): () => void;

  /** Open the specified route in the System File Manager */
  openInFileManager(path: string): Promise<{ success: boolean; error?: string }>;

  /**
   * Notification sounds that need the desktop (specs/app-ui-refresh-2026-10.md §12): the system
   * sounds, importing an audio file and playing a native sound for a preview. Absent on the web.
   */
  notificationSoundOp?(request: NotificationSoundRequest): Promise<NotificationSoundResponse>;

  /** Use the system default application to open local files; Web The platform is back unsupported. */
  openExternalFile?(path: string): Promise<{ success: boolean; error?: string }>;

  /** Notification main process renderer It is ready, triggering Cache Cold Start deep link Transmitted */
  notifyRendererReady(): void;

  /** Provoking system notifications that match the task status, determined by the host environment whether it really shows */
  triggerHapticFeedback?(pattern: "alignment" | "levelChange" | "generic"): void;
  /** Native desktop: hold or release an idle-sleep power assertion while tasks run. */
  setKeepAwake?(active: boolean): void;
  showTaskNotification(payload: TaskNotificationPayload): void;
  /**
   * Desktop only: verify the user before a high-risk approval (specs/tool-approvals.md, "Touch ID
   * for high-risk approvals"). Touch ID on macOS when available, otherwise a native confirmation.
   * Never replaces the approval itself.
   */
  confirmHighRiskApproval?(
    request: HighRiskApprovalVerificationRequest,
  ): Promise<HighRiskApprovalVerificationResult>;




  /** Sync the current window tab of workspace The path to main Process (for weighting through the window) */
  syncWindowTabs(paths: string[]): void;

  /** Sync the current window unread task The host environment, used for Dock / Task Bar Label Gathering */
  syncWindowUnreadCount(count: number): void;
  /** The current window active task the change; Main Published only at the front window PiP focus. */
  syncActiveTaskSession(sessionId: string | null): void;

  /** Sync needs main Immediate process perception of application settings; Web fallback can be ignored */
  syncAppSettings?(patch: AppSettingsPatch): void;

  /** Quick key set page recording mode switch; desktop end main For this time, the configurable menu can be removed accelerator, Web can be ignored */
  setShortcutRecordingActive?(active: boolean): void;

  /** Temporary chats this window holds (specs/temporary-chat.md); Main asks before quitting. Web ignores it. */
  setTemporaryChatCount?(count: number): void;
  /** The window's temporary chat task ids (specs/browser-memory.md: their browser tabs are private). */
  setTemporaryChatSessions?(sessionIds: string[]): void;

  /** Registers listener for main process requesting focus on a workspace tab, returning a disposer */
  onFocusTab(handler: (path: string) => void): () => void;

  /** Registers listener for main process requesting a new tab, returning a disposer */
  onNewTab(handler: () => void): () => void;

  /** Registers listener for main process requesting to close the active context, returning a disposer */
  onCloseActiveContextRequest?(handler: () => void): () => void;

  /** Registers listener for embedded browser requesting to open a URL, returning a disposer */
  onOpenBrowserUrl?(handler: (request: EmbeddedBrowserOpenUrlRequest) => void): () => void;
  /** Registers listener for when browser view is ready for agent control, returning a disposer */
  onBrowserViewReady?(
    handler: (payload: {
      workspaceKey: string;
      remoteSessionId?: string;
      sessionId: string;
      tabId: string;
      browserId: string;
      browserGeneration: number;
      /** Browser profile partition Main chose for the tab (specs/browser-use.md). */
      partition?: string;
    }) => void,
  ): () => void;

  /** Registers listener for browser view operations, returning a disposer */
  onBrowserViewOperation?(handler: (payload: BrowserViewOperationPayload) => void): () => void;

  /** Toggles browser view visibility for the current browser-use pane */
  onBrowserViewVisibility?(
    handler: (payload: {
      visible: boolean;
      intent?: "agent" | "human-reveal";
      verificationId?: string;
      workspaceKey: string;
      remoteSessionId: string | undefined;
      sessionId: string;
      tabId?: string;
      browserId: string;
      browserGeneration: number;
    }) => void,
  ): () => void;

  /** Synchronizes viewport size changes between agent setViewportSize and renderer resize events */
  onBrowserViewViewportChanged?(
    handler: (payload: BrowserViewViewportChangedPayload) => void,
  ): () => void;

  /** Registers callback before screenshot capture to prepare guest surface, returning a disposer */
  onBrowserViewScreenshotSurfacePrepare?(
    handler: (payload: BrowserViewScreenshotSurfacePreparePayload) => void,
  ): () => void;

  /** Registers callback after screenshot capture to release guest surface, returning a disposer */
  onBrowserViewScreenshotSurfaceRelease?(
    handler: (payload: BrowserViewScreenshotSurfaceReleasePayload) => void,
  ): () => void;

  /** Reports when target guest screenshot composite surface is ready during animations */
  browserViewScreenshotSurfaceReady?(payload: BrowserViewScreenshotSurfaceReadyPayload): void;

  onBrowserViewCloseTab?(handler: (payload: BrowserViewCloseTabNotification) => void): () => void;

  /** Main process requests renderer to unmount guest while retaining logical shell */
  onBrowserViewSuspend?(
    handler: (payload: BrowserViewResidencyTransitionPayload) => void,
  ): () => void;

  /** Main process requests renderer to remount guest for suspended shell */
  onBrowserViewRestore?(
    handler: (payload: BrowserViewResidencyTransitionPayload) => void,
  ): () => void;

  /** Registers callback when main process triggers a new task, returning a disposer */
  onNewTask(handler: () => void): () => void;

  /** Registers callback when main process requests opening a workspace, returning a disposer */
  onOpenWorkspace(handler: () => void): () => void;

  /**
   * Registers a callback for native menu items that run a window shortcut command
   * (Settings…, Toggle Sidebar, Command Palette, Terminal, Find). Only ids of window-channel
   * shortcut commands are delivered. Returns a disposer.
   */
  onWindowShortcutCommand?(handler: (commandId: ShortcutCommandId) => void): () => void;

  /** Registers callback when deep link opens a local workspace directory directly, returning a disposer */
  onOpenWorkspacePath?(handler: (path: string) => void): () => void;

  /** Registers listener for window fullscreen status changes, returning a disposer */
  onWindowFullscreenChanged(handler: (isFullscreen: boolean) => void): () => void;

  /** Reads current desktop window maximized state and native rounded corner support */
  getDesktopWindowChromeState?(): Promise<DesktopWindowChromeState>;

  /** Registers listener for window maximize and native corner support changes */
  onDesktopWindowChromeStateChanged?(
    handler: (state: DesktopWindowChromeState) => void,
  ): () => void;

  /** Returns current window controls overlay metrics synchronously for initial render */
  getWindowControlsOverlayMetrics?(): WindowControlsOverlayMetrics | null;

  /** Registers listener for window controls overlay metrics changes, returning a disposer */
  onWindowControlsOverlayChanged?(
    handler: (metrics: WindowControlsOverlayMetrics) => void,
  ): () => void;

  /** Gets desktop window zoom level; web fallback returns default zoom level of 0 */
  getDesktopZoomLevel?(): Promise<DesktopZoomState>;

  /** Sets desktop window zoom level (clamped to the host shell's supported range). */
  setDesktopZoomLevel?(zoomLevel: number): Promise<void>;

  /** Registers listener for desktop window zoom level changes, returning a disposer */
  onDesktopZoomLevelChanged?(handler: (state: DesktopZoomState) => void): () => void;

  /** Native shell: updates the native window title (e.g. NSWindow.title in OrvletMac). */
  setWindowTitle?(title: string): Promise<void>;

  /** Native shell: reads local thermal, power, memory, CPU, and Apple Silicon telemetry. */
  getSystemTelemetry?(): Promise<PlatformSystemTelemetry>;

  /** Native shell: subscribes to OS memory pressure warnings (`warning` | `critical`). */
  onMemoryPressure?(handler: (level: PlatformMemoryPressureLevel) => void): () => void;

  /** Native shell: subscribes to validated absolute paths dropped onto the window from Finder. */
  onFilesDropped?(handler: (paths: string[]) => void): () => void;

  /** Registers listener for system notification clicks that navigate to a task, returning a disposer */
  onTaskNotificationClick(handler: (taskId: string) => void): () => void;

  /** Desktop: the user answered from a notification (validated before the handler runs). */
  onTaskNotificationAction?(handler: (action: TaskNotificationAction) => void): () => void;

  /** Desktop: reports what a notification action did, so Main can open the task when needed. */
  reportTaskNotificationActionResult?(result: TaskNotificationActionResult): void;

  /** Desktop: this window's tasks for the Dock menu and the menu bar extra. */
  syncWindowTaskMenuSummary?(summary: WindowTaskMenuSummary): void;

  /** Desktop: Settings → Remote control state (specs/remote-control.md). */
  getRemoteControlState?(): Promise<RemoteControlState>;

  /** Desktop: turns remote control on or off and chooses the address and port. */
  configureRemoteControl?(config: RemoteControlConfig): Promise<RemoteControlState>;

  /** Desktop: opens a pairing session. */
  startRemoteControlPairing?(scopes?: string[], linkCeiling?: "full" | "limited" | "read"): Promise<RemoteControlState>;
  /** Desktop: saved peer environments (specs/peer-environments.md). */
  getPeerEnvironmentsState?(): Promise<PeerEnvironmentsState>;
  peerEnvironmentsAct?(action: PeerEnvironmentsAction): Promise<PeerEnvironmentsState>;
  peerEnvironmentsQuery?(query: PeerEnvironmentsQuery): Promise<PeerEnvironmentsQueryResult>;
  onPeerEnvironmentsStateChanged?(handler: (state: PeerEnvironmentsState) => void): () => void;
  /** Desktop: read-only thread listing from a linked peer environment without mounting a write session. */
  listRemoteThreadsReadOnly?(environmentId: string): Promise<RemoteThreadsReadOnlyResult>;
  /** Desktop: request a 3-minute, single-use transitive pairing code via a full-access peer. */
  brokerPeerTransitivePairing?(request: ClientTransitivePairingRequest): Promise<ClientTransitivePairingResult>;
  /** Desktop: loopback preview tunnel & remote environment port forwarding (specs/preview-loopback-tunnel.md). */
  listPeerPortForwards?(): Promise<PeerPortForward[]>;
  openPeerPortForward?(request: OpenPeerPortForwardRequest): Promise<PeerPortForward>;
  closePeerPortForward?(request: ClosePeerPortForwardRequest): Promise<void>;
  mapPeerPreviewUrl?(request: MapPeerPreviewUrlRequest): Promise<MapPeerPreviewUrlResult>;
  onPeerPortForwardsChanged?(handler: (forwards: PeerPortForward[]) => void): () => void;

  /** Desktop: ends the pairing session. */
  cancelRemoteControlPairing?(): Promise<RemoteControlState>;
  /** Publishes (or removes) the remote control listener on this machine's Tailscale HTTPS name (row 3153). */
  setRemoteControlTailscaleHttps?(enabled: boolean): Promise<RemoteControlState>;

  /** Desktop: revokes a paired device. */
  revokeRemoteControlDevice?(deviceId: string): Promise<RemoteControlState>;
  /** Turns the opt-in phone pages on or off for one paired device (rows 3218-3220); all off by default. */
  onRemoteControlPhoneOp?(handler: (request: import("./remoteControlPhoneOps.js").RemoteControlPhoneOpRequest) => void): () => void;
  reportRemoteControlPhoneOpResult?(result: import("./remoteControlPhoneOps.js").RemoteControlPhoneOpResult): void;
  setRemoteControlPhoneAccess?(deviceId: string, access: { workspace: boolean; schedules: boolean; settings: boolean; answerQuestions: boolean }): Promise<RemoteControlState>;

  /** Desktop: the approved remote MCP clients (specs/remote-mcp-oauth.md); no token or secret. */
  listRemoteMcpClients?(): Promise<RemoteMcpClientSummary[]>;

  /** Desktop: revokes an approved remote MCP client at once; answers the remaining clients. */
  getAppLockTotpStatus?(): Promise<AppLockTotpStatusView>;
  beginAppLockTotpEnrollment?(): Promise<AppLockTotpEnrollment>;
  confirmAppLockTotpEnrollment?(code: string): Promise<{ ok: true; backupCodes: string[] } | { ok: false; message: string }>;
  disableAppLockTotp?(code: string): Promise<{ ok: true } | { ok: false; message: string }>;
  regenerateAppLockTotpBackupCodes?(code: string): Promise<{ ok: true; backupCodes: string[] } | { ok: false; message: string }>;
  checkAppLockTotp?(): Promise<{ ok: true; method: "totp" | "backup" } | { ok: false; cancelled: true }>;
  setRemoteMcpClientAccess?(grantId: string, access: RemoteMcpAccessChoice): Promise<RemoteMcpClientSummary[]>;
  revokeRemoteMcpClient?(grantId: string): Promise<RemoteMcpClientSummary[]>;

  /** Desktop: the Remote control settings state changed. */
  onRemoteControlStateChanged?(handler: (state: RemoteControlState) => void): () => void;

  /** Desktop: whether remote control runs and which of this window's tasks devices read. */
  onRemoteControlWindowState?(handler: (state: RemoteControlWindowState) => void): () => void;

  /** Desktop: this window's task list for paired devices. */
  publishRemoteControlTasks?(list: RemoteControlTaskList): void;

  /** Desktop: the projection of a task a paired device reads. */
  publishRemoteControlTaskDetail?(report: RemoteControlTaskDetailReport): void;

  /** Desktop: an action a paired device asked for (validated before the handler runs). */
  onRemoteControlAction?(handler: (action: RemoteControlAction) => void): () => void;

  /** Desktop: reports what a remote action did. */
  reportRemoteControlActionResult?(result: RemoteControlActionResult): void;

  /** Desktop: replaces the projects paired devices may start tasks in. */
  setRemoteControlStartProjects?(projects: RemoteControlStartProjectInput[]): Promise<RemoteControlState>;

  /** Desktop: a task start a paired device asked for (validated before the handler runs). */
  onRemoteControlStart?(handler: (start: RemoteControlStart) => void): () => void;

  /** Desktop: reports what a relayed task start did. */
  reportRemoteControlStartResult?(result: RemoteControlStartResult): void;

  /** Desktop: shares an artifact version with paired devices (specs/remote-control-shared-artifacts-row1364.md). */
  setRemoteControlArtifactShare?(share: RemoteArtifactShareInput): Promise<RemoteControlState>;

  /** Desktop: stops sharing an artifact; the artifact and its versions stay. */
  revokeRemoteControlArtifactShare?(shareId: string): Promise<RemoteControlState>;

  /** Desktop: a read or a suggested change a paired device asked for (validated before the handler runs). */
  onRemoteControlArtifactRequest?(handler: (request: RemoteControlArtifactRequest) => void): () => void;

  /** Desktop: answers an artifact request. */
  reportRemoteControlArtifactResult?(result: RemoteControlArtifactResult): void;

  /** Desktop: the read-only task links this Mac serves (specs/task-share-read-only-link-row3152.md). */
  getTaskShareState?(): Promise<TaskShareState>;

  /** Desktop: creates a read-only link from this window's open task after explicit consent. */
  createTaskShare?(input: TaskShareCreateInput): Promise<TaskShareState>;

  /** Desktop: stops a read-only link; access ends at once. */
  revokeTaskShare?(shareId: string): Promise<TaskShareState>;

  /** Desktop: the enabled read-only links changed. */
  onTaskShareStateChanged?(handler: (state: TaskShareState) => void): () => void;

  /** Desktop: a loopback reader asked for the projection or one attachment (validated first). */
  onTaskShareReadRequest?(handler: (request: TaskShareReadRequest) => void): () => void;

  /** Desktop: answers a read-only link read. */
  reportTaskShareReadResult?(result: TaskShareReadResult): void;

  /** Desktop: one bounded Bonjour browse for MCP servers; lists only (specs/bonjour-mcp-discovery.md). */
  browseLocalMcpServers?(): Promise<McpBonjourBrowseResult>;

  /** Desktop: MCP servers shipped inside the app, listed only; nothing is started or enabled (specs/media-edit-mcp.md). */
  listBundledMcpServers?(): Promise<BundledMcpServer[]>;

  /** Desktop: explicit, bounded Engine peer discovery; does not connect or authorize a peer. */
  discoverOrvletEnginePeers?(): Promise<OrvletEngineClusterDiscoveryResult>;

  /**
   * Desktop: ring group setup and status (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md,
   * "Ring groups in Settings"). Reading the state never starts a rank; the pairing secret and the API
   * token never reach the renderer.
   */
  getMlxRingState?(): Promise<MlxRingState>;
  /** Desktop: configures, creates a group file, starts or stops this Mac's ranks, or sends a test request; validated in Main. */
  runMlxRingCommand?(command: MlxRingCommand): Promise<MlxRingCommandResult>;
  /** Desktop: the ring group state changed. */
  onMlxRingStateChanged?(handler: (state: MlxRingState) => void): () => void;

  /**
   * Desktop: one bounded Bonjour browse for Ollama / Orvlet Engine endpoints
   * (specs/ollama-endpoint-pools.md); lists only, never probes or saves an endpoint.
   */
  discoverLocalInferenceEndpoints?(): Promise<LocalInferenceDiscoveryResult>;

  /** Desktop: Settings → Sidecars state (specs/sidecars.md). */
  getSidecarsState?(): Promise<SidecarsState>;

  /** Desktop: adds, changes, starts or stops a sidecar; validated in Main. */
  runSidecarsCommand?(command: SidecarsCommand): Promise<SidecarsCommandResult>;

  /** Desktop: the sidecars state changed. */
  onSidecarsStateChanged?(handler: (state: SidecarsState) => void): () => void;

  /** Desktop: Settings → About → Command line (specs/project-theme-cli.md). */
  getCliLinkState?(): Promise<CliLinkState>;
  installCliLink?(request: CliLinkRequest): Promise<CliLinkResult>;
  removeCliLink?(request: CliLinkRequest): Promise<CliLinkResult>;

  /** Desktop: Settings → MCP → Use Orvlet from other apps (specs/mcp-server-mode.md). */
  getMcpBridgeState?(): Promise<McpBridgeState>;

  /** Desktop: turns "Use Orvlet from other apps" on or off. */
  configureMcpBridge?(config: McpBridgeConfig): Promise<McpBridgeState>;

  /** Desktop: the "Use Orvlet from other apps" state changed. */
  onMcpBridgeStateChanged?(handler: (state: McpBridgeState) => void): () => void;

  /** Desktop: this window's bridge host is mounted and answers requests. */
  reportMcpBridgeHostReady?(): void;

  /** Desktop: a bridge request for this window (validated before the handler runs). */
  onMcpBridgeRequest?(handler: (request: McpBridgeWindowRequest) => void): () => void;

  /** Desktop: the answer to a bridge request. */
  respondMcpBridgeRequest?(response: McpBridgeWindowResponse): void;

  /** Desktop: this window answers MCP tool calls from the Engine API (specs/engine-api-mcp-tools.md). */
  reportApiToolHostReady?(): void;
  /** Desktop: an API tool request for this window (validated before the handler runs). */
  onApiToolRequest?(handler: (request: ApiToolWindowRequest) => void): () => void;
  /** Desktop: Main no longer needs an answer (timed out, cancelled, the engine restarted). */
  onApiToolCancel?(handler: (requestId: string) => void): () => void;
  /** Desktop: the answer to an API tool request. */
  respondApiToolRequest?(response: ApiToolWindowResponse): void;
  /** Desktop: claim an approved call before running it; false means do not run it. */
  claimApiToolRequest?(requestId: string): Promise<boolean>;
  /** Desktop: give a claim back; the call waits for the user again until its deadline. */
  unclaimApiToolRequest?(requestId: string): void;

  /** Desktop: this window answers video requests from the Engine API (specs/local-video-endpoint.md, "Engine port"). */
  reportApiVideoHostReady?(): void;
  /** Desktop: an API video request for this window (validated before the handler runs). */
  onApiVideoRequest?(handler: (request: ApiVideoWindowRequest) => void): () => void;
  /** Desktop: the answer to an API video request. */
  respondApiVideoRequest?(response: ApiVideoWindowResponse): void;

  /** Desktop: Settings → Messaging channels state, never a token (specs/messaging-channels.md). */
  getMessagingChannelsState?(): Promise<MessagingChannelsState>;

  /** Desktop: a Settings command for messaging channels. */
  runMessagingChannelsCommand?(command: MessagingChannelsCommand): Promise<MessagingChannelsCommandResult>;

  /** Desktop: the messaging channels state changed. */
  onMessagingChannelsStateChanged?(handler: (state: MessagingChannelsState) => void): () => void;

  /** Desktop: this window's messaging channels host is mounted and answers requests. */
  reportMessagingChannelsHostReady?(): void;

  /** Desktop: a request from a chat for this window (validated before the handler runs). */
  onMessagingChannelsRequest?(handler: (request: MessagingChannelsWindowRequest) => void): () => void;

  /** Desktop: the answer to a messaging channels request. */
  respondMessagingChannelsRequest?(response: MessagingChannelsWindowResponse): void;

  /** Desktop: the tasks whose replies stream to a chat. */
  onMessagingChannelsWindowState?(handler: (state: MessagingChannelsWindowState) => void): () => void;

  /** Desktop: the projection of a watched task. */
  reportMessagingChannelsTask?(report: MessagingChannelsTaskReport): void;
  /** Desktop: version, build and the bundled release notes (specs/whats-new.md). No network. */
  getWhatsNew?(): Promise<WhatsNewInfo>;
  /** Desktop: third-party packages from the generated notices bundled with the app; offline (row 3130). */
  /** Desktop: the user picks a local OTLP/JSON trace file; Main reads it and returns per-span counts, durations and failures (row 3204). */
  summarizeTraceFile?(): Promise<TraceSummaryResult>;
  /** Desktop: tokens from other coding agents' local session histories on this Mac; read-only, no network (row 3117). */
  scanOtherAgentUsage?(options: { sinceMs: number | null }): Promise<OtherAgentScanResult>;
  listOpenSourceLicenses?(): Promise<OpenSourceLicenseList>;
  /** Desktop: the full notice text(s) of one entry from `listOpenSourceLicenses`. */
  getOpenSourceLicenseDetail?(id: string): Promise<OpenSourceLicenseDetail | null>;

  /** Desktop: pick an image for the custom Dock icon; Main validates and copies it (specs/dock-icon-customization.md). */
  chooseCustomDockIcon?(): Promise<{ ok: true } | { ok: false; problem: string }>;
  /** Desktop: the Microsoft Office apps installed in /Applications (specs/office-document-bridge.md). */
  getInstalledOfficeApps?(): Promise<Array<"word" | "excel" | "powerpoint">>;
  /** Desktop: explicit local Office add-in setup. The user manages certificate trust. */
  setupOfficeAddin?(): Promise<{ ok: true; certificatePath: string; installedApps: string[] } | { ok: false; problem: string }>;
  /** Desktop: write a tracked-revision .docx under office-exports/ (specs/docx-tracked-revisions-row1480.md). */
  exportTrackedRevisionDocx?(
    input: TrackedRevisionInput,
    fileName: string,
  ): Promise<
    | { ok: true; export: { outputPath: string; bytes: number; acceptAllText: string[]; rejectAllText: string[] } }
    | { ok: false; problem: string }
  >;
  /** Desktop: opens a local document in that Office app; Main checks app, path and file type. */
  openInOfficeApp?(path: string, appId: "word" | "excel" | "powerpoint"): Promise<{ ok: true } | { ok: false; problem: string }>;
  /** Desktop: hardware keypad keys registered and not registered (specs/hardware-keypad-adapter.md). */
  getHardwareKeypadStatus?(): Promise<KeypadStatus | null>;
  /** Desktop main window: its task counts for the companion pet overlay (specs/companion-pet-overlay.md). */
  reportCompanionPet?(report: CompanionReport): void;
  /** Desktop overlay: the current pet state. */
  getCompanionPetState?(): Promise<CompanionPetState | null>;
  /** Desktop overlay: the pet state changed. */
  onCompanionPetState?(handler: (state: CompanionPetState) => void): () => void;
  /** Desktop overlay: the pet (or, with "reply", the reply bubble) was clicked. */
  activateCompanionPet?(target?: "pet" | "reply"): void;
  /** Desktop: pick an image for a custom pet; Main validates and copies it. */
  chooseCustomCompanionPet?(): Promise<{ ok: true } | { ok: false; problem: string }>;
  /** Desktop: waking the Mac for scheduled tasks (specs/scheduled-tasks.md, "Waking the Mac"). */
  getWakeSchedulerState?(): Promise<WakeSchedulerState>;
  /** Desktop: the user's Schedule wakes click; macOS asks for an administrator password. */
  scheduleWakeNow?(): Promise<WakeSchedulerState>;
  /** Desktop: the user's Remove wakes click; macOS asks for an administrator password. */
  removeScheduledWakes?(): Promise<WakeSchedulerState>;
  /** Desktop: the hardware buddy over Bluetooth LE (specs/ble-hardware-buddy.md). */
  getBleBuddyState?(): Promise<BleBuddyState | null>;
  /** Desktop: scan 10 s for Orvlet Buddy devices (the first scan asks macOS for Bluetooth). */
  scanBleBuddy?(): Promise<BleBuddyState | null>;
  /** Desktop: connect to a device found by the last scan and remember it. */
  connectBleBuddy?(id: string): Promise<BleBuddyState | null>;
  disconnectBleBuddy?(): Promise<BleBuddyState | null>;
  /** Desktop: one check of the signed release feed, only on a click (specs/manual-in-app-updates.md). */
  checkForUpdates?(channel?: UpdateFeedChannel): Promise<UpdateCheckResult>;
  /** Desktop: download and verify the release the last check found; never installs. */
  downloadUpdate?(channel?: UpdateFeedChannel): Promise<UpdateDownloadResult>;
  /** Desktop: show the download in Finder after verifying it again; a changed file is refused. */
  revealDownloadedUpdate?(): Promise<UpdateFileActionResult>;
  /** Desktop: open the disk image after verifying it again; the user installs from it. */
  openDownloadedUpdate?(): Promise<UpdateFileActionResult>;
  /** Desktop (macOS): Command+Q was tapped but did not quit; show how to quit. */
  onQuitChordHint?(handler: () => void): () => void;
  /** Desktop (macOS): install the verified download over this app and restart; progress arrives through onUpdateInstallProgress. */
  installDownloadedUpdate?(): Promise<import("./update-install.js").InstallStartResult>;
  /** Desktop: the automatic update check found a newer verified release; the notice offers Download. */
  onUpdateAvailable?(handler: (update: import("./release-feed.js").AvailableUpdateNotice) => void): () => void;
  /** Desktop: the user dismissed the notice for this version. */
  dismissUpdateNotice?(version: string): Promise<void>;
  onUpdateInstallProgress?(handler: (journey: import("./update-install.js").InstallJourney) => void): () => void;
  /** Desktop: the result of the last install, returned once (it survives the relaunch). */
  consumeUpdateInstallResult?(): Promise<import("./update-install.js").InstallResult | null>;

  /**
   * Desktop: Main asks the window to open a settings section (Help → What's New; the menu bar
   * extra's Engine Monitor… and Local Models Settings…).
   */
  onOpenSettingsSection?(handler: (section: MainSettingsSectionRequest) => void): () => void;

  /** Desktop: the opt-in Spotlight index of recent task titles (specs/shortcuts-and-spotlight.md). */
  getSpotlightState?(): Promise<SpotlightState>;

  /** Desktop: turns the Spotlight index on or off; off removes every indexed item. */
  configureSpotlight?(config: SpotlightConfig): Promise<SpotlightState>;

  /** Desktop: the Spotlight index state changed. */
  onSpotlightStateChanged?(handler: (state: SpotlightState) => void): () => void;

  /** Desktop: this window's recent tasks per project, sent only while the index is on. */
  reportSpotlightTasks?(report: SpotlightTaskReport): void;

  /** Desktop: a Search tasks shortcut asks this window to open the task search. */
  onShortcutOpenSearch?(handler: (request: ShortcutSearchRequest) => void): () => void;

  /** Desktop: starts dragging a local file out of the app (call from `dragstart`). */
  startFileDrag?(absolutePath: string): void;

  /** Desktop: the operating system's Open at login state. */
  getOpenAtLogin?(): Promise<OpenAtLoginState>;

  /** Desktop: registers or removes the login item; resolves with the state read back from the OS. */
  setOpenAtLogin?(enabled: boolean): Promise<OpenAtLoginState>;

  /** Exports logs: packages diagnostics and logs into a zip file and reveals it in the file manager */
  exportLogs(): Promise<{ success: boolean; path?: string; error?: string }>;

  /**
   * Desktop: local support bundle (specs/support-bundle-row-1022.md). Pick earlier exports to add,
   * preview the redacted selection, save exactly that preview into a new folder, and reopen a saved
   * bundle to edit its issue draft. Nothing is uploaded or submitted.
   */
  pickSupportBundleFiles?(): Promise<SupportBundlePickedFiles>;
  previewSupportBundle?(request: SupportBundlePreviewRequest): Promise<SupportBundlePreview>;
  saveSupportBundle?(request: SupportBundleSaveRequest): Promise<SupportBundleSaveResult>;
  /** Row 3170: writes a fresh redacted bundle for guided triage and returns its path, the data root and the app version. */
  exportTriageSupportBundle?(): Promise<SupportBundleTriageExport>;
  openSupportBundle?(): Promise<SupportBundleOpenResult>;
  saveSupportBundleDraft?(request: SupportBundleDraftSaveRequest): Promise<SupportBundleDraftSaveResult>;

  /** User-started, application-wide Electron performance traces; local files only. */
  getPerformanceTraceState?(): Promise<PerformanceTraceState>;
  controlPerformanceTrace?(action: PerformanceTraceAction): Promise<PerformanceTraceState>;
  onPerformanceTraceStateChanged?(listener: (state: PerformanceTraceState) => void): () => void;

  /** Captures a window screenshot for diagnostic feedback; web fallback returns null */
  captureBrowserGuestPage?(
    payload: import("./browser-use/local-preview.js").CaptureBrowserGuestPageRequest,
  ): Promise<import("./browser-use/local-preview.js").CaptureBrowserGuestPageResult>;
  getLocalBrowserPreviewResources?(
    payload: import("./browser-use/local-preview.js").BrowserPreviewResources,
  ): Promise<string[]>;
  loadLocalBrowserPreview?(
    payload: import("./browser-use/local-preview.js").BrowserPreviewNavigation,
  ): Promise<void>;
  captureWindowScreenshot?(): Promise<WindowScreenshotResult | null>;

  /** Attaches <webview> guest; active=true indicates agent commands without a tabId target the current visible page */
  browserViewAttachGuest?(payload: {
    key: string;
    webContentsId: number;
    active?: boolean;
    workspaceKey?: string;
    remoteSessionId?: string;
    /** Owning session ID for the browser tab; keeps tabs scoped to prevent cross-session leaks */
    sessionId?: string;
    residencyGeneration?: number;
  }): Promise<BrowserGuestAttachResult>;

  /** Detaches CDP from previous guest before rebuilding <webview> */
  browserViewDetachGuest?(payload: { key: string; webContentsId: number }): Promise<boolean>;

  /** Explicitly closes a browser tab */
  browserViewCloseTab?(payload: BrowserViewCloseTabRequest): Promise<void>;

  /** Reports residency state (selected, visible, loading) back to main process */
  browserViewReportResidency?(payload: BrowserViewResidencyReportPayload): Promise<void>;

  /** Opens or closes a read-only preview for this selected agent browser tab on desktop. */
  browserViewTogglePictureInPicture?(
    payload: BrowserPictureInPictureRequest,
  ): Promise<BrowserPictureInPictureToggleResult>;

  /** Confirms renderer has unmounted guest for the specified generation */
  browserViewSuspendReady?(payload: { tabId: string; generation: number }): Promise<void>;

  /** Requests main process to restore a suspended tab when selected */
  browserViewRevealVerification?(request: BrowserVerificationRevealRequest): Promise<BrowserVerificationRevealResult>;

  /** The masked credential prompt for a browser tab (specs/browser-credential-fill-v153-row1376.md). */
  onBrowserCredentialFillPrompt?(
    handler: (payload: import("./browser-use/credential-fill.js").BrowserCredentialFillPromptPayload) => void,
  ): () => void;
  /** A browser tab's page observation paused after a credential fill, or resumed. */
  onBrowserCredentialGuard?(
    handler: (payload: import("./browser-use/credential-fill.js").BrowserCredentialGuardPayload) => void,
  ): () => void;
  /** Sends the user's Fill once value (or Cancel) straight to Main; the value never reaches the Host. */
  submitBrowserCredentialFill?(
    request: import("./browser-use/credential-fill.js").BrowserCredentialFillSubmitRequest,
  ): Promise<{ filled: boolean }>;
  /** Saved account names (never passwords) for a pending fill's origin; Main reads the source. */
  getBrowserCredentialSavedAccounts?(
    requestId: string,
  ): Promise<import("./browser-use/credential-fill.js").BrowserSavedAccounts>;
  /** Fills a pending request with a saved password; the password stays in Main. */
  fillBrowserCredentialFromSaved?(
    request: import("./browser-use/credential-fill.js").BrowserCredentialFillFromSavedRequest,
  ): Promise<import("./browser-use/credential-fill.js").BrowserCredentialFillFromSavedResult>;
  /** The human Resume browser access control. */
  resumeBrowserCredentialAccess?(
    request: import("./browser-use/credential-fill.js").BrowserCredentialAccessResumeRequest,
  ): Promise<{ resumed: boolean }>;

  /**
   * Supervised browser sessions (specs/browser-use.md, "Attention supervision (row 1531)"): the
   * user's explicit choice to supervise one task's browser session in this window, or to stop.
   */
  enrollBrowserAttentionSupervision?(
    request: import("./browser-use/attention-supervision.js").BrowserAttentionSupervisionEnrollRequest,
  ): Promise<import("./browser-use/attention-supervision.js").BrowserAttentionSupervisionState>;
  /** The human Resume supervised session control; names the pause and the displayed destination. */
  resumeBrowserAttentionSupervision?(
    request: import("./browser-use/attention-supervision.js").BrowserAttentionSupervisionResumeRequest,
  ): Promise<{
    resumed: boolean;
    refusal?: string;
    state: import("./browser-use/attention-supervision.js").BrowserAttentionSupervisionState;
  }>;
  /** The current supervision state of one session (also pushed on every change). */
  queryBrowserAttentionSupervision?(
    request: import("./browser-use/attention-supervision.js").BrowserAttentionSupervisionQueryRequest,
  ): Promise<import("./browser-use/attention-supervision.js").BrowserAttentionSupervisionState>;
  /** Main pushed a supervision state change for a session of this window. */
  onBrowserAttentionSupervisionState?(
    handler: (payload: import("./browser-use/attention-supervision.js").BrowserAttentionSupervisionState) => void,
  ): () => void;

  browserViewEnsureResident?(payload: BrowserViewCloseTabRequest): Promise<void>;

  /**
   * Opens an explicitly temporary signed-out browser session for a new tab of this window
   * (specs/browser-use.md, "Temporary signed-out sessions"). Main allocates a nonpersistent
   * partition that imports nothing; the tab must use exactly that partition. Desktop only.
   */
  browserViewOpenTemporarySession?(
    payload: import("./browser-use/temporary-session.js").BrowserTemporarySessionOpenRequest,
  ): Promise<import("./browser-use/temporary-session.js").BrowserTemporarySessionOpenResult>;
  /** Ends a temporary session this window opened (explicitly or at its last tab); Main discards its storage. */
  browserViewEndTemporarySession?(
    payload: import("./browser-use/temporary-session.js").BrowserTemporarySessionEndRequest,
  ): Promise<import("./browser-use/temporary-session.js").BrowserTemporarySessionEndResult>;
  /**
   * The separate explicit choice that copies a temporary session's site cookies into the regular
   * browser profile (specs/browser-use.md, "Temporary signed-out sessions"). Nothing else is kept.
   */
  browserTemporarySessionPromote?(
    payload: import("./browser-use/temporary-session.js").BrowserTemporarySessionPromoteRequest,
  ): Promise<import("./browser-use/temporary-session.js").BrowserTemporarySessionPromoteResult>;

  /** Restores persisted browser tab logical shells on workspace/task startup */
  browserViewRestoreTabs?(
    payload: BrowserViewRestoreTabsRequest,
  ): Promise<BrowserViewRestoredTabShell[]>;

  /** Updates guest viewport size; null restores default container sizing */
  browserViewUpdateViewport?(payload: {
    tabId: string;
    viewport: BrowserViewportSize | null;
  }): Promise<void>;

  /**
   * Emulates `prefers-color-scheme` for one browser tab of this window; `scheme: null` restores the
   * system scheme. Rejects an unknown, closed or other-window tab. Desktop only.
   */
  browserViewSetColorScheme?(payload: BrowserViewSetColorSchemeRequest): Promise<void>;

  /**
   * Reports whether the user is actively picking or annotating an element in a browser tab so Main
   * pauses relayed agent `Input.*` actuation against that tab (specs/browser-use.md, row 3292).
   */
  browserViewSetHumanPicking?(
    payload: import("./browser-use/human-picking.js").BrowserViewSetHumanPickingRequest,
  ): Promise<void>;

  /** Performs a one-time import of browser cookies (and Chromium LocalStorage) from the chosen browser into the shared preview profile. */
  importChromeBrowserData?(request?: BrowserDataImportRequest): Promise<ChromeBrowserDataImportResult>;

  /**
   * After a deletion removed entries from this window's localStorage (composer recall, drafts), has
   * the app's localStorage files rewritten so the removed values leave the disk
   * (specs/task-history-deletion.md, "App window storage"). Desktop only.
   */
  purgeLocalStorageResidue?(): Promise<{ purged: boolean; reason?: string; keys?: number }>;

  /** Clears embedded browser storage partition; "cache" retains credentials, "all" clears all site data */
  clearEmbeddedBrowserData?(mode: "cache" | "all"): Promise<EmbeddedBrowserDataClearResult>;

  /** Status of the connection to the user's Chrome (specs/browser-use.md, "Your Chrome"). Desktop only. */
  getUserChromeStatus?(): Promise<UserChromeStatus>;
  /** Starts the installed Chrome with Orvlet's dedicated profile and a loopback debugging port, then connects. */
  launchUserChrome?(): Promise<UserChromeStatus>;
  /** Connects to a Chrome the user started with `--remote-debugging-port=<port>` on this computer. */
  connectUserChrome?(port: number): Promise<UserChromeStatus>;
  /** Starts a short-lived localhost pairing socket and returns its one-time code to this window only. */
  prepareUserChromeExtension?(): Promise<UserChromeExtensionPairing>;
  /** Allows the agent to use one site (origin) in the user's Chrome; nothing is allowed by default. */
  grantUserChromeSite?(site: string): Promise<UserChromeStatus>;
  /** Withdraws the agent's access to one site in the user's Chrome. */
  revokeUserChromeSite?(site: string): Promise<UserChromeStatus>;
  /** Closes the connection; Chrome and its tabs keep running. */
  disconnectUserChrome?(): Promise<UserChromeStatus>;
  /** Registers for connection status changes; returns a disposer. */
  onUserChromeStatus?(handler: (status: UserChromeStatus) => void): () => void;
  /** Open tabs of the paired browser extension; asked only when the user opens the mention panel. */
  listUserBrowserTabs?(): Promise<import("./browser-use/user-chrome.js").UserBrowserTab[]>;
  /** Text of one open tab, only after the user chose to include it. */
  getUserBrowserTabText?(tabId: number): Promise<import("./browser-use/user-chrome.js").UserBrowserPage>;
  /** Registers for user-triggered browser context-menu shares; returns a disposer. */
  onUserBrowserShare?(
    handler: (share: import("./browser-use/user-chrome.js").UserBrowserShare) => void,
  ): () => void;


  /** Queries the count of currently running agent sessions */
  getDesktopSessionActivity?(): Promise<{
    runningAgentSessionCount: number;
  }>;

  /** Gets development stdio tap proxy status */
  getOrvletStdioTapDevState?(): Promise<OrvletStdioTapDevState>;

  /** Indicates whether the app is running in a local development environment */
  isLocalDevelopmentRuntime?: boolean;

  /** Notifies renderer when settings file has changed, prompting snapshot refresh */
  onSettingsChanged?(callback: () => void): () => void;

  /** Registers listener for application locale changes broadcast from main process */
  onApplicationLocaleChanged?(callback: (locale: Locale) => void): () => void;

  /** Gets host system locale; on desktop read by main process, on web returns navigator.language */
  getSystemLocale?(): Promise<Locale>;

  /** Computer Use support and macOS permission state (specs/computer-use.md). Desktop only. */
  getComputerUseStatus?(): Promise<ComputerUseStatus>;
  /** Shows the macOS prompt for a Computer Use permission and returns the re-checked status. */
  requestComputerUsePermission?(kind: ComputerUsePermissionKind): Promise<ComputerUseStatus>;
  /** Opens the System Settings privacy pane for a Computer Use permission. */
  openComputerUsePermissionSettings?(kind: ComputerUsePermissionKind): Promise<void>;
  /** Stops Computer Use immediately: ends in-flight input and interrupts the acting turn. */
  stopComputerUse?(): Promise<void>;
  /** Subscribes to Computer Use status changes pushed by the main process. */
  onComputerUseStatusChanged?(callback: (status: ComputerUseStatus) => void): () => void;
  /** Live preview of the window Computer Use acts on (specs/computer-use.md, "Live preview"). */
  getComputerUsePreviewState?(): Promise<ComputerUsePreviewState>;
  onComputerUsePreviewState?(callback: (state: ComputerUsePreviewState) => void): () => void;
  onComputerUsePreviewFrame?(callback: (frame: ComputerUsePreviewFrame) => void): () => void;
  /** Tells Main whether this window shows the expanded preview panel (refresh frames only then). */
  setComputerUsePreviewWanted?(wanted: boolean): void;
  /** Appshots (specs/appshots.md): shortcut registration state, and captures pushed by Main. macOS desktop only. */
  getAppshotStatus?(): Promise<QuickEntryStatus | null>;
  onAppshotDelivered?(callback: (delivery: AppshotDelivery) => void): () => void;
  /** Screen context for voice mode (specs/voice-screen-context.md): capture for this active voice session. macOS desktop only. */
  captureVoiceScreenContext?(voiceSessionId: string): Promise<AppshotDelivery>;
  /** Meeting notes (specs/meeting-notes.md): pick and transcribe a recording on this Mac. macOS desktop only. */
  /** Main refuses a task whose meeting-notes flow is already in progress in any window. */
  isMeetingCaptureActive?(): Promise<boolean>;
  startMeetingCapture?(request: { includeSystemAudio: boolean; consent: true }): Promise<{ captureId: string }>;
  readMeetingCapture?(request: { captureId: string; stop?: boolean }): Promise<MeetingCaptureRead>;
  /** Main → renderer: the menu bar's meeting transcript start/stop switch (specs/meetings.md, row 2524). */
  onMeetingTranscriptCommand?(callback: (command: import("./meetings.js").MeetingTranscriptCommand) => void): () => void;
  /**
   * Recoverable chat deletes (specs/recoverable-deletes.md): Main writes the task bundle text to a private file and
   * moves it to the OS Trash. Never a permanent delete; a failed move leaves nothing behind. Desktop only.
   */
  trashTaskRecord?(request: TrashTaskRecordRequest): Promise<TrashTaskRecordResult>;
  transcribeMeetingRecording?(taskId: string): Promise<MeetingNotesTranscribeResult>;
  /** Ends the flow; `keep` forgets the recording without the Trash (the notes were not started). */
  discardMeetingRecording?(recordingId: string, options?: { keep?: boolean }): Promise<MeetingNotesDiscardResult>;
  /** `/align-transcript` (specs/local-transcript-alignment.md): Main picks the files and saves word timings. macOS desktop only. */
  alignTranscriptFile?(): Promise<TranscriptAlignmentFileResult>;
  /**
   * Scan document images to a searchable PDF (specs/document-scan-pdf.md). Main opens the native panel,
   * keeps the chosen paths and the job folder, and runs the bundled helper. macOS desktop only.
   */
  chooseDocumentScanImages?(request: DocumentScanChooseRequest): Promise<DocumentScanChooseResult>;
  listDocumentScanCameras?(): Promise<DocumentScanCameraListResult>;
  captureDocumentScanCamera?(request: DocumentScanCameraCaptureRequest): Promise<DocumentScanCameraCaptureResult>;
  runDocumentScan?(request: DocumentScanRunRequest): Promise<DocumentScanRunResult>;
  cancelDocumentScan?(jobId: string): Promise<void>;
  saveDocumentScan?(resultId: string): Promise<DocumentScanSaveResult>;
  discardDocumentScan?(request: DocumentScanDiscardRequest): Promise<void>;
  onDocumentScanProgress?(callback: (progress: DocumentScanProgress) => void): () => void;
  /** Touch ID for SSH keys (specs/touch-id-ssh-auth.md). macOS desktop only. */
  getSshTouchIdAgentStatus?(): Promise<SshTouchIdAgentStatus>;
  /** The user's SSH agent keys (public facts only) and which need Touch ID; signs nothing. */
  listSshTouchIdAgentKeys?(): Promise<SshAgentKeyList>;
  /**
   * Secure Enclave SSH keys (specs/ssh-agent-secure-enclave-v153-row-1155.md): lists them or creates
   * one; public facts only. Creating shows no prompt; each later signature asks for Touch ID. macOS desktop only.
   */
  manageSshSecureEnclaveKeys?(request: SshSecureEnclaveKeyAction): Promise<SshSecureEnclaveKeysResult>;
  /** Encrypted prompt caches (specs/orvlet-engine-cache-and-reasoning.md): status only, never the key. Desktop only. */
  getOrvletPromptCacheEncryption?(): Promise<OrvletPromptCacheEncryptionStatus>;
  /** Replace key: a new key; snapshots sealed with the old one are wiped. Desktop only. */
  rotateOrvletPromptCacheKey?(): Promise<OrvletPromptCacheEncryptionStatus>;
  /** Flint prefill checkpoints (row 2161): status of the loaded Flint model, null when none runs. Desktop only. */
  getOrvletFlintCheckpoints?(): Promise<OrvletEngineFlintCheckpoints | null>;
  /** Changes the checkpoint caps or clears them; returns the new status. Desktop only. */
  setOrvletFlintCheckpoints?(update: OrvletFlintCheckpointsUpdate): Promise<OrvletEngineFlintCheckpoints | null>;
  /** Whether this Mac can satisfy a strict Touch ID app lock; desktop only. */
  getAppLockAvailability?(): Promise<boolean>;
  /**
   * Opens a reviewed message to the user's trusted contact as a draft in Mail, or a new Messages
   * conversation with the text on the clipboard (specs/trusted-contact.md). Main takes the contact
   * from the stored settings and never sends anything. Desktop only.
   */
  prepareTrustedContactDraft?(
    request: import("./trusted-contact.js").TrustedContactDraftRequest,
  ): Promise<import("./trusted-contact.js").TrustedContactDraftResult>;
  /** Link preview card for an http(s) URL, fetched by Main (specs/link-previews.md). Desktop only. */
  fetchLinkPreview?(url: string): Promise<LinkPreviewResult>;
  /** An approved remote image, audio or video URL fetched by Main through the media URL guard (specs/media-url-fetch-guard.md). Desktop only. */
  fetchMediaUrl?(url: string): Promise<MediaFetchResult>;
  /**
   * Ends every kept provider host, including a kept engine in use (specs/persistent-provider-hosts.md),
   * and every kept external agent (specs/external-agents.md); reports kept agents still running.
   */
  endAllProviderHosts?(): Promise<EndAllProviderHostsResult>;
  /** Live session sharing (specs/collab.md). Desktop only. */
  getCollabState?(): Promise<CollabState>;
  startCollab?(request: CollabStartRequest): Promise<CollabState>;
  stopCollab?(): Promise<CollabState>;
  /** Grants or withdraws prompts for one connected guest (specs/collab-coediting-multi-guest-row1247.md). */
  setCollabAllowPrompts?(guestId: string, allow: boolean): Promise<CollabState>;
  /** Removes one connected guest by its authenticated id. */
  removeCollabGuest?(guestId: string): Promise<CollabState>;
  renewCollabCode?(): Promise<CollabState>;
  onCollabStateChanged?(handler: (state: CollabState) => void): () => void;
  /** The sharing window reports the redacted projection of the shared task. */
  publishCollabTask?(report: CollabTaskReport): void;
  onCollabGuestPrompt?(handler: (prompt: CollabGuestPrompt) => void): () => void;
  reportCollabGuestPromptResult?(result: CollabGuestPromptResult): void;
  /** Held guest-request inbox (specs/collab-guest-inbox-row3155.md); only the sharing window. */
  onCollabInboxUpload?(handler: (upload: CollabInboxUpload) => void): () => void;
  onCollabInboxCancel?(handler: (cancel: CollabInboxCancel) => void): () => void;
  reportCollabInboxResult?(result: CollabInboxHoldResult): void;
  /** Co-editing a file with the guest (specs/collab-coediting.md); only the sharing window. */
  openCollabDoc?(request: CollabDocOpen): Promise<boolean>;
  closeCollabDoc?(request: CollabDocClose): void;
  sendCollabDocMessages?(payload: CollabDocMessages): void;
  onCollabDocFromGuest?(handler: (payload: CollabDocMessages) => void): () => void;
  /** Group conversations (specs/collab-group-conversation-row1477.md); only the sharing window. */
  setCollabGuestRole?(guestId: string, role: CollabGuestRole): Promise<CollabState>;
  postCollabHostMessage?(text: string): Promise<CollabState>;
  getCollabAttachmentText?(attachmentId: string): Promise<string | null>;
  /** This Orvlet's pinned join of another host's shared conversation. */
  getCollabPeerState?(): Promise<CollabPeerState>;
  joinCollabPeer?(invitation: string, name?: string): Promise<CollabPeerState>;
  postCollabPeerMessage?(text: string, attachment?: CollabAttachment): Promise<CollabPeerPostResult>;
  getCollabPeerAttachment?(attachmentId: string): Promise<CollabAttachment | null>;
  leaveCollabPeer?(): Promise<CollabPeerState>;
  onCollabPeerStateChanged?(handler: (state: CollabPeerState) => void): () => void;
  /** Member-scoped shared projects (specs/project-share-members-row1478.md). Desktop only. */
  getProjectShareState?(): Promise<ProjectShareState>;
  startProjectShare?(request: ProjectShareStartRequest): Promise<ProjectShareState>;
  stopProjectShare?(): Promise<ProjectShareState>;
  setProjectShareRole?(memberId: string, role: ProjectShareRole): Promise<ProjectShareState>;
  removeProjectShareMember?(memberId: string): Promise<ProjectShareState>;
  renewProjectShareCode?(): Promise<ProjectShareState>;
  /** Binds a member to a policy person (specs/role-budget-administration.md), or unbinds with null. */
  setProjectShareMemberPerson?(memberId: string, personId: string | null): Promise<ProjectShareState>;
  onProjectShareStateChanged?(handler: (state: ProjectShareState) => void): () => void;
  publishProjectShareTask?(report: ProjectShareTaskReport): void;
  onProjectShareRequest?(handler: (request: ProjectShareRequest) => void): () => void;
  reportProjectShareResult?(result: ProjectShareResult): void;
  /** LAN member relay for guardian links and lessons (specs/lan-member-relay.md). Desktop only. */
  getLanRelayState?(): Promise<LanRelayState>;
  startLanRelay?(request: LanRelayStartRequest): Promise<LanRelayState>;
  stopLanRelay?(feature: LanRelayFeature): Promise<LanRelayState>;
  issueLanRelayCode?(request: LanRelayIssueCodeRequest): Promise<{ state: LanRelayState; invitation: string | null }>;
  revokeLanRelayMembers?(request: LanRelayRevokeRequest): Promise<LanRelayState>;
  notifyLanRelayMembers?(request: LanRelayNotifyRequest): void;
  onLanRelayStateChanged?(handler: (state: LanRelayState) => void): () => void;
  onLanRelayRequest?(handler: (request: LanRelayRequest) => void): () => void;
  reportLanRelayResult?(result: LanRelayResult): void;
  /** Optional verified local-source adapter; absent means unavailable, never a remote fallback. */
  localTranscription?: LocalTranscriptionPort;
  /** Voice input support, permissions and language availability (specs/voice-input.md). Desktop only. */
  getVoiceStatus?(language?: string): Promise<VoiceStatus>;
  /** Languages the on-device recognizer supports, installed ones first. */
  listVoiceLanguages?(): Promise<VoiceLanguageOption[]>;
  /** Shows the macOS prompt for a voice permission (only on the user's click) and re-checks. */
  requestVoicePermission?(kind: VoicePermissionKind): Promise<VoiceStatus>;
  /** Opens the System Settings privacy pane for a voice permission. */
  openVoicePrivacySettings?(kind: VoicePermissionKind): Promise<void>;
  /** Asks macOS to download the on-device speech model for a language (explicit user action). */
  installVoiceLanguage?(language: string): Promise<VoiceCommandResult>;
  /** Starts dictation owned by this window; events arrive through onVoiceDictationEvent. */
  startVoiceDictation?(): Promise<VoiceStartResult>;
  stopVoiceDictation?(sessionId: string): Promise<VoiceCommandResult>;
  cancelVoiceDictation?(sessionId: string): Promise<VoiceCommandResult>;
  /** Effective voice language, punctuation and dictation shortcuts (for the Quick Entry panel). */
  getVoicePreferences?(): Promise<VoicePreferences>;
  onVoiceDictationEvent?(callback: (event: VoiceEvent) => void): () => void;
  /** Starts voice conversation mode owned by this window (specs/voice-conversation.md). Desktop only. */
  startVoiceConversation?(): Promise<VoiceConversationStartResult>;
  /** Ends this window's voice conversation; the microphone closes. */
  stopVoiceConversation?(sessionId: string): Promise<VoiceCommandResult>;
  onVoiceConversationEvent?(callback: (event: VoiceConversationEvent) => void): () => void;
  /**
   * Asks Main for a video-only camera lease bound to this window's active voice conversation
   * (specs/voice-camera-context-v153-row-1216.md). Desktop only; Main checks the OS camera access.
   */
  startVoiceCamera?(sessionId: string): Promise<VoiceCommandResult>;
  /** Revokes this window's voice camera lease; idempotent and stale-safe. */
  stopVoiceCamera?(sessionId: string): Promise<VoiceCommandResult>;
  /** The user's VRM avatar character Main keeps, or null (specs/voice-avatar.md, "VRM 3D character from disk"). Desktop only. */
  getVoiceAvatarCharacter?(): Promise<VoiceAvatarCharacter | null>;
  /** Opens the system picker for a .vrm file; Main checks and copies it. Desktop only. */
  chooseVoiceAvatarCharacter?(): Promise<VoiceAvatarCharacterChooseResult>;
  /** The copied character's bytes after Main re-checks their SHA-256, or null. Desktop only. */
  readVoiceAvatarCharacter?(): Promise<Uint8Array | null>;
  /** Deletes the copied character; the bundled face is shown again. Desktop only. */
  removeVoiceAvatarCharacter?(): Promise<void>;
  /** Whether the microphone is open and why, and the wake word state (for the microphone pill). */
  getVoiceMicState?(): Promise<VoiceMicState>;
  onVoiceMicState?(callback: (state: VoiceMicState) => void): () => void;
  /** "Hey Orvlet" was heard and this window should start voice mode. */
  onVoiceWake?(callback: (event: VoiceWakeEvent) => void): () => void;
  /** The connected microphones, from the voice helper (Settings → Voice → Microphone). Desktop only. */
  listVoiceInputDevices?(): Promise<VoiceInputDevicesResult>;
  /** The last dictations' final text, newest first (kept in Main's memory only). */
  getVoiceRecentDictations?(): Promise<VoiceRecentDictation[]>;
  clearVoiceRecentDictations?(): Promise<void>;
  /** The system-wide voice mode shortcut was pressed: start or stop voice mode in this window. */
  onVoiceModeToggle?(callback: (event: VoiceModeToggleEvent) => void): () => void;
  /** Whether the system-wide voice mode shortcut is registered (Settings → Voice). */
  getVoiceModeShortcutStatus?(): Promise<VoiceModeShortcutStatus>;
  /** Whether the system-wide dictation shortcut is registered (Settings → Voice). */
  getGlobalDictationShortcutStatus?(): Promise<QuickEntryStatus | null>;
  /** Installed Apple voices of the Orvlet Engine (starts it); only on the user's request. Desktop only. */
  listEngineVoices?(): Promise<EngineVoicesResult>;
  getPersonalVoiceAuthorization?(): Promise<PersonalVoiceAuthorizationResult>;
  /** Requests macOS Personal Voice access; call ONLY when the user explicitly turns on the toggle. */
  authorizePersonalVoice?(): Promise<PersonalVoiceAuthorizationResult>;
  /** Renders one Read aloud chunk with an Orvlet Engine voice (specs/task-quick-actions.md §7). */
  synthesizeEngineSpeech?(request: EngineSpeechRequest, options?: { signal?: AbortSignal }): Promise<EngineSpeechResult>;
  /**
   * Local speech routes (specs/local-speech-routes.md, "Desktop"): Main runs `orvlet speech` with the
   * Python and model folders from settings. Renders one Kokoro or voice-profile chunk as WAV.
   */
  synthesizeLocalSpeech?(request: LocalSpeechRequest, options?: { signal?: AbortSignal }): Promise<LocalSpeechResult>;
  /** The Kokoro voices in the chosen Kokoro folder (`voices/*.safetensors`). Desktop only. */
  listKokoroVoices?(): Promise<KokoroVoicesResult>;
  /** Discovers local open speech checkpoints (`voxcpm2`, `indextts`, `indextts2`, `zonos2`, `fish-s2-pro`) read-only. Desktop only. */
  discoverOpenSpeechModels?(): Promise<OpenSpeechDiscoveryResult>;
  /** Consented voice profiles under the data root (`orvlet speech profile list`). Desktop only. */
  listVoiceProfiles?(): Promise<VoiceProfilesResult>;
  /** Creates a profile from a clip Main holds, with the exact consent statement. Desktop only. */
  createVoiceProfile?(request: VoiceProfileCreateRequest): Promise<VoiceProfileResult>;
  /** Deletes a profile and its reference clip. Desktop only. */
  deleteVoiceProfile?(profileId: string): Promise<LocalSpeechActionResult>;
  /** Opens the system picker for a WAV clip; Main keeps the path and returns a clip id. Desktop only. */
  chooseVoiceProfileClip?(): Promise<VoiceProfileClip | null>;
  /**
   * Records a profile clip with the voice capture path in record mode; `stopVoiceDictation` ends it
   * and the dictation `ended` event carries the clip id. Desktop only (opens the microphone).
   */
  startVoiceProfileRecording?(): Promise<VoiceStartResult>;
  /**
   * Designed voices (row 1636, specs/local-speech-routes.md): preview samples of a voice described in
   * words, made on this Mac by the VoiceDesign folder from settings; keep one as a named voice, rename
   * or delete it. Desktop only.
   */
  designVoice?(request: VoiceDesignRequest, options?: { signal?: AbortSignal }): Promise<VoiceDesignResult>;
  listVoicePreviews?(): Promise<VoicePreviewsResult>;
  /** One preview sample's WAV, to play it. */
  readVoicePreviewSample?(request: VoicePreviewSampleRequest): Promise<VoicePreviewAudioResult>;
  discardVoicePreview?(previewId: string): Promise<LocalSpeechActionResult>;
  saveDesignedVoice?(request: DesignedVoiceSaveRequest): Promise<DesignedVoiceResult>;
  listDesignedVoices?(): Promise<DesignedVoicesResult>;
  renameDesignedVoice?(request: DesignedVoiceRenameRequest): Promise<DesignedVoiceResult>;
  deleteDesignedVoice?(voiceId: string): Promise<LocalSpeechActionResult>;
  /** The neural speech model's state (specs/neural-voice-synthesis.md); starts the engine. Desktop only. */
  getNeuralSpeechStatus?(): Promise<NeuralSpeechResult>;
  /**
   * Starts the neural speech model download; only on the user's Download action, which also carries
   * the licence acceptance (`acceptLicense`). Desktop only.
   */
  installNeuralSpeech?(acceptLicense?: string): Promise<NeuralSpeechResult>;
  /** Cancels the neural speech model download. Desktop only. */
  cancelNeuralSpeechInstall?(): Promise<NeuralSpeechResult>;
  /** Deletes the installed neural speech model. Desktop only. */
  removeNeuralSpeech?(): Promise<NeuralSpeechResult>;
  /**
   * Speaker identification (specs/speakerkit-voiceprint-diarization-v153-row-1190.md): the speaker
   * diarization model's state; starts the engine. macOS desktop only.
   */
  getSpeakerDiarizationStatus?(): Promise<SpeakerDiarizationStatusResult>;
  /** Starts the speaker diarization model download; only on the user's Download action. */
  installSpeakerDiarization?(): Promise<SpeakerDiarizationStatusResult>;
  cancelSpeakerDiarizationInstall?(): Promise<SpeakerDiarizationStatusResult>;
  /** Deletes the speaker diarization model; voiceprints are kept. */
  removeSpeakerDiarization?(): Promise<SpeakerDiarizationStatusResult>;
  /** Main shows the open panel, then identifies the recording's speakers on this Mac. */
  identifySpeakers?(request: IdentifySpeakersRequest): Promise<SpeakerIdentificationResult>;
  /** Streamed speakers and transcript segments while a recording is analysed (row 2633). Desktop only. */
  onSpeakerIdentificationProgress?(callback: (progress: SpeakerIdentificationProgress) => void): () => void;
  cancelSpeakerIdentification?(): Promise<void>;
  listVoiceprints?(): Promise<VoiceprintsResult>;
  /** Saves a detected speaker as a voiceprint; `consent` records the user's confirmation. */
  saveVoiceprint?(request: SaveVoiceprintRequest): Promise<VoiceprintsResult>;
  renameVoiceprint?(request: RenameVoiceprintRequest): Promise<VoiceprintsResult>;
  deleteVoiceprint?(request: DeleteVoiceprintRequest): Promise<VoiceprintsResult>;
  /**
   * Stop thinking: ends the reasoning of a task's running Orvlet Engine request
   * (specs/orvlet-engine-cache-and-reasoning.md). Never starts the engine. Desktop only.
   */
  endEngineReasoning?(request: EngineReasoningEndRequest): Promise<EngineReasoningEndResult>;
  /**
   * Settings → Model library → Train (specs/train-and-export.md): the optional Python add-on, fine-tuning
   * jobs, adapters and exports, owned by Main. Desktop on macOS only.
   */
  trainAndExport?(request: TrainingRequest): Promise<TrainingResult>;
  /** Specialists tab: append to or read the local per-turn routing log (row 2741). Desktop only. */
  specialistRouting?(request: SpecialistRoutingRequest): Promise<SpecialistRoutingResult>;
  /**
   * 3D panel (specs/orvlet-engine-row567-3d-generation.md): primitive-scene GLBs from a local chat model
   * through the Orvlet Engine, saved in its scenes3d folder. Desktop only.
   */
  engineScenes3d?(request: EngineScene3dRequest): Promise<EngineScene3dResult>;
  /**
   * Prompt Enhance (specs/prompt-enhance-row2646.md): rewrites a short image, video or 3D idea into a
   * detailed prompt with a local chat model; the caller shows it before use. Desktop only.
   */
  enginePromptEnhance?(request: PromptEnhanceRequest): Promise<PromptEnhanceResult>;
  /**
   * File mentions (specs/file-mention-modes.md, row 2781): counts a mention's text with the selected
   * local model's tokenizer, or writes a local summary of one file. Desktop only; absent hosts fall
   * back to the labelled estimate and the path-only mode.
   */
  engineFileMention?(request: FileMentionLocalRequest): Promise<FileMentionLocalResult>;
  /** Images panel (specs/orvlet-engine-images.md): generates with the chosen image model. Desktop only. */
  generateEngineImage?(request: EngineImageGenerateRequest): Promise<EngineImageGenerateResult>;
  /** Cancels this window's generation with that request id. */
  cancelEngineImage?(requestId: string): Promise<void>;
  /** Progress of this window's generations. */
  onEngineImageProgress?(callback: (progress: EngineImageProgress) => void): () => void;
  /** The images in the engine's images folder, newest first. */
  listEngineImages?(): Promise<EngineImageListResult>;
  /** One image of that folder as a data URL. */
  readEngineImage?(id: string): Promise<EngineImageReadResult>;
  /** Save a copy where the user chooses (save dialog). */
  saveEngineImage?(id: string): Promise<EngineImageActionResult>;
  /** Edit history and reusable designs of the Images panel canvas. Desktop only. */
  engineImageWorkspace?(request: ImageWorkspaceRequest): Promise<ImageWorkspaceResult>;
  /** Put the image on the clipboard. */
  copyEngineImage?(id: string): Promise<EngineImageActionResult>;
  /** Show the image in Finder. */
  revealEngineImage?(id: string): Promise<EngineImageActionResult>;
  /**
   * Choose a ControlNet control PNG in the platform file picker (specs/orvlet-engine-controlnet-row1282-v153.md).
   * Main keeps the bytes for this window and returns an id and a small preview.
   */
  pickEngineControlImage?(): Promise<EngineImageControlPickResult>;
  /**
   * Choose up to four reference images for conditioning in the platform file picker (row 2691,
   * specs/hdr-image-conversion.md). Main keeps the bytes for this window and returns ids and previews.
   */
  pickEngineImageReferences?(): Promise<EngineImageReferencePickResult>;
  /** Apple data connector support and macOS privacy state (specs/apple-connectors.md). Desktop only. */
  getAppleConnectorsStatus?(): Promise<AppleConnectorsStatus>;
  /** Shows the macOS privacy prompt for one connector (only on the user's click) and re-checks. */
  requestAppleConnectorAccess?(connector: AppleConnectorId): Promise<AppleConnectorsStatus>;
  /** Opens the System Settings privacy pane for one connector. */
  openAppleConnectorPrivacySettings?(connector: AppleConnectorId): Promise<void>;
  /** Opens macOS Internet Accounts so the user can connect Google, Exchange or CalDAV calendars. */
  openCalendarAccounts?(): Promise<void>;
  /** Running simulators and emulators for the device screen pane (specs/device-tools.md). Desktop only. */
  listMobileDeviceScreens?(): Promise<MobileDeviceScreenList>;
  /** Captures one device screen for the device screen pane. Desktop only. */
  captureMobileDeviceScreen?(request: MobileDeviceScreenCaptureRequest): Promise<MobileDeviceScreenCapture>;
  /** Sends the user's tap, swipe or key to an Android emulator shown in the device screen pane. Desktop only. */
  sendMobileDeviceScreenInput?(request: MobileDeviceScreenInputRequest): Promise<MobileDeviceScreenInputResult>;
  /** Starts an iOS Simulator window-scoped stream for this visible pane. Desktop only. */
  startMobileDeviceScreenStream?(request: MobileDeviceScreenStreamStartRequest): Promise<MobileDeviceScreenStreamResult>;
  /** Stops a stream started by this renderer. */
  stopMobileDeviceScreenStream?(streamId: string): Promise<void>;
  /** Receives stream events targeted to this renderer window. */
  onMobileDeviceScreenStreamEvent?(callback: (event: MobileDeviceScreenStreamEvent) => void): () => void;
  /** Record a demonstration into a skill (specs/demonstration-skill-recorder.md). macOS desktop only. */
  demonstration?: {
    start(options?: DemonstrationStartOptions): Promise<DemonstrationStartResult>;
    stop(): Promise<DemonstrationDocument | null>;
    note(text: string): Promise<boolean>;
    /** The latest finished recording (kept when no window could attach it). */
    takeLast(): Promise<DemonstrationDocument | null>;
    getStatus(): Promise<DemonstrationStatus>;
    onStatusChanged(callback: (status: DemonstrationStatus) => void): () => void;
    onFinished(callback: (document: DemonstrationDocument) => void): () => void;
  };
  /** Browser memory of the built-in browser (specs/browser-memory.md). Desktop only. */
  browserMemory?: {
    getStatus(): Promise<BrowserMemoryStatus>;
    list(): Promise<BrowserMemoryEntry[]>;
    deleteEntry(id: string): Promise<number>;
    deleteSite(origin: string): Promise<number>;
    deleteAll(): Promise<void>;
    onStatusChanged(callback: (status: BrowserMemoryStatus) => void): () => void;
  };
  /** Chronicle, local screen memory (specs/chronicle-screen-memory.md). macOS desktop only. */
  chronicle?: {
    getStatus(): Promise<ChronicleStatus>;
    deleteAll(): Promise<void>;
    onStatusChanged(callback: (status: ChronicleStatus) => void): () => void;
  };
  /**
   * The Ollama server Orvlet starts on the user's click with chosen OLLAMA_NUM_PARALLEL,
   * OLLAMA_MAX_LOADED_MODELS and OLLAMA_MAX_QUEUE (specs/ollama-server-limits-row-626.md).
   * Electron Main owns the process. Desktop only.
   */
  ollamaServer?: {
    /**
     * Main's state plus the executable and inherited limits found now; no network.
     * `refreshEnvironment` (the page's Refresh) reads the user's login-shell environment again.
     */
    getStatus(request?: OllamaServerStatusRequest): Promise<OllamaManagedServerStatus>;
    /** Starts `ollama serve` (or restarts Orvlet's own with `replaceRunning`); rejects with a plain message. */
    start(request: OllamaServerStartRequest): Promise<OllamaManagedServerStatus>;
    /** Stops the server Orvlet started; never one it did not start. */
    stop(): Promise<OllamaManagedServerStatus>;
    onStatusChanged(callback: (status: OllamaManagedServerStatus) => void): () => void;
  };
  /**
   * Managed external engine installs resolved from official release channels, with update and rollback
   * (specs/managed-engine-installs-row-1631.md). Electron Main owns installs and the engine
   * process and validates every request. Desktop only.
   */
  managedEngines?: {
    /** Explicit official metadata check; never an install or periodic request. */
    refreshExternal?(): Promise<ManagedEnginesStatus>;
    previewExternal?(request: import("./managed-engine-installs.js").ExternalEngineRequest): Promise<import("./managed-engine-installs.js").ExternalEnginePreview>;
    updateExternal?(request: import("./managed-engine-installs.js").ExternalEngineConfirm): Promise<ManagedEnginesStatus>;
    checkForUpdates?(): Promise<ManagedEnginesStatus>;
    setReleaseChannel?(request: {engine: string; channel: "stable" | "preview" | "nightly"}): Promise<ManagedEnginesStatus>;
    resolveLatest?(request: ManagedEngineRequest): Promise<ManagedEnginesStatus>;
    /** Install records and server state; no network. */
    getStatus(): Promise<ManagedEnginesStatus>;
    /** What Install or Update would do: revision, source URL, commands, tools, disk; no network. */
    preview(request: ManagedEngineRevisionRequest): Promise<ManagedEngineInstallPreview>;
    /** Fetches the pinned commit, builds and records it; the replaced build is kept as previous. */
    install(request: ManagedEngineRevisionRequest): Promise<ManagedEnginesStatus>;
    cancel(request: ManagedEngineRequest): Promise<ManagedEnginesStatus>;
    rollback(request: ManagedEngineRequest): Promise<ManagedEnginesStatus>;
    /** Removes only positively identified managed builds; retains models and logs. */
    remove(request: ManagedEngineRequest): Promise<ManagedEnginesStatus>;
    /** Main's open dialog for the GGUF model Start serves (llama.cpp). */
    chooseModel(request: ManagedEngineRequest): Promise<ManagedEnginesStatus>;
    start(request: ManagedEngineRequest): Promise<ManagedEnginesStatus>;
    /** Stops the engine Orvlet started; never one it did not start. */
    stop(request: ManagedEngineRequest): Promise<ManagedEnginesStatus>;
    /** Opens the running managed engine's own web UI (its loopback address) in the user's browser. */
    openWebUi?(request: ManagedEngineRequest): Promise<{ url: string }>;
    /** Opens the last failed install's full log in its default app (Main knows the file). */
    openLog?(request: ManagedEngineRequest): Promise<void>;
    /** Persists the active local inference engine routing target (orvlet-engine or an installed managed engine). */
    setActive?(request: ManagedEngineSetActiveRequest): Promise<ManagedEnginesStatus>;
    /** Explicit read-only binary integrity and loopback health/version probe (never background-polled). */
    inspectHealth?(request: ManagedEngineRequest): Promise<ManagedEngineHealthCheck>;
    onStatusChanged(callback: (status: ManagedEnginesStatus) => void): () => void;
  };
  /**
   * In-app lifecycle for model acceleration components (specs/acceleration-component-provenance-row3250.md).
   * Electron Main owns consent persistence, install/update/rollback/removal, and health checks. Desktop only.
   */
  accelerationComponents?: {
    getStatus(): Promise<AccelerationComponentsStatus>;
    recordConsent(request: AccelerationComponentConsentRequest): Promise<AccelerationComponentsStatus>;
    setChannel(request: AccelerationComponentChannelRequest): Promise<AccelerationComponentsStatus>;
    preview(request: AccelerationComponentInstallRequest): Promise<AccelerationComponentInstallPreview>;
    install(request: AccelerationComponentInstallRequest): Promise<AccelerationComponentsStatus>;
    select(request: AccelerationComponentSelectRequest): Promise<AccelerationComponentsStatus>;
    rollback(request: AccelerationComponentIdRequest): Promise<AccelerationComponentsStatus>;
    remove(request: AccelerationComponentIdRequest): Promise<AccelerationComponentsStatus>;
    inspectHealth(request: AccelerationComponentIdRequest): Promise<AccelerationComponentHealthCheck>;
    onStatusChanged(callback: (status: AccelerationComponentsStatus) => void): () => void;
  };
  /**
   * The unified-memory lease broker (specs/unified-memory-lease-broker.md). Electron Main owns it;
   * every call is validated there. Enrollment, settings, Hold and Release are explicit user actions.
   * Desktop only.
   */
  memoryLeases?: {
    getStatus(): Promise<MemoryLeaseStatus>;
    enroll(request: MemoryLeaseEnrollRequest): Promise<MemoryLeaseStatus>;
    updateEnrollment(request: MemoryLeaseUpdateEnrollmentRequest): Promise<MemoryLeaseStatus>;
    unenroll(id: string): Promise<MemoryLeaseStatus>;
    updateSettings(request: MemoryLeaseUpdateSettingsRequest): Promise<MemoryLeaseStatus>;
    hold(request: MemoryLeaseHoldRequest): Promise<MemoryLeaseStatus>;
    release(leaseId: string): Promise<MemoryLeaseStatus>;
    /** Runs the enrolled engine's user-supplied start command; rejects with a plain message. */
    startEngine(id: string): Promise<MemoryLeaseStatus>;
    onStatusChanged(callback: (status: MemoryLeaseStatus) => void): () => void;
  };
  /** Built-in browser download history (specs/browser-use.md). Desktop only. */
  browserDownloads?: {
    list(): Promise<BrowserDownloadEntry[]>;
    remove(id: string): Promise<void>;
    clear(): Promise<void>;
    /** Shows a completed download in Finder; false when the file is gone. */
    reveal(id: string): Promise<boolean>;
    onChanged(callback: () => void): () => void;
  };
  /** The opt-in activity timeline: view, policy and delete controls (row 1829). Desktop only. */
  activityTimeline?: {
    view(query?: { text?: string; limit?: number }): Promise<import("./activity-timeline.js").ActivityTimelineView>;
    setPolicy(patch: Partial<import("./activity-timeline.js").ActivityPolicy>): Promise<import("./activity-timeline.js").ActivityTimelineState>;
    delete(scope: import("./activity-timeline.js").ActivityDeleteScope): Promise<import("./activity-timeline.js").ActivityTimelineState>;
    onChanged(callback: () => void): () => void;
  };
  /** Simulator and emulator hosts over SSH: Settings → Devices (row 3165). macOS desktop only. */
  deviceHosts?: {
    command(request: import("./device-hosts.js").DeviceHostsCommand): Promise<import("./device-hosts.js").DeviceHostsResult>;
  };
  /** Reports iOS Simulator ownership events so Main can shut down simulators the app booted (row 1808). macOS desktop only. */
  simulatorLifecycle?: {
    report(event: import("./simulator-lifecycle.js").SimulatorLifecycleEvent): Promise<boolean>;
  };
  /** iOS Simulator device menu, buttons, rotation, screenshots and recordings in the device pane (row 1802). macOS desktop only. */
  simulatorControls?: {
    menu(): Promise<import("./simulator-controls.js").SimulatorMenuResult>;
    control(request: import("./simulator-controls.js").SimulatorControlRequest): Promise<import("./simulator-controls.js").SimulatorControlResult>;
  };
  /** Lets the user drag a screen region and returns it as a PNG (row 1844). macOS desktop only. */
  captureScreenRegion?(): Promise<import("./screenRegion.js").ScreenRegionResult>;
  /** Built-in browser browsing history for the address bar and Settings (row 1800). Desktop only. */
  browserHistory?: {
    list(): Promise<import("./browserHistory.js").BrowserHistoryEntry[]>;
    record(visit: { url: string; title?: string }): Promise<void>;
    setTitle(input: { url: string; title: string }): Promise<void>;
    remove(url: string): Promise<void>;
    clearRange(range: import("./browserHistory.js").BrowserHistoryRange): Promise<void>;
    onChanged(callback: () => void): () => void;
  };
  /** Built-in browser "Keep cookies" option (row 1897). Desktop only. */
  browserKeepCookies?: {
    get(): Promise<boolean>;
    set(keepCookies: boolean): Promise<boolean>;
    onChanged(callback: (keepCookies: boolean) => void): () => void;
  };
  /** Settings → Browser → Saved passwords: the source and the per-origin grants. Desktop only. */
  browserPasswords?: {
    state(): Promise<import("./browser-use/credential-fill.js").BrowserPasswordsState>;
    revoke(
      request: import("./browser-use/credential-fill.js").BrowserPasswordGrantRevokeRequest,
    ): Promise<import("./browser-use/credential-fill.js").BrowserPasswordsState>;
    /** Turns a password manager on or off as a source of saved passwords (row 2596). */
    setManager(request: { id: string; enabled: boolean }): Promise<import("./browser-use/credential-fill.js").BrowserPasswordsState>;
  };
  /** Settings → Browser → Extensions: unpacked extensions of the shared profile. Desktop only. */
  browserExtensions?: {
    list(): Promise<import("./browser-use/browser-extensions.js").BrowserExtensionsState>;
    /** Asks the user for an extension folder in Main, then loads it. */
    add(): Promise<import("./browser-use/browser-extensions.js").BrowserExtensionsAddResult>;
    setEnabled(path: string, enabled: boolean): Promise<import("./browser-use/browser-extensions.js").BrowserExtensionsState>;
    remove(path: string): Promise<import("./browser-use/browser-extensions.js").BrowserExtensionsState>;
  };
  /** VNC framebuffer preview (specs/vnc-framebuffer-preview.md). Desktop only. */
  framebuffer?: {
    connect(request: FramebufferConnectRequest): Promise<FramebufferConnectResult>;
    disconnect(sessionId: string): Promise<void>;
    refresh(sessionId: string): Promise<void>;
    pointer(input: FramebufferPointerInput): void;
    key(input: FramebufferKeyInput): void;
    /** The last frame of a session was drawn; Main may send the next one. */
    ack(sessionId: string, seq: number): void;
    onEvent(callback: (event: FramebufferEvent) => void): () => void;
  };
  /** Takes the MCP bundle files opened with the app since the last call (specs/mcp-bundles.md). */
  takePendingMcpBundleFiles?(): Promise<string[]>;
  /** Called when an MCP bundle file was opened with the app; take it with takePendingMcpBundleFiles. */
  onMcpBundleFilesOpened?(callback: () => void): () => void;
  /** Desktop main window: files opened with Orvlet from Finder, the Dock or another app (specs/dock-file-drop.md). */
  takeOpenedFiles?(): Promise<string[]>;
  /** Called when files were opened with Orvlet; take them with takeOpenedFiles. */
  onOpenedFilesAvailable?(callback: () => void): () => void;
  /** Desktop main window: run a selected-text Service action in its active workspace. */
  onSelectedTextAiActionRequested?(callback: (request: SelectedTextAiActionRequest) => void): () => void;
  /** Desktop main window: stop an action because its source Services client disconnected. */
  onSelectedTextAiActionCancelled?(callback: (requestId: string) => void): () => void;
  /** Return bounded plain text to macOS so it can replace the source selection. */
  completeSelectedTextAiAction?(completion: SelectedTextAiActionCompletion): void;
  /** Main's answer to Replace selection: handed to the Service, or why nothing was replaced. */
  onSelectedTextAiActionReplaceOutcome?(callback: (outcome: SelectedTextAiReplaceOutcome) => void): () => void;
  /** Takes the orvlet:// recipe and extension links Main addressed to this window (specs/orvlet-links.md). */
  takePendingOrvletLinks?(): Promise<PendingOrvletShareLink[]>;
  /** Called when such a link arrived for this window; take it with takePendingOrvletLinks. */
  onOrvletLinksOpened?(callback: () => void): () => void;

  // Desktop window features (specs/desktop-windows.md).
  /** This window's View ▸ Split View enabled state (main windows only). */
  syncSplitViewMenuState?(state: SplitViewMenuState): void;
  /** Opens (or focuses) a task window attached to this window's Local Host. Local tasks only. */
  openTaskWindow?(request: OpenTaskWindowRequest): void;
  /** Task window: Main requests a view and waits for its renderer to apply it. */
  onTaskWindowViewRequested?(handler: (request: TaskWindowViewRequest) => void): () => void;
  /** Confirms that this task window opened the matching requested view. */
  acknowledgeTaskWindowViewApplied?(request: TaskWindowViewRequest): void;
  /** Quick Entry registration status for Settings. */
  getQuickEntryStatus?(): Promise<QuickEntryStatus>;
  /** The project a Quick Entry task starts in (the active workspace of this main window). */
  syncQuickEntryTarget?(target: QuickEntryTarget | null): void;
  /** Quick Entry panel: the target project, or null when no project is open. */
  getQuickEntryTarget?(): Promise<QuickEntryTarget | null>;
  /**
   * Quick Entry panel: start a task with this text in the target project; `ask` converses in the
   * panel (or sends a follow-up to its conversation), `open` (default) starts it in a main window.
   */
  submitQuickEntry?(text: string, mode?: "open" | "ask", preset?: string, image?: QuickEntryImage): void;
  /** Quick Entry panel: the `/command` ask presets (row 2451). */
  getQuickEntryPresets?(): Promise<QuickEntryPreset[]>;
  /** Quick Entry panel: bounded waiting-approval and resident local model status from Main. */
  getQuickEntryContext?(): Promise<QuickEntryStatusContext | null>;
  /** Quick Entry panel: hide panel and focus/open the first waiting task safely in Orvlet. */
  openQuickEntryWaiting?(): void;
  /** Quick Entry panel: the panel conversation, or null. */
  getQuickEntryConversation?(): Promise<QuickEntryConversationView | null>;
  /** Quick Entry panel: the panel conversation changed (null when it ended). */
  onQuickEntryConversation?(callback: (view: QuickEntryConversationView | null) => void): () => void;
  /** Quick Entry panel: Open in Orvlet or New chat. */
  quickEntryConversationAction?(action: QuickEntryConversationAction): void;
  /** Main window: the panel conversation's task id and bounded projection. */
  reportQuickEntryConversation?(report: QuickEntryConversationReport): void;
  /** Quick Entry panel: close the panel. */
  closeQuickEntry?(): void;
  /** Main window: takes the Quick Entry texts queued for this window. */
  takeQuickEntries?(): Promise<PendingQuickEntry[]>;
  /** Main window: Quick Entry text is waiting; take it with takeQuickEntries. */
  onQuickEntryAvailable?(callback: () => void): () => void;


  /** Gets list of installed editors and terminals (including icons) */
  getInstalledEditors(): Promise<EditorInfo[]>;

  /** Open, Reveal in Finder or Quick Look one local file (specs/local-file-search.md); desktop only. */
  previewLocalFile?(path: string): Promise<{ ok: boolean; error?: string }>;
  shareLocalFile?(path: string): Promise<{ ok: boolean; error?: string }>;
  localFileAction?(action: "open" | "reveal" | "quick-look", path: string): Promise<{ ok: boolean; error?: string }>;

  /** Opens the file or directory with the specified external editor */
  openInEditor(
    editorId: string,
    path: string,
    options?: OpenInEditorOptions,
  ): Promise<{ success: boolean; error?: string }>;

  /** Composer ⌃G: edit text in $VISUAL/$EDITOR or a waiting editor (specs/external-editor.md); desktop only. */
  editTextInExternalEditor?(params: {
    text: string;
    preferredEditorId?: string | null;
  }): Promise<ExternalEditorResult>;

  /** Execute desktop window level commands (titled bar menu, scratch, window control, etc.).
   *  Resolves with the main-process handler result; commands currently return no value. */
  executeDesktopCommand(command: DesktopCommandId): Promise<unknown>;

  /** Sync application menu language, drive main Process of rebuilding the original menu */
  setApplicationLocale(locale: Locale): Promise<void>;

  /** Synchronize the desktop title bar/Dark, Driving Original Window Control Button Colour */
  setTitleBarTheme(theme: DesktopTitleBarTheme): Promise<void>;

  /** macOS: bind the window's local document proxy (`setRepresentedFilename` / `representedURL`); null clears. */
  setRepresentedFilename?(filePath: string | null): Promise<void>;

  /** Contextual native Print dialog for a printable document (keeps Cmd+P for Quick Open File). */
  printDocument?(request?: PrintDocumentRequest): Promise<PrintDocumentResult>;

  /** macOS: generate a bounded Quick Look preview thumbnail for one local regular file. */
  getLocalQuickLookThumbnail?(request: LocalQuickLookThumbnailRequest): Promise<LocalQuickLookThumbnailResult>;

  /** macOS Spotlight continuation for indexed collections, meeting notes, and artifacts (MAC-07). */
  onSpotlightOpenContent?(handler: (target: import("./shortcuts-spotlight.js").SpotlightContinuationTarget) => void): () => void;
}

/** Settings pages Main may ask a window to open (`orvlet:open-settings-section`). */
export type MainSettingsSectionRequest = "whatsNew" | "localModels" | "modelLibraryEngine";
export const MAIN_SETTINGS_SECTION_REQUESTS: readonly MainSettingsSectionRequest[] = ["whatsNew", "localModels", "modelLibraryEngine"];
