/* eslint-disable max-lines -- The IAB owner registry, ready/abort lifecycle, and guest CDP state must be kept atomic within the same state; splitting them will reintroduce scope races. */
import {
  browserVerificationRevealRequestSchema,
  BROWSER_ATTENTION_STALE_CODE,
  BROWSER_HUMAN_PICKING_PAUSED_MESSAGE,
  isBrowserAgentInputCdpMethod,
  isUserChromeBrowserId,
  isRemoteWorkspaceIdentity,
  isAttentionSensitiveBrowserCommand,
  type BrowserAttentionLease,
  type BrowserVerificationReceipt,
  type BrowserVerificationRevealRequest,
  type BrowserVerificationRevealResult,
  BROWSER_VIEWPORT_LIMITS,
  DEFAULT_AGENT_BROWSER_VIEWPORT,
  type BrowserClientMode,
  type BrowserColorScheme,
  type BrowserCommand,
  type BrowserCommandResult,
  type BrowserDialog,
  type BrowserGuestAttachRejectReason,
  type BrowserGuestAttachResult,
  type BrowserRecordingAction,
  type BrowserRecordingJob,
  type BrowserRecordingOptions,
  type BrowserResponseMeta,
  type BrowserTabSummary,
  type BrowserUserTabInfo,
  type BrowserViewCloseTabRequest,
  type BrowserViewportSize,
  type BrowserViewResidencyReportPayload,
  type BrowserViewResidencyTransitionPayload,
  type BrowserViewRestoredTabShell,
  type BrowserPictureInPictureRequest,
} from "@orvlet/shared";
import { webContents, type WebFrameMain } from "electron";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { redactBrowserUrlForLog, redactBrowserUrlListForLog } from "./browserUrlLogRedaction.js";
import { purgeTaskRecordings, type ForgettableRecording } from "./browserRecordingLifetime.js";
import {
  BrowserVerificationAuthority,
  type BrowserVerificationResourceScope,
} from "./browserVerificationAuthority.js";
import { executeBrowserCommandOnView, type ControlledView } from "./browserCommandExecutor.js";
import { checkBrowserAccountAction, type BrowserAccountActionContext } from "./browserAccountActionGate.js";
import {
  browserAttentionDocumentId,
  checkBrowserAttentionAtActuation,
  type BrowserAttentionDocumentFact,
  type BrowserAttentionObserver,
  type BrowserAttentionTabScope,
} from "./browserAttentionActuation.js";
import {
  classifyIabPlaywrightLocatorAccountAction,
  executeIabPlaywrightLocator,
} from "./browserPlaywrightLocatorExecutor.js";
import { decodeBrowserLocalPreviewSourceUrl } from "../browser-local-preview/preview.js";
import { isAllowedEmbeddedBrowserUrl, resolveEmbeddedBrowserNavigationUrl } from "../embeddedBrowserNavigationPolicy.js";
import { normalizePlaywrightTimeout } from "./browserPlaywrightTimeout.js";
import type {
  BrowserScreenshotSurfaceCoordinator,
  BrowserScreenshotSurfaceLease,
} from "./browserScreenshotSurfaceCoordinator.js";
import {
  containsLocalPreviewHistory,
  isLocalRecoveryUrl,
  containsLocalPreviewOrigin,
  type BrowserTabRecoveryStore,
  type BrowserTabShellRecord,
} from "./browserTabRecoveryStore.js";
import {
  BrowserTabResidencyCoordinator,
  type BrowserTabResidencyRecord,
} from "./browserTabResidencyCoordinator.js";
import {
  startBrowserScreenshotTransparentWindowBootstrap,
  TRANSPARENT_WINDOW_PRESENTATION_GRACE_MS,
  type BrowserWindowForTransparentBootstrap,
  type TransparentWindowBootstrap,
} from "./browserTransparentWindowBootstrap.js";
import { recordBrowserVideo, type BrowserWebmRecorderFactory } from "./browserVideoRecorder.js";
import {
  BrowserCredentialFillController,
  CLEAR_PASSWORD_FIELDS_SOURCE,
  FILL_CREDENTIAL_FIELD_SOURCE,
  RESOLVE_CREDENTIAL_FIELD_SOURCE,
  agentScriptReach,
  allowedWhileObservationPaused,
  browserAccessPausedResult,
  redactWhilePaused,
  type CredentialFillPagePort,
  type CredentialFillPresenter,
  type CredentialTargetDescription,
} from "./browserCredentialFill.js";
import type { BrowserCredentialFillOwner } from "./browserCredentialFillProtectionV153Row1376.js";
import {
  BrowserPageLogStore,
  readBrowserPageLogs,
  readConsoleMessageEvent,
} from "./browserPageLogs.js";
import type { BrowserPictureInPictureSource } from "./browserPictureInPicture.js";
import { BrowserGuestFocusEmulationController, isGuestVisibleToUser } from "./browserFocusEmulation.js";

interface GuestWebContents {
  readonly id: number;
  readonly hostWebContents?: { getZoomFactor(): number } | null;
  readonly mainFrame: WebFrameMain;
  getType(): string;
  getZoomFactor(): number;
  setZoomFactor(factor: number): void;
  isDestroyed(): boolean;
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  /** Whether the guest is still loading a document (Electron WebContents; absent in some tests). */
  isLoading?(): boolean;
  reload(): void;
  stop(): void;
  capturePage(): Promise<{ toPNG(): Buffer }>;
  executeJavaScript(script: string, userGesture?: boolean): Promise<unknown>;
  navigationHistory: {
    canGoBack(): boolean;
    canGoForward(): boolean;
    goBack(): void;
    goForward(): void;
    getAllEntries(): Array<{ url: string; title?: string; pageState?: string }>;
    getActiveIndex(): number;
    restore(options: {
      entries: Array<{ url: string; title?: string; pageState?: string }>;
      index: number;
    }): Promise<void>;
  };
  close(options?: { waitForBeforeUnload?: boolean }): void;
  isCurrentlyAudible?(): boolean;
  isBeingCaptured?(): boolean;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
  debugger: {
    isAttached(): boolean;
    attach(protocolVersion?: string): void;
    detach(): void;
    sendCommand(method: string, params?: unknown, sessionId?: string): Promise<unknown>;
    on(event: "message", listener: (event: unknown, method: string, params: unknown) => void): void;
    removeListener(
      event: "message",
      listener: (event: unknown, method: string, params: unknown) => void,
    ): void;
  };
  once(event: "destroyed", listener: () => void): void;
  session?: {
    on(
      event: "will-download",
      listener: (event: unknown, item: GuestDownloadItem, contents: GuestWebContents) => void,
    ): void;
    removeListener(
      event: "will-download",
      listener: (event: unknown, item: GuestDownloadItem, contents: GuestWebContents) => void,
    ): void;
  };
}

interface GuestDownloadItem {
  getSavePath(): string;
  once(event: "done", listener: (event: unknown, state: string) => void): void;
}

export interface BrowserGuestExecutionContext {
  requestId: string;
  browserId: string;
  browserGeneration: number;
  windowId: number;
  workspaceKey: string;
  /** Canonical workspace identity when the caller knows it (attention binding, row 1531). */
  workspaceIdentity?: string;
  sessionId: string;
  turnId?: string;
  remoteSessionId?: string;
  clientMode: BrowserClientMode;
  /** A held account step the user allowed (specs/browser-account-actions-v153-row-1374.md). */
  accountActionApproval?: { challengeId: string };
  /**
   * The validated attention lease of an enrolled supervised session (specs/browser-use.md,
   * "Attention supervision (row 1531)"); set by the Local Host owner, rechecked at actuation.
   */
  attentionLease?: BrowserAttentionLease;
}

interface InternalExecutionContext extends BrowserGuestExecutionContext {
  legacy?: boolean;
}

const browserScopeDiagnosticSalt =
  process.env.ORVLET_BROWSER_SCOPE_DIAGNOSTIC_KEY ?? randomBytes(32);

function browserScopeFingerprint(value: string | number | undefined): string | null {
  if (value === undefined) return null;
  return createHmac("sha256", browserScopeDiagnosticSalt)
    .update(String(value))
    .digest("hex")
    .slice(0, 16);
}

function browserScopeSnapshot(context: InternalExecutionContext) {
  return {
    browser: browserScopeFingerprint(context.browserId),
    generation: context.browserGeneration,
    window: browserScopeFingerprint(context.windowId),
    workspace: browserScopeFingerprint(context.workspaceKey),
    remoteSession: browserScopeFingerprint(context.remoteSessionId),
    session: browserScopeFingerprint(context.sessionId),
    clientMode: context.clientMode,
    legacy: context.legacy === true,
  };
}

type TabLifecycle = "active" | "deliverable" | "handoff" | "closed";
type GuestBindingLifecycle = "detached" | "attached" | "detaching" | "destroyed";
type GuestRecoveryReason = BrowserGuestAttachRejectReason | "guest-destroyed" | "attach-timeout";

const TAB_CONTEXT_RECOVERY_HINT =
  "This is pre-action stale-binding recovery, not post-action popup observation. " +
  "Keep the existing browser binding; call browser.tabs.list(), then browser.tabs.get(info.id). " +
  "If the controlled list is empty, inspect browser.user.openTabs() and use browser.user.claimTab(info) " +
  "before creating a new tab.";

interface ManagedTab {
  tabId: string;
  owner: InternalExecutionContext;
  guest?: GuestWebContents;
  /** Guest replacement generation; commands dispatched to a previous generation are rejected as stale guest. */
  guestGeneration: number;
  /** Ephemeral native document/run stamps used only to revoke reveal capabilities. */
  verificationDocumentGeneration?: number;
  verificationCapabilityGeneration?: number;
  verificationTurnId?: string;
  /** Once the guest is successfully attached; differentiates the first wait of the newly created tab from self-healing of the already attached tab. */
  hasAttachedGuest: boolean;
  attachFailure?: GuestRecoveryReason;
  rebindRequested: boolean;
  cdpAttached: boolean;
  /** guest native CDP lifecycle; DOM must be detached before destruction. */
  guestLifecycle: GuestBindingLifecycle;
  /** Number of pending debugger.sendCommand calls; teardown waits for them to reach zero or times out. */
  pendingCdpCommands: number;
  /** Command-flow idle-release timer; cleaned up in detachGuest after each CDP command completes. */
  guestCdpIdleTimer?: ReturnType<typeof setTimeout>;
  /** In-flight re-attach session restore; business commands must await its completion before being sent (hard barrier). */
  guestCdpRestoreFlight?: Promise<void>;
  /** Critical section for the currently held viewport; on CDP reconnect it resets directly, so it cannot re-enter while waiting on itself. */
  insideViewportMutation?: boolean;
  /** Only one in-flight teardown replacement is allowed per guest; duplicate ACKs share the result. */
  guestTeardownFlight?: Promise<boolean>;
  lifecycle: TabLifecycle;
  origin: "agent" | "user";
  /** An agent claimed this user tab (claimTab) and has not released it. */
  claimedByAgent?: boolean;
  /**
   * The guest runs in a temporary signed-out session (specs/browser-use.md, "Temporary signed-out
   * sessions"). Set once at attach and never cleared: the tab keeps its partition for life, so its
   * shell and page state are never persisted for recovery.
   */
  temporarySession?: boolean;
  /** A popup of a tab the user did not control: never a user-controlled tab (specs/browser-use.md). */
  openedByAgent?: boolean;
  /** A human IAB tab's first operation in the window/workspace can find the session. */
  claimable: boolean;
  /** finalize/closeSession for a claimed user tab returns to the User tab instead of also closing it like an agent tab. */
  userOwner?: InternalExecutionContext;
  active: boolean;
  /** The pane shows this tab selected and visible (renderer residency report); attention fact. */
  visibleToUser?: boolean;
  /** True while the user is actively picking or annotating an element in this tab (row 3292). */
  humanPickingActive?: boolean;
  /** Reference-counted `Emulation.setFocusEmulationEnabled` controller for hidden guests (row 3292). */
  focusEmulation?: BrowserGuestFocusEmulationController;
  /** CSS viewport set up for a single Agent/UI tab; when undefined, it follows the host's natural size. */
  viewportOverride?: BrowserViewportSize;
  /**
   * User-chosen prefers-color-scheme emulation (specs/project-environments.md, "Color scheme").
   * Emulation belongs to the CDP session, so it is replayed on CDP re-attach and on a new guest.
   */
  colorScheme?: BrowserColorScheme;
  /** Serializes user choices so failure rollback cannot overwrite a later accepted choice. */
  colorSchemeMutation?: Promise<void>;
  /** Desktop page zoom is used to correct guest native raster; it does not change the CSS viewport. */
  desktopZoomFactor?: number;
  /** Scale factor successfully delivered to Chromium; not the target scale factor when input has not yet entered the viewport queue. */
  appliedViewportScale?: number;
  /** A pane hidden at 0×0 is only used for background purposes; it must be removed once the foreground is visible again. */
  backgroundViewportFallback?: BrowserViewportSize;
  /** The sequence transient clear with manifest set/reset, guaranteed the last user/Agent Set up the victory. */
  viewportMutation?: Promise<void>;
  downloadCleanup?: () => void;
  activityCleanup?: () => void;
  /**
   * Cancelled debugger of "message" to listen. guest The next generation of old guards should not keep hanging: it must check out every event
   * then rely on current.guest !== guest It’s just a waste, it’s a waste, but it’s just the waste JS and cleaning, native on the side
   * CDP The route is dependent debugger.detach() It was really cut off.
   */
  cdpMessageCleanup?: () => void;
  /** Console and network recorder for the agent (specs/browser-use.md); lives as long as the tab. */
  pageLogs?: BrowserPageLogStore;
  /**
   * Origins where agent-supplied script ran in this tab, for its whole life ("*" when the origin is
   * unknown, such as a frame locator). A credential fill on one of them is refused (row 1376).
   */
  agentScriptOrigins?: Set<string>;
  /** Removes this guest generation's console and CDP Network listeners. */
  pageLogCleanup?: () => void;
  /**
   * Cancelled render-process-gone Hearing is responsible guest renderer being killed, WebContents The remaining
   * Open the window CDP — this is the only thing to avoid api::Debugger
   * time for hidden analysis.
   */
  crashGuardCleanup?: () => void;
  loading: boolean;
  mediaActive: boolean;
  cachedUrl: string;
  cachedTitle: string;
  cachedFaviconUrl: string | null;
  openedAt: number;
  restoredFromStore?: boolean;
  /**
   * An agent tab recreated from the recovery store after a restart: its stored browser identity
   * belongs to a previous process. The first in-app command of the same task session in the same
   * window and workspace adopts it (specs/browser-use.md, "Attention supervision (row 1531)").
   */
  awaitingAgentAdoption?: true;
}

interface PendingWaiter {
  resolve: (guest: GuestWebContents | null) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface RunningRequest {
  context: InternalExecutionContext;
  controller: AbortController;
  dispatched: boolean;
  tabId?: string;
}

interface InFlightScreenshot {
  execution: Promise<BrowserCommandResult>;
  requestId: string;
  startedAt: number;
}

interface BrowserRecordingEntry {
  id: string;
  context: InternalExecutionContext;
  tabId: string;
  controller: AbortController;
  status: BrowserRecordingJob["status"];
  phase: BrowserRecordingJob["phase"];
  progress: number;
  startedAt: number;
  updatedAt: number;
  artifact?: BrowserRecordingJob["artifact"];
  error?: string;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

interface DownloadRecord {
  tabId: string;
  path: string | null;
  state: "pending" | "completed" | "cancelled" | "interrupted";
}

interface DownloadWaiter {
  resolve: (downloadId: string | null) => void;
  timer: ReturnType<typeof setTimeout>;
  signal: AbortSignal;
  onAbort: () => void;
}

const DEFAULT_ATTACH_TIMEOUT_MS = 10_000;
// Transparent presentation All in time capture The hard upper limit; normal should be hundreds of ms ended inside.
const HIDDEN_WINDOW_CAPTURE_DEADLINE_MS = 5_000;
// The individual tab on"We have left waiting but the bottom CDP capture Not yet calculated"The hard limit. CDP No single request
// cancel API, Repeat will be Chromium The internal remains pending command; compositor During unavailable
// No upper limits will be unlimited overlap (they will be empty at the same time when they are recovered, but pendingCdpCommands Not to zero,
// detach Going beyond the time path. - After the upper limit tab Screenshots fail rapidly and calls for re-start tab, previous capture
// The real set-up is automatically recycled.
const MAX_ABANDONED_SCREENSHOT_CAPTURES = 3;
/** teardown Waiting CDP The command of the way is the upper limit; over time will still try native detach. */
const DEFAULT_GUEST_CDP_TEARDOWN_TIMEOUT_MS = 1_000;
// CDP Command flow free release curve value: cover the test collapse window ( turn Internal command gap 0.4~9s)At the same time,
// Not to interrupt agent Intensive operating flow (command intervals are usually much smaller than that value).
const DEFAULT_GUEST_CDP_IDLE_RELEASE_MS = 1_500;
// Attention supervision (row 1531): how long a leased step's own navigation may take to start
// and to settle before Main re-states the document (bounded; never page-controlled).
const ATTENTION_NAVIGATION_GRACE_MS = 200;
const ATTENTION_NAVIGATION_SETTLE_MS = 8_000;
const RECORDING_RESULT_TTL_MS = 60 * 60 * 1_000;
/** Tab ids of popups from tabs the user does not control carry their mark (specs/browser-use.md). */
export const AGENT_POPUP_TAB_PREFIX = "browser:agent-popup:";
const DEFAULT_BACKGROUND_BROWSER_VIEWPORT: BrowserViewportSize = {
  width: 800,
  height: 600,
};

type BrowserTabRecoveryStorePort = Pick<
  BrowserTabRecoveryStore,
  "upsert" | "upsertPageState" | "getPageState" | "removePageState" | "remove" | "listShells"
> &
  Partial<Pick<BrowserTabRecoveryStore, "whenIdle">>;

interface BrowserGuestManagerResidencyOptions {
  tabLimit?: number;
  suspendAckTimeoutMs?: number;
  now?: () => number;
  recoveryStore?: BrowserTabRecoveryStorePort;
  /**
   * Temporary signed-out sessions (specs/browser-use.md, "Temporary signed-out sessions"): Main
   * reports whether a guest's Electron session belongs to one. Such tabs are never persisted for
   * recovery, so an abrupt restart starts fresh instead of resurrecting their URLs.
   */
  isTemporaryGuestSession?: (session: object) => boolean;
  isSharedGuestSession?: (session: object) => boolean;
  /**
   * Which tabs may leave a recovery record (shell and page state). Absent means every
   * non-temporary tab; Main limits it to agent tabs of supervised sessions (specs/browser-use.md,
   * "Attention supervision (row 1531)"). False skips the write and never removes a record.
   */
  shouldPersistForRecovery?: (tab: {
    tabId: string;
    origin: "agent" | "user";
    owner: { windowId: number; workspaceKey: string; remoteSessionId?: string; sessionId: string };
  }) => boolean;
  onSuspendTabRequested?(payload: BrowserViewResidencyTransitionPayload): void;
  onRestoreTabRequested?(payload: BrowserViewResidencyTransitionPayload): void;
  onResidencyChanged?(payload: BrowserViewResidencyTransitionPayload): void;
  onRecoveryOrphanCloseRequested?(payload: { tabId: string; reason: "recovery-orphan" }): void;
  warn?(message: string): void;
  recording?: {
    tempRoot?: string;
    createRecorder?: BrowserWebmRecorderFactory;
    now?: () => number;
  };
}
function normalizeDesktopZoomMetricsScale(desktopZoomFactor: number | undefined): number {
  return Number.isFinite(desktopZoomFactor) && (desktopZoomFactor ?? 1) > 1
    ? (desktopZoomFactor ?? 1)
    : 1;
}

/** CDP Emulation.setEmulatedMedia parameters; an empty value clears the override. */
export function buildColorSchemeMediaParams(scheme: BrowserColorScheme | null): {
  features: Array<{ name: "prefers-color-scheme"; value: string }>;
} {
  return { features: [{ name: "prefers-color-scheme", value: scheme ?? "" }] };
}

function buildViewportMetricsOverride(
  viewport: BrowserViewportSize,
  desktopZoomFactor?: number,
): Record<string, unknown> {
  const metricsScale = normalizeDesktopZoomMetricsScale(desktopZoomFactor);
  return {
    width: viewport.width,
    height: viewport.height,
    // CDP Supposedly, it will give DPR=1 Page indicator at the same time visible size, Retina Only allocated
    // 1x native surface, Although DOM bounds The web page is only covered frame The upper left corner. visible surface
    // must continue by Electron <webview> The actual bounds and management, CDP Only responsible CSS viewport with screenshots DPR.
    deviceScaleFactor: 1,
    mobile: false,
    dontSetVisibleSize: true,
    // Desktop page zoom > 1 The time, Electron of guest target The picture itself is only
    // frame of 1 / zoom The content, the external CSS transform Unable to comply native raster. CDP scale
    // It is only possible to meet in the upgrading file correction; the reduction keeps default 1, Avoid re-reduction of the content.
    ...(metricsScale > 1 ? { scale: metricsScale } : {}),
  };
}

/** Session id of a user tab opened before the task exists (the renderer's draft owner). */
const DRAFT_SESSION_ID = "unscoped";

function scopeKey(context: InternalExecutionContext): string {
  if (context.legacy) return "legacy";
  return [
    context.browserId,
    String(context.browserGeneration),
    String(context.windowId),
    context.workspaceKey,
    context.remoteSessionId ?? "",
    context.sessionId,
    context.clientMode,
  ].join("\u0000");
}

function sameScope(left: InternalExecutionContext, right: InternalExecutionContext): boolean {
  return (left.legacy === true && right.legacy === true) || scopeKey(left) === scopeKey(right);
}

function normalizeLegacyContext(defaultKey: string): InternalExecutionContext {
  return {
    requestId: `legacy:${randomUUID()}`,
    browserId: "legacy-iab",
    browserGeneration: 0,
    windowId: 0,
    workspaceKey: defaultKey,
    sessionId: defaultKey,
    clientMode: "desktop-continuous",
    legacy: true,
  };
}

function suspendAckKey(tabId: string, generation: number): string {
  return `${tabId}\u0000${generation}`;
}

// The signed origin expires with the Main process. Its decoded address grants no access.
function recoveryAddress(value: string | null): string | null {
  if (!value) return null;
  const decoded = /^orvlet-local-preview:/iu.test(value) ? decodeBrowserLocalPreviewSourceUrl(value) : value;
  return containsLocalPreviewOrigin(decoded) ? null : decoded;
}

function toRestoredShell(
  record: BrowserTabShellRecord,
  owner: InternalExecutionContext,
): BrowserViewRestoredTabShell {
  return {
    tabId: record.tabId,
    workspaceKey: record.workspaceKey,
    ...(record.remoteSessionId ? { remoteSessionId: record.remoteSessionId } : {}),
    sessionId: record.sessionId,
    browserId: owner.browserId,
    browserGeneration: owner.browserGeneration,
    origin: record.origin,
    restoreUrl: recoveryAddress(record.restoreUrl),
    title: recoveryAddress(record.title),
    faviconUrl: recoveryAddress(record.faviconUrl),
    openedAt: record.openedAt,
    lastSelectedAt: record.lastSelectedAt,
  };
}

/** The owner and approval of a command for the account-step check (one tab of one task). */
function accountActionContextOf(
  context: InternalExecutionContext,
  tab: ManagedTab,
  command: BrowserCommand,
): BrowserAccountActionContext {
  return {
    scope: {
      sessionId: context.sessionId,
      browserId: context.browserId,
      browserGeneration: context.browserGeneration,
      tabId: tab.tabId,
    },
    ...(context.accountActionApproval ? { approval: context.accountActionApproval } : {}),
    command,
  };
}

function isSideEffecting(command: BrowserCommand): boolean {
  if (command.method === "playwright" && command.action.name === "locator") {
    return [
      "click",
      "dblclick",
      "downloadMedia",
      "fill",
      "press",
      "selectOption",
      "setChecked",
    ].includes(command.action.operation);
  }
  if (command.method === "playwright" && command.action.name === "evaluate") return true;
  return [
    "navigate",
    "back",
    "forward",
    "reload",
    "click",
    "fill",
    "type",
    "press",
    "cuaKeypress",
    "scroll",
    "cuaScroll",
    "domCuaScroll",
    "hover",
    "select",
    "check",
    "drag",
    "cuaDrag",
    "recordingStart",
    "recordingCancel",
    "handleDialog",
    "close",
    "evaluate",
    "finalize",
    "finalizeTabs",
    "claimTab",
    "activateTab",
    "markDeliverable",
    "markHandoff",
    "newTab",
  ].includes(command.method);
}

/**
 * IAB guest registry. Production routes are strictly BrowserGuestExecutionContext the isolation; string Entrance is only reserved
 * previous renderer/The single test is compatible and cannot be used by new callers.
 */
function safeNumber(read: () => number | undefined): number | undefined {
  try {
    const value = read();
    return typeof value === "number" ? value : undefined;
  } catch {
    // guest Visit when destroyed id It’s going to go wrong; the resource manager just has to jump over it tab.
    return undefined;
  }
}

export class BrowserGuestManager {
  private readonly tabs = new Map<string, ManagedTab>();

  /** Resource Manager: the browser that is still alive guest webContents id, To use it renderer Returning to the built-in plugins browser-use */
  listGuestWebContentsIds(): number[] {
    const ids: number[] = [];
    for (const tab of this.tabs.values()) {
      if (tab.lifecycle === "closed" || !tab.guest) continue;
      const id = safeNumber(() => tab.guest?.id);
      if (id !== undefined) ids.push(id);
    }
    return ids;
  }
  /** close Only retained opaque id tombstone, Refusing to be late renderer attach, not retained owner/guest. */
  private readonly closedTabIds = new Set<string>();
  private readonly activeTabByScope = new Map<string, string>();
  private readonly defaultTabByScope = new Map<string, string>();
  private readonly waiters = new Map<string, PendingWaiter[]>();
  private readonly pendingDialogs = new Map<string, BrowserDialog>();
  private readonly runningRequests = new Map<string, RunningRequest>();
  /**
   * CDP Page.captureScreenshot lacks a per-request cancellation API; even after external timeouts or aborts,
   * Chromium may continue executing the command. We release the in-flight barrier immediately upon timeout or abort
   * so the tab can process new captures without waiting. To prevent stale resolutions from corrupting subsequent
   * requests, each screenshot tracking entry is identity-keyed so delayed results are discarded cleanly.
   * Abandoned captures are tracked and capped by MAX_ABANDONED_SCREENSHOT_CAPTURES to prevent resource leaks.
   */
  private readonly inFlightScreenshots = new Map<string, InFlightScreenshot>();
  /** see MAX_ABANDONED_SCREENSHOT_CAPTURES; key for tabId. */
  private readonly abandonedScreenshotCaptures = new Map<string, number>();
  private readonly recordings = new Map<string, BrowserRecordingEntry>();
  /** Residency follows owned work until actual settlement, even after callers cancel. */
  private readonly captureWork = new Map<string, Set<symbol>>();
  private readonly unsubscribeCaptureActivity?: () => void;
  /** Temporary native PiP keeps the exact attached guest resident for the lifetime of its window. */
  private readonly pictureInPictureLeases = new Map<string, Set<string>>();
  private readonly downloads = new Map<string, DownloadRecord>();
  private readonly queuedDownloads = new Map<string, string[]>();
  private readonly downloadWaiters = new Map<string, DownloadWaiter[]>();
  private readonly sessionNames = new Map<string, string>();
  private readonly verificationAuthority = new BrowserVerificationAuthority();
  private readonly visibilityByScope = new Map<string, boolean>();
  private readonly naturalViewportByWindow = new Map<number, BrowserViewportSize>();
  private readonly residencyCoordinator: BrowserTabResidencyCoordinator;
  private readonly suspendAckWaiters = new Map<string, () => void>();
  private readonly suspendFlights = new Map<string, Promise<void>>();
  private readonly restoreFlights = new Map<string, Promise<GuestWebContents | null>>();
  /** guest After being destroyed, replacing guest You must first complete the original page to recover and then receive the new browser the order. */
  private readonly guestRecoveryFlights = new Map<string, Promise<GuestWebContents | null>>();
  /** the same tab of attach/rebind Only one allowed flight, Avoid and order each of them to rebuild webview. */
  private readonly guestAttachFlights = new Map<string, Promise<GuestWebContents | null>>();
  private readonly restoredTabClaims = new Map<string, number>();
  /** Human-mediated password fills and the per-tab observation pause after one (row 1376). */
  private readonly credentialFill = new BrowserCredentialFillController();
  /** Stable keys for guest Electron sessions: tabs with one key share the site's storage. */
  private readonly credentialProfileKeys = new WeakMap<object, string>();

  constructor(
    private readonly log?: (msg: string) => void,
    private readonly attachTimeoutMs: number = DEFAULT_ATTACH_TIMEOUT_MS,
    private readonly onCloseTabRequested?: (
      tabId: string,
      owner?: BrowserGuestExecutionContext,
    ) => void,
    private readonly onOpenTabRequested?: (
      tabId: string,
      owner: BrowserGuestExecutionContext,
    ) => void,
    private readonly onVisibilityChanged?: (
      visible: boolean,
      owner: BrowserGuestExecutionContext,
      tabId?: string,
      intent?: "agent" | "human-reveal",
      verificationId?: string,
    ) => void,
    private readonly onViewportChanged?: (
      viewport: BrowserViewportSize | null,
      owner: BrowserGuestExecutionContext,
      tabId: string,
    ) => void,
    // The seventh has been screenshot CSS Pixel unified use; new door dependency can only be added, avoiding breaking the existing main/test to call.
    private readonly resizeScreenshotToCssPixels?: ControlledView["resizeScreenshotToCssPixels"],
    private readonly screenshotSurfaceCoordinator?: BrowserScreenshotSurfaceCoordinator,
    private readonly residencyOptions: BrowserGuestManagerResidencyOptions = {},
    // Transparency of hidden window screens presentation Dependency owner BrowserWindow; Testing injection replacement, production by
    // index.ts to take BrowserWindow.fromId. When not injected, the ability is completely banned, and the behavior is consistent with the old version.
    private readonly resolveOwnerWindow?: (
      windowId: number,
    ) => BrowserWindowForTransparentBootstrap | null,
    // CDP How long will it be released after the release? detach). guest renderer being
    // Chromium Kill and render-process-gone not delivered main The time, destroyed Directly + CDP attached that is
    // main process UAF; turn The Internal Command ( 0.4~9s)It is the test collapse window, command level idle Release is shortened.
    private readonly cdpIdleReleaseMs: number = DEFAULT_GUEST_CDP_IDLE_RELEASE_MS,
    // Attention supervision (row 1531): trusted tab/document facts for the Local Host owner.
    private readonly attentionObserver?: BrowserAttentionObserver,
  ) {
    this.residencyCoordinator = new BrowserTabResidencyCoordinator({
      tabLimit: residencyOptions.tabLimit,
      now: residencyOptions.now,
      onEvict: (record) => this.closeTabForLimit(record),
    });
    this.unsubscribeCaptureActivity = screenshotSurfaceCoordinator?.subscribeCaptureActivity?.(({ windowId, payload, drained }) => {
      const tab = this.tabs.get(payload.tabId);
      if (!tab || tab.lifecycle === "closed" || tab.owner.windowId !== windowId ||
          tab.owner.workspaceKey !== payload.workspaceKey || tab.owner.sessionId !== payload.sessionId ||
          (tab.owner.remoteSessionId ?? "") !== (payload.remoteSessionId ?? "") ||
          tab.owner.browserId !== payload.browserId || tab.owner.browserGeneration !== payload.browserGeneration ||
          tab.guest?.id !== payload.webContentsId) return;
      const release = this.holdCaptureWork(tab);
      void drained.then(release, () => {
        this.log?.("[browser-use] capture activity drain failed; residency retained");
      });
    });
  }

  private logScopeDiagnostic(event: string, details: Record<string, unknown>): void {
    if (process.env.ORVLET_BROWSER_SCOPE_DIAGNOSTICS !== "1") return;
    this.log?.(`[browser-scope-diagnostic] ${event} ${JSON.stringify(details)}`);
  }

  attachGuest(
    tabId: string,
    webContentsId: number,
    options?: {
      active?: boolean;
      windowId?: number;
      workspaceKey?: string;
      remoteSessionId?: string;
      sessionId?: string;
      residencyGeneration?: number;
    },
  ): BrowserGuestAttachResult {
    let tab = this.tabs.get(tabId);
    const guest = webContents.fromId(webContentsId) as GuestWebContents | undefined;
    const reportResult = (result: BrowserGuestAttachResult): BrowserGuestAttachResult => {
      this.logScopeDiagnostic("guest-attach-result", {
        tab: browserScopeFingerprint(tabId),
        guest: browserScopeFingerprint(webContentsId),
        result: result.ok ? "attached" : "rejected",
        ...(!result.ok ? { reason: result.reason } : {}),
        ...(tab
          ? {
              origin: tab.origin,
              claimable: tab.claimable,
              lifecycle: tab.lifecycle,
              owner: browserScopeSnapshot(tab.owner),
            }
          : { managerTab: false }),
      });
      return result;
    };
    this.logScopeDiagnostic("guest-attach-request", {
      tab: browserScopeFingerprint(tabId),
      guest: browserScopeFingerprint(webContentsId),
      active: options?.active === true,
      incoming: {
        window: browserScopeFingerprint(options?.windowId),
        workspace: browserScopeFingerprint(options?.workspaceKey),
        remoteSession: browserScopeFingerprint(options?.remoteSessionId),
        session: browserScopeFingerprint(options?.sessionId),
        hasWorkspace: Boolean(options?.workspaceKey),
        hasRemoteSession: Boolean(options?.remoteSessionId),
        hasSession: Boolean(options?.sessionId?.trim()),
      },
      ...(tab ? { existing: { origin: tab.origin, owner: browserScopeSnapshot(tab.owner) } } : {}),
    });
    if (!guest || guest.isDestroyed()) {
      const recoveryRequested =
        tab && tab.lifecycle !== "closed"
          ? this.requestGuestRebind(tab, guest ? "destroyed" : "not-found")
          : false;
      this.log?.(
        `[browser-use] attachGuest skip tabId=${tabId} id=${webContentsId} reason=${guest ? "destroyed" : "not-found"}`,
      );
      return reportResult({
        ok: false,
        reason: guest ? "destroyed" : "not-found",
        recoveryRequested,
      });
    }
    if (guest.getType() !== "webview") {
      // fromId Acceptance in the process WebContents id; if renderer Wrong to the owner window id, followed
      // CDP/Runtime Entrance will operate directly Orvlet composer. IAB Only permits the real <webview> guest fail closed.
      this.log?.(
        `[browser-use] attachGuest rejected tabId=${tabId} id=${webContentsId} reason=not-webview type=${guest.getType()}`,
      );
      return reportResult({ ok: false, reason: "not-webview", recoveryRequested: false });
    }

    if (this.closedTabIds.has(tabId)) {
      this.log?.(`[browser-use] attachGuest rejected tabId=${tabId} reason=closed`);
      return reportResult({ ok: false, reason: "closed", recoveryRequested: false });
    }
    // Compatible with old renderer: not experienced create request of key Only entering legacy scope.
    if (!tab) {
      const owner = options?.workspaceKey
        ? {
            requestId: `unclaimed:${randomUUID()}`,
            browserId: "unclaimed-iab",
            browserGeneration: 0,
            windowId: options.windowId ?? 0,
            workspaceKey: options.workspaceKey,
            // human tab It was only by workspace Registered as a whole unclaimed, Any new dialogue can be
            // from user.openTabs() Take and take over. ownerTaskId Now with attach Cold and old renderer
            // not communicated sessionId The time to keep unrecognized guard, rather to hide or not to go through dialogue.
            sessionId: options.sessionId?.trim() || DRAFT_SESSION_ID,
            ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
            clientMode: "desktop-continuous" as const,
          }
        : normalizeLegacyContext(tabId);
      if (options?.windowId !== undefined) owner.windowId = options.windowId;
      tab = {
        tabId,
        owner,
        cdpAttached: false,
        guestLifecycle: "detached",
        pendingCdpCommands: 0,
        guestGeneration: 0,
        hasAttachedGuest: false,
        rebindRequested: false,
        lifecycle: "active",
        origin: options?.workspaceKey ? "user" : "agent",
        claimable: Boolean(options?.workspaceKey && options.sessionId?.trim()),
        ...(options?.workspaceKey ? { userOwner: { ...owner } } : {}),
        active: false,
        loading: false,
        mediaActive: false,
        cachedUrl: "",
        cachedTitle: "",
        cachedFaviconUrl: null,
        openedAt: this.now(),
        ...(tabId.startsWith(AGENT_POPUP_TAB_PREFIX) ? { openedByAgent: true } : {}),
      };
      this.tabs.set(tabId, tab);
      this.registerTabResidency(tab, options?.active === true);
    }
    if (tab.lifecycle === "closed") {
      this.log?.(`[browser-use] attachGuest rejected tabId=${tabId} reason=closed`);
      return reportResult({ ok: false, reason: "closed", recoveryRequested: false });
    }
    if (options?.windowId !== undefined && tab.owner.windowId !== options.windowId) {
      this.log?.(
        `[browser-use] attachGuest rejected tabId=${tabId} reason=window-mismatch expected=${tab.owner.windowId} actual=${options.windowId}`,
      );
      return reportResult({ ok: false, reason: "window-mismatch", recoveryRequested: false });
    }
    if (options?.workspaceKey && tab.owner.workspaceKey !== options.workspaceKey) {
      this.log?.(`[browser-use] attachGuest rejected tabId=${tabId} reason=workspace-mismatch`);
      return reportResult(this.rejectGuestAttach(tab, guest, "workspace-mismatch"));
    }
    if (options?.sessionId && this.canAdoptDraftUserTab(tab, options)) {
      this.adoptDraftUserTab(tab, options.sessionId);
    }
    if (options?.sessionId && tab.owner.sessionId !== options.sessionId) {
      // renderer The Late dom-ready Not to have another dialogue ownership Recycling is there tabId.
      // window/workspace The same must be rejected and avoided guest Replaced after conversations openTabs The isolation.
      this.log?.(`[browser-use] attachGuest rejected tabId=${tabId} reason=session-mismatch`);
      return reportResult(this.rejectGuestAttach(tab, guest, "session-mismatch"));
    }
    if ((tab.owner.remoteSessionId ?? "") !== (options?.remoteSessionId ?? "")) {
      // remote owner The past is only renderer Provided Initiative remoteSessionId Examination, lack of value
      // fail-open; The old after remotely re-connected tab It may be new runtime attach.
      this.log?.(
        `[browser-use] attachGuest rejected tabId=${tabId} reason=remote-session-mismatch`,
      );
      return reportResult(this.rejectGuestAttach(tab, guest, "remote-session-mismatch"));
    }

    const residency = this.residencyCoordinator.get(tabId);
    const rejectsNewGuest =
      tab.guest !== guest &&
      (residency?.residency === "suspended" || residency?.residency === "suspend-pending");
    if (rejectsNewGuest) {
      // Recovery timeout Back to the old, old generation The Late guest It will continue to circle restoring
      // Tested and reoccupied tab. suspended/pending Only the present old guest Repeat and not accept new attach.
      this.log?.(
        `[browser-use] attachGuest rejected tabId=${tabId} reason=residency-${residency.residency}`,
      );
      this.closeGuestWebContents(tab, guest);
      return reportResult({
        ok: false,
        reason: "residency-suspended",
        recoveryRequested: false,
      });
    }
    if (
      residency?.residency === "restoring" &&
      !this.residencyCoordinator.markAttached(
        tabId,
        options?.active === true,
        options?.residencyGeneration,
      )
    ) {
      this.log?.(
        `[browser-use] attachGuest rejected tabId=${tabId} reason=residency-generation-mismatch expected=${residency.generation} actual=${options?.residencyGeneration ?? "missing"}`,
      );
      this.closeGuestWebContents(tab, guest);
      return reportResult({
        ok: false,
        reason: "residency-generation-mismatch",
        recoveryRequested: false,
      });
    }
    const isSameGuest = tab.guest === guest;
    if (residency?.residency === "restoring") {
      // The Restoration src Use is not submitted document The delay protocol; scope/generation After the exam passed
      // ended provisional request, to ensure restoreGuestState Create the only first effective navigation.
      try {
        guest.stop();
      } catch (error) {
        this.warn(`browser tab provisional navigation stop failed tabId=${tabId}`, error);
      }
    }
    if (tab.guest && !isSameGuest) this.detachGuest(tab);
    if (!isSameGuest) this.guestRecoveryFlights.delete(tab.tabId);

    // detachGuest from the old that survives guest Read the last URL; The recovery judgment must be placed after it, avoiding renderer
    // The future is reported residency At the time, the navigation mistakes that have just happened are not recoverable.
    const rebindReason = tab.attachFailure;
    const shouldRestoreAfterRebind =
      tab.hasAttachedGuest &&
      !isSameGuest &&
      rebindReason !== undefined &&
      rebindReason !== "residency-suspended" &&
      rebindReason !== "residency-generation-mismatch" &&
      tab.cachedUrl.trim() !== "" &&
      tab.cachedUrl !== "about:blank";

    let cdpAttached = false;
    try {
      if (!guest.debugger.isAttached()) guest.debugger.attach("1.3");
      cdpAttached = guest.debugger.isAttached();
    } catch {
      cdpAttached = safeBool(() => guest.debugger.isAttached(), false);
    }
    tab.guest = guest;
    tab.cdpAttached = cdpAttached;
    tab.temporarySession = tab.temporarySession === true ? true : this.isTemporaryGuest(guest);
    if (tab.temporarySession === true) {
      // A temporary signed-out session is never resurrected: drop any shell written before the
      // first guest attached (specs/browser-use.md, "Temporary signed-out sessions").
      void this.removeTabRecovery(tab);
    }
    tab.guestLifecycle = "attached";
    tab.guestTeardownFlight = undefined;
    if (!isSameGuest) tab.guestGeneration += 1;
    tab.hasAttachedGuest = true;
    tab.attachFailure = undefined;
    tab.rebindRequested = false;
    if (cdpAttached) this.scheduleGuestCdpIdleRelease(tab);
    // New period of recovery guest The initial URL is about:blank. If there is pageState/restoreUrl before consumption
    // covered logical cache, The damage to the quick picture will erroneously drop to the empty page, three categories of facts are completely missing orphan Not recognized as well.
    if (residency?.residency !== "restoring" && !shouldRestoreAfterRebind) {
      tab.cachedUrl = safeStr(() => guest.getURL(), tab.cachedUrl);
      tab.cachedTitle = safeStr(() => guest.getTitle(), tab.cachedTitle);
    }
    if (!residency?.rendererReported && options?.active === true) {
      tab.active = true;
      if (!tab.claimable) this.selectTab(tab, false);
      this.restoreNaturalViewportAfterBackground(tab);
    } else if (!residency?.rendererReported && options?.active === false) {
      tab.active = false;
      this.residencyCoordinator.report(tab.tabId, {
        selected: false,
        visible: false,
      });
      if (this.activeTabByScope.get(scopeKey(tab.owner)) === tabId) {
        this.activeTabByScope.delete(scopeKey(tab.owner));
      }
    }
    this.log?.(
      `[browser-use] attachGuest tabId=${tabId} windowId=${tab.owner.windowId} cdp=${cdpAttached} residency=${residency?.residency ?? "none"}`,
    );

    guest.once("destroyed", () => {
      const current = this.tabs.get(tabId);
      if (current?.guest === guest) {
        this.detachGuest(current);
        this.requestGuestRebind(current, "guest-destroyed");
      }
    });
    // Placed before the rest of the link: a few behind setup in guest When destroyed, it may be synchronized to go wrong and jump over the remaining link,
    // This is the only thing that can be closed UAF The window surveillance should not be connected by any other connection.
    if (!isSameGuest) this.setupCdpCrashGuard(tab, guest);
    if (!isSameGuest) this.setupDialogTracking(tab, guest);
    if (!isSameGuest) this.setupPageLogTracking(tab, guest);
    if (!isSameGuest) this.setupDownloadTracking(tab, guest);
    if (!isSameGuest) this.setupActivityTracking(tab, guest);
    if (!isSameGuest) this.applyViewportOverride(tab);
    if (!isSameGuest) this.applyColorScheme(tab);
    if (tab.viewportOverride) {
      // Agent Maybe in renderer It is automatically opened before it is completed viewport The incident; guest attach Then put back once,
      // Guaranteed the free size UI Not to miss main → renderer One-time synchronization of sex.
      this.onViewportChanged?.({ ...tab.viewportOverride }, tab.owner, tab.tabId);
    }
    if (options?.active !== false && this.visibilityByScope.get(scopeKey(tab.owner)) === true) {
      // visibilityByScope represents the entire browser scope Not to say this time attach of tab
      // Selected to inactive guest Also returned to visible=true will give renderer After the user switching
      // activate the old tab; Similar events that are delayed after closing will be resumed tab shell. Only not inactive attach The talent
      // The followers scope visible, and the selection is still selectTab/browserVisibilitySet The notification.
      this.onVisibilityChanged?.(true, tab.owner, tab.tabId, "agent");
    }
    if (shouldRestoreAfterRebind) {
      // guest-destroyed Only repaid Ready The time, the new guest The initial URL is about:blank; If directly
      // Mark it as available renderer No re-consumption used initialUrl, The panel on the right side is permanently on the empty page.
      // Here there is already pageState → restoreUrl Restore the logic and tab grade flight Follow the order.
      const recoveryFlight = this.restoreReboundGuest(tab, guest);
      this.guestRecoveryFlights.set(tab.tabId, recoveryFlight);
      const clearRecoveryFlight = () => {
        if (this.guestRecoveryFlights.get(tab.tabId) === recoveryFlight) {
          this.guestRecoveryFlights.delete(tab.tabId);
        }
      };
      void recoveryFlight.then(clearRecoveryFlight, clearRecoveryFlight);
    }
    this.resolveWaiters(tabId, guest);
    if (residency?.residency !== "restoring") {
      this.residencyCoordinator.markAttached(tabId, options?.active === true);
    }
    void this.persistShell(tab);
    return reportResult({ ok: true, guestGeneration: tab.guestGeneration });
  }

  /** Renderer Free size interaction rewrite; sending the window by IPC Layer connected, cannot change any other through the window tab. */
  async updateViewportFromRenderer(
    tabId: string,
    viewport: BrowserViewportSize | null,
    windowId: number,
    desktopZoomFactor = 1,
  ): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.lifecycle === "closed" || tab.owner.windowId !== windowId) {
      throw new Error(`browser tab '${tabId}' is unavailable for viewport update`);
    }
    if (viewport) {
      assertViewportOverride(viewport);
      tab.desktopZoomFactor = normalizeDesktopZoomMetricsScale(desktopZoomFactor);
      await this.setTabViewport(tab, viewport);
      return;
    }
    await this.resetTabViewport(tab);
  }

  /**
   * Renderer color-scheme choice for one tab; the window comes from the IPC sender. `null` restores
   * the system scheme. Without an attached guest the choice is stored and applied on attach.
   */
  async setColorSchemeFromRenderer(
    tabId: string,
    scheme: BrowserColorScheme | null,
    windowId: number,
  ): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.lifecycle === "closed" || tab.owner.windowId !== windowId) {
      throw new Error(`browser tab '${tabId}' is unavailable for color scheme update`);
    }
    if (scheme !== null && scheme !== "light" && scheme !== "dark") {
      throw new TypeError("color scheme must be light, dark or null");
    }
    const mutation = (tab.colorSchemeMutation ?? Promise.resolve()).then(async () => {
      if (tab.lifecycle === "closed" || tab.owner.windowId !== windowId) {
        throw new Error(`browser tab '${tabId}' is unavailable for color scheme update`);
      }
      const previous = tab.colorScheme;
      tab.colorScheme = scheme ?? undefined;
      const guest = tab.guest;
      if (!guest || tab.guestLifecycle !== "attached") return;
      try {
        await this.sendGuestCdpCommand(
          tab,
          guest,
          "Emulation.setEmulatedMedia",
          buildColorSchemeMediaParams(scheme),
        );
      } catch (error) {
        tab.colorScheme = previous;
        const currentGuest = tab.guest;
        const currentTab = this.tabs.get(tabId);
        if (
          currentGuest &&
          tab.guestLifecycle === "attached" &&
          currentTab?.lifecycle !== undefined &&
          currentTab.lifecycle !== "closed" &&
          currentTab === tab
        ) {
          try {
            await this.sendGuestCdpCommand(
              tab,
              currentGuest,
              "Emulation.setEmulatedMedia",
              buildColorSchemeMediaParams(previous ?? null),
            );
          } catch (rollbackError) {
            this.warn(`browser guest color scheme rollback failed tabId=${tabId}`, rollbackError);
          }
        }
        throw error;
      }
    });
    // A rejected request must not prevent the next user choice from being admitted.
    const settled = mutation.catch(() => undefined);
    tab.colorSchemeMutation = settled;
    try {
      await mutation;
    } finally {
      if (tab.colorSchemeMutation === settled) tab.colorSchemeMutation = undefined;
    }
  }

  /**
   * Renderer human element-picking state for one tab (specs/browser-use.md, row 3292); the window
   * comes from the IPC sender. While true, relayed agent `Input.*` CDP actuation against this tab
   * is refused. Clearing (`picking: false`) on an already closed or removed tab is a silent no-op.
   */
  setHumanPickingFromRenderer(tabId: string, picking: boolean, windowId: number): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.lifecycle === "closed" || tab.owner.windowId !== windowId) {
      if (!picking) return;
      throw new Error(`browser tab '${tabId}' is unavailable for picking state update`);
    }
    tab.humanPickingActive = picking;
  }

  /** Whether a tab was opened by the agent or by the user; decides its browser profile. */
  getTabOrigin(tabId: string): "agent" | "user" | null {
    return this.tabs.get(tabId)?.origin ?? null;
  }

  getTabOwner(tabId: string): BrowserGuestExecutionContext | null {
    const owner = this.tabs.get(tabId)?.owner;
    return owner ? { ...owner } : null;
  }

  /**
   * Attention supervision (row 1531): the session's currently selected tab in this window, as
   * Main tracks it. Enrollment resolves the tab itself; a renderer claim is never trusted for
   * this. Returns undefined when the session has no live tab here.
   */
  findSessionActiveTabId(input: {
    windowId: number;
    workspaceKey: string;
    sessionId: string;
    remoteSessionId?: string;
  }): string | undefined {
    let fallback: string | undefined;
    for (const tab of this.tabs.values()) {
      if (
        tab.lifecycle === "closed" ||
        tab.owner.windowId !== input.windowId ||
        tab.owner.workspaceKey !== input.workspaceKey ||
        tab.owner.sessionId !== input.sessionId ||
        (tab.owner.remoteSessionId ?? "") !== (input.remoteSessionId ?? "")
      ) {
        continue;
      }
      if (this.activeTabByScope.get(scopeKey(tab.owner)) === tab.tabId && tab.visibleToUser === true) {
        return tab.tabId;
      }
      fallback ??= tab.tabId;
    }
    return fallback;
  }

  /**
   * Attention supervision (row 1531): Main's live facts for one tab, for enrollment, Resume
   * and query snapshots. Everything is read from Main-owned browser state; a missing tab or
   * guest means Main cannot verify attention for it.
   */
  readAttentionFacts(windowId: number, tabId: string): {
    scope: BrowserAttentionTabScope;
    activeTabId?: string;
    tabSelected: boolean;
    tabAvailable: boolean;
    document: BrowserAttentionDocumentFact | undefined;
  } | undefined {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.lifecycle === "closed" || tab.owner.windowId !== windowId) return undefined;
    const available =
      tab.guestLifecycle === "attached" &&
      tab.guest !== undefined &&
      safeBool(() => tab.guest!.isDestroyed(), true) === false;
    return {
      scope: this.attentionScopeOf(tab.owner),
      ...(this.activeTabByScope.get(scopeKey(tab.owner)) !== undefined
        ? { activeTabId: this.activeTabByScope.get(scopeKey(tab.owner)) }
        : {}),
      tabSelected: this.isAttentionTabSelected(tab),
      tabAvailable: available,
      document: available ? this.attentionDocumentOf(tab) : undefined,
    };
  }

  /**
   * Whether a guest is a tab the user controls: opened by the user and not claimed by an agent
   * (specs/browser-use.md, "Site permissions"). Unknown guests are not.
   */
  isUserControlledGuest(webContentsId: number): boolean {
    for (const tab of this.tabs.values()) {
      if (tab.guest?.id === webContentsId && tab.lifecycle !== "closed") {
        return (
          tab.origin === "user" &&
          tab.claimedByAgent !== true &&
          tab.openedByAgent !== true &&
          !tab.tabId.startsWith(AGENT_POPUP_TAB_PREFIX)
        );
      }
    }
    return false;
  }

  /**
   * A page of `openerWebContentsId` opened a popup. When the opener is not a tab the user controls,
   * returns the id the popup's tab must use; the id carries the mark, so the tab is never
   * user-controlled whenever and however it attaches (a restart, a lost message, a late reattach).
   */
  reservePopupTab(openerWebContentsId: number): string | undefined {
    if (this.isUserControlledGuest(openerWebContentsId)) return undefined;
    return `${AGENT_POPUP_TAB_PREFIX}${randomUUID()}`;
  }

  /** based on guest WebContents Reviews are controlled tab, of webview popup The event remains original session scope. */
  getTabOwnerByWebContentsId(
    webContentsId: number,
  ): (BrowserGuestExecutionContext & { tabId: string }) | null {
    for (const tab of this.tabs.values()) {
      if (tab.guest?.id === webContentsId && tab.lifecycle !== "closed") {
        return { ...tab.owner, tabId: tab.tabId };
      }
    }
    return null;
  }

  /** Resolve a renderer request against Main's selected, current agent guest binding. */
  resolvePictureInPictureSource(
    request: BrowserPictureInPictureRequest & { windowId: number },
  ): BrowserPictureInPictureSource | null {
    const tab = this.tabs.get(request.tabId);
    const residency = tab ? this.residencyCoordinator.get(tab.tabId) : null;
    if (
      !tab ||
      tab.origin !== "agent" ||
      tab.lifecycle !== "active" ||
      !tab.active ||
      tab.guestLifecycle !== "attached" ||
      !tab.guest ||
      safeBool(() => tab.guest!.isDestroyed(), true) ||
      !residency?.selected ||
      !residency.visible ||
      !residency.currentTask ||
      residency.residency === "suspended" ||
      residency.residency === "suspend-pending" ||
      residency.residency === "restoring" ||
      tab.owner.windowId !== request.windowId ||
      tab.owner.workspaceKey !== request.workspaceKey ||
      tab.owner.sessionId !== request.sessionId ||
      (tab.owner.remoteSessionId ?? "") !== (request.remoteSessionId ?? "")
    ) {
      return null;
    }
    return {
      tabId: tab.tabId,
      windowId: tab.owner.windowId,
      workspaceKey: tab.owner.workspaceKey,
      ...(tab.owner.remoteSessionId ? { remoteSessionId: tab.owner.remoteSessionId } : {}),
      sessionId: tab.owner.sessionId,
      browserId: tab.owner.browserId,
      browserGeneration: tab.owner.browserGeneration,
      guestWebContentsId: tab.guest.id,
      guestGeneration: tab.guestGeneration,
    };
  }

  /**
   * Phone picture-in-picture (row 3056, specs/remote-control.md): the live tabs a paired phone may watch. Read-only: it
   * never changes a tab, claims it or takes input. `ownerKey` fixes who owns the tab and which page document is live.
   */
  listPhonePreviewTabs(): Array<{ tabId: string; title: string; ownerKey: string }> {
    const out: Array<{ tabId: string; title: string; ownerKey: string }> = [];
    for (const tab of this.tabs.values()) {
      const ownerKey = this.phonePreviewOwnerKey(tab);
      if (!ownerKey) continue;
      out.push({ tabId: tab.tabId, title: tab.cachedTitle || "Browser tab", ownerKey });
    }
    return out;
  }

  /** One frame of a live tab, or the reason it ended: the tab closed, or it now belongs to another owner or page. */
  async capturePhonePreviewTab(tabId: string, ownerKey: string): Promise<{ ok: true; png: Buffer } | { ok: false; reason: "closed" | "owner-changed" | "failed" }> {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.lifecycle === "closed") return { ok: false, reason: "closed" };
    if (this.phonePreviewOwnerKey(tab) !== ownerKey) return { ok: false, reason: "owner-changed" };
    try {
      const surface = await tab.guest!.capturePage();
      // The owner may have changed while the capture ran; a frame of the old owner is never sent.
      if (this.phonePreviewOwnerKey(this.tabs.get(tabId)) !== ownerKey) return { ok: false, reason: "owner-changed" };
      return { ok: true, png: surface.toPNG() };
    } catch {
      return { ok: false, reason: "failed" };
    }
  }

  private phonePreviewOwnerKey(tab: ManagedTab | undefined): string | null {
    if (!tab || tab.lifecycle !== "active" || tab.guestLifecycle !== "attached" || !tab.guest || safeBool(() => tab.guest!.isDestroyed(), true)) return null;
    const owner = tab.owner;
    return JSON.stringify([tab.tabId, owner.windowId, owner.workspaceKey, owner.remoteSessionId ?? "", owner.sessionId, owner.browserId, owner.browserGeneration, tab.guest.id, tab.guestGeneration]);
  }

  /** Current-source checks remain valid while the user views a different tab or task. */
  isPictureInPictureSourceCurrent(source: BrowserPictureInPictureSource): boolean {
    const tab = this.tabs.get(source.tabId);
    return Boolean(
      tab &&
      tab.origin === "agent" &&
      tab.lifecycle === "active" &&
      tab.guestLifecycle === "attached" &&
      tab.guest &&
      !safeBool(() => tab.guest!.isDestroyed(), true) &&
      tab.owner.windowId === source.windowId &&
      tab.owner.workspaceKey === source.workspaceKey &&
      (tab.owner.remoteSessionId ?? "") === (source.remoteSessionId ?? "") &&
      tab.owner.sessionId === source.sessionId &&
      tab.owner.browserId === source.browserId &&
      tab.owner.browserGeneration === source.browserGeneration &&
      tab.guest.id === source.guestWebContentsId &&
      tab.guestGeneration === source.guestGeneration,
    );
  }

  acquirePictureInPictureResidency(
    source: BrowserPictureInPictureSource,
    leaseId: string,
  ): boolean {
    if (!this.isPictureInPictureSourceCurrent(source)) return false;
    let leases = this.pictureInPictureLeases.get(source.tabId);
    if (!leases) {
      leases = new Set();
      this.pictureInPictureLeases.set(source.tabId, leases);
    }
    leases.add(leaseId);
    this.refreshRuntimeProtection(source.tabId);
    return true;
  }

  releasePictureInPictureResidency(source: BrowserPictureInPictureSource, leaseId: string): void {
    const leases = this.pictureInPictureLeases.get(source.tabId);
    if (!leases?.delete(leaseId)) return;
    if (leases.size === 0) this.pictureInPictureLeases.delete(source.tabId);
    this.refreshRuntimeProtection(source.tabId);
  }

  /** Prepare and capture the exact guest through the existing serialized compositor path. */
  async capturePictureInPictureFrame(
    source: BrowserPictureInPictureSource,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Buffer | null> {
    const tab = this.tabs.get(source.tabId);
    const guest = tab?.guest;
    const coordinator = this.screenshotSurfaceCoordinator;
    if (!tab || !guest || !coordinator || signal.aborted || !this.isPictureInPictureSourceCurrent(source)) return null;
    let frame: Buffer | null = null;
    const releaseCapture = this.holdCaptureWork(tab);
    try {
      // Background viewport discovery may enqueue its own recovery, as in ordinary screenshots.
      const viewport = await this.readTabViewport(tab);
      await this.enqueueViewportMutation(tab, async () => {
        let lease: BrowserScreenshotSurfaceLease | undefined;
        try {
          if (signal.aborted || tab.guest !== guest || !this.isPictureInPictureSourceCurrent(source)) return;
          lease = await coordinator.prepare({
            ...this.claimedHumanSurfaceScope(tab, tab.owner),
            requestId: `pip:${randomUUID()}`,
            windowId: source.windowId,
            workspaceKey: source.workspaceKey,
            sessionId: source.sessionId,
            browserId: source.browserId,
            browserGeneration: source.browserGeneration,
            tabId: source.tabId,
            webContentsId: guest.id,
            viewport,
            viewportMode: tab.viewportOverride || tab.backgroundViewportFallback ? "emulated" : "natural",
            signal,
          });
          if (signal.aborted || lease.invalidated?.aborted || lease.webContentsId !== guest.id || tab.guest !== guest || !this.isPictureInPictureSourceCurrent(source)) return;
          // Abort may release preparation, but cannot cancel this native Promise or its queue barrier.
          const surface = await guest.capturePage();
          if (signal.aborted || lease.invalidated?.aborted || tab.guest !== guest || !this.isPictureInPictureSourceCurrent(source)) return;
          const png = surface.toPNG();
          if (png.byteLength > 0) frame = png;
        } finally {
          lease?.release();
        }
      });
    } catch {
      return null;
    } finally {
      releaseCapture();
    }
    return frame;
  }

  async reportResidency(
    payload: BrowserViewResidencyReportPayload & { windowId: number },
  ): Promise<void> {
    const tab = this.requireRendererOwnedTab(payload);
    const previousUrl = tab.cachedUrl;
    // While Main restores a guest, the new webview reports its initial about:blank; that must not
    // replace the URL being restored (a recovered tab would otherwise reopen blank).
    const restoring =
      this.residencyCoordinator.get(tab.tabId)?.residency === "restoring" ||
      this.restoreFlights.has(tab.tabId) ||
      this.guestRecoveryFlights.has(tab.tabId);
    if (!restoring) {
      tab.cachedUrl = payload.restoreUrl?.trim() || tab.cachedUrl;
      if (payload.title !== undefined) tab.cachedTitle = payload.title ?? "";
      if (payload.faviconUrl !== undefined) tab.cachedFaviconUrl = payload.faviconUrl;
    }
    tab.loading = payload.loading;
    // Attention supervision (row 1531): the renderer's residency report is the trusted fact of
    // which tab the pane shows selected and visible.
    tab.visibleToUser = payload.selected && payload.visible !== false;
    if (payload.selected && this.attentionObserver) {
      this.attentionObserver.onTabSelection(this.attentionScopeOf(tab.owner), tab.tabId);
    }
    if (previousUrl !== tab.cachedUrl) this.emitAttentionDocument(tab);
    this.residencyCoordinator.report(tab.tabId, {
      selected: payload.selected,
      visible: payload.visible,
      currentTask: payload.currentTask,
      loading: payload.loading,
      audible: safeBool(() => tab.guest?.isCurrentlyAudible?.() ?? false, false),
      mediaActive: tab.mediaActive,
      operationActive: this.hasRunningRequestForTab(tab.tabId),
      captureActive: this.isTabCaptureActive(tab),
      downloadActive: this.hasPendingDownloadForTab(tab.tabId),
    }, "renderer");
    if (payload.selected) {
      tab.active = true;
      if (!tab.claimable) this.selectTab(tab, false);
      // renderer The front screen is a sign that the user is really seeing (Panel starts)/Cut tab), and claimable No matter it,
      // must be independent of selectTab Provoking the recovery.
      this.maybeRestoreBackgroundViewport(tab);
    } else {
      tab.active = false;
      const key = scopeKey(tab.owner);
      if (this.activeTabByScope.get(key) === tab.tabId) this.activeTabByScope.delete(key);
    }
    await this.persistShell(tab);
    await this.residencyCoordinator.whenIdle();
  }

  acknowledgeSuspend(payload: { tabId: string; generation: number; windowId: number }): void {
    const tab = this.tabs.get(payload.tabId);
    if (!tab || tab.owner.windowId !== payload.windowId) return;
    const key = suspendAckKey(payload.tabId, payload.generation);
    this.suspendAckWaiters.get(key)?.();
  }

  async closeTabFromRenderer(
    payload: BrowserViewCloseTabRequest & { windowId: number },
  ): Promise<void> {
    // Agent close has been given logical tab from main Removed and BrowserViewCloseTab Notifications may fall
    // Not current workspace being renderer to be abandoned, UI The side remains shell. this time the user point × Go here and throw it straight
    // "unavailable for renderer scope", renderer unable to obtain permission
    // will never be removed UI — tab never can be closed.
    // main No longer this logical tab, renderer To put your shell on it is safe and necessary: the shell is released,
    // simultaneously supplemented tombstone, Stop the delay attach Resurrect it. scope Examination is only to survive tab to be effective,
    // by trans window/workspace The right to close others tab It is still rejected.
    const existing = this.tabs.get(payload.tabId);
    if (!existing || existing.lifecycle === "closed") {
      this.closedTabIds.add(payload.tabId);
      return;
    }
    // close The intention is: remoteSessionId The limitation of the word is only attach (see attachGuest of
    // remote-session-mismatch). attach Side of renderer There is the field workspaceRemoteSessionId to the bottom,
    // close side no, strictly than the opposite will leave away human tab Never can be closed. renderer Close what you see tab not formed
    // More of power, window/workspace/session Three cases are still strictly tested, and the inter-action fields are over the right to close as the old rejected.
    const tab = this.requireRendererOwnedTab(payload, { skipRemoteSession: true });
    await this.closeTabDurably(tab, false);
  }

  async whenRecoveryIdle(): Promise<void> {
    await this.residencyOptions.recoveryStore?.whenIdle?.();
  }

  async ensureResidentFromRenderer(
    payload: BrowserViewCloseTabRequest & { windowId: number },
  ): Promise<void> {
    const tab = this.requireRendererOwnedTab(payload);
    this.log?.(
      `[browser-use] ensure resident tabId=${tab.tabId} residency=${this.residencyCoordinator.get(tab.tabId)?.residency ?? "none"}`,
    );
    const guest = await this.ensureGuest(tab, new AbortController().signal);
    if (!guest) throw new Error(`browser tab '${tab.tabId}' restore failed`);
  }

  async restoreTabs(payload: {
    windowId: number;
    workspaceKey: string;
    remoteSessionId?: string;
    sessionId?: string;
  }): Promise<BrowserViewRestoredTabShell[]> {
    const records =
      (await this.residencyOptions.recoveryStore?.listShells({
        workspaceKey: payload.workspaceKey,
        ...(payload.remoteSessionId ? { remoteSessionId: payload.remoteSessionId } : {}),
        ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
      })) ?? [];
    this.log?.(
      `[browser-use] restoreTabs windowId=${payload.windowId} workspaceKey=${payload.workspaceKey} remoteSessionId=${payload.remoteSessionId ?? "<local>"} sessionId=${payload.sessionId ?? "<all>"} records=${records.length}`,
    );
    const restored: BrowserViewRestoredTabShell[] = [];
    for (const record of records) {
      if (this.closedTabIds.has(record.tabId)) continue;
      const claimedWindowId = this.restoredTabClaims.get(record.tabId);
      if (claimedWindowId !== undefined && claimedWindowId !== payload.windowId) continue;
      this.restoredTabClaims.set(record.tabId, payload.windowId);

      let tab = this.tabs.get(record.tabId);
      if (!tab) {
        const owner: InternalExecutionContext = {
          requestId: `restore:${randomUUID()}`,
          browserId:
            record.browserId ?? (record.origin === "user" ? "unclaimed-iab" : "restored-iab"),
          browserGeneration: record.browserGeneration ?? 0,
          windowId: payload.windowId,
          workspaceKey: record.workspaceKey,
          ...(record.remoteSessionId ? { remoteSessionId: record.remoteSessionId } : {}),
          sessionId: record.sessionId,
          clientMode: "desktop-continuous",
        };
        tab = {
          tabId: record.tabId,
          owner,
          cdpAttached: false,
          guestLifecycle: "detached",
          pendingCdpCommands: 0,
          guestGeneration: 0,
          hasAttachedGuest: false,
          rebindRequested: false,
          lifecycle: record.lifecycle,
          origin: record.origin,
          ...(record.openedByAgent === true || record.tabId.startsWith(AGENT_POPUP_TAB_PREFIX)
            ? { openedByAgent: true }
            : {}),
          claimable: record.origin === "user",
          ...(record.origin === "user" ? { userOwner: { ...owner } } : {}),
          active: false,
          ...(record.viewport ? { viewportOverride: { ...record.viewport } } : {}),
          loading: false,
          mediaActive: false,
          cachedUrl: recoveryAddress(record.restoreUrl) ?? "",
          cachedTitle: recoveryAddress(record.title) ?? "",
          cachedFaviconUrl: recoveryAddress(record.faviconUrl),
          openedAt: record.openedAt,
          restoredFromStore: true,
          ...(record.origin === "agent" ? { awaitingAgentAdoption: true as const } : {}),
        };
        this.tabs.set(record.tabId, tab);
        this.registerTabResidency(tab, false, "suspended", record.lastSelectedAt);
      } else if (tab.owner.windowId !== payload.windowId) {
        continue;
      }
      restored.push(toRestoredShell(record, tab.owner));
    }
    return restored;
  }

  async execute(
    contextOrKey: BrowserGuestExecutionContext | string,
    command: BrowserCommand,
    signal?: AbortSignal,
  ): Promise<BrowserCommandResult> {
    const context =
      typeof contextOrKey === "string" ? normalizeLegacyContext(contextOrKey) : contextOrKey;
    if (command.method === "evaluate" && command.verificationLabel && !context.turnId) {
      return {
        ok: false,
        error: {
          code: "execution_error",
          message: "Verification requires a current run ID.",
          sideEffect: "none",
        },
        elapsedMs: 0,
      };
    }
    let result: BrowserCommandResult;
    try {
      result = await this.executeInternal(contextOrKey, command, signal);
    } catch (error) {
      if (command.method !== "evaluate" || !command.verificationLabel) throw error;
      result = {
        ok: false,
        error: {
          code: "execution_error",
          message: error instanceof Error ? error.message : String(error),
        },
        elapsedMs: 0,
      };
    }
    if (result.ok && context.attentionLease && isAttentionSensitiveBrowserCommand(command)) {
      // Attention supervision (row 1531): the step's own navigation is its effect, not a pause.
      // Let the load it started settle (bounded) and report the document it established before
      // the result reaches the owner, so the lease advances instead of latching "navigation".
      await this.settleAttentionNavigation(result.meta?.tabId);
    }
    if (
      command.method !== "evaluate" ||
      !command.verificationLabel ||
      result.verification ||
      !context.turnId
    )
      return result;
    // Admission/guest failures have no checked document and no reveal capability.
    return {
      ...result,
      verification: this.makeVerification(context, command.verificationLabel, {
        checkedUrl: "",
        tabId: "",
        outcome: result.error?.code === "cancelled" ? "cancelled" : "error",
        message:
          result.error?.message ?? "Verification did not execute against a current document.",
      }),
    };
  }

  /** The storage profile of a tab's guest; undefined when unknown (pauses then cover every tab). */
  private credentialProfileKey(tab: ManagedTab): string | undefined {
    let session: object | undefined;
    try {
      session = tab.guest?.session;
    } catch {
      session = undefined;
    }
    if (!session) return undefined;
    let key = this.credentialProfileKeys.get(session);
    if (!key) {
      key = `profile:${randomUUID()}`;
      this.credentialProfileKeys.set(session, key);
    }
    return key;
  }

  private credentialPaused(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    return this.credentialFill.isPaused(tabId, tab ? this.credentialProfileKey(tab) : undefined);
  }

  /** While paused, a tab summary shows only an origin: the filled one, or the tab's own. */
  private credentialPausedOrigin(tab: ManagedTab): string | undefined {
    const filled = this.credentialFill.pausedOrigin(tab.tabId);
    if (filled) return filled;
    if (!this.credentialPaused(tab.tabId)) return undefined;
    const url = tab.guest ? safeStr(() => tab.guest!.getURL(), tab.cachedUrl) : tab.cachedUrl;
    try {
      const origin = new URL(url).origin;
      return origin === "null" ? "about:blank" : origin;
    } catch {
      return "about:blank";
    }
  }

  /**
   * Attention supervision (row 1531): the live owner scope of a tab. The window is always the
   * tab's Main-tracked owner window, never a renderer claim.
   */
  private attentionScopeOf(owner: InternalExecutionContext): BrowserAttentionTabScope {
    return {
      windowId: owner.windowId,
      workspaceKey: owner.workspaceKey,
      ...(owner.workspaceIdentity ? { workspaceIdentity: owner.workspaceIdentity } : {}),
      ...(owner.remoteSessionId ? { remoteSessionId: owner.remoteSessionId } : {}),
      sessionId: owner.sessionId,
    };
  }

  /**
   * Attention supervision (row 1531): the tab's current document fact. The revision is Main's
   * guest generation plus its native navigation counter; the URL/title come from the live guest
   * or Main's cache, never from page script.
   */
  private attentionDocumentOf(tab: ManagedTab): BrowserAttentionDocumentFact {
    const url = tab.guest ? safeStr(() => tab.guest!.getURL(), tab.cachedUrl) : tab.cachedUrl;
    return {
      tabId: tab.tabId,
      documentId: browserAttentionDocumentId(
        tab.guestGeneration,
        tab.verificationDocumentGeneration ?? 0,
      ),
      url,
      title: tab.cachedTitle,
    };
  }

  /**
   * Attention supervision (row 1531): Main observed a top-document change for the tab. Called
   * from native navigation events and renderer residency URL changes.
   */
  private emitAttentionDocument(tab: ManagedTab): void {
    if (!this.attentionObserver) return;
    try {
      this.attentionObserver.onDocument(this.attentionScopeOf(tab.owner), this.attentionDocumentOf(tab));
    } catch (error) {
      this.log?.(`[browser-use] attention document report failed tabId=${tab.tabId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Attention supervision (row 1531): after a leased sensitive step, wait (bounded) for the
   * top-level load that step may have started, then re-state Main's document for the tab.
   * Main-observed facts only; the page cannot shorten, extend or fake this.
   */
  private async settleAttentionNavigation(tabId: string | undefined): Promise<void> {
    if (!this.attentionObserver || !tabId) return;
    const tab = this.tabs.get(tabId);
    if (!tab || tab.lifecycle === "closed") return;
    const guest = tab.guest;
    if (!guest || safeBool(() => guest.isDestroyed(), true)) return;
    const isLoading = (): boolean =>
      tab.guest === guest && safeBool(() => guest.isLoading?.() === true, false);
    if (!isLoading()) {
      // A click's navigation starts a moment after the input event is acknowledged.
      await new Promise((resolve) => setTimeout(resolve, ATTENTION_NAVIGATION_GRACE_MS));
    }
    if (isLoading()) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          guest.removeListener?.("did-stop-loading", done);
          guest.removeListener?.("destroyed", done);
          resolve();
        };
        const timer = setTimeout(done, ATTENTION_NAVIGATION_SETTLE_MS);
        guest.on?.("did-stop-loading", done);
        guest.on?.("destroyed", done);
      });
    }
    if (tab.guest === guest) this.emitAttentionDocument(tab);
  }

  /** The tab the step targets is the selected, visible tab of its scope's pane. */
  private isAttentionTabSelected(tab: ManagedTab): boolean {
    if (tab.visibleToUser !== true) return false;
    return this.activeTabByScope.get(scopeKey(tab.owner)) === tab.tabId;
  }

  /**
   * Attention supervision (row 1531): the last-moment check before a sensitive step acts. A
   * held step returns its refusal (no side effect); a document mismatch additionally tells the
   * owner to pause the session on "page-changed". Reads and non-enrolled sessions pass through.
   */
  private checkAttentionAtActuation(
    context: InternalExecutionContext,
    tab: ManagedTab,
    command: BrowserCommand,
    startedAt: number,
  ): BrowserCommandResult | undefined {
    const lease = context.attentionLease;
    if (!lease || !isAttentionSensitiveBrowserCommand(command)) return undefined;
    // The dispatch must stay inside the lease's workspace/remote binding; a mismatch means the
    // lease was validated for another task boundary and cannot authorize this step.
    if (
      (lease.workspaceIdentity !== undefined &&
        context.workspaceIdentity !== undefined &&
        lease.workspaceIdentity !== context.workspaceIdentity) ||
      (lease.remoteSessionId ?? "") !== (context.remoteSessionId ?? "") ||
      lease.sessionId !== context.sessionId ||
      lease.windowId !== context.windowId
    ) {
      return this.withMeta(
        {
          ok: false,
          error: {
            code: BROWSER_ATTENTION_STALE_CODE,
            message:
              "This supervised browser session's attention was validated in another workspace or remote session, so the step was not done. Ask the user to resume supervision in the window this task belongs to.",
            sideEffect: "none",
          },
          elapsedMs: Date.now() - startedAt,
        },
        context,
        tab,
      );
    }
    const held = checkBrowserAttentionAtActuation(lease, {
      windowAttentive: this.attentionObserver?.isWindowAttentive(context.windowId) ?? false,
      tabSelected: this.isAttentionTabSelected(tab),
      tabId: tab.tabId,
      documentId: this.attentionDocumentOf(tab).documentId,
    });
    if (!held) return undefined;
    if (held.error.code === BROWSER_ATTENTION_STALE_CODE) {
      try {
        this.attentionObserver?.onStaleActuation(this.attentionScopeOf(tab.owner), tab.tabId);
      } catch (error) {
        this.log?.(`[browser-use] attention stale report failed tabId=${tab.tabId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return this.withMeta(
      { ok: false, error: held.error, elapsedMs: Date.now() - startedAt },
      context,
      tab,
    );
  }

  private recordAgentScript(tab: ManagedTab, command: BrowserCommand): void {
    const reach = agentScriptReach(command);
    if (!reach) return;
    let origin = "*";
    if (reach === "document") {
      try {
        const url = tab.guest ? safeStr(() => tab.guest!.getURL(), tab.cachedUrl) : tab.cachedUrl;
        const parsed = new URL(url).origin;
        if (parsed !== "null") origin = parsed;
      } catch {
        // An unparsable URL stays "*": unknown origins taint every site.
      }
    }
    (tab.agentScriptOrigins ??= new Set()).add(origin);
  }

  /** Agent script reached `origin` in a live tab of `profileKey` (or of an unknown profile). */
  private agentScriptReachedOrigin(origin: string, profileKey: string | undefined): boolean {
    for (const candidate of this.tabs.values()) {
      if (candidate.lifecycle === "closed" || !candidate.agentScriptOrigins) continue;
      const key = this.credentialProfileKey(candidate);
      if (profileKey !== undefined && key !== undefined && key !== profileKey) continue;
      if (candidate.agentScriptOrigins.has(origin) || candidate.agentScriptOrigins.has("*")) return true;
    }
    return false;
  }

  /** Main → owner window: the masked prompt and the paused state (wired by main/index.ts). */
  setCredentialFillPresenter(presenter: CredentialFillPresenter | undefined): void {
    this.credentialFill.setPresenter(presenter);
  }

  /** The user's Fill once or Cancel from the masked prompt; the value goes nowhere but the page. */
  async submitCredentialFillFromRenderer(payload: {
    windowId: number;
    requestId: string;
    value?: string;
    cancel?: boolean;
  }): Promise<{ filled: boolean }> {
    if (payload.cancel || payload.value === undefined) {
      this.credentialFill.cancel(payload.windowId, payload.requestId);
      return { filled: false };
    }
    return await this.credentialFill.submit(payload.windowId, {
      requestId: payload.requestId,
      value: payload.value,
    });
  }

  /** The exact origin a pending credential request is bound to while its tab still shows it. */
  credentialFillPendingOrigin(windowId: number, requestId: string): string | undefined {
    return this.credentialFill.pendingOrigin(windowId, requestId);
  }

  /** The human Resume browser access control; no browser command reaches this. */
  async resumeBrowserAccessFromRenderer(payload: {
    windowId: number;
    requestId: string;
    tabId: string;
    displayedOrigin: string;
  }): Promise<{ resumed: boolean }> {
    const tab = this.tabs.get(payload.tabId);
    const guest = tab?.guest;
    const port =
      tab && guest && tab.lifecycle !== "closed" && tab.owner.windowId === payload.windowId
        ? this.credentialFillPort(tab, guest)
        : undefined;
    return await this.credentialFill.resume(
      payload.windowId,
      { requestId: payload.requestId, tabId: payload.tabId, displayedOrigin: payload.displayedOrigin },
      port,
    );
  }

  /** The live tab for the credential fill; every value is read in Main from the current guest. */
  private credentialFillPort(tab: ManagedTab, guest: GuestWebContents): CredentialFillPagePort {
    const live = () =>
      this.tabs.get(tab.tabId) === tab &&
      tab.lifecycle !== "closed" &&
      tab.guest === guest &&
      tab.guestLifecycle === "attached" &&
      !safeBool(() => guest.isDestroyed(), true);
    const cdp = async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
      if (!live()) throw new Error("browser guest changed");
      return ((await this.sendGuestCdpCommand(tab, guest, method, params)) ?? {}) as Record<string, unknown>;
    };
    const resolveExpression = (selector: string | undefined, returnElement: boolean) =>
      `(${RESOLVE_CREDENTIAL_FIELD_SOURCE})(${JSON.stringify(selector ?? null)}, ${returnElement})`;
    return {
      currentUrl: () => (live() ? safeStr(() => guest.getURL(), "") : ""),
      documentId: async () => {
        const tree = (await cdp("Page.getFrameTree")) as { frameTree?: { frame?: { loaderId?: string } } };
        return tree.frameTree?.frame?.loaderId ?? "";
      },
      currentOwner: (): BrowserCredentialFillOwner | undefined =>
        live()
          ? {
              browserId: tab.owner.browserId,
              browserGeneration: tab.owner.browserGeneration,
              tabId: tab.tabId,
              sessionId: tab.owner.sessionId,
              workspaceKey: tab.owner.workspaceKey,
              workspacePath: tab.owner.workspaceKey,
              ...(tab.owner.remoteSessionId ? { remoteSessionId: tab.owner.remoteSessionId } : {}),
            }
          : undefined,
      profileKey: () => this.credentialProfileKey(tab),
      agentScriptReachedOrigin: (origin) => this.agentScriptReachedOrigin(origin, this.credentialProfileKey(tab)),
      describeTarget: async (selector) => {
        const evaluated = (await cdp("Runtime.evaluate", {
          expression: resolveExpression(selector, false),
          returnByValue: true,
        })) as { result?: { value?: unknown } };
        const value = evaluated.result?.value as CredentialTargetDescription | undefined;
        if (!value || typeof value !== "object") return { ok: false, reason: "not_found" };
        if (value.ok === true) {
          return { ok: true, label: typeof value.label === "string" ? value.label.slice(0, 80) : "Password" };
        }
        const reasons = ["not_found", "ambiguous", "not_password", "unavailable", "hidden"] as const;
        return { ok: false, reason: reasons.find((reason) => reason === value.reason) ?? "not_found" };
      },
      fill: async (selector, value) => {
        const evaluated = (await cdp("Runtime.evaluate", {
          expression: resolveExpression(selector, true),
          returnByValue: false,
        })) as { result?: { objectId?: string; subtype?: string } };
        const objectId = evaluated.result?.objectId;
        if (!objectId || evaluated.result?.subtype !== "node") return false;
        try {
          const filled = (await cdp("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: FILL_CREDENTIAL_FIELD_SOURCE,
            arguments: [{ value }],
            returnByValue: true,
            silent: true,
          })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
          return !filled.exceptionDetails && filled.result?.value === true;
        } finally {
          await cdp("Runtime.releaseObject", { objectId }).catch(() => undefined);
        }
      },
      revealForUser: () => {
        if (!live()) return;
        // The same Main-side reveal as a human verification Reveal: select this resident tab and
        // ask the owner window to show it. The renderer applies it only for the task on screen.
        this.selectTab(tab, false);
        this.visibilityByScope.set(scopeKey(tab.owner), true);
        this.onVisibilityChanged?.(true, tab.owner, tab.tabId, "human-reveal");
      },
      clearSensitiveState: async () => {
        tab.pageLogs?.clear();
        await cdp("Runtime.evaluate", {
          expression: `(${CLEAR_PASSWORD_FIELDS_SOURCE})()`,
          returnByValue: true,
          silent: true,
        });
      },
    };
  }

  revealVerificationFromRenderer(
    payload: BrowserVerificationRevealRequest & { windowId: number },
  ): BrowserVerificationRevealResult {
    const parsed = browserVerificationRevealRequestSchema.safeParse({
      verification: payload.verification,
      workspaceKey: payload.workspaceKey,
      remoteSessionId: payload.remoteSessionId,
      sessionId: payload.sessionId,
      turnId: payload.turnId,
    });
    if (!parsed.success) return { revealed: false, reason: "Invalid verification request." };
    const { verification } = parsed.data;
    const tab = this.tabs.get(verification.tabId);
    const guest = tab?.guest;
    if (
      !tab ||
      !guest ||
      tab.lifecycle === "closed" ||
      tab.guestLifecycle !== "attached" ||
      safeBool(() => guest.isDestroyed(), true) ||
      tab.loading ||
      tab.owner.windowId !== payload.windowId ||
      tab.owner.workspaceKey !== payload.workspaceKey ||
      tab.owner.sessionId !== payload.sessionId ||
      tab.owner.remoteSessionId !== payload.remoteSessionId ||
      verification.workspaceKey !== payload.workspaceKey ||
      verification.remoteSessionId !== payload.remoteSessionId ||
      verification.sessionId !== payload.sessionId ||
      verification.turnId !== payload.turnId ||
      tab.verificationTurnId !== verification.turnId ||
      !((tab.owner.browserId === verification.browserId &&
          tab.owner.browserGeneration === verification.browserGeneration) ||
        (tab.claimable && !tab.claimedByAgent && tab.owner.browserId === "unclaimed-iab" &&
          tab.owner.browserGeneration === 0)) ||
      safeStr(() => guest.getURL(), "") !== verification.checkedUrl ||
      !this.verificationAuthority.validate(verification, this.verificationResourceScope(tab, guest))
    ) {
      return {
        revealed: false,
        reason: "The checked browser document is no longer available in this task and run.",
      };
    }
    // Select only this resident resource. Never restore, recreate, claim or navigate.
    this.selectTab(tab, false);
    this.visibilityByScope.set(scopeKey(tab.owner), true);
    this.onVisibilityChanged?.(
      true,
      { ...tab.owner, browserId: verification.browserId, browserGeneration: verification.browserGeneration },
      tab.tabId,
      "human-reveal",
      verification.verificationId,
    );
    return { revealed: true };
  }

  private makeVerification(
    context: InternalExecutionContext,
    label: string,
    fields: Pick<BrowserVerificationReceipt, "checkedUrl" | "tabId" | "outcome" | "message">,
  ): BrowserVerificationReceipt {
    return Object.freeze({
      verificationId: randomUUID(),
      label,
      checkedAt: Date.now(),
      workspaceKey: context.workspaceKey,
      remoteSessionId: context.remoteSessionId,
      sessionId: context.sessionId,
      turnId: context.turnId!,
      browserId: context.browserId,
      browserGeneration: context.browserGeneration,
      ...fields,
      ...(fields.message ? { message: fields.message.slice(0, 2_000) } : {}),
    });
  }

  private verificationResourceScope(
    tab: ManagedTab,
    guest: GuestWebContents,
  ): BrowserVerificationResourceScope {
    return {
      windowId: tab.owner.windowId,
      guestId: guest.id,
      guestGeneration: tab.guestGeneration,
      documentGeneration: tab.verificationDocumentGeneration ?? 0,
      capabilityGeneration: tab.verificationCapabilityGeneration ?? 0,
    };
  }

  private async executeInternal(
    contextOrKey: BrowserGuestExecutionContext | string,
    command: BrowserCommand,
    signal?: AbortSignal,
  ): Promise<BrowserCommandResult> {
    const context =
      typeof contextOrKey === "string" ? normalizeLegacyContext(contextOrKey) : contextOrKey;
    this.log?.(
      `[browser-use] execute requestId=${context.requestId} browserId=${context.browserId} generation=${context.browserGeneration} windowId=${context.windowId} sessionId=${context.sessionId} method=${command.method}`,
    );

    if (this.runningRequests.has(context.requestId)) {
      // requestId cancelled and lifecycle cleanup of correlation key. same key Coverage will allow
      // Remove the mistake scope, and old finally Remove the new one that is still running entry. Repeated requests must fail before departure.
      return this.withMeta(
        {
          ok: false,
          error: {
            code: "duplicate_request_id",
            message: `browser requestId '${context.requestId}' is already running`,
            sideEffect: "none",
          },
          elapsedMs: 0,
        },
        context,
      );
    }

    if (command.method === "cancelRequest") {
      const cancelled = this.abortRequest(command.requestId, context);
      return this.withMeta({ ok: true, value: { cancelled }, elapsedMs: 0 }, context);
    }
    if (command.method === "turnEnded") {
      this.endTurn(context, command.turnId ?? context.turnId);
      return this.withMeta({ ok: true, elapsedMs: 0 }, context);
    }
    if (command.method === "closeSession") {
      this.closeSession(context);
      return this.withMeta({ ok: true, elapsedMs: 0 }, context);
    }

    const controller = new AbortController();
    const unlink = linkAbortSignal(signal, controller);
    const running: RunningRequest = { context, controller, dispatched: false };
    this.runningRequests.set(context.requestId, running);
    try {
      const result = await this.executeInScope(context, command, running);
      // A step that ran on a paused tab returns only its outcome (row 1376).
      return running.tabId &&
        this.credentialPaused(running.tabId) &&
        command.method !== "requestCredentialFill" &&
        result.error?.code !== "browser_access_paused"
        ? redactWhilePaused(result)
        : result;
    } finally {
      unlink();
      // Cleaning must be connected entry identity; Even if the future other entrance is wrong key, Old requests cannot be deleted.
      if (this.runningRequests.get(context.requestId) === running) {
        this.runningRequests.delete(context.requestId);
      }
      if (running.tabId) this.refreshRuntimeProtection(running.tabId);
    }
  }

  private async executeInScope(
    context: InternalExecutionContext,
    command: BrowserCommand,
    running: RunningRequest,
  ): Promise<BrowserCommandResult> {
    const startedAt = Date.now();
    if (running.controller.signal.aborted) {
      return this.cancelledResult(context, false, startedAt);
    }

    this.adoptRecoveredAgentTabs(context);
    // Observe admitted run changes only on existing native resources; no task state is owned here.
    for (const tab of this.ownedTabs(context)) {
      if (context.turnId && tab.verificationTurnId !== context.turnId) {
        tab.verificationTurnId = context.turnId;
        tab.verificationCapabilityGeneration = (tab.verificationCapabilityGeneration ?? 0) + 1;
      }
    }

    if (command.method === "list") {
      const ownedTabs = this.ownedTabs(context);
      this.logScopeDiagnostic("controlled-tab-scope-query", {
        request: browserScopeSnapshot(context),
        ownedCount: ownedTabs.length,
        candidates: [...this.tabs.values()].map((tab) => ({
          tab: browserScopeFingerprint(tab.tabId),
          origin: tab.origin,
          lifecycle: tab.lifecycle,
          sameScope: sameScope(tab.owner, context),
          owner: browserScopeSnapshot(tab.owner),
        })),
      });
      const tabs = await Promise.all(ownedTabs.map((tab) => this.summary(tab)));
      return this.withMeta({ ok: true, tabs, elapsedMs: Date.now() - startedAt }, context);
    }

    if (command.method === "listUserTabs") {
      const candidates = [...this.tabs.values()].filter((tab) => tab.origin === "user");
      this.logScopeDiagnostic("user-tab-scope-query", {
        request: browserScopeSnapshot(context),
        userTabCount: candidates.length,
        candidates: candidates.map((tab) => ({
          tab: browserScopeFingerprint(tab.tabId),
          origin: tab.origin,
          claimable: tab.claimable,
          lifecycle: tab.lifecycle,
          hasDiscoverablePage: this.hasDiscoverableUserPage(tab),
          matches: {
            window: tab.owner.windowId === context.windowId,
            workspace: tab.owner.workspaceKey === context.workspaceKey,
            remoteSession: (tab.owner.remoteSessionId ?? "") === (context.remoteSessionId ?? ""),
            session: tab.owner.sessionId === context.sessionId,
            canClaim: this.canClaimUserTab(tab, context),
          },
          owner: browserScopeSnapshot(tab.owner),
        })),
      });
      const userTabs = this.openUserTabs(context).map((tab) => this.userTabInfo(tab));
      return this.withMeta({ ok: true, userTabs, elapsedMs: Date.now() - startedAt }, context);
    }

    if (command.method === "nameSession") {
      this.sessionNames.set(scopeKey(context), command.name);
      return this.withMeta({ ok: true, elapsedMs: Date.now() - startedAt }, context);
    }

    if (command.method === "browserVisibilityGet") {
      return this.withMeta(
        {
          ok: true,
          value: this.visibilityByScope.get(scopeKey(context)) === true,
          elapsedMs: Date.now() - startedAt,
        },
        context,
      );
    }

    if (command.method === "browserVisibilitySet") {
      const key = scopeKey(context);
      this.visibilityByScope.set(key, command.visible);
      const active = this.activeTabByScope.get(key);
      const selected = active ? this.tabs.get(active) : this.ownedTabs(context).at(-1);
      this.onVisibilityChanged?.(command.visible, context, selected?.tabId, "agent");
      return this.withMeta({ ok: true, elapsedMs: Date.now() - startedAt }, context, selected);
    }

    if (command.method === "browserViewportSet") {
      const tab = this.resolveTab(context, command.tabId);
      if (!tab) return this.unavailableTabResult(context, command.tabId, startedAt);
      const viewport = { width: command.width, height: command.height };
      await this.setTabViewport(tab, viewport);
      this.selectTab(tab, true);
      this.onViewportChanged?.(viewport, tab.owner, tab.tabId);
      return this.withMeta({ ok: true, elapsedMs: Date.now() - startedAt }, context, tab);
    }

    if (command.method === "browserViewportReset") {
      const tab = this.resolveTab(context, command.tabId);
      if (!tab) return this.unavailableTabResult(context, command.tabId, startedAt);
      await this.resetTabViewport(tab);
      this.onViewportChanged?.(null, tab.owner, tab.tabId);
      return this.withMeta({ ok: true, elapsedMs: Date.now() - startedAt }, context, tab);
    }

    if (command.method === "recordingStatus" || command.method === "recordingCancel") {
      const entry = this.recordings.get(command.recordingId);
      if (!entry || !sameScope(entry.context, context)) {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "backend_unavailable",
              message: `browser recording '${command.recordingId}' is unavailable in this context`,
              sideEffect: "none",
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
        );
      }
      if ("tabId" in command && command.tabId && command.tabId !== entry.tabId) {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "backend_unavailable",
              message: `browser recording '${command.recordingId}' does not belong to tab '${command.tabId}'`,
              sideEffect: "none",
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
        );
      }
      if (command.method === "recordingCancel" && entry.status === "running") {
        entry.controller.abort(new DOMException("recording cancelled", "AbortError"));
        this.setRecordingTerminal(entry, "cancelled");
      }
      return this.withMeta(
        {
          ok: true,
          recording: this.snapshotRecording(entry),
          elapsedMs: Date.now() - startedAt,
        },
        context,
        this.tabs.get(entry.tabId),
      );
    }

    if (command.method === "activateTab") {
      const tab = this.tabs.get(command.tabId);
      if (!tab || tab.lifecycle === "closed" || !sameScope(tab.owner, context)) {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "backend_unavailable",
              message: `browser tab '${command.tabId}' is unavailable for activation. ${TAB_CONTEXT_RECOVERY_HINT}`,
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
        );
      }
      running.tabId = tab.tabId;
      this.refreshRuntimeProtection(tab.tabId);
      const guest = await this.ensureGuest(tab, running.controller.signal);
      if (!guest || safeBool(() => guest.isDestroyed(), true)) {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "backend_unavailable",
              message: `browser tab '${command.tabId}' could not be restored for activation`,
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
          tab,
        );
      }
      // previous tabs.get only when agent Created within Tab binding, renderer It may still show another page.
      // The activation must be atomially updated main selected Status, Notification origin renderer; renderer Only in that scope
      // At the front stage view, Background conversations can only record the activation, and can not take the current user session.
      this.selectTab(tab, true);
      return this.withMeta(
        {
          ok: true,
          tab: await this.summary(tab),
          elapsedMs: Date.now() - startedAt,
        },
        context,
        tab,
      );
    }

    if (command.method === "claimTab") {
      const candidate = this.tabs.get(command.tabId);
      this.logScopeDiagnostic("user-tab-claim", {
        request: browserScopeSnapshot(context),
        tab: browserScopeFingerprint(command.tabId),
        found: Boolean(candidate),
        ...(candidate
          ? {
              origin: candidate.origin,
              claimable: candidate.claimable,
              lifecycle: candidate.lifecycle,
              passesCanClaim: this.canClaimUserTab(candidate, context),
              owner: browserScopeSnapshot(candidate.owner),
            }
          : {}),
      });
      if (!candidate || !this.canClaimUserTab(candidate, context)) {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "backend_unavailable",
              message: `user browser tab '${command.tabId}' is unavailable or already claimed`,
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
        );
      }
      const tab = this.claimTab(candidate, context);
      running.tabId = tab.tabId;
      const guest = await this.ensureGuest(tab, running.controller.signal);
      if (!guest || safeBool(() => guest.isDestroyed(), true)) {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "backend_unavailable",
              message: `user browser tab '${command.tabId}' could not be restored for use`,
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
          tab,
        );
      }
      this.logScopeDiagnostic("user-tab-claim-result", {
        tab: browserScopeFingerprint(tab.tabId),
        owner: browserScopeSnapshot(tab.owner),
        sameScope: sameScope(tab.owner, context),
        claimable: tab.claimable,
        guestAttached: tab.guest === guest,
      });
      return this.withMeta(
        {
          ok: true,
          tab: await this.summary(tab),
          elapsedMs: Date.now() - startedAt,
        },
        context,
        tab,
      );
    }

    if (command.method === "finalizeTabs") {
      const keep = new Map(command.keep.map((item) => [item.tabId, item.status]));
      const unknown = [...keep.keys()].filter(
        (tabId) => !this.ownedTabs(context).some((tab) => tab.tabId === tabId),
      );
      if (unknown.length > 0) {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "backend_unavailable",
              message: `cannot finalize unknown tab(s): ${unknown.join(", ")}`,
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
        );
      }
      this.finalizeTabs(context, keep);
      return this.withMeta({ ok: true, elapsedMs: Date.now() - startedAt }, context);
    }

    if (command.method === "newTab") {
      const tab = this.createTab(context);
      running.tabId = tab.tabId;
      this.refreshRuntimeProtection(tab.tabId);
      const guest = await this.ensureGuest(tab, running.controller.signal);
      if (!guest) {
        const result = this.cancelledOrUnavailable(context, running, startedAt, tab);
        // newTab in ready ack Before failure, you can’t leave anything guest of provisional tab; Otherwise follow list/attach
        // It will consider a cancelled creation error to be still alive tab. close At the same time give renderer Delete the request and leave tombstone.
        await this.closeTabDurably(tab);
        return this.withMeta(result, context, tab, "closed");
      }
      // A new guest first loads about:blank. A navigation that starts before that initial document
      // settles can crash the guest renderer (seen with agent tabs in a task profile: SIGSEGV right
      // after goto, the tab then reappears blank). Wait for it, bounded, before the tab is handed out.
      // A guest that has not begun its first load also reports "not loading": settled means a
      // document started (a URL, or dom-ready) and loading stopped.
      let domReady = false;
      try {
        guest.on?.("dom-ready", () => {
          domReady = true;
        });
      } catch {
        // A guest without events is judged by its URL alone.
      }
      await waitForCondition(
        () =>
          !safeBool(() => guest.isLoading?.() ?? false, false) &&
          (domReady || safeStr(() => guest.getURL(), "") !== ""),
        NEW_TAB_INITIAL_LOAD_TIMEOUT_MS,
        running.controller.signal,
      );
      return this.withMeta(
        {
          ok: true,
          tab: await this.summary(tab),
          elapsedMs: Date.now() - startedAt,
        },
        context,
        tab,
      );
    }

    const tab = this.resolveTab(context, "tabId" in command ? command.tabId : undefined);
    if (!tab) {
      return this.withMeta(
        {
          ok: false,
          error: {
            code: "backend_unavailable",
            message:
              "tabId" in command && command.tabId
                ? `browser tab '${command.tabId}' is not visible in the current context. ${TAB_CONTEXT_RECOVERY_HINT}`
                : "browser tab is unavailable",
          },
          elapsedMs: Date.now() - startedAt,
        },
        context,
      );
    }
    running.tabId = tab.tabId;
    this.refreshRuntimeProtection(tab.tabId);

    // After a credential fill, only interactions that return no page content run until the user
    // resumes browser access (specs/browser-credential-fill-v153-row1376.md).
    // The pause covers every tab of the filled tab's storage profile.
    if (this.credentialPaused(tab.tabId) && !allowedWhileObservationPaused(command)) {
      return this.withMeta(browserAccessPausedResult(startedAt), context, tab);
    }
    // Recorded before dispatch, in the same synchronous step as the pause check: a credential fill
    // on a site where agent script ran is refused, so a planted listener cannot capture the value.
    this.recordAgentScript(tab, command);

    if (
      command.method === "consoleMessages" ||
      command.method === "networkRequests" ||
      command.method === "responseBody"
    ) {
      const result = await readBrowserPageLogs(
        (tab.pageLogs ??= new BrowserPageLogStore()),
        command,
      );
      return this.withMeta({ ...result, elapsedMs: Date.now() - startedAt }, context, tab);
    }

    if (command.method === "recordingStart") {
      const active = [...this.recordings.values()].find(
        (entry) => entry.tabId === tab.tabId && entry.status === "running",
      );
      if (active) {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "execution_error",
              message: `browser tab '${tab.tabId}' already has active recording '${active.id}'`,
              sideEffect: "none",
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
          tab,
        );
      }
      const entry = this.createRecordingEntry(context, tab);
      this.recordings.set(entry.id, entry);
      this.refreshRuntimeProtection(tab.tabId);
      const releaseCapture = this.holdCaptureWork(tab);
      void this.runRecording(entry, tab, command.options).catch((error: unknown) => {
        if (entry.status !== "running") return;
        if (
          entry.controller.signal.aborted &&
          entry.controller.signal.reason instanceof DOMException &&
          entry.controller.signal.reason.name === "TimeoutError"
        ) {
          this.setRecordingTerminal(entry, "failed", entry.controller.signal.reason.message);
        } else if (entry.controller.signal.aborted) {
          // Say why (surface invalidated, tab closed, turn ended…) instead of a bare "cancelled".
          const reason = entry.controller.signal.reason;
          this.setRecordingTerminal(
            entry,
            "cancelled",
            reason instanceof Error || reason instanceof DOMException ? reason.message : undefined,
          );
        } else {
          this.setRecordingTerminal(
            entry,
            "failed",
            error instanceof Error ? error.message : String(error),
          );
        }
      }).finally(releaseCapture);
      return this.withMeta(
        {
          ok: true,
          recording: this.snapshotRecording(entry),
          elapsedMs: Date.now() - startedAt,
        },
        context,
        tab,
      );
    }

    if (command.method === "getDialog") {
      return this.withMeta(
        {
          ok: true,
          dialog: this.pendingDialogs.get(tab.tabId) ?? null,
          elapsedMs: Date.now() - startedAt,
        },
        context,
        tab,
      );
    }
    if (command.method === "close") {
      await this.closeTabDurably(tab);
      return this.withMeta({ ok: true, elapsedMs: Date.now() - startedAt }, context, tab, "closed");
    }
    if (command.method === "finalize") {
      tab.lifecycle = command.deliverable === false ? "active" : "deliverable";
      return this.withMeta({ ok: true, elapsedMs: Date.now() - startedAt }, context, tab);
    }
    if (command.method === "markDeliverable") {
      tab.lifecycle = "deliverable";
      return this.withMeta({ ok: true, elapsedMs: Date.now() - startedAt }, context, tab);
    }
    if (command.method === "markHandoff") {
      tab.lifecycle = "handoff";
      return this.withMeta({ ok: true, elapsedMs: Date.now() - startedAt }, context, tab);
    }
    if (command.method === "playwrightWaitForTimeout") {
      // Confirmed before waiting tab; Wait not to touch the page, nor ask guest/CDP already attach.
      // turn/session/request abort must be finished in advance timer, Avoid cancelled sleep Continuing to occupy the life cycle.
      const completed = await waitForDelay(command.timeoutMs, running.controller.signal);
      if (!completed) {
        return this.withMeta(this.cancelledResult(context, false, startedAt), context, tab);
      }
      return this.withMeta({ ok: true, elapsedMs: Date.now() - startedAt }, context, tab);
    }
    if (
      command.method === "playwright" &&
      (command.action.name === "fileChooserSetFiles" ||
        (command.action.name === "waitForEvent" && command.action.event === "filechooser"))
    ) {
      // IAB backend Not supported filechooser; You can’t falsify success or make it normal DOM fill.
      return this.withMeta(
        {
          ok: false,
          error: {
            code: "capability_unsupported",
            message: "File uploads are not supported by iab",
          },
          elapsedMs: Date.now() - startedAt,
        },
        context,
        tab,
      );
    }
    if (command.method === "playwright" && command.action.name === "downloadPath") {
      const record = this.downloads.get(command.action.downloadId);
      if (!record || record.tabId !== tab.tabId) {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "backend_unavailable",
              message: "download is unavailable for this tab",
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
          tab,
        );
      }
      const status = await waitForCondition(
        // Playwright of download.path() Once the download is completed, it will return will-download The stage has been
        // savePath No means that the document is already safe to read, not to be read in advance resolve.
        () => record.state !== "pending",
        command.action.timeoutMs ?? 30_000,
        running.controller.signal,
      );
      if (status === "cancelled") {
        return this.withMeta(this.cancelledResult(context, false, startedAt), context, tab);
      }
      if (status === "timeout") {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "timeout",
              message: "Timeout waiting for download path",
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
          tab,
        );
      }
      if (record.state !== "completed") {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "execution_error",
              message: `download ${record.state}`,
              sideEffect: "uncertain",
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
          tab,
        );
      }
      return this.withMeta(
        { ok: true, value: record.path, elapsedMs: Date.now() - startedAt },
        context,
        tab,
      );
    }

    const guest = await this.ensureGuest(tab, running.controller.signal);
    if (!guest) return this.cancelledOrUnavailable(context, running, startedAt, tab);
    if (safeBool(() => guest.isDestroyed(), false)) {
      this.detachGuest(tab);
      return this.withMeta(
        {
          ok: false,
          error: {
            code: "backend_unavailable",
            message: "browser guest destroyed",
          },
          elapsedMs: Date.now() - startedAt,
        },
        context,
        tab,
      );
    }
    if ((tab.viewportOverride || tab.backgroundViewportFallback) && guest.getZoomFactor() !== 1)
      guest.setZoomFactor(1);
    const guestGeneration = tab.guestGeneration;
    const assertCurrentGuest = (): void => {
      if (tab.guestLifecycle === "detaching") {
        throw new Error("browser guest is detaching");
      }
      if (
        tab.guest !== guest ||
        tab.guestGeneration !== guestGeneration ||
        safeBool(() => guest.isDestroyed(), true)
      ) {
        throw new Error("browser guest changed before command dispatch");
      }
    };
    const sendCdpCommand = (method: string, params?: unknown, sessionId?: string) =>
      this.sendGuestCdpCommand(tab, guest, method, params, sessionId, assertCurrentGuest);

    // Attention supervision (row 1531): a leased sensitive step is rechecked against live
    // facts Main reads itself, right before it can act. Held steps never dispatch.
    if (context.attentionLease && isAttentionSensitiveBrowserCommand(command)) {
      const held = this.checkAttentionAtActuation(context, tab, command, startedAt);
      if (held) return held;
    }

    if (command.method === "requestCredentialFill") {
      const recording = [...this.recordings.values()].some(
        (entry) => entry.tabId === tab.tabId && entry.status === "running",
      );
      if (recording) {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "credential_fill_refused",
              message: "Stop the recording of this tab before a credential fill.",
              sideEffect: "none",
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
          tab,
        );
      }
      running.dispatched = true;
      const result = await this.credentialFill.request({
        tabId: tab.tabId,
        windowId: tab.owner.windowId,
        selector: command.selector,
        port: this.credentialFillPort(tab, guest),
        signal: running.controller.signal,
      });
      return this.withMeta(result, context, tab);
    }

    if (
      command.method === "playwright" &&
      command.action.name === "waitForEvent" &&
      command.action.event === "download"
    ) {
      const downloadId = await this.waitForDownload(
        tab.tabId,
        // The event is waiting 3s, But allow the calling party to extend the real download display to the maximum 120s.
        normalizePlaywrightTimeout(command.action.timeoutMs, 120_000),
        running.controller.signal,
      );
      if (!downloadId) {
        const result = running.controller.signal.aborted
          ? this.cancelledResult(context, false, startedAt)
          : {
              ok: false as const,
              error: {
                code: "timeout" as const,
                message: "Timeout waiting for download",
              },
              elapsedMs: Date.now() - startedAt,
            };
        return this.withMeta(result, context, tab);
      }
      return this.withMeta(
        {
          ok: true,
          value: { id: downloadId },
          elapsedMs: Date.now() - startedAt,
        },
        context,
        tab,
      );
    }

    if (command.method === "handleDialog") {
      try {
        assertCurrentGuest();
      } catch {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "backend_unavailable",
              message: "browser guest changed before command dispatch",
              sideEffect: "none",
            },
            elapsedMs: Date.now() - startedAt,
          },
          context,
          tab,
        );
      }
      running.dispatched = true;
      const execution = sendCdpCommand("Page.handleJavaScriptDialog", {
        accept: command.accept,
        ...(command.promptText !== undefined ? { promptText: command.promptText } : {}),
      })
        .then<BrowserCommandResult>(() => ({
          ok: true,
          elapsedMs: Date.now() - startedAt,
        }))
        .catch<BrowserCommandResult>((error: unknown) => ({
          ok: false,
          error: {
            code: "execution_error",
            message: error instanceof Error ? error.message : String(error),
          },
          elapsedMs: Date.now() - startedAt,
        }));
      const result = await raceBackendExecution(
        execution,
        running.controller.signal,
        command,
        startedAt,
      );
      if (result.ok) {
        this.pendingDialogs.delete(tab.tabId);
      }
      return this.withMeta(result, context, tab);
    }

    const screenshotCommand = isScreenshotCommand(command);
    const previousScreenshot = screenshotCommand
      ? this.inFlightScreenshots.get(tab.tabId)
      : undefined;
    if (previousScreenshot && this.isInFlightScreenshotAlive(previousScreenshot)) {
      const elapsedMs = Date.now() - previousScreenshot.startedAt;
      this.log?.(
        `[browser-use] screenshot rejected tabId=${tab.tabId} requestId=${context.requestId} pendingRequestId=${previousScreenshot.requestId} pendingMs=${elapsedMs}`,
      );
      return this.withMeta(
        {
          ok: false,
          error: {
            code: "timeout",
            message:
              "A previous screenshot for this browser tab is still completing after timeout. " +
              "Wait before retrying, or reopen the tab if it does not recover.",
            sideEffect: "none",
          },
          elapsedMs: Date.now() - startedAt,
        },
        context,
        tab,
      );
    }
    const abandonedCaptures = screenshotCommand
      ? (this.abandonedScreenshotCaptures.get(tab.tabId) ?? 0)
      : 0;
    if (screenshotCommand && abandonedCaptures >= MAX_ABANDONED_SCREENSHOT_CAPTURES) {
      // Unfinished bottom capture It has reached the hard threshold: no longer overlap new ones pending CDP command, Fast failure
      // and call for reopen tab; previous capture It is automatically recycled and can be recovered without artificial intervention.
      this.log?.(
        `[browser-use] screenshot rejected tabId=${tab.tabId} requestId=${context.requestId} abandonedCaptures=${abandonedCaptures}`,
      );
      return this.withMeta(
        {
          ok: false,
          error: {
            code: "timeout",
            message:
              `${abandonedCaptures} previous screenshot captures for this browser tab are still ` +
              "stuck in the backend after timeout. Reopen the tab to recover.",
            sideEffect: "none",
          },
          elapsedMs: Date.now() - startedAt,
        },
        context,
        tab,
      );
    }
    if (previousScreenshot) {
      // The whole capture When the window is hidden, 30s watchdog Death but the bottom execution never
      // settle, tracker It cannot be cleaned tab The following images are all 0ms The second rejected tab (Production Diaries
      // pendingMs The high 120s). The order has been returned or has been abort The hanging picture is seen as a dead article,
      // replaced by the new request; cleaned by entry identity Wait, it is late settle No new request will be deleted.
      this.log?.(
        `[browser-use] screenshot superseded stale pending tabId=${tab.tabId} requestId=${context.requestId} pendingRequestId=${previousScreenshot.requestId} pendingMs=${Date.now() - previousScreenshot.startedAt}`,
      );
    }

    const verificationScope =
      command.method === "evaluate" && command.verificationLabel && context.turnId
        ? this.verificationResourceScope(tab, guest)
        : undefined;
    const verificationUrl = verificationScope ? safeStr(() => guest.getURL(), "") : "";
    const execution = screenshotCommand
      ? this.executeScreenshotWithPreparedSurface(
          context,
          tab,
          guest,
          command,
          running,
          startedAt,
          assertCurrentGuest,
          sendCdpCommand,
        )
      : isPointerLocatorCommand(command)
        ? this.executePointerLocatorWithPreparedSurface(
            context, tab, guest, command, running, startedAt, assertCurrentGuest, sendCdpCommand,
          )
        : (async () => {
          const lease = await this.acquireGuestFocus(tab, guest, assertCurrentGuest);
          try {
            assertCurrentGuest();
            return await executeBrowserCommandOnView(
              this.toControlledView(
                guest,
                Boolean(tab.viewportOverride || tab.backgroundViewportFallback),
                undefined,
                assertCurrentGuest,
                sendCdpCommand,
              ),
              command,
              { signal: running.controller.signal, accountAction: accountActionContextOf(context, tab, command) },
            );
          } finally {
            await lease.release();
          }
        })();
    if (!screenshotCommand && !isPointerLocatorCommand(command)) running.dispatched = true;
    if (screenshotCommand) {
      const tracked: InFlightScreenshot = {
        execution,
        requestId: context.requestId,
        startedAt: Date.now(),
      };
      this.inFlightScreenshots.set(tab.tabId, tracked);
      this.refreshRuntimeProtection(tab.tabId);
      const clearTrackedScreenshot = () => {
        if (this.inFlightScreenshots.get(tab.tabId) !== tracked) return;
        this.inFlightScreenshots.delete(tab.tabId);
        this.refreshRuntimeProtection(tab.tabId);
        this.log?.(
          `[browser-use] screenshot backend settled tabId=${tab.tabId} requestId=${context.requestId} elapsedMs=${Date.now() - tracked.startedAt}`,
        );
      };
      // At the same time provided fulfilled/rejected handler, Avoid only calling finally Untreated derivatives rejection.
      void execution.then(clearTrackedScreenshot, clearTrackedScreenshot);
    }
    const result = await raceBackendExecution(
      execution,
      running.controller.signal,
      command,
      startedAt,
    );
    if (verificationScope && command.method === "evaluate" && command.verificationLabel) {
      const currentScope = this.verificationResourceScope(tab, guest);
      const stale =
        tab.guest !== guest ||
        safeBool(() => guest.isDestroyed(), true) ||
        tab.lifecycle === "closed" ||
        tab.guestLifecycle !== "attached" ||
        tab.loading ||
        !sameScope(tab.owner, context) ||
        tab.verificationTurnId !== context.turnId ||
        JSON.stringify(currentScope) !== JSON.stringify(verificationScope) ||
        safeStr(() => guest.getURL(), "") !== verificationUrl;
      const cancelled = running.controller.signal.aborted || result.error?.code === "cancelled";
      const outcome = cancelled
        ? "cancelled"
        : stale
          ? "stale"
          : !result.ok
            ? "error"
            : result.value === true
              ? "passed"
              : result.value === false
                ? "failed"
                : "error";
      const message = cancelled
        ? "Verification was cancelled."
        : stale
          ? "The checked document changed during verification."
          : !result.ok
            ? result.error?.message
            : typeof result.value !== "boolean"
              ? "Verification must return a boolean."
              : undefined;
      const receipt = this.makeVerification(context, command.verificationLabel, {
        tabId: tab.tabId,
        checkedUrl: verificationUrl,
        outcome,
        message,
      });
      result.verification =
        stale || cancelled ? receipt : this.verificationAuthority.issue(receipt, verificationScope);
    }
    return this.withMeta(result, context, tab);
  }

  private acquireGuestFocus(
    tab: ManagedTab, guest: GuestWebContents, assertCurrentGuest: () => void,
    visible = isGuestVisibleToUser(tab.visibleToUser, this.resolveOwnerWindow?.(tab.owner.windowId)),
  ) {
    const controller = (tab.focusEmulation ??= new BrowserGuestFocusEmulationController());
    return controller.acquire(
      (method, params) => {
        if (params.enabled) return this.sendGuestCdpCommand(tab, guest, method, params, undefined, assertCurrentGuest);
        if (tab.guest !== guest || !safeBool(() => guest.debugger.isAttached(), false)) return Promise.resolve();
        return this.sendGuestCdpCommandRaw(tab, guest, method, params);
      },
      { visibleToUser: visible || tab.humanPickingActive === true },
    );
  }

  /** Main alone maps a live execution lease to its retained human shell. */
  private claimedHumanSurfaceScope(tab: ManagedTab, context: InternalExecutionContext):
    { remoteSessionId?: string; surfaceOwnerSessionId?: string } {
    const scope = context.remoteSessionId ? { remoteSessionId: context.remoteSessionId } : {};
    if (!tab.claimedByAgent || !tab.userOwner) return scope;
    const user = tab.userOwner;
    if (!sameScope(tab.owner, context) || user.windowId !== context.windowId ||
      user.workspaceKey !== context.workspaceKey ||
      (user.remoteSessionId ?? "") !== (context.remoteSessionId ?? "") || !user.sessionId.trim()) {
      throw new Error("claimed human browser surface owner changed");
    }
    return { ...scope, surfaceOwnerSessionId: user.sessionId };
  }

  /** Compose the exact guest while the unchanged locator checks real frame stability. */
  private async executePointerLocatorWithPreparedSurface(
    context: InternalExecutionContext,
    tab: ManagedTab,
    guest: GuestWebContents,
    command: Extract<BrowserCommand, { method: "playwright" }>,
    running: RunningRequest,
    startedAt: number,
    assertCurrentGuest: () => void,
    sendCdpCommand: ControlledView["cdp"]["send"],
  ): Promise<BrowserCommandResult> {
    if (command.action.name !== "locator") throw new Error("pointer locator command required");
    const action = command.action;
    const deadline = Date.now() + normalizePlaywrightTimeout(action.timeoutMs);
    const documentGeneration = tab.verificationDocumentGeneration;
    const preparation = new AbortController();
    const cancelPreparation = () => preparation.abort(running.controller.signal.reason);
    const preparationTimer = setTimeout(() => preparation.abort(), Math.max(0, deadline - Date.now()));
    running.controller.signal.addEventListener("abort", cancelPreparation, { once: true });
    if (running.controller.signal.aborted) cancelPreparation();
    let lease: BrowserScreenshotSurfaceLease | undefined;
    let dispatched = false;
    let result: BrowserCommandResult | undefined;
    let cleanupError: unknown;
    const assertAdmitted = () => {
      assertCurrentGuest();
      if (
        preparation.signal.aborted || running.controller.signal.aborted ||
        tab.lifecycle === "closed" || !sameScope(tab.owner, context) ||
        tab.verificationDocumentGeneration !== documentGeneration ||
        tab.owner.browserGeneration !== context.browserGeneration
      ) throw new Error("browser pointer surface admission changed");
    };
    try {
      const coordinator = this.screenshotSurfaceCoordinator;
      if (!coordinator) throw new Error("browser pointer surface coordinator is unavailable");
      assertAdmitted();
      // Discovery can enqueue fallback metrics itself, so it precedes the existing queue.
      const viewport = await this.readTabViewport(tab);
      assertAdmitted();
      await this.enqueueViewportMutation(tab, async () => {
        const cancelForInvalidation = () => running.controller.abort(lease?.invalidated?.reason);
        try {
          assertAdmitted();
          lease = await coordinator.prepare({
            ...this.claimedHumanSurfaceScope(tab, context),
            requestId: context.requestId,
            windowId: context.windowId,
            workspaceKey: context.workspaceKey,
            sessionId: context.sessionId,
            browserId: context.browserId,
            browserGeneration: context.browserGeneration,
            tabId: tab.tabId,
            webContentsId: guest.id,
            viewport,
            viewportMode: tab.viewportOverride || tab.backgroundViewportFallback ? "emulated" : "natural",
            signal: preparation.signal,
          });
          assertAdmitted();
          if (lease.webContentsId !== guest.id || lease.invalidated?.aborted)
            throw new Error("browser pointer surface was invalidated before dispatch");
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error("browser pointer surface preparation timed out");
          // Abort preparation while acquiring; after acquisition retain the lease until executor settlement.
          clearTimeout(preparationTimer);
          running.controller.signal.removeEventListener("abort", cancelPreparation);
          lease.invalidated?.addEventListener("abort", cancelForInvalidation, { once: true });
          if (lease.invalidated?.aborted) cancelForInvalidation();
          if (running.controller.signal.aborted) throw new Error("browser pointer surface cancelled before dispatch");
          running.dispatched = dispatched = true;
          const focusLease = await this.acquireGuestFocus(tab, guest, assertCurrentGuest);
          try {
            result = await executeBrowserCommandOnView(
              this.toControlledView(
                guest, Boolean(tab.viewportOverride || tab.backgroundViewportFallback),
                undefined, assertCurrentGuest, sendCdpCommand,
              ),
              { ...command, action: { ...action, timeoutMs: remaining } },
              { signal: running.controller.signal, accountAction: accountActionContextOf(context, tab, command) },
            );
          } finally {
            await focusLease.release();
          }
        } finally {
          lease?.invalidated?.removeEventListener("abort", cancelForInvalidation);
          try { lease?.release(); } catch (error) { cleanupError = error; }
          lease = undefined;
        }
      });
      if (!result) throw new Error("browser pointer action did not produce a result");
    } catch (error) {
      const cancelled = running.controller.signal.aborted;
      const timedOut = preparation.signal.aborted && !cancelled;
      result = {
        ok: false,
        error: {
          code: cancelled ? "cancelled" : timedOut ? "timeout" : "backend_unavailable",
          message: cancelled ? "browser pointer action cancelled" : timedOut
            ? "browser pointer surface preparation timed out"
            : error instanceof Error ? error.message : String(error),
          sideEffect: dispatched ? "uncertain" : "none",
        },
        elapsedMs: Date.now() - startedAt,
      };
    } finally {
      clearTimeout(preparationTimer);
      running.controller.signal.removeEventListener("abort", cancelPreparation);
    }
    if (cleanupError) {
      const primary = result?.error?.message;
      return {
        ok: false,
        error: {
          code: result?.error?.code ?? "execution_error",
          message: `${primary ? `${primary}; ` : ""}browser pointer surface cleanup failed: ${
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
          }`,
          sideEffect: dispatched ? "uncertain" : "none",
        },
        elapsedMs: Date.now() - startedAt,
      };
    }
    return result!;
  }

  /**
   * renderer of logical viewport ready Only to prove CSS The coordinate is correct; with display scaling a
   * down Fit Preview may only be 800×450 raster, CDP It will be placed on 1280×720. main Read directly
   * has been synthesized guest surface, Return to Logic viewport; This has not been triggered V8 FATAL of renderer
   * `<webview>.capturePage()` Not changing page layout, not changing page DPR or interaction metrics.
   */
  private async executeScreenshotWithPreparedSurface(
    context: InternalExecutionContext,
    tab: ManagedTab,
    guest: GuestWebContents,
    command: BrowserCommand,
    running: RunningRequest,
    startedAt: number,
    assertCurrentGuest: () => void,
    sendCdpCommand: ControlledView["cdp"]["send"],
  ): Promise<BrowserCommandResult> {
    let lease: BrowserScreenshotSurfaceLease | undefined;
    try {
      const screenshotSurfaceCoordinator = this.screenshotSurfaceCoordinator;
      if (!screenshotSurfaceCoordinator) {
        throw new Error("browser screenshot surface coordinator is unavailable");
      }
      const viewport = await this.readTabViewport(tab);
      let result: BrowserCommandResult | undefined;

      // cannot first acquire activity, Again the line viewport mutation: The pre-order resize/CDP when it is,
      // owner + guest They will be on the back of the team capture, The longest burning 35s. surface Ready for this time
      // viewport After the critical zone starts, make sure that activity Covering the real prepare + raster The life cycle.
      await this.enqueueViewportMutation(tab, async () => {
        lease = await screenshotSurfaceCoordinator.prepare({
          ...this.claimedHumanSurfaceScope(tab, context),
          requestId: context.requestId,
          windowId: context.windowId,
          workspaceKey: context.workspaceKey,
          sessionId: context.sessionId,
          browserId: context.browserId,
          browserGeneration: context.browserGeneration,
          tabId: tab.tabId,
          webContentsId: guest.id,
          viewport,
          // of nature viewport Not installed metrics; cannot allow renderer The temporary Fit Expanded guest Planning and trigger web page rearrangement.
          viewportMode:
            tab.viewportOverride || tab.backgroundViewportFallback ? "emulated" : "natural",
          signal: running.controller.signal,
        });
        if (
          running.controller.signal.aborted ||
          tab.guest !== guest ||
          guest.isDestroyed() ||
          lease.webContentsId !== guest.id
        ) {
          throw new Error("browser guest changed while preparing screenshot surface");
        }
        const invalidationError = readScreenshotSurfaceInvalidation(lease.invalidated);
        if (invalidationError) throw invalidationError;
        // Normal fallback Also used temporary responsive surface, Requirements to the host after the increase native raster.
        // The ordinary model will not be written viewport; The Heat zoom Changes in the same time mutation Inner sync, not just waiting idle to re-connect.
        if (tab.backgroundViewportFallback) {
          const desktopZoom = guest.hostWebContents?.getZoomFactor();
          if (
            !guest.debugger.isAttached() ||
            tab.guestCdpRestoreFlight ||
            (tab.appliedViewportScale ?? 1) !== normalizeDesktopZoomMetricsScale(desktopZoom)
          ) {
            await this.sendGuestCdpCommand(
              tab,
              guest,
              "Emulation.setDeviceMetricsOverride",
              buildViewportMetricsOverride(tab.backgroundViewportFallback, desktopZoom),
            );
          }
        }
        const normalizedScreenshot = Boolean(
          tab.viewportOverride || tab.backgroundViewportFallback,
        );
        // With display scaling plus a desktop zoom above 100%, renderer Even if the report
        // surfaceScale=1, CDP They will still be smaller native raster The cycle is placed in the target size.
        // After increasing compensation viewport Screenshots must also be read surface, Again united CSS px.
        const captureViewportScreenshot =
          normalizedScreenshot &&
          (lease.surfaceScale < 0.999 ||
            (tab.appliedViewportScale ?? tab.desktopZoomFactor ?? 1) > 1)
            ? async (): Promise<string | undefined> => {
                if (!this.resizeScreenshotToCssPixels) {
                  throw new Error("browser screenshot CSS pixel normalizer is unavailable");
                }
                const surface = await guest.capturePage();
                const surfacePng = surface.toPNG();
                if (surfacePng.byteLength === 0) return undefined;
                return this.resizeScreenshotToCssPixels(surfacePng.toString("base64"), viewport);
              }
            : undefined;
        running.dispatched = true;
        // owner After the window is hidden, the compositor no longer composites any guest frame
        // and the prepare Transparency of the stage bootstrap Again in renderer ready Released in advance, full capture
        // Only wait for the user to reopen the window until he gets the link (only in the log) tray-show after agreement 140ms
        // Finished, the rest all 30s watchdog sentenced to death). capture Temporary transparency during the life cycle presentation
        // (showInactive + opacity 0, The user is not visible) to initiate; at the same time capture Competitions must be fast
        // abort / there are boundaries deadline — suspended execution sets
        // viewport mutation the team and in-flight
        // and killed together, mutation It cannot live longer than the request itself.
        const visible = isGuestVisibleToUser(tab.visibleToUser, this.resolveOwnerWindow?.(context.windowId));
        const capturePresentation = this.startHiddenWindowCapturePresentation(context, guest);
        try {
          // and activity pump The same limitation: showInactive after Viz surface Created with turn Reading will go back
          // UnknownVizError. First, the unified boundary presentation grace
          // start again capture — normalization
          // The Route (The Route) tab)of guest.capturePage() They are equally sensitive to that.
          if (
            capturePresentation &&
            !(await waitForDelay(
              TRANSPARENT_WINDOW_PRESENTATION_GRACE_MS,
              running.controller.signal,
            ))
          ) {
            throw new Error("browser screenshot capture cancelled during presentation grace");
          }
          // native capture not passed sendCdpCommand, We must also wait idle detach after the metrics to recover.
          if (!guest.debugger.isAttached() || tab.guestCdpRestoreFlight) {
            await this.ensureGuestCdpAttached(tab, guest);
          }
          const focusLease = await this.acquireGuestFocus(tab, guest, assertCurrentGuest, visible);
          try {
            const captureExecution = executeBrowserCommandOnView(
              this.toControlledView(
                guest,
                normalizedScreenshot,
                captureViewportScreenshot,
                assertCurrentGuest,
                sendCdpCommand,
              ),
              command,
              { signal: running.controller.signal },
            );
            result = await this.settleScreenshotCapture(
              captureExecution,
              running.controller.signal,
              context,
              startedAt,
              tab.tabId,
              capturePresentation ? HIDDEN_WINDOW_CAPTURE_DEADLINE_MS : undefined,
            );
          } finally {
            await focusLease.release();
          }
        } finally {
          capturePresentation?.release();
        }
        const lateInvalidationError = readScreenshotSurfaceInvalidation(lease.invalidated);
        if (lateInvalidationError) throw lateInvalidationError;
      });
      if (!result) throw new Error("browser screenshot did not produce a result");
      return result;
    } catch (error) {
      const cancelled = running.controller.signal.aborted;
      return {
        ok: false,
        error: {
          code: cancelled ? "cancelled" : "backend_unavailable",
          message: cancelled
            ? "browser screenshot surface preparation cancelled"
            : error instanceof Error
              ? error.message
              : String(error),
          sideEffect: "none",
        },
        elapsedMs: Date.now() - startedAt,
      };
    } finally {
      lease?.release();
    }
  }

  /** When the window is hidden capture Create one-time transparency presentation; The window is visible or the capacity is not injected no-op. */
  private startHiddenWindowCapturePresentation(
    context: InternalExecutionContext,
    guest: GuestWebContents,
  ): TransparentWindowBootstrap | undefined {
    if (!this.resolveOwnerWindow) return undefined;
    const win = this.resolveOwnerWindow(context.windowId);
    if (!win) return undefined;
    return (
      startBrowserScreenshotTransparentWindowBootstrap({
        win,
        enabled: true,
        windowId: context.windowId,
        webContentsId: guest.id,
        requestId: context.requestId,
        log: this.log,
      }) || undefined
    );
  }

  /**
   * capture Unified Export of Balance: execution, request abort, There are optional boundaries deadline Three are first calculated.
   * Hidden window and upward 30s cancelRequest In the scene execution It may never fall down; not wait for it,
   * guaranteed viewport mutation The team and in-flight The seat is released on request. abort/deadline The first time winning
   * The bottom CDP command Still in Chromium within pending, counted abandonedScreenshotCaptures The hard limit.
   */
  private async settleScreenshotCapture(
    execution: Promise<BrowserCommandResult>,
    signal: AbortSignal,
    context: InternalExecutionContext,
    startedAt: number,
    tabId: string,
    deadlineMs?: number,
  ): Promise<BrowserCommandResult> {
    return await new Promise<BrowserCommandResult>((resolve) => {
      let settled = false;
      const finish = (result: BrowserCommandResult): boolean => {
        if (settled) return false;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(result);
        return true;
      };
      const onAbort = () => {
        if (
          finish({
            ok: false,
            error: {
              code: "cancelled",
              message: "browser screenshot capture cancelled",
              sideEffect: "none",
            },
            elapsedMs: Date.now() - startedAt,
          })
        ) {
          this.abandonBackendCapture(tabId, execution);
        }
      };
      const timer =
        deadlineMs !== undefined
          ? setTimeout(() => {
              this.log?.(
                `[browser-use] hidden window capture deadline exceeded requestId=${context.requestId} windowId=${context.windowId} deadlineMs=${deadlineMs}`,
              );
              if (
                finish({
                  ok: false,
                  error: {
                    code: "timeout",
                    message: `browser screenshot capture timed out after ${deadlineMs}ms while the window was hidden`,
                    sideEffect: "none",
                  },
                  elapsedMs: Date.now() - startedAt,
                })
              ) {
                this.abandonBackendCapture(tabId, execution);
              }
            }, deadlineMs)
          : undefined;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
      execution.then(finish, (error: unknown) =>
        finish({
          ok: false,
          error: {
            code: "execution_error",
            message: error instanceof Error ? error.message : String(error),
          },
          elapsedMs: Date.now() - startedAt,
        }),
      );
    });
  }

  /** Track abandoned captures where background execution continues; resources are recycled automatically. */
  private abandonBackendCapture(tabId: string, execution: Promise<BrowserCommandResult>): void {
    this.abandonedScreenshotCaptures.set(
      tabId,
      (this.abandonedScreenshotCaptures.get(tabId) ?? 0) + 1,
    );
    this.refreshRuntimeProtection(tabId);
    execution.then(
      () => this.releaseAbandonedBackendCapture(tabId),
      () => this.releaseAbandonedBackendCapture(tabId),
    );
  }

  private releaseAbandonedBackendCapture(tabId: string): void {
    const count = this.abandonedScreenshotCaptures.get(tabId);
    if (count === undefined) return;
    if (count <= 1) this.abandonedScreenshotCaptures.delete(tabId);
    else this.abandonedScreenshotCaptures.set(tabId, count - 1);
    this.refreshRuntimeProtection(tabId);
  }

  private recordingNow(): number {
    return this.residencyOptions.recording?.now?.() ?? Date.now();
  }

  /**
   * Is the screenshots suspended still alive: the corresponding command is still in execution ( runningRequests There is no abort of the article).
   * The item has disappeared indicates that the command has already
   * returned (typically 30s watchdog and sentenced to death execution
   * suspended — the dead place.
   */
  private isInFlightScreenshotAlive(tracked: InFlightScreenshot): boolean {
    const running = this.runningRequests.get(tracked.requestId);
    return running !== undefined && !running.controller.signal.aborted;
  }

  private createRecordingEntry(
    context: InternalExecutionContext,
    tab: ManagedTab,
  ): BrowserRecordingEntry {
    const now = this.recordingNow();
    return {
      id: `iab-recording:${randomUUID()}`,
      context: { ...context },
      tabId: tab.tabId,
      controller: new AbortController(),
      status: "running",
      phase: "preparing",
      progress: 0,
      startedAt: now,
      updatedAt: now,
    };
  }

  private snapshotRecording(entry: BrowserRecordingEntry): BrowserRecordingJob {
    return {
      id: entry.id,
      status: entry.status,
      phase: entry.phase,
      progress: entry.progress,
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
      ...(entry.artifact ? { artifact: { ...entry.artifact } } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    };
  }

  private setRecordingPhase(
    entry: BrowserRecordingEntry,
    phase: Extract<BrowserRecordingJob["phase"], "capturing" | "finalizing">,
  ): void {
    if (entry.status !== "running") return;
    entry.phase = phase;
    entry.progress = phase === "capturing" ? 0.1 : 0.9;
    entry.updatedAt = this.recordingNow();
    this.refreshRuntimeProtection(entry.tabId);
  }

  private setRecordingTerminal(
    entry: BrowserRecordingEntry,
    status: Extract<BrowserRecordingJob["status"], "completed" | "failed" | "cancelled">,
    error?: string,
  ): void {
    entry.status = status;
    entry.phase = status;
    entry.progress = status === "completed" ? 1 : entry.progress;
    entry.updatedAt = this.recordingNow();
    if (error) entry.error = error;
    else delete entry.error;
    if (!entry.cleanupTimer) {
      entry.cleanupTimer = setTimeout(() => {
        this.recordings.delete(entry.id);
        if (entry.artifact?.path) {
          void rm(entry.artifact.path, { force: true }).catch(() => undefined);
        }
      }, RECORDING_RESULT_TTL_MS);
      entry.cleanupTimer.unref?.();
    }
    this.refreshRuntimeProtection(entry.tabId);
  }

  private abortRecordings(
    predicate: (entry: BrowserRecordingEntry) => boolean,
    reason: string,
  ): void {
    for (const entry of this.recordings.values()) {
      if (entry.status !== "running" || !predicate(entry)) continue;
      entry.controller.abort(new DOMException(reason, "AbortError"));
      this.setRecordingTerminal(entry, "cancelled", reason);
    }
  }

  /**
   * A deleted thread takes its browser recordings with it (row 3212,
   * specs/task-history-deletion.md): a running capture is aborted, a terminal result loses its
   * result-TTL grace, and the video artifact is removed right away. Other tasks' recordings are
   * never touched.
   */
  forgetTaskRecordings(taskIds: readonly string[]): void {
    if (taskIds.length === 0) return;
    const ids = new Set(taskIds);
    const entries = new Map<ForgettableRecording, BrowserRecordingEntry>();
    for (const entry of this.recordings.values()) {
      if (!ids.has(entry.context.sessionId)) continue;
      entries.set(
        {
          ownerTaskId: entry.context.sessionId,
          running: entry.status === "running",
          artifactPath: entry.artifact?.path,
        },
        entry,
      );
    }
    purgeTaskRecordings([...entries.keys()], ids, {
      abortRunning: (recording) => {
        const entry = entries.get(recording);
        if (entry && entry.status === "running") {
          entry.controller.abort(
            new DOMException("browser recording removed with its thread", "AbortError"),
          );
          this.setRecordingTerminal(entry, "cancelled", "browser recording removed with its thread");
        }
      },
      forgetEntry: (recording) => {
        const entry = entries.get(recording);
        if (!entry) return;
        if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
        this.recordings.delete(entry.id);
      },
      removeArtifact: (path) => {
        void rm(path, { force: true }).catch(() => undefined);
      },
    });
  }

  private async runRecording(
    entry: BrowserRecordingEntry,
    tab: ManagedTab,
    rawOptions?: BrowserRecordingOptions,
  ): Promise<void> {
    const signal = entry.controller.signal;
    const options = rawOptions ?? {};
    const viewport = options.viewport ?? DEFAULT_AGENT_BROWSER_VIEWPORT;
    const fps = options.fps ?? 25;
    const maxDurationMs = options.maxDurationMs ?? 60_000;
    const settleMs = options.settleMs ?? 300;
    assertViewportOverride(viewport);

    const guest = await this.ensureGuest(tab, signal);
    if (!guest || guest.isDestroyed()) throw new Error("browser guest unavailable for recording");
    // The recording is temporarily rewrite tab viewport override Go in exchange 100% surface; Write the value prior to recording.
    const previousViewport = tab.viewportOverride ? { ...tab.viewportOverride } : undefined;
    let lease: BrowserScreenshotSurfaceLease | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.setTabViewport(tab, viewport);
      // Only change CDP metrics not synchronized renderer Carried in WebView The free size frame; Customized recording
      // viewport It will continue to use the old DOM bounds, Finally or not prepare Overtime, or becoming confused from reducing the surface to enlarge.
      this.onViewportChanged?.(viewport, tab.owner, tab.tabId);
      const coordinator = this.screenshotSurfaceCoordinator;
      if (!coordinator) throw new Error("browser recording surface coordinator is unavailable");
      lease = await coordinator.prepare({
        ...this.claimedHumanSurfaceScope(tab, entry.context),
        requestId: `recording:${entry.id}`,
        windowId: entry.context.windowId,
        workspaceKey: entry.context.workspaceKey,
        sessionId: entry.context.sessionId,
        browserId: entry.context.browserId,
        browserGeneration: entry.context.browserGeneration,
        tabId: tab.tabId,
        webContentsId: guest.id,
        viewport,
        surfaceScaleMode: "unscaled",
        signal,
        activityTimeoutMs: maxDurationMs + 30_000,
      });
      if (!lease || lease.webContentsId !== guest.id) {
        throw new Error("browser guest changed while preparing recording surface");
      }
      const invalidationError = readScreenshotSurfaceInvalidation(lease.invalidated);
      if (invalidationError) throw invalidationError;
      const invalidateRecording = () =>
        entry.controller.abort(
          lease?.invalidated?.reason instanceof Error
            ? lease.invalidated.reason
            : new Error("browser recording surface invalidated"),
        );
      lease.invalidated?.addEventListener("abort", invalidateRecording, { once: true });
      timeout = setTimeout(
        () =>
          entry.controller.abort(new DOMException("browser recording timed out", "TimeoutError")),
        maxDurationMs,
      );
      const guestGeneration = tab.guestGeneration;
      const assertCurrentGuest = (): void => {
        if (tab.guestLifecycle === "detaching") {
          throw new Error("browser guest is detaching");
        }
        if (
          tab.guest !== guest ||
          tab.guestGeneration !== guestGeneration ||
          safeBool(() => guest.isDestroyed(), true)
        ) {
          throw new Error("browser guest changed before recording dispatch");
        }
      };
      const view = this.toControlledView(
        guest,
        true,
        undefined,
        assertCurrentGuest,
        (method, params, sessionId) =>
          this.sendGuestCdpCommand(tab, guest, method, params, sessionId, assertCurrentGuest),
      );
      if (options.showCursor !== false) await this.installRecordingCursorOverlay(guest);
      const createRecorder = this.residencyOptions.recording?.createRecorder;
      if (!createRecorder) throw new Error("browser WebM recorder is unavailable");
      entry.artifact = await recordBrowserVideo({
        targetFrame: guest.mainFrame,
        tempRoot: this.residencyOptions.recording?.tempRoot ?? tmpdir(),
        recordingId: entry.id.replace(/[^A-Za-z0-9._-]/gu, "-"),
        viewport,
        fps,
        signal,
        onPhase: (phase) => this.setRecordingPhase(entry, phase),
        onCaptureComplete: () => {
          // maxDurationMs Only restrict the page view; coding is the end stage, and it is not possible to kill a full-fledged video.
          if (timeout) {
            clearTimeout(timeout);
            timeout = undefined;
          }
          lease?.release();
        },
        executeScenario: async () => {
          if (settleMs > 0 && !(await waitForDelay(settleMs, signal))) throw abortError();
          await this.executeRecordingActions(view, options.actions ?? [], signal, viewport);
        },
        createRecorder,
      });
      this.setRecordingTerminal(entry, "completed");
    } finally {
      if (timeout) clearTimeout(timeout);
      if (options.showCursor !== false) await this.removeRecordingCursorOverlay(guest);
      // lease.release() Returning at a moment surface The proportion, tab own viewport override will
      // Stay on the recording size and the subsequent preview and screens are recorded viewport The recording is temporary loan and must be refunded.
      await this.restoreRecordingViewport(tab, previousViewport).catch(() => undefined);
      lease?.release();
    }
  }

  /** Repeated during recording tab viewport Return to the recording status. */
  private async restoreRecordingViewport(
    tab: ManagedTab,
    previous: BrowserViewportSize | undefined,
  ): Promise<void> {
    if (tab.lifecycle === "closed") return;
    if (previous) {
      await this.setTabViewport(tab, previous);
      this.onViewportChanged?.(previous, tab.owner, tab.tabId);
      return;
    }
    await this.resetTabViewport(tab);
    this.onViewportChanged?.(null, tab.owner, tab.tabId);
  }

  private async executeRecordingActions(
    view: ControlledView,
    actions: BrowserRecordingAction[],
    signal: AbortSignal,
    viewport: BrowserViewportSize,
  ): Promise<void> {
    const pointer = { x: viewport.width / 2, y: viewport.height / 2 };
    for (const action of actions) {
      if (signal.aborted) throw abortError();
      await this.executeRecordingAction(view, action, signal, pointer);
      const delayAfterMs = "delayAfterMs" in action ? action.delayAfterMs : undefined;
      if (delayAfterMs && !(await waitForDelay(delayAfterMs, signal))) throw abortError();
    }
  }

  private async executeRecordingAction(
    view: ControlledView,
    action: BrowserRecordingAction,
    signal: AbortSignal,
    pointer: { x: number; y: number },
  ): Promise<void> {
    if (action.type === "wait") {
      if (!(await waitForDelay(action.durationMs, signal))) throw abortError();
      return;
    }
    if (action.type === "click" || action.type === "type" || action.type === "waitFor") {
      const locatorAction =
        action.type === "click"
          ? action.selector
            ? {
                name: "locator" as const,
                selector: action.selector,
                operation: action.doubleClick ? ("dblclick" as const) : ("click" as const),
                ...(action.button ? { button: action.button } : {}),
              }
            : undefined
          : action.type === "type"
            ? {
                name: "locator" as const,
                selector: action.selector,
                operation: "fill" as const,
                value: action.text,
              }
            : {
                name: "locator" as const,
                selector: action.selector,
                operation: "waitFor" as const,
                state: action.state ?? "visible",
              };
      if (locatorAction) {
        // Recordings cannot ask the user, so an account step is refused before it acts
        // (specs/browser-account-actions-v153-row-1374.md).
        const held = await checkBrowserAccountAction(
          view,
          { method: "playwright", action: locatorAction },
          undefined,
          (target, spec) => classifyIabPlaywrightLocatorAccountAction(target, spec, 3_000, signal),
        );
        if (held) throw new Error(held.error?.message ?? "Recordings cannot act on this field.");
        const result = await executeIabPlaywrightLocator(
          view,
          locatorAction,
          action.type === "waitFor" ? (action.timeoutMs ?? 3_000) : 3_000,
          signal,
        );
        if (result.kind === "cancelled") throw abortError();
        if (result.kind === "timeout")
          throw new Error(`recording action timed out: ${result.reason}`);
        return;
      }
      if (action.type !== "click" || typeof action.x !== "number" || typeof action.y !== "number") {
        throw new Error("recording click requires selector or (x,y)");
      }
      await this.executeRecordingBrowserCommand(view, {
        method: "click",
        x: action.x,
        y: action.y,
        ...(action.button ? { button: action.button } : {}),
        ...(action.doubleClick !== undefined ? { doubleClick: action.doubleClick } : {}),
      });
      pointer.x = action.x;
      pointer.y = action.y;
      return;
    }
    if (action.type === "hover") {
      if (action.selector) {
        const point = await this.resolveRecordingSelectorPoint(view, action.selector, signal);
        await this.moveRecordingPointer(
          view,
          point.x,
          point.y,
          action.durationMs ?? 0,
          signal,
          pointer,
        );
      } else if (typeof action.x === "number" && typeof action.y === "number") {
        await this.moveRecordingPointer(
          view,
          action.x,
          action.y,
          action.durationMs ?? 0,
          signal,
          pointer,
        );
      } else {
        throw new Error("recording hover requires selector or (x,y)");
      }
      return;
    }
    if (action.type === "move") {
      await this.moveRecordingPointer(
        view,
        action.x,
        action.y,
        action.durationMs ?? 0,
        signal,
        pointer,
      );
      return;
    }
    if (action.type === "scroll") {
      await this.animateRecordingScroll(
        view,
        action.deltaX ?? 0,
        action.deltaY,
        action.durationMs ?? 0,
        signal,
      );
      return;
    }
    if (action.type === "scrollTo") {
      const current = (await view.webContents.executeJavaScript(
        "({ x: window.scrollX, y: window.scrollY })",
      )) as { x?: unknown; y?: unknown };
      const target = action.selector
        ? await this.resolveRecordingSelectorScrollTarget(view, action.selector, signal)
        : { x: action.x ?? Number(current.x ?? 0), y: action.y ?? Number(current.y ?? 0) };
      await this.animateRecordingScroll(
        view,
        target.x - Number(current.x ?? 0),
        target.y - Number(current.y ?? 0),
        action.durationMs ?? 0,
        signal,
      );
      return;
    }
    if (action.type === "wheel") {
      const times = action.times ?? 1;
      for (let index = 0; index < times; index += 1) {
        await this.executeRecordingBrowserCommand(view, {
          method: "scroll",
          x: action.deltaX ?? 0,
          y: action.deltaY,
        });
        if (action.intervalMs && !(await waitForDelay(action.intervalMs, signal)))
          throw abortError();
      }
      return;
    }
    if (action.type === "drag") {
      const steps = Math.max(1, action.path.length - 1);
      const intervalMs = Math.floor((action.durationMs ?? 0) / steps);
      await view.cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: action.path[0]!.x,
        y: action.path[0]!.y,
      });
      await view.cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: action.path[0]!.x,
        y: action.path[0]!.y,
        button: "left",
        clickCount: 1,
      });
      for (const point of action.path.slice(1)) {
        await view.cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: point.x,
          y: point.y,
          button: "left",
          buttons: 1,
        });
        if (intervalMs > 0 && !(await waitForDelay(intervalMs, signal))) throw abortError();
      }
      const last = action.path.at(-1)!;
      await view.cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: last.x,
        y: last.y,
        button: "left",
        clickCount: 1,
      });
      pointer.x = last.x;
      pointer.y = last.y;
    }
  }

  private async executeRecordingBrowserCommand(
    view: ControlledView,
    command: BrowserCommand,
  ): Promise<void> {
    const result = await executeBrowserCommandOnView(view, command);
    if (!result.ok)
      throw new Error(result.error?.message ?? `recording action ${command.method} failed`);
  }

  private async resolveRecordingSelectorPoint(
    view: ControlledView,
    selector: string,
    signal: AbortSignal,
  ): Promise<{ x: number; y: number }> {
    const result = await executeIabPlaywrightLocator(
      view,
      {
        name: "locator",
        selector,
        operation: "evaluate",
        expressionKind: "function",
        expression:
          "(element) => { const rect = element.getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }; }",
      },
      3_000,
      signal,
    );
    if (result.kind !== "done" || !isBrowserPointValue(result.value)) {
      throw new Error(`recording selector '${selector}' has no visible point`);
    }
    return result.value;
  }

  private async resolveRecordingSelectorScrollTarget(
    view: ControlledView,
    selector: string,
    signal: AbortSignal,
  ): Promise<{ x: number; y: number }> {
    const result = await executeIabPlaywrightLocator(
      view,
      {
        name: "locator",
        selector,
        operation: "evaluate",
        expressionKind: "function",
        expression:
          "(element) => { const rect = element.getBoundingClientRect(); return { x: window.scrollX + rect.left, y: window.scrollY + rect.top }; }",
      },
      3_000,
      signal,
    );
    if (result.kind !== "done" || !isBrowserPointValue(result.value)) {
      throw new Error(`recording selector '${selector}' has no scroll target`);
    }
    return result.value;
  }

  private async moveRecordingPointer(
    view: ControlledView,
    x: number,
    y: number,
    durationMs: number,
    signal: AbortSignal,
    pointer: { x: number; y: number },
  ): Promise<void> {
    const steps = Math.max(1, Math.min(60, Math.round(durationMs / 16)));
    const startX = pointer.x;
    const startY = pointer.y;
    for (let index = 1; index <= steps; index += 1) {
      if (signal.aborted) throw abortError();
      const progress = index / steps;
      await view.cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: startX + (x - startX) * progress,
        y: startY + (y - startY) * progress,
      });
      if (durationMs > 0 && index < steps && !(await waitForDelay(durationMs / steps, signal))) {
        throw abortError();
      }
    }
    pointer.x = x;
    pointer.y = y;
  }

  private async installRecordingCursorOverlay(guest: GuestWebContents): Promise<void> {
    await guest.executeJavaScript(`(() => {
      const id = "__orvlet_browser_recording_cursor";
      document.getElementById(id)?.remove();
      const cursor = document.createElement("div");
      cursor.id = id;
      cursor.style.cssText = "position:fixed;left:0;top:0;width:18px;height:18px;border-radius:50%;background:#ff4d4f;border:2px solid #fff;box-shadow:0 1px 5px rgba(0,0,0,.45);pointer-events:none;z-index:2147483647;transform:translate(-50%,-50%);opacity:0;transition:opacity 80ms linear";
      document.documentElement.appendChild(cursor);
      const move = (event) => {
        cursor.style.left = event.clientX + "px";
        cursor.style.top = event.clientY + "px";
        cursor.style.opacity = "1";
      };
      const down = () => {
        cursor.style.transform = "translate(-50%,-50%) scale(.72)";
      };
      const up = () => {
        cursor.style.transform = "translate(-50%,-50%) scale(1)";
      };
      window["__orvletBrowserRecordingCursorCleanup"]?.();
      window.addEventListener("mousemove", move, true);
      window.addEventListener("mousedown", down, true);
      window.addEventListener("mouseup", up, true);
      window["__orvletBrowserRecordingCursorCleanup"] = () => {
        window.removeEventListener("mousemove", move, true);
        window.removeEventListener("mousedown", down, true);
        window.removeEventListener("mouseup", up, true);
        cursor.remove();
        delete window["__orvletBrowserRecordingCursorCleanup"];
      };
    })()`);
  }

  private async removeRecordingCursorOverlay(guest: GuestWebContents): Promise<void> {
    if (guest.isDestroyed()) return;
    await guest
      .executeJavaScript('window["__orvletBrowserRecordingCursorCleanup"]?.()')
      .catch(() => undefined);
  }

  private async animateRecordingScroll(
    view: ControlledView,
    deltaX: number,
    deltaY: number,
    durationMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    const steps = Math.max(1, Math.min(60, Math.round(durationMs / 16)));
    for (let index = 0; index < steps; index += 1) {
      await this.executeRecordingBrowserCommand(view, {
        method: "scroll",
        x: deltaX / steps,
        y: deltaY / steps,
      });
      if (
        durationMs > 0 &&
        index + 1 < steps &&
        !(await waitForDelay(durationMs / steps, signal))
      ) {
        throw abortError();
      }
    }
  }

  private resolveTab(
    context: InternalExecutionContext,
    explicitTabId?: string,
  ): ManagedTab | undefined {
    if (explicitTabId) {
      const explicit = this.tabs.get(explicitTabId);
      if (!explicit || explicit.lifecycle === "closed" || !sameScope(explicit.owner, context)) {
        return undefined;
      }
      return explicit;
    }
    const key = scopeKey(context);
    const activeId = this.activeTabByScope.get(key);
    const active = activeId ? this.tabs.get(activeId) : undefined;
    if (active && active.lifecycle !== "closed" && sameScope(active.owner, context)) return active;
    const defaultId = this.defaultTabByScope.get(key);
    const existingDefault = defaultId ? this.tabs.get(defaultId) : undefined;
    if (
      existingDefault &&
      existingDefault.lifecycle !== "closed" &&
      sameScope(existingDefault.owner, context)
    ) {
      return existingDefault;
    }
    // Background meeting ( renderer Only reporting active:false)and tab by manifest newTab when created, activeTabByScope and
    // defaultTabByScope It’s all empty. it has to be used scope Survived recently tab, Otherwise not carrying tabId The command will
    // Open another empty tab, It will also give tabs.list() The newspaper active It does not coincide with the actual point.
    const recent = this.ownedTabs(context).at(-1);
    if (recent) return recent;
    return this.createTab(context, context.legacy ? context.sessionId : undefined, true);
  }

  private createTab(
    context: InternalExecutionContext,
    preferredTabId?: string,
    makeDefault = false,
  ): ManagedTab {
    const tabId = preferredTabId ?? `iab-tab:${randomUUID()}`;
    const existing = this.tabs.get(tabId);
    if (existing && existing.lifecycle !== "closed" && sameScope(existing.owner, context)) {
      return existing;
    }
    const tab: ManagedTab = {
      tabId,
      owner: { ...context },
      cdpAttached: false,
      guestLifecycle: "detached",
      pendingCdpCommands: 0,
      guestGeneration: 0,
      hasAttachedGuest: false,
      rebindRequested: false,
      lifecycle: "active",
      origin: "agent",
      claimable: false,
      active: false,
      loading: false,
      mediaActive: false,
      cachedUrl: "",
      cachedTitle: "",
      cachedFaviconUrl: null,
      openedAt: this.now(),
      // The model creates the path (explained) newTab with no tab When the hidden form is created) defaultly using desktop free size.
      // viewport It belongs tab Creating the facts; claim, activate, navigate Only recycling has been tab, No default value can be reassigned.
      viewportOverride: { ...DEFAULT_AGENT_BROWSER_VIEWPORT },
    };
    this.tabs.set(tabId, tab);
    this.registerTabResidency(tab, false);
    void this.persistShell(tab);
    if (makeDefault) this.defaultTabByScope.set(scopeKey(context), tabId);
    return tab;
  }

  private async ensureGuest(
    tab: ManagedTab,
    signal: AbortSignal,
    recoveryAttempt = 0,
  ): Promise<GuestWebContents | null> {
    const logUnavailable = (reason: string) => {
      const residency = this.residencyCoordinator.get(tab.tabId);
      this.logScopeDiagnostic("guest-readiness-unavailable", {
        tab: browserScopeFingerprint(tab.tabId),
        reason,
        owner: browserScopeSnapshot(tab.owner),
        origin: tab.origin,
        claimable: tab.claimable,
        lifecycle: tab.lifecycle,
        guestLifecycle: tab.guestLifecycle,
        guestAttached: Boolean(tab.guest && !safeBool(() => tab.guest!.isDestroyed(), true)),
        attachFailure: tab.attachFailure,
        residency: residency?.residency ?? null,
        residencyGeneration: residency?.generation ?? null,
        suspendFlight: this.suspendFlights.has(tab.tabId),
        restoreFlight: this.restoreFlights.has(tab.tabId),
        attachFlight: this.guestAttachFlights.has(tab.tabId),
        recoveryFlight: this.guestRecoveryFlights.has(tab.tabId),
        requestAborted: signal.aborted,
      });
    };
    const retryAfterGuestRecoveryFailure = async (
      reason: string,
    ): Promise<GuestWebContents | null> => {
      logUnavailable(reason);
      if (recoveryAttempt > 0 || signal.aborted || tab.lifecycle === "closed") return null;
      if (tab.guest) this.detachGuest(tab);
      this.logScopeDiagnostic("guest-readiness-retry", {
        tab: browserScopeFingerprint(tab.tabId),
        owner: browserScopeSnapshot(tab.owner),
        origin: tab.origin,
        attachFailure: tab.attachFailure,
      });
      return await this.ensureGuest(tab, signal, recoveryAttempt + 1);
    };
    if (signal.aborted) {
      logUnavailable("request-aborted-before-attach");
      return null;
    }
    const suspendFlight = this.suspendFlights.get(tab.tabId);
    if (suspendFlight) {
      // Protection can only be cancelled coordinator generation, cannot be immediately proven renderer not unmounted.
      // Browser command must wait snapshot/ack/It is necessary to restore the collapse, not to recover the old that is to be destroyed guest.
      const settled = await waitForPromiseWithSignal(suspendFlight, signal);
      if (!settled.completed) {
        logUnavailable("suspend-flight-did-not-complete");
        return null;
      }
    }
    const residency = this.residencyCoordinator.get(tab.tabId);
    if (residency?.residency === "suspended" || residency?.residency === "restoring") {
      const guest = await this.restoreSuspendedGuest(tab, signal);
      if (!guest) logUnavailable("suspended-guest-restore-returned-empty");
      return guest;
    }
    if (tab.guest && !safeBool(() => tab.guest!.isDestroyed(), true)) {
      const guest = await this.waitForGuestRecovery(tab, tab.guest, signal);
      if (!guest)
        return await retryAfterGuestRecoveryFailure("attached-guest-recovery-returned-empty");
      return guest;
    }
    if (tab.guest) {
      this.detachGuest(tab);
    }

    const existingFlight = this.guestAttachFlights.get(tab.tabId);
    let flight = existingFlight;
    if (!flight) {
      flight = this.runGuestAttachFlight(tab);
      this.guestAttachFlights.set(tab.tabId, flight);
      const clearFlight = () => {
        if (this.guestAttachFlights.get(tab.tabId) === flight) {
          this.guestAttachFlights.delete(tab.tabId);
        }
      };
      void flight.then(clearFlight, clearFlight);
    }
    const settled = await waitForPromiseWithSignal(flight, signal);
    if (!settled.completed || !settled.value) {
      logUnavailable(
        settled.completed ? "attach-flight-returned-empty" : "attach-flight-did-not-complete",
      );
      return null;
    }
    const guest = await this.waitForGuestRecovery(tab, settled.value, signal);
    if (!guest)
      return await retryAfterGuestRecoveryFailure("reattached-guest-recovery-returned-empty");
    return guest;
  }

  private async waitForGuestRecovery(
    tab: ManagedTab,
    guest: GuestWebContents,
    signal: AbortSignal,
  ): Promise<GuestWebContents | null> {
    const flight = this.guestRecoveryFlights.get(tab.tabId);
    if (!flight) return guest;
    const settled = await waitForPromiseWithSignal(flight, signal);
    return settled.completed && settled.value === guest ? guest : null;
  }

  private async runGuestAttachFlight(tab: ManagedTab): Promise<GuestWebContents | null> {
    // New tab The first ready Wait only once; there is guest Or, when clearly received a refusal, one limited re-setting is permitted.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (tab.lifecycle === "closed") return null;
      // create/ready is recoverable; the incident is lost or guest After the collapse, a restructuring begins.
      // if destroyed/mismatch It has already started overweight bonds, following the request, to avoid the same tab Repeated creation webview.
      if (!tab.rebindRequested) this.onOpenTabRequested?.(tab.tabId, tab.owner);
      // Some tests/previous renderer will be Ready Return to Sync attach; cannot be attach Register again after successful waiter.
      const attachedGuest = tab.guest;
      if (attachedGuest && !safeBool(() => attachedGuest.isDestroyed(), true)) return attachedGuest;
      const guest = await this.waitForGuest(tab.tabId);
      if (guest && !safeBool(() => guest.isDestroyed(), true)) return guest;
      if (attempt === 0 && !tab.hasAttachedGuest && !tab.attachFailure) return null;
      if (attempt === 1) return null;
      this.requestGuestRebind(tab, tab.attachFailure ?? "attach-timeout");
    }
    return null;
  }

  private ownedTabs(context: InternalExecutionContext): ManagedTab[] {
    return [...this.tabs.values()].filter(
      (tab) => tab.lifecycle !== "closed" && sameScope(tab.owner, context),
    );
  }

  /**
   * A user tab opened on the new-task page belongs to the draft (`DRAFT_SESSION_ID`). When the first
   * message turns the draft into a task, the renderer moves the tab to that task and attaches with
   * its session id (specs/browser-use.md, "Side pane tabs opened before the task exists"). The move
   * is one-way and only for the same window, workspace and remote owner of an unclaimed user tab;
   * any other session change is still a mismatch.
   */
  private canAdoptDraftUserTab(
    tab: ManagedTab,
    options: { windowId?: number; workspaceKey?: string; remoteSessionId?: string; sessionId?: string },
  ): boolean {
    const sessionId = options.sessionId?.trim();
    return (
      Boolean(sessionId) &&
      sessionId !== DRAFT_SESSION_ID &&
      tab.owner.sessionId === DRAFT_SESSION_ID &&
      tab.origin === "user" &&
      tab.claimable &&
      tab.claimedByAgent !== true &&
      tab.lifecycle !== "closed" &&
      options.windowId !== undefined &&
      tab.owner.windowId === options.windowId &&
      options.workspaceKey !== undefined &&
      tab.owner.workspaceKey === options.workspaceKey &&
      (tab.owner.remoteSessionId ?? "") === (options.remoteSessionId ?? "")
    );
  }

  private adoptDraftUserTab(tab: ManagedTab, sessionId: string): void {
    const draftScope = scopeKey(tab.owner);
    tab.owner = { ...tab.owner, sessionId };
    if (tab.userOwner) tab.userOwner = { ...tab.userOwner, sessionId };
    if (this.activeTabByScope.get(draftScope) === tab.tabId) {
      this.activeTabByScope.delete(draftScope);
      this.activeTabByScope.set(scopeKey(tab.owner), tab.tabId);
    }
    if (this.defaultTabByScope.get(draftScope) === tab.tabId) {
      this.defaultTabByScope.delete(draftScope);
    }
    this.log?.(`[browser-use] draft user tab adopted by task tabId=${tab.tabId}`);
  }

  private canClaimUserTab(tab: ManagedTab, context: InternalExecutionContext): boolean {
    return (
      tab.origin === "user" &&
      tab.claimable &&
      tab.lifecycle !== "closed" &&
      tab.owner.windowId === context.windowId &&
      tab.owner.workspaceKey === context.workspaceKey &&
      (tab.owner.remoteSessionId ?? "") === (context.remoteSessionId ?? "") &&
      tab.owner.sessionId === context.sessionId
    );
  }

  private openUserTabs(context: InternalExecutionContext): ManagedTab[] {
    return [...this.tabs.values()]
      .filter((tab) => this.canClaimUserTab(tab, context) && this.hasDiscoverableUserPage(tab))
      .sort((left, right) => Number(right.active) - Number(left.active));
  }

  private hasDiscoverableUserPage(tab: ManagedTab): boolean {
    const url = tab.guest
      ? safeStr(() => tab.guest!.getURL(), tab.cachedUrl).trim()
      : tab.cachedUrl.trim();
    // already mount of human webview Before the first navigation about:blank/empty URL ready.
    // This is just UI The position is not affordable agent Recognized user page; controlled tabs.list() It is not affected by this filter.
    return url.length > 0 && url !== "about:blank";
  }

  private claimTab(tab: ManagedTab, context: InternalExecutionContext): ManagedTab {
    if (!this.canClaimUserTab(tab, context)) return tab;
    // A fresh native claim revokes prior human-only capabilities without changing the guest.
    tab.verificationCapabilityGeneration = (tab.verificationCapabilityGeneration ?? 0) + 1;
    tab.owner = { ...context };
    tab.claimable = false;
    tab.claimedByAgent = true;
    // Publish the native claim stamp even when the existing guest is already attached.
    // Ready admission preserves the ordinary user shell and selection.
    this.onOpenTabRequested?.(tab.tabId, tab.owner);
    // claim Only take over ownership, not change the mode of activation; not activated
    // human tab webview No frame, by claim After the picture prepare Toughened Hands 3s The time ( renderer ready
    // It will never come). Claim activated by: and activateTab the same
    // selectTab(tab, true) the language — the front
    // scope Start the correspondence view, The Background scope Only record the active mode, not taking the user’s current session focus.
    this.selectTab(tab, true);
    this.log?.(
      `[browser-use] claim human tab tabId=${tab.tabId} windowId=${context.windowId} sessionId=${context.sessionId}`,
    );
    return tab;
  }

  private selectTab(tab: ManagedTab, notifyRenderer: boolean): void {
    const key = scopeKey(tab.owner);
    // the same browser scope Maximum only one active tab; previous attach The road is new tab established as active,
    // Not cleaning the old tab.active, causes tabs.list() It may return multiple simultaneously active=true.
    for (const candidate of this.tabs.values()) {
      if (!sameScope(candidate.owner, tab.owner)) continue;
      candidate.active = candidate.tabId === tab.tabId;
      this.residencyCoordinator.report(candidate.tabId, {
        selected: candidate.tabId === tab.tabId,
      });
    }
    this.activeTabByScope.set(key, tab.tabId);
    tab.visibleToUser = true;
    if (this.attentionObserver) this.attentionObserver.onTabSelection(this.attentionScopeOf(tab.owner), tab.tabId);
    if (!notifyRenderer) return;
    this.visibilityByScope.set(key, true);
    this.onVisibilityChanged?.(true, tab.owner, tab.tabId, "agent");
    // activateTab / claim All of selectTab(tab, true) The receipt; attach The path goes notifyRenderer=false
    // The recovery has been called by itself and will not be repeated.
    this.maybeRestoreBackgroundViewport(tab);
  }

  private releaseToUser(tab: ManagedTab): void {
    if (tab.claimable) return;
    if (!tab.userOwner) {
      tab.userOwner = {
        ...tab.owner,
        requestId: `unclaimed:${randomUUID()}`,
        // After release, they must be released controlled browser scope, Otherwise with session of tabs.list() They will still take
        // user tab as controlled tab; sessionId/workspaceKey Preserved, to be owner session Representation of manifest claim.
        browserId: "unclaimed-iab",
        browserGeneration: 0,
        turnId: undefined,
      };
    }
    const claimedScope = scopeKey(tab.owner);
    if (this.activeTabByScope.get(claimedScope) === tab.tabId) {
      this.activeTabByScope.delete(claimedScope);
    }
    if (this.defaultTabByScope.get(claimedScope) === tab.tabId) {
      this.defaultTabByScope.delete(claimedScope);
    }
    tab.owner = { ...tab.userOwner };
    tab.origin = "user";
    tab.claimable = true;
    tab.claimedByAgent = false;
    tab.lifecycle = "active";
  }

  private finalizeTabs(
    context: InternalExecutionContext,
    keep: Map<string, "handoff" | "deliverable">,
  ): void {
    // The Product Meaning: IAB tab in the present Orvlet Permanent in the process. keep It is a state mark collection, not cleaning the white list;
    // The missing tab Not to be considered temporary page closed: model unveiled close the user page will, at that time, turn end disappeared .
    for (const tab of this.tabs.values()) {
      if (!sameScope(tab.owner, context)) continue;
      const status = keep.get(tab.tabId);
      if (status === "handoff") tab.lifecycle = status;
      else if (status === "deliverable") {
        tab.lifecycle = status;
        this.releaseToUser(tab);
      }
    }
  }

  /**
   * Evaluates the single effective active tab returned in tabs.list().
   * This identifies which tab a command without an explicit tabId targets, matching resolveTab semantics;
   * it does not imply UI visibility (which is handled separately via browserVisibilitySet/Get).
   *
   * When a background session is running, renderer isVisible remains false, so attachGuest({ active: false })
   * is reported and activeTabByScope may be empty. If CLI turn-end auto-screenshotting runs tabs.find(t => t.active === true),
   * this ensures it falls back to the most recent surviving tab in scope so turn-end captures do not silently drop.
   */
  private effectiveActiveTabId(owner: InternalExecutionContext): string | undefined {
    const key = scopeKey(owner);
    const activeId = this.activeTabByScope.get(key);
    const activeTab = activeId ? this.tabs.get(activeId) : undefined;
    if (activeTab && activeTab.lifecycle !== "closed") return activeId;
    // Human tab claims initially set tab.active without entering activeTabByScope.
    // Honor self-reported active tabs first to ensure only one active=true tab per scope.
    for (const tab of this.tabs.values()) {
      if (tab.active && tab.lifecycle !== "closed" && sameScope(tab.owner, owner)) return tab.tabId;
    }
    return this.ownedTabs(owner).at(-1)?.tabId;
  }

  private async summary(tab: ManagedTab): Promise<BrowserTabSummary> {
    const viewport = await this.readTabViewport(tab);
    if (tab.lifecycle === "closed") throw new Error("Cannot summarize a closed browser tab");
    // While guest recovery is in progress, the replacement guest may report about:blank.
    // Retain cached values until recovery completes so transient URLs do not overwrite valid state.
    if (tab.guest && !this.guestRecoveryFlights.has(tab.tabId)) {
      tab.cachedUrl = safeStr(() => tab.guest!.getURL(), tab.cachedUrl);
      tab.cachedTitle = safeStr(() => tab.guest!.getTitle(), tab.cachedTitle);
    }
    const pausedOrigin = this.credentialPausedOrigin(tab);
    return {
      tabId: tab.tabId,
      url: pausedOrigin ?? tab.cachedUrl,
      title: pausedOrigin ? "Sign-in (browser access paused)" : tab.cachedTitle,
      viewport,
      ...(this.effectiveActiveTabId(tab.owner) === tab.tabId ? { active: true } : {}),
      ...(tab.lifecycle !== "active" ? { lifecycle: tab.lifecycle } : {}),
    };
  }

  private async readTabViewport(tab: ManagedTab): Promise<BrowserViewportSize> {
    if (tab.viewportOverride) return { ...tab.viewportOverride };
    if (tab.backgroundViewportFallback) {
      // Active foreground tabs should not remain trapped in fallback viewport sizing.
      // If a tab is active, trigger viewport restoration so subsequent reads reflect the actual display dimensions.
      if (tab.active) {
        this.maybeRestoreBackgroundViewport(tab);
      }
      return { ...tab.backgroundViewportFallback };
    }
    if (!tab.guest || safeBool(() => tab.guest!.isDestroyed(), true)) {
      return { ...DEFAULT_BACKGROUND_BROWSER_VIEWPORT };
    }
    const value = await tab.guest.executeJavaScript(
      "({ width: window.innerWidth, height: window.innerHeight })",
    );
    if (isBrowserViewportSize(value)) {
      this.naturalViewportByWindow.set(tab.owner.windowId, { ...value });
      return value;
    }

    // The Background session of Browser pane will be retained guest But through display:none Hidden for the first time
    // tabs.new() can still dom-ready/attach, But only get 0×0 viewport. Hidden is a state that cannot be blocked
    // The Background Browser Execution; temporary reuse with the window of the nearest natural size, re-clean after the front floor CDP override.
    const fallback = normalizeBackgroundViewport(
      this.naturalViewportByWindow.get(tab.owner.windowId) ?? DEFAULT_BACKGROUND_BROWSER_VIEWPORT,
    );
    await this.applyBackgroundViewportFallback(tab, fallback);
    this.log?.(
      `[browser-use] applied background viewport fallback tabId=${tab.tabId} width=${fallback.width} height=${fallback.height}`,
    );
    return { ...fallback };
  }

  private userTabInfo(tab: ManagedTab): BrowserUserTabInfo {
    if (tab.guest && !this.guestRecoveryFlights.has(tab.tabId)) {
      tab.cachedUrl = safeStr(() => tab.guest!.getURL(), tab.cachedUrl);
      tab.cachedTitle = safeStr(() => tab.guest!.getTitle(), tab.cachedTitle);
    }
    return {
      id: tab.tabId,
      ...(tab.cachedUrl ? { url: tab.cachedUrl } : {}),
      ...(tab.cachedTitle ? { title: tab.cachedTitle } : {}),
    };
  }

  private withMeta(
    result: BrowserCommandResult,
    context: InternalExecutionContext,
    tab?: ManagedTab,
    lifecycleOverride?: BrowserResponseMeta["lifecycle"],
  ): BrowserCommandResult {
    const openTabs = this.ownedTabs(context);
    const pausedOrigin = tab ? this.credentialPausedOrigin(tab) : undefined;
    const currentUrl = pausedOrigin
      ? pausedOrigin
      : tab
        ? sanitizeBrowserMetaUrl(
            tab.guest ? safeStr(() => tab.guest!.getURL(), tab.cachedUrl) : tab.cachedUrl,
          )
        : undefined;
    const meta: BrowserResponseMeta = {
      browserUse: true,
      backendType: "iab",
      browserId: context.browserId,
      browserGeneration: context.browserGeneration,
      openTabIds: openTabs.map((candidate) => candidate.tabId),
      ...(tab ? { tabId: tab.tabId } : {}),
      ...(currentUrl ? { currentUrl } : {}),
      ...(lifecycleOverride
        ? { lifecycle: lifecycleOverride }
        : tab
          ? { lifecycle: tab.lifecycle }
          : {}),
    };
    return { ...result, meta };
  }

  private cancelledOrUnavailable(
    context: InternalExecutionContext,
    running: RunningRequest,
    startedAt: number,
    tab: ManagedTab,
  ): BrowserCommandResult {
    if (running.controller.signal.aborted) {
      return this.withMeta(
        this.cancelledResult(context, running.dispatched, startedAt),
        context,
        tab,
      );
    }
    return this.withMeta(
      {
        ok: false,
        error: {
          code: "backend_unavailable",
          message: "browser guest not attached (webview not ready)",
        },
        elapsedMs: Date.now() - startedAt,
      },
      context,
      tab,
    );
  }

  private unavailableTabResult(
    context: InternalExecutionContext,
    tabId: string | undefined,
    startedAt: number,
  ): BrowserCommandResult {
    return this.withMeta(
      {
        ok: false,
        error: {
          code: "backend_unavailable",
          message: tabId
            ? `browser tab '${tabId}' is not visible in the current context. ${TAB_CONTEXT_RECOVERY_HINT}`
            : "browser tab is unavailable",
        },
        elapsedMs: Date.now() - startedAt,
      },
      context,
    );
  }

  private cancelledResult(
    _context: InternalExecutionContext,
    dispatched: boolean,
    startedAt: number,
  ): BrowserCommandResult {
    return {
      ok: false,
      error: {
        code: "cancelled",
        message: dispatched
          ? "browser request cancelled after backend dispatch; side effects may have occurred"
          : "browser request cancelled before backend dispatch",
        sideEffect: dispatched ? "uncertain" : "none",
      },
      elapsedMs: Date.now() - startedAt,
    };
  }

  private abortRequest(requestId: string, context: InternalExecutionContext): boolean {
    const request = this.runningRequests.get(requestId);
    // requestId is correlation id, No authorized certificate; cancellation must also be obeyed in full IAB scope.
    if (!request || !sameScope(request.context, context)) return false;
    request.controller.abort(new DOMException("aborted", "AbortError"));
    return true;
  }

  endTurn(context: InternalExecutionContext, turnId?: string): void {
    // Completed-check capabilities authorize human selection only. Cleanup aborts pending agent
    // operations below; it does not invalidate an unchanged checked document for human Reveal.
    this.abortRecordings(
      (entry) =>
        sameScope(entry.context, context) &&
        (turnId === undefined || entry.context.turnId === turnId),
      "turn ended",
    );
    for (const request of this.runningRequests.values()) {
      if (
        sameScope(request.context, context) &&
        (turnId === undefined || request.context.turnId === turnId)
      ) {
        request.controller.abort(new DOMException("turn ended", "AbortError"));
      }
    }
    // Turn completion ends the request, not the tab.
    // Automatic closing of the new tab, Make the page survive depending on the model to remember writing finalize JS. active/handoff tab Now it is preserved;
    // deliverable and claimed user tab The authority is still released in accordance with a clear life cycle agreement, but view not closed.
    for (const tab of this.tabs.values()) {
      if (!sameScope(tab.owner, context)) continue;
      if (tab.lifecycle === "handoff") continue;
      if (tab.lifecycle === "deliverable" || tab.origin === "user") this.releaseToUser(tab);
    }
    // If a guest WebContents is destroyed while CDP is still attached (e.g. React unmounting webview),
    // CDP notifications can cause crash callbacks. Once an agent turn ends with no further operations,
    // detach CDP proactively so the session does not remain open unnecessarily. Subsequent commands lazily re-attach.
    for (const tab of this.tabs.values()) {
      if (!sameScope(tab.owner, context)) continue;
      this.releaseGuestCdpAfterIdle(tab, "turn ended");
    }
  }

  private releaseGuestCdpAfterIdle(tab: ManagedTab, reason: string): void {
    const guest = tab.guest;
    if (!guest || tab.guestLifecycle !== "attached") return;
    // A pending JavaScript dialog is held open by the attached debugger session: detaching
    // dismisses it (the page reads confirm() === false) before the agent can answer it with
    // handleDialog (row 2599). The session stays attached until the dialog is handled or the
    // tab/guest is torn down, which still detach.
    if (this.pendingDialogs.has(tab.tabId)) return;
    // Emulation overrides live only as long as the debugger session: detaching would drop a
    // user-chosen preview color scheme after a moment. While one is set the session stays attached;
    // tab close, guest teardown and render-process-gone still detach it.
    if (tab.colorScheme) return;
    void (async () => {
      // on the way CDP The Order ( playwright cdp.send / viewport override / dialog After the processing is terminated,
      // Avoid the midway to dismantle the pipeline that is being used; overtime to the bottom and runGuestTeardown Share the same budget.
      const settled = await this.waitForGuestCdpIdle(tab, DEFAULT_GUEST_CDP_TEARDOWN_TIMEOUT_MS);
      if (!settled) {
        this.warn(
          `browser guest cdp release pending timeout tabId=${tab.tabId} ` +
            `pending=${tab.pendingCdpCommands} reason=${reason}`,
        );
      }
      // During the waiting period tab It may have changed/close/Again into the order period, at this time to give up this round of release.
      if (this.tabs.get(tab.tabId) !== tab || tab.guest !== guest) return;
      if (tab.guestLifecycle !== "attached") return;
      if (tab.pendingCdpCommands > 0) return;
      // A dialog may have opened while waiting for the in-flight commands to settle.
      if (this.pendingDialogs.has(tab.tabId)) return;
      if (safeBool(() => guest.isDestroyed(), true)) return;
      try {
        if (!guest.debugger.isAttached()) {
          tab.cdpAttached = false;
          return;
        }
        guest.debugger.detach();
        tab.cdpAttached = false;
        this.log?.(`[browser-use] cdp released after ${reason} tabId=${tab.tabId}`);
      } catch (error) {
        this.warn(`browser guest cdp release failed tabId=${tab.tabId} reason=${reason}`, error);
      }
    })();
  }

  /**
   * Command Level Free Release: Every time CDP After the order is completed, the time of repairing, more than cdpIdleReleaseMs No new command is initiated
   * detach. guest renderer being Chromium Kill and render-process-gone The Lost ( Electron The known gap,
   * Testing destroyed Directly + CDP attached → main process UAF)The collapse window is concentrated turn the internal command,
   * turnEnded Level release is not covered; the intensity command flow gap is much smaller than the swing value and will not be misinterrupted.
   */
  private scheduleGuestCdpIdleRelease(tab: ManagedTab): void {
    if (tab.guestCdpIdleTimer) clearTimeout(tab.guestCdpIdleTimer);
    // A command that finishes after its tab closed (or the manager was disposed) arms nothing.
    if (tab.lifecycle === "closed") return;
    tab.guestCdpIdleTimer = setTimeout(() => {
      tab.guestCdpIdleTimer = undefined;
      this.releaseGuestCdpAfterIdle(tab, "cdp idle");
    }, this.cdpIdleReleaseMs);
  }

  private clearGuestCdpIdleRelease(tab: ManagedTab): void {
    if (tab.guestCdpIdleTimer) {
      clearTimeout(tab.guestCdpIdleTimer);
      tab.guestCdpIdleTimer = undefined;
    }
  }

  closeSession(context: InternalExecutionContext): void {
    this.abortRecordings((entry) => sameScope(entry.context, context), "session closed");
    for (const request of this.runningRequests.values()) {
      if (sameScope(request.context, context)) {
        request.controller.abort(new DOMException("session closed", "AbortError"));
      }
    }
    for (const tab of this.tabs.values()) {
      if (!sameScope(tab.owner, context)) continue;
      // session It is the control of the boundaries, not visible tab the life boundaries. view Continued to be retained, but still attached after release
      // The original session; No more to write unclaimed, Otherwise, the other dialogue will pass user.openTabs() See and take over.
      this.releaseToUser(tab);
      // same endTurn: Session Ends Release CDP, Eliminate guest The main process on the path of arbitrary destruction UAF The window.
      this.releaseGuestCdpAfterIdle(tab, "session closed");
    }
    this.activeTabByScope.delete(scopeKey(context));
    this.defaultTabByScope.delete(scopeKey(context));
    this.sessionNames.delete(scopeKey(context));
    this.visibilityByScope.delete(scopeKey(context));
  }

  closeWindow(windowId: number): void {
    this.abortRecordings((entry) => entry.context.windowId === windowId, "window closed");
    for (const request of this.runningRequests.values()) {
      if (request.context.windowId === windowId) {
        request.controller.abort(new DOMException("window closed", "AbortError"));
      }
    }
    for (const tab of this.tabs.values()) {
      if (tab.owner.windowId !== windowId) continue;
      this.detachAndCloseGuest(tab);
      this.residencyCoordinator.remove(tab.tabId);
      this.restoredTabClaims.delete(tab.tabId);
      // closeWindow The fast path does not pass closeTab; per-tab If the image is not cleared here,
      // Late to settle The return will be tabId The pollution recovery process may be reused tab The count. decrement Yes
      // has been removed key is no-op, It is provided that the article is first cleaned here.
      this.inFlightScreenshots.delete(tab.tabId);
      this.abandonedScreenshotCaptures.delete(tab.tabId);
      this.pictureInPictureLeases.delete(tab.tabId);
      this.captureWork.delete(tab.tabId);
      this.tabs.delete(tab.tabId);
    }
    this.naturalViewportByWindow.delete(windowId);
  }

  private async removeTabRecovery(tab: ManagedTab): Promise<void> {
    await this.residencyOptions.recoveryStore?.remove(tab.tabId);
  }

  /** Whether the guest runs in a temporary signed-out session (never persisted for recovery). */
  private isTemporaryGuest(guest: { session?: object | undefined }): boolean {
    const session = guest.session;
    if (!session) return false;
    try {
      return this.residencyOptions.isTemporaryGuestSession?.(session) === true;
    } catch {
      return false;
    }
  }

  private async closeTabDurably(tab: ManagedTab, notifyRenderer = true): Promise<void> {
    if (tab.lifecycle === "closed") return;
    // previous close Return to the order/Notification renderer, again fire-and-forget Remove the restore warehouse; immediately after withdrawal
    // has been closed tab It will be old shell First complete permanent deletion, while failure keeps the current logical tab Re-examination of the calling party.
    await this.removeTabRecovery(tab);
    this.closeTab(tab, notifyRenderer);
  }

  private closeTab(tab: ManagedTab, notifyRenderer = true): void {
    if (tab.lifecycle === "closed") return;
    this.abortRecordings((entry) => entry.tabId === tab.tabId, "tab closed");
    tab.lifecycle = "closed";
    this.credentialFill.onTabClosed(tab.tabId);
    if (this.attentionObserver) this.attentionObserver.onTabClosed(this.attentionScopeOf(tab.owner), tab.tabId);
    this.closedTabIds.add(tab.tabId);
    // tab It is no longer executed; it is not necessary for a old one that may not be permanently packed back CDP capture retain manager and citation.
    this.inFlightScreenshots.delete(tab.tabId);
    this.abandonedScreenshotCaptures.delete(tab.tabId);
    this.resolveWaiters(tab.tabId, null);
    this.detachAndCloseGuest(tab);
    for (const [downloadId, record] of this.downloads) {
      if (record.tabId === tab.tabId) this.downloads.delete(downloadId);
    }
    this.queuedDownloads.delete(tab.tabId);
    let waiter = this.downloadWaiters.get(tab.tabId)?.[0];
    while (waiter) {
      this.finishDownloadWaiter(tab.tabId, waiter, null);
      waiter = this.downloadWaiters.get(tab.tabId)?.[0];
    }
    const key = scopeKey(tab.owner);
    if (this.activeTabByScope.get(key) === tab.tabId) this.activeTabByScope.delete(key);
    if (this.defaultTabByScope.get(key) === tab.tabId) this.defaultTabByScope.delete(key);
    if (notifyRenderer) this.onCloseTabRequested?.(tab.tabId, tab.owner);
    this.residencyCoordinator.remove(tab.tabId);
    this.pictureInPictureLeases.delete(tab.tabId);
    this.captureWork.delete(tab.tabId);
    this.restoredTabClaims.delete(tab.tabId);
    this.tabs.delete(tab.tabId);
  }

  /**
   * guest renderer collapse/immediately dismissed when murdered CDP.
   *
   * Collapse Chain (the main process) UAF, minidump falling DevToolsSession::DispatchProtocolNotification,
   * client_ of vptr for 0):
   *   Chromium Kill under memory pressure guest renderer
   *     → render-process-gone: WebContents He is still alive, CDP still attached
   *     → renderer The side increases webviewGeneration, React Remove the old <webview>
   *     → previous WebContents It is now destroyed, api::Debugger The hidden structure
   *     → DevToolsSession still holding client_ sending notice on the way → UAF → The main process collapses → The whole app exit
   *
   * The test ( Electron 41.0.3 / forcefullyCrashRenderer, Testing with a millisecond time:
   *   - render-process-gone when isDestroyed()=false, isCrashed()=true, isAttached()=true,
   *     detach() Successful and later isAttached()=false;
   *   - destroyed when isCrashed()/isAttached() All thrown "Object has been destroyed",
   *     There is no longer possible detach — therefore destroyed I can’t
   *     fix this UAF;
   *   - If you don’t unmount after crash <webview>, WebContents Unlimited stop crashed The ( 10s destroyed not arrived ;
   *     once renderer unmount <webview>, destroyed in ~5ms It is time to destroy renderer Deciding to,
   *     native detach The security window is only available WebContents Before the destruction.
   * main of render-process-gone The first guardian renderer Previous Revitalization detach ACK The second barrier,
   * used to cover main The incident does not arrive at the site. both does not change the time of destruction, only guarantees the destruction when CDP has been interrupted.
   */
  private setupCdpCrashGuard(tab: ManagedTab, guest: GuestWebContents): void {
    tab.crashGuardCleanup?.();
    if (!guest.on || !guest.removeListener) return;
    const tabId = tab.tabId;
    const onRenderProcessGone = (...args: unknown[]): void => {
      const reason = safeStr(
        () => String((args[1] as { reason?: string } | undefined)?.reason ?? "unknown"),
        "unknown",
      );
      const exitCode = safeStr(
        () => String((args[1] as { exitCode?: number } | undefined)?.exitCode ?? "?"),
        "?",
      );
      const guestId = safeStr(() => String(guest.id), "?");
      // Not Examinated tab.guest === guest: Remove a changed generation guest of CDP equally correct and necessary,
      // And losing it is equal to taking it UAF The window remains.
      try {
        if (this.tabs.get(tabId)?.guest === guest) tab.guestLifecycle = "detaching";
        if (!guest.debugger.isAttached()) return;
        guest.debugger.detach();
        this.log?.(
          `[browser-use] cdp detached on render-process-gone tabId=${tabId} ` +
            `guestId=${guestId} reason=${reason} exitCode=${exitCode}`,
        );
      } catch (error) {
        // Failure means UAF The window could not be closed, and there must be traces to be associated with the subsequent collapse.
        this.warn(
          `browser guest cdp detach on render-process-gone failed tabId=${tabId} ` +
            `guestId=${guestId} reason=${reason}`,
          error,
        );
      } finally {
        if (this.tabs.get(tabId)?.guest === guest) tab.cdpAttached = false;
      }
    };
    guest.on("render-process-gone", onRenderProcessGone);
    tab.crashGuardCleanup = () => {
      guest.removeListener?.("render-process-gone", onRenderProcessGone);
    };
  }

  private setupDialogTracking(tab: ManagedTab, guest: GuestWebContents): void {
    const tabId = tab.tabId;
    void this.sendGuestCdpCommand(tab, guest, "Page.enable").catch((error: unknown) => {
      this.log?.(`[browser-use] Page.enable failed tabId=${tabId}: ${String(error)}`);
    });
    const onMessage = (_event: unknown, method: string, params: unknown): void => {
      const current = this.tabs.get(tabId);
      if (!current || current.guest !== guest || current.lifecycle === "closed") return;
      if (method === "Page.javascriptDialogOpening") {
        const data = (params ?? {}) as {
          type?: string;
          message?: string;
          defaultPrompt?: string;
          hasBrowserHandler?: boolean;
        };
        // The arrival log distinguishes a dropped event from a dialog dismissed before the agent
        // could answer; hasBrowserHandler says whether Chromium would have shown a native dialog
        // had this CDP session not been attached (specs/browser-use.md, row 2599).
        this.log?.(
          `[browser-use] dialog opening event received tabId=${tabId} type=${String(data.type)} hasBrowserHandler=${String(data.hasBrowserHandler)}`,
        );
        const dialog: BrowserDialog = {
          type: normalizeDialogType(data.type),
          message: typeof data.message === "string" ? data.message : "",
          ...(typeof data.defaultPrompt === "string" ? { defaultPrompt: data.defaultPrompt } : {}),
        };
        this.pendingDialogs.set(tabId, dialog);
      } else if (method === "Page.javascriptDialogClosed") {
        const closed = (params ?? {}) as { result?: boolean; userInput?: string };
        this.log?.(
          `[browser-use] dialog closed event received tabId=${tabId} result=${String(closed.result)}`,
        );
        this.pendingDialogs.delete(tabId);
      }
    };
    guest.debugger.on("message", onMessage);
    tab.cdpMessageCleanup = () => {
      guest.debugger.removeListener("message", onMessage);
    };
  }

  /**
   * Console and network recording (specs/browser-use.md, "Console and network logs"). Console
   * messages use the guest's console event, which needs no debugger session; requests use CDP
   * Network events while the session is attached.
   */
  private setupPageLogTracking(tab: ManagedTab, guest: GuestWebContents): void {
    tab.pageLogCleanup?.();
    const logs = (tab.pageLogs ??= new BrowserPageLogStore());
    const tabId = tab.tabId;
    const isCurrent = () => {
      const current = this.tabs.get(tabId);
      return current?.guest === guest && current.lifecycle !== "closed";
    };
    const onConsole = (...args: unknown[]): void => {
      if (!isCurrent()) return;
      logs.recordConsole(readConsoleMessageEvent(args));
    };
    const fetchBody = async (requestId: string) =>
      (await this.sendGuestCdpCommandRaw(tab, guest, "Network.getResponseBody", {
        requestId,
      })) as { body: string; base64Encoded: boolean };
    const onMessage = (_event: unknown, method: string, params: unknown): void => {
      if (!method.startsWith("Network.") || !isCurrent()) return;
      logs.handleCdpEvent(method, params, fetchBody);
    };
    guest.on?.("console-message", onConsole);
    guest.debugger.on("message", onMessage);
    tab.pageLogCleanup = () => {
      guest.removeListener?.("console-message", onConsole);
      guest.debugger.removeListener("message", onMessage);
    };
    void this.sendGuestCdpCommand(tab, guest, "Network.enable").catch((error: unknown) => {
      this.log?.(`[browser-use] Network.enable failed tabId=${tabId}: ${String(error)}`);
    });
  }

  private applyColorScheme(tab: ManagedTab): void {
    const guest = tab.guest;
    if (!tab.colorScheme || !guest || tab.guestLifecycle !== "attached") return;
    void this.sendGuestCdpCommand(
      tab,
      guest,
      "Emulation.setEmulatedMedia",
      buildColorSchemeMediaParams(tab.colorScheme),
    ).catch((error: unknown) => {
      this.log?.(`[browser-use] color scheme apply failed tabId=${tab.tabId}: ${String(error)}`);
    });
  }

  private applyViewportOverride(tab: ManagedTab): void {
    const viewport = tab.viewportOverride;
    if (!viewport) return;
    void this.setTabViewport(tab, viewport).catch((error: unknown) => {
      this.log?.(`[browser-use] viewport apply failed tabId=${tab.tabId}: ${String(error)}`);
    });
  }

  private async setTabViewport(tab: ManagedTab, viewport: BrowserViewportSize): Promise<void> {
    assertViewportOverride(viewport);
    if (tab.lifecycle === "closed") return;
    tab.backgroundViewportFallback = undefined;
    tab.viewportOverride = { ...viewport };
    if (!tab.guest) return;
    const guest = tab.guest;
    await this.enqueueViewportMutation(tab, async () => {
      if (tab.guest !== guest || tab.lifecycle === "closed") return;
      await this.sendGuestCdpCommand(
        tab,
        guest,
        "Emulation.setDeviceMetricsOverride",
        buildViewportMetricsOverride(viewport, tab.desktopZoomFactor),
      );
    });
  }

  private async resetTabViewport(tab: ManagedTab): Promise<void> {
    if (tab.lifecycle === "closed") return;
    tab.viewportOverride = undefined;
    tab.desktopZoomFactor = undefined;
    tab.backgroundViewportFallback = undefined;
    if (!tab.guest) return;
    const guest = tab.guest;
    await this.enqueueViewportMutation(tab, async () => {
      if (tab.guest !== guest || tab.lifecycle === "closed") return;
      await this.sendGuestCdpCommand(tab, guest, "Emulation.clearDeviceMetricsOverride");
    });
  }

  private async applyBackgroundViewportFallback(
    tab: ManagedTab,
    viewport: BrowserViewportSize,
  ): Promise<void> {
    const guest = tab.guest;
    if (!guest || tab.lifecycle === "closed") {
      throw new Error(`browser tab '${tab.tabId}' has no readable viewport`);
    }
    const fallback = { ...viewport };
    tab.backgroundViewportFallback = fallback;
    try {
      await this.enqueueViewportMutation(tab, async () => {
        if (
          tab.guest !== guest ||
          tab.lifecycle === "closed" ||
          tab.backgroundViewportFallback !== fallback ||
          tab.viewportOverride
        ) {
          return;
        }
        await this.sendGuestCdpCommand(
          tab,
          guest,
          "Emulation.setDeviceMetricsOverride",
          buildViewportMetricsOverride(fallback, guest.hostWebContents?.getZoomFactor()),
        );
      });
    } catch (error) {
      if (tab.backgroundViewportFallback === fallback) {
        tab.backgroundViewportFallback = undefined;
      }
      throw error;
    }
  }

  /**
   * Unified receipt of the front drive to activate the route: the back fallback viewport cannot be tab Return to the front.
   * Only in attachGuest({active:true}) Time cleaning is not enough: guest Change of front during survival
   * (activateTab / claim / renderer residency Not to revert attach, The page is permanent
   * The background size. restoreNaturalViewportAfterBackground Take the guard and follow the guard mutation The group,
   * Multiple front signal repeated trigger is safe.
   */
  private maybeRestoreBackgroundViewport(tab: ManagedTab): void {
    if (tab.lifecycle === "closed" || !tab.backgroundViewportFallback) return;
    this.restoreNaturalViewportAfterBackground(tab);
  }

  private restoreNaturalViewportAfterBackground(tab: ManagedTab): void {
    const fallback = tab.backgroundViewportFallback;
    const guest = tab.guest;
    if (!fallback || tab.viewportOverride || !guest) return;
    void this.enqueueViewportMutation(tab, async () => {
      if (
        tab.guest !== guest ||
        tab.lifecycle === "closed" ||
        tab.backgroundViewportFallback !== fallback ||
        tab.viewportOverride
      ) {
        return;
      }
      await this.sendGuestCdpCommand(tab, guest, "Emulation.clearDeviceMetricsOverride");
      if (tab.backgroundViewportFallback !== fallback || tab.viewportOverride) return;
      const value = await guest.executeJavaScript(
        "({ width: window.innerWidth, height: window.innerHeight })",
      );
      if (tab.backgroundViewportFallback !== fallback || tab.viewportOverride) return;
      if (isBrowserViewportSize(value)) {
        this.naturalViewportByWindow.set(tab.owner.windowId, { ...value });
        tab.backgroundViewportFallback = undefined;
        return;
      }
      // active=true It has arrived but Chromium Until the layout is not completed, continue to be kept transient; The next time
      // renderer Seeed attach or viewport Reading can still be recovered, not shortly returned 0×0.
      await this.sendGuestCdpCommand(
        tab,
        guest,
        "Emulation.setDeviceMetricsOverride",
        buildViewportMetricsOverride(fallback, guest.hostWebContents?.getZoomFactor()),
      );
    }).catch((error: unknown) => {
      this.log?.(
        `[browser-use] background viewport restore failed tabId=${tab.tabId}: ${String(error)}`,
      );
    });
  }

  private enqueueViewportMutation(tab: ManagedTab, mutation: () => Promise<void>): Promise<void> {
    const previous = tab.viewportMutation ?? Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(async () => {
        // CDP Recovery is based on the current critical zone and avoids waiting for yourself after the second entry.
        tab.insideViewportMutation = true;
        try {
          await mutation();
        } finally {
          tab.insideViewportMutation = false;
        }
      });
    tab.viewportMutation = current;
    current.then(
      () => {
        if (tab.viewportMutation === current) tab.viewportMutation = undefined;
      },
      () => {
        if (tab.viewportMutation === current) tab.viewportMutation = undefined;
      },
    );
    return current;
  }

  private setupDownloadTracking(tab: ManagedTab, guest: GuestWebContents): void {
    tab.downloadCleanup?.();
    if (!guest.session) return;
    const listener = (_event: unknown, item: GuestDownloadItem, contents: GuestWebContents) => {
      if (contents !== guest || tab.guest !== guest || tab.lifecycle === "closed") return;
      const downloadId = `iab-download:${randomUUID()}`;
      const record: DownloadRecord = {
        tabId: tab.tabId,
        path: safeStr(() => item.getSavePath(), "") || null,
        state: "pending",
      };
      this.downloads.set(downloadId, record);
      this.refreshRuntimeProtection(tab.tabId);
      item.once("done", (_event, state) => {
        record.path = safeStr(() => item.getSavePath(), "") || record.path;
        record.state =
          state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "interrupted";
        this.refreshRuntimeProtection(tab.tabId);
      });
      const waiters = this.downloadWaiters.get(tab.tabId);
      const waiter = waiters?.shift();
      if (waiter) {
        this.finishDownloadWaiter(tab.tabId, waiter, downloadId);
      } else {
        const queued = this.queuedDownloads.get(tab.tabId) ?? [];
        queued.push(downloadId);
        this.queuedDownloads.set(tab.tabId, queued);
      }
    };
    guest.session.on("will-download", listener);
    tab.downloadCleanup = () => guest.session?.removeListener("will-download", listener);
  }

  private waitForDownload(
    tabId: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<string | null> {
    const queued = this.queuedDownloads.get(tabId);
    const existing = queued?.shift();
    if (existing) return Promise.resolve(existing);
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = {} as DownloadWaiter;
      waiter.resolve = resolve;
      waiter.signal = signal;
      waiter.timer = setTimeout(() => this.finishDownloadWaiter(tabId, waiter, null), timeoutMs);
      waiter.onAbort = () => this.finishDownloadWaiter(tabId, waiter, null);
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      const waiters = this.downloadWaiters.get(tabId) ?? [];
      waiters.push(waiter);
      this.downloadWaiters.set(tabId, waiters);
    });
  }

  private finishDownloadWaiter(
    tabId: string,
    waiter: DownloadWaiter,
    downloadId: string | null,
  ): void {
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    const waiters = this.downloadWaiters.get(tabId);
    if (waiters) {
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
      if (waiters.length === 0) this.downloadWaiters.delete(tabId);
    }
    waiter.resolve(downloadId);
  }

  /**
   * CDP session The Restoration attach: idle/turn After the release ends, the calls are re-introduced to the order period,
   * Return to waiting flight — Page.enable and viewport override the
   * reinstallation is only permitted after the completion of the business
   * order.
   *
   * Page The area enable and Emulation.setDeviceMetricsOverride All of per-session and the
   * detach The time has been Chromium the empty;
   * Naked attach("1.3") get is clean session — dialog the black hole
   * (getDialog by HEN null, evaluate
   * Meeting JS dialog Hide to supertime testing 62s), viewport Simulations and manager The cache is divided fire-and-forget
   * Replacement Without Waiting Barriers: Operating Command (Shot)/evaluate)It may be executed before the restore is completed, re-installing the first command scene
   * Removal of the order raw Send to (not to go) ensure, Avoid waiting for yourself; viewport and the re-release of the row,
   * In the team line trigger recovery directly, avoiding second entrance with the current flight They are waiting for each other.
   */
  private async ensureGuestCdpAttached(tab: ManagedTab, guest: GuestWebContents): Promise<void> {
    if (!tab.guestCdpRestoreFlight) {
      const flight = this.runGuestCdpSessionRestore(tab, guest).finally(() => {
        if (tab.guestCdpRestoreFlight === flight) tab.guestCdpRestoreFlight = undefined;
      });
      tab.guestCdpRestoreFlight = flight;
    }
    await tab.guestCdpRestoreFlight;
  }

  private async runGuestCdpSessionRestore(tab: ManagedTab, guest: GuestWebContents): Promise<void> {
    if (!safeBool(() => guest.debugger.isAttached(), false)) {
      guest.debugger.attach("1.3");
      tab.cdpAttached = safeBool(() => guest.debugger.isAttached(), false);
      if (!tab.cdpAttached) {
        throw new Error(`browser guest cdp restore attach failed tabId=${tab.tabId}`);
      }
    }
    // Recovery failures must be thrown: readiness requires Page.enable and viewport conditions to be satisfied
    // before allowing business commands to be dispatched. Swallowing this error would leave subsequent commands
    // assuming CDP was ready when Page.enable had failed. On failure, roll back to detached state so future commands
    // can retry restoration cleanly.
    try {
      await this.sendGuestCdpCommandRaw(tab, guest, "Page.enable");
    } catch (error) {
      this.warn(`browser guest Page.enable replay failed tabId=${tab.tabId}`, error);
      this.rollbackGuestCdpRestore(tab, guest);
      throw error;
    }
    // Request recording is not a readiness condition: a failure is logged and commands continue.
    try {
      await this.sendGuestCdpCommandRaw(tab, guest, "Network.enable");
    } catch (error) {
      this.log?.(`[browser-use] Network.enable replay failed tabId=${tab.tabId}: ${String(error)}`);
    }
    const viewport = tab.viewportOverride ?? tab.backgroundViewportFallback;
    if (viewport) {
      try {
        const replayViewport = async () => {
          if (tab.guest !== guest || tab.lifecycle === "closed") return;
          await this.sendGuestCdpCommandRaw(
            tab,
            guest,
            "Emulation.setDeviceMetricsOverride",
            buildViewportMetricsOverride(
              viewport,
              tab.viewportOverride ? tab.desktopZoomFactor : guest.hostWebContents?.getZoomFactor(),
            ),
          );
        };
        // Pictures are also occupied viewport The group, but not re-established metrics. If you are in the team re-attach
        // Everything is taken as an equal effect recovery, the first chart will read the natural size after the host scattered.
        // He has been re-established directly at the critical zone; again into the team and waiting for himself to die lock.
        if (tab.insideViewportMutation) await replayViewport();
        else await this.enqueueViewportMutation(tab, replayViewport);
      } catch (error) {
        this.warn(`browser guest viewport replay failed tabId=${tab.tabId}`, error);
        this.rollbackGuestCdpRestore(tab, guest);
        throw error;
      }
    }
    if (tab.colorScheme && tab.guest === guest) {
      // Color-scheme emulation is not a readiness condition for business commands: a failed
      // replay is logged and the session stays usable.
      try {
        await this.sendGuestCdpCommandRaw(
          tab,
          guest,
          "Emulation.setEmulatedMedia",
          buildColorSchemeMediaParams(tab.colorScheme),
        );
      } catch (error) {
        this.warn(`browser guest color scheme replay failed tabId=${tab.tabId}`, error);
      }
    }
    this.log?.(`[browser-use] cdp session state replayed tabId=${tab.tabId} pageEnable=1`);
  }

  /** Half the way back to failure session Return to release; rollback Failure cannot hide the original mistakes. */
  private rollbackGuestCdpRestore(tab: ManagedTab, guest: GuestWebContents): void {
    try {
      if (guest.debugger.isAttached()) guest.debugger.detach();
    } catch {
      // session may have been destroyed; cdpAttached Restoration is still to be completed.
    }
    tab.cdpAttached = false;
  }

  /** Restore command Special sent: Only do pending Number and down, not trigger ensure (Avoid waiting for the dead lock.) */
  private async sendGuestCdpCommandRaw(
    tab: ManagedTab,
    guest: GuestWebContents,
    method: string,
    params?: unknown,
    sessionId?: string,
  ): Promise<unknown> {
    tab.pendingCdpCommands += 1;
    try {
      const result = await guest.debugger.sendCommand(method, params, sessionId);
      if (!sessionId && tab.guest === guest) {
        if (method === "Emulation.setDeviceMetricsOverride") {
          tab.appliedViewportScale = normalizeDesktopZoomMetricsScale(
            (params as { scale?: number }).scale,
          );
          // renderer The unification can be reversed Electron followed page zoom The coverage is spread.
          // fixed viewport The setting and CDP The restraint must be restored at the same executive border guest zoom.
          if (guest.getZoomFactor() !== 1) guest.setZoomFactor(1);
        } else if (method === "Emulation.clearDeviceMetricsOverride") {
          tab.appliedViewportScale = undefined;
        }
      }
      return result;
    } finally {
      tab.pendingCdpCommands = Math.max(0, tab.pendingCdpCommands - 1);
      this.scheduleGuestCdpIdleRelease(tab);
    }
  }

  private async sendGuestCdpCommand(
    tab: ManagedTab,
    guest: GuestWebContents,
    method: string,
    params?: unknown,
    sessionId?: string,
    assertCurrentGuest?: () => void,
  ): Promise<unknown> {
    assertCurrentGuest?.();
    if (tab.guest !== guest || tab.guestLifecycle !== "attached") {
      throw new Error("browser guest is detaching");
    }
    if (tab.humanPickingActive && isBrowserAgentInputCdpMethod(method)) {
      throw new Error(BROWSER_HUMAN_PICKING_PAUSED_MESSAGE);
    }
    // turnEnded/closeSession/Order after free CDP Released (protected) guest
    // The main process of destruction UAF), Order route here is restored re-attach and await Session Re-set Completed (Extract)
    // The barriers: Page.enable / viewport override Before this order Chromium to be dealt with).
    if (!safeBool(() => guest.debugger.isAttached(), false) || tab.guestCdpRestoreFlight) {
      await this.ensureGuestCdpAttached(tab, guest);
    }
    if (tab.humanPickingActive && isBrowserAgentInputCdpMethod(method)) {
      throw new Error(BROWSER_HUMAN_PICKING_PAUSED_MESSAGE);
    }
    // native raster of metrics scale At the same time influence CDP The mouse input. tools, locator
    // The picture remains CSS px Expression, in the only guest Send border compensation location and rolling distance, to avoid each API Repeat the exchange.
    const scale = tab.appliedViewportScale ?? 1;
    if (!sessionId && method === "Input.dispatchMouseEvent" && scale !== 1 && params) {
      const event = { ...(params as Record<string, unknown>) };
      for (const key of ["x", "y", "deltaX", "deltaY"]) {
        if (typeof event[key] === "number") event[key] *= scale;
      }
      params = event;
    }
    return this.sendGuestCdpCommandRaw(tab, guest, method, params, sessionId);
  }

  private toControlledView(
    guest: GuestWebContents,
    normalizeScreenshotToCssPixels = false,
    captureViewportScreenshot: ControlledView["captureViewportScreenshot"] | undefined,
    assertCurrentGuest: () => void,
    sendCdpCommand: ControlledView["cdp"]["send"],
  ): ControlledView {
    const assertCurrent = () => assertCurrentGuest();
    return {
      webContents: {
        loadURL: (url) => {
          assertCurrent();
          return guest.loadURL(url);
        },
        getURL: () => {
          assertCurrent();
          return guest.getURL();
        },
        getTitle: () => {
          assertCurrent();
          return guest.getTitle();
        },
        canGoBack: () => {
          assertCurrent();
          return guest.navigationHistory.canGoBack();
        },
        canGoForward: () => {
          assertCurrent();
          return guest.navigationHistory.canGoForward();
        },
        goBack: () => {
          assertCurrent();
          return guest.navigationHistory.goBack();
        },
        goForward: () => {
          assertCurrent();
          return guest.navigationHistory.goForward();
        },
        reload: () => {
          assertCurrent();
          return guest.reload();
        },
        executeJavaScript: (script) => {
          assertCurrent();
          return guest.executeJavaScript(script, true);
        },
      },
      cdp: {
        send: (method, params, sessionId) => {
          try {
            assertCurrent();
            return sendCdpCommand(method, params, sessionId);
          } catch (error) {
            // CDP consumer will be abort/terminate Direct call on the route .catch; The life cycle must be guarded
            // return rejected Promise, cannot synchronize throw Destroy the cleaning link.
            return Promise.reject(error);
          }
        },
      },
      captureViewportScreenshot,
      normalizeScreenshotToCssPixels,
      resizeScreenshotToCssPixels: this.resizeScreenshotToCssPixels,
    };
  }

  private registerTabResidency(
    tab: ManagedTab,
    visible: boolean,
    residency: BrowserTabResidencyRecord["residency"] = visible
      ? "live-visible"
      : "live-background",
    lastSelectedAt: number | null = null,
  ): void {
    this.residencyCoordinator.upsert({
      tabId: tab.tabId,
      windowId: tab.owner.windowId,
      sessionId: tab.owner.sessionId,
      residency,
      guestAttached: Boolean(tab.guest && !safeBool(() => tab.guest!.isDestroyed(), true)),
      openedAt: tab.openedAt,
      lastActivityAt: tab.openedAt,
      lastSelectedAt,
      preferred: visible,
      currentTask: false,
      selected: visible,
      visible,
      operationActive: false,
      captureActive: false,
      audible: false,
      mediaActive: false,
      loading: false,
      downloadActive: false,
    });
  }

  private async closeTabForLimit(record: BrowserTabResidencyRecord): Promise<boolean> {
    const tab = this.tabs.get(record.tabId);
    if (!tab || tab.lifecycle === "closed") return true;
    try {
      // Durably close the tab rather than only destroying the WebContents and leaving a suspended logical tab.
      // Cleans up persistent data, guest, and renderer tab shells completely so closed tabs do not linger
      // in the tab bar or resurrect on restart.
      await this.closeTabDurably(tab);
      this.log?.(
        `[browser-use] closed tabId=${tab.tabId} reason=tab-limit windowId=${tab.owner.windowId}`,
      );
      return true;
    } catch (error) {
      this.warn(`browser tab limit close failed tabId=${tab.tabId}`, error);
      return false;
    }
  }

  private async restoreSuspendedGuest(
    tab: ManagedTab,
    signal: AbortSignal,
  ): Promise<GuestWebContents | null> {
    if (signal.aborted) return null;
    let flight = this.restoreFlights.get(tab.tabId);
    if (!flight) {
      // previous single-flight Take the first directly caller of AbortSignal; The first command Cancelled
      // Toxicating all of them caller, and take coordinator stayed restoring. flight Changed by tab The life cycle possesses.
      flight = this.runRestoreSuspendedGuest(tab, new AbortController().signal).finally(() => {
        if (this.restoreFlights.get(tab.tabId) === flight) this.restoreFlights.delete(tab.tabId);
      });
      this.restoreFlights.set(tab.tabId, flight);
    }
    const result = await waitForPromiseWithSignal(flight, signal);
    return result.completed ? result.value : null;
  }

  private async runRestoreSuspendedGuest(
    tab: ManagedTab,
    signal: AbortSignal,
  ): Promise<GuestWebContents | null> {
    const before = this.residencyCoordinator.get(tab.tabId);
    const transition = this.residencyCoordinator.markRestoring(tab.tabId);
    if (!transition) return null;
    if (before?.residency === "suspended") {
      const payload: BrowserViewResidencyTransitionPayload = {
        tabId: tab.tabId,
        workspaceKey: tab.owner.workspaceKey,
        remoteSessionId: tab.owner.remoteSessionId,
        sessionId: tab.owner.sessionId,
        browserId: tab.owner.browserId,
        browserGeneration: tab.owner.browserGeneration,
        generation: transition.generation,
        residency: "restoring",
      };
      if (this.residencyOptions.onRestoreTabRequested) {
        this.residencyOptions.onRestoreTabRequested(payload);
      } else {
        this.onOpenTabRequested?.(tab.tabId, tab.owner);
      }
    }

    const guest = await this.waitForGuest(tab.tabId, signal);
    if (!guest) {
      const failed = this.residencyCoordinator.failRestore(tab.tabId, transition.generation);
      if (failed) {
        // Notification renderer Back to light shell; New generation At the same time, the round is delayed attach fail closed.
        this.residencyOptions.onSuspendTabRequested?.({
          tabId: tab.tabId,
          workspaceKey: tab.owner.workspaceKey,
          remoteSessionId: tab.owner.remoteSessionId,
          sessionId: tab.owner.sessionId,
          browserId: tab.owner.browserId,
          browserGeneration: tab.owner.browserGeneration,
          generation: failed.generation,
          residency: "suspended",
        });
      }
      return null;
    }
    const restored = await this.restoreGuestState(tab, guest);
    if (!restored && tab.restoredFromStore && !tab.cachedUrl) {
      // only forced restore mount The last three categories of restoration facts all lack to clean up the orphan; ordinary page-state Eliminated
      // will be retained restoreUrl, It is not allowed to enter this branch restore/close The Circle.
      await this.removeTabRecovery(tab);
      this.residencyOptions.onRecoveryOrphanCloseRequested?.({
        tabId: tab.tabId,
        reason: "recovery-orphan",
      });
      this.closeTab(tab, false);
      return null;
    }
    if (!restored) {
      // History and URL must be committed together to prevent incomplete recovery state.
      // bootstrap/about:blank That is why it is permanently considered a successful page. failure must destroy this round guest Return to Re-Test shell.
      const failed = this.residencyCoordinator.failRestore(tab.tabId, transition.generation);
      this.detachAndCloseGuest(tab);
      if (failed) {
        this.residencyOptions.onSuspendTabRequested?.({
          tabId: tab.tabId,
          workspaceKey: tab.owner.workspaceKey,
          remoteSessionId: tab.owner.remoteSessionId,
          sessionId: tab.owner.sessionId,
          browserId: tab.owner.browserId,
          browserGeneration: tab.owner.browserGeneration,
          generation: failed.generation,
          residency: "suspended",
        });
      }
      return null;
    }
    if (!this.residencyCoordinator.completeRestore(tab.tabId, transition.generation)) return null;
    const completed = this.residencyCoordinator.get(tab.tabId);
    if (completed) {
      // renderer Only received restoring The point of start, after success, is no end, will be permanent restoring shell.
      this.residencyOptions.onResidencyChanged?.({
        tabId: tab.tabId,
        workspaceKey: tab.owner.workspaceKey,
        remoteSessionId: tab.owner.remoteSessionId,
        sessionId: tab.owner.sessionId,
        browserId: tab.owner.browserId,
        browserGeneration: tab.owner.browserGeneration,
        generation: completed.generation,
        residency: completed.residency === "live-visible" ? "live-visible" : "live-background",
      });
    }
    tab.restoredFromStore = false;
    await this.persistShell(tab);
    return guest;
  }

  private async restoreGuestState(tab: ManagedTab, guest: GuestWebContents): Promise<boolean> {
    let pageState = await this.residencyOptions.recoveryStore?.getPageState(tab.tabId);
    if (pageState && containsLocalPreviewHistory(pageState)) {
      // Serialized Chromium history can retain stale authorizations even in inactive entries.
      await this.residencyOptions.recoveryStore?.removePageState(tab.tabId);
      pageState = null;
    }
    if (pageState && pageState.entries.length > 0) {
      const activePageState = pageState.entries[pageState.activeIndex];
      if (tab.cachedUrl && activePageState?.url !== tab.cachedUrl) {
        // pageState Updated only when the budget is hanging; navigation will be updated after recovery shell, Leave the old picture.
        // Cold start must be logical shell The Current URL For example, you cannot take B Go back to the fast picture A.
        this.warn(
          `browser tab stale page-state ignored tabId=${tab.tabId} shellUrl=${redactBrowserUrlForLog(tab.cachedUrl)} pageStateUrl=${activePageState ? redactBrowserUrlForLog(activePageState.url) : "missing"}`,
        );
        await this.residencyOptions.recoveryStore?.removePageState(tab.tabId);
      } else {
        const acceptRestoredPageState = () => {
          const active = pageState.entries[pageState.activeIndex];
          tab.cachedUrl = active?.url ?? tab.cachedUrl;
          tab.cachedTitle = active?.title ?? tab.cachedTitle;
          return true;
        };
        try {
          this.log?.(
            `[browser-use] restore page-state start tabId=${tab.tabId} index=${pageState.activeIndex} entries=${redactBrowserUrlListForLog(pageState.entries.map((entry) => entry.url))}`,
          );
          await guest.navigationHistory.restore({
            entries: pageState.entries.map((entry) => ({ ...entry })),
            index: pageState.activeIndex,
          });
          this.log?.(
            `[browser-use] restore page-state complete tabId=${tab.tabId} url=${redactBrowserUrlForLog(safeStr(() => guest.getURL(), ""))} index=${safeStr(() => String(guest.navigationHistory.getActiveIndex()), "unknown")} entries=${safeStr(() => redactBrowserUrlListForLog(guest.navigationHistory.getAllEntries().map((entry) => entry.url)), "unknown")}`,
          );
          return acceptRestoredPageState();
        } catch (error) {
          const restoreAppliedDespiteAbort =
            String(error).includes("ERR_ABORTED") &&
            safeBool(() => {
              const actualEntries = guest.navigationHistory.getAllEntries();
              return (
                guest.navigationHistory.getActiveIndex() === pageState.activeIndex &&
                actualEntries.length === pageState.entries.length &&
                actualEntries.every((entry, index) => entry.url === pageState.entries[index]?.url)
              );
            }, false);
          if (restoreAppliedDespiteAbort) {
            // Electron 41 After the full history is written, it will continue to ERR_ABORTED Report is default about:blank was cancelled.
            // In fact navigationHistory To avoid errors effectively pageState Start for the second time URL and navigation.
            return acceptRestoredPageState();
          }
          this.warn(`browser tab page-state restore failed tabId=${tab.tabId}`, error);
          await this.residencyOptions.recoveryStore?.removePageState(tab.tabId);
        }
      }
    }
    if (!tab.cachedUrl) return false;
    try {
      const url = recoveryAddress(tab.cachedUrl)?.trim();
      if (!url) return false;
      if (isLocalRecoveryUrl(url)) {
        if (!/^file:/iu.test(url)) return false;
        const generation = tab.guestGeneration;
        const eligible = () => tab.guest === guest && tab.guestGeneration === generation &&
          !guest.isDestroyed() && tab.origin === "user" && !tab.openedByAgent && !tab.claimedByAgent &&
          !tab.temporarySession && !tab.owner.remoteSessionId && !!tab.owner.workspaceKey &&
          !tab.owner.workspaceKey.startsWith("remote:") && !isRemoteWorkspaceIdentity(tab.owner.workspaceKey) &&
          !!guest.session && this.residencyOptions.isSharedGuestSession?.(guest.session) === true;
        if (!eligible()) return false;
        const target = await resolveEmbeddedBrowserNavigationUrl(url, { signedLocalPreviewActive: true });
        if (!target.allowed || !target.rewritten || !eligible() || recoveryAddress(tab.cachedUrl)?.trim() !== url) return false;
        await guest.loadURL(target.url);
      } else {
        if (!isAllowedEmbeddedBrowserUrl(url, { signedLocalPreviewActive: true })) return false;
        await guest.loadURL(url);
      }
      return true;
    } catch (error) {
      this.warn(`browser tab URL restore failed tabId=${tab.tabId}`, error);
      return false;
    }
  }

  private async restoreReboundGuest(
    tab: ManagedTab,
    guest: GuestWebContents,
  ): Promise<GuestWebContents | null> {
    // Re-read mutable ownership after await: a tab can close or rebind meanwhile.
    const ownsLiveGuest = () => tab.lifecycle !== "closed" && tab.guest === guest;
    if (!ownsLiveGuest()) return null;
    const restored = await this.restoreGuestState(tab, guest);
    if (!restored || !ownsLiveGuest()) {
      if (ownsLiveGuest()) {
        this.warn(`browser tab guest rebind restore failed tabId=${tab.tabId}`);
      }
      return null;
    }
    this.log?.(
      `[browser-use] guest rebind restore complete tabId=${tab.tabId} url=${redactBrowserUrlForLog(tab.cachedUrl)}`,
    );
    await this.persistShell(tab);
    return guest;
  }

  private mayPersistForRecovery(tab: ManagedTab): boolean {
    const filter = this.residencyOptions.shouldPersistForRecovery;
    if (!filter) return true;
    try {
      return filter({
        tabId: tab.tabId,
        origin: tab.origin,
        owner: {
          windowId: tab.owner.windowId,
          workspaceKey: tab.owner.workspaceKey,
          ...(tab.owner.remoteSessionId ? { remoteSessionId: tab.owner.remoteSessionId } : {}),
          sessionId: tab.owner.sessionId,
        },
      });
    } catch {
      return false;
    }
  }

  /**
   * A task session became supervised: record its live agent tabs for restart recovery now (the
   * agent usually opened them before the user enrolled). The filter still decides each write.
   */
  async persistSessionTabsForRecovery(scope: {
    remoteSessionId?: string;
    sessionId: string;
  }): Promise<void> {
    const candidates = [...this.tabs.values()].filter(
      (tab) => tab.lifecycle !== "closed" && tab.origin === "agent",
    );
    for (const tab of candidates) {
      if (
        (tab.owner.remoteSessionId ?? "") !== (scope.remoteSessionId ?? "") ||
        tab.owner.sessionId !== scope.sessionId
      ) {
        continue;
      }
      await this.persistShell(tab);
    }
  }

  /**
   * Adopts agent tabs recovered after a restart into the in-app browser identity of the first
   * command of the same task session, window, workspace, remote session and client mode. The
   * stored identity belongs to a process that no longer exists; nothing else is adopted.
   */
  private adoptRecoveredAgentTabs(context: InternalExecutionContext): void {
    if (
      context.legacy === true ||
      context.browserId === "unclaimed-iab" ||
      context.browserId === "restored-iab" ||
      isUserChromeBrowserId(context.browserId)
    ) {
      return;
    }
    for (const tab of this.tabs.values()) {
      if (
        tab.awaitingAgentAdoption !== true ||
        tab.lifecycle === "closed" ||
        tab.origin !== "agent" ||
        tab.owner.windowId !== context.windowId ||
        tab.owner.workspaceKey !== context.workspaceKey ||
        (tab.owner.remoteSessionId ?? "") !== (context.remoteSessionId ?? "") ||
        tab.owner.sessionId !== context.sessionId ||
        tab.owner.clientMode !== context.clientMode
      ) {
        continue;
      }
      const previousKey = scopeKey(tab.owner);
      tab.owner = {
        ...tab.owner,
        browserId: context.browserId,
        browserGeneration: context.browserGeneration,
      };
      delete tab.awaitingAgentAdoption;
      const nextKey = scopeKey(tab.owner);
      for (const byScope of [this.activeTabByScope, this.defaultTabByScope]) {
        if (byScope.get(previousKey) === tab.tabId) {
          byScope.delete(previousKey);
          if (!byScope.has(nextKey)) byScope.set(nextKey, tab.tabId);
        }
      }
      this.log?.(`[browser-use] recovered agent tab adopted by its task tabId=${tab.tabId}`);
      // The pane learns the current browser identity of the shell it already shows.
      this.onOpenTabRequested?.(tab.tabId, tab.owner);
      void this.persistShell(tab);
    }
  }

  private async persistShell(tab: ManagedTab): Promise<void> {
    if (tab.temporarySession === true) {
      // Temporary signed-out sessions are never resurrected: an abrupt restart starts fresh
      // instead of restoring their URLs elsewhere (specs/browser-use.md, "Temporary signed-out
      // sessions"). Drop any shell written before the first guest attached.
      try {
        await this.residencyOptions.recoveryStore?.remove(tab.tabId);
      } catch (error) {
        this.warn(`browser temporary tab shell removal failed tabId=${tab.tabId}`, error);
      }
      return;
    }
    const store = this.residencyOptions.recoveryStore;
    if (!store || tab.lifecycle === "closed" || !this.mayPersistForRecovery(tab)) return;
    const residency = this.residencyCoordinator.get(tab.tabId);
    const record: BrowserTabShellRecord = {
      schemaVersion: 1,
      tabId: tab.tabId,
      windowBindingId: null,
      workspaceKey: tab.owner.workspaceKey,
      ...(tab.owner.remoteSessionId ? { remoteSessionId: tab.owner.remoteSessionId } : {}),
      sessionId: tab.owner.sessionId,
      browserId: tab.owner.browserId,
      browserGeneration: tab.owner.browserGeneration,
      origin: tab.origin,
      ...(tab.openedByAgent ? { openedByAgent: true as const } : {}),
      lifecycle: tab.lifecycle,
      restoreUrl: recoveryAddress(tab.cachedUrl),
      title: recoveryAddress(tab.cachedTitle),
      faviconUrl: recoveryAddress(tab.cachedFaviconUrl),
      viewport: tab.viewportOverride ? { ...tab.viewportOverride } : null,
      openedAt: tab.openedAt,
      lastSelectedAt: residency?.lastSelectedAt ?? null,
      updatedAt: this.now(),
    };
    try {
      await store.upsert(record);
    } catch (error) {
      this.warn(`browser tab shell persist failed tabId=${tab.tabId}`, error);
    }
  }

  private requireRendererOwnedTab(
    payload: BrowserViewCloseTabRequest & { windowId: number },
    options?: { skipRemoteSession?: boolean },
  ): ManagedTab;
  private requireRendererOwnedTab(
    payload: BrowserViewResidencyReportPayload & { windowId: number },
    options?: { skipRemoteSession?: boolean },
  ): ManagedTab;
  private requireRendererOwnedTab(
    payload:
      | (BrowserViewCloseTabRequest & { windowId: number })
      | (BrowserViewResidencyReportPayload & { windowId: number }),
    options?: { skipRemoteSession?: boolean },
  ): ManagedTab {
    const tab = this.tabs.get(payload.tabId);
    if (
      !tab ||
      tab.lifecycle === "closed" ||
      tab.owner.windowId !== payload.windowId ||
      tab.owner.workspaceKey !== payload.workspaceKey ||
      tab.owner.sessionId !== payload.sessionId ||
      (!options?.skipRemoteSession &&
        (tab.owner.remoteSessionId ?? "") !== (payload.remoteSessionId ?? ""))
    ) {
      throw new Error(`browser tab '${payload.tabId}' is unavailable for renderer scope`);
    }
    return tab;
  }

  private setupActivityTracking(tab: ManagedTab, guest: GuestWebContents): void {
    tab.activityCleanup?.();
    if (!guest.on || !guest.removeListener) return;
    const onDocumentChanged = (
      _event: unknown,
      _url: unknown,
      _inPlace: unknown,
      isMainFrame: unknown,
    ) => {
      if (tab.guest !== guest || isMainFrame === false) return;
      tab.verificationDocumentGeneration = (tab.verificationDocumentGeneration ?? 0) + 1;
      this.credentialFill.onDocumentChanged(tab.tabId);
      // Attention supervision (row 1531): a native top-document change re-revisions the lease.
      this.emitAttentionDocument(tab);
    };
    const onInPageDocumentChanged = (_event: unknown, _url: unknown, isMainFrame: unknown) => {
      onDocumentChanged(_event, _url, true, isMainFrame);
    };
    const onLoadingStarted = () => {
      if (tab.guest !== guest) return;
      tab.loading = true;
      this.refreshRuntimeProtection(tab.tabId);
    };
    const onLoadingStopped = () => {
      if (tab.guest !== guest) return;
      tab.loading = false;
      if (!this.guestRecoveryFlights.has(tab.tabId)) {
        tab.cachedUrl = safeStr(() => guest.getURL(), tab.cachedUrl);
        tab.cachedTitle = safeStr(() => guest.getTitle(), tab.cachedTitle);
      }
      this.refreshRuntimeProtection(tab.tabId);
      void this.persistShell(tab);
    };
    const onAudioChanged = () => this.refreshRuntimeProtection(tab.tabId);
    const onMediaStarted = () => {
      if (tab.guest !== guest) return;
      tab.mediaActive = true;
      this.refreshRuntimeProtection(tab.tabId);
    };
    const onMediaPaused = () => {
      if (tab.guest !== guest) return;
      tab.mediaActive = false;
      this.refreshRuntimeProtection(tab.tabId);
    };
    guest.on("did-start-navigation", onDocumentChanged);
    guest.on("did-navigate-in-page", onInPageDocumentChanged);
    guest.on("did-start-loading", onLoadingStarted);
    guest.on("did-stop-loading", onLoadingStopped);
    guest.on("audio-state-changed", onAudioChanged);
    guest.on("media-started-playing", onMediaStarted);
    guest.on("media-paused", onMediaPaused);
    tab.activityCleanup = () => {
      guest.removeListener?.("did-start-navigation", onDocumentChanged);
      guest.removeListener?.("did-navigate-in-page", onInPageDocumentChanged);
      guest.removeListener?.("did-start-loading", onLoadingStarted);
      guest.removeListener?.("did-stop-loading", onLoadingStopped);
      guest.removeListener?.("audio-state-changed", onAudioChanged);
      guest.removeListener?.("media-started-playing", onMediaStarted);
      guest.removeListener?.("media-paused", onMediaPaused);
    };
  }

  private refreshRuntimeProtection(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.residencyCoordinator.report(tabId, {
      loading: tab.loading,
      operationActive: this.hasRunningRequestForTab(tabId),
      captureActive: this.isTabCaptureActive(tab),
      audible: safeBool(() => tab.guest?.isCurrentlyAudible?.() ?? false, false),
      mediaActive: tab.mediaActive,
      downloadActive: this.hasPendingDownloadForTab(tabId),
    });
  }

  private hasRunningRequestForTab(tabId: string): boolean {
    return [...this.runningRequests.values()].some((request) => request.tabId === tabId);
  }

  private holdCaptureWork(tab: ManagedTab): () => void {
    const holds = this.captureWork.get(tab.tabId) ?? new Set<symbol>();
    const token = Symbol();
    holds.add(token);
    this.captureWork.set(tab.tabId, holds);
    this.refreshRuntimeProtection(tab.tabId);
    return () => {
      if (this.captureWork.get(tab.tabId) !== holds || !holds.delete(token)) return;
      if (holds.size === 0) this.captureWork.delete(tab.tabId);
      if (this.tabs.get(tab.tabId) === tab) this.refreshRuntimeProtection(tab.tabId);
    };
  }

  private isTabCaptureActive(tab: ManagedTab): boolean {
    return (
      (this.pictureInPictureLeases.get(tab.tabId)?.size ?? 0) > 0 ||
      this.inFlightScreenshots.has(tab.tabId) ||
      (this.captureWork.get(tab.tabId)?.size ?? 0) > 0 ||
      (this.abandonedScreenshotCaptures.get(tab.tabId) ?? 0) > 0 ||
      [...this.recordings.values()].some(
        (entry) => entry.tabId === tab.tabId && entry.status === "running",
      )
    );
  }

  private hasPendingDownloadForTab(tabId: string): boolean {
    return [...this.downloads.values()].some(
      (record) => record.tabId === tabId && record.state === "pending",
    );
  }

  private detachAndCloseGuest(tab: ManagedTab): void {
    const guest = tab.guest;
    // first close will give destroyed Events and Successions listener cleanup They were all destroyed
    // Electron It will continue to print "Object has been destroyed". First to dissolve CDP/session/listener, Closed to save
    // WebContents Quotes, both release the truth renderer, It will not change logical tab The life cycle.
    this.detachGuest(tab);
    this.closeGuestWebContents(tab, guest);
  }

  private rejectGuestAttach(
    tab: ManagedTab,
    guest: GuestWebContents,
    reason: BrowserGuestAttachRejectReason,
  ): BrowserGuestAttachResult {
    // scope/session Not matching the past return, renderer No reason for rejecting, waitForGuest
    // Only to wait full timeout; At the same time rejected incoming guest No unified cleaning, it may remain orphan WebContents.
    const recoveryRequested = this.requestGuestRebind(tab, reason);
    if (tab.guest !== guest) this.closeGuestWebContents(tab, guest);
    return { ok: false, reason, recoveryRequested };
  }

  private requestGuestRebind(tab: ManagedTab, reason: GuestRecoveryReason): boolean {
    tab.attachFailure = reason;
    if (tab.lifecycle === "closed" || tab.rebindRequested || !this.onOpenTabRequested) return false;
    tab.rebindRequested = true;
    this.log?.(`[browser-use] request guest rebind tabId=${tab.tabId} reason=${reason}`);
    this.onOpenTabRequested?.(tab.tabId, tab.owner);
    return true;
  }

  private closeGuestWebContents(tab: ManagedTab, guest = tab.guest): void {
    if (!guest || safeBool(() => guest.isDestroyed(), true)) return;
    try {
      guest.close({ waitForBeforeUnload: false });
    } catch (error) {
      this.warn(`browser guest close failed tabId=${tab.tabId}`, error);
    }
  }

  private now(): number {
    return this.residencyOptions.now?.() ?? Date.now();
  }

  private warn(message: string, error?: unknown): void {
    const suffix =
      error === undefined ? "" : ` error=${error instanceof Error ? error.message : String(error)}`;
    this.residencyOptions.warn?.(`${message}${suffix}`);
    this.log?.(`[browser-use] ${message}${suffix}`);
  }

  detach(key: string): void {
    const tab = this.tabs.get(key);
    if (tab) this.detachGuest(tab);
  }

  /**
   * renderer to be used React key replaced `<webview>` First, close the old guest of native CDP The corridor.
   *
   * Electron of `render-process-gone` Not every time they arrive first main of WebContents
   * to listen; renderer If you remove the nodes directly,`destroyed` It is not possible to call until it arrives debugger.detach(),
   * DevToolsSession It may still be analyzed client sending notice and triggering the main process UAF. here to take DOM destroyed
   * becoming main ACK The second phase, and the sender window + current guest id Double test to avoid delay
   * The old events have been interrupted tab The new guest.
   */
  async detachGuestBeforeReplacement(
    tabId: string,
    webContentsId: number,
    windowId: number,
  ): Promise<boolean> {
    const tab = this.tabs.get(tabId);
    if (!tab) return true;
    if (tab.owner.windowId !== windowId) {
      this.log?.(
        `[browser-use] detachGuestBeforeReplacement rejected tabId=${tabId} ` +
          `guestId=${webContentsId} reason=window-mismatch`,
      );
      return false;
    }

    const guest = tab.guest;
    if (!guest) return true;
    const guestIdMatches = safeBool(() => guest.id === webContentsId, false);
    if (!guestIdMatches) {
      this.log?.(
        `[browser-use] detachGuestBeforeReplacement rejected tabId=${tabId} ` +
          `guestId=${webContentsId} reason=guest-mismatch`,
      );
      return false;
    }
    if (safeBool(() => guest.isDestroyed(), true)) {
      // destroyed after native detach There is no security window; only previously confirmed CDP Closed to allow the change.
      if (tab.cdpAttached) {
        this.log?.(
          `[browser-use] detachGuestBeforeReplacement rejected tabId=${tabId} ` +
            `guestId=${webContentsId} reason=destroyed-with-cdp`,
        );
        return false;
      }
      this.detachGuest(tab);
      return true;
    }

    return this.beginGuestTeardown(tab, guest, "renderer replacement");
  }

  private beginGuestTeardown(
    tab: ManagedTab,
    guest: GuestWebContents,
    reason: string,
  ): Promise<boolean> {
    const existing = tab.guestTeardownFlight;
    if (existing) return existing;
    const flight = this.runGuestTeardown(tab, guest, reason);
    tab.guestTeardownFlight = flight;
    const clearFlight = () => {
      if (tab.guestTeardownFlight === flight) tab.guestTeardownFlight = undefined;
    };
    void flight.then(clearFlight, clearFlight);
    return flight;
  }

  private async runGuestTeardown(
    tab: ManagedTab,
    guest: GuestWebContents,
    reason: string,
  ): Promise<boolean> {
    if (tab.guest !== guest) return !tab.cdpAttached;
    tab.guestLifecycle = "detaching";

    // Stop the new first request/recording entered CDP; The request that has been submitted remains pendingCdpCommands
    // Protecting the number until it is true Promise settle. The external cancellation will not native command The wrong judgment is over.
    for (const request of this.runningRequests.values()) {
      if (request.tabId !== tab.tabId) continue;
      request.controller.abort(new DOMException(`browser guest ${reason}`, "AbortError"));
    }
    this.abortRecordings((entry) => entry.tabId === tab.tabId, `browser guest ${reason}`);

    const pendingAtStart = tab.pendingCdpCommands;
    const settled = await this.waitForGuestCdpIdle(tab, DEFAULT_GUEST_CDP_TEARDOWN_TIMEOUT_MS);
    if (!settled) {
      this.warn(
        `browser guest teardown cdp pending timeout tabId=${tab.tabId} ` +
          `pending=${tab.pendingCdpCommands} started=${pendingAtStart} reason=${reason}`,
      );
    }

    // destroyed The event may arrive first during the waiting period; detachGuest has been completed JS The side, but native
    // detach Only in cdpAttached=false It can be considered safe.
    if (tab.guest !== guest) return !tab.cdpAttached;
    if (safeBool(() => guest.isDestroyed(), true)) {
      if (tab.cdpAttached) {
        this.log?.(
          `[browser-use] guest teardown rejected on destroyed guest tabId=${tab.tabId} ` +
            `guestId=${safeStr(() => String(guest.id), "?")}`,
        );
        return false;
      }
      this.detachGuest(tab);
      return true;
    }

    try {
      if (guest.debugger.isAttached()) guest.debugger.detach();
      if (guest.debugger.isAttached()) {
        this.warn(
          `browser guest replacement cdp detach not confirmed tabId=${tab.tabId} ` +
            `guestId=${safeStr(() => String(guest.id), "?")}`,
        );
        return false;
      }
    } catch (error) {
      // Fail closed: retain previous node state on detach failure to prevent use-after-free window.
      this.warn(
        `browser guest replacement cdp detach failed tabId=${tab.tabId} ` +
          `guestId=${safeStr(() => String(guest.id), "?")}`,
        error,
      );
      if (tab.guest === guest && !safeBool(() => guest.isDestroyed(), true)) {
        tab.guestLifecycle = "attached";
      }
      return false;
    }

    this.log?.(
      `[browser-use] cdp detached before guest replacement tabId=${tab.tabId} ` +
        `guestId=${safeStr(() => String(guest.id), "?")}`,
    );
    tab.cdpAttached = false;
    tab.guestLifecycle = "detached";
    this.detachGuest(tab);
    return true;
  }

  private async waitForGuestCdpIdle(tab: ManagedTab, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (tab.pendingCdpCommands > 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(10, deadline - Date.now())),
      );
    }
    return tab.pendingCdpCommands === 0;
  }

  private detachGuest(tab: ManagedTab): void {
    const guest = tab.guest;
    const guestDestroyed = guest ? safeBool(() => guest.isDestroyed(), true) : true;
    if (guest && !this.guestRecoveryFlights.has(tab.tabId)) {
      tab.cachedUrl = safeStr(() => guest.getURL(), tab.cachedUrl);
      tab.cachedTitle = safeStr(() => guest.getTitle(), tab.cachedTitle);
    }
    this.pendingDialogs.delete(tab.tabId);
    tab.humanPickingActive = false;
    tab.focusEmulation?.reset();
    try {
      // Electron will be renderer unmount <webview> First to destroy guest; at this time listener The object was released,
      // Calling again session.removeListener It only produces meaningless "Object has been destroyed" The Diary.
      if (!guestDestroyed) tab.downloadCleanup?.();
    } catch (error) {
      // guest renderer being Chromium After the murder, the old session of removeListener They will also throw
      // "Object has been destroyed"; Cleaning Failure Can’t Stop Alternative guest of CDP Re-connected to the link.
      this.log?.(
        `[browser-use] detachGuest download cleanup failed tabId=${tab.tabId} error=${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      tab.downloadCleanup = undefined;
    }
    try {
      if (!guestDestroyed) tab.activityCleanup?.();
    } catch {
      // guest When it was destroyed listener cleanup Possible failure; residency The state needs to continue.
    } finally {
      tab.activityCleanup = undefined;
      tab.loading = false;
      tab.mediaActive = false;
    }
    // The collapse of the Guard can not be cancelled guestDestroyed The limitation: removeListener is pure JS side operations,
    // and here guest Citating in the altered scenes is often still alive, losing will allow the monitoring to accumulate between generations.
    try {
      tab.crashGuardCleanup?.();
    } catch {
      // guest When it was destroyed removeListener Possibly thrown "Object has been destroyed", It does not affect the receipt.
    } finally {
      tab.crashGuardCleanup = undefined;
    }
    // JS Cleaning of the layer: guest Change of Generation/Old after destruction "message" This step should not continue to be hanged native on the side
    // CDP It has nothing to do with ( DevToolsSession Not checked JS It is purely to prevent listening guest The generations accumulate.
    const cdpWasAttached = tab.cdpAttached;
    try {
      tab.cdpMessageCleanup?.();
    } catch (error) {
      this.log?.(
        `[browser-use] detachGuest cdp message cleanup failed tabId=${tab.tabId} error=${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      tab.cdpMessageCleanup = undefined;
    }
    try {
      tab.pageLogCleanup?.();
    } catch {
      // Removing listeners from a destroyed guest may throw; the recorder itself is kept for the tab.
    } finally {
      tab.pageLogCleanup = undefined;
    }
    if (guest) {
      const guestId = safeStr(() => String(guest.id), "?");
      if (guestDestroyed) {
        // Guest was destroyed prior to detach (e.g. renderer unmounted webview).
        // Calling detach() now is a no-op since native DevToolsAgentHost lifecycle ends with WebContents.
        // Log this condition so crashes or unexpected disconnections can be correlated with tab lifecycle events.
        if (cdpWasAttached) {
          this.log?.(
            `[browser-use] detachGuest cdp still attached on destroyed guest ` +
              `tabId=${tab.tabId} guestId=${guestId}`,
          );
        }
      } else {
        try {
          if (guest.debugger.isAttached()) guest.debugger.detach();
        } catch (error) {
          // Log detach failure explicitly so errors can be distinguished from clean detachments during debugging.
          this.warn(`browser guest cdp detach failed tabId=${tab.tabId} guestId=${guestId}`, error);
        }
      }
    }
    this.clearGuestCdpIdleRelease(tab);
    tab.guest = undefined;
    tab.cdpAttached = false;
    tab.guestLifecycle = guestDestroyed ? "destroyed" : "detached";
    tab.backgroundViewportFallback = undefined;
    // Viewport scale was tied to the previous guest's CDP session; clear it so the next guest resets metrics cleanly.
    tab.appliedViewportScale = undefined;
    tab.viewportMutation = undefined;
    this.residencyCoordinator.markDetached(tab.tabId);
    this.refreshRuntimeProtection(tab.tabId);
  }

  hasGuest(key: string): boolean {
    const tab = this.tabs.get(key);
    return Boolean(tab?.guest && tab.lifecycle !== "closed");
  }

  disposeAll(): void {
    this.unsubscribeCaptureActivity?.();
    for (const request of this.runningRequests.values()) {
      request.controller.abort(new DOMException("browser manager disposed", "AbortError"));
    }
    for (const tab of this.tabs.values()) {
      // A disposed manager keeps no CDP idle-release timer, whatever state the tab's guest is in.
      this.clearGuestCdpIdleRelease(tab);
      this.closeTab(tab, false);
    }
    for (const key of this.waiters.keys()) this.resolveWaiters(key, null);
    this.tabs.clear();
    this.closedTabIds.clear();
    this.activeTabByScope.clear();
    this.defaultTabByScope.clear();
    this.sessionNames.clear();
    this.naturalViewportByWindow.clear();
    for (const [tabId, waiters] of this.downloadWaiters) {
      let waiter = waiters[0];
      while (waiter) {
        this.finishDownloadWaiter(tabId, waiter, null);
        waiter = waiters[0];
      }
    }
    this.downloads.clear();
    this.queuedDownloads.clear();
    this.inFlightScreenshots.clear();
    this.abandonedScreenshotCaptures.clear();
    this.pictureInPictureLeases.clear();
    this.captureWork.clear();
    for (const entry of this.recordings.values()) {
      entry.controller.abort(new DOMException("browser manager disposed", "AbortError"));
      if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
      if (entry.artifact?.path)
        void rm(entry.artifact.path, { force: true }).catch(() => undefined);
    }
    this.recordings.clear();
    this.residencyCoordinator.dispose();
    this.restoredTabClaims.clear();
    for (const resolve of this.suspendAckWaiters.values()) resolve();
    this.suspendAckWaiters.clear();
    this.suspendFlights.clear();
    this.restoreFlights.clear();
    this.guestRecoveryFlights.clear();
    this.guestAttachFlights.clear();
  }

  private waitForGuest(tabId: string, signal?: AbortSignal): Promise<GuestWebContents | null> {
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise<GuestWebContents | null>((resolve) => {
      const waiter: PendingWaiter = {
        resolve,
        timer: setTimeout(() => {
          this.removeWaiter(tabId, waiter);
          this.log?.(`[browser-use] waitForGuest timeout tabId=${tabId}`);
          resolve(null);
        }, this.attachTimeoutMs),
        signal,
      };
      waiter.onAbort = () => {
        this.removeWaiter(tabId, waiter);
        resolve(null);
      };
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      const list = this.waiters.get(tabId) ?? [];
      list.push(waiter);
      this.waiters.set(tabId, list);
    });
  }

  private removeWaiter(tabId: string, waiter: PendingWaiter): void {
    clearTimeout(waiter.timer);
    if (waiter.onAbort) waiter.signal?.removeEventListener("abort", waiter.onAbort);
    const list = this.waiters.get(tabId);
    if (!list) return;
    const index = list.indexOf(waiter);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) this.waiters.delete(tabId);
  }

  private resolveWaiters(tabId: string, guest: GuestWebContents | null): void {
    const list = this.waiters.get(tabId);
    if (!list) return;
    this.waiters.delete(tabId);
    for (const waiter of list) {
      clearTimeout(waiter.timer);
      if (waiter.onAbort) waiter.signal?.removeEventListener("abort", waiter.onAbort);
      waiter.resolve(guest);
    }
  }
}

function linkAbortSignal(signal: AbortSignal | undefined, controller: AbortController): () => void {
  if (!signal) return () => undefined;
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return () => signal.removeEventListener("abort", abort);
}

function waitForPromiseWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ completed: true; value: T } | { completed: false }> {
  if (signal.aborted) return Promise.resolve({ completed: false });
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ completed: false });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ completed: true, value });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

const NEW_TAB_INITIAL_LOAD_TIMEOUT_MS = 5_000;

function waitForDelay(timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(completed);
    };
    const timer = setTimeout(() => finish(true), timeoutMs);
    const onAbort = () => finish(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<"matched" | "timeout" | "cancelled"> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal.aborted) return "cancelled";
    if (predicate()) return "matched";
    const remaining = deadline - Date.now();
    if (remaining <= 0) return "timeout";
    if (!(await waitForDelay(Math.min(50, remaining), signal))) return "cancelled";
  }
}

function readScreenshotSurfaceInvalidation(signal: AbortSignal | undefined): Error | undefined {
  if (!signal?.aborted) return undefined;
  if (signal.reason instanceof Error) return signal.reason;
  return new Error("browser screenshot activity was invalidated");
}

async function raceBackendExecution(
  execution: Promise<BrowserCommandResult>,
  signal: AbortSignal,
  command: BrowserCommand,
  startedAt: number,
): Promise<BrowserCommandResult> {
  if (signal.aborted) {
    return {
      ok: false,
      error: {
        code: "cancelled",
        message: "browser request cancelled after backend dispatch; side effects may have occurred",
        sideEffect: isSideEffecting(command) ? "uncertain" : "none",
      },
      elapsedMs: Date.now() - startedAt,
    };
  }
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (result: BrowserCommandResult) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () =>
      finish({
        ok: false,
        error: {
          code: "cancelled",
          message: isSideEffecting(command)
            ? "browser request cancelled after backend dispatch; side effects may have occurred"
            : "browser request cancelled",
          sideEffect: isSideEffecting(command) ? "uncertain" : "none",
        },
        elapsedMs: Date.now() - startedAt,
      });
    signal.addEventListener("abort", onAbort, { once: true });
    execution.then(finish, (error: unknown) =>
      finish({
        ok: false,
        error: {
          code: "execution_error",
          message: error instanceof Error ? error.message : String(error),
        },
        elapsedMs: Date.now() - startedAt,
      }),
    );
  });
}

function isBrowserViewportSize(value: unknown): value is BrowserViewportSize {
  if (!value || typeof value !== "object") return false;
  const viewport = value as Record<string, unknown>;
  return (
    Number.isInteger(viewport.width) &&
    Number(viewport.width) > 0 &&
    Number.isInteger(viewport.height) &&
    Number(viewport.height) > 0
  );
}

function isBrowserPointValue(value: unknown): value is { x: number; y: number } {
  if (!value || typeof value !== "object") return false;
  const point = value as Record<string, unknown>;
  return typeof point.x === "number" && typeof point.y === "number";
}

function abortError(): DOMException {
  return new DOMException("Browser recording cancelled", "AbortError");
}

function normalizeBackgroundViewport(viewport: BrowserViewportSize): BrowserViewportSize {
  return {
    width: Math.min(
      BROWSER_VIEWPORT_LIMITS.maxWidth,
      Math.max(BROWSER_VIEWPORT_LIMITS.minWidth, viewport.width),
    ),
    height: Math.min(
      BROWSER_VIEWPORT_LIMITS.maxHeight,
      Math.max(BROWSER_VIEWPORT_LIMITS.minHeight, viewport.height),
    ),
  };
}

function isPointerLocatorCommand(
  command: BrowserCommand,
): command is Extract<BrowserCommand, { method: "playwright" }> {
  return command.method === "playwright" && command.action.name === "locator" &&
    ["click", "dblclick", "setChecked"].includes(command.action.operation);
}

function isScreenshotCommand(command: BrowserCommand): boolean {
  return (
    command.method === "screenshot" ||
    (command.method === "playwright" && command.action.name === "elementScreenshot")
  );
}

function assertViewportOverride(viewport: BrowserViewportSize): void {
  if (
    !Number.isInteger(viewport.width) ||
    viewport.width < BROWSER_VIEWPORT_LIMITS.minWidth ||
    viewport.width > BROWSER_VIEWPORT_LIMITS.maxWidth ||
    !Number.isInteger(viewport.height) ||
    viewport.height < BROWSER_VIEWPORT_LIMITS.minHeight ||
    viewport.height > BROWSER_VIEWPORT_LIMITS.maxHeight
  ) {
    throw new Error("browser viewport is outside the supported free-size range");
  }
}

function safeStr(fn: () => string, fallback: string): string {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function safeBool(fn: () => boolean, fallback: boolean): boolean {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function normalizeDialogType(type: string | undefined): BrowserDialog["type"] {
  switch (type) {
    case "alert":
    case "confirm":
    case "prompt":
    case "beforeunload":
      return type;
    default:
      return "alert";
  }
}

/** Browser response meta It will enter the model track and the record; only retain origin/path, Never carry credential/query/hash. */
function sanitizeBrowserMetaUrl(value: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    const sanitized = url.toString();
    return url.pathname === "/" ? sanitized.slice(0, -1) : sanitized;
  } catch {
    // about:blank Waiting for legal opaque URL can also be URL Analysis; the internal string of the page that cannot be analyzed should not enter meta.
    return undefined;
  }
}
