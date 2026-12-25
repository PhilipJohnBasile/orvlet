// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Runtime MCP server control (ledger row 1810, specs/sdk-host-control.md).
import { OrvletAcpError } from "./acp-error.js";

/** An MCP server to add to a running session. */
export type OrvletMcpServerInput =
  | { name: string; type?: "stdio"; command: string; args?: readonly string[]; env?: Readonly<Record<string, string>> }
  | { name: string; type: "http" | "sse"; url: string; headers?: Readonly<Record<string, string>> };

export type McpToolPolicy = "ask" | "deny" | "default";

export interface McpControlTool {
  /** The server's own tool name. */
  toolName: string;
  /** The name the model sees (`mcp__<server>__<tool>`). */
  name: string;
  title?: string;
  description?: string;
  annotations?: Record<string, unknown>;
  /** `ask`: always asks; `deny`: never runs; `default`: the permission service decides. */
  policy: McpToolPolicy;
  /** Whether the model is offered the tool right now. */
  offered: boolean;
}

export interface McpControlServer {
  name: string;
  /** Where the server comes from: Orvlet itself, a plugin, configuration, or this program (`sdk`). */
  source: "builtin" | "plugin" | "configured" | "sdk";
  status: "connecting" | "connected" | "disabled" | "disconnected" | "failed" | "untrusted" | "unknown";
  transport?: "stdio" | "http" | "sse";
  /** False when the server is turned off for this session. */
  enabled: boolean;
  timeoutMs?: number;
  capabilities: { tools: boolean; resources: boolean; prompts: boolean };
  tools: McpControlTool[];
  error?: string;
  failureKind?: string;
}

export interface McpToolCallResult {
  result: { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean; _meta?: Record<string, unknown> };
  durationMs: number;
}

export function mcpServerWire(server: OrvletMcpServerInput): Record<string, unknown> {
  if (!server.name || typeof server.name !== "string") throw new OrvletAcpError(-32602, "An MCP server needs a name.");
  if (server.type === "http" || server.type === "sse") {
    if (!server.url) throw new OrvletAcpError(-32602, "An http or sse MCP server needs a url.");
    return { type: server.type, name: server.name, url: server.url, headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })) };
  }
  if (!("command" in server) || !server.command) throw new OrvletAcpError(-32602, "A stdio MCP server needs a command.");
  return {
    type: "stdio",
    name: server.name,
    command: server.command,
    args: [...(server.args ?? [])],
    env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
  };
}
