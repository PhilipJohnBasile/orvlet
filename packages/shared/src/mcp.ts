/**
 * MCP (Model Context Protocol) types for Orvlet
 * Based on the original Tauri implementation
 */

import { parseMcpServerSandbox, type McpServerSandbox } from "./mcp-sandbox.js";
import {
  readMcpStartupAndOutputFields,
  type McpStartupAndOutputFields,
} from "./mcp-server-limits.js";
import type { SettingsDirectoryLocation } from "./settings-source.js";
import type { McpServerFailureKind } from "./orvlet-protocol/index.js";

// Retired Computer Use plugin identity; still imported by apps/orvlet-cli while its cleanup is in progress.
export const ORVLET_CUA_OFFICIAL_PLUGIN_ID = "computer-use@orvlet-plugins-official";
// Additional identity env key: the resolver (adapters/src/plugins/mcp.ts) is authoritative and writes loaded.id; manifest/user env does not override.
export const ORVLET_PLUGIN_ID_ENV_KEY = "ORVLET_PLUGIN_ID";

export type McpSource = "mcp" | "orvletagentmcp";
export type CliMcpSource = Exclude<McpSource, "mcp">;
export type McpScope = "common" | "user" | "workspace";
export type McpFileFormat = "json";

// Single MCP server configuration
export interface McpServerConfig {
  type?: string; // Supports stdio, http, sse, streamableHttp, etc.
  url?: string; // HTTP/SSE server URL
  command?: string; // stdio server command
  args?: string[]; // stdio server arguments
  env?: Record<string, string>; // stdio server environment variables
  headers?: Record<string, string>; // HTTP/SSE server request headers
  http_headers?: Record<string, string>; // Legacy alias of `headers`, still read from existing MCP configs
  oauth?: McpOAuthConfig; // HTTP/SSE OAuth machine configuration
  // Other keys in a stored or imported server entry are kept as written.
  [key: string]: any;
}

export type McpServerStatus = "connected" | "disconnected" | "error" | "connecting" | "unknown";

export interface CliMcpConfig {
  mcpServers: Record<string, McpServerConfig>;
  projects: Record<string, Record<string, McpServerConfig>>;
}

export interface SaveCliMcpToUserDirectoryRequest {
  action: "upsert" | "delete" | "set-enabled";
  source: CliMcpSource;
  name: string;
  config?: McpServerConfig;
  enabled?: boolean;
  projectPath?: string;
  location?: SettingsDirectoryLocation;
}

export interface NativeMcpFileReference {
  format: McpFileFormat;
  filePath: string;
}

export interface NativeMcpServerRecord {
  source: McpSource;
  scope: McpScope;
  name: string;
  config: McpServerConfig;
  enabled?: boolean;
  projectPath?: string;
  location?: SettingsDirectoryLocation;
  file?: NativeMcpFileReference;
}

export interface LoadCliMcpFromUserDirectoryRequest {
  workspacePath?: string;
}

export interface LoadCliMcpFromUserDirectoryResult {
  servers: NativeMcpServerRecord[];
}

export interface MigrateLegacyCommonMcpRequest {
  legacyStorageDir?: string;
}

export interface MigrateLegacyCommonMcpResult {
  servers: Record<string, McpServerConfig>;
  sourcePath?: string;
  /** Total number of MCP settings found in old data */
  totalCount: number;
  /** The number of successful imports */
  importedCount: number;
  /** The number of already existing entries */
  skippedCount: number;
}

export interface McpConfig {
  mcp: {
    mcpServers: Record<string, McpServerConfig>;
  };
  orvletagentmcp: CliMcpConfig;
}

export interface OrvletMcpServer {
  id: string;
  name: string;
  config: McpServerConfig;
  enabled: boolean;
  changed?: boolean;
  status?: McpServerStatus;
  lastConnected?: Date;
  error?: string;
  failureKind?: McpServerFailureKind;
  serverRequestId?: string;
  /** A failed stdio server's sanitized stderr tail (specs/mcp-fix-with-agent.md). */
  stderrTail?: string;
  toolCount?: number;
  authorization?: {
    type: "oauth_authorization_code";
    authorizationUrl: string;
    startedAt: string;
  };
  source: McpSource;
  projectPath?: string;
  scope: McpScope;
  location?: SettingsDirectoryLocation;
  file?: NativeMcpFileReference;
}

export interface McpServerListItem {
  id: string;
  name: string;
  enabled: boolean;
  status: McpServerStatus;
  hasConfig: boolean;
  error?: string;
  toolCount?: number;
  source: McpSource;
  projectPath?: string;
  scope: McpScope;
  file?: NativeMcpFileReference;
}

export interface McpTestResult {
  success: boolean;
  error?: string;
  tools?: Array<{
    name: string;
    description?: string;
    input_schema?: any;
  }>;
  serverInfo?: {
    name: string;
    version: string;
  };
  response_time?: number;
}

export type OrvletAgentMcpServer = McpStartupAndOutputFields &
  ({
      name: string;
      command: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
      isolation?: "session" | "workspace";
      protocolVersion?: "legacy" | "auto" | "2026-07-28";
      timeoutMs?: number;
      /** Per-server command sandbox (specs/mcp-sandbox.md). */
      sandbox?: McpServerSandbox;
    }
  | {
      name: string;
      type: "http" | "sse";
      url: string;
      isolation?: "session" | "workspace";
      protocolVersion?: "legacy" | "auto" | "2026-07-28";
      headers: Array<{ name: string; value: string }>;
      oauth?: McpOAuthConfig;
      timeoutMs?: number;
    });

export interface McpClientCredentialsOAuthConfig {
  type: "client_credentials";
  clientId: string;
  clientSecret?: string;
  privateKey?: string | Record<string, unknown>;
  algorithm?: string;
  jwtLifetimeSeconds?: number;
  expectedIssuer?: string;
  clientName?: string;
  scope?: string;
}

/**
 * Default maximum number of JSON object properties / array entries permitted in one MCP tool call's
 * arguments (CVE-2026-111768 / SDK 2.4.0 `maxToolInputElements`).
 */
export const MCP_MAX_TOOL_INPUT_ELEMENTS = 10_000;

/**
 * Counts JSON object keys and array items iteratively, stopping as soon as the count exceeds `max`.
 * Pure: no recursion overflow on deeply nested inputs.
 */
export function exceedsMcpToolInputElements(
  value: unknown,
  max = MCP_MAX_TOOL_INPUT_ELEMENTS,
): boolean {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (const child of node) {
        if (++count > max) return true;
        if (child !== null && typeof child === "object") stack.push(child);
      }
      continue;
    }
    for (const key in node as Record<string, unknown>) {
      if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
      if (++count > max) return true;
      const child = (node as Record<string, unknown>)[key];
      if (child !== null && typeof child === "object") stack.push(child);
    }
  }
  return false;
}

/**
 * Sign-in consent of an authorization-code server (specs/mcp-oauth-storage.md, "Sign-in consent"):
 * `"ask"` stops before OAuth discovery, dynamic client registration and PKCE until the user allows
 * it; `"allowed"` records that consent. Absent keeps the default behavior.
 */
export type McpOAuthSignInConsent = "ask" | "allowed";

export function isMcpOAuthSignInConsent(value: unknown): value is McpOAuthSignInConsent {
  return value === "ask" || value === "allowed";
}

/**
 * The consent an OAuth configuration actually carries: `undefined` when it has none, `"allowed"` only
 * for exactly that value, and `"ask"` for every other value. An unrecognized value never turns into
 * "no consent needed" (specs/mcp-oauth-storage.md, "Sign-in consent"); the desktop's conversion to
 * the session protocol and Settings → MCP read it the same way.
 */
export function readMcpOAuthSignInConsent(oauth: unknown): McpOAuthSignInConsent | undefined {
  if (typeof oauth !== "object" || oauth === null || Array.isArray(oauth)) return undefined;
  const value = (oauth as { signInConsent?: unknown }).signInConsent;
  if (value === undefined) return undefined;
  return value === "allowed" ? "allowed" : "ask";
}

export interface McpAuthorizationCodeOAuthConfig {
  type: "authorization_code";
  clientId?: string;
  clientSecret?: string;
  clientName?: string;
  redirectPath?: string;
  /** HTTPS Client ID Metadata Document URL (specs/mcp-oauth-issuer-binding.md). */
  clientMetadataUrl?: string;
  scope?: string;
  sendScopeOnRefresh?: boolean;
  signInConsent?: McpOAuthSignInConsent;
}

export type McpOAuthConfig = McpAuthorizationCodeOAuthConfig | McpClientCredentialsOAuthConfig;

export function getMcpServerRequestHeaders(
  config: McpServerConfig,
): Record<string, string> | undefined {
  return config.headers ?? config.http_headers;
}

// Retired Computer Use: recognizes user-configured orvlet-cua MCP servers. The desktop no longer
// consumes this; it remains only while apps/orvlet-cli (bootstrap mcp-config) still imports it.
function orvletCuaArgLeaf(value: string): string {
  // First remove the end of the path separator and then take the leaves:`.../orvlet-cua/` Directly split I will get a leaked leaf → The Dispute → fail-open.
  return (
    value
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ?? value
  );
}

// The individual candidate is orvlet-cua The package specification. PyPI Seeing `_`/`-` The price is equal, so first put the line down to a short side ( orvlet_cua →
// orvlet-cua); covered uv/npm of `@version`, pip of `==version`, extras `[...]`, git of `.git`/`.git@`,
// and `python -m orvlet_cua.server` This is a module (`orvlet-cua.<submodule>`). fail-closed The boundary is better
// No judgment is wrong; no judgment `orvlet-cua-proxy`(short periods, not to `.`/`@`/`[`/`==` The border continues).
function matchesOrvletCuaSpec(candidate: string): boolean {
  const c = candidate.replace(/_/g, "-");
  return (
    c === "orvlet-cua" ||
    c.startsWith("orvlet-cua[") ||
    c.startsWith("orvlet-cua@") ||
    c.startsWith("orvlet-cua==") ||
    // `.` Covered simultaneously `orvlet-cua.git` / `orvlet-cua.git@v1` and `orvlet-cua.server` Wait python The module.
    c.startsWith("orvlet-cua.")
  );
}

/**
 * MCP server of command is directed orvlet-cua. Use with args The same package specifications are determined (and compared to the road sheets),
 * covered `command: "orvlet-cua"`, `/opt/bin/orvlet-cua`, and put the package directly command The writing
 * (`orvlet-cua@1.2.3` and then (Yes) fail-closed The boundaries are preferred to be judged and not judged.
 */
export function isOrvletCuaMcpCommand(command: string): boolean {
  return matchesOrvletCuaSpec(command) || matchesOrvletCuaSpec(orvletCuaArgLeaf(command));
}

/**
 * The individual arg Is it for orvlet-cua Package specifications. coverage `orvlet-cua`, `orvlet-cua[macos]`, `orvlet-cua@1.2.3`,
 * `orvlet-cua==1.2.3`, `orvlet_cua`, and git / The Local Route (`.../orvlet-cua`, `orvlet-cua.git`,
 * `git+https://.../orvlet-cua.git@v1`). At the same time compared to the original value and route leaves, covering `--from <path>`, `--from <git-url>`.
 */
export function isOrvletCuaMcpPackageArg(value: string): boolean {
  return matchesOrvletCuaSpec(value) || matchesOrvletCuaSpec(orvletCuaArgLeaf(value));
}

export function convertToOrvletAgentMcpServer(
  name: string,
  config: McpServerConfig,
): OrvletAgentMcpServer | null {
  let inferredType = config.type;
  if (!inferredType) {
    if (config.command) inferredType = "stdio";
    else if (config.url) inferredType = "http";
  }

  const isStdio = inferredType === "stdio";
  // A sandbox the user asked for but wrote wrongly never becomes "no sandbox" (specs/mcp-sandbox.md).
  if (isStdio && config.sandbox !== undefined && !parseMcpServerSandbox(config.sandbox)) return null;
  if (isStdio && config.command) {
    const command = config.command;
    const args = config.args || [];
    return {
      name,
      command,
      args,
      env: config.env
        ? Object.entries(config.env).map(([key, value]) => ({
            name: key,
            value,
          }))
        : [],
      // MCP The page will be set timeoutMs Writing config; session/create Go to agreement DTO when
      // It can only be a full number; otherwise the strict protocol schema turns an existing illegal configuration from "ignored" into "creating a failure".
      ...(isValidMcpTimeoutMs(config.timeoutMs) ? { timeoutMs: config.timeoutMs } : {}),
      ...(isMcpIsolation(config.isolation) ? { isolation: config.isolation } : {}),
      ...(isMcpProtocolVersion(config.protocolVersion)
        ? { protocolVersion: config.protocolVersion }
        : {}),
      ...(parseMcpServerSandbox(config.sandbox) ? { sandbox: parseMcpServerSandbox(config.sandbox) } : {}),
      // Optional servers and output limits (specs/mcp-optional-servers-and-output-limits.md).
      ...readMcpStartupAndOutputFields(config),
    };
  } else if (config.url && inferredType) {
    const normalizedType: "http" | "sse" = inferredType === "sse" ? "sse" : "http";
    const headers = getMcpServerRequestHeaders(config);
    const oauth = withFailClosedSignInConsent(config.oauth);
    return {
      name,
      type: normalizedType,
      url: config.url,
      headers: headers
        ? Object.entries(headers).map(([key, value]) => ({
            name: key,
            value,
          }))
        : [],
      ...(isValidMcpOAuthConfig(oauth) ? { oauth } : {}),
      // HTTP/SSE MCP and stdio It is also necessary to keep overtime configuration, to avoid UI True after preservation session Lost the field.
      ...(isValidMcpTimeoutMs(config.timeoutMs) ? { timeoutMs: config.timeoutMs } : {}),
      ...(isMcpIsolation(config.isolation) ? { isolation: config.isolation } : {}),
      ...(isMcpProtocolVersion(config.protocolVersion)
        ? { protocolVersion: config.protocolVersion }
        : {}),
      ...readMcpStartupAndOutputFields(config),
    };
  }
  return null;
}

function isValidMcpTimeoutMs(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isMcpIsolation(value: unknown): value is "session" | "workspace" {
  return value === "session" || value === "workspace";
}

function isMcpProtocolVersion(value: unknown): value is "legacy" | "auto" | "2026-07-28" {
  return value === "legacy" || value === "auto" || value === "2026-07-28";
}

/**
 * An unrecognized `signInConsent` never turns into "no consent needed": it is read as "ask"
 * (specs/mcp-oauth-storage.md, "Sign-in consent").
 */
function withFailClosedSignInConsent(value: unknown): unknown {
  if (!isRecord(value) || value.type !== "authorization_code") return value;
  if (value.signInConsent === undefined || isMcpOAuthSignInConsent(value.signInConsent)) return value;
  return { ...value, signInConsent: readMcpOAuthSignInConsent(value) };
}

function isValidMcpOAuthConfig(value: unknown): value is McpOAuthConfig {
  if (!isRecord(value)) return false;
  if (
    value.type === "client_credentials" &&
    typeof value.clientId === "string" &&
    value.clientId.trim().length > 0
  ) {
    const hasSecret =
      typeof value.clientSecret === "string" && value.clientSecret.trim().length > 0;
    const hasPrivateKey =
      ((typeof value.privateKey === "string" && value.privateKey.trim().length > 0) ||
        isRecord(value.privateKey)) &&
      typeof value.algorithm === "string" &&
      value.algorithm.trim().length > 0;
    if (!hasSecret && !hasPrivateKey) return false;
    return (
      (value.clientSecret === undefined || typeof value.clientSecret === "string") &&
      (value.privateKey === undefined ||
        typeof value.privateKey === "string" ||
        isRecord(value.privateKey)) &&
      (value.algorithm === undefined || typeof value.algorithm === "string") &&
      (value.jwtLifetimeSeconds === undefined ||
        (typeof value.jwtLifetimeSeconds === "number" &&
          Number.isInteger(value.jwtLifetimeSeconds) &&
          value.jwtLifetimeSeconds > 0)) &&
      (value.expectedIssuer === undefined || typeof value.expectedIssuer === "string") &&
      (value.clientName === undefined || typeof value.clientName === "string") &&
      (value.scope === undefined || typeof value.scope === "string")
    );
  }
  if (value.type === "authorization_code") {
    return (
      (value.clientId === undefined || typeof value.clientId === "string") &&
      (value.clientSecret === undefined || typeof value.clientSecret === "string") &&
      (value.clientName === undefined || typeof value.clientName === "string") &&
      (value.redirectPath === undefined || typeof value.redirectPath === "string") &&
      (value.clientMetadataUrl === undefined || typeof value.clientMetadataUrl === "string") &&
      (value.scope === undefined || typeof value.scope === "string") &&
      (value.sendScopeOnRefresh === undefined || typeof value.sendScopeOnRefresh === "boolean") &&
      (value.signInConsent === undefined || isMcpOAuthSignInConsent(value.signInConsent))
    );
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One MCP server already configured for the terminal Claude Code (specs/mcp-claude-code-reuse.md). */
export interface ClaudeCodeMcpServerInfo {
  name: string;
  transport: "stdio" | "http" | "sse";
  /** One line without environment values, headers, arguments or URL credentials/query. */
  summary: string;
  /** The Orvlet user MCP config holds this server, copied from Claude Code. */
  enabled: boolean;
}

export interface SetClaudeCodeMcpServerEnabledRequest {
  name: string;
  enabled: boolean;
}
