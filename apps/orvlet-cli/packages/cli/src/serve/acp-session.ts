// One ACP session over an `orvlet acp` process (local or on a runner), shared by `orvlet serve`
// and `orvlet agent run` (specs/headless-server.md). Updates and permission requests go to the
// owner's sink; this class never answers a permission request itself.
import { AcpProcess, AcpRequestError, type AcpCommand } from "./acp-process.js";

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface AcpPermissionRequest {
  toolCallId: string;
  title: string;
  kind?: string;
  rawInput?: unknown;
  options: AcpPermissionOption[];
}

export type AcpPermissionAnswer = { optionId: string } | "cancelled";

/** What a finished prompt reports in `_meta.orvlet` (specs/sdk-host-control.md). */
export interface AcpPromptSummary {
  terminalReason?: string;
  turnId?: string;
  usage?: Record<string, unknown>;
  timings?: Record<string, unknown>;
  partial?: boolean;
}

export interface AcpSessionSink {
  /** The agent started a turn of this session (`_orvlet/turn/started`). */
  turnStarted?(turnId: string): void;
  update(update: Record<string, unknown>): void;
  permission(request: AcpPermissionRequest, signal: AbortSignal): Promise<AcpPermissionAnswer>;
  stderr?(line: string): void;
  exit?(code: number | null, signal: NodeJS.Signals | null): void;
}

export interface AcpSessionOpenOptions {
  cwd: string;
  mcpServers?: unknown[];
  agentProfile?: string;
  permissionProfile?: string;
  /** Resume a stored session of `cwd` (no replay). */
  resumeSessionId?: string;
  /** Load a stored session of `cwd` and replay its transcript as updates. */
  loadSessionId?: string;
  clientName: string;
  version: string;
}

export class AcpSessionClient {
  private readonly permissionAborts = new Map<string, AbortController>();
  private process!: AcpProcess;
  sessionId = "";
  currentModeId = "build";

  private constructor(private readonly sink: AcpSessionSink) {}

  static async open(command: AcpCommand, options: AcpSessionOpenOptions, sink: AcpSessionSink): Promise<AcpSessionClient> {
    const client = new AcpSessionClient(sink);
    client.process = new AcpProcess(command, {
      onNotification: (method, params) => client.onNotification(method, params),
      onRequest: (request) => client.onRequest(request.id, request.method, request.params),
      onExit: (code, signal) => sink.exit?.(code, signal),
      onStderr: (line) => sink.stderr?.(line),
    });
    try {
      await client.process.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: options.clientName, version: options.version },
      });
      const meta =
        options.agentProfile || options.permissionProfile
          ? {
              _meta: {
                orvlet: {
                  ...(options.agentProfile ? { agentProfile: options.agentProfile } : {}),
                  ...(options.permissionProfile ? { permissionProfile: options.permissionProfile } : {}),
                },
              },
            }
          : {};
      const stored = options.loadSessionId ?? options.resumeSessionId;
      if (stored) {
        const method = options.loadSessionId ? "session/load" : "session/resume";
        const result = await client.process.request<{ modes?: { currentModeId?: string } }>(method, {
          sessionId: stored,
          cwd: options.cwd,
          mcpServers: options.mcpServers ?? [],
        });
        client.sessionId = stored;
        client.currentModeId = result?.modes?.currentModeId ?? "build";
      } else {
        const result = await client.process.request<{ sessionId: string; modes?: { currentModeId?: string } }>(
          "session/new",
          { cwd: options.cwd, mcpServers: options.mcpServers ?? [], ...meta },
        );
        client.sessionId = result.sessionId;
        client.currentModeId = result.modes?.currentModeId ?? "build";
      }
    } catch (error) {
      await client.process.close(2_000);
      throw error;
    }
    return client;
  }

  get running(): boolean {
    return this.process.running;
  }

  get pid(): number | undefined {
    return this.process.pid;
  }

  async setMode(modeId: string): Promise<void> {
    await this.process.request("session/set_mode", { sessionId: this.sessionId, modeId });
    this.currentModeId = modeId;
  }

  /** Runs one turn and resolves with the ACP stop reason. */
  async prompt(text: string): Promise<string> {
    const result = await this.process.request<{ stopReason: string }>("session/prompt", {
      sessionId: this.sessionId,
      prompt: [{ type: "text", text }],
    });
    return result.stopReason;
  }

  /** Runs one turn and resolves with the stop reason and the run summary (terminal reason, usage, timings). */
  async promptDetailed(text: string, messageId?: string): Promise<{ stopReason: string; summary: AcpPromptSummary }> {
    const result = await this.process.request<{ stopReason: string; _meta?: { orvlet?: AcpPromptSummary } }>("session/prompt", {
      sessionId: this.sessionId,
      prompt: [{ type: "text", text }],
      _meta: { orvlet: messageId ? { messageId } : {} },
    });
    return { stopReason: result.stopReason, summary: result._meta?.orvlet ?? {} };
  }

  /** More user input for the running turn (`_orvlet/session/steer`). */
  async steer(text: string, expectedTurnId?: string): Promise<{ turnId: string }> {
    return await this.process.request<{ turnId: string }>("_orvlet/session/steer", {
      sessionId: this.sessionId,
      text,
      ...(expectedTurnId ? { expectedTurnId } : {}),
    });
  }

  cancel(): void {
    this.process.notify("session/cancel", { sessionId: this.sessionId });
  }

  /** Closes the session (the cancelled turn is recorded) and ends the process. */
  async close(): Promise<void> {
    if (this.process.running) {
      await this.process.request("session/close", { sessionId: this.sessionId }).catch(() => undefined);
    }
    for (const controller of this.permissionAborts.values()) controller.abort();
    await this.process.close();
  }

  private onNotification(method: string, params: unknown): void {
    if (method === "session/update") {
      const update = (params as { update?: Record<string, unknown> } | undefined)?.update;
      if (update && typeof update === "object") {
        if (update.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string")
          this.currentModeId = update.currentModeId;
        this.sink.update(update);
      }
      return;
    }
    if (method === "_orvlet/turn/started") {
      const record = (params ?? {}) as { sessionId?: unknown; turnId?: unknown };
      if (record.sessionId === this.sessionId && typeof record.turnId === "string") this.sink.turnStarted?.(record.turnId);
      return;
    }
    if (method === "$/cancel_request") {
      const requestId = String((params as { requestId?: unknown } | undefined)?.requestId ?? "");
      this.permissionAborts.get(requestId)?.abort();
    }
  }

  private async onRequest(id: number | string, method: string, params: unknown): Promise<unknown> {
    if (method !== "session/request_permission")
      throw new AcpRequestError(-32601, `Method not supported by this client: ${method}`);
    const record = (params ?? {}) as { toolCall?: Record<string, unknown>; options?: AcpPermissionOption[] };
    const toolCall = record.toolCall ?? {};
    const request: AcpPermissionRequest = {
      toolCallId: String(toolCall.toolCallId ?? ""),
      title: String(toolCall.title ?? "A tool call"),
      ...(typeof toolCall.kind === "string" ? { kind: toolCall.kind } : {}),
      ...(toolCall.rawInput !== undefined ? { rawInput: toolCall.rawInput } : {}),
      options: Array.isArray(record.options)
        ? record.options.map((option) => ({ optionId: String(option.optionId), name: String(option.name), kind: String(option.kind) }))
        : [],
    };
    const controller = new AbortController();
    this.permissionAborts.set(String(id), controller);
    try {
      const answer = await this.sink.permission(request, controller.signal);
      if (answer === "cancelled" || !request.options.some((option) => option.optionId === answer.optionId))
        return { outcome: { outcome: "cancelled" } };
      return { outcome: { outcome: "selected", optionId: answer.optionId } };
    } finally {
      this.permissionAborts.delete(String(id));
    }
  }
}
