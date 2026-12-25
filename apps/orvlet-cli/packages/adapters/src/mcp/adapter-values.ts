import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ProtocolError, SdkError, SdkErrorCode, UnsupportedProtocolVersionError, type VersionNegotiationMode, type VersionNegotiationOptions } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { McpCallToolRequest, McpResourceDescriptor, McpResourceTemplateDescriptor, McpServerConfig, McpServerStatus } from "@orvlet/contracts";
import { type McpOAuthAuthorizationContext } from "./oauth.js";
import { ProcessTreeStdioClientTransport } from "./stdio-transport.js";
import type { McpTransport } from "./adapter-types.js";
import { MAX_MCP_VERSION_PROBE_TIMEOUT_MS } from "./adapter-policy.js";

export function mcpRequestMeta(request: McpCallToolRequest): Record<string, unknown> {
  // nodeRepl.requestMeta and exposure. Orvlet all MCP server These extension keys can be ignored; node_repl browser
  // bridge They are back to the present BrowserControlPort session The only linked basis. runtime_scope
  // cannot from child session id It must be done by the actual tools runtime clearly transmitted.
  const requestContext = {
    ...(request.trace ? { trace_id: request.trace.traceId } : {}),
    ...(request.trace?.spanId ? { span_id: request.trace.spanId } : {}),
    ...(request.trace?.parentSpanId ? { parent_span_id: request.trace.parentSpanId } : {}),
    ...(request.trace?.sessionId ? { session_id: request.trace.sessionId } : {}),
    ...(request.trace?.turnId ? { turn_id: request.trace.turnId } : {}),
    ...(request.runtimeScope ? { runtime_scope: request.runtimeScope } : {}),
    ...(request.workspacePath ? { workspace_path: request.workspacePath } : {}),
    ...(request.workspaceIdentity ? { workspace_identity: request.workspaceIdentity } : {}),
    ...(request.workspaceKey ? { workspace_key: request.workspaceKey } : {}),
    ...(request.remoteSessionId ? { remote_session_id: request.remoteSessionId } : {}),
    ...(request.clientMode ? { client_mode: request.clientMode } : {}),
    ...(request.deliveryKind ? { delivery_kind: request.deliveryKind } : {}),
    ...(request.turnId && !request.trace?.turnId ? { turn_id: request.turnId } : {}),
  };
  return {
    ...requestContext,
    "com.orvlet/request-context": requestContext,
  };
}

export function resolveVersionNegotiationMode(config: McpServerConfig): VersionNegotiationMode {
  if (config.protocolVersion === "2026-07-28") return { pin: "2026-07-28" };
  // deprecated SSE transport Only carrying legacy era; explicit modern pin We must fail without quiet down.
  if (config.type === "sse") return "legacy";
  if (config.protocolVersion === "legacy") return "legacy";
  return "auto";
}

/**
 * SDK The version of the consultation ( auto/pin of server/discover probe)Identification of failure.
 *
 * Structured judgment, prohibiting matching errors in text:
 * - `SdkError(SdkErrorCode.EraNegotiationFailed)`: probe Hard failure (including non-marking) legacy server of
 *   malformed 200 Reply to, by transport The Layer Zod Test failure + normalizeReply falling in network-error the branch;
 * - `UnsupportedProtocolVersionError`: recognized modern error, pin The version is not server to accept.
 */
export function isProtocolNegotiationFailure(error: unknown): boolean {
  if (SdkError.isInstance(error) && error.code === SdkErrorCode.EraNegotiationFailed) {
    return true;
  }
  if (UnsupportedProtocolVersionError.isInstance(error)) return true;
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  if (cause !== undefined && cause !== error) {
    return isProtocolNegotiationFailure(cause);
  }
  return false;
}

export function formatVersionNegotiationMode(config: McpServerConfig): string {
  const mode = resolveVersionNegotiationMode(config);
  return typeof mode === "object" ? mode.pin : mode;
}

export function resolveVersionNegotiation(
  config: McpServerConfig,
  timeoutMs: number,
): VersionNegotiationOptions {
  const mode = resolveVersionNegotiationMode(config);
  if (mode === "legacy") return { mode };

  // pin no legacy fallback, probe It is the only initialize The route; followed auto of 5 seconds
  // The protection limits will be ignored server Long connection budget, cool start normal but more 5 The Second node_repl Silence out of the tool pool.
  const probeTimeoutMs =
    typeof mode === "object"
      ? Math.max(1, Math.floor(timeoutMs))
      : Math.min(MAX_MCP_VERSION_PROBE_TIMEOUT_MS, Math.max(1, Math.floor(timeoutMs / 2)));

  return {
    mode,
    probe: {
      // The reason: SDK of stdio auto/pin will start first disposable sibling; If used SDK 60s the value,
      // Orvlet The total connection overtime may be terminated and probe Remaining and not giving legacy initialize The budget.
      timeoutMs: probeTimeoutMs,
    },
  };
}

export function createOAuthAuthorizationStatus(
  context: McpOAuthAuthorizationContext,
): NonNullable<McpServerStatus["authorization"]> {
  return {
    type: "oauth_authorization_code",
    authorizationUrl: context.authorizationUrl,
    startedAt: new Date().toISOString(),
  };
}

export function createBoundedTextBuffer(maxChars: number): {
  append(text: string): void;
  read(): string;
} {
  let value = "";
  return {
    append(text: string) {
      if (!text) return;
      value = `${value}${text}`;
      if (value.length > maxChars) {
        value = value.slice(-maxChars);
      }
    },
    read() {
      return value;
    },
  };
}

export function sanitizeMcpStdioStderr(text: string): string {
  const sensitiveKey = String.raw`(?:api[_-]?key|access[_-]?key|secret(?:[_-]?key)?|private[_-]?key|token|password|passwd|pass|mysql_pass|mysql_password)`;
  let result = text.replace(/(bearer\s+)[^\s"']+/gi, "$1[Redacted]");
  result = result.replace(
    /(\bauthorization\b\s*[:=]\s*)(bearer\s+)?[^\r\n]+/gi,
    (_match, prefix: string, bearer: string | undefined) =>
      `${prefix}${bearer ? "Bearer " : ""}[Redacted]`,
  );
  result = result.replace(new RegExp(`([?&]${sensitiveKey}=)[^&\\s]+`, "gi"), "$1[Redacted]");
  result = result.replace(
    new RegExp(`(["']${sensitiveKey}["']\\s*:\\s*)(["'])(?:(?!\\2).)*\\2`, "gi"),
    "$1$2[Redacted]$2",
  );
  result = result.replace(
    new RegExp(`(\\b${sensitiveKey}\\b\\s*[:=]\\s*)(["']?)[^\\s"',;)}]+`, "gi"),
    "$1$2[Redacted]",
  );
  return result.replace(/([a-z][a-z0-9+.-]*:\/\/)[^:\s/@]+:[^@\s/]+@/gi, "$1[Redacted]@");
}

export function getStdioTransportPid(transport?: McpTransport): number | undefined {
  if (!(transport instanceof StdioClientTransport)) return undefined;
  const pid = transport.pid;
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

export function getStdioTransportExitInfo(transport?: McpTransport):
  | {
      exitCode: number | null;
      signal: NodeJS.Signals | null;
    }
  | undefined {
  return transport instanceof ProcessTreeStdioClientTransport ? transport.processExit : undefined;
}

export function isStdioTransportProcessAlive(transport?: McpTransport): boolean {
  return transport instanceof ProcessTreeStdioClientTransport && transport.processAlive;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A JSON-RPC error response from the server (numeric code) indicates that the request got through; the connection is alive.
// SDK local errors (SdkError, string code: REQUEST_TIMEOUT / CONNECTION_CLOSED / NOT_CONNECTED
// / SEND_FAILED)Represented by transport has been interrupted. code Type of judgment instanceof in multiple SDK In case of failure.
export function isPeerAnsweredError(error: unknown): boolean {
  if (error instanceof ProtocolError) return true;
  return isRecord(error) && typeof error.code === "number";
}

/** The `roots/list` entry for a workspace folder (specs/mcp-resources.md). */
export function mcpWorkspaceRoot(folder: string): { uri: string; name: string } {
  const absolute = resolve(folder);
  return { uri: pathToFileURL(absolute).href, name: basename(absolute) || absolute };
}

export function optionalString(value: unknown, max = 4096): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;
}

export function normalizeResourceDescriptors(serverName: string, values: unknown): McpResourceDescriptor[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap((value): McpResourceDescriptor[] => {
    if (!value || typeof value !== "object") return [];
    const record = value as Record<string, unknown>;
    const uri = optionalString(record.uri);
    if (!uri) return [];
    const name = optionalString(record.name, 512);
    const title = optionalString(record.title, 512);
    const description = optionalString(record.description);
    const mimeType = optionalString(record.mimeType, 256);
    return [
      {
        serverName,
        uri,
        ...(name ? { name } : {}),
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(mimeType ? { mimeType } : {}),
        ...(typeof record.size === "number" && Number.isFinite(record.size) ? { size: record.size } : {}),
      },
    ];
  });
}

export function normalizeResourceTemplateDescriptors(
  serverName: string,
  values: unknown,
): McpResourceTemplateDescriptor[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap((value): McpResourceTemplateDescriptor[] => {
    if (!value || typeof value !== "object") return [];
    const record = value as Record<string, unknown>;
    const uriTemplate = optionalString(record.uriTemplate);
    if (!uriTemplate) return [];
    const name = optionalString(record.name, 512);
    const title = optionalString(record.title, 512);
    const description = optionalString(record.description);
    const mimeType = optionalString(record.mimeType, 256);
    return [
      {
        serverName,
        uriTemplate,
        ...(name ? { name } : {}),
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(mimeType ? { mimeType } : {}),
      },
    ];
  });
}
