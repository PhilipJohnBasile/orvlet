// Host-side client of the bundled Apple data helper's MCP server (specs/apple-connectors.md). It owns
// one `orvlet-apple-data mcp --connectors <ids>` process, speaks line-delimited JSON-RPC and returns
// a tool's `structuredContent`. The helper is the authorization boundary: every call needs the
// connector's existing macOS permission and never shows a prompt. Helper output is never logged.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_MCP_LINE_BYTES = 4 * 1_048_576;

/** A tool answered with `isError`; the message is the helper's fixed diagnostic (≤ 400 characters). */
export class AppleDataToolError extends Error {}

export interface AppleDataMcpClient {
  /** Calls one tool and returns its `structuredContent` (an empty object when it has none). */
  callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): void;
}

export interface AppleDataMcpClientOptions {
  helperPath: string;
  connectors: readonly string[];
  /** Name for `clientInfo` and in error messages, for example "Mail". */
  label: string;
  clientName: string;
  requestTimeoutMs?: number;
}

interface PendingRequest {
  resolve(value: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function createAppleDataMcpClient(options: AppleDataMcpClientOptions): AppleDataMcpClient {
  return new HelperClient(options);
}

class HelperClient implements AppleDataMcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 1;
  private lineBuffer = "";
  private readonly pending = new Map<number, PendingRequest>();

  constructor(private readonly options: AppleDataMcpClientOptions) {}

  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensureReady();
    const response = await this.request("tools/call", { name, arguments: args });
    const result = asRecord(response.result);
    if (result.isError === true) {
      const text = Array.isArray(result.content)
        ? result.content.map((item) => asRecord(item).text).find((value): value is string => typeof value === "string")
        : undefined;
      throw new AppleDataToolError(
        text && text.length <= 400 ? text : `${this.options.label} could not be read. Check ${this.options.label} access in Settings → Connectors.`,
      );
    }
    return asRecord(result.structuredContent);
  }

  private async ensureReady(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = this.start().catch((error: unknown) => {
      this.close();
      throw error instanceof Error ? error : new Error(`${this.options.label} helper could not start.`);
    });
    return this.ready;
  }

  private async start(): Promise<void> {
    const child = spawn(this.options.helperPath, ["mcp", "--connectors", this.options.connectors.join(",")], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    // Always drain diagnostics, but never retain or log helper output that could hold user data.
    child.stderr.on("data", (_chunk: Buffer) => undefined);
    child.on("error", () => this.failAll(new Error(`${this.options.label} helper could not start.`)));
    child.on("exit", () => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = null;
      this.failAll(new Error(`${this.options.label} helper exited.`));
    });
    const initialized = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: this.options.clientName, version: "1.0.0" },
    });
    if (!asRecord(initialized.result).serverInfo) throw new Error(`${this.options.label} helper returned an invalid initialization response.`);
    this.notify("notifications/initialized");
  }

  private request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const child = this.child;
    if (!child || child.killed || child.stdin.destroyed) return Promise.reject(new Error(`${this.options.label} helper is unavailable.`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.options.label} helper did not respond in time.`));
        this.close();
      }, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
      child.stdin.write(line, "utf8", (error) => {
        if (!error) return;
        const request = this.pending.get(id);
        if (!request) return;
        clearTimeout(request.timer);
        this.pending.delete(id);
        request.reject(new Error(`${this.options.label} helper request could not be sent.`));
      });
    });
  }

  private notify(method: string): void {
    const child = this.child;
    if (!child || child.stdin.destroyed) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`, "utf8", () => {});
  }

  private onData(chunk: Buffer): void {
    this.lineBuffer += chunk.toString("utf8");
    if (Buffer.byteLength(this.lineBuffer, "utf8") > MAX_MCP_LINE_BYTES) {
      this.close();
      return;
    }
    for (;;) {
      const newline = this.lineBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.lineBuffer.slice(0, newline).trim();
      this.lineBuffer = this.lineBuffer.slice(newline + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.failAll(new Error(`${this.options.label} helper returned invalid JSON.`));
        this.close();
        return;
      }
      const response = asRecord(parsed);
      const id = typeof response.id === "number" ? response.id : undefined;
      if (id === undefined) continue;
      const pending = this.pending.get(id);
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      if (response.jsonrpc !== "2.0" || (!response.result && !response.error)) {
        pending.reject(new Error(`${this.options.label} helper returned an invalid response.`));
      } else if (response.error) {
        pending.reject(new Error(`${this.options.label} helper rejected the request.`));
      } else {
        pending.resolve(response);
      }
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  close(): void {
    this.ready = null;
    const child = this.child;
    this.child = null;
    this.failAll(new Error(`${this.options.label} helper was stopped.`));
    if (!child || child.killed) return;
    child.stdin.destroy();
    child.kill("SIGTERM");
    const forceKill = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 1_000);
    forceKill.unref?.();
    child.once("exit", () => clearTimeout(forceKill));
  }
}
