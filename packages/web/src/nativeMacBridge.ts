import {
  DesktopCommandIds, isWindowShortcutCommandId, taskNotificationActionResultSchema,
  type AppSettingsPatch, type DesktopZoomState, type IPlatformService, type PrintDocumentRequest,
  type PrintDocumentResult, type PrintPageToPdfResult, type SaveFileRequest, type SaveFileResult,
  type TaskNotificationAction,
} from "@orvlet/shared";
import { isNotificationSoundChoice, type NotificationSoundChoice } from "@orvlet/shared/notification-sounds";
import type { ShortcutSearchRequest } from "@orvlet/shared/shortcuts-spotlight";
import {
  auxiliaryWindowFromTaskRequest, normalizeAppLockVerificationResult, normalizeHighRiskApprovalResult,
  normalizeKeychainStatus, normalizeVoiceCapabilities, normalizeWindowOperationResult,
  parseNativeTaskNotificationAction, sanitizeAuthReason, sanitizeAuxiliaryWindowRequest,
  sanitizeNativeWindowTabbing, sanitizeNewMainWindowRequest, sanitizeNotificationActions,
  sanitizeNotificationRequestId, sanitizeThemeBackdropRequest, voiceStatusFromCapabilities,
  type NativeMacAppLockVerificationResult, type NativeMacAuxiliaryWindowRequest, type NativeMacBridge,
  type NativeMacCalls, type NativeMacEvent, type NativeMacKeychainStatus, type NativeMacNewWindowRequest,
  type NativeMacPlatformService, type NativeMacSystemTelemetry, type NativeMacThemeBackdropRequest,
  type NativeMacVoiceCapabilities, type NativeMacWindowOperationResult, type NativeMacWindowTabbingRequest,
} from "./nativeMacBridgeProtocol.js";
import {
  DROPPED_FILE_PATH_TTL_MS, MAX_PRINT_HTML_BYTES, MAX_SAVE_BYTES, arrayBufferToBase64,
  base64ToArrayBuffer, clampNativeZoomLevel, createHapticGate, extractPrintablePresentationPayload,
  isMemoryPressureLevel, isNativeHapticPattern, isSafeAbsolutePath, normalizeOpenAtLoginState,
  normalizedBasename, parseDroppedFilePaths, parseNativePendingLinks, parseShortcutSearchPayload,
  sanitizeShortcutBindings, sanitizeTaskSessionId, sanitizeWindowTaskMenuSummary, sanitizeWindowTitle,
  type NativeMacMediaWindow,
} from "./nativeMacBridgeSupport.js";

export type {
  NativeMacAppLockVerificationResult, NativeMacAuxiliaryWindowRequest, NativeMacBridge,
  NativeMacKeychainStatus, NativeMacNewWindowRequest, NativeMacPlatformService, NativeMacSystemTelemetry,
  NativeMacThemeBackdropRequest, NativeMacVoiceCapabilities, NativeMacWindowOperationResult,
  NativeMacWindowTabbingRequest,
};

declare global {
  interface Window extends NativeMacMediaWindow {}
}

const utf8Encoder = new TextEncoder();
const MAX_PENDING_NOTIFICATION_ACTIONS = 128;

function nativeWindow(): NativeMacMediaWindow | undefined {
  return typeof window === "undefined" ? undefined : window;
}

function getNativeMacBridge(source: NativeMacMediaWindow | undefined): NativeMacBridge | undefined {
  const bridge = source?.__orvletMacBridge as Partial<NativeMacBridge> | undefined;
  return typeof bridge?.invoke === "function" && typeof bridge.subscribe === "function"
    ? (bridge as NativeMacBridge)
    : undefined;
}

function hasWindowSpeechSynthesis(source: NativeMacMediaWindow | undefined): boolean {
  return typeof source === "object" && source !== null && "speechSynthesis" in source
    && (source as { speechSynthesis?: unknown }).speechSynthesis != null;
}

export function isNativeMacBridgeAvailable(source = nativeWindow()): boolean {
  return getNativeMacBridge(source) !== undefined;
}

async function saveFile(bridge: NativeMacBridge, request: SaveFileRequest): Promise<SaveFileResult> {
  if (!request.data) return { success: false, error: "The native save dialog requires file data." };
  if (request.data.byteLength > MAX_SAVE_BYTES) return { success: false, error: "The file exceeds 16 MiB." };
  return bridge.invoke("saveFile", { suggestedName: request.suggestedName, base64: arrayBufferToBase64(request.data) });
}

function isDesktopZoomState(value: unknown): value is DesktopZoomState {
  return typeof value === "object" && value !== null && "zoomLevel" in value
    && typeof value.zoomLevel === "number" && Number.isFinite(value.zoomLevel)
    && value.zoomLevel >= -3 && value.zoomLevel <= 5;
}

async function invokePrintPageToPdf(
  bridge: NativeMacBridge,
  documentRoot: HTMLElement | undefined,
): Promise<PrintPageToPdfResult> {
  try {
    const result = await bridge.invoke("printPageToPdf", extractPrintablePresentationPayload(documentRoot));
    if (!result?.success || typeof result.base64 !== "string" || result.base64.length === 0) {
      return { success: false, error: result?.error ?? "print_failed" };
    }
    const data = base64ToArrayBuffer(result.base64);
    return data && data.byteLength > 0 ? { success: true, data } : { success: false, error: "print_failed" };
  } catch {
    return { success: false, error: "print_failed" };
  }
}

async function invokePrintDocument(
  bridge: NativeMacBridge,
  request?: PrintDocumentRequest,
): Promise<PrintDocumentResult> {
  const params: { title?: string; html?: string } = {};
  if (typeof request?.title === "string") {
    const cleanTitle = sanitizeWindowTitle(request.title);
    if (cleanTitle) params.title = cleanTitle;
  }
  if (typeof request?.html === "string") {
    if (request.html.includes("\0") || utf8Encoder.encode(request.html).byteLength > MAX_PRINT_HTML_BYTES) {
      return { success: false, error: "The printable document is invalid or exceeds 16 MiB." };
    }
    params.html = request.html;
  }
  try {
    const result = await bridge.invoke("printDocument", params);
    if (!result || typeof result.success !== "boolean") return { success: false, error: "Printing is unavailable." };
    return { success: result.success, ...(result.cancelled ? { cancelled: true } : {}), ...(result.error ? { error: result.error } : {}) };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function createDroppedFilesTracker(bridge: NativeMacBridge, webPlatform: IPlatformService, now: () => number) {
  const handlers = new Set<(paths: string[]) => void>();
  const resolved = new WeakMap<object, string>();
  let recentBatch: { receivedAt: number; byName: Map<string, string[]> } | null = null;
  bridge.subscribe("filesDropped", (payload) => {
    const paths = parseDroppedFilePaths(payload);
    if (paths.length === 0) return;
    const byName = new Map<string, string[]>();
    for (const filePath of paths) {
      const key = normalizedBasename(filePath);
      if (!key) continue;
      const queue = byName.get(key) ?? [];
      queue.push(filePath);
      byName.set(key, queue);
    }
    recentBatch = { receivedAt: now(), byName };
    for (const handler of [...handlers]) handler([...paths]);
  });
  return {
    getPathForFile(file: unknown): string | null {
      if (file !== null && typeof file === "object") {
        const cached = resolved.get(file);
        if (cached) return cached;
        if (recentBatch && now() - recentBatch.receivedAt <= DROPPED_FILE_PATH_TTL_MS) {
          const rawName = (file as { name?: unknown }).name;
          if (typeof rawName === "string" && rawName.length > 0) {
            const matched = recentBatch.byName.get(rawName.normalize("NFC"))?.shift();
            if (matched) { resolved.set(file, matched); return matched; }
          }
        } else if (recentBatch) {
          recentBatch = null;
        }
      }
      return webPlatform.getPathForFile?.(file) ?? null;
    },
    subscribe(handler: (paths: string[]) => void): () => void {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    },
  };
}

function createLazyEventHub<T>(bridge: NativeMacBridge, event: NativeMacEvent, parse: (payload: unknown) => T | null) {
  const handlers = new Set<(value: T) => void>();
  let dispose: (() => void) | null = null;
  const emit = (value: T) => { for (const listener of [...handlers]) listener(value); };
  return {
    emit,
    subscribe(handler: (value: T) => void): () => void {
      handlers.add(handler);
      if (!dispose) {
        dispose = bridge.subscribe(event, (payload) => {
          const parsed = parse(payload);
          if (parsed !== null) emit(parsed);
        });
      }
      return () => {
        handlers.delete(handler);
        if (handlers.size === 0 && dispose) { dispose(); dispose = null; }
      };
    },
  };
}

export function createNativeMacPlatform(
  webPlatform: IPlatformService,
  source = nativeWindow(),
  documentRoot = typeof document === "undefined" ? undefined : document.documentElement,
  now: () => number = () => Date.now(),
): NativeMacPlatformService {
  const bridge = getNativeMacBridge(source);
  if (!bridge) return webPlatform;

  documentRoot?.classList.add("platform-mac-desktop");
  const signal = <M extends keyof NativeMacCalls>(method: M, params: NativeMacCalls[M][0]): void => {
    // During reload or quit, the native document can disappear before a best-effort signal completes.
    void bridge.invoke(method, params).catch(() => {});
  };
  const onString = (event: NativeMacEvent, handler: (payload: string) => void) =>
    bridge.subscribe(event, (payload) => { if (typeof payload === "string" && payload.length > 0) handler(payload); });

  const hapticGate = createHapticGate({ source, documentRoot, now });
  const drops = createDroppedFilesTracker(bridge, webPlatform, now);
  let nextNotificationActionSeq = 0;
  const pendingNotificationActionTasks = new Map<string, string>();
  const taskClickHub = createLazyEventHub(bridge, "taskNotificationClick", (p) => (typeof p === "string" && p.length > 0 ? p : null));
  const taskActionHub = createLazyEventHub<TaskNotificationAction>(bridge, "taskNotificationAction", (payload) => {
    const parsed = parseNativeTaskNotificationAction(payload, () => `mac-notif-${(nextNotificationActionSeq += 1)}`);
    if (!parsed) return null;
    if (pendingNotificationActionTasks.size >= MAX_PENDING_NOTIFICATION_ACTIONS) {
      const oldest = pendingNotificationActionTasks.keys().next().value;
      if (oldest !== undefined) pendingNotificationActionTasks.delete(oldest);
    }
    pendingNotificationActionTasks.set(parsed.actionId, parsed.taskId);
    return parsed;
  });
  const shortcutSearchHub = createLazyEventHub<ShortcutSearchRequest>(bridge, "shortcutOpenSearch", parseShortcutSearchPayload);

  const setDesktopZoomLevel = async (zoomLevel: number): Promise<void> => {
    if (typeof zoomLevel === "number" && Number.isFinite(zoomLevel)) {
      await bridge.invoke("setDesktopZoomLevel", { zoomLevel: clampNativeZoomLevel(zoomLevel) });
    }
  };
  const setWindowTitle = async (title: string): Promise<void> => {
    const cleaned = sanitizeWindowTitle(title);
    if (cleaned) await bridge.invoke("setWindowTitle", { title: cleaned });
  };
  const syncAppSettings = (patch: AppSettingsPatch): void => {
    if (typeof patch.hapticFeedback === "boolean") hapticGate.setEnabled(patch.hapticFeedback);
    if (patch.shortcutBindings !== undefined) signal("syncMenuShortcuts", { bindings: sanitizeShortcutBindings(patch.shortcutBindings) });
    if (typeof patch.showInMenuBar === "boolean") signal("setMenuBarExtraEnabled", { enabled: patch.showInMenuBar });
  };
  const mapFileOp = async (call: () => Promise<{ success: boolean; error?: string }>) => {
    try {
      const result = await call();
      return { ok: result.success, ...(result.error ? { error: result.error } : {}) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const getVoiceCapabilities = async (): Promise<NativeMacVoiceCapabilities> => {
    const hasWebSpeech = hasWindowSpeechSynthesis(source);
    try {
      return normalizeVoiceCapabilities(await bridge.invoke("voiceCapabilities", {}), hasWebSpeech);
    } catch {
      return { nativeHelperAvailable: false, webSpeechFallback: hasWebSpeech };
    }
  };
  const openNewMainWindow = async (request?: NativeMacNewWindowRequest): Promise<NativeMacWindowOperationResult> => {
    const sanitized = sanitizeNewMainWindowRequest(request);
    if (!sanitized) return { opened: false, error: "Invalid workspace path for new window." };
    try {
      return normalizeWindowOperationResult(await bridge.invoke("openNewMainWindow", sanitized));
    } catch (error) {
      return { opened: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const openAuxiliaryWindow = async (request: NativeMacAuxiliaryWindowRequest): Promise<NativeMacWindowOperationResult> => {
    const sanitized = sanitizeAuxiliaryWindowRequest(request);
    if (!sanitized) return { opened: false, error: "Invalid auxiliary window request." };
    try {
      return normalizeWindowOperationResult(await bridge.invoke("openAuxiliaryWindow", sanitized));
    } catch (error) {
      return { opened: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  return {
    ...webPlatform,
    canSelectFilePath: true,
    getPathForFile: drops.getPathForFile,
    selectDirectory: () => bridge.invoke("selectDirectory", {}),
    selectFile: () => bridge.invoke("selectFile", {}),
    selectFiles: () => bridge.invoke("selectFiles", {}),
    saveFile: (request) => saveFile(bridge, request),
    printPageToPdf: () => invokePrintPageToPdf(bridge, documentRoot),
    printDocument: (request) => invokePrintDocument(bridge, request),
    openExternal: (url) => bridge.invoke("openExternal", { url }),
    openInFileManager: (path) => bridge.invoke("openInFileManager", { path }),
    openExternalFile: (path) => bridge.invoke("openExternalFile", { path }),
    previewLocalFile: (path) => mapFileOp(() => bridge.invoke("quickLookFile", { path })),
    shareLocalFile: (path) =>
      isSafeAbsolutePath(path)
        ? mapFileOp(() => bridge.invoke("shareLocalFile", { path }))
        : Promise.resolve({ ok: false, error: "Not an absolute local file path." }),
    localFileAction: (action, path) =>
      mapFileOp(() =>
        action === "quick-look" ? bridge.invoke("quickLookFile", { path })
          : action === "reveal" ? bridge.invoke("openInFileManager", { path })
            : bridge.invoke("openExternalFile", { path }),
      ),
    openPrivacyAndSecuritySettings: (pane = "filesAndFolders") => bridge.invoke("openPrivacyAndSecuritySettings", { pane }),
    confirmHighRiskApproval: async (request) => {
      const reason = sanitizeAuthReason(request?.reason);
      if (!reason) return { approved: false, method: "unavailable" };
      try { return normalizeHighRiskApprovalResult(await bridge.invoke("confirmHighRiskApproval", { reason })); }
      catch { return { approved: false, method: "unavailable" }; }
    },
    verifyAppLock: async (request) => {
      const reason = sanitizeAuthReason(request?.reason);
      if (!reason) return { authenticated: false, method: "unavailable", error: "An authentication reason is required." };
      try { return normalizeAppLockVerificationResult(await bridge.invoke("verifyAppLock", { reason })); }
      catch (error) {
        return { authenticated: false, method: "unavailable", error: error instanceof Error ? error.message : String(error) };
      }
    },
    getKeychainStatus: async (): Promise<NativeMacKeychainStatus> => {
      try { return normalizeKeychainStatus(await bridge.invoke("keychainStatus", {})); }
      catch { return { available: false, backend: "unavailable" }; }
    },
    getVoiceCapabilities,
    getVoiceStatus: async () => voiceStatusFromCapabilities(await getVoiceCapabilities()),
    openNewMainWindow,
    openAuxiliaryWindow,
    openTaskWindow: (request) => { const s = auxiliaryWindowFromTaskRequest(request); if (s) signal("openAuxiliaryWindow", s); },
    setNativeWindowTabbing: async (request) => { const s = sanitizeNativeWindowTabbing(request); if (s) await bridge.invoke("setNativeWindowTabbing", s); },
    syncThemeBackdrop: async (request) => { const s = sanitizeThemeBackdropRequest(request); if (s) await bridge.invoke("syncThemeBackdrop", s); },
    syncWindowUnreadCount: (count) => signal("syncWindowUnreadCount", { count }),
    syncActiveTaskSession: (sessionId) => signal("syncActiveTaskSession", { sessionId: sanitizeTaskSessionId(sessionId) }),
    syncAppSettings,
    setShortcutRecordingActive: (active) => signal("setShortcutRecording", { active: Boolean(active) }),
    syncWindowTaskMenuSummary: (summary) => signal("syncWindowTaskMenuSummary", sanitizeWindowTaskMenuSummary(summary)),
    getOpenAtLogin: async () => normalizeOpenAtLoginState(await bridge.invoke("getOpenAtLoginState", {})),
    setOpenAtLogin: async (enabled) => normalizeOpenAtLoginState(await bridge.invoke("setOpenAtLogin", { enabled: Boolean(enabled) })),
    showTaskNotification: ({ taskId, status, requestId, title, body, actions, deliverWhenActive, playSound, soundChoice, dockBounce }) => {
      const normalizedSoundChoice: NotificationSoundChoice =
        playSound === false || soundChoice === "none" ? "none" : isNotificationSoundChoice(soundChoice) ? soundChoice : "default";
      const cleanRequestId = sanitizeNotificationRequestId(requestId);
      const cleanActions = sanitizeNotificationActions(status, actions, cleanRequestId);
      signal("showTaskNotification", {
        taskId, status, ...(cleanRequestId ? { requestId: cleanRequestId } : {}), title, body,
        ...(cleanActions ? { actions: cleanActions } : {}), redactWhenLocked: true,
        deliverWhenActive: Boolean(deliverWhenActive), playSound: normalizedSoundChoice !== "none",
        soundChoice: normalizedSoundChoice, dockBounce: Boolean(dockBounce),
      });
    },
    setKeepAwake: (active) => signal("setKeepAwake", { active }),
    triggerHapticFeedback: (pattern) => { if (isNativeHapticPattern(pattern) && hapticGate.tryAcquire()) signal("performHaptic", { pattern }); },
    setTitleBarTheme: async (theme) => { await bridge.invoke("setTitleBarTheme", { theme }); },
    setWindowTitle,
    setRepresentedFilename: async (filePath) => {
      await bridge.invoke("setRepresentedFilename", { path: filePath !== null && isSafeAbsolutePath(filePath) ? filePath : null });
    },
    getDesktopZoomLevel: () => bridge.invoke("getDesktopZoomLevel", {}),
    setDesktopZoomLevel,
    getSystemTelemetry: () => bridge.invoke("getSystemTelemetry", {}),
    executeDesktopCommand: async (command) => {
      if (command === DesktopCommandIds.CloseWindow) { await bridge.invoke("closeWindow", {}); return; }
      if (command === DesktopCommandIds.NewWindow) { await openNewMainWindow({}); return; }
      if (command === DesktopCommandIds.ResetZoom) { await setDesktopZoomLevel(0); return; }
      if (command === DesktopCommandIds.ZoomIn || command === DesktopCommandIds.ZoomOut) {
        const state = await bridge.invoke("getDesktopZoomLevel", {});
        await setDesktopZoomLevel((isDesktopZoomState(state) ? state.zoomLevel : 0) + (command === DesktopCommandIds.ZoomIn ? 1 : -1));
        return;
      }
      return webPlatform.executeDesktopCommand(command);
    },
    onDesktopZoomLevelChanged: (handler) => bridge.subscribe("desktopZoomLevelChanged", (p) => { if (isDesktopZoomState(p)) handler(p); }),
    onMemoryPressure: (handler) => bridge.subscribe("memoryPressure", (p) => { if (isMemoryPressureLevel(p)) handler(p); }),
    onFilesDropped: drops.subscribe,
    onNewTask: (handler) => bridge.subscribe("newTask", () => handler()),
    onOpenWorkspace: (handler) => bridge.subscribe("openWorkspace", () => handler()),
    onOpenWorkspacePath: (handler) => onString("openWorkspacePath", handler),
    onFocusTab: (handler) => onString("focusTab", handler),
    onNewTab: (handler) => bridge.subscribe("newTab", () => handler()),
    onCloseActiveContextRequest: (handler) => bridge.subscribe("closeActiveContextRequest", () => handler()),
    onWindowFullscreenChanged: (handler) => bridge.subscribe("windowFullscreenChanged", (p) => { if (typeof p === "boolean") handler(p); }),
    onTaskNotificationClick: taskClickHub.subscribe,
    onTaskNotificationAction: taskActionHub.subscribe,
    reportTaskNotificationActionResult: (result) => {
      const parsed = taskNotificationActionResultSchema.safeParse(result);
      if (!parsed.success) return;
      const taskId = pendingNotificationActionTasks.get(parsed.data.actionId);
      if (!taskId) return;
      pendingNotificationActionTasks.delete(parsed.data.actionId);
      if (parsed.data.outcome === "open") taskClickHub.emit(taskId);
    },
    onShortcutOpenSearch: shortcutSearchHub.subscribe,
    onWindowShortcutCommand: (handler) => bridge.subscribe("windowShortcutCommand", (p) => { if (isWindowShortcutCommandId(p)) handler(p); }),
    takePendingOrvletLinks: async () => {
      const batch = parseNativePendingLinks(await bridge.invoke("takePendingOrvletLinks", {}));
      for (const query of batch.searchQueries) shortcutSearchHub.emit(query);
      for (const taskId of batch.openTaskIds) taskClickHub.emit(taskId);
      return batch.shareLinks;
    },
    onOrvletLinksOpened: (callback) => bridge.subscribe("orvletLinksOpened", () => callback()),
    takeOpenedFiles: async () => parseDroppedFilePaths(await bridge.invoke("takeOpenedFiles", {})),
    onOpenedFilesAvailable: (callback) => bridge.subscribe("openedFilesAvailable", () => callback()),
    notifyRendererReady: () => signal("notifyRendererReady", {}),
  };
}
