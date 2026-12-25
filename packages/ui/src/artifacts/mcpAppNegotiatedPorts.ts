/**
 * The negotiated, approval-gated ports of one MCP App mount (specs/mcp-apps.md, "Stateful
 * interactions and negotiated capabilities", row 1538). Every write goes through the window store
 * with this mount id, so a closed or replaced mount is stale. The user approves full screen and
 * each file save; Main owns the native save dialog and the write (`saveFileGuarded`).
 */
import type { SaveFileResult } from "@orvlet/shared";
import type { ConfirmDialogRequest } from "@/store/confirmDialogStore.js";
import type {
  McpAppDocumentApply,
  McpAppDocumentExportOutcome,
  McpAppDocumentRead,
  McpAppDocumentStepOutcome,
  McpAppDocumentTargetState,
  McpAppFileSaveOutcome,
  McpAppNegotiatedPorts,
  McpAppPromptAnswer,
  McpAppSamplingOutcome,
} from "./mcpAppNegotiatedHandlers.js";
import type { McpAppSamplingRequest } from "./mcpAppSampling.js";
import type { McpAppPageTool, McpAppPageToolCallResult } from "./mcpAppPageTools.js";
import { formatMcpAppByteSize, type McpAppDownloadFile } from "./mcpAppHostCapabilities.js";
import { mcpAppInstanceStore, type McpAppInstanceIdentity, type McpAppInstanceStore } from "./mcpAppInstanceStore.js";

/**
 * The one workspace document a task app may co-edit (row 1621). `read`/`write` go through the
 * workspace file service's editor read/save; the port adds the user approval and stale checks.
 */
export interface McpAppDocumentSource {
  relativePath: string;
  read(): Promise<McpAppDocumentRead>;
  write(baseRevision: string, newText: string): Promise<McpAppDocumentApply>;
  /** Shared undo/redo through the owner's history; absent when the Host predates them. */
  undo?(baseRevision: string): Promise<McpAppDocumentStepOutcome>;
  redo?(baseRevision: string): Promise<McpAppDocumentStepOutcome>;
  /** Guarded export to another workspace file; absent when the Host predates it. */
  targetState?(targetRelativePath: string): Promise<McpAppDocumentTargetState>;
  exportCopy?(
    baseRevision: string,
    targetRelativePath: string,
    expectedTargetRevision: string | null,
  ): Promise<McpAppDocumentExportOutcome>;
}

/**
 * Sampling for one task app (row 1621): runs one approved request through the task's model
 * owner. Absent (no task, or no model owner in this window), sampling is not announced.
 */
export interface McpAppSamplingSource {
  sample(request: McpAppSamplingRequest): Promise<McpAppSamplingOutcome>;
}

/**
 * Page-registered tools for one task app (row 1621): where the mount's current set is
 * published to the agent-side owner and where approved model calls come back in
 * (specs/mcp-apps.md, "Agent-side owner"). Absent (no task, or the agent service does not
 * offer the page-tool methods), the capability stays unannounced.
 */
export interface McpAppPageToolsSource {
  onToolsChanged(tools: readonly McpAppPageTool[], mountId: string): void;
  /**
   * Subscribes this mount to model calls of its tools. The frame calls it once its bridge
   * exists, with `invoke` bound to `McpAppBridgeHost.invokePageTool` (which asks the user
   * before the page runs); the returned function removes the subscription.
   */
  subscribeInvokes?(
    mountId: string,
    invoke: (exposedName: string, args: unknown) => Promise<McpAppPageToolCallResult>,
  ): () => void;
  /** Set by tests only; production waits the full invocation deadline. */
  callTimeoutMs?: number;
}

export interface McpAppStatefulSource {
  instance: McpAppInstanceIdentity;
  /** The task's workspace path for model context; null where there is no task (Apps page). */
  modelContextWorkspacePath: string | null;
  /** A bound co-editing document (row 1621); only wired for an app opened from a task. */
  document?: McpAppDocumentSource;
  /** Sampling through the task's model (row 1621); only wired for an app opened from a task. */
  sampling?: McpAppSamplingSource;
  /** Page-registered tools (row 1621); only wired for an app opened from a task. */
  pageTools?: McpAppPageToolsSource;
}

export type McpAppConfirm = (options: {
  title: string;
  description: string;
  confirmLabel: string;
}) => Promise<McpAppPromptAnswer>;

/** The part of the window's confirmation store an app prompt uses. */
export interface McpAppPromptDialogs {
  getState(): {
    pendingRequest?: unknown;
    requestChoice(request: ConfirmDialogRequest): Promise<"confirm" | "cancel" | "dismiss">;
  };
}

/**
 * Asks through the window's confirmation dialog. When another Orvlet prompt is already open the
 * app's prompt is not shown and the open one is left alone: the answer is `busy`, never a decline
 * the user did not make.
 */
export function createMcpAppPromptAsker(dialogs: McpAppPromptDialogs): McpAppConfirm {
  return async (options) => {
    const state = dialogs.getState();
    if (state.pendingRequest) return "busy";
    return (await state.requestChoice(options)) === "confirm" ? "allowed" : "declined";
  };
}

export type McpAppGuardedSave = (
  payload: { data: ArrayBuffer; suggestedName: string },
  isCurrent: () => boolean | Promise<boolean>,
) => Promise<SaveFileResult>;

export function createMcpAppNegotiatedPorts(input: {
  stateful: McpAppStatefulSource;
  mountId: string;
  serverName: string;
  confirm: McpAppConfirm;
  /** Absent (no native guarded save on this platform): file export is not announced. */
  saveFileGuarded?: McpAppGuardedSave;
  applyDisplayMode: (mode: "inline" | "fullscreen") => void;
  /** Row 1961: shows or returns the task's floating panel; absent, pip is not announced. */
  applyPip?: (mode: "inline" | "pip") => void;
  notice: (message: string) => void;
  store?: McpAppInstanceStore;
}): McpAppNegotiatedPorts {
  const { stateful, mountId, serverName, confirm, saveFileGuarded } = input;
  const store = input.store ?? mcpAppInstanceStore;
  const workspacePath = stateful.modelContextWorkspacePath;
  const document = stateful.document && stateful.instance.taskId ? stateful.document : undefined;
  const sampling = stateful.sampling && stateful.instance.taskId ? stateful.sampling : undefined;
  const pageTools = stateful.pageTools && stateful.instance.taskId ? stateful.pageTools : undefined;
  return {
    ...(workspacePath !== null && stateful.instance.taskId
      ? { modelContext: { workspacePath, stage: (update) => store.stageContext(mountId, update) } }
      : {}),
    instanceState: {
      read: () => store.readState(mountId),
      write: (json) => store.writeState(mountId, json),
    },
    fullscreen: {
      confirm: () =>
        confirm({
          title: `Show ${serverName}'s app full screen?`,
          description:
            "It covers the Orvlet window. Orvlet's header with Exit full screen stays visible above it.",
          confirmLabel: "Full screen",
        }),
      apply: input.applyDisplayMode,
    },
    ...(input.applyPip && stateful.instance.taskId
      ? {
          pip: {
            confirm: () =>
              confirm({
                title: `Show ${serverName}'s app in a floating panel?`,
                description:
                  "A small panel stays on top of this task's window. You can return the app to the chat or close the panel at any time.",
                confirmLabel: "Show floating panel",
              }),
            apply: input.applyPip,
          },
        }
      : {}),
    ...(saveFileGuarded
      ? {
          downloadFile: async (file: McpAppDownloadFile): Promise<McpAppFileSaveOutcome> => {
            const answer = await confirm({
              title: `Save a file from ${serverName}?`,
              description: `The app wants to save "${file.name}" (${file.mimeType}, ${formatMcpAppByteSize(file.bytes.byteLength)}). You choose where in the next step.`,
              confirmLabel: "Choose location…",
            });
            if (answer !== "allowed") return answer;
            if (!store.isCurrent(mountId)) return "stale";
            const data = file.bytes.slice().buffer as ArrayBuffer;
            const result = await saveFileGuarded({ data, suggestedName: file.name }, () => store.isCurrent(mountId));
            if (result.success) return "saved";
            if (result.canceled) return "cancelled";
            if (result.error === "stale_scene" || result.error === "stale_owner") return "stale";
            return "failed";
          },
        }
      : {}),
    ...(document
      ? {
          documentCoedit: {
            path: document.relativePath,
            read: async (): Promise<McpAppDocumentRead> => {
              if (!store.isCurrent(mountId)) return { error: "This app instance is no longer open" };
              return document.read();
            },
            confirm: (summary) =>
              confirm({
                title: summary.title,
                description: summary.description,
                confirmLabel: summary.confirmLabel ?? "Apply edits",
              }),
            apply: async (baseRevision, newText): Promise<McpAppDocumentApply> => {
              if (!store.isCurrent(mountId)) return { status: "stale" };
              return document.write(baseRevision, newText);
            },
            ...(document.undo && document.redo
              ? {
                  undo: async (baseRevision: string): Promise<McpAppDocumentStepOutcome> => {
                    if (!store.isCurrent(mountId)) return { status: "stale" };
                    return document.undo!(baseRevision);
                  },
                  redo: async (baseRevision: string): Promise<McpAppDocumentStepOutcome> => {
                    if (!store.isCurrent(mountId)) return { status: "stale" };
                    return document.redo!(baseRevision);
                  },
                }
              : {}),
            ...(document.targetState && document.exportCopy
              ? {
                  targetState: async (targetPath: string): Promise<McpAppDocumentTargetState> => {
                    if (!store.isCurrent(mountId)) return { error: "This app instance is no longer open" };
                    return document.targetState!(targetPath);
                  },
                  exportCopy: async (
                    baseRevision: string,
                    targetPath: string,
                    expectedTargetRevision: string | null,
                  ): Promise<McpAppDocumentExportOutcome> => {
                    if (!store.isCurrent(mountId)) return { status: "stale" };
                    return document.exportCopy!(baseRevision, targetPath, expectedTargetRevision);
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(sampling
      ? {
          sampling: {
            confirm: (summary: { title: string; description: string }) =>
              confirm({ title: summary.title, description: summary.description, confirmLabel: "Ask the model" }),
            sample: async (request: McpAppSamplingRequest): Promise<McpAppSamplingOutcome> => {
              if (!store.isCurrent(mountId)) return { error: "This app instance is no longer open" };
              return sampling.sample(request);
            },
          },
        }
      : {}),
    ...(pageTools
      ? {
          pageTools: {
            confirm: (summary: { title: string; description: string; confirmLabel?: string }) =>
              confirm({
                title: summary.title,
                description: summary.description,
                confirmLabel: summary.confirmLabel ?? "Run app tool",
              }),
            onToolsChanged: (tools: readonly McpAppPageTool[]) => pageTools.onToolsChanged(tools, mountId),
            ...(pageTools.callTimeoutMs !== undefined ? { callTimeoutMs: pageTools.callTimeoutMs } : {}),
          },
        }
      : {}),
    announceSandbox: true,
    notice: (notice) => input.notice(notice.message),
  };
}
