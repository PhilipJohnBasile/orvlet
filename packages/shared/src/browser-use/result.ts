import { z } from "zod";
import { browserVerificationReceiptSchema } from "./verification.js";
import { browserErrorCodeSchema, browserPageStateSchema } from "./commands.js";
import { browserViewportSizeSchema } from "./command-metadata.js";
import { browserBackendTypeSchema } from "./backend.js";
import { browserAccountActionChallengeSchema } from "./account-action.js";
import { browserSnapshotSchema, browserSnapshotElementSchema } from "./snapshot.js";
import {
  browserConsoleMessageSchema,
  browserNetworkRequestSchema,
  browserResponseBodySchema,
} from "./page-logs.js";

/**
 * Controlled tab summary (returned by the list command: the agent uses tabId to locate a specific tab (including tabs opened by humans).
 */
export const browserTabSummarySchema = z
  .object({
    tabId: z.string(),
    url: z.string(),
    title: z.string(),
    /** guest: the current actual CSS viewport; normal/free-size must always be returned. */
    viewport: browserViewportSizeSchema,
    /**
     * main: the most recently seen/activated built-in browser tab. Used by the JAN agent so that after the user manually changes the address,
     * it binds to and reads the current page first, instead of misreading the session default tab.
     */
    active: z.boolean().optional(),
    lifecycle: z.enum(["active", "deliverable", "handoff"]).optional(),
  })
  .strict();
export type BrowserTabSummary = z.infer<typeof browserTabSummarySchema>;

/** The browser session has not yet claimed the user's IAB tab; until claimed, normal Tab commands cannot be executed. */
export const browserUserTabInfoSchema = z
  .object({
    id: z.string().min(1),
    lastOpened: z.string().optional(),
    tabGroup: z.string().optional(),
    title: z.string().optional(),
    url: z.string().optional(),
  })
  .strict();
export type BrowserUserTabInfo = z.infer<typeof browserUserTabInfoSchema>;

/** JS window information (returned by getDialog). */
export const browserDialogSchema = z
  .object({
    type: z.enum(["alert", "confirm", "prompt", "beforeunload"]),
    message: z.string(),
    defaultPrompt: z.string().optional(),
  })
  .strict();
export type BrowserDialog = z.infer<typeof browserDialogSchema>;

/** Browser-command UI/client metadata; not automatically converted into a model image block. */
export const browserResponseMetaSchema = z
  .object({
    browserUse: z.literal(true),
    backendType: browserBackendTypeSchema,
    browserId: z.string().min(1),
    browserGeneration: z.number().int().nonnegative(),
    openTabIds: z.array(z.string()),
    tabId: z.string().optional(),
    currentUrl: z.string().optional(),
    lifecycle: z.enum(["active", "deliverable", "handoff", "closed"]).optional(),
  })
  .strict();
export type BrowserResponseMeta = z.infer<typeof browserResponseMetaSchema>;

export const browserRecordingArtifactSchema = z
  .object({
    path: z.string().min(1),
    mimeType: z.literal("video/webm"),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: z.number().positive(),
    durationMs: z.number().nonnegative(),
    frameCount: z.number().int().nonnegative(),
  })
  .strict();
export type BrowserRecordingArtifact = z.infer<typeof browserRecordingArtifactSchema>;

export const browserRecordingJobSchema = z
  .object({
    id: z.string().min(1),
    status: z.enum(["running", "completed", "failed", "cancelled"]),
    phase: z.enum(["preparing", "capturing", "finalizing", "completed", "failed", "cancelled"]),
    progress: z.number().min(0).max(1),
    startedAt: z.number().nonnegative(),
    updatedAt: z.number().nonnegative(),
    artifact: browserRecordingArtifactSchema.optional(),
    error: z.string().optional(),
  })
  .strict();
export type BrowserRecordingJob = z.infer<typeof browserRecordingJobSchema>;

/**
 * browser-command results (from three sources: the agent BrowserControlPort / protocol result / main executor).
 * Screenshots become images; navigation/getState return state; snapshot returns a snapshot; list returns tabs; failures are restructured into errors.
 */
/** One image asset of a page, fetched through the page's own session (row 1811). */
export const browserPageImageSchema = z
  .object({
    url: z.string().min(1),
    source: z.enum(["img", "srcset", "icon", "meta", "background", "svg"]),
    mimeType: z.string().min(1),
    bytes: z.number().int().nonnegative(),
    base64: z.string(),
    width: z.number().int().nonnegative().optional(),
    height: z.number().int().nonnegative().optional(),
    alt: z.string().optional(),
  })
  .strict();
export type BrowserPageImage = z.infer<typeof browserPageImageSchema>;

export const browserPageImagesResultSchema = z
  .object({
    images: z.array(browserPageImageSchema),
    skipped: z.array(z.object({ url: z.string(), reason: z.string() }).strict()),
    /** True when more images were found than were returned. */
    truncated: z.boolean(),
  })
  .strict();
export type BrowserPageImagesResult = z.infer<typeof browserPageImagesResultSchema>;

export const browserCommandResultSchema = z
  .object({
    ok: z.boolean(),
    verification: browserVerificationReceiptSchema.optional(),
    state: browserPageStateSchema.optional(),
    snapshot: browserSnapshotSchema.optional(),
    image: z
      .object({ base64: z.string(), mimeType: z.literal("image/png") })
      .strict()
      .optional(),
    /** list return command: includes only tabs visible in the current window/workspace/session/generation scope. */
    tabs: z.array(browserTabSummarySchema).optional(),
    /** Returned by BrowserUser.openTabs(): strictly separate from tabs.list() for tabs owned by the current session. */
    userTabs: z.array(browserUserTabInfoSchema).optional(),
    /** newTab return: the single real tab. */
    tab: browserTabSummarySchema.optional(),
    /** evaluate return: the sequence of page-expression results that can be serialized to JSON. */
    value: z.unknown().optional(),
    /** pageImages return (row 1811). */
    pageImages: browserPageImagesResultSchema.optional(),
    /** elementInfo return: information about the element at the coordinates (reuses the fast image element structure; unrecognized parts are ignored). */
    element: browserSnapshotElementSchema.optional(),
    /** getDialog return: the current JS dialog; null if there is no dialog. */
    dialog: browserDialogSchema.nullable().optional(),
    /** WebView external recording tasks; the temp path is first materialized by the host, then rewritten to a workspace path. */
    recording: browserRecordingJobSchema.optional(),
    /** consoleMessages / networkRequests / responseBody returns (specs/browser-use.md). */
    consoleMessages: z.array(browserConsoleMessageSchema).optional(),
    networkRequests: z.array(browserNetworkRequestSchema).optional(),
    responseBody: browserResponseBodySchema.optional(),
    error: z
      .object({
        code: browserErrorCodeSchema,
        message: z.string(),
        sideEffect: z.enum(["none", "uncertain"]).optional(),
      })
      .strict()
      .optional(),
    meta: browserResponseMetaSchema.optional(),
    /** A held account step (error code account_action_requires_user). */
    accountAction: browserAccountActionChallengeSchema.optional(),
    elapsedMs: z.number().nonnegative(),
  })
  .strict();
export type BrowserCommandResult = z.infer<typeof browserCommandResultSchema>;
