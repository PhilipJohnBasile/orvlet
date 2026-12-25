// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A small Model Context Protocol server over stdio for the bundled game tools (specs/game-engine-mode.md, "Game tools
// for the agent"). Written from the public MCP specification: newline-delimited JSON-RPC 2.0 supporting both MCP 2.x
// stateless `2026-07-28` (`server/discover`, `resultType: "complete"`, list caching hints) and legacy `initialize`,
// `ping`, `tools/list` and `tools/call`. Opens no socket and reads only its own stdin.
import type { Readable, Writable } from "node:stream";
import { exceedsMcpToolInputElements, MCP_MAX_TOOL_INPUT_ELEMENTS } from "@orvlet/shared";

export interface GameToolResult {
  /** What the agent reads. Always present, so text-only models are never left with a picture alone. */
  text: string;
  images?: Buffer[];
  structured?: Record<string, unknown>;
  isError?: boolean;
}

export interface GameTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>): Promise<GameToolResult>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const MODERN_PROTOCOL = "2026-07-28";
const SUPPORTED_PROTOCOLS = [MODERN_PROTOCOL, "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const LEGACY_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const STATIC_LIST_TTL_MS = 300_000;

export interface McpServerOptions {
  name: string;
  version: string;
  tools: readonly GameTool[];
  input: Readable;
  output: Writable;
  /** Called once when the client closes stdin, so tools can stop their child processes. */
  onClose?: () => Promise<void>;
}

/** Serves until stdin ends. Tool failures are returned as tool errors, never as a crashed server. */
export function serveMcp(options: McpServerOptions): Promise<void> {
  const tools = new Map(options.tools.map((tool) => [tool.name, tool]));
  const send = (message: Record<string, unknown>) => options.output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let chain: Promise<unknown> = Promise.resolve();

  const handle = async (request: JsonRpcRequest): Promise<void> => {
    const { id, method } = request;
    const isRequest = id !== undefined && id !== null;
    if (typeof method !== "string") {
      if (isRequest) send({ id, error: { code: -32600, message: "Invalid request." } });
      return;
    }
    if (!isRequest) return; // notifications need no answer
    const meta =
      request.params &&
      typeof request.params._meta === "object" &&
      request.params._meta !== null &&
      !Array.isArray(request.params._meta)
        ? (request.params._meta as Record<string, unknown>)
        : undefined;
    const metaVersion =
      typeof meta?.[PROTOCOL_VERSION_META_KEY] === "string"
        ? (meta[PROTOCOL_VERSION_META_KEY] as string)
        : undefined;
    const isModern = method === "server/discover" || metaVersion !== undefined;
    if (isModern && metaVersion !== undefined && metaVersion !== MODERN_PROTOCOL) {
      send({
        id,
        error: {
          code: -32022,
          message: `Unsupported MCP protocol version: ${metaVersion}`,
          data: { supportedVersions: [...SUPPORTED_PROTOCOLS] },
        },
      });
      return;
    }
    const sendResult = (result: Record<string, unknown>) =>
      send({ id, result: isModern ? { resultType: "complete", ...result } : result });

    if (method === "server/discover") {
      sendResult({
        ttlMs: STATIC_LIST_TTL_MS,
        cacheScope: "private",
        supportedVersions: [...SUPPORTED_PROTOCOLS],
        capabilities: { tools: {} },
        _meta: {
          "io.modelcontextprotocol/serverInfo": { name: options.name, version: options.version },
        },
      });
      return;
    }
    if (method === "initialize") {
      const asked = typeof request.params?.protocolVersion === "string" ? request.params.protocolVersion : "";
      send({
        id,
        result: {
          protocolVersion: (LEGACY_PROTOCOLS as readonly string[]).includes(asked) ? asked : LEGACY_PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: { name: options.name, version: options.version },
        },
      });
      return;
    }
    if (method === "ping") {
      sendResult({});
      return;
    }
    if (method === "tools/list") {
      sendResult({
        tools: options.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
        ...(isModern ? { ttlMs: STATIC_LIST_TTL_MS, cacheScope: "private" } : {}),
      });
      return;
    }
    if (method === "tools/call") {
      const name = typeof request.params?.name === "string" ? request.params.name : "";
      const tool = tools.get(name);
      if (!tool) {
        send({ id, error: { code: -32602, message: `Unknown tool: ${name}` } });
        return;
      }
      const args = request.params?.arguments;
      if (exceedsMcpToolInputElements(args)) {
        send({
          id,
          error: {
            code: -32602,
            message: `Invalid arguments for tool ${name}: arguments contain more than the maximum of ${MCP_MAX_TOOL_INPUT_ELEMENTS} elements`,
          },
        });
        return;
      }
      let result: GameToolResult;
      try {
        result = await tool.run(args && typeof args === "object" ? (args as Record<string, unknown>) : {});
      } catch (error) {
        result = { text: error instanceof Error ? error.message : String(error), isError: true };
      }
      sendResult({
        content: [
          { type: "text", text: result.text },
          ...(result.images ?? []).map((image) => ({ type: "image", data: image.toString("base64"), mimeType: "image/png" })),
        ],
        ...(result.structured ? { structuredContent: result.structured } : {}),
        isError: result.isError === true,
      });
      return;
    }
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  };

  return new Promise((resolve) => {
    let buffer = "";
    options.input.setEncoding("utf8");
    options.input.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end < 0) break;
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        let request: JsonRpcRequest;
        try {
          request = JSON.parse(line) as JsonRpcRequest;
        } catch {
          send({ id: null, error: { code: -32700, message: "Parse error." } });
          continue;
        }
        // One call at a time: the tools share emulator sessions and build folders.
        chain = chain.then(() => handle(request)).catch(() => undefined);
      }
    });
    options.input.on("end", () => {
      void chain.then(() => options.onClose?.()).finally(resolve);
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Argument helpers shared by the tool groups
// ---------------------------------------------------------------------------------------------------------------

export function textArg(args: Record<string, unknown>, name: string, fallback?: string): string {
  const value = args[name];
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number") return String(value);
  if (fallback !== undefined) return fallback;
  throw new Error(`Give "${name}".`);
}

export function numberArg(args: Record<string, unknown>, name: string, fallback: number, min: number, max: number): number {
  const raw = args[name];
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : fallback;
  if (!Number.isFinite(value)) throw new Error(`"${name}" must be a number.`);
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
