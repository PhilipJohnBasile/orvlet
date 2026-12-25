import {
  MAX_TASK_NOTIFICATION_REPLY_CHARS, openTaskWindowRequestSchema, taskNotificationActionSchema,
  type DesktopTitleBarTheme, type DesktopZoomState, type HighRiskApprovalVerificationRequest,
  type HighRiskApprovalVerificationResult, type IPlatformService, type OpenAtLoginState,
  type OpenTaskWindowRequest, type PlatformSystemTelemetry, type PrintDocumentResult,
  type PrivacySettingsPane, type SaveFileResult, type TaskNotificationAction,
  type TaskNotificationActions, type TaskNotificationPayload, type VoiceStatus,
  type WindowTaskMenuSummary,
} from "@orvlet/shared";
import type { NotificationSoundChoice } from "@orvlet/shared/notification-sounds";
import {
  isSafeAbsolutePath, isSafeSingleLineText, sanitizeTaskSessionId, sanitizeWindowTitle,
  type NativeHapticPattern,
} from "./nativeMacBridgeSupport.js";

const MAX_NOTIFICATION_ID_BYTES = 512;
const MAX_AUTH_REASON_BYTES = 512;
const MAX_BACKEND_BYTES = 128;
const MAX_TABBING_ID_BYTES = 128;
const MAX_ROUTE_BYTES = 512;
const DISALLOWED_KEYCHAIN_BACKENDS = new Set([
  "", "unavailable", "none", "plaintext", "plain", "memory", "in-memory", "mock", "fallback",
]);
const AUXILIARY_WINDOW_KINDS = new Set<NativeMacAuxiliaryWindowKind>([
  "task", "quickEntry", "resourceManager", "settings", "inspector", "design",
]);
const WINDOW_TABBING_MODES = new Set<NativeMacWindowTabbingMode>(["automatic", "preferred", "disallowed"]);
const BACKDROP_MATERIALS = new Set<NativeMacBackdropMaterial>([
  "underWindowBackground", "windowBackground", "sidebar", "headerView",
]);

export type NativeMacEmpty = Record<string, never>;
export type NativeMacFileOperation = { success: boolean; error?: string; canceled?: boolean };
export type NativeMacPrintPdfResponse = { success: boolean; base64?: string; error?: string };
export type NativeMacSystemTelemetry = PlatformSystemTelemetry;
export type NativeMacAppLockAuthMethod = "touch-id" | "biometrics-or-companion" | "device-owner" | "unavailable";
export type NativeMacAuxiliaryWindowKind = "task" | "quickEntry" | "resourceManager" | "settings" | "inspector" | "design";
export type NativeMacWindowTabbingMode = "automatic" | "preferred" | "disallowed";
export type NativeMacBackdropMaterial = "underWindowBackground" | "windowBackground" | "sidebar" | "headerView";

export type NativeMacNotificationContent = Pick<TaskNotificationPayload, "taskId" | "status" | "title" | "body"> & {
  requestId?: string;
  actions?: TaskNotificationActions;
  redactWhenLocked: boolean;
  deliverWhenActive: boolean;
  playSound: boolean;
  soundChoice: NotificationSoundChoice;
  dockBounce: boolean;
};

export interface NativeMacTaskNotificationActionEvent {
  taskId: string;
  requestId?: string;
  actionId: string;
  action?: TaskNotificationAction["action"];
  replyText?: string;
  text?: string;
  locked?: boolean;
  cancelled?: boolean;
  canceled?: boolean;
  expired?: boolean;
}

export interface NativeMacAppLockVerificationResult {
  authenticated: boolean;
  method?: NativeMacAppLockAuthMethod;
  cancelled?: boolean;
  error?: string;
}

export interface NativeMacKeychainStatus { available: boolean; backend: string }
export interface NativeMacVoiceCapabilities { nativeHelperAvailable: boolean; webSpeechFallback: boolean }
export interface NativeMacNewWindowRequest { workspacePath?: string }
export interface NativeMacWindowOperationResult { opened: boolean; windowId?: string; error?: string }
export interface NativeMacAuxiliaryWindowRequest {
  kind: NativeMacAuxiliaryWindowKind;
  taskId?: string;
  workspacePath?: string;
  title?: string;
  route?: string;
}
export interface NativeMacWindowTabbingRequest { mode: NativeMacWindowTabbingMode; tabbingIdentifier?: string }
export interface NativeMacThemeBackdropRequest {
  theme: DesktopTitleBarTheme;
  material?: NativeMacBackdropMaterial;
  reducedTransparency?: boolean;
  backgroundHex?: string;
}

export type NativeMacCalls = {
  selectDirectory: [NativeMacEmpty, string | null];
  selectFile: [NativeMacEmpty, string | null];
  selectFiles: [NativeMacEmpty, string[]];
  saveFile: [{ suggestedName: string; base64: string }, SaveFileResult];
  openExternal: [{ url: string }, { opened: boolean }];
  openInFileManager: [{ path: string }, NativeMacFileOperation];
  openExternalFile: [{ path: string }, NativeMacFileOperation];
  openPrivacyAndSecuritySettings: [{ pane: PrivacySettingsPane }, boolean];
  quickLookFile: [{ path: string }, NativeMacFileOperation];
  shareLocalFile: [{ path: string }, NativeMacFileOperation];
  confirmHighRiskApproval: [HighRiskApprovalVerificationRequest, HighRiskApprovalVerificationResult];
  verifyAppLock: [{ reason: string }, NativeMacAppLockVerificationResult];
  keychainStatus: [NativeMacEmpty, NativeMacKeychainStatus];
  voiceCapabilities: [NativeMacEmpty, NativeMacVoiceCapabilities];
  openNewMainWindow: [NativeMacNewWindowRequest, NativeMacWindowOperationResult | null];
  openAuxiliaryWindow: [NativeMacAuxiliaryWindowRequest, NativeMacWindowOperationResult | null];
  setNativeWindowTabbing: [NativeMacWindowTabbingRequest, null];
  syncThemeBackdrop: [NativeMacThemeBackdropRequest, null];
  syncWindowUnreadCount: [{ count: number }, null];
  showTaskNotification: [NativeMacNotificationContent, null];
  performHaptic: [{ pattern: NativeHapticPattern }, null];
  setTitleBarTheme: [{ theme: DesktopTitleBarTheme }, null];
  getDesktopZoomLevel: [NativeMacEmpty, DesktopZoomState];
  setDesktopZoomLevel: [DesktopZoomState, null];
  setWindowTitle: [{ title: string }, null];
  setRepresentedFilename: [{ path: string | null }, null];
  getSystemTelemetry: [NativeMacEmpty, NativeMacSystemTelemetry];
  setKeepAwake: [{ active: boolean }, null];
  closeWindow: [NativeMacEmpty, null];
  syncMenuShortcuts: [{ bindings: Record<string, string[]> }, null];
  setShortcutRecording: [{ active: boolean }, null];
  takePendingOrvletLinks: [NativeMacEmpty, Array<{ id: string; receivedAt: number; url: string }>];
  takeOpenedFiles: [NativeMacEmpty, string[]];
  syncActiveTaskSession: [{ sessionId: string | null }, null];
  printPageToPdf: [{ html?: string; pageWidth?: number; pageHeight?: number }, NativeMacPrintPdfResponse];
  printDocument: [{ title?: string; html?: string }, PrintDocumentResult];
  getOpenAtLoginState: [NativeMacEmpty, OpenAtLoginState];
  setOpenAtLogin: [{ enabled: boolean }, OpenAtLoginState];
  syncWindowTaskMenuSummary: [Pick<WindowTaskMenuSummary, "waiting" | "running" | "unread" | "recent">, null];
  setMenuBarExtraEnabled: [{ enabled: boolean }, null];
  notifyRendererReady: [NativeMacEmpty, null];
};

export type NativeMacEvent =
  | "desktopZoomLevelChanged" | "newTask" | "openWorkspace" | "openWorkspacePath"
  | "focusTab" | "newTab" | "closeActiveContextRequest" | "windowFullscreenChanged"
  | "taskNotificationClick" | "taskNotificationAction" | "windowShortcutCommand"
  | "filesDropped" | "memoryPressure" | "orvletLinksOpened" | "openedFilesAvailable"
  | "shortcutOpenSearch";

export interface NativeMacBridge {
  invoke<M extends keyof NativeMacCalls>(method: M, params: NativeMacCalls[M][0]): Promise<NativeMacCalls[M][1]>;
  subscribe(event: NativeMacEvent, handler: (payload: unknown) => void): () => void;
}

export interface NativeMacPlatformService extends IPlatformService {
  verifyAppLock?(request: { reason: string }): Promise<NativeMacAppLockVerificationResult>;
  getKeychainStatus?(): Promise<NativeMacKeychainStatus>;
  getVoiceCapabilities?(): Promise<NativeMacVoiceCapabilities>;
  openNewMainWindow?(request?: NativeMacNewWindowRequest): Promise<NativeMacWindowOperationResult>;
  openAuxiliaryWindow?(request: NativeMacAuxiliaryWindowRequest): Promise<NativeMacWindowOperationResult>;
  setNativeWindowTabbing?(request: NativeMacWindowTabbingRequest): Promise<void>;
  syncThemeBackdrop?(request: NativeMacThemeBackdropRequest): Promise<void>;
}

function normalizeAuthMethod(raw: unknown): NativeMacAppLockAuthMethod | undefined {
  if (raw === "touch-id" || raw === "touchId" || raw === "touchID") return "touch-id";
  if (raw === "biometrics-or-companion" || raw === "biometricsOrCompanion") return "biometrics-or-companion";
  if (raw === "device-owner" || raw === "deviceOwner") return "device-owner";
  return raw === "unavailable" ? "unavailable" : undefined;
}

export function sanitizeAuthReason(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = sanitizeWindowTitle(raw);
  return cleaned && isSafeSingleLineText(cleaned, MAX_AUTH_REASON_BYTES) ? cleaned : null;
}

export function normalizeAppLockVerificationResult(raw: unknown): NativeMacAppLockVerificationResult {
  if (typeof raw !== "object" || raw === null) {
    return { authenticated: false, method: "unavailable", error: "Owner authentication is unavailable." };
  }
  const c = raw as { authenticated?: unknown; method?: unknown; cancelled?: unknown; canceled?: unknown; error?: unknown };
  const method = normalizeAuthMethod(c.method);
  const cancelled = c.cancelled === true || c.canceled === true;
  const error = typeof c.error === "string" && c.error.trim().length > 0 ? sanitizeWindowTitle(c.error) : undefined;
  if (cancelled) return { authenticated: false, ...(method ? { method } : {}), cancelled: true, ...(error ? { error } : {}) };
  if (c.authenticated === true && !error && method !== "unavailable") {
    return { authenticated: true, ...(method ? { method } : {}) };
  }
  return { authenticated: false, method: method ?? "unavailable", ...(error ? { error } : {}) };
}

export function normalizeHighRiskApprovalResult(raw: unknown): HighRiskApprovalVerificationResult {
  if (typeof raw !== "object" || raw === null) return { approved: false, method: "unavailable" };
  const c = raw as Partial<HighRiskApprovalVerificationResult>;
  const method = c.method === "confirm" ? "confirm" : normalizeAuthMethod(c.method) ?? "unavailable";
  return {
    approved: c.approved === true && method !== "unavailable",
    method,
    ...(c.hardwareProof ? { hardwareProof: c.hardwareProof } : {}),
  };
}

export function normalizeKeychainStatus(raw: unknown): NativeMacKeychainStatus {
  if (typeof raw !== "object" || raw === null) return { available: false, backend: "unavailable" };
  const c = raw as { available?: unknown; backend?: unknown };
  const backend = typeof c.backend === "string" ? c.backend.trim() : "";
  const validBackend = isSafeSingleLineText(backend, MAX_BACKEND_BYTES) && !DISALLOWED_KEYCHAIN_BACKENDS.has(backend.toLowerCase());
  return c.available === true && validBackend ? { available: true, backend } : { available: false, backend: "unavailable" };
}

export function normalizeVoiceCapabilities(raw: unknown, hasWindowSpeechSynthesis: boolean): NativeMacVoiceCapabilities {
  if (typeof raw !== "object" || raw === null) {
    return { nativeHelperAvailable: false, webSpeechFallback: hasWindowSpeechSynthesis };
  }
  const c = raw as { nativeHelperAvailable?: unknown; webSpeechFallback?: unknown };
  return {
    nativeHelperAvailable: c.nativeHelperAvailable === true,
    webSpeechFallback: typeof c.webSpeechFallback === "boolean" ? c.webSpeechFallback : hasWindowSpeechSynthesis,
  };
}

export function voiceStatusFromCapabilities(capabilities: NativeMacVoiceCapabilities): VoiceStatus {
  if (capabilities.nativeHelperAvailable) {
    return { supported: true, microphone: null, speechRecognition: null, inputSource: "microphone" };
  }
  return {
    supported: false,
    unsupportedReason: "helper-missing",
    microphone: null,
    speechRecognition: null,
    inputSource: "microphone",
    error: capabilities.webSpeechFallback
      ? "The bundled voice helper (orvlet-voice) is not installed in this OrvletMac build; local Web Speech read-aloud remains available."
      : "The bundled voice helper (orvlet-voice) is not installed in this OrvletMac build.",
  };
}

export function sanitizeNotificationRequestId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return isSafeSingleLineText(trimmed, MAX_NOTIFICATION_ID_BYTES) ? trimmed : undefined;
}

export function sanitizeNotificationActions(
  status: TaskNotificationPayload["status"],
  actions: TaskNotificationActions | undefined,
  requestId: string | undefined,
): TaskNotificationActions | undefined {
  if (!actions || typeof actions !== "object") return undefined;
  if (status === "permission_request") {
    if (!requestId) return undefined;
    const result: TaskNotificationActions = {
      ...(actions.approve === true ? { approve: true } : {}),
      ...(actions.deny === true ? { deny: true } : {}),
    };
    return Object.keys(result).length > 0 ? result : undefined;
  }
  if (status === "elicitation_request" || status === "completed") {
    return actions.reply === true ? { reply: true } : undefined;
  }
  return undefined;
}

function mapNativeActionIdentifier(raw: unknown): TaskNotificationAction["action"] | null {
  if (raw === "approve" || raw === "approveOnce" || raw === "approve_once") return "approve";
  if (raw === "deny" || raw === "reply") return raw;
  return null;
}

export function parseNativeTaskNotificationAction(
  raw: unknown,
  createActionId: () => string,
): TaskNotificationAction | null {
  if (typeof raw !== "object" || raw === null) return null;
  const c = raw as Record<string, unknown>;
  if (c.locked === true || c.cancelled === true || c.canceled === true || c.expired === true) return null;
  if (typeof c.taskId !== "string" || !isSafeSingleLineText(c.taskId, MAX_NOTIFICATION_ID_BYTES)) return null;
  let requestId: string | undefined;
  if (c.requestId !== undefined && c.requestId !== null) {
    requestId = sanitizeNotificationRequestId(c.requestId);
    if (!requestId) return null;
  }
  let action: TaskNotificationAction["action"] | null;
  let actionId: string;
  if (c.action !== undefined) {
    action = c.action === "approve" || c.action === "deny" || c.action === "reply" ? c.action : null;
    if (!action) return null;
    actionId = typeof c.actionId === "string" && isSafeSingleLineText(c.actionId, 128) ? c.actionId : createActionId();
  } else {
    action = mapNativeActionIdentifier(c.actionId);
    if (!action) return null;
    actionId = createActionId();
  }
  const rawReply = c.replyText !== undefined ? c.replyText : c.text;
  let text: string | undefined;
  if (action === "reply") {
    if (typeof rawReply !== "string" || !rawReply.trim() || rawReply.length > MAX_TASK_NOTIFICATION_REPLY_CHARS) return null;
    text = rawReply;
  } else if (rawReply !== undefined && rawReply !== null && rawReply !== "") {
    return null;
  }
  const parsed = taskNotificationActionSchema.safeParse({
    actionId,
    taskId: c.taskId,
    ...(requestId ? { requestId } : {}),
    action,
    ...(text !== undefined ? { text } : {}),
  });
  return parsed.success ? parsed.data : null;
}

export function sanitizeNewMainWindowRequest(request: NativeMacNewWindowRequest | undefined): NativeMacNewWindowRequest | null {
  if (request === undefined) return {};
  if (typeof request !== "object" || request === null) return null;
  if (request.workspacePath === undefined) return {};
  return isSafeAbsolutePath(request.workspacePath) ? { workspacePath: request.workspacePath } : null;
}

export function sanitizeAuxiliaryWindowRequest(request: NativeMacAuxiliaryWindowRequest): NativeMacAuxiliaryWindowRequest | null {
  if (!request || typeof request !== "object" || !AUXILIARY_WINDOW_KINDS.has(request.kind)) return null;
  const result: NativeMacAuxiliaryWindowRequest = { kind: request.kind };
  if (request.taskId !== undefined) {
    const cleanTaskId = sanitizeTaskSessionId(request.taskId);
    if (!cleanTaskId) return null;
    result.taskId = cleanTaskId;
  }
  if (request.workspacePath !== undefined) {
    if (!isSafeAbsolutePath(request.workspacePath)) return null;
    result.workspacePath = request.workspacePath;
  }
  if (request.title !== undefined) {
    const cleanTitle = sanitizeWindowTitle(request.title);
    if (cleanTitle) result.title = cleanTitle;
  }
  if (request.route !== undefined) {
    if (!isSafeSingleLineText(request.route, MAX_ROUTE_BYTES) || !request.route.startsWith("/") || request.route.includes("..")) {
      return null;
    }
    result.route = request.route;
  }
  return result;
}

export function auxiliaryWindowFromTaskRequest(request: OpenTaskWindowRequest): NativeMacAuxiliaryWindowRequest | null {
  const parsed = openTaskWindowRequestSchema.safeParse(request);
  if (!parsed.success || !isSafeAbsolutePath(parsed.data.workspacePath)) return null;
  return sanitizeAuxiliaryWindowRequest({
    kind: parsed.data.view === "design" ? "design" : "task",
    taskId: parsed.data.taskId,
    workspacePath: parsed.data.workspacePath,
    ...(parsed.data.title ? { title: parsed.data.title } : {}),
  });
}

export function sanitizeNativeWindowTabbing(request: NativeMacWindowTabbingRequest): NativeMacWindowTabbingRequest | null {
  if (!request || typeof request !== "object" || !WINDOW_TABBING_MODES.has(request.mode)) return null;
  if (request.tabbingIdentifier === undefined) return { mode: request.mode };
  if (!isSafeSingleLineText(request.tabbingIdentifier, MAX_TABBING_ID_BYTES)) return null;
  return { mode: request.mode, tabbingIdentifier: request.tabbingIdentifier };
}

export function sanitizeThemeBackdropRequest(request: NativeMacThemeBackdropRequest): NativeMacThemeBackdropRequest | null {
  if (!request || typeof request !== "object") return null;
  if (request.theme !== "light" && request.theme !== "dim" && request.theme !== "dark" && request.theme !== "system") return null;
  const result: NativeMacThemeBackdropRequest = { theme: request.theme };
  if (request.material !== undefined) {
    if (!BACKDROP_MATERIALS.has(request.material)) return null;
    result.material = request.material;
  }
  if (typeof request.reducedTransparency === "boolean") result.reducedTransparency = request.reducedTransparency;
  if (request.backgroundHex !== undefined) {
    if (typeof request.backgroundHex !== "string" || !/^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/u.test(request.backgroundHex)) return null;
    result.backgroundHex = request.backgroundHex;
  }
  return result;
}

export function normalizeWindowOperationResult(raw: unknown): NativeMacWindowOperationResult {
  if (raw === null || raw === undefined) return { opened: true };
  if (typeof raw !== "object") return { opened: false, error: "Window operation failed." };
  const c = raw as { opened?: unknown; windowId?: unknown; error?: unknown };
  const windowId = typeof c.windowId === "string" && isSafeSingleLineText(c.windowId, 128) ? c.windowId : undefined;
  const error = typeof c.error === "string" && c.error.trim().length > 0 ? sanitizeWindowTitle(c.error) : undefined;
  return { opened: c.opened === true, ...(windowId ? { windowId } : {}), ...(error ? { error } : {}) };
}
