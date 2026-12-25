import { z } from "zod";

/** The free size and the Agent viewport API share the same set of CSS px safety boundaries. */
export const BROWSER_VIEWPORT_LIMITS = {
  minWidth: 320,
  maxWidth: 3840,
  minHeight: 320,
  maxHeight: 2160,
} as const;

/** Agent: fixed logic used when creating or opening a new page viewport; it does not belong to the human browser display preferences. */
export const DEFAULT_AGENT_BROWSER_VIEWPORT = {
  width: 1280,
  height: 720,
} as const;

export const browserViewportSizeSchema = z
  .object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .strict();
export type BrowserViewportSize = z.infer<typeof browserViewportSizeSchema>;

/** setViewportSize input bounds; the actual viewport may be larger than the free size. */
export const browserViewportInputSchema = browserViewportSizeSchema.extend({
  width: z
    .number()
    .int()
    .min(BROWSER_VIEWPORT_LIMITS.minWidth)
    .max(BROWSER_VIEWPORT_LIMITS.maxWidth),
  height: z
    .number()
    .int()
    .min(BROWSER_VIEWPORT_LIMITS.minHeight)
    .max(BROWSER_VIEWPORT_LIMITS.maxHeight),
});

export const BROWSER_VIEWPORT_ZOOM_OPTIONS = [
  "fit",
  "50",
  "75",
  "100",
  "125",
  "150",
  "200",
] as const;
export const browserViewportZoomSchema = z.enum(BROWSER_VIEWPORT_ZOOM_OPTIONS);
export type BrowserViewportZoom = z.infer<typeof browserViewportZoomSchema>;

export const DEFAULT_BROWSER_VIEWPORT_ZOOM: BrowserViewportZoom = "fit";

/** Only for human users' browser tab display preferences; Agent viewport operations cannot read or write them. */
export const embeddedBrowserViewportPreferenceSchema = z
  .object({
    mode: z.enum(["normal", "responsive"]),
    viewport: browserViewportInputSchema,
    zoom: browserViewportZoomSchema,
  })
  .strict();
export type EmbeddedBrowserViewportPreference = z.infer<
  typeof embeddedBrowserViewportPreferenceSchema
>;

export const DEFAULT_EMBEDDED_BROWSER_VIEWPORT_PREFERENCE: EmbeddedBrowserViewportPreference = {
  mode: "normal",
  viewport: { width: 393, height: 852 },
  zoom: DEFAULT_BROWSER_VIEWPORT_ZOOM,
};

/** Common browser-use command methods; each branch corresponds to a BrowserCommand method. */
export const browserCommandMethodSchema = z.enum([
  "navigate",
  "back",
  "forward",
  "reload",
  "snapshot",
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
  "screenshot",
  "getState",
  "elementInfo",
  "evaluate",
  "pageImages",
  "extractData",
  "getDialog",
  "handleDialog",
  "waitFor",
  "playwright",
  "playwrightWaitForTimeout",
  "capabilities",
  "browserVisibilityGet",
  "browserVisibilitySet",
  "browserViewportSet",
  "browserViewportReset",
  "recordingStart",
  "recordingStatus",
  "recordingCancel",
  "activateTab",
  "newTab",
  "finalize",
  "finalizeTabs",
  "listUserTabs",
  "claimTab",
  "markDeliverable",
  "markHandoff",
  "nameSession",
  "turnEnded",
  "closeSession",
  "cancelRequest",
  "close",
  "list",
  "consoleMessages",
  "networkRequests",
  "responseBody",
  "requestCredentialFill",
]);
export type BrowserCommandMethod = z.infer<typeof browserCommandMethodSchema>;

/** Client mode; determines boundary handling for desktop continuity and phone replayability. */
export const browserClientModeSchema = z.enum(["desktop-continuous", "web-remote-replayable"]);
export type BrowserClientMode = z.infer<typeof browserClientModeSchema>;

/** The session context carried by each command. */
export const browserCommandContextSchema = z
  .object({
    /** workspaceIdentity?.trim() || workspacePath; the isolated and controlled tab to recycle. */
    workspaceKey: z.string().min(1),
    sessionId: z.string().min(1),
    /** Controlled tab id; if absent, it means the session activity is the controlled tab. */
    tabId: z.string().min(1).optional(),
    requestId: z.string().min(1),
    clientMode: browserClientModeSchema,
  })
  .strict();
export type BrowserCommandContext = z.infer<typeof browserCommandContextSchema>;

/** Structured error code: without touching the underlying layer, it clarifies the cause of failure to the model. */
export const browserErrorCodeSchema = z.enum([
  "backend_unavailable",
  "capability_unsupported",
  "duplicate_request_id",
  "ref_not_found",
  "navigation_blocked",
  "timeout",
  "renderer_unreachable",
  "cancelled",
  "execution_error",
  // Account steps stay with the user (specs/browser-account-actions-v153-row-1374.md).
  "account_action_requires_user",
  "account_action_stale",
  // Credential fill (specs/browser-credential-fill-v153-row1376.md): refused or not completed, and
  // page observation paused after a fill until the user resumes browser access.
  "credential_fill_refused",
  "browser_access_paused",
  // Attention supervision (specs/browser-use.md): a sensitive step pauses until the user resumes
  // or a stale binding is detected after a tab/workspace change.
  "attention_pause_requires_user",
  "attention_resume_stale",
  // Your Chrome: the site has not been granted by the user (specs/browser-use.md).
  "site_not_granted",
]);
export type BrowserErrorCode = z.infer<typeof browserErrorCodeSchema>;

/** Basic page state (returned by getState / after navigation). */
export const browserPageStateSchema = z
  .object({
    url: z.string(),
    title: z.string(),
    canGoBack: z.boolean(),
    canGoForward: z.boolean(),
    scrollX: z.number().optional(),
    scrollY: z.number().optional(),
    viewportWidth: z.number().optional(),
    viewportHeight: z.number().optional(),
  })
  .strict();
export type BrowserPageState = z.infer<typeof browserPageStateSchema>;
