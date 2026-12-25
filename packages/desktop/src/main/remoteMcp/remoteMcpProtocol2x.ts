import { MCP_EVENTS_EXTENSION, MCP_EVENTS_VERSION } from "@orvlet/shared/mcp-events-publisher";
import { z } from "zod";

export const REMOTE_MCP_PROTOCOL_VERSIONS = [
  MCP_EVENTS_VERSION,
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;
export const REMOTE_MCP_LEGACY_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;
export const REMOTE_MCP_SERVER_NAME = "orvlet-remote";
export const REMOTE_MCP_LIST_TTL_MS = 30_000;
const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";

export type JsonRpcId = string | number | null;
export type RemoteMcpRpcAnswer =
  | { kind: "response"; body: Record<string, unknown>; httpStatus?: number }
  | { kind: "accepted" };

export const remoteMcpJsonRpcRequestSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string().max(200), z.number().int()]).optional(),
    method: z.string().min(1).max(200),
    params: z.unknown().optional(),
  })
  .strict();

export function remoteMcpRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  options?: { data?: Record<string, unknown>; httpStatus?: number },
): RemoteMcpRpcAnswer {
  return {
    kind: "response",
    ...(options?.httpStatus !== undefined ? { httpStatus: options.httpStatus } : {}),
    body: {
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(options?.data ? { data: options.data } : {}) },
    },
  };
}

export function remoteMcpRpcResult(
  id: JsonRpcId,
  result: Record<string, unknown>,
  modern = false,
): RemoteMcpRpcAnswer {
  return {
    kind: "response",
    body: {
      jsonrpc: "2.0",
      id,
      result: modern ? { resultType: "complete", ...result } : result,
    },
  };
}

export function remoteMcpToolText(value: unknown, isError = false): Record<string, unknown> {
  return isError
    ? { content: [{ type: "text", text: String(value) }], isError: true }
    : { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value };
}

/** Picks the protocol version for legacy `initialize`: the requested one when supported, else the newest legacy revision. */
export function negotiateRemoteMcpVersion(requested: unknown): string {
  return typeof requested === "string" &&
    (REMOTE_MCP_LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : REMOTE_MCP_LEGACY_PROTOCOL_VERSIONS[0];
}

export interface RemoteMcp2xHeaders {
  protocolVersion?: string;
  mcpMethod?: string;
  mcpName?: string;
}

export type RemoteMcp2xEnvelopeCheck =
  | { ok: true; isModern: boolean; paramsRecord?: Record<string, unknown> }
  | {
      ok: false;
      code: number;
      message: string;
      data?: Record<string, unknown>;
      httpStatus?: number;
    };

/** Validates MCP 2026-07-28 per-request `_meta` protocolVersion and `Mcp-Method`/`Mcp-Name` headers. */
export function checkRemoteMcp2xEnvelope(
  method: string,
  params: unknown,
  headers?: RemoteMcp2xHeaders,
): RemoteMcp2xEnvelopeCheck {
  const paramsRecord =
    params !== undefined && typeof params === "object" && params !== null && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : undefined;
  const metaRecord =
    paramsRecord?._meta !== undefined &&
    typeof paramsRecord._meta === "object" &&
    paramsRecord._meta !== null &&
    !Array.isArray(paramsRecord._meta)
      ? (paramsRecord._meta as Record<string, unknown>)
      : undefined;
  const metaVersion =
    typeof metaRecord?.[PROTOCOL_VERSION_META_KEY] === "string"
      ? (metaRecord[PROTOCOL_VERSION_META_KEY] as string)
      : undefined;
  const headerVersion = headers?.protocolVersion;
  const isModern =
    method === "server/discover" ||
    metaVersion !== undefined ||
    headerVersion === MCP_EVENTS_VERSION;

  if (!isModern) return { ok: true, isModern: false, paramsRecord };
  if (metaVersion !== undefined && metaVersion !== MCP_EVENTS_VERSION) {
    return {
      ok: false,
      code: -32022,
      message: `Unsupported MCP protocol version: ${metaVersion}`,
      data: { supportedVersions: [...REMOTE_MCP_PROTOCOL_VERSIONS] },
    };
  }
  if (headerVersion !== undefined && metaVersion !== undefined && headerVersion !== metaVersion) {
    return {
      ok: false,
      code: -32021,
      message: "MCP-Protocol-Version header does not match params._meta protocolVersion.",
      httpStatus: 400,
    };
  }
  if (method === "server/discover" && headerVersion !== undefined && headerVersion !== MCP_EVENTS_VERSION) {
    return {
      ok: false,
      code: -32021,
      message: `server/discover requires MCP protocol version ${MCP_EVENTS_VERSION}.`,
      httpStatus: 400,
    };
  }
  if (headers?.mcpMethod !== undefined && headers.mcpMethod !== method) {
    return {
      ok: false,
      code: -32020,
      message: "The Mcp-Method header does not match this request.",
      httpStatus: 400,
    };
  }
  const expectedMcpName =
    method === "tools/call" && typeof paramsRecord?.name === "string" ? paramsRecord.name : undefined;
  if (headers?.mcpName !== undefined && headers.mcpName !== expectedMcpName) {
    return {
      ok: false,
      code: -32020,
      message: "The Mcp-Name header does not match this request.",
      httpStatus: 400,
    };
  }
  return { ok: true, isModern: true, paramsRecord };
}

export function buildRemoteMcpDiscoverResult(input: {
  version: string;
  instructions: string;
  eventsEnabled?: boolean;
}): Record<string, unknown> {
  return {
    ttlMs: REMOTE_MCP_LIST_TTL_MS,
    cacheScope: "private",
    supportedVersions: [...REMOTE_MCP_PROTOCOL_VERSIONS],
    capabilities: {
      tools: { listChanged: false },
      ...(input.eventsEnabled ? { extensions: { [MCP_EVENTS_EXTENSION]: {} } } : {}),
    },
    instructions: input.instructions,
    _meta: {
      "io.modelcontextprotocol/serverInfo": {
        name: REMOTE_MCP_SERVER_NAME,
        version: input.version,
      },
    },
  };
}
