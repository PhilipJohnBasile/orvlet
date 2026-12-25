// Bounded forwarding of a streaming tool call's arguments to an MCP App view
// (specs/mcp-apps.md, "Streaming tool input", row 1960).
export const MCP_APP_TOOL_INPUT_PARTIAL_MIN_INTERVAL_MS = 200;
export const MCP_APP_TOOL_INPUT_PARTIAL_MAX_BYTES = 64 * 1024;
export const MCP_APP_TOOL_INPUT_PARTIAL_MAX_COUNT = 200;

export type McpAppToolInputPartial = Record<string, unknown>;

export interface McpAppToolInputStreamerPorts {
  post(message: { jsonrpc: "2.0"; method: string; params: unknown }): void;
  now(): number;
  /** Schedules a trailing delivery; returns its cancel function. */
  schedule(run: () => void, delayMs: number): () => void;
}

/**
 * Holds only the newest partial. Nothing is sent before `start` (the page's `initialized`), at most
 * one message per interval and MAX_COUNT per mount, none over MAX_BYTES, and none after `finish`,
 * which the bridge calls before it sends `tool-input`.
 */
export class McpAppToolInputStreamer {
  private pending: McpAppToolInputPartial | null = null;
  private started = false;
  private finished = false;
  private sent = 0;
  private lastAt: number | null = null;
  private cancel: (() => void) | null = null;

  constructor(private readonly ports: McpAppToolInputStreamerPorts) {}

  push(partial: McpAppToolInputPartial): void {
    if (this.finished) return;
    this.pending = partial;
    this.flush();
  }

  start(): void {
    this.started = true;
    this.flush();
  }

  finish(): void {
    this.finished = true;
    this.pending = null;
    this.cancel?.();
    this.cancel = null;
  }

  private flush(): void {
    if (!this.started || this.finished || this.pending === null) return;
    if (this.sent >= MCP_APP_TOOL_INPUT_PARTIAL_MAX_COUNT) {
      this.pending = null;
      return;
    }
    const wait = this.lastAt === null ? 0 : this.lastAt + MCP_APP_TOOL_INPUT_PARTIAL_MIN_INTERVAL_MS - this.ports.now();
    if (wait > 0) {
      this.cancel ??= this.ports.schedule(() => {
        this.cancel = null;
        this.flush();
      }, wait);
      return;
    }
    const partial = this.pending;
    this.pending = null;
    let size: number;
    try {
      size = new TextEncoder().encode(JSON.stringify(partial)).length;
    } catch {
      return;
    }
    if (size > MCP_APP_TOOL_INPUT_PARTIAL_MAX_BYTES) return;
    this.sent += 1;
    this.lastAt = this.ports.now();
    this.ports.post({ jsonrpc: "2.0", method: "ui/notifications/tool-input-partial", params: { arguments: partial } });
  }
}
