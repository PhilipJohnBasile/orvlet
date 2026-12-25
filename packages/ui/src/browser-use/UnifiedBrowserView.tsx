/* oxlint-disable eslint(max-lines) -- UnifiedBrowserView keeps webview navigation, events and guest lifecycle stable; the horizontal scroll chain has been factored out into an independent hook. */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type {
  BrowserViewScreenshotSurfacePreparePayload,
  EmbeddedBrowserViewportPreference,
} from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { toast } from "@/components/ui/toast.js";
import { annotateVisiblePane, canAnnotatePage } from "@/lib/annotatePage.js";
import { useWebElementPicker, type PickedWebElement } from "@/hooks/useWebElementPicker.js";
import {
  dispatchWebElementContextAddToChat,
  getWebElementContextWorkspaceKey,
} from "@/lib/webElementContext.js";
import {
  WEB_ELEMENT_CONTEXT_REVALIDATE_EVENT,
  isWebElementContextRevalidationRequest,
  repickOnOwningPage,
} from "@/lib/webElementRevalidation.js";
import { captureBrowserElementScreenshot } from "./browserElementScreenshot.js";
import { BrowserPageExportItems } from "./BrowserPageExportItems.js";
import { browserPreviewDisplayUrl, usesSharedBrowserProfile } from "@/lib/browserPreviewUrl.js";
import { useBrowserFileLiveReload } from "./useBrowserFileLiveReload.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { isLocalEnvironmentWorkspace } from "@/environments/environmentUiModel.js";
import { captureWebElementCrop } from "@/lib/browserElementCrop.js";
import { requestImageAddToChat } from "@/lib/imageAddToChat.js";
import { BrowserCommentsBar } from "@/browser-use/BrowserCommentsBar.js";
import { BrowserCredentialFillBar } from "@/browser-use/BrowserCredentialFillBar.js";
import { BrowserAttentionSupervisionBar } from "@/browser-use/BrowserAttentionSupervisionBar.js";
import { BrowserTemporarySessionBar } from "@/browser-use/BrowserTemporarySessionBar.js";
import { temporaryBrowserPartitionKind } from "@orvlet/shared";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { BrowserLiveCssPanel } from "@/browser-use/BrowserLiveCssPanel.js";
import { useBrowserPageComments } from "@/browser-use/useBrowserPageComments.js";
import { useLiveCssTweaks } from "@/browser-use/useLiveCssTweaks.js";
import { useBrowserElementScope } from "@/browser-use/useBrowserElementScope.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { BrowserToolbar } from "@/EmbeddedBrowserPaneParts.js";
import { resolveAddressBarInput } from "@/browserAddressInput.js";
import { useBrowserHistoryRecorder } from "@/browser-use/useBrowserHistory.js";
import { setBrowserPageContext } from "@/lib/browserPageContext.js";
import { usePageAnnotationApi } from "@/browser-use/usePageAnnotationApi.js";
import { AskAboutVideoMenuItem } from "@/browser-use/AskAboutVideoMenuItem.js";
import { parseYouTubeTranscriptPayload, youTubeQuestionDraft, YOUTUBE_TRANSCRIPT_SCRIPT } from "@orvlet/shared";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { BrowserPaneMenuToggles } from "@/browser-use/BrowserPaneMenuToggles.js";
import { BrowserLocalServersMenu } from "@/browser-use/BrowserLocalServersMenu.js";
import { BrowserViewportSurface } from "@/browser-use/BrowserViewportSurface.js";
import { BrowserViewportToolbar } from "@/browser-use/BrowserViewportToolbar.js";
import { useBrowserResizeOperationWarning } from "@/browser-use/useBrowserResizeOperationWarning.js";
import { useBrowserScreenshotSurfaceReady } from "@/browser-use/useBrowserScreenshotSurfaceReady.js";
import { useEmbeddedBrowserWheelChain } from "@/browser-use/useEmbeddedBrowserWheelChain.js";
import { useDesktopZoomFactor } from "@/browser-use/useDesktopZoomFactor.js";
import { useResponsiveBrowserViewportControl } from "@/browser-use/useResponsiveBrowserViewportControl.js";
import type { HumanBrowserViewportPreferenceChangeSource } from "@/browser-use/useResponsiveBrowserViewportControl.js";
import {
  BROWSER_TAB_RELOAD_EVENT,
  DEFAULT_BROWSER_URL,
  INITIAL_BROWSER_STATE,
  displayBrowserUrl,
  isDefaultBrowserOpenableUrl,
  isRecoverableBrowserGuestExitReason,
  normalizeBrowserUrl,
  safeWebviewCall,
  type BrowserState,
} from "@/embeddedBrowserHelpers.js";

type PendingGuestNavigationCompletion = {
  resolve: () => void;
  url: string;
};

/**
 * UnifiedBrowserView — the unified browser view (`<webview>` + CDP-on-guest architecture).
 *
 * The page is rendered directly by the renderer inside a `<webview>` guest (synthesized DOM, can be overlaid on top,
 * fully solving the problem of the WebContentsView layer covering menus). Human navigation/back/refresh/element picking
 * call webview methods directly (low latency, no round-trip dependency); chrome state is driven by webview events.
 *
 * At the same time, on `did-attach` the guest's `webContentsId` is reported to main (`browserViewAttachGuest`),
 * so main can attach CDP to the guest (`webContents.debugger`), which the agent controls via the protocol tab.
 *
 * chrome reuses EmbeddedBrowserPane's BrowserToolbar;
 * URL normalization and back-filling are handled by `embeddedBrowserHelpers`.
 */
export function UnifiedBrowserView({
  browserKey,
  isAgentBrowser = false,
  isResidencyRestore = false,
  isVisible,
  isSelected = isVisible,
  isCurrentTask = isSelected,
  initialUrl,
  faviconUrl,
  navigationRequest,
  onUrlChange,
  onPageMetadataChange,
  onNavigationRequestHandled,
  workspacePath,
  workspaceIdentity,
  workspaceKey,
  remoteSessionId,
  sessionId,
  partition,
  residencyGeneration,
  browserUseOperationUntil,
  browserResizeBaselineVersion,
  screenshotSurfaceRequest,
  deferEmptyGuest = false,
  onEndTemporarySession,
  initialHumanViewportPreference,
  onHumanViewportPreferenceChange,
  takeoverStrip,
}: {
  /** The controlled view key (= tab.id / sessionId, the tab the agent targets). */
  browserKey: string;
  /** True only for the Local Host-owned agent browser pane, never the human browser surface. */
  isAgentBrowser?: boolean;
  /** On budget restore, cancel the guest's bootstrap src immediately after creation; main excludes the first real navigation. */
  isResidencyRestore?: boolean;
  /** Whether the pane is visible (active); when hidden, only remove it from the layout, not the webview, keeping the page and history. */
  isVisible: boolean;
  /** tab strip selection and panel display stay in sync; the panel stays mounted while selected. */
  isSelected?: boolean;
  /** The eviction tier main uses for the current task's tab. */
  isCurrentTask?: boolean;
  /** Navigation start / restore URL (human tab restoration). */
  initialUrl?: string | null;
  /** Current favicon of the tab shell; persisted by the residency report. */
  faviconUrl?: string | null;
  /** External request to navigate the tab to a URL ({id, url}); call `onNavigationRequestHandled` after it is consumed. */
  navigationRequest?: { id: string; url: string } | null;
  /** The current URL changed (human tab URL must be persisted). */
  onUrlChange?: (url: string) => void;
  /** Page title / favicon change drives the tab and its label. */
  onPageMetadataChange?: (metadata: { title?: string; faviconUrl?: string | null }) => void;
  /** navigationRequest has been consumed. */
  onNavigationRequestHandled?: (requestId: string) => void;
  /** Workspace path that the element selection adds to the chat (available on the human branch; not on the agent branch). */
  workspacePath?: string;
  /** Workspace id that the element selection's context belongs to (entered on the human branch). */
  workspaceIdentity?: string;
  /** browser-use tab Confused identity when created scope; priority to the present workspace ambient props. */
  workspaceKey?: string;
  remoteSessionId?: string;
  /** tab Confused dialogue is attributed to the time of creation; not used dom-ready when arriving active task to fill. */
  sessionId?: string;
  /** Browser profile partition of an agent tab; the shared profile when absent. */
  partition?: string;
  residencyGeneration?: number;
  /** and tab The mouse icon is shared operation deadline; only browser-use tab to enter. */
  browserUseOperationUntil?: number;
  browserResizeBaselineVersion?: number;
  /** Temporary retention of the back guest The real layout; nothing changes active/focus the word. */
  screenshotSurfaceRequest?: BrowserViewScreenshotSurfacePreparePayload | null;
  /** human the empty tab Delayed creation guest; agent/browser-use The creation period must be kept attach. */
  deferEmptyGuest?: boolean;
  /** Ends the tab's temporary signed-out session; Main discards its storage (specs/browser-use.md). */
  onEndTemporarySession?: (partition: string) => void;
  /** only human Browser surface to enter; Agent Browser Use must be kept undefined. */
  initialHumanViewportPreference?: EmbeddedBrowserViewportPreference;
  /** Only accepted human UI initiative of change; Agent viewport event Not to call. */
  onHumanViewportPreferenceChange?: (
    preference: EmbeddedBrowserViewportPreference,
    source: HumanBrowserViewportPreferenceChangeSource,
  ) => void;
  /** Optional takeover status strip rendered below the URL toolbar. */
  takeoverStrip?: React.ReactNode;
}): React.JSX.Element {
  const platform = usePlatform();
  // Keeping a temporary session's sign-ins is a separate explicit choice (specs/browser-use.md):
  // only its site cookies are copied into the regular browser profile, and only after confirmation.
  const handlePromoteTemporarySignIns = useCallback(async () => {
    if (!partition || !platform.browserTemporarySessionPromote) return;
    const confirmed = await useConfirmDialogStore.getState().requestConfirmation({
      title: "Keep this session's sign-ins in your regular profile?",
      description:
        "Only the site cookies of this temporary session are copied to your regular browser profile. " +
        "Page storage, cache and this session are still discarded when it ends. Nothing is copied unless you confirm.",
      confirmLabel: "Keep sign-ins",
    });
    if (!confirmed) return;
    const result = await platform.browserTemporarySessionPromote({ partition }).catch(() => null);
    toast(
      result?.promoted
        ? `${result.cookies} sign-in cookie(s) kept in your regular profile. This session still ends as temporary.`
        : "The sign-ins were not kept.",
    );
  }, [partition, platform]);

  const temporarySessionKind = temporaryBrowserPartitionKind(partition);
  const { intl } = useOrvletIntl();
  const desktopZoomFactor = useDesktopZoomFactor();

  const [addressValue, setAddressValue] = useState("");
  const [browserState, setBrowserState] = useState<BrowserState>(INITIAL_BROWSER_STATE);
  const hasInitialNavigation = Boolean(initialUrl && initialUrl !== DEFAULT_BROWSER_URL);
  const [hasNavigated, setHasNavigated] = useState(hasInitialNavigation);
  const [webviewGeneration, setWebviewGeneration] = useState(0);
  const [pageLoadCount, setPageLoadCount] = useState(0);
  const [webview, setWebview] = useState<ElectronWebviewTag | null>(null);
  const services = useOptionalBaseWorkspaceServices();
  const sharedProfile = usesSharedBrowserProfile(partition, isAgentBrowser);
  const localPreviewAllowed = sharedProfile && !remoteSessionId && !!workspacePath
    && isLocalEnvironmentWorkspace(workspacePath, workspaceIdentity);
  const loadBrowserUrl = useCallback(async (guest: ElectronWebviewTag, url: string) => {
    if (/^file:/iu.test(url) && (!localPreviewAllowed || !platform.loadLocalBrowserPreview)) {
      throw new Error("Local HTML preview requires a local project in a shared desktop browser tab.");
    }
    if (sharedProfile && platform.loadLocalBrowserPreview) {
      return platform.loadLocalBrowserPreview({ webContentsId: guest.getWebContentsId(), url });
    }
    return guest.loadURL(url);
  }, [localPreviewAllowed, platform, sharedProfile]);
  const verifyResources = useCallback(async (urls: string[]) => {
    if (!webview || !localPreviewAllowed || !platform.getLocalBrowserPreviewResources) return [];
    return platform.getLocalBrowserPreviewResources({ webContentsId: webview.getWebContentsId(), urls });
  }, [localPreviewAllowed, platform, webview]);
  useBrowserFileLiveReload({
    webview, currentUrl: browserState.currentUrl, verifyResources,
    enabled: localPreviewAllowed && browserState.isReady && !!platform.getLocalBrowserPreviewResources,
    isVisible: isVisible && isSelected,
    fileService: services?.fileService, fileWatcherService: services?.fileWatcherService,
  });
  const [guestAttachRetryNonce, setGuestAttachRetryNonce] = useState(0);
  const [guestAttachedRevision, setGuestAttachedRevision] = useState(0);
  useBrowserScreenshotSurfaceReady({
    request: screenshotSurfaceRequest ?? null,
    webview,
  });
  const shouldComposeSurface = Boolean(screenshotSurfaceRequest);
  const setGuestZoomFactor = useCallback((target: ElectronWebviewTag, targetZoomFactor: number) => {
    if (typeof target.setZoomFactor !== "function") return;
    safeWebviewCall(
      () => target.setZoomFactor(targetZoomFactor),
      undefined,
      (error) => {
        logger.debug("[browser-use] jumping untouched webview of zoom synchronous", {
          error: error instanceof Error ? error.message : String(error),
          targetZoomFactor,
        });
      },
    );
  }, []);
  const normalizeResponsiveGuestZoom = useCallback(() => {
    if (webview) setGuestZoomFactor(webview, 1);
  }, [setGuestZoomFactor, webview]);
  const {
    browserRegionRef,
    notifyBrowserViewportResize,
    prepareForAgentViewportChange,
    showResizeWarning,
  } = useBrowserResizeOperationWarning({
    browserKey,
    isVisible,
    operationUntil: browserUseOperationUntil,
    resizeBaselineVersion: browserResizeBaselineVersion,
  });
  const {
    isResponsiveMode,
    responsiveViewportSize,
    responsiveViewportZoom,
    setResponsiveViewportZoom,
    synchronizeInitialHumanViewport,
    toggleResponsiveMode,
    updateResponsiveViewportSize,
  } = useResponsiveBrowserViewportControl({
    browserKey,
    desktopZoomFactor,
    onAgentViewportChange: prepareForAgentViewportChange,
    onViewportSynchronized: normalizeResponsiveGuestZoom,
    onViewportResize: notifyBrowserViewportResize,
    initialHumanViewportPreference,
    onHumanViewportPreferenceChange: screenshotSurfaceRequest ? undefined : onHumanViewportPreferenceChange,
    sessionId,
  });
  // MediaRecorder The record is renderer the value actually synthesized within WebView surface. If the user Fit/50%
  // Preview and follow canvas You can only expand the low-resolution source to the target size lease Therefore, a part is given 100% surface,
  // Do not change the user’s free size, shrinking choice or permanent status; request after release React It will naturally restore the original view.
  const forceUnscaledSurface = screenshotSurfaceRequest?.surfaceScaleMode === "unscaled";
  // The ordinary background tab of fallback viewport It may be bigger than the window; it can only be transmitted Fit Not to activate the layout,
  // webview It can never be reduced after preparation ready. For the time of the application, the size of the request is responsive The arrangement,
  // release After restore user mode and size, not writing preferences, nor rebuild guest.
  const effectiveIsResponsiveMode = isResponsiveMode || Boolean(screenshotSurfaceRequest);
  const effectiveViewportSize = screenshotSurfaceRequest?.viewport ?? responsiveViewportSize;
  // Normal screens are only temporary to change layout; fallback metrics of guest zoom by main and management.
  // If the temporary Fit As a user mode change, release The error is recovered desktop zoom, The destruction followed CDP The coordinates.
  const shouldNormalizeGuestZoom = isResponsiveMode || forceUnscaledSurface;
  // fixed 100%/200% Preview will not be reduced with the image shape, Windows high DPI of guest raster
  // It may still be cut by the hosts in visible range. ordinary screenshots are temporary Fit, Restore user ratio after release; recording keeps unscaled.
  const effectiveViewportZoom = forceUnscaledSurface
    ? "100"
    : screenshotSurfaceRequest
      ? "fit"
      : responsiveViewportZoom;
  useEmbeddedBrowserWheelChain({
    browserRegionRef,
    isResponsiveMode: effectiveIsResponsiveMode,
    webview,
  });

  // dom-ready Navigation of the front line URL; webview Ready to unite loadURL (<webview> of src It is only on the head).
  const pendingUrlRef = useRef<string | null>(null);
  const lastRequestedUrlRef = useRef<string | null>(null);
  // has been consumed initialUrl / navigationRequest, Avoid repeated navigation.
  const lastAppliedInitialUrlRef = useRef<string | null>(null);
  const lastHandledNavigationRequestIdRef = useRef<string | null>(null);
  const lastRestorableUrlRef = useRef<string | null>(
    initialUrl && initialUrl !== DEFAULT_BROWSER_URL ? initialUrl : null,
  );
  const guestRecoveryInProgressRef = useRef(false);
  // failed guest When receiving external navigation, the reverse must wait for a replacement guest The real takeover loadURL Then finish again.
  const pendingGuestNavigationCompletionRef = useRef<PendingGuestNavigationCompletion | null>(null);
  // guestId Reporting to Weight: did-attach and dom-ready It will be continuously triggered; only guest or active Changes in state are notified.
  const lastReportedGuestRef = useRef<{
    active: boolean;
    webContentsId: number;
    scopeFingerprint: string;
  } | null>(null);
  const wasResponsiveModeRef = useRef(false);
  // guest Destruction Point: The Main Online Process UAF (EXC_BAD_ACCESS at
  // 0x10, DevToolsSession Access to information has been analyzed client)Before it happened, main The journal can only be seen
  // "cdp still attached on destroyed guest", cannot be distinguished webview The nodes are removed by who:
  // residency Hang the shell / Father’s whole tree / shouldMountWebview Conditions are turned / generation change of generation.
  // ref(null) is React unmount <webview> The first place of the nodes; Combined components to remove the point and hang the shell ack The Diary,
  // You can nail the destroyer and the time order. Only webview After the real time, the level and tab The life cycle is consistent.
  const webviewTeardownProbeRef = useRef({
    browserKey: "",
    generation: 0,
    hasNavigated: hasInitialNavigation,
    hadWebview: false,
  });
  webviewTeardownProbeRef.current.browserKey = browserKey;
  webviewTeardownProbeRef.current.generation = webviewGeneration;
  webviewTeardownProbeRef.current.hasNavigated = hasNavigated;
  const logWebviewTeardown = useCallback((trigger: string) => {
    const probe = webviewTeardownProbeRef.current;
    logger.info("[browser-use] webview The nodes leave DOM (guest will be destroyed)", {
      browserKey: probe.browserKey,
      generation: probe.generation,
      guestReported: lastReportedGuestRef.current,
      hasNavigated: probe.hasNavigated,
      trigger,
    });
  }, []);
  const onPageMetadataChangeRef = useRef(onPageMetadataChange);
  onPageMetadataChangeRef.current = onPageMetadataChange;
  const onUrlChangeRef = useRef(onUrlChange);
  onUrlChangeRef.current = onUrlChange;

  const completePendingGuestNavigation = useCallback(
    (completion?: PendingGuestNavigationCompletion | null) => {
      const pendingCompletion =
        completion === undefined ? pendingGuestNavigationCompletionRef.current : completion;
      if (!pendingCompletion || pendingGuestNavigationCompletionRef.current !== pendingCompletion) {
        return;
      }
      pendingGuestNavigationCompletionRef.current = null;
      pendingCompletion.resolve();
    },
    [],
  );

  const waitForGuestNavigationTakeover = useCallback((url: string) => {
    // The same view At the same time, only one external navigation intention is retained; if the future entrance allows the combination, the new request clearly replaces the old request;
    // Finish the old reverse and avoid being covered Promise permanently suspended.
    const replacedCompletion = pendingGuestNavigationCompletionRef.current;
    pendingGuestNavigationCompletionRef.current = null;
    replacedCompletion?.resolve();
    return new Promise<void>((resolve) => {
      pendingGuestNavigationCompletionRef.current = { resolve, url };
    });
  }, []);

  useEffect(
    () => () => {
      // view When closed, it is clearly cancelled, not allowed to the upper floor navigationRequest Permanent waiting.
      completePendingGuestNavigation();
    },
    [completePendingGuestNavigation],
  );

  useEffect(
    () => () => {
      // Component unmount indicates the <webview> is detached from the DOM (e.g. parent panel closed, tab switched).
      if (webviewTeardownProbeRef.current.hadWebview || lastReportedGuestRef.current) {
        webviewTeardownProbeRef.current.hadWebview = false;
        logWebviewTeardown("component-unmount");
      }
    },
    [logWebviewTeardown],
  );

  const reportBrowserGuest = useCallback(
    (active: boolean) => {
      if (!webview) return;
      if (typeof webview.getWebContentsId !== "function") return;
      const webContentsId = safeWebviewCall(() => webview.getWebContentsId(), 0);
      if (webContentsId <= 0) return;
      const effectiveWorkspaceKey = workspaceKey ?? (workspaceIdentity?.trim() || workspacePath);
      const scopeFingerprint = JSON.stringify({
        active,
        webContentsId,
        workspaceKey: effectiveWorkspaceKey ?? "",
        remoteSessionId: remoteSessionId ?? "",
        sessionId: sessionId ?? "",
        residencyGeneration: residencyGeneration ?? null,
      });
      const lastReported = lastReportedGuestRef.current;
      if (lastReported?.scopeFingerprint === scopeFingerprint) {
        return;
      }
      lastReportedGuestRef.current = { active, webContentsId, scopeFingerprint };
      const attachRequest = platform.browserViewAttachGuest?.({
        key: browserKey,
        webContentsId,
        active,
        ...(effectiveWorkspaceKey ? { workspaceKey: effectiveWorkspaceKey } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(residencyGeneration === undefined ? {} : { residencyGeneration }),
      });
      if (!attachRequest) return;
      void attachRequest
        .then((result) => {
          // previous preload It may only return undefined; success attach Compatibility of the word remains unchanged.
          if (!result || result.ok) {
            if (lastReportedGuestRef.current?.scopeFingerprint !== scopeFingerprint) return;
            // The first report can precede registration; resend current visibility after attachment.
            setGuestAttachedRevision((current) => current + 1);
            synchronizeInitialHumanViewport();
            return;
          }
          logger.warn("[browser-use] main Refusing guest attach, Waiting for owner scope rebounded", {
            browserKey,
            reason: result.reason,
            recoveryRequested: result.recoveryRequested,
          });
          // main will be re-established BrowserViewReady; Remove and make sure the same webContentsId You can also report again.
          if (result.recoveryRequested) {
            lastReportedGuestRef.current = null;
            setGuestAttachRetryNonce((current) => current + 1);
          }
        })
        .catch((error) => {
          logger.debug("[browser-use] Reported guest webContentsId failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
    [
      browserKey,
      platform,
      remoteSessionId,
      residencyGeneration,
      sessionId,
      synchronizeInitialHumanViewport,
      webview,
      workspaceKey,
      workspaceIdentity,
      workspacePath,
    ],
  );

  const detachBrowserGuestBeforeReplacement = useCallback(async (): Promise<boolean> => {
    const lastReported = lastReportedGuestRef.current;
    // guest Not yet reported main There is no time native CDP session, Web The end will not reveal the desktop ability.
    if (!lastReported || !platform.browserViewDetachGuest) return true;
    try {
      const detached = await platform.browserViewDetachGuest({
        key: browserKey,
        webContentsId: lastReported.webContentsId,
      });
      if (!detached) {
        logger.warn("[browser-use] main Not confirmed old guest CDP Closed and cancelled webview rebuilt", {
          browserKey,
          webContentsId: lastReported.webContentsId,
        });
      }
      return detached;
    } catch (error) {
      logger.warn("[browser-use] request main Cut the old guest CDP Failure and cancellation webview rebuilt", {
        browserKey,
        error: error instanceof Error ? error.message : String(error),
        webContentsId: lastReported.webContentsId,
      });
      return false;
    }
  }, [browserKey, platform]);

  const elementToolsEnabled = isVisible && isSelected && isCurrentTask && !browserState.isLoading;
  const { captureValidity: captureElementValidity, invalidate: invalidateElementScope } = useBrowserElementScope(
    JSON.stringify([browserKey, workspaceKey ?? (workspaceIdentity?.trim() || workspacePath), sessionId, remoteSessionId,
      webviewGeneration, residencyGeneration, pageLoadCount, browserState.currentUrl]),
    elementToolsEnabled,
  );
  const {
    cancelPicking: cancelWebElementPicking,
    isPicking: isWebElementPicking,
    pickElement: pickWebElement,
    pickPurpose: webElementPickPurpose,
    togglePicking: toggleWebElementPicking,
  } = useWebElementPicker({
    // Transmission is not related to exit: webview Go when ready <webview>.executeJavaScript(script, true);
    // yet to null Time to return cancelled (Legally selected results), keep no-op.
    executeJs: (script) =>
      webview ? webview.executeJavaScript(script, true) : Promise.resolve({ status: "cancelled" }),
    workspacePath: workspacePath ?? "",
    workspaceIdentity: workspaceKey ?? workspaceIdentity,
    captureValidity: captureElementValidity,
    enabled: elementToolsEnabled,
    // Pick element also attaches a crop of the element (specs/browser-use.md, "Pick element").
    onContextPicked: (picked: PickedWebElement) => {
      const key = workspaceKey ?? (workspaceIdentity?.trim() || workspacePath);
      if (!webview || !key || !picked.viewport || !picked.payload.rect) return;
      if (!platform.captureBrowserGuestPage && !platform.captureWindowScreenshot) return;
      const isCurrent = picked.isCurrent ?? captureElementValidity();
      const fileName = `Element ${picked.payload.tagName.toLowerCase()}.png`;
      const crop = platform.captureBrowserGuestPage
        ? captureBrowserElementScreenshot({
            webview, rect: picked.payload.rect, captureGuestPage: request => platform.captureBrowserGuestPage!(request),
          }).then(bytes => bytes && new File([bytes], fileName, { type: "image/png" }))
        : captureWebElementCrop({
            platform, webviewElement: webview, element: picked.payload.rect,
            viewport: picked.viewport, fileName, isCurrent,
          });
      void crop
        .then((file) => {
          if (file && isCurrent()) requestImageAddToChat({ file, workspaceKey: key });
        })
        .catch((error: unknown) => logger.debug("[browser-use] element crop failed", { error: String(error) }));
    },
  });

  // Row 3292: pause relayed agent Input.* actuation on this tab while the user is actively picking
  // or annotating an element, and always release on picker end, tab switch, or unmount.
  useEffect(() => {
    const active = webElementPickPurpose !== null;
    if (!active || !platform.browserViewSetHumanPicking) return;
    void platform.browserViewSetHumanPicking({ tabId: browserKey, picking: true }).catch(() => undefined);
    return () => {
      void platform.browserViewSetHumanPicking?.({ tabId: browserKey, picking: false }).catch(() => undefined);
    };
  }, [browserKey, platform, webElementPickPurpose]);

  // Pins and live CSS are redrawn after every page load.
  useEffect(() => {
    if (!webview) return;
    const handleLoaded = () => setPageLoadCount((count) => count + 1);
    webview.addEventListener("dom-ready", handleLoaded);
    return () => webview.removeEventListener("dom-ready", handleLoaded);
  }, [webview]);
  // Row 3139: a restored picked element asks to be re-picked against its live page. This tab answers
  // only when it is the owning tab on the same page origin, through the programmatic selector re-pick
  // (no picker UI); the same-id add event settles the dashed composer chip on the spot. Every other
  // case stays silent, and the composer's restore timeout keeps the chip's captured snapshot.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleRevalidate = (event: Event) => {
      const request = (event as CustomEvent).detail;
      if (!isWebElementContextRevalidationRequest(request)) return;
      if (!elementToolsEnabled) return;
      const tab = {
        workspaceKey: getWebElementContextWorkspaceKey(workspacePath ?? "", workspaceKey ?? workspaceIdentity),
        currentUrl: browserState.currentUrl,
      };
      void repickOnOwningPage(request, tab, () => pickWebElement("context", { selector: request.selector })).then((picked) => {
        if (!picked || picked.isCurrent?.() === false) return;
        dispatchWebElementContextAddToChat({ ...picked.payload, id: request.id }, picked.isCurrent);
      });
    };
    window.addEventListener(WEB_ELEMENT_CONTEXT_REVALIDATE_EVENT, handleRevalidate);
    return () => window.removeEventListener(WEB_ELEMENT_CONTEXT_REVALIDATE_EVENT, handleRevalidate);
  }, [browserState.currentUrl, elementToolsEnabled, pickWebElement, workspaceIdentity, workspaceKey, workspacePath]);
  const executeInPage = useCallback(
    (script: string) => (webview ? webview.executeJavaScript(script, true) : Promise.resolve(undefined)),
    [webview],
  );

  // ---- from webview synchronous chrome The state ( url/Going back/The title)----
  const syncBrowserState = useCallback((target: ElectronWebviewTag) => {
    // guest in dom-ready Previous / Navigation churn / Not in the process of reinsertion attach, The synchronization method will be thrown
    // "must be attached to the DOM", United to go safeWebviewCall to the bottom, to avoid blurring window.onerror.
    const onDetached = (error: unknown) => {
      logger.debug("[browser-use] jumping untouched webview The state is synchronized", {
        error: error instanceof Error ? error.message : String(error),
      });
    };
    const currentUrl =
      browserPreviewDisplayUrl(safeWebviewCall(() => target.getURL(), "", onDetached)) || DEFAULT_BROWSER_URL;
    const canGoBack = safeWebviewCall(() => target.canGoBack(), false, onDetached);
    const canGoForward = safeWebviewCall(() => target.canGoForward(), false, onDetached);
    const title = browserPreviewDisplayUrl(safeWebviewCall(() => target.getTitle(), "", onDetached));
    if (currentUrl !== DEFAULT_BROWSER_URL) {
      lastRestorableUrlRef.current = currentUrl;
    }
    setAddressValue(displayBrowserUrl(currentUrl));
    setBrowserState((prev) => ({
      ...prev,
      canGoBack,
      canGoForward,
      currentUrl,
      isReady: true,
      title,
    }));
    onPageMetadataChangeRef.current?.({ title: title || undefined });
    // page url Not credible: only for presentation and tab Persistence, do not engage in any execution path.
    if (currentUrl !== DEFAULT_BROWSER_URL) {
      onUrlChangeRef.current?.(currentUrl);
    }
  }, []);

  // ---- webview The incident link + did-attach Reported guestId ----
  useEffect(() => {
    if (!webview) return;

    const handleDidAttach = () => {
      // navigationHistory.restore Only for new pages that have never been uploaded guest. If we wait
      // dom-ready Reported, supposedly about:blank Submitted and only degraded URL to recharge; attach immediately after the report,
      // let main Opportunity to fully restore before the first navigation is submitted Chromium pageState.
      if (isResidencyRestore) {
        // `<webview>` Must be first src It will be created guest, The properties will be retained attach Submitted again
        // about:blank and interrupted main of history restore. guest Canceled immediately after existing bootstrap src.
        webview.removeAttribute("src");
      }
      reportBrowserGuest(isSelected);
    };

    const handleDomReady = () => {
      // Electron/Chromium It will put the main window page zoom Continued to spread guest; Only the outer layer
      // transform The time, guest innerWidth/DPR The freedom must be changed guest zoom fixed to 1,
      // The ordinary model is still available Electron Natural dissemination, avoiding initiative rewrite the web page zoom.
      if (isResponsiveMode) setGuestZoomFactor(webview, 1);
      // did-attach It is the first time for a complete history recovery dom-ready retained as Electron The version is compatible.
      reportBrowserGuest(isSelected);

      // <webview> of src Properties only enter into force on the front, followed navigation unified command form loadURL: Consumption line URL.
      const pending = pendingUrlRef.current;
      if (pending) {
        const pendingCompletion = pendingGuestNavigationCompletionRef.current;
        pendingUrlRef.current = null;
        setBrowserState((prev) => ({ ...prev, isReady: true }));
        void (async () => {
          try {
            await loadBrowserUrl(webview, pending);
          } catch (loadError: unknown) {
            const message = loadError instanceof Error ? loadError.message : String(loadError);
            if (!message.includes("ERR_ABORTED")) {
              setBrowserState((prev) => ({
                ...prev,
                errorMessage: intl.formatMessage({ id: "browser.loadFailed" }, { message }),
                isLoading: false,
              }));
            }
          } finally {
            // Write an external request pendingUrl It is not enough to reverse: failure guest I will never consume it.
            // replaced guest Arrived dom-ready and completed once loadURL Try to really take over the navigation intention.
            completePendingGuestNavigation(pendingCompletion);
          }
        })();
        return;
      }
      guestRecoveryInProgressRef.current = false;
      syncBrowserState(webview);
    };

    const handleDidStartLoading = () => {
      invalidateElementScope();
      void cancelWebElementPicking();
      setBrowserState((prev) => ({
        ...prev,
        errorMessage: null,
        loadErrorCode: null,
        isLoading: true,
      }));
    };

    const handleDidStopLoading = () => {
      guestRecoveryInProgressRef.current = false;
      setBrowserState((prev) => ({ ...prev, isLoading: false }));
      syncBrowserState(webview);
    };

    const handleNavigation = () => {
      syncBrowserState(webview);
    };

    const handleTitleUpdated = (event: ElectronWebviewTitleEvent) => {
      setBrowserState((prev) => ({ ...prev, title: browserPreviewDisplayUrl(event.title) }));
      onPageMetadataChangeRef.current?.({ title: browserPreviewDisplayUrl(event.title) || undefined });
    };

    const handleDidFailLoad = (event: ElectronWebviewDidFailLoadEvent) => {
      // Ignoring the failure and -3(ERR_ABORTED, The navigation was interrupted).
      if (!event.isMainFrame || event.errorCode === -3) return;
      logger.warn("[browser-use] The page failed", {
        errorCode: event.errorCode,
        errorDescription: event.errorDescription,
        localPreview: event.validatedURL?.startsWith("orvlet-local-preview:"),
      });
      setBrowserState((prev) => ({
        ...prev,
        currentUrl: browserPreviewDisplayUrl(event.validatedURL || "") || prev.currentUrl,
        errorMessage: intl.formatMessage(
          { id: "browser.loadFailed" },
          { message: event.errorDescription },
        ),
        loadErrorCode: event.errorCode,
        isLoading: false,
      }));
      setAddressValue(
        displayBrowserUrl(
          browserPreviewDisplayUrl(event.validatedURL || safeWebviewCall(() => webview.getURL(), "")) || DEFAULT_BROWSER_URL,
        ),
      );
      guestRecoveryInProgressRef.current = false;
    };

    const handleRenderProcessGone = (event: ElectronWebviewRenderProcessGoneEvent) => {
      const { exitCode, reason } = event.details;
      if (!isRecoverableBrowserGuestExitReason(reason)) {
        logger.warn("[browser-use] guest renderer Unusual withdrawal and not automatic recovery", {
          browserKey,
          exitCode,
          reason,
        });
        setBrowserState((prev) => ({
          ...prev,
          errorMessage: intl.formatMessage(
            { id: "browser.loadFailed" },
            { message: `renderer ${reason} (${exitCode})` },
          ),
          // renderer It is necessary to restore the whole guest, Simply re-navigation cannot be restored.
          // guestFailure Make the interface priority to display rebuilding entries, rather than the usual page loads the wrong re-test entries.
          guestFailure: { exitCode, reason },
          isLoading: false,
          isReady: false,
        }));
        // replaced guest If the failure starts again, the clear failure result has been formed; the end of the waiting, allowing the top to no longer permanently hang the request.
        completePendingGuestNavigation();
        return;
      }
      if (guestRecoveryInProgressRef.current) return;

      guestRecoveryInProgressRef.current = true;
      const recoveryUrl = lastRestorableUrlRef.current;
      void cancelWebElementPicking();

      logger.warn("[browser-use] guest renderer Unusual withdrawal, original rebuilding and recovery recently URL", {
        browserKey,
        exitCode,
        reason,
        recoveryUrl,
      });
      void (async () => {
        const detached = await detachBrowserGuestBeforeReplacement();
        if (!detached) {
          guestRecoveryInProgressRef.current = false;
          setBrowserState((prev) => ({
            ...prev,
            errorMessage: null,
            loadErrorCode: null,
            guestFailure: { exitCode, reason },
            isLoading: false,
            isReady: false,
          }));
          completePendingGuestNavigation();
          return;
        }

        pendingUrlRef.current = recoveryUrl;
        lastRequestedUrlRef.current = null;
        lastAppliedInitialUrlRef.current = null;
        lastReportedGuestRef.current = null;
        setAddressValue(displayBrowserUrl(recoveryUrl ?? DEFAULT_BROWSER_URL));
        setHasNavigated(Boolean(recoveryUrl));
        setBrowserState((prev) => ({
          ...prev,
          canGoBack: false,
          canGoForward: false,
          currentUrl: recoveryUrl ?? DEFAULT_BROWSER_URL,
          errorMessage: null,
          loadErrorCode: null,
          guestFailure: null,
          isLoading: Boolean(recoveryUrl),
          isReady: false,
        }));
        // renderer observed guest Going out, but main of render-process-gone Not to listen
        // Every time we come, we have to wait above CDP detach ACK Then increase again key; otherwise React Remove the old
        // `<webview>` will give Electron DevToolsSession Access to the analyzed structure in the road notification client.
        setWebviewGeneration((current) => current + 1);
      })();
    };

    webview.addEventListener("did-attach", handleDidAttach);
    webview.addEventListener("dom-ready", handleDomReady);
    webview.addEventListener("did-start-loading", handleDidStartLoading);
    webview.addEventListener("did-stop-loading", handleDidStopLoading);
    webview.addEventListener("did-navigate", handleNavigation);
    webview.addEventListener("did-navigate-in-page", handleNavigation);
    webview.addEventListener("page-title-updated", handleTitleUpdated);
    webview.addEventListener("did-fail-load", handleDidFailLoad);
    webview.addEventListener("render-process-gone", handleRenderProcessGone);

    return () => {
      webview.removeEventListener("did-attach", handleDidAttach);
      webview.removeEventListener("dom-ready", handleDomReady);
      webview.removeEventListener("did-start-loading", handleDidStartLoading);
      webview.removeEventListener("did-stop-loading", handleDidStopLoading);
      webview.removeEventListener("did-navigate", handleNavigation);
      webview.removeEventListener("did-navigate-in-page", handleNavigation);
      webview.removeEventListener("page-title-updated", handleTitleUpdated);
      webview.removeEventListener("did-fail-load", handleDidFailLoad);
      webview.removeEventListener("render-process-gone", handleRenderProcessGone);
    };
  }, [
    browserKey,
    cancelWebElementPicking,
    invalidateElementScope,
    completePendingGuestNavigation,
    detachBrowserGuestBeforeReplacement,
    intl,
    isResidencyRestore,
    loadBrowserUrl,
    isSelected,
    platform,
    reportBrowserGuest,
    setGuestZoomFactor,
    syncBrowserState,
    webview,
  ]);

  useEffect(() => {
    if (!webview) return;
    const wasResponsiveMode = wasResponsiveModeRef.current;
    wasResponsiveModeRef.current = shouldNormalizeGuestZoom;

    if (shouldNormalizeGuestZoom) {
      setGuestZoomFactor(webview, 1);
    } else if (wasResponsiveMode) {
      // Restore the current application only when leaving the free size zoom; Continued during the ordinary browsing Electron The original spread.
      setGuestZoomFactor(webview, desktopZoomFactor);
    }
  }, [desktopZoomFactor, shouldNormalizeGuestZoom, setGuestZoomFactor, webview]);

  useEffect(() => {
    reportBrowserGuest(isSelected);
  }, [guestAttachRetryNonce, isSelected, reportBrowserGuest]);

  useEffect(() => {
    const effectiveWorkspaceKey = workspaceKey ?? (workspaceIdentity?.trim() || workspacePath);
    if (!effectiveWorkspaceKey || !sessionId) return;
    const restoreUrl =
      browserState.currentUrl && browserState.currentUrl !== DEFAULT_BROWSER_URL
        ? browserState.currentUrl
        : (lastRestorableUrlRef.current ?? null);
    void platform
      .browserViewReportResidency?.({
        tabId: browserKey,
        workspaceKey: effectiveWorkspaceKey,
        ...(remoteSessionId ? { remoteSessionId } : {}),
        sessionId,
        selected: isSelected,
        visible: isVisible,
        currentTask: isCurrentTask,
        loading: browserState.isLoading,
        restoreUrl,
        title: browserState.title || null,
        // favicon You can’t just stay renderer tab state: residency After the missing report,
        // Heated and Cold Starting Recovered shell We must return to Earth’s symbols.
        ...(faviconUrl === undefined ? {} : { faviconUrl }),
      })
      .catch((error) => {
        logger.debug("[browser-use] Reported tab residency failed", {
          error: error instanceof Error ? error.message : String(error),
          tabId: browserKey,
        });
      });
  }, [
    browserKey,
    browserState.currentUrl,
    browserState.isLoading,
    browserState.title,
    faviconUrl,
    guestAttachedRevision,
    isCurrentTask,
    isSelected,
    isVisible,
    platform,
    remoteSessionId,
    sessionId,
    workspaceKey,
    workspaceIdentity,
    workspacePath,
  ]);

  const rebuildBrowserGuest = useCallback(
    async (
      recoveryUrl: string | null,
      trigger: "address-navigation" | "external-navigation" | "manual-retry",
    ): Promise<boolean> => {
      guestRecoveryInProgressRef.current = true;
      void cancelWebElementPicking();

      const detached = await detachBrowserGuestBeforeReplacement();
      if (!detached) {
        guestRecoveryInProgressRef.current = false;
        return false;
      }

      pendingUrlRef.current = recoveryUrl;
      lastRequestedUrlRef.current = null;
      lastAppliedInitialUrlRef.current = null;
      lastReportedGuestRef.current = null;

      logger.warn("[browser-use] Clear navigation triggers failure in reconstruction guest renderer", {
        browserKey,
        recoveryUrl,
        trigger,
      });
      setAddressValue(displayBrowserUrl(recoveryUrl ?? DEFAULT_BROWSER_URL));
      setHasNavigated(Boolean(recoveryUrl));
      setBrowserState((prev) => ({
        ...prev,
        canGoBack: false,
        canGoForward: false,
        currentUrl: recoveryUrl ?? DEFAULT_BROWSER_URL,
        errorMessage: null,
        loadErrorCode: null,
        guestFailure: null,
        isLoading: Boolean(recoveryUrl),
        isReady: false,
      }));
      setWebviewGeneration((current) => current + 1);
      return true;
    },
    [browserKey, cancelWebElementPicking, detachBrowserGuestBeforeReplacement],
  );

  // ---- The navigation ( human direct drive webview.loadURL; Untold, it is ordered dom-ready of consumption)----
  const openUrl = useCallback(
    async (input: string, source: "toolbar" | "restore" | "request" = "toolbar") => {
      // Typed text that is not an address runs a web search (specs/browser-pane-refresh-2026-10.md, row 1800).
      const nextUrl = source === "toolbar" ? (resolveAddressBarInput(input)?.url ?? null) : normalizeBrowserUrl(input);
      if (!nextUrl) {
        setBrowserState((prev) => ({
          ...prev,
          errorMessage: intl.formatMessage({ id: "browser.invalidUrl" }),
          // An illegal address is not related to the last network failure; unclean will allow the error to continue hanging on the old certificate instructions.
          loadErrorCode: null,
        }));
        return;
      }

      // External requests are only ordered to not yet guest, must wait dom-ready Really take over loadURL and then reversed;
      // The address bar/Recovery navigation has no upward consumption confirmation and no need to wait for the life cycle signal.
      const navigationTakenOver =
        source === "request" && (!webview || !browserState.isReady)
          ? waitForGuestNavigationTakeover(nextUrl)
          : null;

      // launch-failed after isReady=false, Just add the address bar URL Write in pendingUrl Not enough:
      // Failure guest Never trigger again dom-ready, Failure and line navigation will be permanent.
      if (browserState.guestFailure && (source === "toolbar" || source === "request")) {
        lastRestorableUrlRef.current = nextUrl;
        onUrlChange?.(nextUrl);
        const rebuilt = await rebuildBrowserGuest(
          nextUrl,
          source === "request" ? "external-navigation" : "address-navigation",
        );
        if (!rebuilt) completePendingGuestNavigation();
        if (navigationTakenOver) await navigationTakenOver;
        return;
      }

      // Weight: Outdoor request and restore It may be the same photo URL, continuously loadURL will trigger ERR_ABORTED(-3).
      if (
        nextUrl === lastRequestedUrlRef.current &&
        (pendingUrlRef.current === nextUrl || browserState.isLoading)
      ) {
        setAddressValue(displayBrowserUrl(nextUrl));
        setHasNavigated(true);
        if (navigationTakenOver) await navigationTakenOver;
        return;
      }

      setAddressValue(displayBrowserUrl(nextUrl));
      setHasNavigated(true);
      lastRestorableUrlRef.current = nextUrl;
      onUrlChange?.(nextUrl);
      setBrowserState((prev) => ({ ...prev, errorMessage: null, loadErrorCode: null }));
      lastRequestedUrlRef.current = nextUrl;

      if (!webview || !browserState.isReady) {
        pendingUrlRef.current = nextUrl;
        if (navigationTakenOver) await navigationTakenOver;
        return;
      }

      try {
        await loadBrowserUrl(webview, nextUrl);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("ERR_ABORTED")) return;
        setBrowserState((prev) => ({
          ...prev,
          errorMessage: intl.formatMessage({ id: "browser.loadFailed" }, { message }),
          isLoading: false,
        }));
      }
    },
    [
      browserState.guestFailure,
      browserState.isLoading,
      browserState.isReady,
      completePendingGuestNavigation,
      intl,
      onUrlChange,
      loadBrowserUrl,
      rebuildBrowserGuest,
      waitForGuestNavigationTakeover,
      webview,
    ],
  );

  // ---- Navigation to the beginning/Recovery URL (human tab The Restoration)----
  useEffect(() => {
    if (!initialUrl || initialUrl === DEFAULT_BROWSER_URL) return;
    lastRestorableUrlRef.current = initialUrl;
    if (lastAppliedInitialUrlRef.current === initialUrl) return;
    if (browserState.currentUrl === initialUrl) {
      lastAppliedInitialUrlRef.current = initialUrl;
      setHasNavigated(true);
      setAddressValue(displayBrowserUrl(initialUrl));
      return;
    }
    lastAppliedInitialUrlRef.current = initialUrl;
    void openUrl(initialUrl, "restore");
  }, [browserState.currentUrl, initialUrl, openUrl]);

  // ---- External navigation request ({id,url}): Navigation and Return ----
  useEffect(() => {
    if (!navigationRequest) return;
    if (lastHandledNavigationRequestIdRef.current === navigationRequest.id) return;
    lastHandledNavigationRequestIdRef.current = navigationRequest.id;
    void openUrl(navigationRequest.url, "request").finally(() => {
      onNavigationRequestHandled?.(navigationRequest.id);
    });
  }, [navigationRequest, onNavigationRequestHandled, openUrl]);

  // ---- tool/The navigation button ( isReady control of the door + safeWebviewCall fallback at the moment of the click detach The Competition)----
  const runWebviewAction = useCallback((action: () => void) => {
    safeWebviewCall(
      () => {
        action();
        return undefined;
      },
      undefined,
      (error) => {
        logger.debug("[browser-use] jumping untouched webview The operation", {
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  }, []);

  const handleSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void openUrl(addressValue);
    },
    [addressValue, openUrl],
  );

  const handlePickAddressSuggestion = useCallback(
    (entry: { url: string }) => {
      void openUrl(entry.url, "toolbar");
    },
    [openUrl],
  );

  // The user's own tabs feed the address-bar history; agent tabs and temporary sessions never do.
  useBrowserHistoryRecorder({
    enabled: !isAgentBrowser && !temporarySessionKind,
    url: browserState.currentUrl,
    title: browserState.title,
    settled: browserState.isReady && !browserState.isLoading,
  });

  // The visible page feeds the composer's contextual prompt suggestions (row 1906); never a
  // temporary session, and cleared when the pane is hidden or navigates.
  const pageContextWorkspaceKey = workspaceKey ?? (workspaceIdentity?.trim() || workspacePath);
  useEffect(() => {
    if (
      !pageContextWorkspaceKey ||
      temporarySessionKind ||
      !isVisible ||
      !isSelected ||
      !browserState.isReady ||
      browserState.currentUrl === DEFAULT_BROWSER_URL
    ) {
      return undefined;
    }
    return setBrowserPageContext(browserKey, {
      workspaceKey: pageContextWorkspaceKey,
      url: browserState.currentUrl,
      title: browserState.title,
    });
  }, [browserKey, browserState.currentUrl, browserState.isReady, browserState.title, isSelected, isVisible, pageContextWorkspaceKey, temporarySessionKind]);

  // Ask about a YouTube video (row 1822): the page script reads the captions; the draft goes to the composer.
  const handleAskAboutVideo = useCallback(() => {
    if (!webview || !workspacePath) return;
    void (async () => {
      let result;
      try {
        result = parseYouTubeTranscriptPayload(await webview.executeJavaScript(YOUTUBE_TRANSCRIPT_SCRIPT, true));
      } catch {
        result = parseYouTubeTranscriptPayload(null);
      }
      if (!result.ok) {
        toast(intl.formatMessage({ id: "browser.video.failed" }, { message: result.message }));
        return;
      }
      useOrvletSessionStore
        .getState()
        .requestComposerTextInsert(workspacePath, youTubeQuestionDraft(result.transcript), workspaceIdentity, undefined, "replace");
      toast(intl.formatMessage({ id: "browser.video.added" }));
    })();
  }, [intl, webview, workspaceIdentity, workspacePath]);

  const handleGoBack = useCallback(() => {
    if (!webview || !browserState.canGoBack) return;
    runWebviewAction(() => webview.goBack());
  }, [browserState.canGoBack, runWebviewAction, webview]);

  const handleGoForward = useCallback(() => {
    if (!webview || !browserState.canGoForward) return;
    runWebviewAction(() => webview.goForward());
  }, [browserState.canGoForward, runWebviewAction, webview]);

  const handleReload = useCallback(() => {
    if (!webview || !browserState.isReady) return;
    runWebviewAction(() => webview.reload());
  }, [browserState.isReady, runWebviewAction, webview]);

  // Tab menu "Reload tab" (specs/browser-use.md, Desktop polish controls): only this view's own tab reloads.
  useEffect(() => {
    const onReloadRequest = (event: Event) => {
      if ((event as CustomEvent<{ tabId?: string }>).detail?.tabId === browserKey) handleReload();
    };
    window.addEventListener(BROWSER_TAB_RELOAD_EVENT, onReloadRequest);
    return () => window.removeEventListener(BROWSER_TAB_RELOAD_EVENT, onReloadRequest);
  }, [browserKey, handleReload]);

  const handleOpenDevTools = useCallback(() => {
    if (!webview || !browserState.isReady) return;
    runWebviewAction(() => webview.openDevTools());
  }, [browserState.isReady, runWebviewAction, webview]);

  // Annotate page (specs/task-quick-actions.md §10): capture the visible page region.
  const handleAnnotatePage = useCallback(() => {
    const element = browserRegionRef.current;
    const key = workspaceKey ?? (workspaceIdentity?.trim() || workspacePath);
    if (!element || !key || !browserState.isReady) return;
    void annotateVisiblePane({
      platform,
      element,
      workspaceKey: key,
      imageName: `page-${Date.now()}.png`,
    })
      .then((result) => {
        if (result === "no-composer") toast(intl.formatMessage({ id: "taskQuickActions.annotateNoComposer" }));
        else if (result === "failed") toast(intl.formatMessage({ id: "taskQuickActions.annotateFailed" }));
      })
      .catch(() => toast(intl.formatMessage({ id: "taskQuickActions.annotateFailed" })));
  }, [browserRegionRef, browserState.isReady, intl, platform, workspaceIdentity, workspaceKey, workspacePath]);

  const handleOpenExternal = useCallback(() => {
    if (!webview || !browserState.isReady) return;
    runWebviewAction(() => {
      const currentUrl = browserPreviewDisplayUrl(webview.getURL());
      // Security boundaries: System default browser entrance is only permitted Web URL and file URL, Still forbidden about/data The internal agreement.
      if (!isDefaultBrowserOpenableUrl(currentUrl)) return;
      platform.openExternal(currentUrl);
    });
  }, [browserState.isReady, platform, runWebviewAction, webview]);

  const handleTogglePicker = useCallback(() => {
    if (!webview || !browserState.isReady) return;
    void toggleWebElementPicking().catch((error: unknown) => {
      setBrowserState((prev) => ({
        ...prev,
        errorMessage: intl.formatMessage(
          { id: "browser.elementPickerFailed" },
          { message: error instanceof Error ? error.message : String(error) },
        ),
      }));
    });
  }, [browserState.isReady, intl, toggleWebElementPicking, webview]);

  const handleTogglePictureInPicture = useCallback(() => {
    const effectiveWorkspaceKey = workspaceKey ?? (workspaceIdentity?.trim() || workspacePath);
    if (
      !platform.browserViewTogglePictureInPicture ||
      !isAgentBrowser ||
      !sessionId ||
      !effectiveWorkspaceKey ||
      !isVisible ||
      !isSelected ||
      !isCurrentTask ||
      screenshotSurfaceRequest ||
      !browserState.isReady
    ) {
      return;
    }
    void platform
      .browserViewTogglePictureInPicture({
        tabId: browserKey,
        workspaceKey: effectiveWorkspaceKey,
        ...(remoteSessionId ? { remoteSessionId } : {}),
        sessionId,
      })
      .then((result) => {
        if (result === "unavailable") {
          toast(intl.formatMessage({ id: "browser.pictureInPicture.unavailable" }), {
            variant: "warning",
          });
        }
      })
      .catch(() => {
        toast(intl.formatMessage({ id: "browser.pictureInPicture.unavailable" }), {
          variant: "warning",
        });
      });
  }, [
    browserKey,
    browserState.isReady,
    intl,
    isAgentBrowser,
    isCurrentTask,
    isSelected,
    isVisible,
    platform,
    remoteSessionId,
    screenshotSurfaceRequest,
    sessionId,
    workspaceIdentity,
    workspaceKey,
    workspacePath,
  ]);

  // What the page registered through window.orvletAnnotations (row 1815).
  const pageAnnotations = usePageAnnotationApi(webview);
  const pageComments = useBrowserPageComments({
    executeJs: executeInPage,
    pickElement: pickWebElement,
    registration: pageAnnotations.registration,
    cancelPicking: cancelWebElementPicking,
    pickPurpose: webElementPickPurpose,
    currentUrl: browserState.currentUrl,
    isReady: browserState.isReady,
    pageLoadCount,
  });
  const liveCss = useLiveCssTweaks({
    executeJs: executeInPage,
    pickElement: pickWebElement,
    cancelPicking: cancelWebElementPicking,
    pickPurpose: webElementPickPurpose,
    isReady: browserState.isReady,
    pageLoadCount,
    currentUrl: browserState.currentUrl,
    onApplyFailed: () => toast(intl.formatMessage({ id: "browser.liveCss.applyFailed" }), { variant: "warning" }),
  });
  const handleComment = useCallback(() => {
    if (!webview || !browserState.isReady) return;
    void pageComments.toggleCommenting().catch((error: unknown) => {
      logger.warn("[browser-use] commenting failed", { error: String(error) });
    });
  }, [browserState.isReady, pageComments, webview]);

  const handleToggleResponsiveMode = useCallback(() => {
    toggleResponsiveMode();
  }, [toggleResponsiveMode]);

  const handleResponsiveViewportSizeChange = updateResponsiveViewportSize;

  const handleResponsiveViewportInput = useCallback(
    (viewportSize: typeof responsiveViewportSize) => {
      notifyBrowserViewportResize();
      updateResponsiveViewportSize(viewportSize);
    },
    [notifyBrowserViewportResize, updateResponsiveViewportSize],
  );

  const faviconListenerRef = useRef<{
    node: ElectronWebviewTag;
    listener: (event: ElectronWebviewFaviconEvent) => void;
  } | null>(null);
  const handleWebviewRef = useCallback(
    (node: ElectronWebviewTag | null) => {
      const current = faviconListenerRef.current;
      if (current?.node === node) return;
      if (current) {
        current.node.removeEventListener("page-favicon-updated", current.listener);
        faviconListenerRef.current = null;
      }
      if (node) {
        const listener = (event: ElectronWebviewFaviconEvent) => {
          onPageMetadataChangeRef.current?.({
            faviconUrl: browserPreviewDisplayUrl(event.favicons[0] ?? "") || null,
          });
        };
        // favicon It can only trigger once guest The event; and so useEffect When the line is connected,
        // It may have been in webview ref Submitted and effect Execution is issued. ref The phase synchronization audition can lock the window.
        node.addEventListener("page-favicon-updated", listener);
        faviconListenerRef.current = { node, listener };
      } else if (webviewTeardownProbeRef.current.hadWebview) {
        // generation Change generation (controlled reconstruction) and paternal discharge will first go here; immediately after that if there are new nodes ref
        // The change is the change, otherwise the whole tree/Conditions of discharge. destroying due to the point of view webviewTeardownProbeRef The Note.
        webviewTeardownProbeRef.current.hadWebview = false;
        logWebviewTeardown("ref-null");
      }
      if (node) webviewTeardownProbeRef.current.hadWebview = true;
      setWebview(node);
    },
    [logWebviewTeardown],
  );

  const handleRetryGuest = useCallback(() => {
    void rebuildBrowserGuest(lastRestorableUrlRef.current, "manual-retry");
  }, [rebuildBrowserGuest]);

  // Loading failed only this navigation was rejected, guest I am still alive: back openUrl No need to rebuild guest.
  const handleRetryLoad = useCallback(() => {
    const retryUrl = lastRestorableUrlRef.current ?? browserState.currentUrl;
    if (!retryUrl) return;
    void openUrl(retryUrl, "toolbar");
  }, [browserState.currentUrl, openUrl]);

  // the addressValue After the draft is included in the empty position judgment, the user only begins to enter, not yet returned to the car,
  // It will be hidden in the empty position and naked webview. Empty position only by confirmed navigation and charging/Deciding the wrong state.
  const isEmptyBrowserState =
    !hasNavigated && !browserState.isLoading && !browserState.errorMessage;
  const shouldMountWebview =
    !deferEmptyGuest || isResidencyRestore || hasNavigated || hasInitialNavigation;
  const prevShouldMountWebviewRef = useRef(shouldMountWebview);
  useEffect(() => {
    const previous = prevShouldMountWebviewRef.current;
    prevShouldMountWebviewRef.current = shouldMountWebview;
    if (previous && !shouldMountWebview && webviewTeardownProbeRef.current.hadWebview) {
      logWebviewTeardown("should-mount-flip");
    }
  }, [logWebviewTeardown, shouldMountWebview]);

  // inactive of display:none will give Electron retain the old compositor surface, The background screens will be flat on the old surface.
  // prepare During the period flex Only for synthesis; external layer inert, pointer-events-none and aria-hidden Separate interaction with a11y.
  return (
    <div
      aria-hidden={!isVisible}
      data-browser-screenshot-webview-state={
        screenshotSurfaceRequest ? (webview ? "ready" : "missing") : undefined
      }
      className={cn(
        isVisible || shouldComposeSurface ? "flex" : "hidden",
        "h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background",
      )}
    >
      <BrowserToolbar
        addressValue={addressValue}
        browserState={browserState}
        formatMessage={intl.formatMessage}
        onAddressChange={setAddressValue}
        onGoBack={handleGoBack}
        onGoForward={handleGoForward}
        onOpenExternal={handleOpenExternal}
        onOpenDevTools={handleOpenDevTools}
        onPickElement={handleTogglePicker}
        onReload={handleReload}
        onToggleResponsiveMode={handleToggleResponsiveMode}
        onSubmit={handleSubmit}
        isElementPickerActive={isWebElementPicking}
        isResponsiveMode={isResponsiveMode}
        onAnnotatePage={canAnnotatePage(platform) ? handleAnnotatePage : undefined}
        onComment={handleComment}
        isCommentActive={pageComments.isCommenting}
        onToggleLiveCss={liveCss.toggleOpen}
        isLiveCssOpen={liveCss.open}
        menuExtras={
          <>
            <AskAboutVideoMenuItem
              url={browserState.currentUrl}
              disabled={!browserState.isReady || !workspacePath || Boolean(temporarySessionKind)}
              onAsk={handleAskAboutVideo}
            />
            {sharedProfile && webview && browserState.isReady && !browserState.isLoading ? (
              <BrowserPageExportItems webview={webview} url={browserState.currentUrl} />
            ) : null}
            <BrowserPaneMenuToggles
              workspacePath={workspacePath}
              workspaceIdentity={workspaceIdentity}
              showKeepCookies={sharedProfile}
            />
            {isAgentBrowser || temporarySessionKind ? null : (
              <BrowserLocalServersMenu
                workspacePath={workspacePath}
                workspaceIdentity={workspaceIdentity}
                onOpenUrl={(url) => void openUrl(url, "toolbar")}
              />
            )}
          </>
        }
        onPickAddressSuggestion={isAgentBrowser || temporarySessionKind ? undefined : handlePickAddressSuggestion}
        onPictureInPicture={
          platform.browserViewTogglePictureInPicture &&
          isAgentBrowser &&
          sessionId &&
          (workspaceKey ?? (workspaceIdentity?.trim() || workspacePath)) &&
          isVisible &&
          isSelected &&
          isCurrentTask &&
          !screenshotSurfaceRequest
            ? handleTogglePictureInPicture
            : undefined
        }
      />
      {!isEmptyBrowserState ? takeoverStrip : null}
      <BrowserCommentsBar state={pageComments} registration={pageAnnotations.registration} onControl={pageAnnotations.setControl} />
      {isAgentBrowser ? <BrowserCredentialFillBar tabId={browserKey} /> : null}
      {temporarySessionKind && onEndTemporarySession ? (
        <BrowserTemporarySessionBar
          kind={temporarySessionKind}
          onEnd={() => partition && onEndTemporarySession(partition)}
          onPromoteSignIns={() => void handlePromoteTemporarySignIns()}
        />
      ) : null}
      {isAgentBrowser ? (
        <BrowserAttentionSupervisionBar
          tabId={browserKey}
          workspaceKey={workspaceKey ?? (workspaceIdentity?.trim() || workspacePath)}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId}
          sessionId={sessionId}
        />
      ) : null}
      {isResponsiveMode ? (
        <BrowserViewportToolbar
          isVisible={isVisible}
          onViewportSizeChange={handleResponsiveViewportInput}
          onZoomChange={setResponsiveViewportZoom}
          viewportSize={responsiveViewportSize}
          zoom={responsiveViewportZoom}
        />
      ) : null}
      {/* A stable row: toggling the CSS panel must never remount the webview. */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-row">
      <BrowserViewportSurface
        browserRegionRef={browserRegionRef}
        browserState={browserState}
        desktopZoomFactor={desktopZoomFactor}
        isResidencyRestore={isResidencyRestore}
        formatMessage={intl.formatMessage}
        isEmptyBrowserState={isEmptyBrowserState}
        isComposed={isVisible || shouldComposeSurface}
        isResponsiveMode={effectiveIsResponsiveMode}
        isViewportEmulated={
          effectiveIsResponsiveMode && screenshotSurfaceRequest?.viewportMode !== "natural"
        }
        onRetryGuest={handleRetryGuest}
        onRetryLoad={handleRetryLoad}
        onViewportResize={notifyBrowserViewportResize}
        onViewportSizeChange={handleResponsiveViewportSizeChange}
        onWebviewRef={handleWebviewRef}
        partition={partition}
        shouldMountWebview={shouldMountWebview}
        showResizeWarning={showResizeWarning}
        webviewGeneration={webviewGeneration}
        viewportSize={effectiveViewportSize}
        viewportZoom={effectiveViewportZoom}
      />
      {liveCss.open ? <BrowserLiveCssPanel state={liveCss} onClose={() => liveCss.setOpen(false)} /> : null}
      </div>
    </div>
  );
}
