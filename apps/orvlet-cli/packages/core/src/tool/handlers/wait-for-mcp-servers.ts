// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// WaitForMcpServers tool handler, shared MCP server status classification, exact server-name
// matching, and 10s shared per-reply late-binding wait budget (specs/mcp-list-caching.md, row 3322).

import type { JsonSchema, McpServerConfig, McpServerStatus, ModelMessageContent } from "@orvlet/contracts";
import { toModelVisibleMcpNamePart } from "../../mcp/name.js";
import type { ToolEntry, ToolHandler, ToolHandlerFailure } from "../types.js";

export const WAIT_FOR_MCP_SERVERS_TOOL_NAME = "WaitForMcpServers";
export const WAIT_FOR_MCP_SERVERS_WAIT_MS = 5_000;
export const WAIT_FOR_MCP_SERVERS_TIMEOUT_MS = 15_000;
export const WAIT_FOR_MCP_SERVERS_MODEL_BYTES = 10_000;
export const MCP_LATE_BIND_WAIT_MS = 10_000;
const WAIT_FOR_MCP_SERVERS_UNAVAILABLE_ERROR_CODE = 41;

export type McpServerClassification =
  | "not_configured"
  | "disabled"
  | "absent"
  | "pending"
  | "needs_auth"
  | "failed"
  | "connected";

export interface WaitForMcpServersInput { servers?: string[]; }

export interface WaitForMcpServersResult {
  ready: boolean;
  connected: string[];
  failed: string[];
  stillPending: string[];
  needsAuth: string[];
  disabled: string[];
  unknown: string[];
  previousToolCounts?: Array<{ server: string; count: number }>;
}

export interface McpServerWaitPort {
  waitForServers(servers: readonly string[] | undefined, signal?: AbortSignal): Promise<WaitForMcpServersResult>;
}

export interface ReplyLateBindingWaitBudget {
  readonly totalMs: number;
  remainingMs(): number;
  hasExhausted(serverName: string): boolean;
  markExhausted(serverName: string): void;
}

export type LateBindingMcpToolResolution =
  | { status: "ready"; toolName: string }
  | { status: "unavailable"; serverName: string; classification: McpServerClassification; message: string };

export const WAIT_FOR_MCP_SERVERS_DESCRIPTION = [
  "Pause until configured MCP servers finish starting so their tools appear in the session.",
  "Provide `servers` to target specific server names, or omit it to wait on every connecting server (when none remain pending, omitting `servers` reports any failed or unconfigured servers).",
  "",
  "Invoke this automatically without asking the user whenever a task requires tools from a server that is still connecting. Once connected, its tools become callable directly. Returns `ready: true` when requested servers are available and `ready: false` if any failed, are disabled, or require authorization.",
].join("\n");

export const WaitForMcpServersInputJsonSchema: JsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    servers: {
      description: "Server names to wait for (default: all pending)",
      type: "array",
      items: { type: "string" },
    },
  },
  additionalProperties: false,
};

export const WaitForMcpServersOutputJsonSchema: JsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  required: ["ready", "connected", "failed", "stillPending", "needsAuth", "disabled", "unknown"],
  properties: {
    ready: { type: "boolean" },
    connected: { type: "array", items: { type: "string" } },
    failed: { type: "array", items: { type: "string" } },
    stillPending: { type: "array", items: { type: "string" } },
    needsAuth: { type: "array", items: { type: "string" } },
    disabled: { type: "array", items: { type: "string" } },
    unknown: { type: "array", items: { type: "string" } },
    previousToolCounts: {
      type: "array",
      items: {
        type: "object",
        properties: { server: { type: "string" }, count: { type: "integer", minimum: 1 } },
        required: ["server", "count"],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

const RESULT_GROUPS = [
  ["connected", "Connected (their tools are now available — call them directly)"],
  ["failed", "Failed to connect"],
  ["stillPending", "Still connecting (try again or proceed without)"],
  ["needsAuth", "Needs authentication (ask the user to authorize them in Orvlet MCP settings)"],
  ["disabled", "Disabled (ask the user to enable them in Orvlet MCP settings)"],
  ["unknown", "Unknown (no MCP server with this name is configured)"],
] as const;

export function createReplyLateBindingWaitBudget(totalMs = MCP_LATE_BIND_WAIT_MS): ReplyLateBindingWaitBudget {
  const budgetMs = Math.max(0, Math.floor(totalMs));
  const startedAt = Date.now();
  const exhausted = new Set<string>();
  return {
    totalMs: budgetMs,
    remainingMs: () => Math.max(0, budgetMs - (Date.now() - startedAt)),
    hasExhausted: (serverName) => exhausted.has(serverName),
    markExhausted: (serverName) => { exhausted.add(serverName); },
  };
}

export function classifyMcpServerStatus(
  config: McpServerConfig | undefined,
  status: McpServerStatus | undefined,
  mcpEnabled = true,
): McpServerClassification {
  if (!config) return "not_configured";
  if (!mcpEnabled || config.enabled === false || status?.status === "disabled") return "disabled";
  if (!status) return "absent";
  if (status.authorization) return "needs_auth";
  if (status.status === "connecting") return "pending";
  if (status.status === "connected") return "connected";
  if (
    status.status === "failed" &&
    (status.failureKind === "oauth_authorization_failed" || status.failureKind === "oauth_consent_required")
  ) {
    return "needs_auth";
  }
  return "failed";
}

export function extractRawMcpServerSegment(toolName: string): string | undefined {
  if (!toolName.startsWith("mcp__")) return undefined;
  const remainder = toolName.slice("mcp__".length);
  const idx = remainder.indexOf("__");
  return idx > 0 ? remainder.slice(0, idx) : undefined;
}

export function matchExactMcpServerName(requested: string, configuredNames: readonly string[]): string | undefined {
  const needle = requested.trim().toLowerCase();
  if (!needle) return undefined;
  for (const name of configuredNames) if (name.trim().toLowerCase() === needle) return name;
  for (const name of configuredNames) if (toModelVisibleMcpNamePart(name).toLowerCase() === needle) return name;
  return undefined;
}

export function parseMcpToolServerName(toolName: string, configuredServerNames: readonly string[]): string | undefined {
  const segment = extractRawMcpServerSegment(toolName);
  return segment ? matchExactMcpServerName(segment, configuredServerNames) : undefined;
}

export function formatUnavailableMcpToolError(
  toolName: string,
  serverName: string,
  classification: McpServerClassification,
  hasWaitTool: boolean,
): string {
  const base = `Error: No such tool available: ${toolName}`;
  switch (classification) {
    case "pending":
      return hasWaitTool
        ? `${base}. The MCP server '${serverName}' is still connecting. Call ${WAIT_FOR_MCP_SERVERS_TOOL_NAME} to wait for it, then try again.`
        : `${base}. The MCP server '${serverName}' is still connecting.`;
    case "needs_auth":
      return `${base}. The MCP server '${serverName}' requires authentication in Orvlet MCP settings before its tools can be used.`;
    case "disabled":
      return `${base}. The MCP server '${serverName}' is disabled.`;
    case "failed":
    case "absent":
      return `${base}. The MCP server '${serverName}' failed to connect or is disconnected.`;
    case "not_configured":
    case "connected":
      return base;
  }
}

export async function waitForPromiseBounded(
  work: Promise<unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ timedOut: boolean }> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<{ timedOut: boolean }>((resolvePromise, rejectPromise) => {
      let settled = false;
      const finish = (outcome: { timedOut: boolean }) => {
        if (settled) return;
        settled = true;
        resolvePromise(outcome);
      };
      void work.then(() => finish({ timedOut: false }), () => finish({ timedOut: false }));
      timer = setTimeout(() => finish({ timedOut: true }), Math.max(0, timeoutMs));
      timer.unref?.();
      if (signal) {
        onAbort = () => {
          if (settled) return;
          settled = true;
          rejectPromise(signal.reason instanceof Error ? signal.reason : new Error("Wait aborted"));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

export function parseWaitForMcpServersInput(input: unknown): WaitForMcpServersInput {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) throw new Error("WaitForMcpServers input must be an object");
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "servers") throw new Error(`WaitForMcpServers received unexpected property: ${key}`);
  }
  if (record.servers === undefined) return {};
  if (!Array.isArray(record.servers) || !record.servers.every((item): item is string => typeof item === "string")) {
    throw new Error("WaitForMcpServers `servers` must be an array of strings");
  }
  return { servers: [...record.servers] };
}

export function safeParseWaitForMcpServersOutput(
  output: unknown,
): { success: true; data: WaitForMcpServersResult } | { success: false } {
  if (typeof output !== "object" || output === null || Array.isArray(output)) return { success: false };
  const record = output as Record<string, unknown>;
  if (typeof record.ready !== "boolean") return { success: false };
  const keys = ["connected", "failed", "stillPending", "needsAuth", "disabled", "unknown"] as const;
  for (const key of keys) {
    const value = record[key];
    if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === "string")) {
      return { success: false };
    }
  }
  const previousToolCounts: NonNullable<WaitForMcpServersResult["previousToolCounts"]> = [];
  if (record.previousToolCounts !== undefined) {
    if (!Array.isArray(record.previousToolCounts) || record.ready) return { success: false };
    const pending = new Set(record.stillPending as string[]);
    for (const item of record.previousToolCounts) {
      if (!item || typeof item !== "object" || !pending.delete(item.server) ||
          !Number.isSafeInteger(item.count) || item.count < 1) return { success: false };
      previousToolCounts.push({ server: item.server, count: item.count });
    }
  }
  return {
    success: true,
    data: {
      ready: record.ready,
      ...(previousToolCounts.length ? { previousToolCounts } : {}),
      connected: [...(record.connected as string[])],
      failed: [...(record.failed as string[])],
      stillPending: [...(record.stillPending as string[])],
      needsAuth: [...(record.needsAuth as string[])],
      disabled: [...(record.disabled as string[])],
      unknown: [...(record.unknown as string[])],
    },
  };
}

export function formatWaitForMcpServersModelContent(output: unknown): ModelMessageContent {
  const parsed = safeParseWaitForMcpServersOutput(output);
  if (!parsed.success) return "WaitForMcpServers returned an invalid result.";
  const result = parsed.data;
  return [
    `ready: ${result.ready}`,
    ...RESULT_GROUPS.flatMap(([key, label]) => (result[key].length > 0 ? [`${label}: ${result[key].join(", ")}`] : [])),
    ...(result.previousToolCounts ?? []).map(({ server, count }) => `Previous catalog for ${server} (tools unavailable until connected): ${count}`),
  ].join("\n");
}

function createWaitForMcpServersHandler(boundPort?: McpServerWaitPort): ToolHandler {
  return async (input, context) => {
    const { servers } = parseWaitForMcpServersInput(input);
    const port = boundPort ?? (context as { mcpServerWaitPort?: McpServerWaitPort }).mcpServerWaitPort;
    if (!port) {
      return {
        result: false,
        errorCode: WAIT_FOR_MCP_SERVERS_UNAVAILABLE_ERROR_CODE,
        message: "mcp_server_wait_unavailable: this session has no MCP servers to wait for.",
      } satisfies ToolHandlerFailure;
    }
    return await port.waitForServers(servers, context.abortSignal);
  };
}

export function createWaitForMcpServersToolEntry(port?: McpServerWaitPort): ToolEntry {
  return {
    capability: "Wait for MCP servers that are still connecting",
    metadata: {
      name: WAIT_FOR_MCP_SERVERS_TOOL_NAME,
      description: WAIT_FOR_MCP_SERVERS_DESCRIPTION,
      alwaysLoad: true,
      allowedInPlanMode: true,
      readOnly: true,
      destructive: false,
      concurrentSafe: false,
      timeoutMs: WAIT_FOR_MCP_SERVERS_TIMEOUT_MS,
      maxOutputBytes: WAIT_FOR_MCP_SERVERS_MODEL_BYTES,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    handler: createWaitForMcpServersHandler(port),
    inputSchema: WaitForMcpServersInputJsonSchema,
    outputSchema: WaitForMcpServersOutputJsonSchema,
    formatModelContent: formatWaitForMcpServersModelContent,
    permission: {
      permission: "waitForMcpServers",
      reason: "WaitForMcpServers only waits for configured MCP servers that are already connecting",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["toolName"],
      alwaysAllowPatternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: WAIT_FOR_MCP_SERVERS_MODEL_BYTES,
      maxModelBytes: WAIT_FOR_MCP_SERVERS_MODEL_BYTES,
      strategy: "truncate",
      preview: { maxBytes: WAIT_FOR_MCP_SERVERS_MODEL_BYTES, direction: "head" },
    },
    timeout: { kind: "timed", defaultMs: WAIT_FOR_MCP_SERVERS_TIMEOUT_MS, maxMs: WAIT_FOR_MCP_SERVERS_TIMEOUT_MS, allowCallOverride: false },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Stopped waiting for MCP servers; their connections continue" },
    trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
  };
}

export const waitForMcpServersToolEntry: ToolEntry = createWaitForMcpServersToolEntry();
