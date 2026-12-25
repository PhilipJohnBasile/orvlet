/**
 * The page-registered-tools handler of the MCP Apps bridge (specs/mcp-apps.md, "Sampling and
 * page-registered tools", row 1621), delegated from `McpAppNegotiatedHandlers`. Registration
 * is validated and namespaced; an invocation is approved by the user under the shared prompt
 * rules and only then round-trips to the page with a timeout. Every failure is an honest
 * `isError` result for the caller — the page is never called unapproved.
 */
import {
  MCP_APP_PAGE_TOOL_METHODS,
  McpAppPageToolRegistry,
  pageToolErrorResult,
  parsePageToolRegistration,
  parsePageToolResult,
  parsePageToolUnregistration,
  serializePageToolArguments,
  summarizePageToolCall,
  type McpAppPageToolCallResult,
} from "./mcpAppPageTools.js";
import type {
  McpAppCapabilityNotice,
  McpAppNegotiatedErrorKind,
  McpAppNegotiatedPorts,
  McpAppPromptAnswer,
} from "./mcpAppNegotiatedHandlers.js";

type RequestId = string | number | undefined;
type PageToolsPort = NonNullable<McpAppNegotiatedPorts["pageTools"]>;

/** How long an approved invocation waits for the page's answer before it is an honest error. */
export const MCP_APP_PAGE_TOOL_CALL_TIMEOUT_MS = 30_000;

interface PendingCall {
  resolve(result: McpAppPageToolCallResult): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface McpAppPageToolHandlerContext {
  serverName: string;
  port: PageToolsPort;
  reply(id: RequestId, result: unknown): void;
  fail(id: RequestId, kind: McpAppNegotiatedErrorKind, message: string): void;
  notice(notice: McpAppCapabilityNotice): void;
  isClosed(): boolean;
  /** Sends one JSON-RPC request to the page (an approved tool invocation). */
  requestPage(id: string, method: string, params: unknown): void;
  /** Ends full screen so Orvlet's approval question is visible. */
  exitFullscreenForPrompt(): void;
  /** The shared prompt back-off (cooldown and decline cap) for the "page-tools" kind. */
  promptBlocked(): string | null;
  recordDecline(): void;
  /** The invocation deadline; injectable for tests. */
  callTimeoutMs?: number;
}

export class McpAppPageToolHandlers {
  private readonly registry = new McpAppPageToolRegistry();
  private readonly pending = new Map<string, PendingCall>();
  private nextCallSequence = 1;
  private callInFlight = false;

  constructor(private readonly context: McpAppPageToolHandlerContext) {}

  /** The mount's currently registered tools (exposed names included). */
  listTools() {
    return this.registry.list();
  }

  async handle(id: RequestId, method: string, params: Record<string, unknown>): Promise<void> {
    if (method === MCP_APP_PAGE_TOOL_METHODS.register) this.handleRegister(id, params);
    else this.handleUnregister(id, params);
  }

  /**
   * One host-side invocation of a registered tool by its exposed name. Approves first, then
   * round-trips to the page; every refusal or failure is an `isError` result, never a throw.
   */
  async invoke(exposedName: string, args: unknown): Promise<McpAppPageToolCallResult> {
    const { serverName } = this.context;
    if (this.context.isClosed()) return pageToolErrorResult("The app is closed, so its tools are gone");
    const tool = this.registry.byExposedName(exposedName);
    if (!tool) return pageToolErrorResult(`No tool named ${exposedName} is registered by this app`);
    const serialized = serializePageToolArguments(args);
    if (!serialized.ok) return pageToolErrorResult(serialized.message);
    if (this.callInFlight) return pageToolErrorResult("Another tool from this app is still running");
    const blocked = this.context.promptBlocked();
    if (blocked) {
      this.context.notice({
        capability: "page-tools",
        message: `Running ${tool.exposedName} was not asked: ${blocked}.`,
      });
      return pageToolErrorResult("Orvlet did not ask the user about running this app tool");
    }
    this.context.exitFullscreenForPrompt();
    this.callInFlight = true;
    try {
      let answer: McpAppPromptAnswer;
      try {
        answer = await this.context.port.confirm(
          summarizePageToolCall({ serverName, tool, args: serialized.value }),
        );
      } catch {
        answer = "declined";
      }
      if (this.context.isClosed()) return pageToolErrorResult("The app closed before its tool ran");
      if (answer !== "allowed") {
        if (answer === "declined") this.context.recordDecline();
        this.context.notice({
          capability: "page-tools",
          message:
            answer === "busy"
              ? `Running ${tool.exposedName} was not asked: another Orvlet prompt was open, so nothing was asked.`
              : `You declined to run ${tool.exposedName}; the app was not called.`,
        });
        return pageToolErrorResult(
          answer === "busy" ? "The user was not asked about running this app tool" : "The user did not allow this app tool to run",
        );
      }
      return await this.callPage(tool.name, serialized.value);
    } finally {
      this.callInFlight = false;
    }
  }

  /**
   * Routes one response from the page to the invocation waiting for it. True when the id
   * belonged to a pending invocation; any other response is left to the bridge (dropped).
   */
  handleResponse(message: { id?: string | number; result?: unknown; error?: { code: number; message: string } }): boolean {
    if (typeof message.id !== "string") return false;
    const pending = this.pending.get(message.id);
    if (!pending) return false;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.resolve(pageToolErrorResult(`The app reported an error: ${String(message.error.message).slice(0, 500)}`));
      return true;
    }
    const parsed = parsePageToolResult(message.result);
    pending.resolve(parsed.ok ? parsed.value : pageToolErrorResult(parsed.message));
    return true;
  }

  /** The mount closed: registrations die and every waiting invocation fails honestly. */
  close(): void {
    this.registry.clear();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve(pageToolErrorResult("The app closed before its tool answered"));
    }
    this.pending.clear();
    this.context.port.onToolsChanged([]);
  }

  private handleRegister(id: RequestId, params: Record<string, unknown>): void {
    const { serverName } = this.context;
    const parsed = parsePageToolRegistration(params, serverName);
    if (!parsed.ok) {
      this.context.notice({
        capability: "page-tools",
        message: `${serverName} tried to register tools that were refused: ${parsed.message}.`,
      });
      this.context.fail(id, "invalidParams", parsed.message);
      return;
    }
    this.registry.replace(parsed.value);
    this.context.port.onToolsChanged(this.registry.list());
    if (parsed.value.length > 0) {
      this.context.notice({
        capability: "page-tools",
        message:
          `${serverName} registered ${parsed.value.length} tool${parsed.value.length === 1 ? "" : "s"} ` +
          `for the agent: ${parsed.value.map((tool) => tool.exposedName).join(", ")}. Each run asks for your approval.`,
      });
    }
    this.context.reply(id, {
      tools: parsed.value.map((tool) => ({ name: tool.name, exposedName: tool.exposedName })),
    });
  }

  private handleUnregister(id: RequestId, params: Record<string, unknown>): void {
    const parsed = parsePageToolUnregistration(params);
    if (!parsed.ok) {
      this.context.fail(id, "invalidParams", parsed.message);
      return;
    }
    this.registry.remove(parsed.value);
    this.context.port.onToolsChanged(this.registry.list());
    this.context.reply(id, {});
  }

  /** Sends one approved invocation to the page and waits for its answer or the deadline. */
  private callPage(pageName: string, args: Record<string, unknown>): Promise<McpAppPageToolCallResult> {
    const timeoutMs = this.context.callTimeoutMs ?? MCP_APP_PAGE_TOOL_CALL_TIMEOUT_MS;
    const id = `page-tool-${this.nextCallSequence++}`;
    return new Promise<McpAppPageToolCallResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(pageToolErrorResult(`The app did not answer within ${Math.round(timeoutMs / 1000)} seconds`));
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      try {
        this.context.requestPage(id, MCP_APP_PAGE_TOOL_METHODS.call, { name: pageName, arguments: args });
      } catch {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve(pageToolErrorResult("The call could not be delivered to the app"));
      }
    });
  }
}
