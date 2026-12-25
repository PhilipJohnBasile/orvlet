// Main's listener of the local MCP bridge (specs/mcp-server-mode.md, "Transport and
// authentication"): a Unix domain socket speaking newline-delimited JSON. A connection must say
// hello with the token first; then each request is validated against the shared schemas and
// handed to `handle`. Nothing here logs the token or request parameters. Electron-free.
import { timingSafeEqual } from "node:crypto";
import { chmod } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import {
  MCP_BRIDGE_HELLO_TIMEOUT_MS,
  MCP_BRIDGE_IDLE_TIMEOUT_MS,
  MCP_BRIDGE_MAX_IN_FLIGHT,
  MCP_BRIDGE_MAX_LINE_BYTES,
  MCP_BRIDGE_PROTOCOL_VERSION,
  mcpBridgeError,
  mcpBridgeHelloSchema,
  mcpBridgeMethodSchema,
  mcpBridgeParamsSchemas,
  mcpBridgeRequestLineSchema,
  mcpBridgeResultSchemas,
  type McpBridgeClientInfo,
  type McpBridgeError,
  type McpBridgeMethod,
} from "@orvlet/shared/mcp-bridge";

const FAILED_HELLO_WINDOW_MS = 60_000;
const FAILED_HELLO_LIMIT = 10;
const LOCKOUT_MS = 60_000;

/** A refusal with a code and a message the client may see. */
export class McpBridgeRequestError extends Error {
  constructor(readonly error: McpBridgeError) {
    super(error.message);
    this.name = "McpBridgeRequestError";
  }
}

export type McpBridgeHandler = (
  method: McpBridgeMethod,
  params: unknown,
  client: McpBridgeClientInfo,
  signal: AbortSignal,
  /** Identifies the socket connection the request came on (unique while Main runs). */
  connectionId: number,
) => Promise<unknown>;

export interface McpBridgeServerLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

export interface McpBridgeServerOptions {
  socketPath: string;
  token: string;
  hostInfo: { name: string; version: string };
  handle: McpBridgeHandler;
  logger: McpBridgeServerLogger;
  now?: () => number;
}

function tokensMatch(expected: string, received: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(received, "utf8");
  // Compare equal-length buffers so the time does not depend on where they differ.
  const padded = Buffer.alloc(a.length);
  b.copy(padded, 0, 0, Math.min(a.length, b.length));
  return timingSafeEqual(a, padded) && a.length === b.length;
}

function formatIssue(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  const issue = error.issues[0];
  if (!issue) return "Invalid parameters.";
  const path = issue.path.map(String).join(".");
  return `${path ? `${path}: ` : ""}${issue.message}`.slice(0, 500);
}

export class McpBridgeServer {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly controllers = new Set<AbortController>();
  private failedHellos: number[] = [];
  private lockedUntil = 0;
  private connectionCount = 0;
  private readonly now: () => number;

  constructor(private readonly options: McpBridgeServerOptions) {
    this.now = options.now ?? Date.now;
  }

  async start(): Promise<void> {
    const server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.options.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", (error) => this.options.logger.warn("[mcp-bridge] listener error", error.message));
    this.server = server;
    await chmod(this.options.socketPath, 0o600);
  }

  /** Stops listening, fails every request in flight and drops every connection. */
  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private send(socket: Socket, message: unknown): void {
    if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
  }

  /** Sockets that were refused: nothing more they send is read (one hello attempt per connection). */
  private readonly refused = new WeakSet<Socket>();

  private refuse(socket: Socket, error: McpBridgeError): void {
    if (this.refused.has(socket)) return;
    this.refused.add(socket);
    this.send(socket, { type: "error", ...error });
    socket.end();
    setTimeout(() => socket.destroy(), 1_000).unref();
  }

  private recordFailedHello(): void {
    const now = this.now();
    this.failedHellos = this.failedHellos.filter((at) => now - at < FAILED_HELLO_WINDOW_MS);
    this.failedHellos.push(now);
    if (this.failedHellos.length >= FAILED_HELLO_LIMIT) {
      this.lockedUntil = now + LOCKOUT_MS;
      this.failedHellos = [];
      this.options.logger.warn("[mcp-bridge] too many failed connections; refusing new ones for a minute");
    }
  }

  private accept(socket: Socket): void {
    // Track every connection, refused ones included, so close() can drop them and server.close() returns.
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    if (this.now() < this.lockedUntil) {
      this.refuse(socket, mcpBridgeError("busy", "Too many failed connections. Try again in a minute."));
      return;
    }
    let buffer = "";
    let client: McpBridgeClientInfo | null = null;
    const connectionId = ++this.connectionCount;
    let inFlight = 0;
    const connectionControllers = new Set<AbortController>();
    const helloTimer = setTimeout(() => {
      if (!client) this.refuse(socket, mcpBridgeError("unauthorized", "No hello was received."));
    }, MCP_BRIDGE_HELLO_TIMEOUT_MS);
    helloTimer.unref();
    let idleTimer = setTimeout(() => socket.destroy(), MCP_BRIDGE_IDLE_TIMEOUT_MS);
    idleTimer.unref();
    const touch = () => {
      clearTimeout(idleTimer);
      // A request still being worked on keeps the connection alive (row 3127: a secret card can wait
      // minutes for the user). The timer re-arms instead of destroying; the answer or a real idle ends it.
      idleTimer = setTimeout(
        () => {
          if (inFlight > 0) touch();
          else socket.destroy();
        },
        MCP_BRIDGE_IDLE_TIMEOUT_MS,
      );
      idleTimer.unref();
    };

    const handleLine = (line: string) => {
      if (this.refused.has(socket)) return;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        this.refuse(socket, mcpBridgeError("invalid_request", "The message is not JSON."));
        return;
      }
      if (!client) {
        const hello = mcpBridgeHelloSchema.safeParse(raw);
        if (!hello.success || !tokensMatch(this.options.token, hello.data.token)) {
          this.recordFailedHello();
          this.options.logger.warn("[mcp-bridge] refused a connection without a valid hello");
          this.refuse(socket, mcpBridgeError("unauthorized", "The connection was refused."));
          return;
        }
        client = hello.data.client;
        clearTimeout(helloTimer);
        this.send(socket, {
          type: "welcome",
          version: MCP_BRIDGE_PROTOCOL_VERSION,
          host: { name: this.options.hostInfo.name.slice(0, 100), version: this.options.hostInfo.version.slice(0, 50) },
        });
        return;
      }
      const request = mcpBridgeRequestLineSchema.safeParse(raw);
      if (!request.success) {
        this.refuse(socket, mcpBridgeError("invalid_request", "The request is not valid."));
        return;
      }
      const { id } = request.data;
      const reply = (outcome: { ok: true; result: unknown } | { ok: false; error: McpBridgeError }) =>
        this.send(socket, { type: "response", id, ...outcome });
      const method = mcpBridgeMethodSchema.safeParse(request.data.method);
      if (!method.success) {
        reply({ ok: false, error: mcpBridgeError("invalid_request", "Unknown method.") });
        return;
      }
      const params = mcpBridgeParamsSchemas[method.data].safeParse(request.data.params ?? {});
      if (!params.success) {
        reply({ ok: false, error: mcpBridgeError("invalid_params", formatIssue(params.error)) });
        return;
      }
      if (inFlight >= MCP_BRIDGE_MAX_IN_FLIGHT) {
        reply({ ok: false, error: mcpBridgeError("busy", "Too many requests at once.") });
        return;
      }
      inFlight += 1;
      const controller = new AbortController();
      connectionControllers.add(controller);
      this.controllers.add(controller);
      const startedAt = this.now();
      const requestClient = client;
      void this.options
        .handle(method.data, params.data, requestClient, controller.signal, connectionId)
        .then((result) => {
          const checked = mcpBridgeResultSchemas[method.data].safeParse(result);
          if (!checked.success) {
            this.options.logger.warn("[mcp-bridge] a window answered with an invalid result", { method: method.data });
            return { ok: false as const, error: mcpBridgeError("internal", "Orvlet produced an invalid answer.") };
          }
          return { ok: true as const, result: checked.data };
        })
        .catch((error: unknown) => {
          if (error instanceof McpBridgeRequestError) return { ok: false as const, error: error.error };
          this.options.logger.warn("[mcp-bridge] request failed", {
            method: method.data,
            error: error instanceof Error ? error.message : String(error),
          });
          return { ok: false as const, error: mcpBridgeError("internal", "Orvlet could not do that.") };
        })
        .then((outcome) => {
          inFlight -= 1;
          connectionControllers.delete(controller);
          this.controllers.delete(controller);
          this.options.logger.info("[mcp-bridge] request", {
            method: method.data,
            outcome: outcome.ok ? "ok" : outcome.error.code,
            durationMs: this.now() - startedAt,
          });
          if (!controller.signal.aborted) reply(outcome);
        });
    };

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      if (this.refused.has(socket)) return;
      touch();
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0 && !socket.destroyed && !this.refused.has(socket)) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (Buffer.byteLength(line) > MCP_BRIDGE_MAX_LINE_BYTES) {
          this.refuse(socket, mcpBridgeError("invalid_request", "The message is too large."));
          return;
        }
        if (line.trim()) handleLine(line);
        newline = buffer.indexOf("\n");
      }
      if (!this.refused.has(socket) && Buffer.byteLength(buffer) > MCP_BRIDGE_MAX_LINE_BYTES) {
        this.refuse(socket, mcpBridgeError("invalid_request", "The message is too large."));
      }
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      clearTimeout(helloTimer);
      clearTimeout(idleTimer);
      for (const controller of connectionControllers) {
        controller.abort();
        this.controllers.delete(controller);
      }
      connectionControllers.clear();
      this.sockets.delete(socket);
    });
  }
}
