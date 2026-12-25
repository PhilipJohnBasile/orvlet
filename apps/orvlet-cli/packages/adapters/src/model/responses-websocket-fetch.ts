// Responses WebSocket transport (specs/openai-responses-websocket.md). With the provider's
// Responses transport set to WebSocket, every `POST …/responses` the SDK makes is sent as a
// `response.create` message on a persistent WebSocket to the same endpoint, and the server events
// are handed back as the server-sent events (or, for a non-streamed request, the JSON response) the
// SDK already parses. One connection per task lane; requests on a lane run one after another.
//
// Nothing is retried silently. The only re-sends are the two recoveries the WebSocket mode guide
// names, each once, only before any event of the response reached the caller, and each logged:
// `previous_response_not_found` (resend the full input as a new response) and
// `websocket_connection_limit_reached` (open a new connection, resend the full input). A failure
// after the response began, a close, or a cancellation ends the response with an error.
import { createHash } from "node:crypto";
import { getCurrentModelInvocationContext, type Logger } from "@orvlet/contracts";
import {
  defaultResponsesSocketFactory,
  ResponsesWebSocketConnection,
  type ResponsesSocketEvent,
  type ResponsesSocketFactory,
} from "./responses-websocket-connection.js";
import {
  planResponsesContinuation,
  responsesSettingsDigest,
  type ResponsesContinuationState,
  type ResponsesItem,
} from "./responses-websocket-continuation.js";

type ProviderFetch = typeof globalThis.fetch;

/**
 * The continued response is no longer available: OpenAI's documented code, and the Orvlet Engine's
 * (specs/orvlet-engine-runtime-parity.md, stored responses live in its memory only).
 */
const PREVIOUS_RESPONSE_GONE = new Set(["previous_response_not_found", "response_not_found"]);

/** Reconnect before the documented 60-minute connection limit is reached mid-response. */
export const RESPONSES_WEBSOCKET_MAX_AGE_MS = 55 * 60_000;
/** Most lanes kept open per provider; the least recently used idle one is closed beyond it. */
export const RESPONSES_WEBSOCKET_MAX_LANES = 8;

export interface ResponsesWebSocketFetchOptions {
  readonly providerId: string;
  /** Refuses the transport for a URL (a configured proxy or custom CA); the reason is shown. */
  readonly refuse?: (url: URL) => string | undefined;
  readonly socketFactory?: ResponsesSocketFactory;
  readonly now?: () => number;
  readonly maxAgeMs?: number;
  readonly logger?: Logger;
}

interface Lane {
  connection: ResponsesWebSocketConnection;
  state: ResponsesContinuationState | undefined;
  lastUsed: number;
}

const DROPPED_HEADERS = new Set(["content-type", "content-length", "accept", "accept-encoding", "connection", "host"]);

export function createResponsesWebSocketFetch(inner: ProviderFetch, options: ResponsesWebSocketFetchOptions): ProviderFetch & { lanes(): number; close(): void } {
  const lanes = new Map<string, Lane>();
  const now = options.now ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? RESPONSES_WEBSOCKET_MAX_AGE_MS;
  const factory = options.socketFactory ?? defaultResponsesSocketFactory;
  const log = (message: string, details: Record<string, unknown>) =>
    options.logger?.info(message, { module: "adapters.model", providerId: options.providerId, ...details });

  const fetch = (async (input: Parameters<ProviderFetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (request.method !== "POST" || !url.pathname.replace(/\/+$/, "").endsWith("/responses")) return inner(input, init);
    const refusal = options.refuse?.(url);
    if (refusal) throw new Error(`The Responses WebSocket transport is not available for this provider: ${refusal}`);
    const body = (await request.json()) as Record<string, unknown>;
    const streamed = body.stream === true;
    const headers = upgradeHeaders(request.headers);
    const socketUrl = webSocketUrl(url);
    const key = laneKey(headers);

    let lane = key ? lanes.get(key) : undefined;
    if (lane && (lane.connection.closed || now() - lane.connection.openedAt >= maxAgeMs)) {
      if (!lane.connection.closed) log("Reopened the Responses WebSocket before its connection limit", { event: "model.responses_ws.reconnect", reason: "age" });
      lane.connection.close(1000, "reconnect");
      lanes.delete(key!);
      lane = undefined;
    }
    // A lane busy with another response (a parallel side request) gets its own short connection.
    const temporary = !key || lane?.connection.busy === true;
    if (!lane || temporary) {
      const connection = new ResponsesWebSocketConnection(socketUrl, headers, factory, now);
      lane = { connection, state: undefined, lastUsed: now() };
      if (!temporary && key) {
        lanes.set(key, lane);
        evictIdle(lanes);
      }
    }
    lane.lastUsed = now();
    const active = lane;
    const fullInput = Array.isArray(body.input) ? (body.input as ResponsesItem[]) : [];
    const settings = responsesSettingsDigest(body);
    const plan = planResponsesContinuation(body, active.state);
    const { stream: _stream, background: _background, ...createBody } = body;
    const first = plan.kind === "continue" ? { ...createBody, input: plan.input, previous_response_id: plan.previousResponseId } : createBody;
    log("Sent a response on the Responses WebSocket", {
      event: "model.responses_ws.create",
      continuation: plan.kind === "continue" ? "previous_response_id" : `full:${plan.reason}`,
      inputItems: Array.isArray(first.input) ? first.input.length : 0,
    });

    const events = runWithRecovery({
      lane: active,
      first,
      full: createBody,
      continued: plan.kind === "continue",
      signal: request.signal,
      reopen: () => {
        active.connection.close(1000, "reconnect");
        active.connection = new ResponsesWebSocketConnection(socketUrl, headers, factory, now);
        return active.connection;
      },
      log,
    });
    const head = await events.next();
    if (head.done) throw new Error("The Responses WebSocket ended without a response.");
    const opening = head.value;
    if (opening.type === "error") {
      active.state = undefined;
      if (temporary) active.connection.close();
      return errorResponse(opening);
    }
    const remember = (completed: ResponsesSocketEvent) => {
      const response = (completed.response ?? {}) as { id?: unknown; output?: unknown };
      active.state =
        typeof response.id === "string" && Array.isArray(response.output)
          ? { responseId: response.id, input: fullInput, output: response.output as ResponsesItem[], settings }
          : undefined;
    };
    const finish = (terminal: ResponsesSocketEvent | undefined) => {
      if (terminal?.type === "response.completed") remember(terminal);
      else active.state = undefined;
      if (temporary) active.connection.close();
    };
    return streamed ? sseResponse(opening, events, finish) : jsonResponse(opening, events, finish);
  }) as ProviderFetch & { lanes(): number; close(): void };
  fetch.lanes = () => lanes.size;
  fetch.close = () => {
    for (const lane of lanes.values()) lane.connection.close(1000, "closed");
    lanes.clear();
  };
  return fetch;
}

async function* runWithRecovery(input: {
  lane: Lane;
  first: Record<string, unknown>;
  full: Record<string, unknown>;
  continued: boolean;
  signal: AbortSignal;
  reopen: () => ResponsesWebSocketConnection;
  log: (message: string, details: Record<string, unknown>) => void;
}): AsyncGenerator<ResponsesSocketEvent> {
  let body = input.first;
  let connection = input.lane.connection;
  let recovered = false;
  while (true) {
    let delivered = false;
    try {
      for await (const event of connection.create(body, input.signal)) {
        if (!delivered && event.type === "error" && !recovered) {
          const code = errorCode(event);
          if (code !== undefined && PREVIOUS_RESPONSE_GONE.has(code) && input.continued) {
            input.log("The server no longer had the previous response; sent the full input as a new response", { event: "model.responses_ws.recover", code });
            recovered = true;
            input.lane.state = undefined;
            body = input.full;
            break;
          }
          if (code === "websocket_connection_limit_reached") {
            input.log("The Responses WebSocket reached its connection limit; opened a new one and sent the full input", { event: "model.responses_ws.recover", code });
            recovered = true;
            input.lane.state = undefined;
            connection = input.reopen();
            body = input.full;
            break;
          }
        }
        delivered = true;
        yield event;
        if (event.type === "error") return;
      }
    } catch (error) {
      // A close or cancellation loses the connection's cache; the next request opens a new one.
      input.lane.state = undefined;
      connection.close(1000, "closed");
      throw error;
    }
    if (delivered) return;
  }
}

function sseResponse(
  opening: ResponsesSocketEvent,
  events: AsyncGenerator<ResponsesSocketEvent>,
  finish: (terminal: ResponsesSocketEvent | undefined) => void,
): Response {
  const encoder = new TextEncoder();
  let terminal: ResponsesSocketEvent | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sseFrame(opening)));
      terminal = isTerminal(opening) ? opening : undefined;
    },
    async pull(controller) {
      try {
        const next = await events.next();
        if (next.done) {
          finish(terminal);
          controller.close();
          return;
        }
        if (isTerminal(next.value)) terminal = next.value;
        controller.enqueue(encoder.encode(sseFrame(next.value)));
      } catch (error) {
        finish(undefined);
        controller.error(error);
      }
    },
    async cancel() {
      finish(undefined);
      await events.return(undefined);
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "x-orvlet-transport": "websocket" } });
}

async function jsonResponse(
  opening: ResponsesSocketEvent,
  events: AsyncGenerator<ResponsesSocketEvent>,
  finish: (terminal: ResponsesSocketEvent | undefined) => void,
): Promise<Response> {
  let terminal = isTerminal(opening) ? opening : undefined;
  try {
    for await (const event of events) if (isTerminal(event)) terminal = event;
  } catch (error) {
    finish(undefined);
    throw error;
  }
  finish(terminal);
  if (!terminal || terminal.type === "error") return terminal ? errorResponse(terminal) : errorResponse({ type: "error", status: 502 });
  return new Response(JSON.stringify(terminal.response ?? {}), {
    status: 200,
    headers: { "content-type": "application/json", "x-orvlet-transport": "websocket" },
  });
}

function errorResponse(event: Record<string, unknown>): Response {
  const status = typeof event.status === "number" && event.status >= 400 && event.status < 600 ? event.status : 502;
  const error = event.error && typeof event.error === "object" ? event.error : { message: "The Responses WebSocket reported an error." };
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json", "x-orvlet-transport": "websocket" },
  });
}

function isTerminal(event: ResponsesSocketEvent): boolean {
  return event.type === "response.completed" || event.type === "response.failed" || event.type === "response.incomplete";
}

function sseFrame(event: ResponsesSocketEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function errorCode(event: ResponsesSocketEvent): string | undefined {
  const code = (event.error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

function upgradeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (!DROPPED_HEADERS.has(name.toLowerCase())) out[name] = value;
  });
  return out;
}

function webSocketUrl(url: URL): string {
  const socket = new URL(url.href);
  socket.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return socket.href;
}

/** Task and operation of the model call, plus the credential, so lanes never share a socket across them. */
function laneKey(headers: Record<string, string>): string | undefined {
  const context = getCurrentModelInvocationContext();
  const sessionId = context?.metadata?.sessionId;
  if (typeof sessionId !== "string" || !sessionId) return undefined;
  const operation = context?.modelCall?.operation ?? "agent_step";
  const credential = createHash("sha256")
    .update(
      Object.entries(headers)
        .filter(([name]) => /^(authorization|x-api-key|api-key)$/i.test(name))
        .map(([, value]) => value)
        .join("\u0000"),
    )
    .digest("hex");
  return `${sessionId}\u0000${operation}\u0000${credential}`;
}

function evictIdle(lanes: Map<string, Lane>): void {
  while (lanes.size > RESPONSES_WEBSOCKET_MAX_LANES) {
    const idle = [...lanes.entries()].filter(([, lane]) => !lane.connection.busy).sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
    if (!idle) return;
    idle[1].connection.close(1000, "idle");
    lanes.delete(idle[0]);
  }
}
