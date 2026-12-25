// Current MCP Events over loopback Streamable HTTP; the scheduler owns subscription lifecycle.
import type { Client } from "@modelcontextprotocol/client";
import { isLoopbackMcpServerUrl } from "@orvlet/shared";
import { MCP_EVENTS_EXTENSION, MCP_EVENTS_VERSION } from "@orvlet/shared/mcp-events-publisher";
import { z } from "zod";
import {
  McpEventsClientError, eventLimit, pollEventsResultSchema, readEventStream, streamId,
  type McpPollEventsInput, type McpPollEventsResult, type McpStreamEventsInput, type McpStreamEventsResult,
} from "#src/session/automationMcpEventReads.js";
import { mcpEventDescriptorSchema, type McpEventDescriptor } from "#src/session/automationMcpEventSchemas.js";

export { McpEventsClientError };
export type {
  McpPolledEvent, McpPollEventsInput, McpPollEventsResult, McpStreamEventsInput, McpStreamEventsResult,
} from "#src/session/automationMcpEventReads.js";

export const MCP_EVENTS_PROTOCOL_VERSION = MCP_EVENTS_VERSION;
const LIST_MAX_PAGES = 20;
const CALL_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const W3C_TRACEPARENT_PATTERN = /^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}$/u;
const X_MCP_HEADER_KEY_PATTERN = /^x-mcp-[a-z0-9-]+$/i;
// eslint-disable-next-line no-control-regex
const HEADER_CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f\u0100-\uffff]/;
const complete = { resultType: z.literal("complete").optional() };
const listResult = z.looseObject({ ...complete, events: z.array(mcpEventDescriptorSchema), nextCursor: z.string().min(1).max(4096).optional() });
const subscriptionResult = z.looseObject({
  ...complete,
  id: z.string().min(1).max(256),
  refreshBefore: z.iso.datetime({ offset: true }).nullable(),
  cursor: z.string().max(4096).nullable(),
  truncated: z.boolean(),
});
const namedRequest = z.object({ params: z.object({ name: z.string().regex(/^[A-Za-z0-9._:/-]{1,200}$/u) }) });

function eventName(request: unknown): string {
  const parsed = namedRequest.safeParse(request);
  if (!parsed.success) throw new McpEventsClientError("Invalid MCP event name header.", -32020);
  return parsed.data.params.name;
}

/** Validates SEP-414 traceparent and strict x-mcp-header propagation headers. */
export function validateMcpClientHeaders(options: {
  readonly traceparent?: string;
  readonly mcpHeaders?: Readonly<Record<string, string>>;
}): Record<string, string> {
  const validated: Record<string, string> = {};
  if (options.traceparent !== undefined) {
    if (typeof options.traceparent !== "string" || !W3C_TRACEPARENT_PATTERN.test(options.traceparent)) {
      throw new McpEventsClientError("Invalid W3C traceparent header.", -32020);
    }
    validated.traceparent = options.traceparent;
  }
  if (options.mcpHeaders) {
    for (const [key, value] of Object.entries(options.mcpHeaders)) {
      if (!X_MCP_HEADER_KEY_PATTERN.test(key) || Object.hasOwn(validated, key.toLowerCase()) ||
          typeof value !== "string" || HEADER_CONTROL_CHAR_PATTERN.test(value) || value.length > 2048) {
        throw new McpEventsClientError("Invalid strict x-mcp-header entry.", -32020);
      }
      validated[key.toLowerCase()] = value;
    }
  }
  return validated;
}

export interface McpEventsSubscription {
  id: string;
  refreshBefore: number | null;
  cursor: string | null;
  truncated: boolean;
}
export interface McpEventsDelivery {
  name: string;
  arguments: Record<string, unknown>;
  deliveryUrl: string;
  secret: string;
}
export type McpEventsUnsubscription = Pick<McpEventsDelivery, "name" | "arguments" | "deliveryUrl">;
export interface McpEventsClient {
  listEvents(): Promise<McpEventDescriptor[]>;
  subscribe(input: McpEventsDelivery & { cursor?: string }): Promise<McpEventsSubscription>;
  unsubscribe(input: McpEventsUnsubscription): Promise<void>;
  /** SEP-3415 NAT-friendly cursor polling (`events/poll`). */
  pollEvents(input: McpPollEventsInput): Promise<McpPollEventsResult>;
  /** SEP-3415 long-lived SSE event stream (`events/stream`). */
  streamEvents(input: McpStreamEventsInput): Promise<McpStreamEventsResult>;
  close(): Promise<void>;
}

/** Bound bytes as they arrive without waiting for a request-scoped SSE stream to close. */
function limitedResponse(response: Response, signal: AbortSignal): Response {
  const reader = response.body?.getReader();
  if (!reader) return response;
  let bytes = 0;
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) { signal.removeEventListener("abort", abort); return controller.close(); }
        bytes += value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) {
          await reader.cancel();
          throw new McpEventsClientError("The MCP server's answer is larger than 1 MiB.");
        }
        controller.enqueue(value);
      } catch (error) { signal.removeEventListener("abort", abort); controller.error(error); }
    },
    cancel: (reason) => { signal.removeEventListener("abort", abort); return reader.cancel(reason); },
  }), { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function createMcpEventsClient(
  serverUrl: string,
  options: {
    fetch?: typeof fetch;
    traceparent?: string;
    mcpHeaders?: Readonly<Record<string, string>>;
  } = {},
): McpEventsClient {
  if (!isLoopbackMcpServerUrl(serverUrl)) throw new McpEventsClientError("Only MCP servers on this computer are supported.");
  const endpoint = new URL(serverUrl).href;
  const doFetch = options.fetch ?? fetch;
  const extraHeaders = validateMcpClientHeaders({ traceparent: options.traceparent, mcpHeaders: options.mcpHeaders });
  let connection: Promise<Client> | undefined;
  let sdk: Client | undefined;
  const lifetime = new AbortController();
  let legacyStream = false;

  async function connect(): Promise<Client> {
    lifetime.signal.throwIfAborted();
    if (connection) return connection;
    connection = (async () => {
      // The SDK is loaded on the first Events connection, not when the Host starts (specs/resident-memory.md, row 2842).
      const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
      const client = new Client({ name: "orvlet-automations", version: "1" }, {
        capabilities: {},
        versionNegotiation: { mode: { pin: MCP_EVENTS_PROTOCOL_VERSION }, probe: { timeoutMs: CALL_TIMEOUT_MS, maxRetries: 0 } },
        inputRequired: { autoFulfill: false },
      });
      sdk = client;
      const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
        onInsufficientScope: "throw",
        maxStepUpRetries: 0,
        reconnectionOptions: { maxRetries: 0, maxReconnectionDelay: 0, initialReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
        fetch: async (input, init) => {
          const request = new Request(input, init);
          for (const [k, v] of Object.entries(extraHeaders)) request.headers.set(k, v);
          if (request.url !== endpoint || request.method !== "POST")
            throw new McpEventsClientError("The MCP request must use POST at the configured local endpoint.");
          // The SDK only derives Mcp-Name for core methods. Mirror each named extension request
          // independently, including concurrent reads of different event names.
          const method = request.headers.get("mcp-method");
          if (method === "events/poll" || method === "events/subscribe" || method === "events/unsubscribe")
            request.headers.set("mcp-name", eventName(await request.clone().json()));
          const signal = AbortSignal.any([lifetime.signal, request.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]);
          const response = await doFetch(request, { redirect: "manual", signal });
          if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel();
            throw new McpEventsClientError("The MCP server redirected; redirects are not followed.");
          }
          return limitedResponse(response, signal);
        },
      });
      try {
        await client.connect(transport, { timeout: CALL_TIMEOUT_MS });
        // SDK negotiation validates core capabilities and strips extension fields. Read the
        // Events capability through its public custom-schema request API after negotiation.
        const discovery = await client.request({ method: "server/discover", params: {} }, z.looseObject({
          ...complete, supportedVersions: z.array(z.string()),
          capabilities: z.looseObject({
            events: z.record(z.string(), z.unknown()).optional(),
            extensions: z.record(z.string(), z.unknown()).optional(),
          }),
        }), { timeout: CALL_TIMEOUT_MS });
        const extension = discovery.capabilities.extensions?.[MCP_EVENTS_EXTENSION];
        const modern = z.record(z.string(), z.unknown()).safeParse(extension).success;
        if (!discovery.supportedVersions.includes(MCP_EVENTS_PROTOCOL_VERSION) || (!modern && !discovery.capabilities.events))
          throw new McpEventsClientError("The MCP server does not advertise Events support.");
        legacyStream = !modern;
        return client;
      } catch (error) {
        await client.close();
        connection = undefined;
        throw error;
      }
    })();
    return connection;
  }

  return {
    async listEvents() {
      const client = await connect();
      const events: McpEventDescriptor[] = [];
      const cursors = new Set<string>();
      const names = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < LIST_MAX_PAGES; page += 1) {
        const result = await client.request({ method: "events/list", params: cursor ? { cursor } : {} }, listResult, { timeout: CALL_TIMEOUT_MS });
        for (const event of result.events) {
          if (names.has(event.name)) throw new McpEventsClientError("The MCP server listed an event name more than once.");
          names.add(event.name);
          events.push(event);
        }
        cursor = result.nextCursor;
        if (!cursor) return events;
        if (cursors.has(cursor)) throw new McpEventsClientError("The MCP server repeated an event-list cursor.");
        cursors.add(cursor);
      }
      throw new McpEventsClientError("The MCP event list exceeds 20 pages.");
    },
    async subscribe(input) {
      const client = await connect();
      const result = await client.request({ method: "events/subscribe", params: {
        name: input.name, arguments: input.arguments,
        delivery: { mode: "webhook", url: input.deliveryUrl, secret: input.secret },
        ttlMs: null, cursor: input.cursor ?? null,
      } }, subscriptionResult, { timeout: CALL_TIMEOUT_MS });
      return { id: result.id, refreshBefore: result.refreshBefore === null ? null : Date.parse(result.refreshBefore), cursor: result.cursor || null, truncated: result.truncated };
    },
    async unsubscribe(input) {
      const client = await connect();
      await client.request({ method: "events/unsubscribe", params: {
        name: input.name, arguments: input.arguments, delivery: { mode: "webhook", url: input.deliveryUrl },
      } }, z.looseObject(complete), { timeout: CALL_TIMEOUT_MS });
    },
    async pollEvents(input) {
      const client = await connect();
      const maxEvents = eventLimit(input);
      const result = await client.request(
        {
          method: "events/poll",
          params: { name: input.name, arguments: input.arguments, cursor: input.cursor ?? null, maxEvents },
        },
        pollEventsResultSchema,
        { timeout: CALL_TIMEOUT_MS },
      );
      if (result.events.some((event) => event.name !== input.name) || result.events.length > maxEvents)
        throw new McpEventsClientError("Unexpected MCP event page.");
      return result;
    },
    async streamEvents(input) {
      lifetime.signal.throwIfAborted();
      const maxEvents = eventLimit(input);
      const name = eventName({ params: input });
      const selection = { name, arguments: input.arguments, cursor: input.cursor ?? null };
      const params = legacyStream ? { ...selection, maxEvents } : {
        ...selection, heartbeatMs: CALL_TIMEOUT_MS / 4,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_EVENTS_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      };
      const idle = new AbortController();
      const timer = setTimeout(() => idle.abort(new McpEventsClientError("The MCP Events stream timed out.")), CALL_TIMEOUT_MS);
      timer.unref();
      const signal = AbortSignal.any([lifetime.signal, idle.signal, ...(input.signal ? [input.signal] : [])]);
      try {
        signal.throwIfAborted();
        const response = await doFetch(endpoint, {
          method: "POST", redirect: "manual", signal,
          headers: {
            "content-type": "application/json", accept: "text/event-stream",
            "mcp-protocol-version": MCP_EVENTS_PROTOCOL_VERSION, "mcp-method": "events/stream", "mcp-name": name,
            ...extraHeaders,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: streamId, method: "events/stream", params }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new McpEventsClientError(`MCP events/stream failed with HTTP ${response.status}.`, response.status);
        }
        return await readEventStream(limitedResponse(response, signal), input, maxEvents, signal, () => timer.refresh());
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      lifetime.abort(new McpEventsClientError("The MCP Events client is closed."));
      await sdk?.close();
    },
  };
}
