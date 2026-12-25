import { randomUUID } from "node:crypto";
import {
  orvletMcpAppCallResultParamsSchema,
  orvletMcpAppCallToolParamsSchema,
  orvletMcpAppReadResourceParamsSchema,
  orvletMcpAppResourceMetaSchema,
  type OrvletMcpAppCallResult,
  type OrvletMcpAppCallStarted,
  type OrvletMcpAppCallToolResult,
  type OrvletMcpAppReadResourceResult,
} from "@orvlet/shared";
import {
  ProtocolRequestError,
  parseParams,
  requireSession,
  type OrvletProtocolAgentServerContext,
} from "../server-types.js";

/** MCP Apps host → CLI operations (specs/mcp-apps.md). */

const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_TRACKED_CALLS = 64;
const CALL_RESULT_TTL_MS = 20 * 60_000;

interface TrackedCall {
  sessionId: string;
  startedAt: number;
  result?: OrvletMcpAppCallToolResult;
}

/**
 * App tool calls in flight. A call waits for the user's approval, so it never holds a protocol
 * request open: `callTool` starts it and answers with an id, `callResult` reports it.
 */
const trackedCalls = new Map<string, TrackedCall>();

function pruneTrackedCalls(now: number) {
  for (const [callId, call] of trackedCalls) {
    if (now - call.startedAt > CALL_RESULT_TTL_MS) trackedCalls.delete(callId);
  }
  while (trackedCalls.size >= MAX_TRACKED_CALLS) {
    const oldest = trackedCalls.keys().next().value;
    if (oldest === undefined) break;
    trackedCalls.delete(oldest);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function runtimeShutdownSignal(runtime: unknown): AbortSignal | undefined {
  if (!isRecord(runtime)) return undefined;
  return runtime.shutdownSignal instanceof AbortSignal ? runtime.shutdownSignal : undefined;
}

function isRuntimeShuttingDown(runtime: unknown): boolean {
  if (!isRecord(runtime)) return false;
  return runtime.shuttingDown === true || runtimeShutdownSignal(runtime)?.aborted === true;
}

export async function readMcpAppResource(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletMcpAppReadResourceResult> {
  const params = parseParams(orvletMcpAppReadResourceParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, { operation: "mcpApp.readResource" });
  if (isRuntimeShuttingDown(record.app.runtime)) {
    throw new ProtocolRequestError(-32602, "This session is shutting down.");
  }
  if (params.externalAppId !== undefined) {
    // No native fallback or prepareMcpAppServers for stale external results.
    const owner = record.app.externalAgent?.mcpApps;
    if (!owner) throw new ProtocolRequestError(-32602, "This external app is no longer connected.");
    const resource = await owner.readResource({
      externalAppId: params.externalAppId, serverName: params.serverName, uri: params.uri,
    });
    if (record.app.externalAgent?.mcpApps !== owner || isRuntimeShuttingDown(record.app.runtime)) {
      throw new ProtocolRequestError(-32602, "This external app has closed.");
    }
    return resource;
  }
  if (!record.app.readMcpAppResource) {
    throw new ProtocolRequestError(-32601, "MCP Apps are not supported by this agent");
  }
  // A task restored after a relaunch may still be connecting its servers (Reopen app, row 1621).
  await record.app.runtime.prepareMcpAppServers();
  if (isRuntimeShuttingDown(record.app.runtime)) {
    throw new ProtocolRequestError(-32602, "This session is shutting down.");
  }
  const { contents } = await record.app.readMcpAppResource(params.serverName, params.uri);
  if (isRuntimeShuttingDown(record.app.runtime)) {
    throw new ProtocolRequestError(-32602, "This session is shutting down.");
  }
  return mcpAppResourceFromContents(params.uri, contents);
}

/**
 * The HTML and `_meta.ui` of an MCP App resource read with `resources/read`: the MIME type must be
 * `text/html;profile=mcp-app` and the body at most 2 MiB. Shared by apps in chat and the Apps page.
 */
export function mcpAppResourceFromContents(
  uri: string,
  contents: ReadonlyArray<{ uri: string; mimeType?: string; text?: string; blob?: string; _meta?: Record<string, unknown> }>,
): OrvletMcpAppReadResourceResult {
  const item = contents.find((content) => content.uri === uri) ?? contents[0];
  if (!item || item.mimeType !== MCP_APP_MIME_TYPE) {
    throw new ProtocolRequestError(-32602, "The resource is not an MCP App");
  }
  let html: string;
  if (typeof item.text === "string") html = item.text;
  else if (typeof item.blob === "string") html = Buffer.from(item.blob, "base64").toString("utf8");
  else throw new ProtocolRequestError(-32602, "The MCP App resource has no content");
  if (Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) {
    throw new ProtocolRequestError(-32602, "The MCP App is larger than 2 MiB");
  }
  const rawMeta = isRecord(item._meta) && isRecord(item._meta.ui) ? item._meta.ui : {};
  const meta = orvletMcpAppResourceMetaSchema.safeParse(rawMeta);
  return {
    uri,
    mimeType: MCP_APP_MIME_TYPE,
    html,
    meta: meta.success ? meta.data : {},
  };
}

export async function callMcpAppTool(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletMcpAppCallStarted> {
  const params = parseParams(orvletMcpAppCallToolParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, { operation: "mcpApp.callTool" });
  if (isRuntimeShuttingDown(record.app.runtime)) {
    throw new ProtocolRequestError(-32602, "This session is shutting down.");
  }
  const externalAppId = params.externalAppId;
  const owner = externalAppId === undefined ? undefined : record.app.externalAgent?.mcpApps;
  if (externalAppId !== undefined && !owner) throw new ProtocolRequestError(-32602, "This external app is no longer connected.");
  const now = Date.now();
  pruneTrackedCalls(now);
  const callId = `mcpapp_${randomUUID()}`;
  const tracked: TrackedCall = { sessionId: params.sessionId, startedAt: now };
  trackedCalls.set(callId, tracked);
  const input = { serverName: params.serverName, toolName: params.toolName, arguments: params.arguments };
  const shutdownSignal = runtimeShutdownSignal(record.app.runtime);
  const operation = owner && externalAppId !== undefined
    ? owner.callTool({ ...input, externalAppId }, (lifetime) => {
      if (record.app.externalAgent?.mcpApps !== owner || isRuntimeShuttingDown(record.app.runtime)) {
        return Promise.resolve(false);
      }
      const signals = [lifetime, AbortSignal.timeout(10 * 60_000)];
      if (shutdownSignal) signals.push(shutdownSignal);
      return record.app.runtime.approveExternalAppAction({
        ...input, owner, signal: AbortSignal.any(signals),
      });
    })
    : record.app.runtime.executeMcpAppToolCall({ ...input, toolCallId: callId });
  void operation.then(
      (result) => {
        tracked.result = {
          content: result.content,
          ...(result.structuredContent !== undefined
            ? { structuredContent: result.structuredContent }
            : {}),
          ...(result.isError ? { isError: true } : {}),
        };
      },
      (error: unknown) => {
        tracked.result = {
          content: [
            { type: "text", text: owner ? "The external app tool call failed." : error instanceof Error ? error.message : "The tool call failed" },
          ],
          isError: true,
        };
      },
    );
  return { callId };
}

export function readMcpAppCallResult(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): OrvletMcpAppCallResult {
  const params = parseParams(orvletMcpAppCallResultParamsSchema, rawParams);
  const tracked = trackedCalls.get(params.callId);
  if (!tracked || tracked.sessionId !== params.sessionId) return { status: "unknown" };
  if (!tracked.result) return { status: "pending" };
  trackedCalls.delete(params.callId);
  return { status: "done", result: tracked.result };
}
