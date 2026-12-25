// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// External-agent MCP Apps (`ui://`) forwarding into Orvlet's sandboxed artifact host contract
// (specs/mcp-apps.md, row 3301). Enforces strict `ui://` URI validation, size/origin bounds,
// same-server ownership, server-side `app` visibility, rate limits, and mandatory tool approvals.
import { createHash } from "node:crypto";
import type { ExternalAgentToolCallState } from "@orvlet/contracts";
import { normalizeMcpResourceContents, parseMcpToolUiMeta } from "../mcp/mcp-apps/tool-ui-meta.js";
import { asRecord } from "./acp-wire.js";

export const EXTERNAL_AGENT_MCP_APP_SCHEME = "ui://";
export const EXTERNAL_AGENT_MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const EXTERNAL_AGENT_MCP_APP_MAX_URI_LENGTH = 2048;
export const EXTERNAL_AGENT_MCP_APP_MAX_HTML_BYTES = 2 * 1024 * 1024;
export const EXTERNAL_AGENT_MCP_APP_MAX_STRUCTURED_CONTENT_BYTES = 64 * 1024;
export const EXTERNAL_AGENT_MCP_APP_MAX_TOOL_ARGS_BYTES = 64 * 1024;
export const EXTERNAL_AGENT_MCP_APP_MAX_MODEL_CONTEXT_CHARS = 10_000;
export const EXTERNAL_AGENT_MCP_APP_MAX_MODEL_CONTEXT_BLOCKS = 16;
export const EXTERNAL_AGENT_MCP_APP_MAX_DECLARED_APPS = 64;
export const EXTERNAL_AGENT_MCP_APP_RATE_WINDOW_MS = 10_000;
export const EXTERNAL_AGENT_MCP_APP_MAX_REQUESTS_PER_WINDOW = 60;
export const EXTERNAL_AGENT_MCP_APP_TOOL_CALL_WINDOW_MS = 60_000;
export const EXTERNAL_AGENT_MCP_APP_MAX_TOOL_CALLS_PER_MINUTE = 20;

const MAX_SERVER_NAME_CHARS = 128;
const MAX_TOOL_NAME_CHARS = 256;
const MAX_BASE64_HTML_CHARS = Math.ceil(EXTERNAL_AGENT_MCP_APP_MAX_HTML_BYTES / 3) * 4;
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f]/u;
const AUTHORITY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/u;
const textEncoder = new TextEncoder();

export interface ExternalAgentMcpAppDeclaration {
  readonly toolCallId: string; readonly serverName: string; readonly toolName: string;
  readonly resourceUri: string; readonly visibility: readonly ("model" | "app")[];
  readonly structuredContentJson?: string; readonly structuredContentOmitted?: boolean;
}

export interface ExternalMcpAppSandboxPolicy {
  readonly connectSrc: "'none'"; readonly frameSrc: "'none'"; readonly permissionsGranted: false;
}

export const EXTERNAL_MCP_APP_SANDBOX_POLICY: ExternalMcpAppSandboxPolicy = Object.freeze({
  connectSrc: "'none'", frameSrc: "'none'", permissionsGranted: false,
});

export interface ExternalMcpAppDeclaredUiMeta {
  readonly declaredCsp?: Record<string, readonly string[]>;
  readonly declaredPermissions?: readonly string[];
  readonly prefersBorder?: boolean;
  readonly domain?: string;
}

export interface ValidatedExternalMcpAppDocument {
  readonly uri: string; readonly mimeType: typeof EXTERNAL_AGENT_MCP_APP_MIME_TYPE;
  readonly html: string; readonly htmlByteLength: number; readonly htmlSha256: string;
  readonly uiMeta: ExternalMcpAppDeclaredUiMeta; readonly sandboxPolicy: ExternalMcpAppSandboxPolicy;
}

export type ExternalMcpAppForwardErrorReason =
  | "session_stopped" | "not_an_app" | "invalid_uri" | "invalid_request" | "server_mismatch"
  | "document_not_found" | "document_too_large" | "invalid_mime_type" | "tool_not_callable"
  | "approval_required" | "approval_denied" | "rate_limited" | "concurrent_call"
  | "lineage_denied" | "unsupported_content" | "context_too_large" | "transport_failed";

export type ExternalMcpAppForwardResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: ExternalMcpAppForwardErrorReason; readonly message: string };

export interface ExternalAgentMcpToolDescriptor {
  readonly name: string; readonly _meta?: Record<string, unknown>; readonly annotations?: Record<string, unknown>;
}

export interface ExternalAgentMcpAppsTransport {
  readonly isAlive: () => boolean;
  readResource(input: { readonly sessionId: string; readonly serverName: string; readonly uri: string }): Promise<{ readonly contents: readonly unknown[] }>;
  listTools(input: { readonly sessionId: string; readonly serverName: string }): Promise<readonly ExternalAgentMcpToolDescriptor[]>;
  callTool(input: { readonly sessionId: string; readonly serverName: string; readonly toolName: string; readonly arguments: Record<string, unknown> }): Promise<{ readonly content: readonly unknown[]; readonly structuredContent?: unknown; readonly isError?: boolean }>;
}

export type ExternalMcpAppToolApprovalGate = (request: {
  readonly workspaceKey: string; readonly externalAgentId: string; readonly sessionId: string;
  readonly toolCallId: string; readonly serverName: string; readonly toolName: string;
  readonly arguments: Record<string, unknown>; readonly readOnlyHint: boolean;
}) => Promise<"approved" | "denied" | "cancelled">;

const utf8Bytes = (text: string) => textEncoder.encode(text).byteLength;
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (reason: ExternalMcpAppForwardErrorReason, message: string) => ({ ok: false as const, reason, message });

function sanitizeIdentifier(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed && trimmed.length <= maxLength && !/[\u0000-\u001f\u007f]/u.test(trimmed) ? trimmed : undefined;
}

/** Validates an external MCP App URI strictly: `ui://` scheme, valid authority, no traversal/credentials. */
export function validateExternalMcpAppResourceUri(rawUri: unknown): string | null {
  if (typeof rawUri !== "string" || !rawUri.startsWith(EXTERNAL_AGENT_MCP_APP_SCHEME)) return null;
  if (rawUri.length > EXTERNAL_AGENT_MCP_APP_MAX_URI_LENGTH || CONTROL_OR_SPACE.test(rawUri) || rawUri.includes("\\")) return null;
  const afterScheme = rawUri.slice(EXTERNAL_AGENT_MCP_APP_SCHEME.length);
  if (!afterScheme || afterScheme.startsWith("/")) return null;
  const slashIdx = afterScheme.search(/[/?#]/u);
  const authority = slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
  if (!authority || authority.includes("@") || !AUTHORITY_PATTERN.test(authority)) return null;
  const pathOnly = (slashIdx === -1 ? "" : afterScheme.slice(slashIdx)).split(/[?#]/u, 1)[0] ?? "";
  for (const segment of pathOnly.split("/")) {
    let decoded: string;
    try { decoded = decodeURIComponent(segment); } catch { return null; }
    if (segment === ".." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) return null;
  }
  return rawUri;
}

/** Deterministic isolated origin key for Orvlet's `orvlet-artifact://mcp-<hash>/` sandbox host. */
export function computeExternalMcpAppOriginKey(input: {
  readonly workspacePath: string; readonly workspaceIdentity?: string;
  readonly externalAgentId: string; readonly serverName: string; readonly resourceUri: string;
}): string {
  const workspaceKey = input.workspaceIdentity?.trim() || input.workspacePath;
  return createHash("sha256")
    .update(JSON.stringify([workspaceKey, input.externalAgentId, input.serverName, input.resourceUri]))
    .digest("hex")
    .slice(0, 32);
}

/** Checks whether a tool descriptor's `_meta.ui.visibility` allows calls originating from an MCP App. */
export function isExternalMcpAppToolCallableByApp(meta: unknown): boolean {
  const ui = asRecord(meta).ui;
  if (ui !== undefined && !isPlainObject(ui)) return false;
  if (asRecord(ui).visibility === undefined) return true;
  return parseMcpToolUiMeta({ _meta: meta })?.visibility?.includes("app") === true;
}

function readBoundedStructuredContent(raw: unknown): { json?: string; omitted?: true } {
  if (!isPlainObject(raw)) return {};
  try {
    const json = JSON.stringify(raw);
    return utf8Bytes(json) > EXTERNAL_AGENT_MCP_APP_MAX_STRUCTURED_CONTENT_BYTES ? { omitted: true } : { json };
  } catch { return {}; }
}

/** Extracts a validated `ui://` MCP App declaration from an external-agent tool call and optional wire update. */
export function extractExternalAgentMcpAppDeclaration(
  toolCall: ExternalAgentToolCallState,
  wireUpdate?: Record<string, unknown>,
): ExternalAgentMcpAppDeclaration | null {
  const rawOutput = asRecord(toolCall.rawOutput);
  const combinedMeta: Record<string, unknown> = { ...asRecord(rawOutput._meta), ...asRecord(toolCall.meta), ...asRecord(wireUpdate?._meta) };
  const parsedUi = parseMcpToolUiMeta({ _meta: combinedMeta });
  const resourceUri = validateExternalMcpAppResourceUri(parsedUi?.resourceUri);
  if (!resourceUri) return null;
  const uiRecord = asRecord(combinedMeta.ui);
  const rawInput = asRecord(toolCall.rawInput);
  const serverName =
    sanitizeIdentifier(uiRecord.server, MAX_SERVER_NAME_CHARS) ??
    sanitizeIdentifier(combinedMeta.mcpServer, MAX_SERVER_NAME_CHARS) ??
    sanitizeIdentifier(combinedMeta.server, MAX_SERVER_NAME_CHARS) ??
    sanitizeIdentifier(rawInput.server, MAX_SERVER_NAME_CHARS) ??
    sanitizeIdentifier(toolCall.title.split("·", 1)[0], MAX_SERVER_NAME_CHARS) ?? "external-mcp";
  const toolName =
    sanitizeIdentifier(uiRecord.tool, MAX_TOOL_NAME_CHARS) ??
    sanitizeIdentifier(combinedMeta.toolName, MAX_TOOL_NAME_CHARS) ??
    sanitizeIdentifier(rawInput.tool, MAX_TOOL_NAME_CHARS) ??
    sanitizeIdentifier(toolCall.title, MAX_TOOL_NAME_CHARS) ?? "tool";
  const structured = readBoundedStructuredContent(rawOutput.structuredContent ?? asRecord(wireUpdate?.rawOutput).structuredContent);
  return {
    toolCallId: toolCall.id, serverName, toolName, resourceUri,
    visibility: parsedUi?.visibility ?? ["model", "app"],
    ...(structured.json !== undefined ? { structuredContentJson: structured.json } : {}),
    ...(structured.omitted ? { structuredContentOmitted: true } : {}),
  };
}

/** Attaches validated `orvletMcpApp` metadata to an ACP tool call without modifying non-app calls. */
export function attachExternalAgentMcpAppMeta(
  toolCall: ExternalAgentToolCallState,
  wireUpdate?: Record<string, unknown>,
): ExternalAgentToolCallState {
  const declaration = extractExternalAgentMcpAppDeclaration(toolCall, wireUpdate);
  return declaration ? { ...toolCall, meta: { ...toolCall.meta, orvletMcpApp: declaration } } : toolCall;
}

function readDisplayOnlyUiMeta(rawMeta: unknown): ExternalMcpAppDeclaredUiMeta {
  const ui = asRecord(asRecord(rawMeta).ui);
  const rawCsp = asRecord(ui.csp);
  const declaredCsp: Record<string, readonly string[]> = {};
  for (const key of ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"] as const) {
    if (!Array.isArray(rawCsp[key])) continue;
    const strings = rawCsp[key].filter((e): e is string => typeof e === "string" && e.length <= 256).slice(0, 32);
    if (strings.length > 0) declaredCsp[key] = strings;
  }
  const declaredPermissions = Array.isArray(ui.permissions)
    ? ui.permissions.filter((e): e is string => typeof e === "string" && e.length <= 64).slice(0, 16) : undefined;
  const domain = sanitizeIdentifier(ui.domain, 256);
  return {
    ...(Object.keys(declaredCsp).length > 0 ? { declaredCsp } : {}),
    ...(declaredPermissions?.length ? { declaredPermissions } : {}),
    ...(typeof ui.prefersBorder === "boolean" ? { prefersBorder: ui.prefersBorder } : {}),
    ...(domain ? { domain } : {}),
  };
}

/** Validates an external `resources/read` response against Orvlet's sandboxed MCP App document contract. */
export function validateExternalMcpAppResourceDocument(
  contents: readonly unknown[],
  expectedUri: string,
): ExternalMcpAppForwardResult<ValidatedExternalMcpAppDocument> {
  const validUri = validateExternalMcpAppResourceUri(expectedUri);
  if (!validUri) return fail("invalid_uri", "MCP App resources must use a valid ui:// URI.");
  let sawMatchingUri = false;
  for (const item of normalizeMcpResourceContents(contents)) {
    if (item.uri !== validUri) continue;
    sawMatchingUri = true;
    if ((item.mimeType ?? "").replace(/\s+/gu, "").toLowerCase() !== EXTERNAL_AGENT_MCP_APP_MIME_TYPE) continue;
    let html: string | undefined;
    if (typeof item.text === "string") {
      if (item.text.length > EXTERNAL_AGENT_MCP_APP_MAX_HTML_BYTES || utf8Bytes(item.text) > EXTERNAL_AGENT_MCP_APP_MAX_HTML_BYTES) {
        return fail("document_too_large", "MCP App HTML document exceeds the 2 MiB limit.");
      }
      html = item.text;
    } else if (typeof item.blob === "string") {
      if (item.blob.length > MAX_BASE64_HTML_CHARS) return fail("document_too_large", "MCP App base64 document exceeds the 2 MiB limit.");
      const decoded = Buffer.from(item.blob, "base64");
      if (decoded.byteLength > EXTERNAL_AGENT_MCP_APP_MAX_HTML_BYTES) return fail("document_too_large", "MCP App decoded HTML document exceeds the 2 MiB limit.");
      html = decoded.toString("utf8");
    }
    if (!html?.trim()) continue;
    const htmlByteLength = utf8Bytes(html);
    if (htmlByteLength > EXTERNAL_AGENT_MCP_APP_MAX_HTML_BYTES) return fail("document_too_large", "MCP App HTML document exceeds the 2 MiB limit.");
    return {
      ok: true,
      value: {
        uri: validUri, mimeType: EXTERNAL_AGENT_MCP_APP_MIME_TYPE, html, htmlByteLength,
        htmlSha256: createHash("sha256").update(html, "utf8").digest("hex"),
        uiMeta: readDisplayOnlyUiMeta(item._meta), sandboxPolicy: EXTERNAL_MCP_APP_SANDBOX_POLICY,
      },
    };
  }
  return sawMatchingUri
    ? fail("invalid_mime_type", `MCP App resource must have mimeType ${EXTERNAL_AGENT_MCP_APP_MIME_TYPE}.`)
    : fail("document_not_found", "MCP App resource was not returned by the server.");
}

/** Bridges an ACP JSON-RPC connection into the `ExternalAgentMcpAppsTransport` contract. */
export function createAcpMcpAppsTransport(connection: {
  readonly isAlive: boolean;
  request(method: string, params: unknown): Promise<unknown>;
}): ExternalAgentMcpAppsTransport {
  return {
    isAlive: () => connection.isAlive,
    async readResource(input) {
      const raw = asRecord(await connection.request("_mcpApp/readResource", input));
      return { contents: Array.isArray(raw.contents) ? raw.contents : [] };
    },
    async listTools(input) {
      const raw = asRecord(await connection.request("_mcpApp/listTools", input));
      if (!Array.isArray(raw.tools) || raw.tools.length > 4096) return [];
      return raw.tools.flatMap((entry) => {
        const r = asRecord(entry);
        if (r._meta !== undefined && !isPlainObject(r._meta)) return [];
        return typeof r.name === "string" && r.name.trim()
          ? [{ name: r.name, ...(isPlainObject(r._meta) ? { _meta: r._meta } : {}), ...(isPlainObject(r.annotations) ? { annotations: r.annotations } : {}) }]
          : [];
      });
    },
    async callTool(input) {
      const raw = asRecord(await connection.request("_mcpApp/callTool", input));
      if (!Array.isArray(raw.content)) throw Error("Invalid external MCP App tool response");
      return {
        content: raw.content,
        ...("structuredContent" in raw ? { structuredContent: raw.structuredContent } : {}),
        ...(typeof raw.isError === "boolean" ? { isError: raw.isError } : {}),
      };
    },
  };
}

/** Session-scoped bounded forwarder for external-agent MCP App declarations and interactive requests. */
export class ExternalAgentMcpAppsForwarder {
  private readonly workspaceKey: string;
  private readonly declarations = new Map<string, ExternalAgentMcpAppDeclaration>();
  private readonly requestTimestamps = new Map<string, number[]>();
  private readonly toolCallTimestamps = new Map<string, number[]>();
  private readonly inFlightToolCalls = new Set<string>();
  private disposed = false;

  constructor(
    private readonly options: {
      readonly workspacePath: string; readonly workspaceIdentity?: string;
      readonly externalAgentId: string; readonly sessionId: string;
      readonly transport: ExternalAgentMcpAppsTransport;
      readonly approveToolCall?: ExternalMcpAppToolApprovalGate;
      readonly now?: () => number;
    },
  ) {
    this.workspaceKey = options.workspaceIdentity?.trim() || options.workspacePath;
  }

  private checkRateLimit(bucket: Map<string, number[]>, key: string, windowMs: number, limit: number): boolean {
    const now = (this.options.now ?? Date.now)();
    const kept = (bucket.get(key) ?? []).filter((ts) => now - ts < windowMs);
    if (kept.length >= limit) { bucket.set(key, kept); return false; }
    kept.push(now);
    bucket.set(key, kept);
    return true;
  }

  private ensureLiveApp(toolCallId: string): ExternalMcpAppForwardResult<ExternalAgentMcpAppDeclaration> {
    if (this.disposed || !this.options.transport.isAlive()) return fail("session_stopped", "The external agent session is no longer running.");
    const app = this.declarations.get(toolCallId);
    if (!app) return fail("not_an_app", "No declared MCP App exists for this tool call.");
    if (!this.checkRateLimit(this.requestTimestamps, toolCallId, EXTERNAL_AGENT_MCP_APP_RATE_WINDOW_MS, EXTERNAL_AGENT_MCP_APP_MAX_REQUESTS_PER_WINDOW)) {
      return fail("rate_limited", "MCP App request rate limit exceeded.");
    }
    return { ok: true, value: app };
  }

  private buildOriginKey(serverName: string, resourceUri: string): string {
    return computeExternalMcpAppOriginKey({
      workspacePath: this.options.workspacePath,
      ...(this.options.workspaceIdentity !== undefined ? { workspaceIdentity: this.options.workspaceIdentity } : {}),
      externalAgentId: this.options.externalAgentId, serverName, resourceUri,
    });
  }

  registerFromToolCall(toolCall: ExternalAgentToolCallState, wireUpdate?: Record<string, unknown>): ExternalAgentMcpAppDeclaration | null {
    if (this.disposed) return null;
    const declaration = extractExternalAgentMcpAppDeclaration(toolCall, wireUpdate);
    if (!declaration) return null;
    if (!this.declarations.has(declaration.toolCallId) && this.declarations.size >= EXTERNAL_AGENT_MCP_APP_MAX_DECLARED_APPS) {
      const oldest = this.declarations.keys().next().value;
      if (oldest !== undefined) {
        this.declarations.delete(oldest);
        this.requestTimestamps.delete(oldest);
        this.toolCallTimestamps.delete(oldest);
      }
    }
    this.declarations.set(declaration.toolCallId, declaration);
    return declaration;
  }

  listDeclarations(): readonly ExternalAgentMcpAppDeclaration[] { return [...this.declarations.values()]; }

  originKeyFor(toolCallId: string): string | null {
    const app = this.declarations.get(toolCallId);
    return app ? this.buildOriginKey(app.serverName, app.resourceUri) : null;
  }

  async readResource(input: { readonly toolCallId: string; readonly uri?: string; readonly serverName?: string }): Promise<ExternalMcpAppForwardResult<ValidatedExternalMcpAppDocument & { readonly originKey: string }>> {
    const live = this.ensureLiveApp(input.toolCallId);
    if (!live.ok) return live;
    const app = live.value;
    if (input.serverName !== undefined && input.serverName !== app.serverName) return fail("server_mismatch", "MCP Apps may only read ui:// resources from their own server.");
    const targetUri = validateExternalMcpAppResourceUri(input.uri ?? app.resourceUri);
    if (!targetUri) return fail("invalid_uri", "Only valid ui:// resource URIs may be read.");
    try {
      const response = await this.options.transport.readResource({ sessionId: this.options.sessionId, serverName: app.serverName, uri: targetUri });
      const validated = validateExternalMcpAppResourceDocument(response.contents, targetUri);
      return validated.ok ? { ok: true, value: { ...validated.value, originKey: this.buildOriginKey(app.serverName, targetUri) } } : validated;
    } catch { return fail("transport_failed", "Failed to read the MCP App resource from the external agent."); }
  }

  async callTool(input: {
    readonly toolCallId: string; readonly toolName: string; readonly arguments: unknown;
    readonly serverName?: string; readonly approveToolCall?: ExternalMcpAppToolApprovalGate;
  }): Promise<ExternalMcpAppForwardResult<{ readonly content: readonly unknown[]; readonly structuredContent?: unknown; readonly isError?: boolean }>> {
    const live = this.ensureLiveApp(input.toolCallId);
    if (!live.ok) return live;
    const app = live.value;
    if (input.serverName !== undefined && input.serverName !== app.serverName) return fail("server_mismatch", "MCP Apps may only call tools on their own server.");
    const toolName = sanitizeIdentifier(input.toolName, MAX_TOOL_NAME_CHARS);
    if (!toolName) return fail("invalid_request", "Tool name is invalid.");
    if (!isPlainObject(input.arguments)) return fail("invalid_request", "Tool arguments must be a JSON object.");
    let serializedArgs: string;
    try { serializedArgs = JSON.stringify(input.arguments); } catch { return fail("invalid_request", "Tool arguments are not JSON-serializable."); }
    if (utf8Bytes(serializedArgs) > EXTERNAL_AGENT_MCP_APP_MAX_TOOL_ARGS_BYTES) return fail("invalid_request", "Tool arguments exceed the 64 KiB limit.");
    if (this.inFlightToolCalls.has(input.toolCallId)) return fail("concurrent_call", "Only one MCP App tool call may be in flight at a time.");
    if (!this.checkRateLimit(this.toolCallTimestamps, input.toolCallId, EXTERNAL_AGENT_MCP_APP_TOOL_CALL_WINDOW_MS, EXTERNAL_AGENT_MCP_APP_MAX_TOOL_CALLS_PER_MINUTE)) {
      return fail("rate_limited", "MCP App tool-call rate limit exceeded.");
    }
    const approvalGate = input.approveToolCall ?? this.options.approveToolCall;
    if (!approvalGate) return fail("approval_required", "An explicit tool approval gate is required before forwarding MCP App tool calls.");
    this.inFlightToolCalls.add(input.toolCallId);
    try {
      const tools = await this.options.transport.listTools({ sessionId: this.options.sessionId, serverName: app.serverName });
      const matches = tools.filter((candidate) => candidate.name === toolName);
      const targetTool = matches.length === 1 ? matches[0] : undefined;
      if (!targetTool || !isExternalMcpAppToolCallableByApp(targetTool._meta)) return fail("tool_not_callable", `Tool "${toolName}" is not callable by this MCP App.`);
      const decision = await approvalGate({
        workspaceKey: this.workspaceKey, externalAgentId: this.options.externalAgentId, sessionId: this.options.sessionId,
        toolCallId: app.toolCallId, serverName: app.serverName, toolName, arguments: input.arguments,
        readOnlyHint: asRecord(targetTool.annotations).readOnlyHint === true,
      });
      if (decision !== "approved") return fail("approval_denied", "The user did not approve the MCP App tool call.");
      if (this.disposed || !this.options.transport.isAlive() || this.declarations.get(input.toolCallId) !== app) {
        return fail("session_stopped", "The external agent session stopped before the tool call ran.");
      }
      return { ok: true, value: await this.options.transport.callTool({ sessionId: this.options.sessionId, serverName: app.serverName, toolName, arguments: input.arguments }) };
    } catch { return fail("transport_failed", "Failed to forward the MCP App tool call to the external agent."); }
    finally { this.inFlightToolCalls.delete(input.toolCallId); }
  }

  stageModelContext(input: {
    readonly toolCallId: string; readonly targetSessionId: string;
    readonly ancestorSessionIds?: readonly string[]; readonly content?: readonly unknown[]; readonly structuredContent?: unknown;
  }): ExternalMcpAppForwardResult<{ readonly serverName: string; readonly resourceUri: string; readonly text: string; readonly untrusted: true }> {
    const live = this.ensureLiveApp(input.toolCallId);
    if (!live.ok) return live;
    if (input.targetSessionId !== this.options.sessionId && !(input.ancestorSessionIds ?? []).includes(this.options.sessionId)) {
      return fail("lineage_denied", "MCP App context can only target its own session or a descendant fork.");
    }
    const blocks = input.content ?? [];
    if (blocks.length > EXTERNAL_AGENT_MCP_APP_MAX_MODEL_CONTEXT_BLOCKS) return fail("context_too_large", "Too many model context blocks.");
    const parts: string[] = [];
    for (const block of blocks) {
      const record = asRecord(block);
      if (record.type !== "text" || typeof record.text !== "string") return fail("unsupported_content", "External MCP App model context accepts text blocks only.");
      parts.push(record.text);
    }
    if (input.structuredContent !== undefined) {
      if (!isPlainObject(input.structuredContent)) return fail("unsupported_content", "structuredContent must be a plain JSON object.");
      parts.push(JSON.stringify(input.structuredContent));
    }
    const text = parts.join("\n");
    if (text.length > EXTERNAL_AGENT_MCP_APP_MAX_MODEL_CONTEXT_CHARS) return fail("context_too_large", "MCP App model context exceeds the 10,000-character limit.");
    return { ok: true, value: { serverName: live.value.serverName, resourceUri: live.value.resourceUri, text, untrusted: true } };
  }

  dispose(): void {
    this.disposed = true;
    this.declarations.clear(); this.requestTimestamps.clear(); this.toolCallTimestamps.clear(); this.inFlightToolCalls.clear();
  }
}
