// Protocol fixture for the Responses API's WebSocket mode on 127.0.0.1, following the documented
// shapes only (https://developers.openai.com/api/docs/guides/websocket-mode): `GET /v1/responses`
// upgrade with the credential in `Authorization`; client `response.create` messages carrying the
// Responses create body; streaming events back as text messages; responses on the default lane run
// in order; a connection-local cache of previous responses (lost when the connection closes);
// `previous_response_not_found` for an uncached id with `store: false`; `error` events with
// `status` and `error.code`. A minimal RFC 6455 server, so the test needs no extra dependency.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";

export type FixtureItem = Record<string, unknown>;

export interface FixtureReply {
  /** Output items of the response; ignored when `events` is given. */
  readonly output?: readonly FixtureItem[];
  /** Raw events to send instead (for faults); `sequence_number` is the caller's. */
  readonly events?: readonly Record<string, unknown>[];
  /** Close the socket after this many events (a dropped connection mid-response). */
  readonly closeAfter?: number;
  /** Milliseconds between events. */
  readonly delayMs?: number;
}

export interface FixtureRequestRecord {
  readonly connection: number;
  readonly body: Record<string, unknown>;
  readonly authorization: string | undefined;
  /** The full context the server used: cached previous context plus this input. */
  readonly context: readonly FixtureItem[];
}

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export async function startResponsesWebSocketFixture(options: {
  readonly reply: (record: FixtureRequestRecord, index: number) => FixtureReply;
  readonly apiKey: string;
}) {
  const requests: FixtureRequestRecord[] = [];
  const closes: Array<{ connection: number; code: number | undefined }> = [];
  const sockets = new Set<Socket>();
  const caches = new Set<Map<string, FixtureItem[]>>();
  /** Error events answered to the next `response.create` messages, in order (documented codes). */
  const faults: Array<{ status: number; code: string }> = [];
  let refusedCreates = 0;
  let connections = 0;
  let responseCounter = 0;
  // The same responses over HTTP (`POST /v1/responses`, server-sent events or JSON), for requests a
  // client sends without the WebSocket; recorded with connection 0.
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/responses" || request.headers.authorization !== `Bearer ${options.apiKey}`) {
      response.writeHead(request.url === "/v1/responses" ? 401 : 404).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      const input = Array.isArray(body.input) ? (body.input as FixtureItem[]) : [];
      const record: FixtureRequestRecord = { connection: 0, body, authorization: request.headers.authorization, context: input };
      requests.push(record);
      const reply = options.reply(record, requests.length - 1);
      responseCounter += 1;
      const events = reply.events ?? responseEvents(`resp_fixture_${responseCounter}`, String(body.model), reply.output ?? []);
      if (body.stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of events) response.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
        response.end();
        return;
      }
      const completed = events.find((event) => event.type === "response.completed");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(completed?.response ?? {}));
    });
  });
  server.on("upgrade", (request: IncomingMessage, socket: Socket) => {
    const key = request.headers["sec-websocket-key"];
    if (request.url !== "/v1/responses" || typeof key !== "string" || request.headers.authorization !== `Bearer ${options.apiKey}`) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n");
      return;
    }
    connections += 1;
    const connection = connections;
    sockets.add(socket);
    const accept = createHash("sha1").update(key + GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    // Connection-local cache: response id -> full context (input + output). Lost on close.
    const cache = new Map<string, FixtureItem[]>();
    caches.add(cache);
    let buffer = Buffer.alloc(0);
    let chain = Promise.resolve();
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let frame = readFrame(buffer); frame; frame = readFrame(buffer)) {
        buffer = buffer.subarray(frame.length);
        if (frame.opcode === 0x8) {
          closes.push({ connection, code: frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : undefined });
          socket.end(encodeFrame(0x8, frame.payload.subarray(0, 2)));
          return;
        }
        if (frame.opcode === 0x9) {
          socket.write(encodeFrame(0xa, frame.payload));
          continue;
        }
        if (frame.opcode !== 0x1) continue;
        const text = frame.payload.toString("utf8");
        chain = chain.then(() => handle(text)).catch(() => socket.destroy());
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));

    const send = (event: Record<string, unknown>) => {
      if (!socket.destroyed) socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(event), "utf8")));
    };

    async function handle(text: string) {
      const message = JSON.parse(text) as Record<string, unknown>;
      if (message.type !== "response.create") {
        send({ type: "error", status: 400, error: { type: "invalid_request_error", code: "invalid_message", message: "Expected response.create" } });
        return;
      }
      const fault = faults.shift();
      if (fault) {
        refusedCreates += 1;
        send({ type: "error", status: fault.status, error: { type: "invalid_request_error", code: fault.code, message: `Fixture fault: ${fault.code}` } });
        return;
      }
      const { type: _type, ...body } = message;
      const input = Array.isArray(body.input) ? (body.input as FixtureItem[]) : [];
      const previousId = typeof body.previous_response_id === "string" ? body.previous_response_id : undefined;
      const previous = previousId ? cache.get(previousId) : [];
      if (!previous) {
        refusedCreates += 1;
        send({
          type: "error",
          status: 400,
          error: { type: "invalid_request_error", code: "previous_response_not_found", message: `Previous response with id '${previousId}' not found.`, param: "previous_response_id" },
        });
        return;
      }
      const record: FixtureRequestRecord = { connection, body, authorization: request.headers.authorization, context: [...previous, ...input] };
      requests.push(record);
      const reply = options.reply(record, requests.length - 1);
      responseCounter += 1;
      const id = `resp_fixture_${responseCounter}`;
      const events = reply.events ?? responseEvents(id, String(body.model), reply.output ?? []);
      let sent = 0;
      for (const event of events) {
        if (reply.closeAfter !== undefined && sent >= reply.closeAfter) {
          socket.destroy();
          return;
        }
        if (reply.delayMs) await new Promise((done) => setTimeout(done, reply.delayMs));
        if (socket.destroyed) return;
        send(event);
        sent += 1;
        if (event.type === "response.completed") {
          const response = event.response as { id: string; output: FixtureItem[] };
          cache.set(response.id, [...record.context, ...response.output]);
        }
      }
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    closes,
    connections: () => connections,
    refusedCreates: () => refusedCreates,
    faults,
    /** Forgets every connection's cached responses (as after a server-side eviction). */
    forgetCaches: () => {
      for (const cache of caches) cache.clear();
    },
    openSockets: () => sockets.size,
    /** Drops every open connection (a server-side disconnect). */
    dropAll: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

/** The documented streaming events of one completed response with these output items. */
export function responseEvents(id: string, model: string, output: readonly FixtureItem[]): Record<string, unknown>[] {
  let sequence = 0;
  const response = (status: string, items: readonly FixtureItem[]) => ({
    id,
    object: "response",
    created_at: 1_760_000_000,
    status,
    model,
    output: items,
    usage: status === "completed" ? { input_tokens: 10, output_tokens: 5, total_tokens: 15 } : null,
  });
  const events: Record<string, unknown>[] = [
    { type: "response.created", sequence_number: sequence++, response: response("in_progress", []) },
    { type: "response.in_progress", sequence_number: sequence++, response: response("in_progress", []) },
  ];
  output.forEach((item, index) => {
    const added = { ...item, ...(item.type === "message" ? { content: [] } : {}), ...(item.type === "reasoning" ? { summary: [] } : {}), status: "in_progress" };
    events.push({ type: "response.output_item.added", sequence_number: sequence++, output_index: index, item: added });
    if (item.type === "message") {
      const text = String(((item.content as Array<{ text?: string }>)?.[0]?.text) ?? "");
      events.push({ type: "response.content_part.added", sequence_number: sequence++, item_id: item.id, output_index: index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      events.push({ type: "response.output_text.delta", sequence_number: sequence++, item_id: item.id, output_index: index, content_index: 0, delta: text });
      events.push({ type: "response.output_text.done", sequence_number: sequence++, item_id: item.id, output_index: index, content_index: 0, text });
      events.push({ type: "response.content_part.done", sequence_number: sequence++, item_id: item.id, output_index: index, content_index: 0, part: { type: "output_text", text, annotations: [] } });
    }
    if (item.type === "reasoning") {
      const summary = (item.summary as Array<{ text: string }> | undefined) ?? [];
      summary.forEach((part, summaryIndex) => {
        events.push({ type: "response.reasoning_summary_part.added", sequence_number: sequence++, item_id: item.id, output_index: index, summary_index: summaryIndex, part: { type: "summary_text", text: "" } });
        events.push({ type: "response.reasoning_summary_text.delta", sequence_number: sequence++, item_id: item.id, output_index: index, summary_index: summaryIndex, delta: part.text });
        events.push({ type: "response.reasoning_summary_text.done", sequence_number: sequence++, item_id: item.id, output_index: index, summary_index: summaryIndex, text: part.text });
        events.push({ type: "response.reasoning_summary_part.done", sequence_number: sequence++, item_id: item.id, output_index: index, summary_index: summaryIndex, part: { type: "summary_text", text: part.text } });
      });
    }
    if (item.type === "function_call") {
      events.push({ type: "response.function_call_arguments.delta", sequence_number: sequence++, item_id: item.id, output_index: index, delta: item.arguments });
      events.push({ type: "response.function_call_arguments.done", sequence_number: sequence++, item_id: item.id, output_index: index, arguments: item.arguments });
    }
    events.push({ type: "response.output_item.done", sequence_number: sequence++, output_index: index, item: { ...item, status: "completed" } });
  });
  events.push({ type: "response.completed", sequence_number: sequence++, response: response("completed", output.map((item) => ({ ...item, status: "completed" }))) });
  return events;
}

function readFrame(buffer: Buffer): { opcode: number; payload: Buffer; length: number } | undefined {
  if (buffer.length < 2) return undefined;
  const opcode = buffer[0]! & 0x0f;
  const masked = (buffer[1]! & 0x80) !== 0;
  let length = buffer[1]! & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return undefined;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return undefined;
    length = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  const maskOffset = offset;
  if (masked) offset += 4;
  if (buffer.length < offset + length) return undefined;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (masked) for (let index = 0; index < payload.length; index += 1) payload[index]! ^= buffer[maskOffset + (index % 4)]!;
  return { opcode, payload, length: offset + length };
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const header =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, payload.length])
      : payload.length < 65_536
        ? Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff])
        : Buffer.concat([Buffer.from([0x80 | opcode, 127]), bigLength(payload.length)]);
  return Buffer.concat([header, payload]);
}

function bigLength(length: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(length));
  return out;
}
