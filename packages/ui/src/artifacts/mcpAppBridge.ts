import { McpAppToolInputStreamer } from "./mcpAppToolInputStream.js";
import {
  MCP_APP_BRIDGE_MAX_MESSAGE_BYTES,
  negotiateMcpAppProtocolVersion,
} from "@orvlet/shared/artifacts";
import {
  McpAppNegotiatedHandlers,
  type McpAppDisplayMode,
  type McpAppFullscreenExitReason,
  type McpAppNegotiatedErrorKind,
  type McpAppNegotiatedPorts,
} from "./mcpAppNegotiatedHandlers.js";
import { parseOpenImageNotification, type McpAppOpenImageRequest } from "./mcpAppOpenImage.js";

export { parseOpenImageNotification, type McpAppOpenImageRequest };

export type {
  McpAppCapabilityNotice,
  McpAppDocumentApply,
  McpAppDocumentExportOutcome,
  McpAppDocumentRead,
  McpAppDocumentStepOutcome,
  McpAppDocumentTargetState,
  McpAppFileSaveOutcome,
  McpAppFullscreenExitReason,
  McpAppNegotiatedPorts,
  McpAppPromptAnswer,
  McpAppSamplingOutcome,
  McpAppStageOutcome,
} from "./mcpAppNegotiatedHandlers.js";
export type { McpAppPageTool, McpAppPageToolCallResult } from "./mcpAppPageTools.js";
export type { McpAppSamplingRequest } from "./mcpAppSampling.js";

/**
 * Host side of the MCP Apps bridge (specs/mcp-apps.md). Pure: it validates every message from the
 * app, applies limits and decides the answer; side effects go through the injected ports, and every
 * tool call goes through `callTool`, which the CLI runs under the task's normal approvals.
 */

export type JsonRpcId = string | number;

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface McpAppCallToolResult {
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
}

/** Actions the host performs for the app; a plugin surface may use only the ones it declared. */
export type McpAppHostAction = "toolCalls" | "openLinks" | "messages";

export interface McpAppBridgePorts {
  serverName: string;
  toolName: string;
  hostVersion: string;
  theme: "light" | "dark";
  /** Tools of the same server whose visibility includes "app". */
  isAppCallableTool(name: string): boolean;
  callTool(name: string, args: Record<string, unknown>): Promise<McpAppCallToolResult>;
  readResource(uri: string): Promise<{ contents: Array<Record<string, unknown>> }>;
  handleOpenLink?(url: string): boolean;
  confirmOpenLink(url: string): Promise<boolean>;
  openLink(url: string): void;
  suggestMessage(text: string): void;
  onSizeChanged(size: { width?: number; height?: number }): void;
  /** Visual replies: clicking an in-page image opens the host lightbox gallery. */
  onOpenImage?(request: McpAppOpenImageRequest): void;
  log(level: string, data: unknown): void;
  /** Sent to the app; the caller serializes and delivers it. */
  post(message: JsonRpcMessage): void;
  /**
   * The refusal for an action this page may not use, or null when it may (plugin surfaces,
   * specs/plugin-surfaces.md "Declared capabilities"). Absent: every action is available (MCP Apps).
   * A tool call is asked once without and once with the tool's name, before it runs.
   */
  refuseAction?(action: McpAppHostAction, toolName?: string): string | null;
  /**
   * Negotiated capabilities (specs/mcp-apps.md, "Stateful interactions and negotiated
   * capabilities"). Each is announced in `ui/initialize` only when wired; absent, its method stays
   * unknown (`-32601`), as for plugin surfaces.
   */
  negotiated?: McpAppNegotiatedPorts;
  /**
   * Whether an app tool call may ask for approval where the app's full screen would hide it (a
   * task's approval appears in the task). When true, full screen ends before the call.
   */
  toolCallMayAsk?(): boolean;
  now?: () => number;
  /** Trailing delivery of streamed tool input; defaults to a timer. */
  schedule?: (run: () => void, delayMs: number) => () => void;
}

export const MCP_APP_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  rateLimited: -32005,
  denied: -32006,
} as const;

const NEGOTIATED_ERROR_CODES: Readonly<Record<McpAppNegotiatedErrorKind, number>> = {
  methodNotFound: MCP_APP_ERRORS.methodNotFound,
  invalidParams: MCP_APP_ERRORS.invalidParams,
  denied: MCP_APP_ERRORS.denied,
  rateLimited: MCP_APP_ERRORS.rateLimited,
};

const RATE_WINDOW_MS = 10_000;
const RATE_MAX_MESSAGES = 60;
const TOOL_WINDOW_MS = 60_000;
const TOOL_MAX_CALLS = 20;
const METHOD_PATTERN = /^[A-Za-z0-9_/.-]{1,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses one bridge payload (a JSON string from the preload). Null when it is not JSON-RPC 2.0. */
export function parseMcpAppMessage(json: unknown): JsonRpcMessage | null {
  if (typeof json !== "string" || json.length > MCP_APP_BRIDGE_MAX_MESSAGE_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.jsonrpc !== "2.0") return null;
  if (value.id !== undefined && typeof value.id !== "string" && typeof value.id !== "number") {
    return null;
  }
  if (value.method !== undefined && (typeof value.method !== "string" || !METHOD_PATTERN.test(value.method))) {
    return null;
  }
  return value as unknown as JsonRpcMessage;
}

export function isSafeExternalLink(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 4096) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch {
    return false;
  }
}

export class McpAppBridgeHost {
  private readonly messageTimes: number[] = [];
  private readonly toolTimes: number[] = [];
  private toolInFlight = false;
  private initialized = false;
  private toolDataSent = false;
  /** The page sent `ui/notifications/initialized`: tool data may be sent. */
  private pageReady = false;
  /** After teardown every further message of this mount is dropped (stale). */
  private closed = false;
  private readonly negotiated: McpAppNegotiatedHandlers;
  private readonly now: () => number;
  private readonly inputStream: McpAppToolInputStreamer;

  constructor(
    private readonly ports: McpAppBridgePorts,
    private readonly toolData: {
      input: Record<string, unknown>;
      result: McpAppCallToolResult | null;
      cancelledReason?: string;
      /** Opened from the Apps page, not from a tool result: no tool-result or tool-cancelled. */
      standalone?: boolean;
      /**
       * Opened while the tool call is still streaming (row 1960): `tool-input` and `tool-result`
       * wait for `completeToolData`; only partials are sent until then.
       */
      pending?: boolean;
    },
  ) {
    this.now = ports.now ?? Date.now;
    this.inputStream = new McpAppToolInputStreamer({
      post: (message) => this.ports.post(message),
      now: () => this.now(),
      schedule: ports.schedule ?? ((run, ms) => {
        const handle = setTimeout(run, ms);
        return () => clearTimeout(handle);
      }),
    });
    this.negotiated = new McpAppNegotiatedHandlers({
      serverName: ports.serverName,
      ports: ports.negotiated,
      reply: (id, result) => {
        if (id !== undefined) this.ports.post({ jsonrpc: "2.0", id, result });
      },
      fail: (id, kind, message) => this.error(id, NEGOTIATED_ERROR_CODES[kind], message),
      notify: (method, params) => this.ports.post({ jsonrpc: "2.0", method, params }),
      requestPage: (id, method, params) => this.ports.post({ jsonrpc: "2.0", id, method, params }),
      isClosed: () => this.closed,
      now: () => this.now(),
    });
  }

  /** Handles one raw message from the app. Returns the method for diagnostics. */
  async receive(json: unknown): Promise<string | null> {
    if (this.closed) return null;
    const message = parseMcpAppMessage(json);
    if (!message) return null;
    if (!this.admit(this.messageTimes, RATE_WINDOW_MS, RATE_MAX_MESSAGES)) {
      if (message.id !== undefined) this.error(message.id, MCP_APP_ERRORS.rateLimited, "Too many messages");
      return message.method ?? null;
    }
    if (message.method === undefined) {
      // A response to a host request: only a waiting page-tool invocation claims one (row 1621).
      this.negotiated.handleResponse(message);
      return null;
    }
    try {
      await this.dispatch(message);
    } catch (error) {
      if (message.id !== undefined) {
        this.error(message.id, MCP_APP_ERRORS.internal, error instanceof Error ? error.message : "Request failed");
      }
    }
    return message.method;
  }

  /** The tool call's arguments so far (row 1960); a page that ignores the notification is unaffected. */
  streamToolInput(partial: Record<string, unknown>): void {
    if (this.closed || this.toolData.standalone) return;
    this.inputStream.push(partial);
  }

  /**
   * The streaming call finished (row 1960): its final arguments and its result (or why there is
   * none). Sends `tool-input` once, then `tool-result` or `tool-cancelled`, as soon as the page is
   * initialized; a second call changes nothing.
   */
  completeToolData(data: { input: Record<string, unknown>; result: McpAppCallToolResult | null; cancelledReason?: string }): void {
    if (this.closed || !this.toolData.pending) return;
    this.toolData.pending = false;
    this.toolData.input = data.input;
    this.toolData.result = data.result;
    if (data.cancelledReason !== undefined) this.toolData.cancelledReason = data.cancelledReason;
    this.sendToolData();
  }

  /** Pushes updated host theme / CSS variables into the mounted app (specs/visual-replies.md). */
  notifyHostContextChanged(context: {
    theme: "light" | "dark";
    styles?: { variables: Readonly<Record<string, string>> };
  }): void {
    if (this.closed) return;
    this.ports.post({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: context,
    });
  }

  /** Sent when the tab closes. */
  teardown(reason: string): void {
    if (this.closed) return;
    this.inputStream.finish();
    this.ports.post({ jsonrpc: "2.0", id: `teardown-${this.now()}`, method: "ui/resource-teardown", params: { reason } });
    this.closed = true;
    this.negotiated.closeNegotiated();
  }

  /** This mount's page-registered tools (row 1621); empty when the port is not wired. */
  listPageTools() {
    return this.negotiated.listPageTools();
  }

  /**
   * Invokes one page-registered tool by its exposed name (row 1621): user approval first,
   * then the round-trip to the page. Every failure is an `isError` result.
   */
  invokePageTool(exposedName: string, args: unknown) {
    return this.negotiated.invokePageTool(exposedName, args);
  }

  /** The current display mode (the pane's own state follows `fullscreen.apply`). */
  get currentDisplayMode(): McpAppDisplayMode {
    return this.negotiated.currentDisplayMode;
  }

  /** The user returned or closed the floating panel (row 1961): the app learns the new mode. */
  hostEndedPip(): void {
    this.negotiated.hostEndedPip();
  }

  /**
   * Back to inline, and the app is told: the user pressed Exit full screen, or Orvlet is about to
   * show a prompt (`prompt`) the full-screen app would otherwise hide.
   */
  exitFullscreen(reason: McpAppFullscreenExitReason = "user"): void {
    this.negotiated.exitFullscreen(reason);
  }

  private async dispatch(message: JsonRpcMessage): Promise<void> {
    const { id, method } = message;
    const params = isRecord(message.params) ? message.params : {};
    const reply = (result: unknown) => {
      if (id !== undefined) this.ports.post({ jsonrpc: "2.0", id, result });
    };
    switch (method) {
      case "ui/initialize":
        this.initialized = true;
        reply({
          protocolVersion: negotiateMcpAppProtocolVersion(params.protocolVersion),
          hostInfo: { name: "Orvlet", version: this.ports.hostVersion },
          // Only the actions this page may use are announced.
          hostCapabilities: {
            ...(this.refusal("openLinks") === null ? { openLinks: {} } : {}),
            ...(this.refusal("toolCalls") === null ? { serverTools: {} } : {}),
            serverResources: {},
            logging: {},
            ...this.negotiated.capabilities(),
          },
          hostContext: {
            theme: this.ports.theme,
            displayMode: this.negotiated.currentDisplayMode,
            availableDisplayModes: this.negotiated.availableDisplayModes(),
            locale: "en-US",
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            platform: "desktop",
            toolInfo: { tool: { name: this.ports.toolName } },
          },
        });
        return;
      case "ui/notifications/initialized":
        this.pageReady = true;
        this.inputStream.start();
        this.sendToolData();
        return;
      case "ping":
        reply({});
        return;
      case "tools/call":
        await this.handleToolCall(id, params);
        return;
      case "resources/read": {
        const uri = params.uri;
        if (typeof uri !== "string" || !uri.startsWith("ui://") || uri.length > 2048) {
          this.error(id, MCP_APP_ERRORS.invalidParams, "Only ui:// resources of this server can be read");
          return;
        }
        reply(await this.ports.readResource(uri));
        return;
      }
      case "ui/open-link": {
        if (this.refused(id, "openLinks")) return;
        if (!isSafeExternalLink(params.url)) {
          this.error(id, MCP_APP_ERRORS.invalidParams, "Only http and https links can be opened");
          return;
        }
        if (!this.ports.handleOpenLink?.(params.url)) {
          // Orvlet's question must not be hidden behind a full-screen app.
          this.negotiated.exitFullscreen("prompt");
          if (!(await this.ports.confirmOpenLink(params.url))) {
            this.error(id, MCP_APP_ERRORS.denied, "The user did not open the link");
            return;
          }
          this.ports.openLink(params.url);
        }
        reply({});
        return;
      }
      case "ui/message": {
        if (this.refused(id, "messages")) return;
        const text = readMessageText(params);
        if (params.role !== "user" || text === null) {
          this.error(id, MCP_APP_ERRORS.invalidParams, "Expected a user text message");
          return;
        }
        this.ports.suggestMessage(text);
        reply({});
        return;
      }
      case "ui/notifications/size-changed":
        this.ports.onSizeChanged({
          ...(typeof params.width === "number" ? { width: params.width } : {}),
          ...(typeof params.height === "number" ? { height: params.height } : {}),
        });
        return;
      case "orvlet/notifications/open-image": {
        const request = parseOpenImageNotification(params);
        if (request) this.ports.onOpenImage?.(request);
        return;
      }
      case "notifications/message":
        this.ports.log(typeof params.level === "string" ? params.level : "info", params.data);
        return;
      default:
        // Display, model context, file export and instance state; unwired ones stay unknown.
        if (method !== undefined && (await this.negotiated.handle(id, method, params))) return;
        this.error(id, MCP_APP_ERRORS.methodNotFound, `Method not supported: ${method ?? ""}`);
    }
  }

  private async handleToolCall(id: JsonRpcId | undefined, params: Record<string, unknown>) {
    if (this.refused(id, "toolCalls")) return;
    const name = params.name;
    const args = params.arguments === undefined ? {} : params.arguments;
    if (typeof name !== "string" || name.length === 0 || name.length > 256 || !isRecord(args)) {
      this.error(id, MCP_APP_ERRORS.invalidParams, "tools/call needs a tool name and object arguments");
      return;
    }
    if (this.refused(id, "toolCalls", name)) return;
    if (!this.ports.isAppCallableTool(name)) {
      this.error(id, MCP_APP_ERRORS.denied, `Tool ${name} cannot be called from this app`);
      return;
    }
    if (this.toolInFlight) {
      this.error(id, MCP_APP_ERRORS.rateLimited, "Another tool call is still running");
      return;
    }
    if (!this.admit(this.toolTimes, TOOL_WINDOW_MS, TOOL_MAX_CALLS)) {
      this.error(id, MCP_APP_ERRORS.rateLimited, "Too many tool calls");
      return;
    }
    if (this.ports.toolCallMayAsk?.()) this.negotiated.exitFullscreen("tool");
    this.toolInFlight = true;
    try {
      const result = await this.ports.callTool(name, args);
      if (id !== undefined) this.ports.post({ jsonrpc: "2.0", id, result });
    } finally {
      this.toolInFlight = false;
    }
  }

  private sendToolData() {
    if (!this.pageReady || this.toolDataSent || this.toolData.pending) return;
    this.toolDataSent = true;
    this.inputStream.finish();
    this.ports.post({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: this.toolData.input } });
    if (this.toolData.standalone) return;
    if (this.toolData.result) {
      this.ports.post({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: this.toolData.result });
    } else {
      this.ports.post({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-cancelled",
        params: { reason: this.toolData.cancelledReason ?? "The tool did not complete" },
      });
    }
  }

  private refusal(action: McpAppHostAction, toolName?: string): string | null {
    if (!this.ports.refuseAction) return null;
    return toolName === undefined ? this.ports.refuseAction(action) : this.ports.refuseAction(action, toolName);
  }

  /** Answers an action the page may not use with `denied`, before anything is shown or run. */
  private refused(id: JsonRpcId | undefined, action: McpAppHostAction, toolName?: string): boolean {
    const refusal = this.refusal(action, toolName);
    if (refusal === null) return false;
    this.error(id, MCP_APP_ERRORS.denied, refusal);
    return true;
  }

  private admit(times: number[], windowMs: number, max: number): boolean {
    const now = this.now();
    while (times.length > 0 && now - times[0]! >= windowMs) times.shift();
    if (times.length >= max) return false;
    times.push(now);
    return true;
  }

  private error(id: JsonRpcId | undefined, code: number, message: string) {
    if (id === undefined) return;
    this.ports.post({ jsonrpc: "2.0", id, error: { code, message } });
  }
}

function readMessageText(params: Record<string, unknown>): string | null {
  const content = params.content;
  const blocks = Array.isArray(content) ? content : [content];
  const texts = blocks
    .filter(isRecord)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string);
  const text = texts.join("\n").trim();
  return text.length > 0 && text.length <= 16_000 ? text : null;
}
