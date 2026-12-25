import type { IPlatformService } from "@orvlet/shared";

type DesktopBrowserPlatformBridge = Pick<
  IPlatformService,
  | "onBrowserViewReady"
  | "onBrowserViewOperation"
  | "onBrowserViewViewportChanged"
  | "onBrowserViewVisibility"
  | "onBrowserViewCloseTab"
  | "onBrowserViewSuspend"
  | "onBrowserViewRestore"
  | "browserViewRevealVerification"
  | "onBrowserCredentialFillPrompt"
  | "onBrowserCredentialGuard"
  | "submitBrowserCredentialFill"
  | "getBrowserCredentialSavedAccounts"
  | "fillBrowserCredentialFromSaved"
  | "resumeBrowserCredentialAccess"
  | "enrollBrowserAttentionSupervision"
  | "resumeBrowserAttentionSupervision"
  | "queryBrowserAttentionSupervision"
  | "onBrowserAttentionSupervisionState"
  | "browserViewAttachGuest"
  | "browserViewDetachGuest"
  | "browserViewCloseTab"
  | "browserViewOpenTemporarySession"
  | "browserViewEndTemporarySession"
  | "browserTemporarySessionPromote"
  | "browserViewReportResidency"
  | "browserViewTogglePictureInPicture"
  | "browserViewSuspendReady"
  | "browserViewEnsureResident"
  | "browserViewRestoreTabs"
  | "browserViewUpdateViewport"
  | "browserViewSetColorScheme"
  | "captureBrowserGuestPage"
  | "getLocalBrowserPreviewResources"
  | "loadLocalBrowserPreview"
  | "browserViewSetHumanPicking"
  | "importChromeBrowserData"
  | "clearEmbeddedBrowserData"
  | "getUserChromeStatus"
  | "launchUserChrome"
  | "connectUserChrome"
  | "prepareUserChromeExtension"
  | "disconnectUserChrome"
  | "grantUserChromeSite"
  | "revokeUserChromeSite"
  | "onUserChromeStatus"
  | "listUserBrowserTabs"
  | "getUserBrowserTabText"
  | "onUserBrowserShare"
  | "getPathForFile"
  | "saveFile"
  | "saveFileGuarded"
  | "printPageToPdf"
  | "artifacts"
>;

// Rebase integration: if the browser bridge keeps being added to the renderer entry, it will push the entry past the max-lines limit.
// Standalone object only handles the preload contract and old-bridge compatibility, and does not hold Browser business state.
export const desktopBrowserPlatformBridge = {
  getPathForFile: (file) => window.orvlet.getPathForFile?.(file) ?? null,
  saveFileGuarded: window.orvlet.saveFileGuarded ? (payload, isCurrent) => window.orvlet.saveFileGuarded!(payload, isCurrent) : undefined,
  saveFile: (payload) =>
    window.orvlet.saveFile?.(payload) ?? Promise.resolve({ success: false, error: "not_supported" }),
  // Defined condition rather than fallback failure: UI methods use capability detection, so the old preload must keep it undefined.
  printPageToPdf: window.orvlet.printPageToPdf ? () => window.orvlet.printPageToPdf!() : undefined,
  // Artifact sandbox (specs/artifacts.md): absent on an older preload.
  artifacts: window.orvlet.artifacts,
  onBrowserViewReady: (handler) => window.orvlet.onBrowserViewReady?.(handler) ?? (() => {}),
  onBrowserViewOperation: (handler) => window.orvlet.onBrowserViewOperation?.(handler) ?? (() => {}),
  onBrowserViewViewportChanged: (handler) =>
    window.orvlet.onBrowserViewViewportChanged?.(handler) ?? (() => {}),
  onBrowserViewVisibility: (handler) =>
    window.orvlet.onBrowserViewVisibility?.(handler) ?? (() => {}),
  onBrowserViewCloseTab: (handler) => window.orvlet.onBrowserViewCloseTab?.(handler) ?? (() => {}),
  onBrowserViewSuspend: (handler) => window.orvlet.onBrowserViewSuspend?.(handler) ?? (() => {}),
  onBrowserViewRestore: (handler) => window.orvlet.onBrowserViewRestore?.(handler) ?? (() => {}),
  // Absent on an older preload: the browser pane then shows no credential prompt.
  onBrowserCredentialFillPrompt: window.orvlet.onBrowserCredentialFillPrompt
    ? (handler) => window.orvlet.onBrowserCredentialFillPrompt!(handler)
    : undefined,
  onBrowserCredentialGuard: window.orvlet.onBrowserCredentialGuard
    ? (handler) => window.orvlet.onBrowserCredentialGuard!(handler)
    : undefined,
  submitBrowserCredentialFill: window.orvlet.submitBrowserCredentialFill
    ? (request) => window.orvlet.submitBrowserCredentialFill!(request)
    : undefined,
  getBrowserCredentialSavedAccounts: window.orvlet.getBrowserCredentialSavedAccounts
    ? (requestId) => window.orvlet.getBrowserCredentialSavedAccounts!(requestId)
    : undefined,
  fillBrowserCredentialFromSaved: window.orvlet.fillBrowserCredentialFromSaved
    ? (request) => window.orvlet.fillBrowserCredentialFromSaved!(request)
    : undefined,
  resumeBrowserCredentialAccess: window.orvlet.resumeBrowserCredentialAccess
    ? (request) => window.orvlet.resumeBrowserCredentialAccess!(request)
    : undefined,
  // Supervised browser sessions (row 1531): absent on an older preload, so the pane shows no
  // supervision control rather than a control that cannot work.
  enrollBrowserAttentionSupervision: window.orvlet.enrollBrowserAttentionSupervision
    ? (request) => window.orvlet.enrollBrowserAttentionSupervision!(request)
    : undefined,
  resumeBrowserAttentionSupervision: window.orvlet.resumeBrowserAttentionSupervision
    ? (request) => window.orvlet.resumeBrowserAttentionSupervision!(request)
    : undefined,
  queryBrowserAttentionSupervision: window.orvlet.queryBrowserAttentionSupervision
    ? (request) => window.orvlet.queryBrowserAttentionSupervision!(request)
    : undefined,
  onBrowserAttentionSupervisionState: window.orvlet.onBrowserAttentionSupervisionState
    ? (handler) => window.orvlet.onBrowserAttentionSupervisionState!(handler)
    : undefined,
  browserViewRevealVerification: window.orvlet.browserViewRevealVerification
    ? (payload) => window.orvlet.browserViewRevealVerification!(payload)
    : undefined,
  browserViewAttachGuest: (payload) =>
    window.orvlet.browserViewAttachGuest?.(payload) ??
    Promise.resolve({ ok: false, reason: "not-found", recoveryRequested: false }),
  browserViewDetachGuest: (payload) =>
    window.orvlet.browserViewDetachGuest?.(payload) ?? Promise.resolve(false),
  browserViewCloseTab: (payload) =>
    window.orvlet.browserViewCloseTab?.(payload) ?? Promise.resolve(),
  browserViewOpenTemporarySession: (payload) =>
    window.orvlet.browserViewOpenTemporarySession?.(payload) ??
    Promise.reject(new Error("Temporary browser sessions are unavailable.")),
  browserViewEndTemporarySession: (payload) =>
    window.orvlet.browserViewEndTemporarySession?.(payload) ??
    Promise.resolve({ ended: false, reason: "unknown" }),
  browserTemporarySessionPromote: (payload) =>
    window.orvlet.browserTemporarySessionPromote?.(payload) ??
    Promise.resolve({ promoted: false, cookies: 0, reason: "unknown" }),
  browserViewReportResidency: (payload) =>
    window.orvlet.browserViewReportResidency?.(payload) ?? Promise.resolve(),
  browserViewTogglePictureInPicture: window.orvlet.browserViewTogglePictureInPicture
    ? (payload) => window.orvlet.browserViewTogglePictureInPicture!(payload)
    : undefined,
  browserViewSuspendReady: (payload) =>
    window.orvlet.browserViewSuspendReady?.(payload) ?? Promise.resolve(),
  browserViewEnsureResident: (payload) =>
    window.orvlet.browserViewEnsureResident?.(payload) ?? Promise.resolve(),
  browserViewRestoreTabs: (payload) =>
    window.orvlet.browserViewRestoreTabs?.(payload) ?? Promise.resolve([]),
  browserViewUpdateViewport: (payload) =>
    window.orvlet.browserViewUpdateViewport?.(payload) ?? Promise.resolve(),
  // Capability detection: an older preload without the method keeps it undefined.
  browserViewSetColorScheme: window.orvlet.browserViewSetColorScheme
    ? (payload) => window.orvlet.browserViewSetColorScheme!(payload)
    : undefined,
  captureBrowserGuestPage: window.orvlet.captureBrowserGuestPage
    ? (payload) => window.orvlet.captureBrowserGuestPage!(payload)
    : undefined,
  getLocalBrowserPreviewResources: window.orvlet.getLocalBrowserPreviewResources
    ? (payload) => window.orvlet.getLocalBrowserPreviewResources!(payload)
    : undefined,
  loadLocalBrowserPreview: window.orvlet.loadLocalBrowserPreview
    ? (payload) => window.orvlet.loadLocalBrowserPreview!(payload)
    : undefined,
  browserViewSetHumanPicking: window.orvlet.browserViewSetHumanPicking
    ? (payload) => window.orvlet.browserViewSetHumanPicking!(payload)
    : undefined,
  importChromeBrowserData: (request) =>
    window.orvlet.importChromeBrowserData?.(request) ??
    Promise.resolve({
      success: false,
      ...(request?.source ? { source: request.source } : {}),
      cookies: { imported: 0, skipped: 0, failed: 0, partitionedSkipped: 0 },
      localStorage: {
        originsImported: 0,
        entriesImported: 0,
        originsSkipped: 0,
        originsFailed: 0,
      },
      error: "unsupported",
    }),
  clearEmbeddedBrowserData: (mode) =>
    window.orvlet.clearEmbeddedBrowserData?.(mode) ??
    Promise.resolve({ success: false, error: "unsupported" }),
  // The user's Chrome (specs/browser-use.md): capability detection keeps these undefined on an older preload.
  getUserChromeStatus: window.orvlet.getUserChromeStatus
    ? () => window.orvlet.getUserChromeStatus!()
    : undefined,
  launchUserChrome: window.orvlet.launchUserChrome
    ? () => window.orvlet.launchUserChrome!()
    : undefined,
  connectUserChrome: window.orvlet.connectUserChrome
    ? (port) => window.orvlet.connectUserChrome!(port)
    : undefined,
  prepareUserChromeExtension: window.orvlet.prepareUserChromeExtension
    ? () => window.orvlet.prepareUserChromeExtension!()
    : undefined,
  disconnectUserChrome: window.orvlet.disconnectUserChrome
    ? () => window.orvlet.disconnectUserChrome!()
    : undefined,
  grantUserChromeSite: window.orvlet.grantUserChromeSite
    ? (site) => window.orvlet.grantUserChromeSite!(site)
    : undefined,
  revokeUserChromeSite: window.orvlet.revokeUserChromeSite
    ? (site) => window.orvlet.revokeUserChromeSite!(site)
    : undefined,
  onUserChromeStatus: window.orvlet.onUserChromeStatus
    ? (handler) => window.orvlet.onUserChromeStatus!(handler)
    : undefined,
  listUserBrowserTabs: window.orvlet.listUserBrowserTabs
    ? () => window.orvlet.listUserBrowserTabs!()
    : undefined,
  getUserBrowserTabText: window.orvlet.getUserBrowserTabText
    ? (tabId) => window.orvlet.getUserBrowserTabText!(tabId)
    : undefined,
  onUserBrowserShare: window.orvlet.onUserBrowserShare
    ? (handler) => window.orvlet.onUserBrowserShare!(handler)
    : undefined,
} satisfies DesktopBrowserPlatformBridge;
