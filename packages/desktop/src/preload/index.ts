import { createLocalTranscriptionBridge } from "./localTranscriptionBridge.js";
import { meetingCaptureStartedSchema, meetingCaptureReadSchema, meetingTranscriptCommandSchema, type MeetingTranscriptCommand } from "@orvlet/shared/meetings";
import type { EngineScene3dRequest, EngineScene3dResult } from "@orvlet/shared/engine-scenes3d";
import type { WeightSpaceRequest } from "@orvlet/shared/weight-space";import type { PromptEnhanceRequest, PromptEnhanceResult } from "@orvlet/shared/prompt-enhance";
import type { FileMentionLocalRequest, FileMentionLocalResult } from "@orvlet/shared/file-mention-local";
import { saveFileGuarded } from "@orvlet/shared/guarded-file-save";
import { trashTaskRecordResultSchema, type TrashTaskRecordRequest, type TrashTaskRecordResult } from "@orvlet/shared/task-record-trash";
import {
  trustedContactDraftResultSchema,
  type TrustedContactDraftRequest,
  type TrustedContactDraftResult,
} from "@orvlet/shared/trusted-contact";
import {
  supportBundleDraftSaveResultSchema,
  supportBundleOpenResultSchema,
  supportBundlePickedFilesSchema,
  supportBundlePreviewSchema,
  supportBundleSaveResultSchema,
  supportBundleTriageExportSchema,
  type SupportBundleDraftSaveRequest,
  type SupportBundlePreviewRequest,
  type SupportBundleSaveRequest,
} from "@orvlet/shared/support-bundle";
import type {
  BrowserVerificationRevealRequest,
  BrowserVerificationRevealResult,
} from "@orvlet/shared/browser-use/verification";
import {
  databaseStartupControlSchema,
  databaseStartupStateSchema,
  databaseStartupPortPayloadSchema,
} from "@orvlet/shared/database-startup";
import {
  DesktopWindowChannels,
  taskWindowViewRequestSchema,
  type OpenTaskWindowRequest,
  type TaskWindowViewRequest,
  type PendingQuickEntry,
  type QuickEntryConversationAction,
  type QuickEntryConversationReport,
  type QuickEntryConversationView,
  type QuickEntryImage,
  type QuickEntryPreset,
  type QuickEntryStatus,
  type QuickEntryStatusContext,
  type QuickEntryTarget,
  type SplitViewMenuState,
} from "@orvlet/shared/desktopWindows";
import { isWindowShortcutCommandId, type ShortcutCommandId } from "@orvlet/shared/shortcutCommands";
import {
  taskNotificationActionSchema,
  type OpenAtLoginState,
  type TaskNotificationAction,
  type TaskNotificationActionResult,
  type WindowTaskMenuSummary,
} from "@orvlet/shared/desktopNativeEdges";
import {
  remoteControlActionSchema,
  remoteControlStartSchema,
  remoteControlWindowStateSchema,
  type RemoteControlAction,
  type RemoteControlActionResult,
  type RemoteControlConfig,
  type RemoteControlStart,
  type RemoteControlStartProjectInput,
  type RemoteControlStartResult,
  type RemoteControlState,
  type RemoteControlTaskDetailReport,
  type RemoteControlTaskList,
  type RemoteControlWindowState,
} from "@orvlet/shared/remoteControl";
import type {
  ClientTransitivePairingRequest,
  ClientTransitivePairingResult,
  PeerEnvironmentsAction,
  PeerEnvironmentsQuery,
  PeerEnvironmentsQueryResult,
  PeerEnvironmentsState,
  RemoteThreadsReadOnlyResult,
} from "@orvlet/shared/peer-environments";
import type {
  ClosePeerPortForwardRequest,
  MapPeerPreviewUrlRequest,
  MapPeerPreviewUrlResult,
  OpenPeerPortForwardRequest,
  PeerPortForward,
} from "@orvlet/shared/preview-tunnel";
import {
  remoteControlArtifactRequestSchema,
  type RemoteArtifactShareInput,
  type RemoteControlArtifactRequest,
  type RemoteControlArtifactResult,
} from "@orvlet/shared/remoteControlArtifacts";
import {
  taskShareCreateInputSchema,
  taskShareReadRequestSchema,
  taskShareReadResultSchema,
  taskShareStateSchema,
  type TaskShareCreateInput,
  type TaskShareReadRequest,
  type TaskShareReadResult,
  type TaskShareState,
} from "@orvlet/shared/taskShare";
import {
  collabDocMessagesSchema,
  type CollabDocClose,
  type CollabDocMessages,
  type CollabDocOpen,
} from "@orvlet/shared/collab-coedit";
import {
  collabGuestPromptSchema,
  type CollabGuestPrompt,
  type CollabAttachment,
  type CollabGuestPromptResult,
  type CollabGuestRole,
  type CollabPeerPostResult,
  type CollabPeerState,
  type CollabStartRequest,
  type CollabState,
  type CollabTaskReport,
} from "@orvlet/shared/collab";
import {
  collabInboxCancelSchema,
  collabInboxHoldResultSchema,
  collabInboxUploadSchema,
  type CollabInboxCancel,
  type CollabInboxHoldResult,
  type CollabInboxUpload,
} from "@orvlet/shared/collab-inbox";
import {
  projectShareRequestSchema,
  type ProjectShareResult,
  type ProjectShareRequest,
  type ProjectShareRole,
  type ProjectShareStartRequest,
  type ProjectShareState,
  type ProjectShareTaskReport,
} from "@orvlet/shared/projectShare";
import {
  lanRelayRequestSchema,
  type LanRelayFeature,
  type LanRelayIssueCodeRequest,
  type LanRelayNotifyRequest,
  type LanRelayResult,
  type LanRelayRequest,
  type LanRelayRevokeRequest,
  type LanRelayStartRequest,
  type LanRelayState,
} from "@orvlet/shared/lan-relay";
import { appshotDeliverySchema, type AppshotDelivery } from "@orvlet/shared/appshots";
import { voiceSessionRequestSchema } from "@orvlet/shared/voiceInput";
import {
  meetingNotesDiscardResultSchema,
  meetingNotesTranscribeResultSchema,
  type MeetingNotesDiscardResult,
  type MeetingNotesTranscribeResult,
} from "@orvlet/shared/meetingNotes";
import {
  transcriptAlignmentFileResultSchema,
  type TranscriptAlignmentFileResult,
} from "@orvlet/shared/transcriptAlignmentFile";
import {
  documentScanCameraCaptureResultSchema,
  documentScanCameraListResultSchema,
  type DocumentScanCameraCaptureRequest,
  type DocumentScanCameraCaptureResult,
  type DocumentScanCameraListResult,
  documentScanChooseResultSchema,
  documentScanProgressSchema,
  documentScanRunResultSchema,
  documentScanSaveResultSchema,
  type DocumentScanChooseRequest,
  type DocumentScanChooseResult,
  type DocumentScanDiscardRequest,
  type DocumentScanProgress,
  type DocumentScanRunRequest,
  type DocumentScanRunResult,
  type DocumentScanSaveResult,
} from "@orvlet/shared/document-scan";
import type { SshTouchIdAgentStatus, SshAgentKeyList } from "@orvlet/shared/sshTouchIdAgent";
import type { SshSecureEnclaveKeyAction, SshSecureEnclaveKeysResult } from "@orvlet/shared/sshSecureEnclave";
import type { OrvletPromptCacheEncryptionStatus } from "@orvlet/shared/orvlet-engine-prompt-cache-key";
import type { OrvletEngineFlintCheckpoints, OrvletFlintCheckpointsUpdate } from "@orvlet/shared/orvlet-engine-flint-checkpoints";
import {
  computerUsePreviewFrameSchema,
  computerUsePreviewStateSchema,
  type ComputerUsePreviewFrame,
  type ComputerUsePreviewState,
} from "@orvlet/shared/computerUse";
import type { AppLockTotpEnrollment, AppLockTotpStatusView, EndAllProviderHostsResult, RemoteMcpAccessChoice, RemoteMcpClientSummary } from "@orvlet/shared/platform";
import type { LinkPreviewResult } from "@orvlet/shared/linkPreview";
import type { MediaFetchResult } from "@orvlet/shared/mediaFetch";
import {
  performanceTraceStateSchema,
  type PerformanceTraceAction,
  type PerformanceTraceState,
} from "@orvlet/shared/performance-trace";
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
} from "@orvlet/shared/localSpeech";
import {
  voiceAvatarCharacterSchema,
  type VoiceAvatarCharacter,
  type VoiceAvatarCharacterChooseResult,
} from "@orvlet/shared/voiceAvatarCharacter";
import {
  apiToolWindowRequestSchema,
  type ApiToolWindowRequest,
  type ApiToolWindowResponse,
} from "@orvlet/shared/engine-api-tools";
import {
  apiVideoWindowRequestSchema,
  type ApiVideoWindowRequest,
  type ApiVideoWindowResponse,
} from "@orvlet/shared/engine-api-videos";
import type { CliLinkRequest, CliLinkResult, CliLinkState } from "@orvlet/shared/cli-link";
import {
  mcpBridgeStateSchema,
  mcpBridgeWindowRequestSchema,
  type McpBridgeConfig,
  type McpBridgeState,
  type McpBridgeWindowRequest,
  type McpBridgeWindowResponse,
} from "@orvlet/shared/mcp-bridge";
import { mcpBonjourBrowseResultSchema, type McpBonjourBrowseResult } from "@orvlet/shared/mcp-bonjour";
import { bundledMcpServerListSchema, type BundledMcpServer } from "@orvlet/shared/mcp-bundled-servers";
import {
  orvletEngineClusterDiscoveryResultSchema,
  type OrvletEngineClusterDiscoveryResult,
} from "@orvlet/shared/orvlet-engine-cluster-discovery";
import {
  mlxRingCommandResultSchema,
  mlxRingStateSchema,
  type MlxRingCommand,
  type MlxRingCommandResult,
  type MlxRingState,
} from "@orvlet/shared/orvlet-engine-mlx-ring";
import {
  localInferenceDiscoveryResultSchema,
  type LocalInferenceDiscoveryResult,
} from "@orvlet/shared/local-inference-discovery";
import {
  sidecarsCommandResultSchema,
  sidecarsStateSchema,
  type SidecarsCommand,
  type SidecarsCommandResult,
  type SidecarsState,
} from "@orvlet/shared/sidecars";
import {
  messagingChannelsStateSchema,
  messagingChannelsWindowRequestSchema,
  messagingChannelsWindowStateSchema,
  type MessagingChannelsCommand,
  type MessagingChannelsCommandResult,
  type MessagingChannelsState,
  type MessagingChannelsTaskReport,
  type MessagingChannelsWindowRequest,
  type MessagingChannelsWindowResponse,
  type MessagingChannelsWindowState,
} from "@orvlet/shared/messaging-channels";
import {
  shortcutSearchRequestSchema,
  spotlightStateSchema,
  type ShortcutSearchRequest,
  type SpotlightConfig,
  type SpotlightContinuationTarget,
  type SpotlightState,
  type SpotlightTaskReport,
} from "@orvlet/shared/shortcuts-spotlight";
import type { WhatsNewInfo } from "@orvlet/shared/whats-new";
import type { OpenSourceLicenseDetail, OpenSourceLicenseList } from "@orvlet/shared/open-source-licenses";
import type { TraceSummaryResult } from "@orvlet/shared/trace-summary";
import type { OtherAgentScanResult } from "@orvlet/shared/other-agent-usage";
import type { TensorParallelConfig, TensorParallelPromptRequest } from "@orvlet/shared/tensor-parallel";
import { availableUpdateNoticeSchema } from "@orvlet/shared/release-feed";
import { createUpdateIpcBridge, parseInstallProgress } from "./updateIpcResponseValidation.js";
import type { KeypadStatus } from "@orvlet/shared/hardware-keypad";
import type { WakeSchedulerState } from "@orvlet/shared/wake-scheduler";
import type { BleBuddyState } from "@orvlet/shared/ble-buddy";
import {
  companionPetStateSchema,
  companionQuickChatResultSchema,
  type CompanionPetState,
  type CompanionQuickChatRequest,
  type CompanionQuickChatResult,
  type CompanionReport,
} from "@orvlet/shared/companion-pet";
/* eslint-disable max-lines -- The preload bridge concentrates the desktop platform IPC exposure; splitting it up would make contextBridge's permission boundaries harder to audit. */
import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";
import {
  selectedTextAiActionCompletionSchema,
  selectedTextAiActionRequestSchema,
  selectedTextAiReplaceOutcomeSchema,
  type SelectedTextAiActionCompletion,
  type SelectedTextAiActionRequest,
  type SelectedTextAiReplaceOutcome,
} from "@orvlet/shared/selected-text-ai-actions";
import type {
  MobileDeviceScreenCapture,
  MobileDeviceScreenCaptureRequest,
  MobileDeviceScreenInputRequest,
  MobileDeviceScreenInputResult,
  MobileDeviceScreenList,
  MobileDeviceScreenStreamEvent,
  MobileDeviceScreenStreamResult,
  MobileDeviceScreenStreamStartRequest,
} from "@orvlet/shared/mobile-devices";
import { isMobileDeviceScreenStreamEvent } from "@orvlet/shared/mobile-devices";
import type {
  FramebufferConnectRequest,
  FramebufferConnectResult,
  FramebufferEvent,
  FramebufferKeyInput,
  FramebufferPointerInput,
} from "@orvlet/shared/framebuffer";
import type { BrowserDownloadEntry } from "@orvlet/shared/browserSitePermissions";
import type { LmStudioCliLoadRequest } from "@orvlet/shared/lmStudioSpeculativeLoad";
import type { ChronicleStatus } from "@orvlet/shared/chronicle";
import type { BrowserMemoryEntry, BrowserMemoryStatus } from "@orvlet/shared/browser-memory";
import type {
  OllamaManagedServerStatus,
  OllamaServerStartRequest,
  OllamaServerStatusRequest,
} from "@orvlet/shared/ollama-managed-server";
import type {
  ManagedEngineHealthCheck,
  ManagedEngineInstallPreview,
  ManagedEngineRequest,
  ManagedEngineRevisionRequest,
  ManagedEngineSetActiveRequest,
  ManagedEnginesStatus,
} from "@orvlet/shared/managed-engine-installs";
import type {
  AccelerationComponentChannelRequest,
  AccelerationComponentConsentRequest,
  AccelerationComponentHealthCheck,
  AccelerationComponentIdRequest,
  AccelerationComponentInstallPreview,
  AccelerationComponentInstallRequest,
  AccelerationComponentSelectRequest,
  AccelerationComponentsStatus,
} from "@orvlet/shared/acceleration-components";
import type {
  MemoryLeaseEnrollRequest,
  MemoryLeaseHoldRequest,
  MemoryLeaseStatus,
  MemoryLeaseUpdateEnrollmentRequest,
  MemoryLeaseUpdateSettingsRequest,
} from "@orvlet/shared/memory-lease-broker";
import type { DemonstrationDocument, DemonstrationStartOptions, DemonstrationStartResult, DemonstrationStatus } from "@orvlet/shared/demonstration";
import {
  ArtifactPlatformChannels,
  type ArtifactChooseSavePathResult,
  type ArtifactMcpAppMountRequest,
  type ArtifactMountRequest,
  type ArtifactMountResult,
  type ArtifactPrintPdfResult,
} from "@orvlet/shared/artifacts";
import type { AppSettingsPatch } from "@orvlet/shared/validationAppSettings";
import type {
  BrowserViewOperationPayload,
  BrowserGuestAttachResult,
  BrowserViewScreenshotSurfacePreparePayload,
  BrowserViewScreenshotSurfaceReadyPayload,
  BrowserViewScreenshotSurfaceReleasePayload,
  BrowserViewViewportChangedPayload,
  BrowserViewCloseTabNotification,
  BrowserViewCloseTabRequest,
  BrowserViewResidencyReportPayload,
  BrowserViewResidencyTransitionPayload,
  BrowserViewRestoredTabShell,
  BrowserViewRestoreTabsRequest,
  DesktopZoomState,
  DesktopWindowChromeState,
  DesktopCommandId,
  DesktopTitleBarTheme,
  EmbeddedBrowserOpenUrlRequest,
  OpenInEditorOptions,
  TaskNotificationPayload,
  HighRiskApprovalVerificationRequest,
  HighRiskApprovalVerificationResult,
  RemoteSessionClosedEvent,
  OrvletStdioTapDevState,
  SaveFileRequest,
  SaveFileResult,
  PrintDocumentRequest,
  PrintDocumentResult,
  PrintPageToPdfResult,
  LocalQuickLookThumbnailRequest,
  LocalQuickLookThumbnailResult,
  SSHConfigAliasOption,
  RemoteConnectionRuntimeLog,
  WindowControlsOverlayMetrics,
  WindowControlsOverlayReadyPayload,
  CreateTempTextAttachmentRequest,
  PrepareImageAttachmentRequest,
  MainSettingsSectionRequest,
} from "@orvlet/shared/platform";
import type { BrowserViewportSize } from "@orvlet/shared/browser-use/command-metadata";
import { fontLibraryBridge } from "./fontLibraryBridge.js";
import type { DesktopPreloadBridge } from "@orvlet/shared/desktopPreloadBridge";
import type { Locale } from "@orvlet/shared/protocol";
import type { ComputerUsePermissionKind, ComputerUseStatus } from "@orvlet/shared/computerUse";
import type { EngineReasoningEndRequest, EngineReasoningEndResult } from "@orvlet/shared/orvlet-engine";
import type { TrainingRequest, TrainingResult } from "@orvlet/shared/train-and-export/protocol";
import type { SpecialistRoutingRequest, SpecialistRoutingResult } from "@orvlet/shared/specialist-workbench";
import type {
  EngineImageActionResult,
  EngineImageControlPickResult,
  EngineImageGenerateRequest,
  EngineImageGenerateResult,
  EngineImageListResult,
  EngineImageProgress,
  EngineImageReadResult,
  EngineImageReferencePickResult,
} from "@orvlet/shared/engine-images";
import type { ImageWorkspaceRequest, ImageWorkspaceResult } from "@orvlet/shared/engine-image-workspace";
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
} from "@orvlet/shared/voiceInput";
import type {
  DeleteVoiceprintRequest,
  IdentifySpeakersRequest,
  RenameVoiceprintRequest,
  SaveVoiceprintRequest,
  SpeakerDiarizationStatusResult,
  SpeakerIdentificationProgress,
  SpeakerIdentificationResult,
  VoiceprintsResult,
} from "@orvlet/shared/speaker-identification";
import type {
  VoiceConversationEvent,
  VoiceConversationStartResult,
  VoiceMicState,
  VoiceModeShortcutStatus,
  VoiceModeToggleEvent,
  VoiceWakeEvent,
} from "@orvlet/shared/voiceConversation";
import type { AppleConnectorId, AppleConnectorsStatus } from "@orvlet/shared/appleConnectors";
import type { PendingOrvletShareLink } from "@orvlet/shared/orvlet-links";
import type { RemoteTarget } from "@orvlet/shared/remoteTarget";
import type {
  LoadCliMcpFromUserDirectoryRequest,
  MigrateLegacyCommonMcpRequest,
  SaveCliMcpToUserDirectoryRequest,
} from "@orvlet/shared/mcp";
import { InternalChannels, PlatformChannels } from "@orvlet/shared/channels";
import { MAIN_SETTINGS_SECTION_REQUESTS } from "@orvlet/shared/platform";
import { formatOrvletRendererProcessName } from "@orvlet/shared/process-names";


const openWorkspacePathCallbacks = new Set<(path: string) => void>();
const pendingOpenWorkspacePaths: string[] = [];
const spotlightOpenContentCallbacks = new Set<(target: SpotlightContinuationTarget) => void>();
const pendingSpotlightOpenContent: SpotlightContinuationTarget[] = [];

function parseSpotlightContinuationTarget(raw: unknown): SpotlightContinuationTarget | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as { kind?: unknown; id?: unknown };
  if (
    record.kind !== "task" &&
    record.kind !== "knowledgeCollection" &&
    record.kind !== "meetingNote" &&
    record.kind !== "artifact"
  ) {
    return null;
  }
  if (typeof record.id !== "string") return null;
  const id = record.id.trim();
  if (!id || id.length > 512) return null;
  return { kind: record.kind, id };
}
const MACOS_WINDOW_CONTROLS_BASE_LEFT_PADDING_PX = 96;
const DESKTOP_ZOOM_FACTOR_STEP = 1.1;
const DESKTOP_ZOOM_MIN_LEVEL = -3;
const DESKTOP_ZOOM_MAX_LEVEL = 5;
let latestWindowControlsOverlayMetrics: WindowControlsOverlayMetrics | null = null;
let latestDesktopZoomLevel = 0;

function clampDesktopZoomLevel(level: number) {
  return Math.min(DESKTOP_ZOOM_MAX_LEVEL, Math.max(DESKTOP_ZOOM_MIN_LEVEL, level));
}

function resolveDesktopZoomLevelFromFactor(zoomFactor: number) {
  if (!Number.isFinite(zoomFactor) || zoomFactor <= 0) {
    return 0;
  }

  return clampDesktopZoomLevel(
    Math.round(Math.log(zoomFactor) / Math.log(DESKTOP_ZOOM_FACTOR_STEP)),
  );
}

function resolveDesktopZoomFactorForLevel(level: number) {
  return Math.pow(DESKTOP_ZOOM_FACTOR_STEP, clampDesktopZoomLevel(level));
}

function readCurrentWindowControlsOverlayReadyPayload(): WindowControlsOverlayReadyPayload {
  const zoomLevel = resolveDesktopZoomLevelFromFactor(webFrame.getZoomFactor());
  const zoomFactor = resolveDesktopZoomFactorForLevel(zoomLevel);
  const metrics: WindowControlsOverlayMetrics = {
    leftPaddingPx: Math.round(MACOS_WINDOW_CONTROLS_BASE_LEFT_PADDING_PX / zoomFactor),
  };
  return {
    zoomLevel,
    metrics,
  };
}

function readCurrentWindowControlsOverlayMetrics(): WindowControlsOverlayMetrics {
  return readCurrentWindowControlsOverlayReadyPayload().metrics;
}

const initialWindowControlsOverlayPayload = readCurrentWindowControlsOverlayReadyPayload();
latestDesktopZoomLevel = initialWindowControlsOverlayPayload.zoomLevel;
latestWindowControlsOverlayMetrics = initialWindowControlsOverlayPayload.metrics;
// RootStartupLoading renders before main; the process needs the traffic-light (red/green) controls to be present at the corresponding zoom position.
// preload runs before the React page, so it proactively notifies main to avoid adjusting after the App page has loaded.
const selectedTextAiRequestListeners = new Set<(request: SelectedTextAiActionRequest) => void>();
const selectedTextAiCancelListeners = new Set<(requestId: string) => void>();
const selectedTextAiRequestQueue: SelectedTextAiActionRequest[] = [];
const selectedTextAiCancelQueue = new Set<string>();
ipcRenderer.on(PlatformChannels.SelectedTextAiActionRequested, (_event: unknown, raw: unknown) => {
  const parsed = selectedTextAiActionRequestSchema.safeParse(raw);
  if (!parsed.success) return;
  if (selectedTextAiCancelQueue.delete(parsed.data.requestId)) return;
  if (selectedTextAiRequestListeners.size > 0) {
    for (const listener of selectedTextAiRequestListeners) listener(parsed.data);
  } else if (selectedTextAiRequestQueue.length < 4) {
    selectedTextAiRequestQueue.push(parsed.data);
  }
});
ipcRenderer.on(PlatformChannels.SelectedTextAiActionCancelled, (_event: unknown, raw: unknown) => {
  const parsed = selectedTextAiActionCompletionSchema.safeParse({ requestId: raw, result: null });
  if (!parsed.success) return;
  const requestId = parsed.data.requestId;
  const queuedIndex = selectedTextAiRequestQueue.findIndex((request) => request.requestId === requestId);
  if (queuedIndex >= 0) selectedTextAiRequestQueue.splice(queuedIndex, 1);
  if (selectedTextAiCancelListeners.size > 0) {
    for (const listener of selectedTextAiCancelListeners) listener(requestId);
  } else if (selectedTextAiCancelQueue.size < 16) {
    selectedTextAiCancelQueue.add(requestId);
  }
});

const sendWindowControlsOverlayReady = () => {
  if (typeof window !== "undefined" && window.location?.protocol === "about:") return;
  ipcRenderer.send(
    PlatformChannels.WindowControlsOverlayReady,
    readCurrentWindowControlsOverlayReadyPayload(),
  );
};
if (typeof document !== "undefined" && document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", sendWindowControlsOverlayReady, { once: true });
} else {
  sendWindowControlsOverlayReady();
}

ipcRenderer.on(
  PlatformChannels.WindowControlsOverlayChanged,
  (_event: unknown, metrics: WindowControlsOverlayMetrics) => {
    latestWindowControlsOverlayMetrics = metrics;
  },
);

ipcRenderer.on(
  PlatformChannels.DesktopZoomLevelChanged,
  (_event: unknown, state: DesktopZoomState) => {
    if (Number.isFinite(state.zoomLevel)) {
      latestDesktopZoomLevel = clampDesktopZoomLevel(state.zoomLevel);
    }
  },
);

ipcRenderer.on(PlatformChannels.OpenWorkspacePath, (_event: unknown, path: string) => {
  if (openWorkspacePathCallbacks.size === 0) {
    // On cold start, open-workspace is submitted from main as soon as the renderer is ready,
    // but React's platform effect may not have registered onOpenWorkspacePath yet. preload receives it first
    // This IPC is cached until the UI subscribes, avoiding the case where the App opens but the directory does not.
    pendingOpenWorkspacePaths.push(path);
    return;
  }

  for (const callback of openWorkspacePathCallbacks) {
    callback(path);
  }
});

ipcRenderer.on(PlatformChannels.SpotlightOpenContent, (_event: unknown, raw: unknown) => {
  const target = parseSpotlightContinuationTarget(raw);
  if (!target) return;
  if (spotlightOpenContentCallbacks.size === 0) {
    if (pendingSpotlightOpenContent.length < 8) {
      pendingSpotlightOpenContent.push(target);
    }
    return;
  }
  for (const callback of spotlightOpenContentCallbacks) {
    callback(target);
  }
});

function updateRendererProcessTitle(): void {
  process.title = formatOrvletRendererProcessName(document.title);
}


// Process recovery UX improvement: in the system, the renderer is usually shown only as a generic helper name,
// here preload supplements the orvlet-* title, making it easy to select windows by role.
updateRendererProcessTitle();
window.addEventListener("DOMContentLoaded", updateRendererProcessTitle, {
  once: true,
});

/**
 * Preload bridge — exposes only the platform operations that involve the main process
 *
 * Credential management has moved to the host process's ICredentialService,
 * accessed via MessagePort RPC, no longer through this bridge.
 */
contextBridge.exposeInMainWorld("orvlet", {
  localFonts: fontLibraryBridge,
  ...createLocalTranscriptionBridge((channel, command) => ipcRenderer.invoke(channel, command)),
  connectRemote: (
    options: RemoteTarget,
    requestId?: string,
    context?: {
      workspacePath: string;
      workspaceIdentity?: string;
      connectTrigger?: import("@orvlet/shared/platform").RemoteWorkspaceConnectTrigger;
    },
  ) =>
    ipcRenderer.invoke(PlatformChannels.ConnectRemote, {
      target: options,
      requestId,
      ...(context ? context : {}),
    }),
  cancelPendingRemoteConnection: (requestId?: string): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.CancelPendingRemoteConnection, {
      requestId,
    }),
  forgetSshHostKey: (host: string, port: number): Promise<{ removed: number }> =>
    ipcRenderer.invoke(PlatformChannels.ForgetSshHostKey, { host, port }),
  bindRemoteWorkspaceSessionContext: (context: {
    remoteSessionId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.BindRemoteWorkspaceSessionContext, context),
  disposeRemoteSession: (sessionId: string): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.DisposeRemoteSession, sessionId),
  isDockerAvailable: (): Promise<boolean> => ipcRenderer.invoke(PlatformChannels.IsDockerAvailable),
  listWSLDistros: () => ipcRenderer.invoke(PlatformChannels.ListWSLDistros),
  listDockerContainers: () => ipcRenderer.invoke(PlatformChannels.ListDockerContainers),
  listSSHConfigAliases: (): Promise<SSHConfigAliasOption[]> =>
    ipcRenderer.invoke(PlatformChannels.ListSSHConfigAliases),
  resolveSshHostCommand: (request: { command: string; username?: string }) =>
    ipcRenderer.invoke(PlatformChannels.ResolveSshHostCommand, request),
  loadMcpFromUserDirectory: (payload?: LoadCliMcpFromUserDirectoryRequest) =>
    ipcRenderer.invoke(PlatformChannels.LoadMcpFromUserDirectory, payload ?? {}),
  /** The renderer supplies only its explicit options; Main validates and owns the CLI process. */
  loadLmStudioCliModel: (request: LmStudioCliLoadRequest): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.LoadLmStudioCliModel, request),
  listClaudeCodeMcpServers: () => ipcRenderer.invoke(PlatformChannels.ClaudeCodeMcpList),
  setClaudeCodeMcpServerEnabled: (request: { name: string; enabled: boolean }) =>
    ipcRenderer.invoke(PlatformChannels.ClaudeCodeMcpSetEnabled, request),
  saveMcpToUserDirectory: (payload: SaveCliMcpToUserDirectoryRequest) =>
    ipcRenderer.invoke(PlatformChannels.SaveMcpToUserDirectory, payload),
  migrateLegacyCommonMcp: (payload?: MigrateLegacyCommonMcpRequest) =>
    ipcRenderer.invoke(PlatformChannels.MigrateLegacyCommonMcp, payload ?? {}),
  /** renderer Diary passed IPC to transmit main Unified process storage */
  log: (level: "info" | "warn" | "error", args: unknown[]) =>
    ipcRenderer.send(PlatformChannels.Log, { level, args }),
  /** Open the system directory selections box, return the selective route or null */
  selectDirectory: (): Promise<string | null> =>
    ipcRenderer.invoke(PlatformChannels.SelectDirectory),
  ensureFilesFolder: (setting: string): Promise<string> =>
    ipcRenderer.invoke(PlatformChannels.EnsureFilesFolder, setting),
  listFilesFolder: (setting: string) =>
    ipcRenderer.invoke(PlatformChannels.ListFilesFolder, setting),
  getEncryptedModelVaults: () => ipcRenderer.invoke(PlatformChannels.GetEncryptedModelVaults),
  getIdleTaskSignals: () => ipcRenderer.invoke(PlatformChannels.GetIdleTaskSignals),
  getBackgroundActivityRequest: () => ipcRenderer.invoke(PlatformChannels.GetBackgroundActivityRequest),
  onBackgroundActivityRequestChanged: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(PlatformChannels.BackgroundActivityRequestChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.BackgroundActivityRequestChanged, handler);
  },
  getTensorParallelState: () => ipcRenderer.invoke(PlatformChannels.GetTensorParallelState),
  startTensorParallel: (config: TensorParallelConfig) => ipcRenderer.invoke(PlatformChannels.StartTensorParallel, config),
  stopTensorParallel: () => ipcRenderer.invoke(PlatformChannels.StopTensorParallel),
  sendTensorParallelPrompt: (request: TensorParallelPromptRequest) =>
    ipcRenderer.invoke(PlatformChannels.SendTensorParallelPrompt, request),
  runTensorParallelBaseline: (config: TensorParallelConfig) =>
    ipcRenderer.invoke(PlatformChannels.RunTensorParallelBaseline, config),
  weightSpace: (request: WeightSpaceRequest) => ipcRenderer.invoke(PlatformChannels.WeightSpace, request),
  getSafeModeState: () => ipcRenderer.invoke(PlatformChannels.GetSafeModeState),
  getSandboxCertificateAuthority: () =>
    ipcRenderer.invoke(PlatformChannels.GetSandboxCertificateAuthority),
  installSandboxCertificateAuthority: () =>
    ipcRenderer.invoke(PlatformChannels.InstallSandboxCertificateAuthority),
  rotateSandboxCertificateAuthority: () =>
    ipcRenderer.invoke(PlatformChannels.RotateSandboxCertificateAuthority),
  removeSandboxCertificateTrust: () =>
    ipcRenderer.invoke(PlatformChannels.RemoveSandboxCertificateTrust),
  createEncryptedModelVault: (parentDirectory: string) =>
    ipcRenderer.invoke(PlatformChannels.CreateEncryptedModelVault, { parentDirectory }),
  unlockEncryptedModelVault: (id: string) =>
    ipcRenderer.invoke(PlatformChannels.UnlockEncryptedModelVault, { id }),
  lockEncryptedModelVault: (id: string) =>
    ipcRenderer.invoke(PlatformChannels.LockEncryptedModelVault, { id }),
  rotateEncryptedModelVault: (id: string) =>
    ipcRenderer.invoke(PlatformChannels.RotateEncryptedModelVault, { id }),
  /** Open the system file selection box, return the file path in the select or null */
  selectFile: (): Promise<string | null> => ipcRenderer.invoke(PlatformChannels.SelectFile),
  /** Open the system multi-file selection box, return the select file route; return the empty group when cancelled */
  selectFiles: (): Promise<string[]> => ipcRenderer.invoke(PlatformChannels.SelectFiles),
  /** through main process The original remains clearly dissolved in the dialog box */
  saveFileGuarded: (payload: { data: ArrayBuffer; suggestedName: string }, isCurrent: () => boolean | Promise<boolean>): Promise<SaveFileResult> =>
    saveFileGuarded((request) => ipcRenderer.invoke(PlatformChannels.SaveFile, request), payload, isCurrent),
  saveFile: (payload: SaveFileRequest): Promise<SaveFileResult> =>
    ipcRenderer.invoke(PlatformChannels.SaveFile, payload),
  /** The current page print The media output is PDF (Chromium Printing engine, Vector text) */
  printPageToPdf: (): Promise<PrintPageToPdfResult> =>
    ipcRenderer.invoke(PlatformChannels.PrintToPdf),
  /** Contextual native Print dialog for a printable document (keeps Cmd+P as Quick Open File). */
  printDocument: (request?: PrintDocumentRequest): Promise<PrintDocumentResult> =>
    ipcRenderer.invoke(PlatformChannels.PrintDocument, request),
  /** Artifact and MCP App sandbox (specs/artifacts.md); Main validates every request. */
  artifacts: {
    mountTicket: (request: { ticket: string }) => ipcRenderer.invoke(ArtifactPlatformChannels.MountTicket, request),
    mount: (request: ArtifactMountRequest): Promise<ArtifactMountResult> =>
      ipcRenderer.invoke(ArtifactPlatformChannels.Mount, request),
    mountMcpApp: (request: ArtifactMcpAppMountRequest): Promise<ArtifactMountResult> =>
      ipcRenderer.invoke(ArtifactPlatformChannels.MountMcpApp, request),
    printToPdf: (request: { url: string; suggestedName: string }): Promise<ArtifactPrintPdfResult> =>
      ipcRenderer.invoke(ArtifactPlatformChannels.PrintPdf, request),
    captureThumbnail: (request: { url: string }): Promise<{ pngBase64: string | null }> =>
      ipcRenderer.invoke(ArtifactPlatformChannels.CaptureThumbnail, request),
    openExternal: (request: { url: string }): Promise<{ opened: boolean; error?: string }> =>
      ipcRenderer.invoke(ArtifactPlatformChannels.OpenExternal, request),
    chooseSavePath: (request: { suggestedName: string; extension: "mp4" }): Promise<ArtifactChooseSavePathResult> =>
      ipcRenderer.invoke(ArtifactPlatformChannels.ChooseSavePath, request),
  },
  /** pulled from the system/The document is entered Web File Analyze real local routes */
  getPathForFile: (file: File): string | null => {
    // Electron 32 Removing the non-standard File.path, renderer No longer can be drawn directly File Take the path.
    // webUtils Only in preload Safe use; unable to return when the route is taken null, let Web/The internal logic continues to go down.
    const path = webUtils.getPathForFile(file).trim();
    return path.length > 0 ? path : null;
  },
  /** Long text adhesive layer to real local attachments, avoiding original text and prompt payload being supported */
  createTempTextAttachment: (payload: CreateTempTextAttachmentRequest) =>
    ipcRenderer.invoke(PlatformChannels.CreateTempTextAttachment, payload),
  /** Row 3133: HEIC to JPEG and downscale to the image limit, done by the host. */
  prepareImageAttachment: (payload: PrepareImageAttachmentRequest) =>
    ipcRenderer.invoke(PlatformChannels.PrepareImageAttachment, payload),
  /** Attached paths blocked by macOS privacy protection (specs/attachment-privacy-blocks.md). */
  probeAttachmentAccess: (paths: string[]) =>
    ipcRenderer.invoke(PlatformChannels.ProbeAttachmentAccess, { paths }),
  openPrivacyAndSecuritySettings: (
    pane?: import("@orvlet/shared/attachment-privacy").PrivacySettingsPane,
  ) => ipcRenderer.invoke(PlatformChannels.OpenPrivacyAndSecuritySettings, pane),
  /** Subscribe to the remote connection process log in the current window and return disposer */
  onRemoteConnectionLog: (callback: (entry: RemoteConnectionRuntimeLog) => void) => {
    const handler = (_event: unknown, payload: unknown) =>
      callback(payload as RemoteConnectionRuntimeLog);
    ipcRenderer.on(PlatformChannels.RemoteConnectionLog, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.RemoteConnectionLog, handler);
  },
  /** Subscribe to the current window session Closed the event and returned disposer */
  onRemoteSessionClosed: (callback: (event: RemoteSessionClosedEvent) => void) => {
    const handler = (_event: unknown, payload: unknown) =>
      callback(payload as RemoteSessionClosedEvent);
    ipcRenderer.on(PlatformChannels.RemoteSessionClosed, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.RemoteSessionClosed, handler);
  },
  /** Check if the directory is open in other windows */
  activateOrSetWorkspace: (path: string): Promise<{ activated: boolean }> =>
    ipcRenderer.invoke(PlatformChannels.ActivateOrSetWorkspace, path),
  /** Sync the current window tab of workspace The path to main process */
  syncWindowTabs: (paths: string[]) => ipcRenderer.send(PlatformChannels.SyncWindowTabs, paths),
  /** Synchronize the current window unread task count to the main process. */
  syncWindowUnreadCount: (count: number) =>
    ipcRenderer.send(PlatformChannels.SyncWindowUnreadCount, count),
  syncActiveTaskSession: (sessionId: string | null) =>
    ipcRenderer.send(PlatformChannels.SyncActiveTaskSession, sessionId),
  /** Synchronize application settings that require immediate main process awareness. */
  syncAppSettings: (patch: AppSettingsPatch) =>
    ipcRenderer.send(PlatformChannels.SyncAppSettings, patch),
  /** Toggle shortcut recording mode in settings: temporarily removes configurable menu accelerators so pressed keys are recorded instead of executing commands. */
  setShortcutRecordingActive: (active: boolean) =>
    ipcRenderer.send(PlatformChannels.SetShortcutRecordingActive, active),
  /** Number of temporary chats in this window; Main asks before quitting (specs/temporary-chat.md). */
  setTemporaryChatCount: (count: number) =>
    ipcRenderer.send(PlatformChannels.SetTemporaryChatCount, count),
  setTemporaryChatSessions: (sessionIds: string[]) =>
    ipcRenderer.send(PlatformChannels.SetTemporaryChatSessions, sessionIds),
  /** Listen for main process requests to focus a specific workspace tab. Returns a disposer. */
  onFocusTab: (callback: (path: string) => void): (() => void) => {
    const handler = (_event: unknown, path: string) => callback(path);
    ipcRenderer.on(PlatformChannels.FocusTab, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.FocusTab, handler);
  },
  /** Listen for main process requests to create a new tab. Returns a disposer. */
  onNewTab: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(PlatformChannels.NewTab, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.NewTab, handler);
  },
  /** Listen for main process requests to close the active context. Returns a disposer. */
  onCloseActiveContextRequest: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(PlatformChannels.CloseActiveContextRequest, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.CloseActiveContextRequest, handler);
  },
  /** Listen for embedded browser new page requests. Returns a disposer. */
  onOpenBrowserUrl: (callback: (request: EmbeddedBrowserOpenUrlRequest) => void): (() => void) => {
    const handler = (_event: unknown, request: EmbeddedBrowserOpenUrlRequest) => callback(request);
    ipcRenderer.on(PlatformChannels.OpenBrowserUrl, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.OpenBrowserUrl, handler);
  },
  /** Registered agent first browser Command to be controlled view Automatic opening (Automatic opening) browser-use tab), return disposer */
  onBrowserViewReady: (
    callback: (payload: {
      workspaceKey: string;
      remoteSessionId?: string;
      sessionId: string;
      tabId: string;
      browserId: string;
      browserGeneration: number;
      partition?: string;
    }) => void,
  ): (() => void) => {
    const handler = (
      _event: unknown,
      payload: {
        workspaceKey: string;
        remoteSessionId?: string;
        sessionId: string;
        tabId: string;
        browserId: string;
        browserGeneration: number;
        partition?: string;
      },
    ) => callback(payload);
    ipcRenderer.on(PlatformChannels.BrowserViewReady, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.BrowserViewReady, handler);
  },
  /** Registered agent browser-use The fate is true tab Operating status, return disposer. */
  onBrowserViewOperation: (
    callback: (payload: BrowserViewOperationPayload) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: BrowserViewOperationPayload) => callback(payload);
    ipcRenderer.on(PlatformChannels.BrowserViewOperation, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.BrowserViewOperation, handler);
  },
  /** Registration is currently under control tab viewport The change is reversed, Agent When setup, it is used to synchronize free size modes. */
  onBrowserViewViewportChanged: (
    callback: (payload: BrowserViewViewportChangedPayload) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: BrowserViewViewportChangedPayload) =>
      callback(payload);
    ipcRenderer.on(PlatformChannels.BrowserViewViewportChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.BrowserViewViewportChanged, handler);
  },
  onBrowserViewScreenshotSurfacePrepare: (
    callback: (payload: BrowserViewScreenshotSurfacePreparePayload) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: BrowserViewScreenshotSurfacePreparePayload) =>
      callback(payload);
    ipcRenderer.on(PlatformChannels.BrowserViewScreenshotSurfacePrepare, handler);
    return () =>
      ipcRenderer.removeListener(PlatformChannels.BrowserViewScreenshotSurfacePrepare, handler);
  },
  onBrowserViewScreenshotSurfaceRelease: (
    callback: (payload: BrowserViewScreenshotSurfaceReleasePayload) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: BrowserViewScreenshotSurfaceReleasePayload) =>
      callback(payload);
    ipcRenderer.on(PlatformChannels.BrowserViewScreenshotSurfaceRelease, handler);
    return () =>
      ipcRenderer.removeListener(PlatformChannels.BrowserViewScreenshotSurfaceRelease, handler);
  },
  browserViewScreenshotSurfaceReady: (payload: BrowserViewScreenshotSurfaceReadyPayload): void => {
    ipcRenderer.send(PlatformChannels.BrowserViewScreenshotSurfaceReady, payload);
  },
  onBrowserViewVisibility: (
    callback: (payload: {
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
  ): (() => void) => {
    const handler = (
      _event: unknown,
      payload: {
        visible: boolean;
        intent?: "agent" | "human-reveal";
        verificationId?: string;
        workspaceKey: string;
        remoteSessionId: string | undefined;
        sessionId: string;
        tabId?: string;
        browserId: string;
        browserGeneration: number;
      },
    ) => callback(payload);
    ipcRenderer.on(PlatformChannels.BrowserViewVisibility, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.BrowserViewVisibility, handler);
  },
  /** Registered agent close Command requires removal controlled tab Return and Return disposer */
  onBrowserViewCloseTab: (
    callback: (payload: BrowserViewCloseTabNotification) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: BrowserViewCloseTabNotification) =>
      callback(payload);
    ipcRenderer.on(PlatformChannels.BrowserViewCloseTab, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.BrowserViewCloseTab, handler);
  },
  onBrowserViewSuspend: (
    callback: (payload: BrowserViewResidencyTransitionPayload) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: BrowserViewResidencyTransitionPayload) =>
      callback(payload);
    ipcRenderer.on(PlatformChannels.BrowserViewSuspend, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.BrowserViewSuspend, handler);
  },
  onBrowserViewRestore: (
    callback: (payload: BrowserViewResidencyTransitionPayload) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: BrowserViewResidencyTransitionPayload) =>
      callback(payload);
    ipcRenderer.on(PlatformChannels.BrowserViewRestore, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.BrowserViewRestore, handler);
  },
  /** Registered main The process triggers the rebound of new construction tasks, returning disposer */
  onNewTask: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(PlatformChannels.NewTask, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.NewTask, handler);
  },
  /** Native menu item → window shortcut command id (runtime-validated here and in the renderer bridge) */
  onWindowShortcutCommand: (callback: (commandId: ShortcutCommandId) => void): (() => void) => {
    const handler = (_event: unknown, commandId: unknown) => {
      if (isWindowShortcutCommandId(commandId)) callback(commandId);
    };
    ipcRenderer.on(PlatformChannels.RunWindowShortcutCommand, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.RunWindowShortcutCommand, handler);
  },
  /** Registered main Process triggers return to open workspace, returns disposer */
  onOpenWorkspace: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(PlatformChannels.OpenWorkspace, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.OpenWorkspace, handler);
  },
  /** Registered deep link Opens the local workspace directory echo, returns disposer */
  onOpenWorkspacePath: (callback: (path: string) => void): (() => void) => {
    openWorkspacePathCallbacks.add(callback);
    while (pendingOpenWorkspacePaths.length > 0) {
      const path = pendingOpenWorkspacePaths.shift();
      if (path) {
        callback(path);
      }
    }
    return () => openWorkspacePathCallbacks.delete(callback);
  },
  onQuitChordHint: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(PlatformChannels.QuitChordHint, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.QuitChordHint, handler);
  },
  onOpenFeedbackDialog: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(PlatformChannels.OpenFeedbackDialog, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.OpenFeedbackDialog, handler);
  },
  onOpenTicketsPanel: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(PlatformChannels.OpenTicketsPanel, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.OpenTicketsPanel, handler);
  },
  /** Register window full screen status changes back, return disposer */
  onWindowFullscreenChanged: (callback: (isFullscreen: boolean) => void): (() => void) => {
    const handler = (_event: unknown, isFullscreen: boolean) => callback(isFullscreen);
    ipcRenderer.on(PlatformChannels.WindowFullscreenChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.WindowFullscreenChanged, handler);
  },
  /** Read the window to maximize the state and the system’s original corner capacity */
  getDesktopWindowChromeState: (): Promise<DesktopWindowChromeState> =>
    ipcRenderer.invoke(PlatformChannels.GetDesktopWindowChromeState),
  /** Register window maximizing state and system original corner capacity change */
  onDesktopWindowChromeStateChanged: (
    callback: (state: DesktopWindowChromeState) => void,
  ): (() => void) => {
    const handler = (_event: unknown, state: DesktopWindowChromeState) => callback(state);
    ipcRenderer.on(PlatformChannels.DesktopWindowChromeStateChanged, handler);
    return () =>
      ipcRenderer.removeListener(PlatformChannels.DesktopWindowChromeStateChanged, handler);
  },
  /** Synchronize the current original window control zone security margin */
  getWindowControlsOverlayMetrics: (): WindowControlsOverlayMetrics =>
    latestWindowControlsOverlayMetrics ?? readCurrentWindowControlsOverlayMetrics(),
  /** Register the original window control zone security border change, return disposer */
  onWindowControlsOverlayChanged: (
    callback: (metrics: WindowControlsOverlayMetrics) => void,
  ): (() => void) => {
    const handler = (_event: unknown, metrics: WindowControlsOverlayMetrics) => callback(metrics);
    callback(latestWindowControlsOverlayMetrics ?? readCurrentWindowControlsOverlayMetrics());
    ipcRenderer.on(PlatformChannels.WindowControlsOverlayChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.WindowControlsOverlayChanged, handler);
  },
  /** Synchronize reading the current desktop window page shortened archives */
  getDesktopZoomLevel: async (): Promise<DesktopZoomState> => {
    const state = await ipcRenderer.invoke(PlatformChannels.GetDesktopZoomLevel);
    if (Number.isFinite(state?.zoomLevel)) {
      latestDesktopZoomLevel = clampDesktopZoomLevel(state.zoomLevel);
    }
    return { zoomLevel: latestDesktopZoomLevel };
  },
  /** Register the current desktop window page to reduce the file change, return disposer */
  onDesktopZoomLevelChanged: (callback: (state: DesktopZoomState) => void): (() => void) => {
    const handler = (_event: unknown, state: DesktopZoomState) => {
      if (!Number.isFinite(state.zoomLevel)) {
        return;
      }
      latestDesktopZoomLevel = clampDesktopZoomLevel(state.zoomLevel);
      callback({ zoomLevel: latestDesktopZoomLevel });
    };
    callback({ zoomLevel: latestDesktopZoomLevel });
    ipcRenderer.on(PlatformChannels.DesktopZoomLevelChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.DesktopZoomLevelChanged, handler);
  },
  /** Registered user click the system notification after jumping to the corresponding task reboot, return disposer */
  onTaskNotificationClick: (callback: (taskId: string) => void): (() => void) => {
    const handler = (_event: unknown, taskId: string) => callback(taskId);
    ipcRenderer.on(PlatformChannels.TaskNotificationClick, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.TaskNotificationClick, handler);
  },
  /** Approve Once / Deny / Reply from a notification; malformed messages never reach the renderer. */
  onTaskNotificationAction: (callback: (action: TaskNotificationAction) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = taskNotificationActionSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.TaskNotificationAction, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.TaskNotificationAction, handler);
  },
  reportTaskNotificationActionResult: (result: TaskNotificationActionResult) =>
    ipcRenderer.send(PlatformChannels.TaskNotificationActionResult, result),
  syncWindowTaskMenuSummary: (summary: WindowTaskMenuSummary) =>
    ipcRenderer.send(PlatformChannels.SyncWindowTaskMenuSummary, summary),
  // Remote control (specs/remote-control.md): settings calls and the window's relay.
  getPeerEnvironmentsState: (): Promise<PeerEnvironmentsState> =>
    ipcRenderer.invoke(PlatformChannels.PeerEnvironmentsGetState),
  peerEnvironmentsQuery: (query: PeerEnvironmentsQuery): Promise<PeerEnvironmentsQueryResult> =>
    ipcRenderer.invoke(PlatformChannels.PeerEnvironmentsQuery, query),
  peerEnvironmentsAct: (action: PeerEnvironmentsAction): Promise<PeerEnvironmentsState> =>
    ipcRenderer.invoke(PlatformChannels.PeerEnvironmentsAct, action),
  onPeerEnvironmentsStateChanged: (callback: (state: PeerEnvironmentsState) => void): (() => void) => {
    const handler = (_event: unknown, state: PeerEnvironmentsState) => callback(state);
    ipcRenderer.on(PlatformChannels.PeerEnvironmentsStateChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.PeerEnvironmentsStateChanged, handler);
  },
  listRemoteThreadsReadOnly: (environmentId: string): Promise<RemoteThreadsReadOnlyResult> =>
    ipcRenderer.invoke(PlatformChannels.PeerListRemoteThreadsReadOnly, environmentId),
  brokerPeerTransitivePairing: (request: ClientTransitivePairingRequest): Promise<ClientTransitivePairingResult> =>
    ipcRenderer.invoke(PlatformChannels.PeerBrokerTransitivePairing, request),
  listPeerPortForwards: (): Promise<PeerPortForward[]> =>
    ipcRenderer.invoke(PlatformChannels.PeerPortForwardsList),
  openPeerPortForward: (request: OpenPeerPortForwardRequest): Promise<PeerPortForward> =>
    ipcRenderer.invoke(PlatformChannels.PeerPortForwardOpen, request),
  closePeerPortForward: (request: ClosePeerPortForwardRequest): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.PeerPortForwardClose, request),
  mapPeerPreviewUrl: (request: MapPeerPreviewUrlRequest): Promise<MapPeerPreviewUrlResult> =>
    ipcRenderer.invoke(PlatformChannels.PeerPreviewUrlMap, request),
  onPeerPortForwardsChanged: (callback: (forwards: PeerPortForward[]) => void): (() => void) => {
    const handler = (_event: unknown, forwards: PeerPortForward[]) => callback(forwards);
    ipcRenderer.on(PlatformChannels.PeerPortForwardsChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.PeerPortForwardsChanged, handler);
  },
  getRemoteControlState: (): Promise<RemoteControlState> =>
    ipcRenderer.invoke(PlatformChannels.RemoteControlGetState),
  configureRemoteControl: (config: RemoteControlConfig): Promise<RemoteControlState> =>
    ipcRenderer.invoke(PlatformChannels.RemoteControlConfigure, config),
  startRemoteControlPairing: (scopes?: string[], linkCeiling?: "full" | "limited" | "read"): Promise<RemoteControlState> =>
    ipcRenderer.invoke(PlatformChannels.RemoteControlStartPairing, scopes, linkCeiling),
  setRemoteControlTailscaleHttps: (enabled: boolean): Promise<RemoteControlState> =>
    ipcRenderer.invoke(PlatformChannels.RemoteControlSetTailscaleHttps, enabled),
  cancelRemoteControlPairing: (): Promise<RemoteControlState> =>
    ipcRenderer.invoke(PlatformChannels.RemoteControlCancelPairing),
  revokeRemoteControlDevice: (deviceId: string): Promise<RemoteControlState> =>
    ipcRenderer.invoke(PlatformChannels.RemoteControlRevokeDevice, deviceId),
  onRemoteControlPhoneOp: (callback: (request: import("@orvlet/shared/remoteControlPhoneOps").RemoteControlPhoneOpRequest) => void): (() => void) => {
    const handler = (_event: unknown, request: import("@orvlet/shared/remoteControlPhoneOps").RemoteControlPhoneOpRequest) => callback(request);
    ipcRenderer.on(PlatformChannels.RemoteControlPhoneOp, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.RemoteControlPhoneOp, handler);
  },
  reportRemoteControlPhoneOpResult: (result: import("@orvlet/shared/remoteControlPhoneOps").RemoteControlPhoneOpResult) =>
    ipcRenderer.send(PlatformChannels.RemoteControlPhoneOpResult, result),
  setRemoteControlPhoneAccess: (deviceId: string, access: { workspace: boolean; schedules: boolean; settings: boolean; answerQuestions: boolean }): Promise<RemoteControlState> =>
    ipcRenderer.invoke(PlatformChannels.RemoteControlSetPhoneAccess, deviceId, access),
  listRemoteMcpClients: (): Promise<RemoteMcpClientSummary[]> => ipcRenderer.invoke(PlatformChannels.RemoteMcpListClients),
  getAppLockTotpStatus: (): Promise<AppLockTotpStatusView> => ipcRenderer.invoke(PlatformChannels.AppLockTotpStatus),
  beginAppLockTotpEnrollment: (): Promise<AppLockTotpEnrollment> => ipcRenderer.invoke(PlatformChannels.AppLockTotpBegin),
  confirmAppLockTotpEnrollment: (code: string): Promise<{ ok: true; backupCodes: string[] } | { ok: false; message: string }> =>
    ipcRenderer.invoke(PlatformChannels.AppLockTotpConfirm, code),
  disableAppLockTotp: (code: string): Promise<{ ok: true } | { ok: false; message: string }> => ipcRenderer.invoke(PlatformChannels.AppLockTotpDisable, code),
  regenerateAppLockTotpBackupCodes: (code: string): Promise<{ ok: true; backupCodes: string[] } | { ok: false; message: string }> =>
    ipcRenderer.invoke(PlatformChannels.AppLockTotpRegenerate, code),
  checkAppLockTotp: (): Promise<{ ok: true; method: "totp" | "backup" } | { ok: false; cancelled: true }> => ipcRenderer.invoke(PlatformChannels.AppLockTotpCheck),
  setRemoteMcpClientAccess: (grantId: string, access: RemoteMcpAccessChoice): Promise<RemoteMcpClientSummary[]> =>
    ipcRenderer.invoke(PlatformChannels.RemoteMcpSetAccess, grantId, access),
  revokeRemoteMcpClient: (grantId: string): Promise<RemoteMcpClientSummary[]> =>
    ipcRenderer.invoke(PlatformChannels.RemoteMcpRevokeClient, grantId),
  onRemoteControlStateChanged: (callback: (state: RemoteControlState) => void): (() => void) => {
    const handler = (_event: unknown, state: RemoteControlState) => callback(state);
    ipcRenderer.on(PlatformChannels.RemoteControlStateChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.RemoteControlStateChanged, handler);
  },
  onRemoteControlWindowState: (
    callback: (state: RemoteControlWindowState) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = remoteControlWindowStateSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.RemoteControlWindowState, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.RemoteControlWindowState, handler);
  },
  publishRemoteControlTasks: (list: RemoteControlTaskList) =>
    ipcRenderer.send(PlatformChannels.RemoteControlPublishTasks, list),
  publishRemoteControlTaskDetail: (report: RemoteControlTaskDetailReport) =>
    ipcRenderer.send(PlatformChannels.RemoteControlPublishTaskDetail, report),
  onRemoteControlAction: (callback: (action: RemoteControlAction) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = remoteControlActionSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.RemoteControlAction, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.RemoteControlAction, handler);
  },
  reportRemoteControlActionResult: (result: RemoteControlActionResult) =>
    ipcRenderer.send(PlatformChannels.RemoteControlActionResult, result),
  setRemoteControlStartProjects: (projects: RemoteControlStartProjectInput[]): Promise<RemoteControlState> =>
    ipcRenderer.invoke(PlatformChannels.RemoteControlSetStartProjects, projects),
  onRemoteControlStart: (callback: (start: RemoteControlStart) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = remoteControlStartSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.RemoteControlStart, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.RemoteControlStart, handler);
  },
  reportRemoteControlStartResult: (result: RemoteControlStartResult) =>
    ipcRenderer.send(PlatformChannels.RemoteControlStartResult, result),
  // Shared artifacts (specs/remote-control-shared-artifacts-row1364.md); requests validated here.
  setRemoteControlArtifactShare: (share: RemoteArtifactShareInput): Promise<RemoteControlState> =>
    ipcRenderer.invoke(PlatformChannels.RemoteControlSetArtifactShare, share),
  revokeRemoteControlArtifactShare: (shareId: string): Promise<RemoteControlState> =>
    ipcRenderer.invoke(PlatformChannels.RemoteControlRevokeArtifactShare, shareId),
  onRemoteControlArtifactRequest: (callback: (request: RemoteControlArtifactRequest) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = remoteControlArtifactRequestSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.RemoteControlArtifactRequest, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.RemoteControlArtifactRequest, handler);
  },
  reportRemoteControlArtifactResult: (result: RemoteControlArtifactResult) =>
    ipcRenderer.send(PlatformChannels.RemoteControlArtifactResult, result),
  // Read-only task links (specs/task-share-read-only-link-row3152.md); validated on both sides.
  getTaskShareState: async (): Promise<TaskShareState> =>
    taskShareStateSchema.parse(await ipcRenderer.invoke(PlatformChannels.TaskShareGetState)),
  createTaskShare: async (input: TaskShareCreateInput): Promise<TaskShareState> =>
    taskShareStateSchema.parse(await ipcRenderer.invoke(PlatformChannels.TaskShareCreate, taskShareCreateInputSchema.parse(input))),
  revokeTaskShare: async (shareId: string): Promise<TaskShareState> =>
    taskShareStateSchema.parse(await ipcRenderer.invoke(PlatformChannels.TaskShareRevoke, shareId)),
  onTaskShareStateChanged: (callback: (state: TaskShareState) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = taskShareStateSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.TaskShareStateChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.TaskShareStateChanged, handler);
  },
  onTaskShareReadRequest: (callback: (request: TaskShareReadRequest) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = taskShareReadRequestSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.TaskShareReadRequest, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.TaskShareReadRequest, handler);
  },
  reportTaskShareReadResult: (result: TaskShareReadResult) => {
    const parsed = taskShareReadResultSchema.safeParse(result);
    if (parsed.success) ipcRenderer.send(PlatformChannels.TaskShareReadResult, parsed.data);
  },
  // Bonjour discovery of MCP servers (specs/bonjour-mcp-discovery.md): lists only, validated here.
  browseLocalMcpServers: async (): Promise<McpBonjourBrowseResult> =>
    mcpBonjourBrowseResultSchema.parse(await ipcRenderer.invoke(PlatformChannels.McpDiscoveryBrowse)),
  // Servers shipped inside the app: a list only, validated here (specs/media-edit-mcp.md).
  listBundledMcpServers: async (): Promise<BundledMcpServer[]> =>
    bundledMcpServerListSchema.parse(await ipcRenderer.invoke(PlatformChannels.McpBundledServers)),
  // Only this explicit action performs discovery; the payload is checked before leaving preload.
  discoverOrvletEnginePeers: async (): Promise<OrvletEngineClusterDiscoveryResult> =>
    orvletEngineClusterDiscoveryResultSchema.parse(await ipcRenderer.invoke(PlatformChannels.OrvletEngineClusterDiscoveryBrowse)),
  // Ring groups (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md): state and commands,
  // validated on both sides. The pairing secret and the API token never cross this bridge.
  getMlxRingState: async (): Promise<MlxRingState> =>
    mlxRingStateSchema.parse(await ipcRenderer.invoke(PlatformChannels.MlxRingGetState)),
  runMlxRingCommand: async (command: MlxRingCommand): Promise<MlxRingCommandResult> =>
    mlxRingCommandResultSchema.parse(await ipcRenderer.invoke(PlatformChannels.MlxRingCommand, command)),
  onMlxRingStateChanged: (callback: (state: MlxRingState) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = mlxRingStateSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.MlxRingStateChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.MlxRingStateChanged, handler);
  },
  // Local inference endpoint discovery (specs/ollama-endpoint-pools.md): lists only, validated here.
  discoverLocalInferenceEndpoints: async (): Promise<LocalInferenceDiscoveryResult> =>
    localInferenceDiscoveryResultSchema.parse(await ipcRenderer.invoke(PlatformChannels.LocalInferenceDiscoveryBrowse)),
  // Sidecars (specs/sidecars.md): state and commands, validated on both sides.
  getSidecarsState: async (): Promise<SidecarsState> =>
    sidecarsStateSchema.parse(await ipcRenderer.invoke(PlatformChannels.SidecarsGetState)),
  runSidecarsCommand: async (command: SidecarsCommand): Promise<SidecarsCommandResult> =>
    sidecarsCommandResultSchema.parse(await ipcRenderer.invoke(PlatformChannels.SidecarsCommand, command)),
  onSidecarsStateChanged: (callback: (state: SidecarsState) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = sidecarsStateSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.SidecarsStateChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.SidecarsStateChanged, handler);
  },
  // Settings → About → Command line (specs/project-theme-cli.md). Main confirms every install.
  getCliLinkState: (): Promise<CliLinkState> => ipcRenderer.invoke(PlatformChannels.CliLinkGetState),
  installCliLink: (request: CliLinkRequest): Promise<CliLinkResult> => ipcRenderer.invoke(PlatformChannels.CliLinkInstall, request),
  removeCliLink: (request: CliLinkRequest): Promise<CliLinkResult> => ipcRenderer.invoke(PlatformChannels.CliLinkRemove, request),
  // "Use Orvlet from other apps" (specs/mcp-server-mode.md). The token never reaches the renderer.
  getMcpBridgeState: (): Promise<McpBridgeState> => ipcRenderer.invoke(PlatformChannels.McpBridgeGetState),
  configureMcpBridge: (config: McpBridgeConfig): Promise<McpBridgeState> =>
    ipcRenderer.invoke(PlatformChannels.McpBridgeConfigure, config),
  onMcpBridgeStateChanged: (callback: (state: McpBridgeState) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = mcpBridgeStateSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.McpBridgeStateChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.McpBridgeStateChanged, handler);
  },
  reportMcpBridgeHostReady: () => ipcRenderer.send(PlatformChannels.McpBridgeHostReady),
  onMcpBridgeRequest: (callback: (request: McpBridgeWindowRequest) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = mcpBridgeWindowRequestSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.McpBridgeRequest, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.McpBridgeRequest, handler);
  },
  respondMcpBridgeRequest: (response: McpBridgeWindowResponse) =>
    ipcRenderer.send(PlatformChannels.McpBridgeResponse, response),
  // MCP tools through the Engine API (specs/engine-api-mcp-tools.md).
  reportApiToolHostReady: () => ipcRenderer.send(PlatformChannels.ApiToolHostReady),
  onApiToolRequest: (callback: (request: ApiToolWindowRequest) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = apiToolWindowRequestSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.ApiToolRequest, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.ApiToolRequest, handler);
  },
  onApiToolCancel: (callback: (requestId: string) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const requestId = (payload as { requestId?: unknown } | null)?.requestId;
      if (typeof requestId === "string") callback(requestId);
    };
    ipcRenderer.on(PlatformChannels.ApiToolCancel, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.ApiToolCancel, handler);
  },
  respondApiToolRequest: (response: ApiToolWindowResponse) => ipcRenderer.send(PlatformChannels.ApiToolResponse, response),
  claimApiToolRequest: (requestId: string): Promise<boolean> => ipcRenderer.invoke(PlatformChannels.ApiToolClaim, requestId),
  unclaimApiToolRequest: (requestId: string) => ipcRenderer.send(PlatformChannels.ApiToolUnclaim, requestId),
  // Videos through the Engine API (specs/local-video-endpoint.md, "Engine port").
  reportApiVideoHostReady: () => ipcRenderer.send(PlatformChannels.ApiVideoHostReady),
  onApiVideoRequest: (callback: (request: ApiVideoWindowRequest) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = apiVideoWindowRequestSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.ApiVideoRequest, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.ApiVideoRequest, handler);
  },
  respondApiVideoRequest: (response: ApiVideoWindowResponse) => ipcRenderer.send(PlatformChannels.ApiVideoResponse, response),
  // Messaging channels (specs/messaging-channels.md). Tokens go to Main only inside a command and
  // never come back.
  getMessagingChannelsState: (): Promise<MessagingChannelsState> =>
    ipcRenderer.invoke(PlatformChannels.MessagingChannelsGetState),
  runMessagingChannelsCommand: (command: MessagingChannelsCommand): Promise<MessagingChannelsCommandResult> =>
    ipcRenderer.invoke(PlatformChannels.MessagingChannelsCommand, command),
  onMessagingChannelsStateChanged: (callback: (state: MessagingChannelsState) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = messagingChannelsStateSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.MessagingChannelsStateChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.MessagingChannelsStateChanged, handler);
  },
  reportMessagingChannelsHostReady: () => ipcRenderer.send(PlatformChannels.MessagingChannelsHostReady),
  onMessagingChannelsRequest: (callback: (request: MessagingChannelsWindowRequest) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = messagingChannelsWindowRequestSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.MessagingChannelsRequest, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.MessagingChannelsRequest, handler);
  },
  respondMessagingChannelsRequest: (response: MessagingChannelsWindowResponse) =>
    ipcRenderer.send(PlatformChannels.MessagingChannelsResponse, response),
  onMessagingChannelsWindowState: (callback: (state: MessagingChannelsWindowState) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = messagingChannelsWindowStateSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.MessagingChannelsWindowState, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.MessagingChannelsWindowState, handler);
  },
  reportMessagingChannelsTask: (report: MessagingChannelsTaskReport) =>
    ipcRenderer.send(PlatformChannels.MessagingChannelsTaskReport, report),
  // What's new (specs/whats-new.md): read from the bundled file by Main; no network.
  getWhatsNew: (): Promise<WhatsNewInfo> => ipcRenderer.invoke(PlatformChannels.WhatsNewGet),
  scanOtherAgentUsage: (options: { sinceMs: number | null }): Promise<OtherAgentScanResult> => ipcRenderer.invoke(PlatformChannels.OtherAgentUsageScan, options),
  summarizeTraceFile: (): Promise<TraceSummaryResult> => ipcRenderer.invoke(PlatformChannels.TraceSummaryOpen),
  listOpenSourceLicenses: (): Promise<OpenSourceLicenseList> => ipcRenderer.invoke(PlatformChannels.OpenSourceLicensesList),
  getOpenSourceLicenseDetail: (id: string): Promise<OpenSourceLicenseDetail | null> => ipcRenderer.invoke(PlatformChannels.OpenSourceLicenseDetail, id),
  // Manual updates (specs/manual-in-app-updates.md): only on a click; Main owns the release and file.
  setupOfficeAddin: () => ipcRenderer.invoke(PlatformChannels.OfficeAddinSetup),
  exportTrackedRevisionDocx: (input: unknown, fileName: string) =>
    ipcRenderer.invoke(PlatformChannels.OfficeTrackedRevisionExport, { input, fileName }),
  getInstalledOfficeApps: (): Promise<Array<"word" | "excel" | "powerpoint">> =>
    ipcRenderer.invoke(PlatformChannels.OfficeAppsInstalled),
  openInOfficeApp: (
    path: string,
    appId: "word" | "excel" | "powerpoint",
  ): Promise<{ ok: true } | { ok: false; problem: string }> =>
    ipcRenderer.invoke(PlatformChannels.OfficeOpenDocument, { path, appId }),
  getHardwareKeypadStatus: (): Promise<KeypadStatus | null> => ipcRenderer.invoke(PlatformChannels.HardwareKeypadStatus),
  // Companion pet overlay (specs/companion-pet-overlay.md).
  reportCompanionPet: (report: CompanionReport) => ipcRenderer.send(PlatformChannels.CompanionPetReport, report),
  getCompanionPetState: (): Promise<CompanionPetState | null> => ipcRenderer.invoke(PlatformChannels.CompanionPetGetState),
  onCompanionPetState: (handler: (state: CompanionPetState) => void): (() => void) => {
    const listener = (_event: unknown, payload: unknown) => {
      const parsed = companionPetStateSchema.safeParse(payload);
      if (parsed.success) handler(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.CompanionPetState, listener);
    return () => ipcRenderer.removeListener(PlatformChannels.CompanionPetState, listener);
  },
  activateCompanionPet: (target?: "pet" | "reply") =>
    ipcRenderer.send(PlatformChannels.CompanionPetActivate, target === "reply" ? "reply" : "pet"),
  sendCompanionPetMessage: (request: CompanionQuickChatRequest): Promise<CompanionQuickChatResult> =>
    ipcRenderer
      .invoke(PlatformChannels.CompanionPetSendMessage, request)
      .then((result: unknown) => companionQuickChatResultSchema.parse(result)),
  chooseCustomCompanionPet: (): Promise<{ ok: true } | { ok: false; problem: string }> =>
    ipcRenderer.invoke(PlatformChannels.CompanionPetChooseCustom),
  getWakeSchedulerState: (): Promise<WakeSchedulerState> => ipcRenderer.invoke(PlatformChannels.WakeSchedulerGetState),
  scheduleWakeNow: (): Promise<WakeSchedulerState> => ipcRenderer.invoke(PlatformChannels.WakeSchedulerScheduleNow),
  removeScheduledWakes: (): Promise<WakeSchedulerState> => ipcRenderer.invoke(PlatformChannels.WakeSchedulerRemove),
  getBleBuddyState: (): Promise<BleBuddyState | null> => ipcRenderer.invoke(PlatformChannels.BleBuddyGetState),
  scanBleBuddy: (): Promise<BleBuddyState | null> => ipcRenderer.invoke(PlatformChannels.BleBuddyScan),
  connectBleBuddy: (id: string): Promise<BleBuddyState | null> => ipcRenderer.invoke(PlatformChannels.BleBuddyConnect, id),
  disconnectBleBuddy: (): Promise<BleBuddyState | null> => ipcRenderer.invoke(PlatformChannels.BleBuddyDisconnect),
  chooseCustomDockIcon: (): Promise<{ ok: true } | { ok: false; problem: string }> =>
    ipcRenderer.invoke(PlatformChannels.DockIconChooseCustom),
  // Manual updates: every reply is schema-checked here; a malformed one rejects instead of reaching
  // the settings UI (specs/manual-in-app-updates.md).
  ...createUpdateIpcBridge((channel, ...args) => ipcRenderer.invoke(channel, ...args)),
  onUpdateAvailable: (callback: (update: import("@orvlet/shared/release-feed").AvailableUpdateNotice) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = availableUpdateNoticeSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.UpdatesAvailable, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.UpdatesAvailable, handler);
  },
  dismissUpdateNotice: (version: string): Promise<void> => ipcRenderer.invoke(PlatformChannels.UpdatesDismiss, version),
  onUpdateInstallProgress: (callback: (journey: import("@orvlet/shared/update-install").InstallJourney) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const journey = parseInstallProgress(payload);
      if (journey) callback(journey);
    };
    ipcRenderer.on(PlatformChannels.UpdatesInstallProgress, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.UpdatesInstallProgress, handler);
  },
  onOpenSettingsSection: (callback: (section: MainSettingsSectionRequest) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      if ((MAIN_SETTINGS_SECTION_REQUESTS as readonly unknown[]).includes(payload)) callback(payload as MainSettingsSectionRequest);
    };
    ipcRenderer.on(PlatformChannels.OpenSettingsSection, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.OpenSettingsSection, handler);
  },
  // Shortcuts and Spotlight (specs/shortcuts-and-spotlight.md).
  getSpotlightState: (): Promise<SpotlightState> => ipcRenderer.invoke(PlatformChannels.SpotlightGetState),
  configureSpotlight: (config: SpotlightConfig): Promise<SpotlightState> =>
    ipcRenderer.invoke(PlatformChannels.SpotlightConfigure, config),
  onSpotlightStateChanged: (callback: (state: SpotlightState) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = spotlightStateSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.SpotlightStateChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.SpotlightStateChanged, handler);
  },
  reportSpotlightTasks: (report: SpotlightTaskReport) =>
    ipcRenderer.send(PlatformChannels.SpotlightReportTasks, report),
  onSpotlightOpenContent: (callback: (target: SpotlightContinuationTarget) => void): (() => void) => {
    spotlightOpenContentCallbacks.add(callback);
    for (const target of pendingSpotlightOpenContent.splice(0)) {
      callback(target);
    }
    return () => {
      spotlightOpenContentCallbacks.delete(callback);
    };
  },
  onShortcutOpenSearch: (callback: (request: ShortcutSearchRequest) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = shortcutSearchRequestSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.ShortcutOpenSearch, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.ShortcutOpenSearch, handler);
  },
  startFileDrag: (absolutePath: string) =>
    ipcRenderer.send(PlatformChannels.StartFileDrag, absolutePath),
  getOpenAtLogin: (): Promise<OpenAtLoginState> =>
    ipcRenderer.invoke(PlatformChannels.GetOpenAtLogin),
  setOpenAtLogin: (enabled: boolean): Promise<OpenAtLoginState> =>
    ipcRenderer.invoke(PlatformChannels.SetOpenAtLogin, enabled),
  /** Open outside URL (used OAuth Switching the browser) */
  openExternal: async (url: string): Promise<{ opened: boolean }> => {
    try {
      const result: unknown = await ipcRenderer.invoke(PlatformChannels.OpenExternal, url);
      return { opened: typeof result === "object" && result !== null && "opened" in result && result.opened === true };
    } catch {
      return { opened: false };
    }
  },
  /** Open the specified route in the System File Manager */
  openInFileManager: (path: string) => ipcRenderer.invoke(PlatformChannels.OpenInFileManager, path),
  /** Notification sounds that need the desktop: system sounds, importing a file, previews. */
  notificationSoundOp: (request: unknown) => ipcRenderer.invoke(PlatformChannels.NotificationSoundOp, request),
  /** Use the system default application to open local files */
  openExternalFile: (path: string) => ipcRenderer.invoke(PlatformChannels.OpenExternalFile, path),
  /** Notification main process renderer Ready to */
  notifyRendererReady: () => ipcRenderer.send(PlatformChannels.RendererReady),
  /** through main process Initial task notification */
  showTaskNotification: (payload: TaskNotificationPayload) =>
    ipcRenderer.send(PlatformChannels.ShowTaskNotification, payload),
  /** Touch ID (or a native confirmation) before a high-risk approval */
  confirmHighRiskApproval: (
    request: HighRiskApprovalVerificationRequest,
  ): Promise<HighRiskApprovalVerificationResult> =>
    ipcRenderer.invoke(PlatformChannels.ConfirmHighRiskApproval, request),
  /** Export log: packaging ~/.orvlet/v2 and external agent The Diary zip and in Finder Showing in */
  exportLogs: (): Promise<{
    success: boolean;
    path?: string;
    error?: string;
  }> => ipcRenderer.invoke(PlatformChannels.ExportLogs),
  // Local support bundle (specs/support-bundle-row-1022.md); every reply is validated here.
  pickSupportBundleFiles: async () =>
    supportBundlePickedFilesSchema.parse(await ipcRenderer.invoke(PlatformChannels.PickSupportBundleFiles)),
  previewSupportBundle: async (request: SupportBundlePreviewRequest) =>
    supportBundlePreviewSchema.parse(await ipcRenderer.invoke(PlatformChannels.PreviewSupportBundle, request)),
  saveSupportBundle: async (request: SupportBundleSaveRequest) =>
    supportBundleSaveResultSchema.parse(await ipcRenderer.invoke(PlatformChannels.SaveSupportBundle, request)),
  exportTriageSupportBundle: async () =>
    supportBundleTriageExportSchema.parse(await ipcRenderer.invoke(PlatformChannels.ExportTriageSupportBundle)),
  openSupportBundle: async () =>
    supportBundleOpenResultSchema.parse(await ipcRenderer.invoke(PlatformChannels.OpenSupportBundle)),
  saveSupportBundleDraft: async (request: SupportBundleDraftSaveRequest) =>
    supportBundleDraftSaveResultSchema.parse(await ipcRenderer.invoke(PlatformChannels.SaveSupportBundleDraft, request)),
  getPerformanceTraceState: async (): Promise<PerformanceTraceState> =>
    performanceTraceStateSchema.parse(await ipcRenderer.invoke(PlatformChannels.GetPerformanceTraceState)),
  controlPerformanceTrace: async (action: PerformanceTraceAction): Promise<PerformanceTraceState> =>
    performanceTraceStateSchema.parse(await ipcRenderer.invoke(PlatformChannels.ControlPerformanceTrace, action)),
  onPerformanceTraceStateChanged: (listener: (state: PerformanceTraceState) => void) => {
    const handle = (_event: Electron.IpcRendererEvent, raw: unknown) => {
      const parsed = performanceTraceStateSchema.safeParse(raw);
      if (parsed.success) listener(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.PerformanceTraceStateChanged, handle);
    return () => ipcRenderer.removeListener(PlatformChannels.PerformanceTraceStateChanged, handle);
  },
  /** Cut the current window to use for error feedback to carry a live image */
  captureBrowserGuestPage: (
    payload: import("@orvlet/shared/browser-use/local-preview").CaptureBrowserGuestPageRequest,
  ): Promise<import("@orvlet/shared/browser-use/local-preview").CaptureBrowserGuestPageResult> => ipcRenderer.invoke(PlatformChannels.CaptureBrowserGuestPage, payload),
  getLocalBrowserPreviewResources: (
    payload: import("@orvlet/shared/browser-use/local-preview").BrowserPreviewResources,
  ): Promise<string[]> => ipcRenderer.invoke(PlatformChannels.GetLocalBrowserPreviewResources, payload),
  loadLocalBrowserPreview: (
    payload: import("@orvlet/shared/browser-use/local-preview").BrowserPreviewNavigation,
  ): Promise<void> => ipcRenderer.invoke(PlatformChannels.LoadLocalBrowserPreview, payload),
  captureWindowScreenshot: () => ipcRenderer.invoke(PlatformChannels.CaptureWindowScreenshot),
  // CDP-on-guest pivot: `<webview>` guest dom-ready The post report webContentsId to main attach.
  browserViewAttachGuest: (payload: {
    key: string;
    webContentsId: number;
    active?: boolean;
    workspaceKey?: string;
    remoteSessionId?: string;
    sessionId?: string;
    residencyGeneration?: number;
  }): Promise<BrowserGuestAttachResult> =>
    ipcRenderer.invoke(PlatformChannels.BrowserViewAttachGuest, payload),
  /** React Remove the old `<webview>` Previous Sync Waiting main Cut off native CDP session. */
  browserViewDetachGuest: (payload: { key: string; webContentsId: number }): Promise<boolean> =>
    ipcRenderer.invoke(PlatformChannels.BrowserViewDetachGuest, payload),
  browserViewCloseTab: (payload: BrowserViewCloseTabRequest): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.BrowserViewCloseTabFromRenderer, payload),
  browserViewOpenTemporarySession: (
    payload: import("@orvlet/shared/browser-use/temporary-session").BrowserTemporarySessionOpenRequest,
  ): Promise<import("@orvlet/shared/browser-use/temporary-session").BrowserTemporarySessionOpenResult> =>
    ipcRenderer.invoke(PlatformChannels.BrowserViewOpenTemporarySession, payload),
  browserViewEndTemporarySession: (
    payload: import("@orvlet/shared/browser-use/temporary-session").BrowserTemporarySessionEndRequest,
  ): Promise<import("@orvlet/shared/browser-use/temporary-session").BrowserTemporarySessionEndResult> =>
    ipcRenderer.invoke(PlatformChannels.BrowserViewEndTemporarySession, payload),
  browserTemporarySessionPromote: (
    payload: import("@orvlet/shared/browser-use/temporary-session").BrowserTemporarySessionPromoteRequest,
  ): Promise<import("@orvlet/shared/browser-use/temporary-session").BrowserTemporarySessionPromoteResult> =>
    ipcRenderer.invoke(PlatformChannels.BrowserTemporarySessionPromote, payload),
  browserViewReportResidency: (payload: BrowserViewResidencyReportPayload): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.BrowserViewReportResidency, payload),
  browserViewTogglePictureInPicture: (
    payload: import("@orvlet/shared/platform").BrowserPictureInPictureRequest,
  ): Promise<import("@orvlet/shared/platform").BrowserPictureInPictureToggleResult> =>
    ipcRenderer.invoke(PlatformChannels.BrowserViewTogglePictureInPicture, payload),
  browserViewSuspendReady: (payload: { tabId: string; generation: number }): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.BrowserViewSuspendReady, payload),
  browserViewRevealVerification: (payload: BrowserVerificationRevealRequest): Promise<BrowserVerificationRevealResult> =>
    ipcRenderer.invoke(PlatformChannels.BrowserViewRevealVerification, payload),
  // Browser credential fill (specs/browser-credential-fill-v153-row1376.md). The submit route carries
  // the user's value straight to Main; nothing here logs it.
  onBrowserCredentialFillPrompt: (
    callback: (payload: import("@orvlet/shared/browser-use/credential-fill").BrowserCredentialFillPromptPayload) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: import("@orvlet/shared/browser-use/credential-fill").BrowserCredentialFillPromptPayload) =>
      callback(payload);
    ipcRenderer.on(PlatformChannels.BrowserCredentialFillPrompt, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.BrowserCredentialFillPrompt, handler);
  },
  onBrowserCredentialGuard: (
    callback: (payload: import("@orvlet/shared/browser-use/credential-fill").BrowserCredentialGuardPayload) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: import("@orvlet/shared/browser-use/credential-fill").BrowserCredentialGuardPayload) =>
      callback(payload);
    ipcRenderer.on(PlatformChannels.BrowserCredentialGuard, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.BrowserCredentialGuard, handler);
  },
  submitBrowserCredentialFill: (
    request: import("@orvlet/shared/browser-use/credential-fill").BrowserCredentialFillSubmitRequest,
  ): Promise<{ filled: boolean }> => ipcRenderer.invoke(PlatformChannels.BrowserCredentialFillSubmit, request),
  resumeBrowserCredentialAccess: (
    request: import("@orvlet/shared/browser-use/credential-fill").BrowserCredentialAccessResumeRequest,
  ): Promise<{ resumed: boolean }> => ipcRenderer.invoke(PlatformChannels.BrowserCredentialAccessResume, request),
  // Saved passwords: names only come back; the password is read and used in Main.
  getBrowserCredentialSavedAccounts: (requestId: string): Promise<import("@orvlet/shared/browser-use/credential-fill").BrowserSavedAccounts> =>
    ipcRenderer.invoke(PlatformChannels.BrowserCredentialSavedAccounts, { requestId }),
  fillBrowserCredentialFromSaved: (
    request: import("@orvlet/shared/browser-use/credential-fill").BrowserCredentialFillFromSavedRequest,
  ): Promise<import("@orvlet/shared/browser-use/credential-fill").BrowserCredentialFillFromSavedResult> =>
    ipcRenderer.invoke(PlatformChannels.BrowserCredentialFillFromSaved, request),
  // Supervised browser sessions (specs/browser-use.md, "Attention supervision (row 1531)"): the
  // user's deliberate controls go to Main, which validates them against facts it reads itself.
  enrollBrowserAttentionSupervision: (
    request: import("@orvlet/shared/browser-use/attention-supervision").BrowserAttentionSupervisionEnrollRequest,
  ): Promise<import("@orvlet/shared/browser-use/attention-supervision").BrowserAttentionSupervisionState> =>
    ipcRenderer.invoke(PlatformChannels.BrowserAttentionEnroll, request),
  resumeBrowserAttentionSupervision: (
    request: import("@orvlet/shared/browser-use/attention-supervision").BrowserAttentionSupervisionResumeRequest,
  ): Promise<{ resumed: boolean; refusal?: string; state: import("@orvlet/shared/browser-use/attention-supervision").BrowserAttentionSupervisionState }> =>
    ipcRenderer.invoke(PlatformChannels.BrowserAttentionResume, request),
  queryBrowserAttentionSupervision: (
    request: import("@orvlet/shared/browser-use/attention-supervision").BrowserAttentionSupervisionQueryRequest,
  ): Promise<import("@orvlet/shared/browser-use/attention-supervision").BrowserAttentionSupervisionState> =>
    ipcRenderer.invoke(PlatformChannels.BrowserAttentionQuery, request),
  onBrowserAttentionSupervisionState: (
    callback: (payload: import("@orvlet/shared/browser-use/attention-supervision").BrowserAttentionSupervisionState) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: import("@orvlet/shared/browser-use/attention-supervision").BrowserAttentionSupervisionState) =>
      callback(payload);
    ipcRenderer.on(PlatformChannels.BrowserAttentionState, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.BrowserAttentionState, handler);
  },
  browserViewEnsureResident: (payload: BrowserViewCloseTabRequest): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.BrowserViewEnsureResident, payload),
  browserViewRestoreTabs: (
    payload: BrowserViewRestoreTabsRequest,
  ): Promise<BrowserViewRestoredTabShell[]> =>
    ipcRenderer.invoke(PlatformChannels.BrowserViewRestoreTabs, payload),
  /** will UI Free size synchronization to current controlled tab The Real viewport. */
  browserViewUpdateViewport: (payload: { tabId: string; viewport: BrowserViewportSize | null }) =>
    ipcRenderer.invoke(PlatformChannels.BrowserViewUpdateViewport, payload),
  /** Emulate prefers-color-scheme for one browser tab; Main validates the payload. */
  browserViewSetColorScheme: (
    payload: import("@orvlet/shared/browser-use/color-scheme").BrowserViewSetColorSchemeRequest,
  ): Promise<void> => ipcRenderer.invoke(PlatformChannels.BrowserViewSetColorScheme, payload),
  /** Pause/resume relayed agent Input.* while human element picking is active on one browser tab. */
  browserViewSetHumanPicking: (
    payload: import("@orvlet/shared/browser-use/human-picking").BrowserViewSetHumanPickingRequest,
  ): Promise<void> => ipcRenderer.invoke(PlatformChannels.BrowserViewSetHumanPicking, payload),
  /** One-time browser profile cookie import into built-in browser data (row 3215). */
  importChromeBrowserData: (
    request?: import("@orvlet/shared/platform").BrowserDataImportRequest,
  ) => ipcRenderer.invoke(PlatformChannels.ImportChromeBrowserData, request),
  /** Clean the built-in browser cache or all site data. */
  purgeLocalStorageResidue: (): Promise<{ purged: boolean; reason?: string; keys?: number }> =>
    ipcRenderer.invoke(PlatformChannels.PurgeLocalStorageResidue),
  clearEmbeddedBrowserData: (mode: "cache" | "all") =>
    ipcRenderer.invoke(PlatformChannels.ClearEmbeddedBrowserData, mode),
  /** The user's Chrome over CDP (specs/browser-use.md, "Your Chrome"). */
  getUserChromeStatus: (): Promise<import("@orvlet/shared/browser-use/user-chrome").UserChromeStatus> =>
    ipcRenderer.invoke(PlatformChannels.GetUserChromeStatus),
  launchUserChrome: (): Promise<import("@orvlet/shared/browser-use/user-chrome").UserChromeStatus> =>
    ipcRenderer.invoke(PlatformChannels.LaunchUserChrome),
  connectUserChrome: (port: number): Promise<import("@orvlet/shared/browser-use/user-chrome").UserChromeStatus> =>
    ipcRenderer.invoke(PlatformChannels.ConnectUserChrome, port),
  prepareUserChromeExtension: (): Promise<import("@orvlet/shared/browser-use/user-chrome").UserChromeExtensionPairing> =>
    ipcRenderer.invoke(PlatformChannels.PrepareUserChromeExtension),
  disconnectUserChrome: (): Promise<import("@orvlet/shared/browser-use/user-chrome").UserChromeStatus> =>
    ipcRenderer.invoke(PlatformChannels.DisconnectUserChrome),
  grantUserChromeSite: (site: string): Promise<import("@orvlet/shared/browser-use/user-chrome").UserChromeStatus> =>
    ipcRenderer.invoke(PlatformChannels.GrantUserChromeSite, site),
  revokeUserChromeSite: (site: string): Promise<import("@orvlet/shared/browser-use/user-chrome").UserChromeStatus> =>
    ipcRenderer.invoke(PlatformChannels.RevokeUserChromeSite, site),
  onUserChromeStatus: (
    callback: (status: import("@orvlet/shared/browser-use/user-chrome").UserChromeStatus) => void,
  ): (() => void) => {
    const handler = (_event: unknown, status: import("@orvlet/shared/browser-use/user-chrome").UserChromeStatus) =>
      callback(status);
    ipcRenderer.on(PlatformChannels.UserChromeStatusChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.UserChromeStatusChanged, handler);
  },
  listUserBrowserTabs: (): Promise<import("@orvlet/shared/browser-use/user-chrome").UserBrowserTab[]> =>
    ipcRenderer.invoke(PlatformChannels.ListUserBrowserTabs),
  getUserBrowserTabText: (tabId: number): Promise<import("@orvlet/shared/browser-use/user-chrome").UserBrowserPage> =>
    ipcRenderer.invoke(PlatformChannels.GetUserBrowserTabText, tabId),
  onUserBrowserShare: (callback: (share: import("@orvlet/shared/browser-use/user-chrome").UserBrowserShare) => void): (() => void) => {
    const handler = (_event: unknown, share: import("@orvlet/shared/browser-use/user-chrome").UserBrowserShare) => callback(share);
    ipcRenderer.on(PlatformChannels.UserBrowserPageShared, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.UserBrowserPageShared, handler);
  },
  /** Read the development stdio tap proxy The connection state */
  getOrvletStdioTapDevState: (): Promise<OrvletStdioTapDevState> =>
    ipcRenderer.invoke(PlatformChannels.GetOrvletStdioTapDevState),
  /** Registered main Process Modification settings After notification, return disposer */
  onSettingsChanged: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(PlatformChannels.SettingsChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.SettingsChanged, handler);
  },
  /** Register Application Language Change, Return disposer */
  onApplicationLocaleChanged: (callback: (locale: Locale) => void): (() => void) => {
    const handler = (_event: unknown, locale: Locale) => callback(locale);
    ipcRenderer.on(PlatformChannels.ApplicationLocaleChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.ApplicationLocaleChanged, handler);
  },
  getDesktopSessionActivity: () => ipcRenderer.invoke(PlatformChannels.GetDesktopSessionActivity),
  /** Get the installed editor/Terminal list (including icons) */
  getInstalledEditors: () => ipcRenderer.invoke(PlatformChannels.GetInstalledEditors),
  /** Open the route with the specified editor */
  ...(process.platform === "darwin" ? {
    previewLocalFile: (path: string) => ipcRenderer.invoke(PlatformChannels.LocalFileAction, { action: "quick-look", path }),
    shareLocalFile: (path: string) => ipcRenderer.invoke(PlatformChannels.LocalFileAction, { action: "share", path }),
    triggerHapticFeedback: (pattern: "alignment" | "levelChange" | "generic") =>
      ipcRenderer.send(PlatformChannels.TriggerHapticFeedback, pattern),
    setRepresentedFilename: (filePath: string | null): Promise<void> =>
      ipcRenderer.invoke(PlatformChannels.SetWindowRepresentedFilename, filePath),
    getLocalQuickLookThumbnail: (
      request: LocalQuickLookThumbnailRequest,
    ): Promise<LocalQuickLookThumbnailResult> =>
      ipcRenderer.invoke(PlatformChannels.GetLocalQuickLookThumbnail, request),
  } : {}),
  localFileAction: (action: "open" | "reveal" | "quick-look", path: string) =>
    ipcRenderer.invoke(PlatformChannels.LocalFileAction, { action, path }),
  openInEditor: (editorId: string, path: string, options?: OpenInEditorOptions) =>
    ipcRenderer.invoke(PlatformChannels.OpenInEditor, {
      editorId,
      path,
      options,
    }),
  /** Composer ⌃G external editor round trip (specs/external-editor.md) */
  editTextInExternalEditor: (params: { text: string; preferredEditorId?: string | null }) =>
    ipcRenderer.invoke(PlatformChannels.EditTextInExternalEditor, params),
  /** Execute the desktop window level command */
  executeDesktopCommand: (command: DesktopCommandId) =>
    ipcRenderer.invoke(PlatformChannels.ExecuteDesktopCommand, command),
  /** Sync application menu language */
  setApplicationLocale: (locale: Locale) =>
    ipcRenderer.invoke(PlatformChannels.SetApplicationLocale, locale),
  /** Read the host system language */
  getSystemLocale: (): Promise<Locale> => ipcRenderer.invoke(PlatformChannels.GetSystemLocale),
  /** Computer Use status, permission prompts and Stop (specs/computer-use.md) */
  getComputerUseStatus: (): Promise<ComputerUseStatus> =>
    ipcRenderer.invoke(PlatformChannels.GetComputerUseStatus),
  requestComputerUsePermission: (kind: ComputerUsePermissionKind): Promise<ComputerUseStatus> =>
    ipcRenderer.invoke(PlatformChannels.RequestComputerUsePermission, kind),
  openComputerUsePermissionSettings: (kind: ComputerUsePermissionKind): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.OpenComputerUsePermissionSettings, kind),
  stopComputerUse: (): Promise<void> => ipcRenderer.invoke(PlatformChannels.StopComputerUse),
  onComputerUseStatusChanged: (callback: (status: ComputerUseStatus) => void): (() => void) => {
    const handler = (_event: unknown, status: ComputerUseStatus) => callback(status);
    ipcRenderer.on(PlatformChannels.ComputerUseStatusChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.ComputerUseStatusChanged, handler);
  },
  /** Computer Use live preview (specs/computer-use.md, "Live preview") */
  getComputerUsePreviewState: (): Promise<ComputerUsePreviewState> =>
    ipcRenderer.invoke(PlatformChannels.GetComputerUsePreviewState),
  onComputerUsePreviewState: (callback: (state: ComputerUsePreviewState) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = computerUsePreviewStateSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.ComputerUsePreviewState, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.ComputerUsePreviewState, handler);
  },
  onComputerUsePreviewFrame: (callback: (frame: ComputerUsePreviewFrame) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = computerUsePreviewFrameSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.ComputerUsePreviewFrame, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.ComputerUsePreviewFrame, handler);
  },
  setComputerUsePreviewWanted: (wanted: boolean) =>
    ipcRenderer.send(PlatformChannels.SetComputerUsePreviewWanted, wanted === true),
  /** Appshots (specs/appshots.md) */
  getAppshotStatus: (): Promise<QuickEntryStatus | null> => ipcRenderer.invoke(PlatformChannels.GetAppshotStatus),
  getSshTouchIdAgentStatus: (): Promise<SshTouchIdAgentStatus> => ipcRenderer.invoke(PlatformChannels.GetSshTouchIdAgentStatus),
  listSshTouchIdAgentKeys: (): Promise<SshAgentKeyList> => ipcRenderer.invoke(PlatformChannels.ListSshTouchIdAgentKeys),
  manageSshSecureEnclaveKeys: (request: SshSecureEnclaveKeyAction): Promise<SshSecureEnclaveKeysResult> =>
    ipcRenderer.invoke(PlatformChannels.ManageSshSecureEnclaveKeys, request),
  getOrvletPromptCacheEncryption: (): Promise<OrvletPromptCacheEncryptionStatus> =>
    ipcRenderer.invoke(PlatformChannels.GetOrvletPromptCacheEncryption),
  rotateOrvletPromptCacheKey: (): Promise<OrvletPromptCacheEncryptionStatus> =>
    ipcRenderer.invoke(PlatformChannels.RotateOrvletPromptCacheKey),
  getOrvletFlintCheckpoints: (): Promise<OrvletEngineFlintCheckpoints | null> =>
    ipcRenderer.invoke(PlatformChannels.GetOrvletFlintCheckpoints),
  setOrvletFlintCheckpoints: (update: OrvletFlintCheckpointsUpdate): Promise<OrvletEngineFlintCheckpoints | null> =>
    ipcRenderer.invoke(PlatformChannels.SetOrvletFlintCheckpoints, update),
  getAppLockAvailability: async (): Promise<boolean> => {
    const availability: unknown = await ipcRenderer.invoke(PlatformChannels.GetAppLockAvailability);
    return availability === true;
  },
  prepareTrustedContactDraft: async (request: TrustedContactDraftRequest): Promise<TrustedContactDraftResult> => {
    const parsed = trustedContactDraftResultSchema.safeParse(await ipcRenderer.invoke(PlatformChannels.PrepareTrustedContactDraft, request));
    return parsed.success ? parsed.data : { opened: false, copied: false, error: "The draft answer was not valid." };
  },
  isMeetingCaptureActive: async (): Promise<boolean> => (await ipcRenderer.invoke(PlatformChannels.IsMeetingCaptureActive)) === true,
  startMeetingCapture: async (request: { includeSystemAudio: boolean; consent: true }) => meetingCaptureStartedSchema.parse(await ipcRenderer.invoke(PlatformChannels.StartMeetingCapture, request)),
  readMeetingCapture: async (request: { captureId: string; stop?: boolean }) => meetingCaptureReadSchema.parse(await ipcRenderer.invoke(PlatformChannels.ReadMeetingCapture, request)),
  onMeetingTranscriptCommand: (callback: (command: MeetingTranscriptCommand) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = meetingTranscriptCommandSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.MeetingTranscriptCommand, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.MeetingTranscriptCommand, handler);
  },
  trashTaskRecord: async (request: TrashTaskRecordRequest): Promise<TrashTaskRecordResult> => {
    const parsed = trashTaskRecordResultSchema.safeParse(await ipcRenderer.invoke(PlatformChannels.TrashTaskRecord, request));
    return parsed.success ? parsed.data : { ok: false, message: "The Trash answer was not valid." };
  },
  transcribeMeetingRecording: async (taskId: string): Promise<MeetingNotesTranscribeResult> => {
    const parsed = meetingNotesTranscribeResultSchema.safeParse(
      await ipcRenderer.invoke(PlatformChannels.TranscribeMeetingRecording, { taskId: String(taskId) }),
    );
    return parsed.success ? parsed.data : { ok: false, message: "The transcription answer was not valid." };
  },
  discardMeetingRecording: async (recordingId: string, options?: { keep?: boolean }): Promise<MeetingNotesDiscardResult> => {
    const parsed = meetingNotesDiscardResultSchema.safeParse(
      await ipcRenderer.invoke(PlatformChannels.DiscardMeetingRecording, { recordingId, keep: options?.keep === true }),
    );
    return parsed.success ? parsed.data : { ok: false, message: "The discard answer was not valid." };
  },
  alignTranscriptFile: async (): Promise<TranscriptAlignmentFileResult> => {
    const parsed = transcriptAlignmentFileResultSchema.safeParse(
      await ipcRenderer.invoke(PlatformChannels.AlignTranscriptFile),
    );
    return parsed.success ? parsed.data : { ok: false, message: "The alignment answer was not valid." };
  },
  /** Scan document images to a searchable PDF (specs/document-scan-pdf.md); every answer is validated. */
  listDocumentScanCameras: async (): Promise<DocumentScanCameraListResult> => {
    const parsed = documentScanCameraListResultSchema.safeParse(await ipcRenderer.invoke(PlatformChannels.ListDocumentScanCameras));
    return parsed.success ? parsed.data : { ok: false, message: "Could not list cameras." };
  },
  captureDocumentScanCamera: async (request: DocumentScanCameraCaptureRequest): Promise<DocumentScanCameraCaptureResult> => {
    const parsed = documentScanCameraCaptureResultSchema.safeParse(await ipcRenderer.invoke(PlatformChannels.CaptureDocumentScanCamera, request));
    return parsed.success ? parsed.data : { ok: false, message: "Camera capture failed." };
  },
  chooseDocumentScanImages: async (request: DocumentScanChooseRequest): Promise<DocumentScanChooseResult> => {
    const parsed = documentScanChooseResultSchema.safeParse(
      await ipcRenderer.invoke(PlatformChannels.ChooseDocumentScanImages, request),
    );
    return parsed.success ? parsed.data : { ok: false, message: "The scan answer was not valid." };
  },
  runDocumentScan: async (request: DocumentScanRunRequest): Promise<DocumentScanRunResult> => {
    const parsed = documentScanRunResultSchema.safeParse(await ipcRenderer.invoke(PlatformChannels.RunDocumentScan, request));
    return parsed.success ? parsed.data : { ok: false, jobId: request.jobId, message: "The scan answer was not valid." };
  },
  cancelDocumentScan: async (jobId: string): Promise<void> => {
    await ipcRenderer.invoke(PlatformChannels.CancelDocumentScan, jobId);
  },
  saveDocumentScan: async (resultId: string): Promise<DocumentScanSaveResult> => {
    const parsed = documentScanSaveResultSchema.safeParse(await ipcRenderer.invoke(PlatformChannels.SaveDocumentScan, resultId));
    return parsed.success ? parsed.data : { ok: false, message: "The save answer was not valid." };
  },
  discardDocumentScan: async (request: DocumentScanDiscardRequest): Promise<void> => {
    await ipcRenderer.invoke(PlatformChannels.DiscardDocumentScan, request);
  },
  onDocumentScanProgress: (callback: (progress: DocumentScanProgress) => void): (() => void) => {
    const handler = (_event: unknown, progress: unknown) => {
      const parsed = documentScanProgressSchema.safeParse(progress);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.DocumentScanProgress, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.DocumentScanProgress, handler);
  },
  captureVoiceScreenContext: async (voiceSessionId: string): Promise<AppshotDelivery> => {
    const request = voiceSessionRequestSchema.safeParse({ sessionId: voiceSessionId });
    if (!request.success) return { ok: false, code: "not_supported" };
    const parsed = appshotDeliverySchema.safeParse(
      await ipcRenderer.invoke(PlatformChannels.CaptureVoiceScreenContext, request.data),
    );
    return parsed.success ? parsed.data : { ok: false, code: "screenshot_failed" };
  },
  onAppshotDelivered: (callback: (delivery: AppshotDelivery) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = appshotDeliverySchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.AppshotDelivered, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.AppshotDelivered, handler);
  },
  /** Link preview cards, fetched by Main (specs/link-previews.md) */
  fetchLinkPreview: (url: string): Promise<LinkPreviewResult> =>
    ipcRenderer.invoke(PlatformChannels.FetchLinkPreview, url),
  fetchMediaUrl: (url: string): Promise<MediaFetchResult> => ipcRenderer.invoke(PlatformChannels.FetchMediaUrl, url),
  /** Kept provider hosts (specs/persistent-provider-hosts.md) */
  endAllProviderHosts: (): Promise<EndAllProviderHostsResult> => ipcRenderer.invoke(PlatformChannels.EndAllProviderHosts),
  /** Live session sharing (specs/collab.md) */
  getCollabState: (): Promise<CollabState> => ipcRenderer.invoke(PlatformChannels.CollabGetState),
  startCollab: (request: CollabStartRequest): Promise<CollabState> =>
    ipcRenderer.invoke(PlatformChannels.CollabStart, request),
  stopCollab: (): Promise<CollabState> => ipcRenderer.invoke(PlatformChannels.CollabStop),
  setCollabAllowPrompts: (guestId: string, allow: boolean): Promise<CollabState> =>
    ipcRenderer.invoke(PlatformChannels.CollabSetAllowPrompts, { guestId: String(guestId), allow: allow === true }),
  removeCollabGuest: (guestId: string): Promise<CollabState> =>
    ipcRenderer.invoke(PlatformChannels.CollabRemoveGuest, { guestId: String(guestId) }),
  renewCollabCode: (): Promise<CollabState> => ipcRenderer.invoke(PlatformChannels.CollabRenewCode),
  onCollabStateChanged: (callback: (state: CollabState) => void): (() => void) => {
    const handler = (_event: unknown, state: CollabState) => callback(state);
    ipcRenderer.on(PlatformChannels.CollabStateChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.CollabStateChanged, handler);
  },
  publishCollabTask: (report: CollabTaskReport) => ipcRenderer.send(PlatformChannels.CollabPublishTask, report),
  onCollabGuestPrompt: (callback: (prompt: CollabGuestPrompt) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = collabGuestPromptSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.CollabGuestPrompt, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.CollabGuestPrompt, handler);
  },
  reportCollabGuestPromptResult: (result: CollabGuestPromptResult) =>
    ipcRenderer.send(PlatformChannels.CollabGuestPromptResult, result),
  /** Held guest-request inbox (specs/collab-guest-inbox-row3155.md) */
  onCollabInboxUpload: (callback: (upload: CollabInboxUpload) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = collabInboxUploadSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.CollabInboxUpload, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.CollabInboxUpload, handler);
  },
  onCollabInboxCancel: (callback: (cancel: CollabInboxCancel) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = collabInboxCancelSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.CollabInboxCancel, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.CollabInboxCancel, handler);
  },
  reportCollabInboxResult: (result: CollabInboxHoldResult) =>
    ipcRenderer.send(PlatformChannels.CollabInboxHoldResult, collabInboxHoldResultSchema.parse(result)),
  /** Co-editing a file with the guest (specs/collab-coediting.md) */
  openCollabDoc: (request: CollabDocOpen): Promise<boolean> => ipcRenderer.invoke(PlatformChannels.CollabDocOpen, request),
  closeCollabDoc: (request: CollabDocClose) => ipcRenderer.send(PlatformChannels.CollabDocClose, request),
  sendCollabDocMessages: (payload: CollabDocMessages) => ipcRenderer.send(PlatformChannels.CollabDocToGuest, payload),
  onCollabDocFromGuest: (callback: (payload: CollabDocMessages) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = collabDocMessagesSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.CollabDocFromGuest, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.CollabDocFromGuest, handler);
  },
  /** Group conversations (specs/collab-group-conversation-row1477.md) */
  setCollabGuestRole: (guestId: string, role: CollabGuestRole): Promise<CollabState> =>
    ipcRenderer.invoke(PlatformChannels.CollabSetGuestRole, { guestId: String(guestId), role }),
  postCollabHostMessage: (text: string): Promise<CollabState> =>
    ipcRenderer.invoke(PlatformChannels.CollabPostHostMessage, { text: String(text) }),
  getCollabAttachmentText: (attachmentId: string): Promise<string | null> =>
    ipcRenderer.invoke(PlatformChannels.CollabAttachmentText, String(attachmentId)),
  getCollabPeerState: (): Promise<CollabPeerState> => ipcRenderer.invoke(PlatformChannels.CollabPeerGetState),
  joinCollabPeer: (invitation: string, name?: string): Promise<CollabPeerState> =>
    ipcRenderer.invoke(PlatformChannels.CollabPeerJoin, { invitation: String(invitation), ...(name ? { name: String(name) } : {}) }),
  postCollabPeerMessage: (text: string, attachment?: CollabAttachment): Promise<CollabPeerPostResult> =>
    ipcRenderer.invoke(PlatformChannels.CollabPeerPost, { text: String(text), ...(attachment ? { attachment } : {}) }),
  getCollabPeerAttachment: (attachmentId: string): Promise<CollabAttachment | null> =>
    ipcRenderer.invoke(PlatformChannels.CollabPeerAttachment, String(attachmentId)),
  leaveCollabPeer: (): Promise<CollabPeerState> => ipcRenderer.invoke(PlatformChannels.CollabPeerLeave),
  onCollabPeerStateChanged: (callback: (state: CollabPeerState) => void): (() => void) => {
    const handler = (_event: unknown, state: CollabPeerState) => callback(state);
    ipcRenderer.on(PlatformChannels.CollabPeerStateChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.CollabPeerStateChanged, handler);
  },
  /** Member-scoped shared projects (specs/project-share-members-row1478.md) */
  getProjectShareState: (): Promise<ProjectShareState> => ipcRenderer.invoke(PlatformChannels.ProjectShareGetState),
  startProjectShare: (request: ProjectShareStartRequest): Promise<ProjectShareState> =>
    ipcRenderer.invoke(PlatformChannels.ProjectShareStart, request),
  stopProjectShare: (): Promise<ProjectShareState> => ipcRenderer.invoke(PlatformChannels.ProjectShareStop),
  setProjectShareRole: (memberId: string, role: ProjectShareRole): Promise<ProjectShareState> =>
    ipcRenderer.invoke(PlatformChannels.ProjectShareSetRole, { memberId: String(memberId), role }),
  removeProjectShareMember: (memberId: string): Promise<ProjectShareState> =>
    ipcRenderer.invoke(PlatformChannels.ProjectShareRemoveMember, { memberId: String(memberId) }),
  renewProjectShareCode: (): Promise<ProjectShareState> => ipcRenderer.invoke(PlatformChannels.ProjectShareRenewCode),
  setProjectShareMemberPerson: (memberId: string, personId: string | null): Promise<ProjectShareState> =>
    ipcRenderer.invoke(PlatformChannels.ProjectShareSetPerson, { memberId: String(memberId), personId: personId === null ? null : String(personId) }),
  onProjectShareStateChanged: (callback: (state: ProjectShareState) => void): (() => void) => {
    const handler = (_event: unknown, state: ProjectShareState) => callback(state);
    ipcRenderer.on(PlatformChannels.ProjectShareStateChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.ProjectShareStateChanged, handler);
  },
  publishProjectShareTask: (report: ProjectShareTaskReport) => ipcRenderer.send(PlatformChannels.ProjectSharePublishTask, report),
  onProjectShareRequest: (callback: (request: ProjectShareRequest) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = projectShareRequestSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.ProjectShareRequest, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.ProjectShareRequest, handler);
  },
  reportProjectShareResult: (result: ProjectShareResult) => ipcRenderer.send(PlatformChannels.ProjectShareResult, result),
  /** LAN member relay for guardian links and lessons (specs/lan-member-relay.md) */
  getLanRelayState: (): Promise<LanRelayState> => ipcRenderer.invoke(PlatformChannels.LanRelayGetState),
  startLanRelay: (request: LanRelayStartRequest): Promise<LanRelayState> => ipcRenderer.invoke(PlatformChannels.LanRelayStart, request),
  stopLanRelay: (feature: LanRelayFeature): Promise<LanRelayState> => ipcRenderer.invoke(PlatformChannels.LanRelayStop, String(feature)),
  issueLanRelayCode: (request: LanRelayIssueCodeRequest): Promise<{ state: LanRelayState; invitation: string | null }> =>
    ipcRenderer.invoke(PlatformChannels.LanRelayIssueCode, request),
  revokeLanRelayMembers: (request: LanRelayRevokeRequest): Promise<LanRelayState> => ipcRenderer.invoke(PlatformChannels.LanRelayRevoke, request),
  notifyLanRelayMembers: (request: LanRelayNotifyRequest) => ipcRenderer.send(PlatformChannels.LanRelayNotify, request),
  onLanRelayStateChanged: (callback: (state: LanRelayState) => void): (() => void) => {
    const handler = (_event: unknown, state: LanRelayState) => callback(state);
    ipcRenderer.on(PlatformChannels.LanRelayStateChanged, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.LanRelayStateChanged, handler);
  },
  onLanRelayRequest: (callback: (request: LanRelayRequest) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => {
      const parsed = lanRelayRequestSchema.safeParse(payload);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.LanRelayRequest, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.LanRelayRequest, handler);
  },
  reportLanRelayResult: (result: LanRelayResult) => ipcRenderer.send(PlatformChannels.LanRelayResult, result),
  /** Voice input: on-device dictation through the Main-owned helper (specs/voice-input.md) */
  getVoiceStatus: (language?: string): Promise<VoiceStatus> =>
    ipcRenderer.invoke(PlatformChannels.GetVoiceStatus, language ? { language } : undefined),
  listVoiceLanguages: (): Promise<VoiceLanguageOption[]> =>
    ipcRenderer.invoke(PlatformChannels.ListVoiceLanguages),
  requestVoicePermission: (kind: VoicePermissionKind): Promise<VoiceStatus> =>
    ipcRenderer.invoke(PlatformChannels.RequestVoicePermission, kind),
  openVoicePrivacySettings: (kind: VoicePermissionKind): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.OpenVoicePrivacySettings, kind),
  installVoiceLanguage: (language: string): Promise<VoiceCommandResult> =>
    ipcRenderer.invoke(PlatformChannels.InstallVoiceLanguage, { language }),
  startVoiceDictation: (): Promise<VoiceStartResult> =>
    ipcRenderer.invoke(PlatformChannels.StartVoiceDictation),
  stopVoiceDictation: (sessionId: string): Promise<VoiceCommandResult> =>
    ipcRenderer.invoke(PlatformChannels.StopVoiceDictation, { sessionId }),
  cancelVoiceDictation: (sessionId: string): Promise<VoiceCommandResult> =>
    ipcRenderer.invoke(PlatformChannels.CancelVoiceDictation, { sessionId }),
  getVoicePreferences: (): Promise<VoicePreferences> =>
    ipcRenderer.invoke(PlatformChannels.GetVoicePreferences),
  onVoiceDictationEvent: (callback: (event: VoiceEvent) => void): (() => void) => {
    const handler = (_event: unknown, event: VoiceEvent) => callback(event);
    ipcRenderer.on(PlatformChannels.VoiceDictationEvent, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.VoiceDictationEvent, handler);
  },
  /** Voice conversation mode and the wake word (specs/voice-conversation.md) */
  startVoiceConversation: (): Promise<VoiceConversationStartResult> =>
    ipcRenderer.invoke(PlatformChannels.StartVoiceConversation),
  stopVoiceConversation: (sessionId: string): Promise<VoiceCommandResult> =>
    ipcRenderer.invoke(PlatformChannels.StopVoiceConversation, { sessionId }),
  startVoiceCamera: (sessionId: string): Promise<VoiceCommandResult> =>
    ipcRenderer.invoke(PlatformChannels.StartVoiceCamera, { sessionId }),
  stopVoiceCamera: (sessionId: string): Promise<VoiceCommandResult> =>
    ipcRenderer.invoke(PlatformChannels.StopVoiceCamera, { sessionId }),
  getVoiceAvatarCharacter: (): Promise<VoiceAvatarCharacter | null> =>
    ipcRenderer
      .invoke(PlatformChannels.GetVoiceAvatarCharacter)
      .then((result: unknown) => (result === null ? null : voiceAvatarCharacterSchema.parse(result))),
  chooseVoiceAvatarCharacter: (): Promise<VoiceAvatarCharacterChooseResult> =>
    ipcRenderer.invoke(PlatformChannels.ChooseVoiceAvatarCharacter),
  readVoiceAvatarCharacter: (): Promise<Uint8Array | null> =>
    ipcRenderer
      .invoke(PlatformChannels.ReadVoiceAvatarCharacter)
      .then((result: unknown) => (result instanceof Uint8Array ? result : null)),
  removeVoiceAvatarCharacter: (): Promise<void> => ipcRenderer.invoke(PlatformChannels.RemoveVoiceAvatarCharacter),
  onVoiceConversationEvent: (callback: (event: VoiceConversationEvent) => void): (() => void) => {
    const handler = (_event: unknown, event: VoiceConversationEvent) => callback(event);
    ipcRenderer.on(PlatformChannels.VoiceConversationEvent, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.VoiceConversationEvent, handler);
  },
  getVoiceMicState: (): Promise<VoiceMicState> => ipcRenderer.invoke(PlatformChannels.GetVoiceMicState),
  onVoiceMicState: (callback: (state: VoiceMicState) => void): (() => void) => {
    const handler = (_event: unknown, state: VoiceMicState) => callback(state);
    ipcRenderer.on(PlatformChannels.VoiceMicState, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.VoiceMicState, handler);
  },
  onVoiceWake: (callback: (event: VoiceWakeEvent) => void): (() => void) => {
    const handler = (_event: unknown, event: VoiceWakeEvent) => callback(event);
    ipcRenderer.on(PlatformChannels.VoiceWake, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.VoiceWake, handler);
  },
  listVoiceInputDevices: (): Promise<VoiceInputDevicesResult> =>
    ipcRenderer.invoke(PlatformChannels.ListVoiceInputDevices),
  getVoiceRecentDictations: (): Promise<VoiceRecentDictation[]> =>
    ipcRenderer.invoke(PlatformChannels.GetVoiceRecentDictations),
  clearVoiceRecentDictations: (): Promise<void> => ipcRenderer.invoke(PlatformChannels.ClearVoiceRecentDictations),
  onVoiceModeToggle: (callback: (event: VoiceModeToggleEvent) => void): (() => void) => {
    const handler = (_event: unknown, event: VoiceModeToggleEvent) => callback(event);
    ipcRenderer.on(PlatformChannels.VoiceModeToggle, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.VoiceModeToggle, handler);
  },
  getVoiceModeShortcutStatus: (): Promise<VoiceModeShortcutStatus> =>
    ipcRenderer.invoke(PlatformChannels.GetVoiceModeShortcutStatus),
  getGlobalDictationShortcutStatus: (): Promise<QuickEntryStatus | null> =>
    ipcRenderer.invoke(PlatformChannels.GetGlobalDictationShortcutStatus),
  /** Orvlet Engine voices for Read aloud (specs/task-quick-actions.md §7) */
  listEngineVoices: (): Promise<EngineVoicesResult> => ipcRenderer.invoke(PlatformChannels.ListEngineVoices),
  getPersonalVoiceAuthorization: (): Promise<PersonalVoiceAuthorizationResult> =>
    ipcRenderer.invoke(PlatformChannels.GetPersonalVoiceAuthorization),
  authorizePersonalVoice: (): Promise<PersonalVoiceAuthorizationResult> =>
    ipcRenderer.invoke(PlatformChannels.AuthorizePersonalVoice),
  // An AbortSignal does not cross contextBridge, so the renderer owns the signal and names the
  // render with a request id it then cancels by (specs/orvlet-engine.md, "Speech").
  synthesizeEngineSpeech: (request: EngineSpeechRequest, requestId: string): Promise<EngineSpeechResult> =>
    ipcRenderer.invoke(PlatformChannels.SynthesizeEngineSpeech, { ...request, requestId }),
  cancelEngineSpeech: (requestId: string): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.CancelEngineSpeech, requestId),
  /** Local speech routes run by `orvlet speech` (specs/local-speech-routes.md, "Desktop") */
  synthesizeLocalSpeech: (request: LocalSpeechRequest, requestId: string): Promise<LocalSpeechResult> =>
    ipcRenderer.invoke(PlatformChannels.SynthesizeLocalSpeech, { request, requestId }),
  cancelLocalSpeech: (requestId: string): Promise<void> => ipcRenderer.invoke(PlatformChannels.CancelLocalSpeech, requestId),
  listKokoroVoices: (): Promise<KokoroVoicesResult> => ipcRenderer.invoke(PlatformChannels.ListKokoroVoices),
  discoverOpenSpeechModels: (): Promise<OpenSpeechDiscoveryResult> => ipcRenderer.invoke(PlatformChannels.DiscoverOpenSpeechModels),
  listVoiceProfiles: (): Promise<VoiceProfilesResult> => ipcRenderer.invoke(PlatformChannels.ListVoiceProfiles),
  createVoiceProfile: (request: VoiceProfileCreateRequest): Promise<VoiceProfileResult> =>
    ipcRenderer.invoke(PlatformChannels.CreateVoiceProfile, request),
  deleteVoiceProfile: (profileId: string): Promise<LocalSpeechActionResult> =>
    ipcRenderer.invoke(PlatformChannels.DeleteVoiceProfile, profileId),
  chooseVoiceProfileClip: (): Promise<VoiceProfileClip | null> => ipcRenderer.invoke(PlatformChannels.ChooseVoiceProfileClip),
  startVoiceProfileRecording: (): Promise<VoiceStartResult> => ipcRenderer.invoke(PlatformChannels.StartVoiceProfileRecording),
  /** Designed voices (row 1636); a design is cancelled with cancelLocalSpeech(requestId). */
  designVoice: (request: VoiceDesignRequest, requestId: string): Promise<VoiceDesignResult> =>
    ipcRenderer.invoke(PlatformChannels.DesignVoice, { request, requestId }),
  listVoicePreviews: (): Promise<VoicePreviewsResult> => ipcRenderer.invoke(PlatformChannels.ListVoicePreviews),
  readVoicePreviewSample: (request: VoicePreviewSampleRequest): Promise<VoicePreviewAudioResult> =>
    ipcRenderer.invoke(PlatformChannels.ReadVoicePreviewSample, request),
  discardVoicePreview: (previewId: string): Promise<LocalSpeechActionResult> => ipcRenderer.invoke(PlatformChannels.DiscardVoicePreview, previewId),
  saveDesignedVoice: (request: DesignedVoiceSaveRequest): Promise<DesignedVoiceResult> => ipcRenderer.invoke(PlatformChannels.SaveDesignedVoice, request),
  listDesignedVoices: (): Promise<DesignedVoicesResult> => ipcRenderer.invoke(PlatformChannels.ListDesignedVoices),
  renameDesignedVoice: (request: DesignedVoiceRenameRequest): Promise<DesignedVoiceResult> =>
    ipcRenderer.invoke(PlatformChannels.RenameDesignedVoice, request),
  deleteDesignedVoice: (voiceId: string): Promise<LocalSpeechActionResult> => ipcRenderer.invoke(PlatformChannels.DeleteDesignedVoice, voiceId),
  /** The neural speech model (specs/neural-voice-synthesis.md) */
  getNeuralSpeechStatus: (): Promise<NeuralSpeechResult> => ipcRenderer.invoke(PlatformChannels.GetNeuralSpeechStatus),
  installNeuralSpeech: (acceptLicense?: string): Promise<NeuralSpeechResult> =>
    ipcRenderer.invoke(PlatformChannels.InstallNeuralSpeech, acceptLicense ? { acceptLicense } : undefined),
  cancelNeuralSpeechInstall: (): Promise<NeuralSpeechResult> => ipcRenderer.invoke(PlatformChannels.CancelNeuralSpeechInstall),
  removeNeuralSpeech: (): Promise<NeuralSpeechResult> => ipcRenderer.invoke(PlatformChannels.RemoveNeuralSpeech),
  /** Speaker identification (specs/speakerkit-voiceprint-diarization-v153-row-1190.md) */
  getSpeakerDiarizationStatus: (): Promise<SpeakerDiarizationStatusResult> =>
    ipcRenderer.invoke(PlatformChannels.GetSpeakerDiarizationStatus),
  installSpeakerDiarization: (): Promise<SpeakerDiarizationStatusResult> =>
    ipcRenderer.invoke(PlatformChannels.InstallSpeakerDiarization),
  cancelSpeakerDiarizationInstall: (): Promise<SpeakerDiarizationStatusResult> =>
    ipcRenderer.invoke(PlatformChannels.CancelSpeakerDiarizationInstall),
  removeSpeakerDiarization: (): Promise<SpeakerDiarizationStatusResult> =>
    ipcRenderer.invoke(PlatformChannels.RemoveSpeakerDiarization),
  identifySpeakers: (request: IdentifySpeakersRequest): Promise<SpeakerIdentificationResult> =>
    ipcRenderer.invoke(PlatformChannels.IdentifySpeakers, request),
  cancelSpeakerIdentification: (): Promise<void> => ipcRenderer.invoke(PlatformChannels.CancelSpeakerIdentification),
  onSpeakerIdentificationProgress: (callback: (progress: SpeakerIdentificationProgress) => void): (() => void) => {
    const handler = (_event: unknown, progress: SpeakerIdentificationProgress) => callback(progress);
    ipcRenderer.on(PlatformChannels.SpeakerIdentificationProgress, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.SpeakerIdentificationProgress, handler);
  },
  listVoiceprints: (): Promise<VoiceprintsResult> => ipcRenderer.invoke(PlatformChannels.ListVoiceprints),
  saveVoiceprint: (request: SaveVoiceprintRequest): Promise<VoiceprintsResult> =>
    ipcRenderer.invoke(PlatformChannels.SaveVoiceprint, request),
  renameVoiceprint: (request: RenameVoiceprintRequest): Promise<VoiceprintsResult> =>
    ipcRenderer.invoke(PlatformChannels.RenameVoiceprint, request),
  deleteVoiceprint: (request: DeleteVoiceprintRequest): Promise<VoiceprintsResult> =>
    ipcRenderer.invoke(PlatformChannels.DeleteVoiceprint, request),
  endEngineReasoning: (request: EngineReasoningEndRequest): Promise<EngineReasoningEndResult> =>
    ipcRenderer.invoke(PlatformChannels.EndEngineReasoning, request),
  /** Train and export (specs/train-and-export.md) */
  trainAndExport: (request: TrainingRequest): Promise<TrainingResult> =>
    ipcRenderer.invoke(PlatformChannels.TrainAndExport, request),
  /** Specialists tab (specs/specialist-workbench.md) */
  specialistRouting: (request: SpecialistRoutingRequest): Promise<SpecialistRoutingResult> =>
    ipcRenderer.invoke(PlatformChannels.SpecialistRouting, request),
  /** Images panel (specs/orvlet-engine-images.md) */
  engineScenes3d: (request: EngineScene3dRequest): Promise<EngineScene3dResult> =>
    ipcRenderer.invoke(PlatformChannels.EngineScenes3d, request),
  enginePromptEnhance: (request: PromptEnhanceRequest): Promise<PromptEnhanceResult> =>
    ipcRenderer.invoke(PlatformChannels.EnginePromptEnhance, request),
  engineFileMention: (request: FileMentionLocalRequest): Promise<FileMentionLocalResult> =>
    ipcRenderer.invoke(PlatformChannels.EngineFileMention, request),
  generateEngineImage: (request: EngineImageGenerateRequest): Promise<EngineImageGenerateResult> =>
    ipcRenderer.invoke(PlatformChannels.GenerateEngineImage, request),
  cancelEngineImage: (requestId: string): Promise<void> => ipcRenderer.invoke(PlatformChannels.CancelEngineImage, requestId),
  onEngineImageProgress: (callback: (progress: EngineImageProgress) => void): (() => void) => {
    const handler = (_event: unknown, progress: EngineImageProgress) => callback(progress);
    ipcRenderer.on(PlatformChannels.EngineImageProgress, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.EngineImageProgress, handler);
  },
  listEngineImages: (): Promise<EngineImageListResult> => ipcRenderer.invoke(PlatformChannels.ListEngineImages),
  readEngineImage: (id: string): Promise<EngineImageReadResult> => ipcRenderer.invoke(PlatformChannels.ReadEngineImage, id),
  saveEngineImage: (id: string): Promise<EngineImageActionResult> => ipcRenderer.invoke(PlatformChannels.SaveEngineImage, id),
  copyEngineImage: (id: string): Promise<EngineImageActionResult> => ipcRenderer.invoke(PlatformChannels.CopyEngineImage, id),
  engineImageWorkspace: (request: ImageWorkspaceRequest): Promise<ImageWorkspaceResult> =>
    ipcRenderer.invoke(PlatformChannels.EngineImageWorkspace, request),
  pickEngineControlImage: (): Promise<EngineImageControlPickResult> => ipcRenderer.invoke(PlatformChannels.PickEngineControlImage),
  pickEngineImageReferences: (): Promise<EngineImageReferencePickResult> => ipcRenderer.invoke(PlatformChannels.PickEngineImageReferences),
  revealEngineImage: (id: string): Promise<EngineImageActionResult> =>
    ipcRenderer.invoke(PlatformChannels.RevealEngineImage, id),
  /** Apple data connectors: privacy state and prompts (specs/apple-connectors.md) */
  getAppleConnectorsStatus: (): Promise<AppleConnectorsStatus> =>
    ipcRenderer.invoke(PlatformChannels.GetAppleConnectorsStatus),
  requestAppleConnectorAccess: (connector: AppleConnectorId): Promise<AppleConnectorsStatus> =>
    ipcRenderer.invoke(PlatformChannels.RequestAppleConnectorAccess, connector),
  openAppleConnectorPrivacySettings: (connector: AppleConnectorId): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.OpenAppleConnectorPrivacySettings, connector),
  openCalendarAccounts: (): Promise<void> => ipcRenderer.invoke(PlatformChannels.OpenCalendarAccounts),
  /** Device screen pane (specs/device-tools.md) */
  listMobileDeviceScreens: (): Promise<MobileDeviceScreenList> =>
    ipcRenderer.invoke(PlatformChannels.ListMobileDeviceScreens),
  captureMobileDeviceScreen: (request: MobileDeviceScreenCaptureRequest): Promise<MobileDeviceScreenCapture> =>
    ipcRenderer.invoke(PlatformChannels.CaptureMobileDeviceScreen, request),
  sendMobileDeviceScreenInput: (request: MobileDeviceScreenInputRequest): Promise<MobileDeviceScreenInputResult> =>
    ipcRenderer.invoke(PlatformChannels.SendMobileDeviceScreenInput, request),
  startMobileDeviceScreenStream: (
    request: MobileDeviceScreenStreamStartRequest,
  ): Promise<MobileDeviceScreenStreamResult> =>
    ipcRenderer.invoke(PlatformChannels.StartMobileDeviceScreenStream, request),
  stopMobileDeviceScreenStream: (streamId: string): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.StopMobileDeviceScreenStream, { streamId }),
  onMobileDeviceScreenStreamEvent: (callback: (event: MobileDeviceScreenStreamEvent) => void): (() => void) => {
    const handler = (_event: unknown, value: unknown) => {
      if (isMobileDeviceScreenStreamEvent(value)) callback(value);
    };
    ipcRenderer.on(PlatformChannels.MobileDeviceScreenStreamEvent, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.MobileDeviceScreenStreamEvent, handler);
  },
  /** Record a demonstration into a skill (specs/demonstration-skill-recorder.md) */
  demonstration: {
    start: (options?: DemonstrationStartOptions): Promise<DemonstrationStartResult> => ipcRenderer.invoke(PlatformChannels.DemonstrationStart, options),
    stop: (): Promise<DemonstrationDocument | null> => ipcRenderer.invoke(PlatformChannels.DemonstrationStop),
    note: (text: string): Promise<boolean> => ipcRenderer.invoke(PlatformChannels.DemonstrationNote, text),
    takeLast: (): Promise<DemonstrationDocument | null> => ipcRenderer.invoke(PlatformChannels.DemonstrationTakeLast),
    getStatus: (): Promise<DemonstrationStatus> => ipcRenderer.invoke(PlatformChannels.DemonstrationGetStatus),
    onStatusChanged: (callback: (status: DemonstrationStatus) => void): (() => void) => {
      const handler = (_event: unknown, status: DemonstrationStatus) => callback(status);
      ipcRenderer.on(PlatformChannels.DemonstrationStatusChanged, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.DemonstrationStatusChanged, handler);
    },
    onFinished: (callback: (document: DemonstrationDocument) => void): (() => void) => {
      const handler = (_event: unknown, document: DemonstrationDocument) => callback(document);
      ipcRenderer.on(PlatformChannels.DemonstrationFinished, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.DemonstrationFinished, handler);
    },
  },
  /** Browser memory of the built-in browser (specs/browser-memory.md) */
  browserMemory: {
    getStatus: (): Promise<BrowserMemoryStatus> => ipcRenderer.invoke(PlatformChannels.BrowserMemoryGetStatus),
    list: (): Promise<BrowserMemoryEntry[]> => ipcRenderer.invoke(PlatformChannels.BrowserMemoryList),
    deleteEntry: (id: string): Promise<number> => ipcRenderer.invoke(PlatformChannels.BrowserMemoryDeleteEntry, id),
    deleteSite: (origin: string): Promise<number> => ipcRenderer.invoke(PlatformChannels.BrowserMemoryDeleteSite, origin),
    deleteAll: (): Promise<void> => ipcRenderer.invoke(PlatformChannels.BrowserMemoryDeleteAll),
    onStatusChanged: (callback: (status: BrowserMemoryStatus) => void): (() => void) => {
      const handler = (_event: unknown, status: BrowserMemoryStatus) => callback(status);
      ipcRenderer.on(PlatformChannels.BrowserMemoryStatusChanged, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.BrowserMemoryStatusChanged, handler);
    },
  },
  /** Chronicle, local screen memory (specs/chronicle-screen-memory.md) */
  chronicle: {
    getStatus: (): Promise<ChronicleStatus> => ipcRenderer.invoke(PlatformChannels.ChronicleGetStatus),
    deleteAll: (): Promise<void> => ipcRenderer.invoke(PlatformChannels.ChronicleDeleteAll),
    onStatusChanged: (callback: (status: ChronicleStatus) => void): (() => void) => {
      const handler = (_event: unknown, status: ChronicleStatus) => callback(status);
      ipcRenderer.on(PlatformChannels.ChronicleStatusChanged, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.ChronicleStatusChanged, handler);
    },
  },
  /** The Ollama server Orvlet starts with chosen limits (specs/ollama-server-limits-row-626.md); Main validates */
  ollamaServer: {
    getStatus: (request?: OllamaServerStatusRequest): Promise<OllamaManagedServerStatus> =>
      ipcRenderer.invoke(PlatformChannels.OllamaServerGetStatus, request),
    start: (request: OllamaServerStartRequest): Promise<OllamaManagedServerStatus> =>
      ipcRenderer.invoke(PlatformChannels.OllamaServerStart, request),
    stop: (): Promise<OllamaManagedServerStatus> => ipcRenderer.invoke(PlatformChannels.OllamaServerStop),
    onStatusChanged: (callback: (status: OllamaManagedServerStatus) => void): (() => void) => {
      const handler = (_event: unknown, status: OllamaManagedServerStatus) => callback(status);
      ipcRenderer.on(PlatformChannels.OllamaServerStatusChanged, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.OllamaServerStatusChanged, handler);
    },
  },
  /** Managed external engine installs (specs/managed-engine-installs-row-1631.md); Main validates */
  managedEngines: {
    refreshExternal: (): Promise<ManagedEnginesStatus> => ipcRenderer.invoke(PlatformChannels.ManagedEnginesRefreshExternal),
    previewExternal: (request: import("@orvlet/shared/managed-engine-installs").ExternalEngineRequest): Promise<import("@orvlet/shared/managed-engine-installs").ExternalEnginePreview> => ipcRenderer.invoke(PlatformChannels.ManagedEnginesPreviewExternal,request),
    updateExternal: (request: import("@orvlet/shared/managed-engine-installs").ExternalEngineConfirm): Promise<ManagedEnginesStatus> => ipcRenderer.invoke(PlatformChannels.ManagedEnginesUpdateExternal,request),
    checkForUpdates: (): Promise<ManagedEnginesStatus> => ipcRenderer.invoke(PlatformChannels.ManagedEnginesCheckUpdates),
    setReleaseChannel: (request: {engine:string;channel:"stable"|"preview"|"nightly"}): Promise<ManagedEnginesStatus> => ipcRenderer.invoke(PlatformChannels.ManagedEnginesSetReleaseChannel,request),
    resolveLatest: (request: ManagedEngineRequest): Promise<ManagedEnginesStatus> => ipcRenderer.invoke(PlatformChannels.ManagedEnginesResolveLatest,request),
    getStatus: (): Promise<ManagedEnginesStatus> => ipcRenderer.invoke(PlatformChannels.ManagedEnginesGetStatus),
    preview: (request: ManagedEngineRevisionRequest): Promise<ManagedEngineInstallPreview> =>
      ipcRenderer.invoke(PlatformChannels.ManagedEnginesPreview, request),
    install: (request: ManagedEngineRevisionRequest): Promise<ManagedEnginesStatus> =>
      ipcRenderer.invoke(PlatformChannels.ManagedEnginesInstall, request),
    cancel: (request: ManagedEngineRequest): Promise<ManagedEnginesStatus> =>
      ipcRenderer.invoke(PlatformChannels.ManagedEnginesCancel, request),
    rollback: (request: ManagedEngineRequest): Promise<ManagedEnginesStatus> =>
      ipcRenderer.invoke(PlatformChannels.ManagedEnginesRollback, request),
    chooseModel: (request: ManagedEngineRequest): Promise<ManagedEnginesStatus> =>
      ipcRenderer.invoke(PlatformChannels.ManagedEnginesChooseModel, request),
    start: (request: ManagedEngineRequest): Promise<ManagedEnginesStatus> =>
      ipcRenderer.invoke(PlatformChannels.ManagedEnginesStart, request),
    remove: (request: ManagedEngineRequest): Promise<ManagedEnginesStatus> =>
      ipcRenderer.invoke(PlatformChannels.ManagedEnginesRemove, request),
    stop: (request: ManagedEngineRequest): Promise<ManagedEnginesStatus> =>
      ipcRenderer.invoke(PlatformChannels.ManagedEnginesStop, request),
    openWebUi: (request: ManagedEngineRequest): Promise<{ url: string }> =>
      ipcRenderer.invoke(PlatformChannels.ManagedEnginesOpenWebUi, request),
    openLog: (request: ManagedEngineRequest): Promise<void> => ipcRenderer.invoke(PlatformChannels.ManagedEnginesOpenLog, request),
    setActive: (request: ManagedEngineSetActiveRequest): Promise<ManagedEnginesStatus> =>
      ipcRenderer.invoke(PlatformChannels.ManagedEnginesSetActive, request),
    inspectHealth: (request: ManagedEngineRequest): Promise<ManagedEngineHealthCheck> =>
      ipcRenderer.invoke(PlatformChannels.ManagedEnginesInspectHealth, request),
    onStatusChanged: (callback: (status: ManagedEnginesStatus) => void): (() => void) => {
      const handler = (_event: unknown, status: ManagedEnginesStatus) => callback(status);
      ipcRenderer.on(PlatformChannels.ManagedEnginesStatusChanged, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.ManagedEnginesStatusChanged, handler);
    },
  },
  /** In-app lifecycle for model acceleration components (specs/acceleration-component-provenance-row3250.md). */
  accelerationComponents: {
    getStatus: (): Promise<AccelerationComponentsStatus> =>
      ipcRenderer.invoke(PlatformChannels.AccelerationComponentsGetStatus),
    recordConsent: (request: AccelerationComponentConsentRequest): Promise<AccelerationComponentsStatus> =>
      ipcRenderer.invoke(PlatformChannels.AccelerationComponentsRecordConsent, request),
    setChannel: (request: AccelerationComponentChannelRequest): Promise<AccelerationComponentsStatus> =>
      ipcRenderer.invoke(PlatformChannels.AccelerationComponentsSetChannel, request),
    preview: (request: AccelerationComponentInstallRequest): Promise<AccelerationComponentInstallPreview> =>
      ipcRenderer.invoke(PlatformChannels.AccelerationComponentsPreview, request),
    install: (request: AccelerationComponentInstallRequest): Promise<AccelerationComponentsStatus> =>
      ipcRenderer.invoke(PlatformChannels.AccelerationComponentsInstall, request),
    select: (request: AccelerationComponentSelectRequest): Promise<AccelerationComponentsStatus> =>
      ipcRenderer.invoke(PlatformChannels.AccelerationComponentsSelect, request),
    rollback: (request: AccelerationComponentIdRequest): Promise<AccelerationComponentsStatus> =>
      ipcRenderer.invoke(PlatformChannels.AccelerationComponentsRollback, request),
    remove: (request: AccelerationComponentIdRequest): Promise<AccelerationComponentsStatus> =>
      ipcRenderer.invoke(PlatformChannels.AccelerationComponentsRemove, request),
    inspectHealth: (request: AccelerationComponentIdRequest): Promise<AccelerationComponentHealthCheck> =>
      ipcRenderer.invoke(PlatformChannels.AccelerationComponentsInspectHealth, request),
    onStatusChanged: (callback: (status: AccelerationComponentsStatus) => void): (() => void) => {
      const handler = (_event: unknown, status: AccelerationComponentsStatus) => callback(status);
      ipcRenderer.on(PlatformChannels.AccelerationComponentsStatusChanged, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.AccelerationComponentsStatusChanged, handler);
    },
  },
  /** The unified-memory lease broker (specs/unified-memory-lease-broker.md); Main validates */
  memoryLeases: {
    getStatus: (): Promise<MemoryLeaseStatus> => ipcRenderer.invoke(PlatformChannels.MemoryLeaseGetStatus),
    enroll: (request: MemoryLeaseEnrollRequest): Promise<MemoryLeaseStatus> =>
      ipcRenderer.invoke(PlatformChannels.MemoryLeaseEnroll, request),
    updateEnrollment: (request: MemoryLeaseUpdateEnrollmentRequest): Promise<MemoryLeaseStatus> =>
      ipcRenderer.invoke(PlatformChannels.MemoryLeaseUpdateEnrollment, request),
    unenroll: (id: string): Promise<MemoryLeaseStatus> => ipcRenderer.invoke(PlatformChannels.MemoryLeaseUnenroll, { id }),
    updateSettings: (request: MemoryLeaseUpdateSettingsRequest): Promise<MemoryLeaseStatus> =>
      ipcRenderer.invoke(PlatformChannels.MemoryLeaseUpdateSettings, request),
    hold: (request: MemoryLeaseHoldRequest): Promise<MemoryLeaseStatus> =>
      ipcRenderer.invoke(PlatformChannels.MemoryLeaseHold, request),
    release: (leaseId: string): Promise<MemoryLeaseStatus> =>
      ipcRenderer.invoke(PlatformChannels.MemoryLeaseRelease, { leaseId }),
    startEngine: (id: string): Promise<MemoryLeaseStatus> =>
      ipcRenderer.invoke(PlatformChannels.MemoryLeaseStartEngine, { id }),
    onStatusChanged: (callback: (status: MemoryLeaseStatus) => void): (() => void) => {
      const handler = (_event: unknown, status: MemoryLeaseStatus) => callback(status);
      ipcRenderer.on(PlatformChannels.MemoryLeaseStatusChanged, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.MemoryLeaseStatusChanged, handler);
    },
  },
  /** Built-in browser download history (specs/browser-use.md) */
  browserDownloads: {
    list: (): Promise<BrowserDownloadEntry[]> => ipcRenderer.invoke(PlatformChannels.BrowserDownloadsList),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(PlatformChannels.BrowserDownloadsRemove, id),
    clear: (): Promise<void> => ipcRenderer.invoke(PlatformChannels.BrowserDownloadsClear),
    reveal: (id: string): Promise<boolean> => ipcRenderer.invoke(PlatformChannels.BrowserDownloadsReveal, id),
    onChanged: (callback: () => void): (() => void) => {
      const handler = () => callback();
      ipcRenderer.on(PlatformChannels.BrowserDownloadsChanged, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.BrowserDownloadsChanged, handler);
    },
  },
  /** Simulator and emulator hosts over SSH (row 3165). macOS desktop only. */
  deviceHosts: {
    command: (request: import("@orvlet/shared/device-hosts").DeviceHostsCommand): Promise<import("@orvlet/shared/device-hosts").DeviceHostsResult> =>
      ipcRenderer.invoke(PlatformChannels.DeviceHostsCommand, request),
  },
  /** Opt-in activity timeline (row 1829) */
  activityTimeline: {
    view: (query?: { text?: string; limit?: number }): Promise<import("@orvlet/shared/activity-timeline").ActivityTimelineView> => ipcRenderer.invoke(PlatformChannels.ActivityTimelineView, query),
    setPolicy: (patch: Partial<import("@orvlet/shared/activity-timeline").ActivityPolicy>): Promise<import("@orvlet/shared/activity-timeline").ActivityTimelineState> => ipcRenderer.invoke(PlatformChannels.ActivityTimelineSetPolicy, patch),
    delete: (scope: import("@orvlet/shared/activity-timeline").ActivityDeleteScope): Promise<import("@orvlet/shared/activity-timeline").ActivityTimelineState> => ipcRenderer.invoke(PlatformChannels.ActivityTimelineDelete, scope),
    onChanged: (callback: () => void): (() => void) => {
      const handler = () => callback();
      ipcRenderer.on(PlatformChannels.ActivityTimelineChanged, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.ActivityTimelineChanged, handler);
    },
  },
  /** iOS Simulator controls and capture (row 1802) */
  simulatorControls: {
    menu: (): Promise<import("@orvlet/shared/simulator-controls").SimulatorMenuResult> => ipcRenderer.invoke(PlatformChannels.SimulatorControlsMenu),
    control: (request: import("@orvlet/shared/simulator-controls").SimulatorControlRequest): Promise<import("@orvlet/shared/simulator-controls").SimulatorControlResult> =>
      ipcRenderer.invoke(PlatformChannels.SimulatorControlsAction, request),
  },
  /** iOS Simulator ownership events (row 1808) */
  simulatorLifecycle: {
    report: (event: import("@orvlet/shared/simulator-lifecycle").SimulatorLifecycleEvent): Promise<boolean> => ipcRenderer.invoke(PlatformChannels.SimulatorLifecycleEvent, event),
  },
  /** Screen region as visual context (row 1844) */
  captureScreenRegion: (): Promise<import("@orvlet/shared/screenRegion").ScreenRegionResult> => ipcRenderer.invoke(PlatformChannels.CaptureScreenRegion),
  /** Browsing history of the built-in browser (row 1800) */
  browserHistory: {
    list: (): Promise<import("@orvlet/shared/browserHistory").BrowserHistoryEntry[]> => ipcRenderer.invoke(PlatformChannels.BrowserHistoryList),
    record: (visit: { url: string; title?: string }): Promise<void> => ipcRenderer.invoke(PlatformChannels.BrowserHistoryRecord, visit),
    setTitle: (input: { url: string; title: string }): Promise<void> => ipcRenderer.invoke(PlatformChannels.BrowserHistorySetTitle, input),
    remove: (url: string): Promise<void> => ipcRenderer.invoke(PlatformChannels.BrowserHistoryRemove, url),
    clearRange: (range: import("@orvlet/shared/browserHistory").BrowserHistoryRange): Promise<void> => ipcRenderer.invoke(PlatformChannels.BrowserHistoryClearRange, range),
    onChanged: (callback: () => void): (() => void) => {
      const handler = () => callback();
      ipcRenderer.on(PlatformChannels.BrowserHistoryChanged, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.BrowserHistoryChanged, handler);
    },
  },
  /** "Keep cookies" option of the built-in browser (row 1897) */
  browserKeepCookies: {
    get: (): Promise<boolean> => ipcRenderer.invoke(PlatformChannels.BrowserKeepCookiesGet),
    set: (keepCookies: boolean): Promise<boolean> => ipcRenderer.invoke(PlatformChannels.BrowserKeepCookiesSet, keepCookies),
    onChanged: (callback: (keepCookies: boolean) => void): (() => void) => {
      const handler = (_event: unknown, keepCookies: boolean) => callback(keepCookies);
      ipcRenderer.on(PlatformChannels.BrowserKeepCookiesChanged, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.BrowserKeepCookiesChanged, handler);
    },
  },
  /** Saved-password grants of the built-in browser (specs/browser-credential-fill-v153-row1376.md) */
  browserPasswords: {
    state: (): Promise<import("@orvlet/shared/browser-use/credential-fill").BrowserPasswordsState> => ipcRenderer.invoke(PlatformChannels.BrowserPasswordsState),
    revoke: (
      request: import("@orvlet/shared/browser-use/credential-fill").BrowserPasswordGrantRevokeRequest,
    ): Promise<import("@orvlet/shared/browser-use/credential-fill").BrowserPasswordsState> => ipcRenderer.invoke(PlatformChannels.BrowserPasswordsRevoke, request),
    setManager: (
      request: { id: string; enabled: boolean },
    ): Promise<import("@orvlet/shared/browser-use/credential-fill").BrowserPasswordsState> => ipcRenderer.invoke(PlatformChannels.BrowserPasswordsSetManager, request),
  },
  /** Unpacked extensions of the built-in browser's shared profile (specs/browser-use.md) */
  browserExtensions: {
    list: (): Promise<import("@orvlet/shared/browser-use/browser-extensions").BrowserExtensionsState> => ipcRenderer.invoke(PlatformChannels.BrowserExtensionsList),
    add: (): Promise<import("@orvlet/shared/browser-use/browser-extensions").BrowserExtensionsAddResult> => ipcRenderer.invoke(PlatformChannels.BrowserExtensionsAdd),
    setEnabled: (path: string, enabled: boolean): Promise<import("@orvlet/shared/browser-use/browser-extensions").BrowserExtensionsState> =>
      ipcRenderer.invoke(PlatformChannels.BrowserExtensionsSetEnabled, { path, enabled }),
    remove: (path: string): Promise<import("@orvlet/shared/browser-use/browser-extensions").BrowserExtensionsState> =>
      ipcRenderer.invoke(PlatformChannels.BrowserExtensionsRemove, { path }),
  },
  /** VNC framebuffer preview (specs/vnc-framebuffer-preview.md) */
  framebuffer: {
    connect: (request: FramebufferConnectRequest): Promise<FramebufferConnectResult> =>
      ipcRenderer.invoke(PlatformChannels.FramebufferConnect, request),
    disconnect: (sessionId: string): Promise<void> => ipcRenderer.invoke(PlatformChannels.FramebufferDisconnect, sessionId),
    refresh: (sessionId: string): Promise<void> => ipcRenderer.invoke(PlatformChannels.FramebufferRefresh, sessionId),
    pointer: (input: FramebufferPointerInput): void => ipcRenderer.send(PlatformChannels.FramebufferPointer, input),
    key: (input: FramebufferKeyInput): void => ipcRenderer.send(PlatformChannels.FramebufferKey, input),
    ack: (sessionId: string, seq: number): void => ipcRenderer.send(PlatformChannels.FramebufferAck, { sessionId, seq }),
    onEvent: (callback: (event: FramebufferEvent) => void): (() => void) => {
      const handler = (_event: unknown, event: FramebufferEvent) => callback(event);
      ipcRenderer.on(PlatformChannels.FramebufferEvent, handler);
      return () => ipcRenderer.removeListener(PlatformChannels.FramebufferEvent, handler);
    },
  },
  /** MCP bundle files opened with the app (specs/mcp-bundles.md) */
  takePendingMcpBundleFiles: (): Promise<string[]> =>
    ipcRenderer.invoke(PlatformChannels.TakePendingMcpBundleFiles),
  takeOpenedFiles: (): Promise<string[]> => ipcRenderer.invoke(PlatformChannels.TakeOpenedFiles),
  onOpenedFilesAvailable: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(PlatformChannels.OpenedFilesAvailable, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.OpenedFilesAvailable, handler);
  },
  onSelectedTextAiActionRequested: (callback: (request: SelectedTextAiActionRequest) => void): (() => void) => {
    selectedTextAiRequestListeners.add(callback);
    for (const request of selectedTextAiRequestQueue.splice(0)) {
      if (!selectedTextAiCancelQueue.delete(request.requestId)) callback(request);
    }
    return () => selectedTextAiRequestListeners.delete(callback);
  },
  onSelectedTextAiActionCancelled: (callback: (requestId: string) => void): (() => void) => {
    selectedTextAiCancelListeners.add(callback);
    for (const requestId of selectedTextAiCancelQueue) callback(requestId);
    selectedTextAiCancelQueue.clear();
    return () => selectedTextAiCancelListeners.delete(callback);
  },
  completeSelectedTextAiAction: (completion: SelectedTextAiActionCompletion): void => {
    const parsed = selectedTextAiActionCompletionSchema.safeParse(completion);
    if (parsed.success) ipcRenderer.send(PlatformChannels.CompleteSelectedTextAiAction, parsed.data);
  },
  onSelectedTextAiActionReplaceOutcome: (callback: (outcome: SelectedTextAiReplaceOutcome) => void): (() => void) => {
    const handler = (_event: unknown, raw: unknown) => {
      const parsed = selectedTextAiReplaceOutcomeSchema.safeParse(raw);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(PlatformChannels.SelectedTextAiActionReplaceOutcome, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.SelectedTextAiActionReplaceOutcome, handler);
  },
  onMcpBundleFilesOpened: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(PlatformChannels.McpBundleFilesOpened, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.McpBundleFilesOpened, handler);
  },
  /** orvlet:// recipe and extension links addressed to this window (specs/orvlet-links.md) */
  takePendingOrvletLinks: (): Promise<PendingOrvletShareLink[]> =>
    ipcRenderer.invoke(PlatformChannels.TakePendingOrvletLinks),
  onOrvletLinksOpened: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(PlatformChannels.OrvletLinksOpened, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.OrvletLinksOpened, handler);
  },
  // Desktop window features (specs/desktop-windows.md); Main validates every payload.
  syncSplitViewMenuState: (state: SplitViewMenuState) =>
    ipcRenderer.send(DesktopWindowChannels.SyncSplitViewMenuState, state),
  openTaskWindow: (request: OpenTaskWindowRequest) =>
    ipcRenderer.send(DesktopWindowChannels.OpenTaskWindow, request),
  onTaskWindowViewRequested: (callback: (request: TaskWindowViewRequest) => void): (() => void) => {
    const handler = (_event: unknown, raw: unknown) => {
      const parsed = taskWindowViewRequestSchema.safeParse(raw);
      if (parsed.success) callback(parsed.data);
    };
    ipcRenderer.on(DesktopWindowChannels.OpenTaskWindowView, handler);
    ipcRenderer.send(DesktopWindowChannels.TaskWindowViewReady);
    return () => ipcRenderer.removeListener(DesktopWindowChannels.OpenTaskWindowView, handler);
  },
  acknowledgeTaskWindowViewApplied: (request: TaskWindowViewRequest) => {
    const parsed = taskWindowViewRequestSchema.safeParse(request);
    if (parsed.success) ipcRenderer.send(DesktopWindowChannels.TaskWindowViewApplied, parsed.data);
  },
  getQuickEntryStatus: (): Promise<QuickEntryStatus> =>
    ipcRenderer.invoke(DesktopWindowChannels.GetQuickEntryStatus),
  syncQuickEntryTarget: (target: QuickEntryTarget | null) =>
    ipcRenderer.send(DesktopWindowChannels.SyncQuickEntryTarget, target),
  getQuickEntryTarget: (): Promise<QuickEntryTarget | null> =>
    ipcRenderer.invoke(DesktopWindowChannels.GetQuickEntryTarget),
  getQuickEntryPresets: (): Promise<QuickEntryPreset[]> =>
    ipcRenderer.invoke(DesktopWindowChannels.GetQuickEntryPresets),
  getQuickEntryContext: (): Promise<QuickEntryStatusContext | null> =>
    ipcRenderer.invoke(DesktopWindowChannels.GetQuickEntryContext),
  openQuickEntryWaiting: () =>
    ipcRenderer.send(DesktopWindowChannels.OpenQuickEntryWaiting),
  submitQuickEntry: (text: string, mode?: "open" | "ask", preset?: string, image?: QuickEntryImage) =>
    ipcRenderer.send(DesktopWindowChannels.SubmitQuickEntry, {
      text,
      ...(mode ? { mode } : {}),
      ...(preset ? { preset } : {}),
      ...(image ? { image } : {}),
    }),
  getQuickEntryConversation: (): Promise<QuickEntryConversationView | null> =>
    ipcRenderer.invoke(DesktopWindowChannels.GetQuickEntryConversation),
  onQuickEntryConversation: (callback: (view: QuickEntryConversationView | null) => void): (() => void) => {
    const handler = (_event: unknown, view: QuickEntryConversationView | null) => callback(view);
    ipcRenderer.on(DesktopWindowChannels.QuickEntryConversation, handler);
    return () => ipcRenderer.removeListener(DesktopWindowChannels.QuickEntryConversation, handler);
  },
  quickEntryConversationAction: (action: QuickEntryConversationAction) =>
    ipcRenderer.send(DesktopWindowChannels.QuickEntryConversationAction, action),
  reportQuickEntryConversation: (report: QuickEntryConversationReport) =>
    ipcRenderer.send(DesktopWindowChannels.QuickEntryConversationReport, report),
  closeQuickEntry: () => ipcRenderer.send(DesktopWindowChannels.CloseQuickEntry),
  takeQuickEntries: (): Promise<PendingQuickEntry[]> =>
    ipcRenderer.invoke(DesktopWindowChannels.TakeQuickEntries),
  onQuickEntryAvailable: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on(DesktopWindowChannels.QuickEntryAvailable, handler);
    return () => ipcRenderer.removeListener(DesktopWindowChannels.QuickEntryAvailable, handler);
  },
  /** Synchronize the title bar dark */
  setTitleBarTheme: (theme: DesktopTitleBarTheme) =>
    ipcRenderer.invoke(PlatformChannels.SetTitleBarTheme, theme),
} satisfies DesktopPreloadBridge);

/**
 * MessagePort cannot pass contextBridge Transmitted by ( contextBridge They will pack it into Proxy,
 * Lost addEventListener The original method is modified window.postMessage of transfer
 * The mechanism will MessagePort Transmitted to renderer of window context in the middle.
 */
ipcRenderer.on(InternalChannels.ServicePort, (event, payload: unknown) => {
  const [port] = event.ports;
  const parsed = databaseStartupPortPayloadSchema.safeParse(payload);
  if (port && parsed.success)
    window.postMessage({ type: InternalChannels.ServicePort, ...parsed.data }, "*", [port]);
  else port?.close();
});

ipcRenderer.on(
  InternalChannels.ScopedServicePort,
  (
    event,
    payload: {
      attachmentId?: string;
      sessionId?: string;
      target?: RemoteTarget;
    },
  ) => {
    const [port] = event.ports;
    if (port) {
      window.postMessage(
        {
          type: InternalChannels.ScopedServicePort,
          attachmentId: payload.attachmentId,
          sessionId: payload.sessionId,
          target: payload.target,
        },
        "*",
        [port],
      );
    }
  },
);

window.addEventListener("message", (event) => {
  if (event.source !== window || typeof event.data !== "object" || event.data === null) {
    return;
  }
  const payload = event.data as {
    type?: unknown;
    attachmentId?: unknown;
    sessionId?: unknown;
  };
  if (
    payload.type !== InternalChannels.ScopedServicePortReady ||
    typeof payload.attachmentId !== "string" ||
    !payload.attachmentId ||
    typeof payload.sessionId !== "string" ||
    !payload.sessionId
  ) {
    return;
  }
  // MessagePort registration happens in the isolated renderer world, so Main cannot mistake "sent" for "reachable".
  // preload Only take renderer of ready ACK Transmitted to Main, The business attachment The state is still from the window session manager and management.
  ipcRenderer.send(InternalChannels.ScopedServicePortReady, {
    attachmentId: payload.attachmentId,
    sessionId: payload.sessionId,
  });
});

// Main names the bundled sound to play (Default or Classic); a message without one plays Default.
ipcRenderer.on(PlatformChannels.TaskNotificationSound, (_event, sound: unknown) => {
  window.postMessage(
    { channel: InternalChannels.TaskNotificationSound, sound: sound === "classic" ? "classic" : "default" },
    "*",
  );
});


// Start the control front before normal RPC; reload from Main The notification mirror is completed, not triggering new migrations.
ipcRenderer.on(InternalChannels.DatabaseStartupState, (_event, raw: unknown) => {
  const parsed = databaseStartupStateSchema.safeParse(raw);
  if (parsed.success)
    window.postMessage({ type: InternalChannels.DatabaseStartupState, state: parsed.data }, "*");
});
window.addEventListener("message", (event) => {
  if (event.source !== window || event.data?.type !== InternalChannels.DatabaseStartupControl)
    return;
  const parsed = databaseStartupControlSchema.safeParse(event.data.control);
  if (parsed.success) ipcRenderer.send(InternalChannels.DatabaseStartupControl, parsed.data);
});
