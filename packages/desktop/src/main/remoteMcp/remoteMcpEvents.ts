import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  MCP_EVENTS_SUBSCRIPTION_META,
  MCP_EVENTS_VERSION,
  MilestoneRequestError,
  milestoneDescriptors,
  milestoneNameSchema,
  milestonePollSchema,
  milestoneStreamSchema,
  milestoneSubscribeSchema,
  milestoneUnsubscribeSchema,
  type McpEventsPublisher,
  type MilestoneFilter,
  type MilestoneGrant,
} from "@orvlet/shared/mcp-events-publisher";

const requestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});
const versionMeta = "io.modelcontextprotocol/protocolVersion";
const maxStreams = 32;
export const MCP_WEBHOOK_APPROVAL_PATH = "/mcp/webhook-approval";

function rpcParams<T>(schema: z.ZodType<T>, params: unknown): T {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw new MilestoneRequestError(-32602, "Invalid MCP Events parameters.");
  return parsed.data;
}

const discoveryParams = z.strictObject({ _meta: z.unknown().optional() });

function scopedParams<T extends { arguments?: MilestoneFilter }>(schema: z.ZodType<T>, params: unknown, grant: MilestoneGrant): T {
  const read = rpcParams(schema, params);
  const key = read.arguments?.workspaceKey;
  if (key && grant.workspaces.length > 0 && !grant.workspaces.includes(key)) {
    throw new MilestoneRequestError(-32024, "This grant does not include the requested workspace.");
  }
  return read;
}

export function createRemoteMcpEventsHandler() {
  let streams = 0;
  return async (inputs: {
    request: IncomingMessage;
    response: ServerResponse;
    message: unknown;
    version: string;
    publisher: McpEventsPublisher | null;
    grant: MilestoneGrant;
    signal: AbortSignal;
    securityHeaders: Record<string, string>;
    sendJson(status: number, value: unknown): void;
  }): Promise<boolean> => {
    const { request, response, publisher, grant, signal, sendJson } = inputs;
    const rawMethod = (inputs.message as { method?: unknown } | null)?.method;
    if (typeof rawMethod !== "string" || !rawMethod.startsWith("events/")) return false;
    const parsed = requestSchema.safeParse(inputs.message);
    if (!parsed.success) {
      sendJson(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid MCP Events request." } });
      return true;
    }
    const { method, params = {}, id } = parsed.data;
    const finish = (result: object) => sendJson(200, { jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });
    try {
      signal.throwIfAborted();
      if (!publisher) throw new MilestoneRequestError(-32601, "MCP Events is unavailable.");
      const named = method !== "events/list";
      if (request.headers["mcp-method"] !== method || request.headers["mcp-name"] !== (named ? params.name : undefined)) {
        throw new MilestoneRequestError(-32020, "The MCP method or event name header does not match this request.");
      }
      const meta = params._meta as Record<string, unknown> | undefined;
      if (request.headers["mcp-protocol-version"] !== MCP_EVENTS_VERSION || meta?.[versionMeta] !== MCP_EVENTS_VERSION) {
        throw new MilestoneRequestError(-32021, "MCP Events requires MCP protocol version 2026-07-28.");
      }
      if (named && !milestoneNameSchema.safeParse(params.name).success && typeof params.name === "string") {
        throw new MilestoneRequestError(-32023, "Unknown milestone name.", { kind: "event" });
      }
      switch (method) {
        case "events/list":
          rpcParams(discoveryParams, params);
          finish({ events: milestoneDescriptors });
          break;
        case "events/poll": {
          const { startCursor: _start, ...page } = await publisher.source.poll(scopedParams(milestonePollSchema, params, grant), grant.workspaces, signal);
          signal.throwIfAborted();
          finish({ ...page, nextPollMs: 3000 });
          break;
        }
        case "events/stream": {
          const read = scopedParams(milestoneStreamSchema, params, grant);
          if (!request.headers.accept?.split(",").some((type) => type.trim().split(";")[0] === "text/event-stream")) {
            throw new MilestoneRequestError(-32602, "Accept text/event-stream to open an Events stream.");
          }
          if (streams >= maxStreams) throw new MilestoneRequestError(-32025, "Too many open Event streams.", { limit: "streams", max: maxStreams });
          streams += 1;
          try {
            await streamEvents(response, publisher, read, grant, signal, id, inputs.securityHeaders);
          } finally {
            streams -= 1;
          }
          break;
        }
        case "events/subscribe": {
          const result = await publisher.webhooks.subscribe(scopedParams(milestoneSubscribeSchema, params, grant), grant, signal);
          if (result.kind === "approval") {
            signal.throwIfAborted();
            throw new MilestoneRequestError(-32024, "The owner must approve this webhook destination.", {
              approvalUrl: `${MCP_WEBHOOK_APPROVAL_PATH}?request_id=${result.requestId}`,
            });
          }
          if (signal.aborted) {
            result.discard();
            signal.throwIfAborted();
          }
          response.once("finish", result.start);
          response.once("close", result.discard);
          finish({ id: result.id, refreshBefore: result.refreshBefore, cursor: result.cursor, truncated: result.truncated });
          break;
        }
        case "events/unsubscribe":
          publisher.webhooks.unsubscribe(scopedParams(milestoneUnsubscribeSchema, params, grant), grant);
          finish({});
          break;
        default:
          throw new MilestoneRequestError(-32601, "Unknown MCP Events method.");
      }
    } catch (error) {
      if (response.destroyed || response.headersSent) return true;
      const failure = error instanceof MilestoneRequestError ? error : signal.aborted
        ? new MilestoneRequestError(-32024, "This MCP client's access ended.")
        : new MilestoneRequestError(-32603, "The milestone owner could not complete the request.");
      const badHeader = failure.code === -32020 || failure.code === -32021;
      sendJson(badHeader ? 400 : 200, {
        jsonrpc: "2.0", id, error: { code: failure.code, message: failure.message, ...(failure.data ? { data: failure.data } : {}) },
      });
    }
    return true;
  };
}

function frame(message: object): string {
  return `data: ${JSON.stringify(message)}\n\n`;
}

async function streamEvents(
  response: ServerResponse,
  publisher: McpEventsPublisher,
  read: z.infer<typeof milestoneStreamSchema>,
  grant: MilestoneGrant,
  signal: AbortSignal,
  id: string | number,
  securityHeaders: Record<string, string>,
): Promise<void> {
  const owner = new AbortController();
  const live = AbortSignal.any([signal, owner.signal]);
  const heartbeatMs = Math.max(1000, Math.min(30_000, read.heartbeatMs ?? 30_000));
  const meta = { [MCP_EVENTS_SUBSCRIPTION_META]: id };
  const notification = (kind: string, params: object) =>
    frame({ jsonrpc: "2.0", method: `notifications/events/${kind}`, params: { ...params, _meta: meta } });
  let cursor: string | null = null;
  let lastWrite = 0;
  const write = async (kind: string, params: object) => {
    live.throwIfAborted();
    lastWrite = Date.now();
    if (!response.write(notification(kind, params))) await once(response, "drain", { signal: live });
  };
  const timer = setInterval(() => {
    if (cursor === null || live.aborted || response.destroyed || response.writableNeedDrain || Date.now() - lastWrite < heartbeatMs) return;
    lastWrite = Date.now();
    response.write(notification("heartbeat", { cursor }));
  }, heartbeatMs);
  timer.unref();
  try {
    for await (const page of publisher.source.follow(read, grant.workspaces, live, () => owner.abort())) {
      live.throwIfAborted();
      if (!response.headersSent) {
        response.writeHead(200, { ...securityHeaders, "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
      }
      if (cursor === null || page.truncated) {
        await write("active", { cursor: page.startCursor, truncated: page.truncated, heartbeatMs });
        cursor = page.startCursor;
      }
      for (const event of page.events) {
        await write("event", event);
        cursor = event.cursor;
      }
      cursor = page.cursor;
    }
    if (!response.headersSent) throw new MilestoneRequestError(-32603, "The milestone owner is unavailable.");
  } catch (error) {
    if (!response.headersSent) throw error;
  } finally {
    clearInterval(timer);
    if (response.headersSent && !response.destroyed) {
      if (response.writableNeedDrain) response.destroy();
      else {
        const error = signal.aborted
          ? { code: -32024, message: "This MCP client's access ended." }
          : { code: -32603, message: "The milestone owner is unavailable." };
        response.end(notification("terminated", { error }) + frame({ jsonrpc: "2.0", id, result: { resultType: "complete", _meta: meta } }));
      }
    }
  }
}
