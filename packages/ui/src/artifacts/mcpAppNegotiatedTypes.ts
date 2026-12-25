/**
 * Shared negotiated-capability types for the MCP Apps bridge (specs/mcp-apps.md, rows 1538/1621).
 * Split from mcpAppNegotiatedHandlers.ts for the repository file-size governance cap; the
 * handlers module re-exports these names so existing imports keep working.
 */
import type { McpAppDisplayMode, McpAppDownloadFile, McpAppModelContextUpdate } from "./mcpAppHostCapabilities.js";
import type { McpAppSamplingRequest } from "./mcpAppSampling.js";
import type { McpAppPageTool } from "./mcpAppPageTools.js";

/**
 * The user's answer to an Orvlet prompt. `busy`: another Orvlet prompt was already open, so this one
 * was never shown (it is not the user's decline and never reported as one).
 */
export type { McpAppDisplayMode };
export type McpAppPromptAnswer = "allowed" | "declined" | "busy";

/** The outcome of an approval-gated request, as the pane reports it. */
export type McpAppFileSaveOutcome = "saved" | "declined" | "busy" | "cancelled" | "stale" | "failed";
export type McpAppStageOutcome = "staged" | "cleared" | "stale" | "too-large" | "no-task";

/** A refusal or unsupported request the pane shows (never silent). */
export interface McpAppCapabilityNotice {
  capability: "display" | "file" | "model-context" | "instance-state" | "document" | "sampling" | "page-tools";
  message: string;
}

/** The outcome of one approved sampling request through the task's model owner (row 1621). */
export type McpAppSamplingOutcome = { model: string; text: string } | { error: string };

/** The bound document as its file owner read it, or why it could not be read. */
export type McpAppDocumentRead = { revision: string; text: string } | { error: string };
/** The outcome of writing an approved proposal through the normal editor save path. */
export type McpAppDocumentApply =
  | { status: "applied"; revision: string }
  | { status: "changed" | "stale" | "failed" };
/** The outcome of one shared undo/redo step through the document owner's history (row 1621). */
export type McpAppDocumentStepOutcome = McpAppDocumentApply | { status: "nothing" };
/** An export target as observed before approval, or why it cannot be verified. */
export type McpAppDocumentTargetState =
  | { exists: false }
  | { exists: true; revision: string }
  | { error: string };
/** The outcome of an approved export through the owner's guarded copy. */
export type McpAppDocumentExportOutcome =
  | { status: "exported"; revision: string }
  | { status: "changed-source" | "changed-target" | "stale" | "failed" };

export interface McpAppNegotiatedPorts {
  /** Apps opened from a task: the context staged for the user's next message in that task. */
  modelContext?: {
    /** The task's workspace path; `file:` references must stay inside it. */
    workspacePath: string;
    stage(update: McpAppModelContextUpdate | null): McpAppStageOutcome;
  };
  /** Orvlet's UI-private instance state extension (`undefined` read: the mount is stale). */
  instanceState?: {
    read(): string | null | undefined;
    write(json: string | null): boolean;
  };
  /** Full screen: asks the user, then applies the mode the pane shows. */
  fullscreen?: {
    confirm(): Promise<McpAppPromptAnswer>;
    apply(mode: "inline" | "fullscreen"): void;
  };
  /** Picture-in-picture: asks the user, then shows or returns the task's floating panel. */
  pip?: {
    confirm(): Promise<McpAppPromptAnswer>;
    apply(mode: "inline" | "pip"): void;
  };
  /** File export: asks the user, then Main's guarded native save. */
  downloadFile?(file: McpAppDownloadFile): Promise<McpAppFileSaveOutcome>;
  /**
   * Document co-editing (row 1621): one bound workspace document. The handlers validate and
   * compute the new text; `confirm` asks the user and `apply` writes through the editor save
   * path guarded by the base revision. Absent, the methods stay unknown.
   */
  documentCoedit?: {
    path: string;
    read(): Promise<McpAppDocumentRead>;
    confirm(summary: { title: string; description: string; confirmLabel?: string }): Promise<McpAppPromptAnswer>;
    apply(baseRevision: string, newText: string): Promise<McpAppDocumentApply>;
    /** Shared undo/redo over saved versions; absent (older Host), the methods stay unknown. */
    undo?(baseRevision: string): Promise<McpAppDocumentStepOutcome>;
    redo?(baseRevision: string): Promise<McpAppDocumentStepOutcome>;
    /** Guarded export to another workspace file; absent, the method stays unknown. */
    targetState?(targetPath: string): Promise<McpAppDocumentTargetState>;
    exportCopy?(
      baseRevision: string,
      targetPath: string,
      expectedTargetRevision: string | null,
    ): Promise<McpAppDocumentExportOutcome>;
  };
  /**
   * Sampling (row 1621): `confirm` asks the user, then `sample` runs the approved request
   * through the task's model owner. Absent, `sampling/createMessage` stays unknown.
   */
  sampling?: {
    confirm(summary: { title: string; description: string }): Promise<McpAppPromptAnswer>;
    sample(request: McpAppSamplingRequest): Promise<McpAppSamplingOutcome>;
  };
  /**
   * Page-registered tools (row 1621): registrations are published through `onToolsChanged`;
   * each invocation asks the user through `confirm` before the page is called. Absent, the
   * `orvlet/page-tools/*` methods stay unknown. `callTimeoutMs` is set by tests only.
   */
  pageTools?: {
    confirm(summary: { title: string; description: string; confirmLabel?: string }): Promise<McpAppPromptAnswer>;
    onToolsChanged(tools: readonly McpAppPageTool[]): void;
    callTimeoutMs?: number;
  };
  /** Announce `hostCapabilities.sandbox` (nothing granted). */
  announceSandbox?: boolean;
  /** Shows a refusal or an unsupported request in the pane. */
  notice(notice: McpAppCapabilityNotice): void;
}

export type McpAppRequestId = string | number | undefined;
export type McpAppNegotiatedErrorKind = "methodNotFound" | "invalidParams" | "denied" | "rateLimited";

/** Why full screen ends without the app asking: the user, an Orvlet prompt, or an app tool call. */
export type McpAppFullscreenExitReason = "user" | "prompt" | "tool";

/**
 * Back-off after the user declines (or cancels the save dialog): no prompt of that kind for 30 s,
 * and none at all in this mount after three declines, so an app cannot keep reopening a
 * window-global prompt to pressure the user.
 */
export const MCP_APP_PROMPT_COOLDOWN_MS = 30_000;
export const MCP_APP_PROMPT_MAX_DECLINES = 3;

export type McpAppPromptKind = "display" | "file" | "document" | "sampling" | "page-tools";

/** What the bridge lends the handlers: answers, notifications and whether the mount is closed. */
export interface McpAppNegotiatedContext {
  serverName: string;
  ports: McpAppNegotiatedPorts | undefined;
  reply(id: McpAppRequestId, result: unknown): void;
  fail(id: McpAppRequestId, kind: McpAppNegotiatedErrorKind, message: string): void;
  notify(method: string, params: unknown): void;
  /** Sends one JSON-RPC request to the page (an approved page-tool invocation, row 1621). */
  requestPage(id: string, method: string, params: unknown): void;
  isClosed(): boolean;
  now(): number;
}
