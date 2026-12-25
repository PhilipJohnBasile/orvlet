import type { BrowserBackendType, BrowserViewportSize } from "./browser-control-context.js";

export type BrowserConsoleLevel = "debug" | "info" | "warning" | "error";

export interface BrowserConsoleMessagesOptions {
  /** Millisecond epoch timestamp; only newer entries are returned. */
  since?: number;
  /** Minimum severity; defaults to "info". */
  level?: BrowserConsoleLevel;
  /** At most this many of the newest entries (default 100, maximum 500). */
  limit?: number;
}

export interface BrowserNetworkRequestsOptions {
  since?: number;
  /** Case-insensitive substring, or a glob when it contains `*`. */
  urlPattern?: string;
  /** Only requests that failed or got a status of 400 or higher. */
  failedOnly?: boolean;
  limit?: number;
}

export interface BrowserConsoleMessage {
  id: number;
  timestamp: number;
  level: BrowserConsoleLevel;
  text: string;
  url?: string;
  lineNumber?: number;
}

export interface BrowserNetworkRequest {
  requestId: string;
  url: string;
  method: string;
  resourceType: string;
  timestamp: number;
  status?: number;
  statusText?: string;
  mimeType?: string;
  failed: boolean;
  errorText?: string;
  durationMs?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  bodyAvailable: boolean;
}

export interface BrowserResponseBody {
  requestId: string;
  url: string;
  mimeType: string;
  body: string;
  truncated: boolean;
  size: number;
}

export type BrowserErrorCode =
  | "backend_unavailable"
  | "capability_unsupported"
  | "duplicate_request_id"
  | "ref_not_found"
  | "navigation_blocked"
  | "timeout"
  | "renderer_unreachable"
  | "cancelled"
  | "execution_error"
  // Account steps stay with the user (specs/browser-account-actions-v153-row-1374.md).
  | "account_action_requires_user"
  | "account_action_stale"
  | "credential_fill_refused"
  | "browser_access_paused"
  // Attention supervision (specs/browser-use.md): sensitive steps pause until the user resumes,
  // and stale bindings after a tab/workspace mismatch are surfaced as a refusal.
  | "attention_pause_requires_user"
  | "attention_resume_stale"
  // Your Chrome: the user has not granted this site (specs/browser-use.md).
  | "site_not_granted";

/** A held account step; mirrors browserAccountActionChallengeSchema in @orvlet/shared. */
export interface BrowserAccountActionChallenge {
  challengeId: string;
  kind:
    | "password-field"
    | "verification-code-field"
    | "payment-card-field"
    | "account-form-submit"
    | "page-script-on-account-page";
  origin: string;
  target: string;
  step: string;
}

export interface BrowserPageState {
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  scrollX?: number;
  scrollY?: number;
  viewportWidth?: number;
  viewportHeight?: number;
}

export interface BrowserSnapshotElement {
  ref: string;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  selector: string;
  xpath: string;
  rect: { x: number; y: number; width: number; height: number };
  inViewport: boolean;
  parentRef?: string;
  framePath?: string;
  attributes?: Record<string, string>;
}

export interface BrowserSnapshotDomNode {
  tag: string;
  depth: number;
  inViewport: boolean;
  ref?: string;
  role?: string;
  name?: string;
  text?: string;
  attributes?: Record<string, string>;
}

export interface BrowserSnapshot {
  url: string;
  title: string;
  elements: BrowserSnapshotElement[];
  truncated: boolean;
  dom?: BrowserSnapshotDomNode[];
  domTruncated?: boolean;
}

/** controlled tab The summary ( list The order is returned; and @orvlet/shared of browserTabSummarySchema Mirror is synchronized. */
export interface BrowserTabSummary {
  tabId: string;
  url: string;
  title: string;
  /** guest Currently true CSS viewport; normal/free-size All must be returned. */
  viewport: BrowserViewportSize;
  /** Currently seen/Activated built-in browsers tab; agent Use it to prefer to read the page that the user is viewing. */
  active?: boolean;
  lifecycle?: "active" | "deliverable" | "handoff";
}

export interface BrowserUserTabInfo {
  id: string;
  lastOpened?: string;
  tabGroup?: string;
  title?: string;
  url?: string;
}

export interface BrowserResponseMeta {
  browserUse: true;
  backendType: BrowserBackendType;
  browserId: string;
  browserGeneration: number;
  openTabIds: string[];
  tabId?: string;
  currentUrl?: string;
  lifecycle?: "active" | "deliverable" | "handoff" | "closed";
}

/** JS Information on the window ( getDialog to return). */
export interface BrowserDialog {
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultPrompt?: string;
}

export interface BrowserRecordingArtifact {
  path: string;
  mimeType: "video/webm";
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  frameCount: number;
}

export interface BrowserRecordingJob {
  id: string;
  status: "running" | "completed" | "failed" | "cancelled";
  phase: "preparing" | "capturing" | "finalizing" | "completed" | "failed" | "cancelled";
  progress: number;
  startedAt: number;
  updatedAt: number;
  artifact?: BrowserRecordingArtifact;
  error?: string;
}

export interface BrowserVerificationReceipt {
  verificationId: string;
  label: string;
  checkedUrl: string;
  checkedAt: number;
  outcome: "passed" | "failed" | "error" | "cancelled" | "stale";
  message?: string;
  workspaceKey: string;
  remoteSessionId?: string;
  sessionId: string;
  turnId: string;
  browserId: string;
  browserGeneration: number;
  tabId: string;
  revealToken?: string;
}

/** One image asset of a page, fetched through the page's own session (row 1811). */
export interface BrowserPageImage {
  url: string;
  source: "img" | "srcset" | "icon" | "meta" | "background" | "svg";
  mimeType: string;
  bytes: number;
  base64: string;
  width?: number;
  height?: number;
  alt?: string;
}

export interface BrowserPageImagesResult {
  images: BrowserPageImage[];
  skipped: Array<{ url: string; reason: string }>;
  truncated: boolean;
}

export interface BrowserCommandResult {
  verification?: BrowserVerificationReceipt;
  ok: boolean;
  state?: BrowserPageState;
  snapshot?: BrowserSnapshot;
  image?: { base64: string; mimeType: "image/png" };
  /** list Command Back: All controlled under the current session window tab of the summary. */
  tabs?: BrowserTabSummary[];
  userTabs?: BrowserUserTabInfo[];
  tab?: BrowserTabSummary;
  /** evaluate Return: Page expression can JSON The sequence of results. */
  value?: unknown;
  /** pageImages return (row 1811). */
  pageImages?: BrowserPageImagesResult;
  /** elementInfo Return: information of the coordinate element (unfathomed and ignored). */
  element?: BrowserSnapshotElement;
  /** getDialog Return to: Current JS No window; no window; no windows; no window null. */
  dialog?: BrowserDialog | null;
  recording?: BrowserRecordingJob;
  consoleMessages?: BrowserConsoleMessage[];
  networkRequests?: BrowserNetworkRequest[];
  responseBody?: BrowserResponseBody;
  error?: { code: BrowserErrorCode; message: string; sideEffect?: "none" | "uncertain" };
  meta?: BrowserResponseMeta;
  accountAction?: BrowserAccountActionChallenge;
  elapsedMs: number;
}
