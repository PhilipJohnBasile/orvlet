/**
 * The negotiated part of the MCP Apps bridge (specs/mcp-apps.md, "Stateful interactions and
 * negotiated capabilities", row 1538): what `ui/initialize` announces beyond the base capabilities
 * and the handlers of `ui/update-model-context`, `ui/request-display-mode`, `ui/download-file` and
 * Orvlet's `orvlet/instance-state/*` extension. Pure: it validates and decides, and the injected
 * ports stage context, keep state, ask the user and save. `McpAppBridgeHost` owns the message
 * loop, limits and teardown, and delegates here.
 */
import {
  MCP_APP_INSTANCE_STATE_EXTENSION,
  MCP_APP_INSTANCE_STATE_MAX_BYTES,
  MCP_APP_INSTANCE_STATE_METHODS,
  MCP_APP_SANDBOX_GRANTS,
  parseMcpAppDownloadRequest,
  parseMcpAppInstanceState,
  parseMcpAppModelContextUpdate,
} from "./mcpAppHostCapabilities.js";
import {
  MCP_APP_DOCUMENT_EXTENSION,
  MCP_APP_DOCUMENT_MAX_EDIT_CHARS,
  MCP_APP_DOCUMENT_MAX_EDITS,
  MCP_APP_DOCUMENT_MAX_INLINE_CHARS,
  MCP_APP_DOCUMENT_METHODS,
} from "./mcpAppDocumentCoedit.js";
import { McpAppDocumentHandlers } from "./mcpAppDocumentHandlers.js";
import { MCP_APP_SAMPLING_METHOD } from "./mcpAppSampling.js";
import { McpAppSamplingHandlers } from "./mcpAppSamplingHandlers.js";
import {
  MCP_APP_PAGE_TOOL_METHODS,
  MCP_APP_PAGE_TOOLS_EXTENSION,
  MCP_APP_PAGE_TOOLS_MAX_TOOLS,
  mcpAppPageToolNamespace,
  pageToolErrorResult,
  type McpAppPageTool,
  type McpAppPageToolCallResult,
} from "./mcpAppPageTools.js";
import { McpAppDisplayHandlers } from "./mcpAppDisplayHandlers.js";
import { McpAppPageToolHandlers } from "./mcpAppPageToolHandlers.js";
import type {
  McpAppCapabilityNotice, McpAppDocumentApply, McpAppDocumentExportOutcome,
  McpAppDocumentRead, McpAppDocumentStepOutcome, McpAppDocumentTargetState,
  McpAppDisplayMode, McpAppFileSaveOutcome, McpAppFullscreenExitReason, McpAppNegotiatedContext,
  McpAppNegotiatedErrorKind, McpAppNegotiatedPorts, McpAppPromptAnswer,
  McpAppSamplingOutcome, McpAppStageOutcome, McpAppPromptKind as PromptKind,
  McpAppRequestId as RequestId,
} from "./mcpAppNegotiatedTypes.js";
import { MCP_APP_PROMPT_COOLDOWN_MS, MCP_APP_PROMPT_MAX_DECLINES } from "./mcpAppNegotiatedTypes.js";
export type {
  McpAppCapabilityNotice, McpAppDocumentApply, McpAppDocumentExportOutcome,
  McpAppDocumentRead, McpAppDocumentStepOutcome, McpAppDocumentTargetState,
  McpAppDisplayMode, McpAppFileSaveOutcome, McpAppFullscreenExitReason, McpAppNegotiatedContext,
  McpAppNegotiatedErrorKind, McpAppNegotiatedPorts, McpAppPromptAnswer,
  McpAppSamplingOutcome, McpAppStageOutcome,
} from "./mcpAppNegotiatedTypes.js";
export { MCP_APP_PROMPT_COOLDOWN_MS, MCP_APP_PROMPT_MAX_DECLINES } from "./mcpAppNegotiatedTypes.js";

const NEGOTIATED_METHODS = new Set<string>([
  "ui/request-display-mode",
  "ui/update-model-context",
  "ui/download-file",
  MCP_APP_INSTANCE_STATE_METHODS.get,
  MCP_APP_INSTANCE_STATE_METHODS.set,
  MCP_APP_DOCUMENT_METHODS.get,
  MCP_APP_DOCUMENT_METHODS.readRange,
  MCP_APP_DOCUMENT_METHODS.proposeEdit,
  MCP_APP_DOCUMENT_METHODS.undo,
  MCP_APP_DOCUMENT_METHODS.redo,
  MCP_APP_DOCUMENT_METHODS.export,
  MCP_APP_SAMPLING_METHOD,
  MCP_APP_PAGE_TOOL_METHODS.register,
  MCP_APP_PAGE_TOOL_METHODS.unregister,
]);

export class McpAppNegotiatedHandlers {
  private fileRequestPending = false;
  private documentHandlersInstance: McpAppDocumentHandlers | null = null;
  private samplingHandlersInstance: McpAppSamplingHandlers | null = null;
  private pageToolHandlersInstance: McpAppPageToolHandlers | null = null;
  private readonly declines: Record<PromptKind, { count: number; at: number }> = {
    display: { count: 0, at: 0 },
    file: { count: 0, at: 0 },
    document: { count: 0, at: 0 },
    sampling: { count: 0, at: 0 },
    "page-tools": { count: 0, at: 0 },
  };

  private readonly display: McpAppDisplayHandlers;

  constructor(private readonly context: McpAppNegotiatedContext) {
    this.display = new McpAppDisplayHandlers(context, {
      blocked: () => this.promptBlocked("display"),
      declined: () => this.recordDecline("display"),
    });
  }

  private documentHandlers(port: NonNullable<McpAppNegotiatedPorts["documentCoedit"]>): McpAppDocumentHandlers {
    this.documentHandlersInstance ??= new McpAppDocumentHandlers({
      serverName: this.context.serverName,
      port,
      reply: (id, result) => this.context.reply(id, result),
      fail: (id, kind, message) => this.context.fail(id, kind, message),
      notice: (notice) => this.context.ports?.notice(notice),
      isClosed: () => this.context.isClosed(),
      exitFullscreenForPrompt: () => this.exitFullscreen("prompt"),
      promptBlocked: () => this.promptBlocked("document"),
      recordDecline: () => this.recordDecline("document"),
    });
    return this.documentHandlersInstance;
  }

  private samplingHandlers(port: NonNullable<McpAppNegotiatedPorts["sampling"]>): McpAppSamplingHandlers {
    this.samplingHandlersInstance ??= new McpAppSamplingHandlers({
      serverName: this.context.serverName,
      port,
      reply: (id, result) => this.context.reply(id, result),
      fail: (id, kind, message) => this.context.fail(id, kind, message),
      notice: (notice) => this.context.ports?.notice(notice),
      isClosed: () => this.context.isClosed(),
      exitFullscreenForPrompt: () => this.exitFullscreen("prompt"),
      promptBlocked: () => this.promptBlocked("sampling"),
      recordDecline: () => this.recordDecline("sampling"),
      now: () => this.context.now(),
    });
    return this.samplingHandlersInstance;
  }

  private pageToolHandlers(port: NonNullable<McpAppNegotiatedPorts["pageTools"]>): McpAppPageToolHandlers {
    this.pageToolHandlersInstance ??= new McpAppPageToolHandlers({
      serverName: this.context.serverName,
      port,
      reply: (id, result) => this.context.reply(id, result),
      fail: (id, kind, message) => this.context.fail(id, kind, message),
      notice: (notice) => this.context.ports?.notice(notice),
      isClosed: () => this.context.isClosed(),
      requestPage: (id, method, params) => this.context.requestPage(id, method, params),
      exitFullscreenForPrompt: () => this.exitFullscreen("prompt"),
      promptBlocked: () => this.promptBlocked("page-tools"),
      recordDecline: () => this.recordDecline("page-tools"),
      ...(port.callTimeoutMs !== undefined ? { callTimeoutMs: port.callTimeoutMs } : {}),
    });
    return this.pageToolHandlersInstance;
  }

  /** The mount's page-registered tools (row 1621); empty when the port is not wired. */
  listPageTools(): readonly McpAppPageTool[] {
    return this.pageToolHandlersInstance?.listTools() ?? [];
  }

  /**
   * Invokes one page-registered tool by exposed name (row 1621). The handler approves and
   * round-trips; unwired, this is an honest error result rather than a guessed success.
   */
  async invokePageTool(exposedName: string, args: unknown): Promise<McpAppPageToolCallResult> {
    const port = this.context.ports?.pageTools;
    if (!port) return pageToolErrorResult("This app has no page-registered tools");
    return this.pageToolHandlers(port).invoke(exposedName, args);
  }

  /** Routes a page response to a waiting page-tool invocation; false when none claims it. */
  handleResponse(message: { id?: string | number; result?: unknown; error?: { code: number; message: string } }): boolean {
    return this.pageToolHandlersInstance?.handleResponse(message) ?? false;
  }

  /** The mount closed: page-tool registrations die and waiting invocations fail honestly. */
  closeNegotiated(): void {
    this.pageToolHandlersInstance?.close();
  }

  get currentDisplayMode(): McpAppDisplayMode {
    return this.display.current;
  }

  /** What `ui/initialize` announces beyond the base capabilities: exactly what is wired. */
  capabilities(): Record<string, unknown> {
    const ports = this.context.ports;
    if (!ports) return {};
    const experimental: Record<string, unknown> = {
      ...(ports.instanceState
        ? {
            [MCP_APP_INSTANCE_STATE_EXTENSION]: {
              version: 1,
              maxBytes: MCP_APP_INSTANCE_STATE_MAX_BYTES,
              lifetime: "window",
            },
          }
        : {}),
      ...(ports.documentCoedit
        ? {
            [MCP_APP_DOCUMENT_EXTENSION]: {
              version: 1,
              path: ports.documentCoedit.path,
              maxInlineChars: MCP_APP_DOCUMENT_MAX_INLINE_CHARS,
              maxEditChars: MCP_APP_DOCUMENT_MAX_EDIT_CHARS,
              maxEdits: MCP_APP_DOCUMENT_MAX_EDITS,
              ...(ports.documentCoedit.undo && ports.documentCoedit.redo ? { sharedUndo: true } : {}),
              ...(ports.documentCoedit.targetState && ports.documentCoedit.exportCopy ? { export: true } : {}),
            },
          }
        : {}),
      ...(ports.pageTools
        ? {
            [MCP_APP_PAGE_TOOLS_EXTENSION]: {
              version: 1,
              maxTools: MCP_APP_PAGE_TOOLS_MAX_TOOLS,
              namespace: mcpAppPageToolNamespace(this.context.serverName),
            },
          }
        : {}),
    };
    return {
      ...(ports.modelContext ? { updateModelContext: { text: {}, structuredContent: {}, resourceLink: {} } } : {}),
      ...(ports.sampling ? { sampling: {} } : {}),
      ...(ports.downloadFile ? { downloadFile: {} } : {}),
      ...(ports.announceSandbox ? { sandbox: MCP_APP_SANDBOX_GRANTS } : {}),
      ...(Object.keys(experimental).length > 0 ? { experimental } : {}),
    };
  }

  /** The user returned or closed the floating panel (row 1961). */
  hostEndedPip(): void {
    this.display.hostEndedPip();
  }

  availableDisplayModes(): string[] {
    const ports = this.context.ports;
    return ["inline", ...(ports?.fullscreen ? ["fullscreen"] : []), ...(ports?.pip ? ["pip"] : [])];
  }

  /** Handles one negotiated method; false for any other method. Unwired methods stay unknown. */
  async handle(id: RequestId, method: string, params: Record<string, unknown>): Promise<boolean> {
    if (!NEGOTIATED_METHODS.has(method)) return false;
    const ports = this.context.ports;
    if (method === "ui/request-display-mode") {
      await this.display.handle(id, params);
    } else if (method === "ui/update-model-context" && ports?.modelContext) {
      this.handleModelContext(id, params, ports, ports.modelContext);
    } else if (method === "ui/download-file" && ports?.downloadFile) {
      await this.handleDownload(id, params, ports, ports.downloadFile.bind(ports));
    } else if (method.startsWith(`${MCP_APP_INSTANCE_STATE_EXTENSION}/`) && ports?.instanceState) {
      this.handleInstanceState(id, method, params, ports.instanceState);
    } else if (method.startsWith("orvlet/document/") && ports?.documentCoedit) {
      await this.documentHandlers(ports.documentCoedit).handle(id, method, params);
    } else if (method === MCP_APP_SAMPLING_METHOD && ports?.sampling) {
      await this.samplingHandlers(ports.sampling).handle(id, params);
    } else if (method.startsWith(`${MCP_APP_PAGE_TOOLS_EXTENSION}/`) && ports?.pageTools) {
      await this.pageToolHandlers(ports.pageTools).handle(id, method, params);
    } else {
      this.context.fail(id, "methodNotFound", `Method not supported: ${method}`);
    }
    return true;
  }

  /**
   * Back to inline, and the app is told. Besides the user's Exit full screen, Orvlet ends full
   * screen before it shows a prompt or before an app tool call that may ask for approval, so its
   * question is never hidden behind the app.
   */
  exitFullscreen(reason: McpAppFullscreenExitReason = "user"): void {
    if (this.context.isClosed() || this.display.current !== "fullscreen") return;
    this.display.set("inline");
    if (reason === "user") return;
    this.context.ports?.notice({
      capability: "display",
      message:
        reason === "prompt"
          ? "Full screen ended so that Orvlet's question is visible."
          : "Full screen ended so that the approval for the app's tool call is visible.",
    });
  }

  /** Null when Orvlet may ask; otherwise why it does not ask now. */
  private promptBlocked(kind: PromptKind): string | null {
    const declines = this.declines[kind];
    if (declines.count >= MCP_APP_PROMPT_MAX_DECLINES) {
      return `you declined ${MCP_APP_PROMPT_MAX_DECLINES} times, so Orvlet does not ask again until the app is reopened`;
    }
    if (declines.count > 0 && this.context.now() - declines.at < MCP_APP_PROMPT_COOLDOWN_MS) {
      return `Orvlet waits ${MCP_APP_PROMPT_COOLDOWN_MS / 1000} seconds after you decline before asking again`;
    }
    return null;
  }

  private recordDecline(kind: PromptKind): void {
    this.declines[kind] = { count: this.declines[kind].count + 1, at: this.context.now() };
  }

  private handleModelContext(
    id: RequestId,
    params: Record<string, unknown>,
    ports: McpAppNegotiatedPorts,
    port: NonNullable<McpAppNegotiatedPorts["modelContext"]>,
  ) {
    const { serverName } = this.context;
    const parsed = parseMcpAppModelContextUpdate(params, port.workspacePath);
    if (!parsed.ok) {
      ports.notice({ capability: "model-context", message: `${serverName} sent context that was not staged: ${parsed.message}.` });
      this.context.fail(id, "invalidParams", parsed.message);
      return;
    }
    const outcome = port.stage(parsed.value);
    if (outcome === "staged" || outcome === "cleared") {
      this.context.reply(id, {});
      return;
    }
    if (outcome === "too-large") {
      ports.notice({
        capability: "model-context",
        message: `${serverName} sent context that was not staged: it is too large for one message.`,
      });
      this.context.fail(id, "invalidParams", "The context is too large for one message");
      return;
    }
    this.context.fail(id, "denied", outcome === "no-task" ? "This app is not open in a task" : "This app instance is no longer open");
  }

  private handleInstanceState(
    id: RequestId,
    method: string,
    params: Record<string, unknown>,
    port: NonNullable<McpAppNegotiatedPorts["instanceState"]>,
  ) {
    if (method === MCP_APP_INSTANCE_STATE_METHODS.get) {
      const json = port.read();
      if (json === undefined) this.context.fail(id, "denied", "This app instance is no longer open");
      else this.context.reply(id, { state: json === null ? null : JSON.parse(json) });
      return;
    }
    const parsed = parseMcpAppInstanceState(params);
    if (!parsed.ok) this.context.fail(id, "invalidParams", parsed.message);
    else if (!port.write(parsed.value)) this.context.fail(id, "denied", "This app instance is no longer open");
    else this.context.reply(id, {});
  }

  private async handleDownload(
    id: RequestId,
    params: Record<string, unknown>,
    ports: McpAppNegotiatedPorts,
    downloadFile: NonNullable<McpAppNegotiatedPorts["downloadFile"]>,
  ) {
    const { serverName } = this.context;
    const parsed = parseMcpAppDownloadRequest(params);
    if (!parsed.ok) {
      ports.notice({ capability: "file", message: `${serverName} asked to save a file: ${parsed.message}.` });
      this.context.fail(id, "invalidParams", parsed.message);
      return;
    }
    if (this.fileRequestPending) {
      this.context.fail(id, "rateLimited", "Another file save is still waiting");
      return;
    }
    const blocked = this.promptBlocked("file");
    if (blocked) {
      ports.notice({ capability: "file", message: `"${parsed.value.name}" from ${serverName} was not saved: ${blocked}.` });
      this.context.reply(id, { isError: true });
      return;
    }
    // Orvlet's question must not be hidden behind the app.
    this.exitFullscreen("prompt");
    this.fileRequestPending = true;
    let outcome: McpAppFileSaveOutcome;
    try {
      outcome = await downloadFile(parsed.value);
    } catch {
      outcome = "failed";
    } finally {
      this.fileRequestPending = false;
    }
    if (this.context.isClosed()) return;
    // A cancelled save dialog counts as a decline: no stream of native save dialogs either.
    if (outcome === "declined" || outcome === "cancelled") this.recordDecline("file");
    if (outcome !== "saved") {
      const reason =
        outcome === "declined"
          ? "you declined it"
          : outcome === "busy"
            ? "another Orvlet prompt was open, so nothing was asked"
            : outcome === "cancelled"
              ? "the save was cancelled"
              : outcome === "stale"
                ? "the app was closed or reloaded first"
                : "it could not be written";
      ports.notice({ capability: "file", message: `"${parsed.value.name}" from ${serverName} was not saved: ${reason}.` });
    }
    this.context.reply(id, outcome === "saved" ? {} : { isError: true });
  }
}
