/**
 * Supervised browser sessions with attention-based pauses (specs/browser-use.md, "Attention
 * supervision (row 1531)"; specs/openai-announcement-parity-2025-2026.md, Row1531).
 *
 * The user explicitly enrolls one task's browser session in one window. From then on a sensitive
 * browser step runs only while the user's trusted attention is on that session: the owner window is
 * focused and not minimized or hidden, and the step's tab is the selected, visible tab of the pane.
 * Leaving (blur, minimize, hide, a closed tab or window, a hand navigation, a run that ended, a
 * restart or an agent reconnect) latches a pause that only the human Resume control releases, after
 * the current destination and document were revalidated. Attention is bound to the window, the
 * workspace identity, the remote session, the task, the run, the tab and the document revision: a
 * missing, stale or page-supplied attention signal never authorizes an action. Pure: shared by the
 * Local Host owner, Main and the renderer; no I/O.
 */
import { z } from "zod";
import type { BrowserCommand } from "./commands.js";

/** Error code of a sensitive step held because the supervised session is paused or unattended. */
export const BROWSER_ATTENTION_PAUSED_CODE = "attention_pause_requires_user";
/** Error code of a step whose page is no longer the document the user resumed on. */
export const BROWSER_ATTENTION_STALE_CODE = "attention_resume_stale";

export const browserAttentionPauseReasonSchema = z.enum([
  "window-blur",
  "window-minimized",
  "window-hidden",
  "window-closed",
  "tab-left",
  "tab-closed",
  "navigation",
  "run-ended",
  "restart",
  "reconnect",
  "page-changed",
  "unattended",
]);
export type BrowserAttentionPauseReason = z.infer<typeof browserAttentionPauseReasonSchema>;

const scopeFields = {
  workspaceKey: z.string().min(1).max(2048),
  workspaceIdentity: z.string().min(1).max(2048).optional(),
  remoteSessionId: z.string().min(1).max(512).optional(),
  sessionId: z.string().min(1).max(512),
};

/** The task's browser session; the window is always the IPC sender or event binding, never a field. */
export const browserAttentionSupervisionScopeSchema = z.object(scopeFields).strict();
export type BrowserAttentionSupervisionScope = z.infer<typeof browserAttentionSupervisionScopeSchema>;

/**
 * The validated attention lease: what Main rechecked when the user resumed. It binds the
 * authorization to the window, workspace identity, remote session, task, run, tab and document
 * revision, so a stale or mismatched lease cannot authorize a step.
 */
export const browserAttentionLeaseSchema = z
  .object({
    leaseId: z.string().min(1).max(256),
    windowId: z.number().int().nonnegative(),
    ...scopeFields,
    /** The run the user resumed for; bound at the first step after resume, when it was missing. */
    runId: z.string().min(1).max(512).optional(),
    tabId: z.string().min(1).max(512),
    documentId: z.string().min(1).max(512),
    destinationUrl: z.string().max(4096),
    resumedAt: z.number().int().nonnegative(),
  })
  .strict();
export type BrowserAttentionLease = z.infer<typeof browserAttentionLeaseSchema>;

/** Renderer → Main: the user's explicit choice to supervise this session, or to stop. */
export const browserAttentionSupervisionEnrollRequestSchema = z
  .object({ ...scopeFields, enrolled: z.boolean() })
  .strict();
export type BrowserAttentionSupervisionEnrollRequest = z.infer<
  typeof browserAttentionSupervisionEnrollRequestSchema
>;

/**
 * Renderer → Main: the human Resume control. It names the pause it answers and the destination the
 * bar displayed; the owner compares both with the live tab before it releases anything. A tab focus
 * change is not approval: only this deliberate control resumes.
 */
export const browserAttentionSupervisionResumeRequestSchema = z
  .object({
    ...scopeFields,
    pauseId: z.string().min(1).max(256),
    tabId: z.string().min(1).max(512),
    displayedUrl: z.string().max(4096),
  })
  .strict();
export type BrowserAttentionSupervisionResumeRequest = z.infer<
  typeof browserAttentionSupervisionResumeRequestSchema
>;

/** Renderer → Main: ask for the current supervision state of one session (also pushed on change). */
export const browserAttentionSupervisionQueryRequestSchema = z.object(scopeFields).strict();
export type BrowserAttentionSupervisionQueryRequest = z.infer<
  typeof browserAttentionSupervisionQueryRequestSchema
>;

export const browserAttentionResumeRefusalSchema = z.enum([
  "not-enrolled",
  "not-paused",
  "wrong-pause",
  "window-unattended",
  "tab-unattended",
  "tab-unavailable",
  "destination-changed",
]);
export type BrowserAttentionResumeRefusal = z.infer<typeof browserAttentionResumeRefusalSchema>;

export interface BrowserAttentionSupervisionResumeResult {
  resumed: boolean;
  refusal?: BrowserAttentionResumeRefusal;
}

/** Main's live facts at a control request or signal; only Main can read them from the browser. */
export const browserAttentionLiveFactsSchema = z
  .object({
    /** The owner window is focused and neither minimized nor hidden. */
    windowAttentive: z.boolean(),
    /** The selected, visible tab of the browser pane in that window. */
    activeTabId: z.string().max(512).optional(),
    /** The tab the control or step concerns is the selected, visible one. */
    tabSelected: z.boolean(),
    /** Main has a live tab (guest) to read the destination and document from. */
    tabAvailable: z.boolean(),
    /** The browser's own top-document identity (a CDP loader id); never a page-supplied value. */
    documentId: z.string().max(512).optional(),
    destinationUrl: z.string().max(4096),
    destinationTitle: z.string().max(2048),
  })
  .strict();
export type BrowserAttentionLiveFacts = z.infer<typeof browserAttentionLiveFactsSchema>;

/** Main → Renderer: the session's supervision state, pushed on every change and on request. */
export const browserAttentionSupervisionStateSchema = z
  .object({
    ...scopeFields,
    enrolled: z.boolean(),
    /** False with `unavailableReason` when there is no trusted attention signal for this session. */
    available: z.boolean(),
    unavailableReason: z.enum(["remote-session", "unsupported-backend", "attention-signal-missing"]).optional(),
    paused: z.boolean(),
    pauseId: z.string().max(256).optional(),
    reason: browserAttentionPauseReasonSchema.optional(),
    pausedAt: z.number().int().nonnegative().optional(),
    /** The live destination of the tab the pause concerns, as Main reads it; updated while paused. */
    destination: z
      .object({ tabId: z.string().max(512), url: z.string().max(4096), title: z.string().max(2048) })
      .strict()
      .optional(),
    /** The tab the user resumed on; the next sensitive step must still be on that document. */
    resumedTabId: z.string().max(512).optional(),
  })
  .strict();
export type BrowserAttentionSupervisionState = z.infer<typeof browserAttentionSupervisionStateSchema>;

/**
 * The Local Host owner's control envelope: Main snapshots its live facts and relays the user's
 * deliberate choice; the owner answers with the new state and, when it released a pause, the lease.
 */
export const browserAttentionControlSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    action: z.enum(["enroll", "unenroll", "resume", "query"]),
    ...scopeFields,
    windowId: z.number().int().nonnegative(),
    pauseId: z.string().min(1).max(256).optional(),
    tabId: z.string().min(1).max(512).optional(),
    displayedUrl: z.string().max(4096).optional(),
    facts: browserAttentionLiveFactsSchema,
  })
  .strict();
export type BrowserAttentionControl = z.infer<typeof browserAttentionControlSchema>;

/** The owner's answer to a control request; Main relays `state` to the window's renderer. */
export const browserAttentionControlResultSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    ok: z.boolean(),
    refusal: browserAttentionResumeRefusalSchema.optional(),
    unavailableReason: z.enum(["remote-session", "unsupported-backend", "attention-signal-missing"]).optional(),
    state: browserAttentionSupervisionStateSchema,
  })
  .strict();
export type BrowserAttentionControlResult = z.infer<typeof browserAttentionControlResultSchema>;

/** Trusted attention facts, one per event; produced by Main only. */
export const browserAttentionSignalSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("window-attention"),
      windowId: z.number().int().nonnegative(),
      attentive: z.boolean(),
      departure: z.enum(["window-blur", "window-minimized", "window-hidden", "window-closed"]).optional(),
    })
    .strict(),
  z
    .object({ kind: z.literal("tab-selection"), windowId: z.number().int().nonnegative(), activeTabId: z.string().min(1).max(512) })
    .strict(),
  z
    .object({
      kind: z.literal("document"),
      tabId: z.string().min(1).max(512),
      documentId: z.string().min(1).max(512),
      url: z.string().max(4096),
      title: z.string().max(2048),
    })
    .strict(),
  z.object({ kind: z.literal("tab-closed"), tabId: z.string().min(1).max(512) }).strict(),
  z.object({ kind: z.literal("run-ended"), runId: z.string().min(1).max(512).optional() }).strict(),
]);
export type BrowserAttentionSignal = z.infer<typeof browserAttentionSignalSchema>;

/**
 * Steps that act on a page or change where it is. Reads (state, screenshots, snapshots, element
 * facts, logs), waits, scroll/hover pointer moves, tab bookkeeping and the zero-secret credential
 * request are not held: they have no external effect and the pause must not blind the agent to
 * where it is.
 */
const SENSITIVE_METHODS = new Set<BrowserCommand["method"]>([
  "navigate",
  "back",
  "forward",
  "reload",
  "click",
  "type",
  "press",
  "cuaKeypress",
  "fill",
  "select",
  "check",
  "drag",
  "cuaDrag",
  "evaluate",
  // Fetches every image with the page's cookies (row 1811).
  "pageImages",
  "handleDialog",
]);

const SENSITIVE_LOCATOR_OPERATIONS = new Set([
  "click",
  "dblclick",
  "fill",
  "press",
  "selectOption",
  "setChecked",
  "evaluate",
  "downloadMedia",
]);

const SENSITIVE_PLAYWRIGHT_ACTIONS = new Set(["evaluate", "fileChooserSetFiles"]);

export function isAttentionSensitiveBrowserCommand(command: BrowserCommand): boolean {
  if (command.method === "playwright") {
    const action = command.action;
    if (action.name === "locator") return SENSITIVE_LOCATOR_OPERATIONS.has(action.operation);
    return SENSITIVE_PLAYWRIGHT_ACTIONS.has(action.name);
  }
  return SENSITIVE_METHODS.has(command.method);
}

const REASON_TEXT: Record<BrowserAttentionPauseReason, string> = {
  "window-blur": "you switched to another window",
  "window-minimized": "you minimized the Orvlet window",
  "window-hidden": "the Orvlet window was hidden",
  "window-closed": "the Orvlet window was closed",
  "tab-left": "you left the session's browser tab",
  "tab-closed": "the session's browser tab was closed",
  navigation: "the page changed while the agent was not acting",
  "run-ended": "the run you resumed for ended (it was stopped or finished)",
  restart: "Orvlet restarted",
  reconnect: "the agent reconnected",
  "page-changed": "the page changed after you resumed",
  unattended: "the step's tab was not the one you were watching",
};

export function describeBrowserAttentionPause(reason: BrowserAttentionPauseReason): string {
  return REASON_TEXT[reason];
}

/** The refusal the agent sees for a held step; it names the human control and never page text. */
export function browserAttentionPausedMessage(reason: BrowserAttentionPauseReason): string {
  return `This supervised browser session is paused because ${describeBrowserAttentionPause(reason)}. The step was not done. Ask the user to look at the session's browser tab in Orvlet and choose Resume supervised session; a tab or window change is not approval.`;
}

export const BROWSER_ATTENTION_UNATTENDED_MESSAGE =
  "This supervised browser session acts only on the tab the user is watching in Orvlet. The step was not done: it targets a tab that is not selected and visible in the focused Orvlet window. Ask the user to select that tab, then try again.";

export const BROWSER_ATTENTION_STALE_MESSAGE =
  "The page changed after the user resumed this supervised browser session, so the step was not done on the new page. The session is paused again; ask the user to check the page and choose Resume supervised session.";

export const BROWSER_ATTENTION_BINDING_MESSAGE =
  "This supervised browser session's attention was validated in another workspace or remote session, so the step was not done. Ask the user to resume supervision in the window this task belongs to.";

export const BROWSER_ATTENTION_UNSUPPORTED_BACKEND_MESSAGE =
  "This supervised browser session acts only in Orvlet's own browser pane, where Orvlet can verify the user's attention. The step was not done: it targets a browser backend (the user's Chrome) without a trusted attention signal. Use the Orvlet browser for this task, or ask the user to stop supervision.";

export const BROWSER_ATTENTION_UNAVAILABLE_MESSAGE =
  "Supervision is unavailable for this browser session (no trusted attention signal), so sensitive browser steps are paused. Ask the user to work in the Orvlet window on this Mac, or to stop supervision.";
