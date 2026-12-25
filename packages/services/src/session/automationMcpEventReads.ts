// Wire formats for the Events extension and the original local automation servers.
import { MCP_EVENTS_SUBSCRIPTION_META } from "@orvlet/shared/mcp-events-publisher";
import { z } from "zod";

export class McpEventsClientError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "McpEventsClientError";
  }
}

const cursor = z.string().min(1).max(4096);
const legacyEvent = z.looseObject({
  id: z.string().min(1).max(256), name: z.string().min(1).max(256), payload: z.unknown(),
  timestamp: z.string().max(128).optional(),
});
const occurrence = z.object({
  eventId: z.string().min(1).max(512), name: z.string().min(1).max(256), data: z.unknown(),
  timestamp: z.iso.datetime({ offset: true }), cursor,
});
function eventRecord({ eventId, name, data, timestamp }: z.infer<typeof occurrence>): McpPolledEvent {
  return { id: eventId, name, payload: data, timestamp };
}

const complete = { resultType: z.literal("complete").optional() };
export const pollEventsResultSchema = z.union([
  z.object({
    ...complete, events: z.array(occurrence).max(500), cursor, truncated: z.boolean(), hasMore: z.boolean(),
  }).transform((page) => ({
    events: page.events.map(eventRecord), nextCursor: page.cursor, truncated: page.truncated, hasMore: page.hasMore,
  })),
  z.object({
    ...complete, events: z.array(legacyEvent).max(500), nextCursor: z.string().max(4096).nullable(),
    hasMore: z.boolean().default(false),
  }).transform(({ events, nextCursor, hasMore }) => ({ events, nextCursor: nextCursor || null, hasMore })),
]);

export type McpPolledEvent = z.infer<typeof legacyEvent>;
export interface McpPollEventsResult {
  readonly events: readonly McpPolledEvent[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly truncated?: boolean;
}
export interface McpPollEventsInput {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly cursor?: string | null;
  readonly maxEvents?: number;
}
export interface McpStreamEventsInput extends McpPollEventsInput {
  readonly signal?: AbortSignal;
  readonly onEvent: (event: McpPolledEvent) => void;
}
export interface McpStreamEventsResult {
  readonly cursor: string | null;
  readonly received: number;
  readonly truncated?: boolean;
}

export function eventLimit({ maxEvents = 100 }: McpPollEventsInput): number {
  if (!Number.isFinite(maxEvents)) throw new McpEventsClientError("Invalid MCP Events count.");
  return Math.max(1, Math.min(500, Math.trunc(maxEvents)));
}

export const streamId = "events-stream";
const subscription = z.object({ [MCP_EVENTS_SUBSCRIPTION_META]: z.literal(streamId) });
const rpc = { jsonrpc: z.literal("2.0") };
const failure = z.object({ code: z.int() });
const frameSchema = z.union([
  z.strictObject({ ...rpc, method: z.literal("notifications/events/active"),
    params: z.object({ cursor, truncated: z.boolean(), _meta: subscription }) }),
  z.strictObject({ ...rpc, method: z.literal("notifications/events/heartbeat"),
    params: z.object({ cursor, _meta: subscription }) }),
  z.strictObject({ ...rpc, method: z.literal("notifications/events/event"),
    params: occurrence.extend({ _meta: subscription }) }),
  z.strictObject({ ...rpc, method: z.literal("notifications/events/terminated"),
    params: z.object({ error: failure, _meta: subscription }) }),
  z.strictObject({ ...rpc, id: z.literal(streamId), result: z.object({ resultType: z.literal("complete"), _meta: subscription }) }),
  z.strictObject({ ...rpc, id: z.literal(streamId), error: failure }),
  z.strictObject({ cursor: cursor.optional(), event: legacyEvent.optional() })
    .refine((frame) => frame.event !== undefined || frame.cursor !== undefined),
]);

function decodeFrame(data: string) {
  try {
    return frameSchema.parse(JSON.parse(data));
  } catch {
    throw new McpEventsClientError("Invalid MCP Events stream frame.");
  }
}

// The transport bounds the whole response, including unterminated frames. Always cancel
// the socket when the caller reaches its limit, aborts or rejects an event.
async function* frames(body: NonNullable<Response["body"]>, signal: AbortSignal) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      buffer += decoder.decode(value, { stream: !done });
      const blocks = buffer.split(/\r?\n\r?\n/u);
      buffer = blocks.pop()!;
      for (const block of blocks) {
        const data = block.split(/\r?\n/u).filter((line) => line.startsWith("data:")).map((line) => line.slice(5));
        if (data.length > 0) yield decodeFrame(data.join("\n"));
      }
      if (done) {
        if (buffer.trim()) throw new McpEventsClientError("Incomplete MCP Events stream frame.");
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function readEventStream(
  response: Response, input: McpStreamEventsInput, limit: number, signal: AbortSignal, onActivity: () => void,
): Promise<McpStreamEventsResult> {
  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType === "application/json") {
    const frame = decodeFrame(await response.text());
    if ("error" in frame) throw new McpEventsClientError("MCP Events request failed.", frame.error.code);
    throw new McpEventsClientError("Expected an MCP Events stream.");
  }
  if (!response.body || contentType !== "text/event-stream") {
    await response.body?.cancel();
    throw new McpEventsClientError("Expected an MCP Events stream.");
  }
  let received = 0;
  let lastCursor = input.cursor ?? null;
  let truncated: boolean | undefined;
  let legacy = false;
  const result = () => ({ received, cursor: lastCursor, ...(truncated === undefined ? {} : { truncated }) });
  for await (const frame of frames(response.body, signal)) {
    signal.throwIfAborted();
    onActivity();
    let event: McpPolledEvent | undefined;
    if ("jsonrpc" in frame) {
      if (legacy) throw new McpEventsClientError("Mixed MCP Events stream formats.");
      if ("error" in frame) throw new McpEventsClientError("MCP Events request failed.", frame.error.code);
      if ("result" in frame) return result();
      if (frame.method === "notifications/events/terminated")
        throw new McpEventsClientError("MCP Events stream terminated.", frame.params.error.code);
      if (frame.method === "notifications/events/active") truncated = truncated || frame.params.truncated;
      if (truncated === undefined) throw new McpEventsClientError("MCP Events stream is not active.");
      lastCursor = frame.params.cursor;
      if (frame.method === "notifications/events/event") event = eventRecord(frame.params);
    } else {
      if (truncated !== undefined) throw new McpEventsClientError("Mixed MCP Events stream formats.");
      legacy = true;
      lastCursor = frame.cursor ?? lastCursor;
      event = frame.event;
    }
    if (event) {
      if (event.name !== input.name) throw new McpEventsClientError("Unexpected MCP event name.");
      input.onEvent(event);
      signal.throwIfAborted();
      if (++received >= limit) return result();
    }
  }
  if (truncated !== undefined) throw new McpEventsClientError("Incomplete MCP Events stream.");
  return result();
}
