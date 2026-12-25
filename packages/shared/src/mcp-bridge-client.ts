// The client side of the local bridge (specs/mcp-server-mode.md, "Transport and authentication"),
// shared by `orvlet mcp serve` and the IDE companion (specs/ide-companion.md): find and check the
// bridge file Main wrote, open one connection to its Unix socket, say hello with the token, send
// one request and return the answer. It never retries, never logs the token and never reports the
// bridge file's contents in an error. Node only; not exported from the package index.
import { lstat, readFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultDesktopUserDataPath } from "./desktop-user-data-path.js";
import {
  MCP_BRIDGE_DIR_NAME,
  MCP_BRIDGE_FILE_ENV,
  MCP_BRIDGE_FILE_NAME,
  MCP_BRIDGE_PROTOCOL_VERSION,
  mcpBridgeFileSchema,
  mcpBridgeResultSchemas,
  mcpBridgeServerLineSchema,
  type McpBridgeClientInfo,
  type McpBridgeErrorCode,
  type McpBridgeFile,
  type McpBridgeMethod,
  type McpBridgeParams,
  type McpBridgeResult,
} from "./mcp-bridge.js";

/** Longest line accepted from Main (a transcript can be several hundred KiB). */
const MAX_INBOUND_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export type McpBridgeClientErrorCode = McpBridgeErrorCode | "not_running" | "unsafe";

export class McpBridgeClientError extends Error {
  constructor(
    readonly code: McpBridgeClientErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "McpBridgeClientError";
  }
}

export const NOT_RUNNING_MESSAGE =
  "Orvlet is not running, or “Use Orvlet from other apps” is off (Settings → MCP). Nothing was done.";

/** `ORVLET_MCP_BRIDGE_FILE`, else the user data folder the desktop app uses. */
export function resolveMcpBridgeFilePath(
  env: NodeJS.ProcessEnv,
  home: string = homedir(),
): string {
  const explicit = env[MCP_BRIDGE_FILE_ENV]?.trim();
  if (explicit) return explicit;
  const userData = env.ORVLET_DESKTOP_USER_DATA_DIR?.trim();
  if (userData) return join(userData, MCP_BRIDGE_DIR_NAME, MCP_BRIDGE_FILE_NAME);
  return join(defaultDesktopUserDataPath(env, home), MCP_BRIDGE_DIR_NAME, MCP_BRIDGE_FILE_NAME);
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/**
 * Reads the bridge file and checks it and its socket: a regular file owned by this user and closed
 * to group and others, pointing at a socket owned by this user.
 */
export async function readMcpBridgeFile(path: string): Promise<McpBridgeFile> {
  let info;
  try {
    info = await lstat(path);
  } catch {
    throw new McpBridgeClientError("not_running", NOT_RUNNING_MESSAGE);
  }
  const uid = currentUid();
  if (!info.isFile()) {
    throw new McpBridgeClientError("unsafe", "The Orvlet bridge file is not a regular file. Nothing was done.");
  }
  if (uid !== undefined && info.uid !== uid) {
    throw new McpBridgeClientError("unsafe", "The Orvlet bridge file belongs to another user. Nothing was done.");
  }
  if ((info.mode & 0o077) !== 0) {
    throw new McpBridgeClientError(
      "unsafe",
      "The Orvlet bridge file can be read by other users. Turn “Use Orvlet from other apps” off and on again. Nothing was done.",
    );
  }
  let parsed;
  try {
    parsed = mcpBridgeFileSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
  } catch {
    parsed = undefined;
  }
  if (!parsed?.success) {
    throw new McpBridgeClientError("not_running", NOT_RUNNING_MESSAGE);
  }
  let socketInfo;
  try {
    socketInfo = await lstat(parsed.data.socketPath);
  } catch {
    throw new McpBridgeClientError("not_running", NOT_RUNNING_MESSAGE);
  }
  if (!socketInfo.isSocket() || (uid !== undefined && socketInfo.uid !== uid)) {
    throw new McpBridgeClientError("unsafe", "The Orvlet bridge socket is not private. Nothing was done.");
  }
  return parsed.data;
}

export interface McpBridgeCallOptions {
  bridgeFilePath: string;
  client: McpBridgeClientInfo;
  timeoutMs?: number;
}

/** One request on a fresh connection. Rejects with McpBridgeClientError. */
export async function callMcpBridge<M extends McpBridgeMethod>(
  method: M,
  params: McpBridgeParams<M>,
  options: McpBridgeCallOptions,
): Promise<McpBridgeResult<M>> {
  const bridge = await readMcpBridgeFile(options.bridgeFilePath);
  const raw = await exchange(bridge, options.client, method, params, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  const parsed = mcpBridgeResultSchemas[method].safeParse(raw);
  if (!parsed.success) {
    throw new McpBridgeClientError("internal", "Orvlet sent an answer this command does not understand.");
  }
  return parsed.data as McpBridgeResult<M>;
}

function exchange(
  bridge: McpBridgeFile,
  client: McpBridgeClientInfo,
  method: string,
  params: unknown,
  timeoutMs: number,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let socket: Socket;
    let settled = false;
    let buffer = "";
    let welcomed = false;
    const requestId = "1";
    const finish = (error: McpBridgeClientError | null, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(
      () => finish(new McpBridgeClientError("unavailable", "Orvlet did not answer. Nothing was retried.")),
      timeoutMs,
    );
    const handleLine = (line: string) => {
      let message;
      try {
        message = mcpBridgeServerLineSchema.safeParse(JSON.parse(line));
      } catch {
        message = undefined;
      }
      if (!message?.success) {
        finish(new McpBridgeClientError("internal", "Orvlet sent a message this command does not understand."));
        return;
      }
      const data = message.data;
      if (data.type === "error") {
        finish(
          new McpBridgeClientError(
            data.code,
            data.code === "unauthorized"
              ? "Orvlet refused the connection. Turn “Use Orvlet from other apps” off and on again. Nothing was done."
              : data.message,
          ),
        );
        return;
      }
      if (data.type === "welcome") {
        welcomed = true;
        socket.write(`${JSON.stringify({ type: "request", id: requestId, method, params })}\n`);
        return;
      }
      if (!welcomed || data.id !== requestId) {
        finish(new McpBridgeClientError("internal", "Orvlet answered out of order."));
        return;
      }
      if (data.ok) finish(null, data.result);
      else finish(new McpBridgeClientError(data.error.code, data.error.message));
    };
    socket = createConnection({ path: bridge.socketPath });
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({ type: "hello", version: MCP_BRIDGE_PROTOCOL_VERSION, token: bridge.token, client })}\n`,
      );
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_INBOUND_LINE_BYTES) {
        finish(new McpBridgeClientError("internal", "Orvlet sent an answer that is too large."));
        return;
      }
      let newline = buffer.indexOf("\n");
      while (newline >= 0 && !settled) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim()) handleLine(line);
        newline = buffer.indexOf("\n");
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      // ENOENT / ECONNREFUSED: the app quit or the switch is off. Never retried.
      const notRunning = error.code === "ENOENT" || error.code === "ECONNREFUSED";
      finish(
        new McpBridgeClientError(
          notRunning ? "not_running" : "unavailable",
          notRunning ? NOT_RUNNING_MESSAGE : "The connection to Orvlet failed. Nothing was retried.",
        ),
      );
    });
    socket.on("close", () => {
      finish(new McpBridgeClientError("unavailable", "Orvlet closed the connection before answering."));
    });
  });
}
