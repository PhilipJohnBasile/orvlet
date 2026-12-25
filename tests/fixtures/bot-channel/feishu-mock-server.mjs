// Protocol-faithful local double of the Feishu Open Platform surface the bot channel uses
// (specs/bot-channel.md, row 1620). Test fixture only: loopback HTTP + WebSocket, no real app.
// Request and frame shapes follow Lark's published @larksuiteoapi/node-sdk 1.76.0 (MIT):
//   POST /open-apis/auth/v3/tenant_access_token/internal {app_id, app_secret}
//   GET  /open-apis/bot/v3/info                         -> {code, bot: {open_id, app_name}}
//   POST /callback/ws/endpoint {AppID, AppSecret}         -> {code, data: {URL, ClientConfig}}
//   POST /open-apis/im/v1/messages?receive_id_type=chat_id, POST .../:id/reply, PATCH .../:id
//   WebSocket frames: pbbp2.Frame protobuf (SeqID=1, LogID=2, service=3, method=4, headers=5,
//   payload_encoding=6, payload_type=7, payload=8, LogIDNew=9); control frames carry type
//   ping/pong, data frames type=event with message_id/sum/seq/trace_id headers, and the client
//   acknowledges each data frame by echoing it with a biz_rt header and a {code} JSON payload.
// The protobuf codec and the WebSocket framing below are written independently of Orvlet's
// product codec so the tests exercise two implementations against each other.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const APP_ID = "cli_mock_row1620";
const APP_SECRET = "mock-secret-row1620";
const TENANT_TOKEN = "t-mock-tenant-row1620";
const BOT_OPEN_ID = "ou_mockbot000000000000000000000001";
const SERVICE_ID = 77;

// ---- independent minimal protobuf (pbbp2.Frame) ----
function varint(value) {
  const out = [];
  let v = BigInt(value);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}
function lenField(field, bytes) {
  return [...varint((field << 3) | 2), ...varint(bytes.length), ...bytes];
}
const utf8 = (text) => [...Buffer.from(text, "utf8")];
export function encodeFrame(frame) {
  const out = [...varint(8), ...varint(frame.SeqID ?? 0), ...varint(16), ...varint(frame.LogID ?? 0), ...varint(24), ...varint(frame.service ?? 0), ...varint(32), ...varint(frame.method ?? 0)];
  for (const header of frame.headers ?? []) out.push(...lenField(5, [...lenField(1, utf8(header.key)), ...lenField(2, utf8(header.value))]));
  if (frame.payload) out.push(...lenField(8, [...frame.payload]));
  return Buffer.from(out);
}
export function decodeFrame(buffer) {
  let pos = 0;
  const readVarint = () => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      const byte = buffer[pos++];
      if (byte === undefined) throw new Error("truncated");
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
  };
  const frame = { headers: [] };
  while (pos < buffer.length) {
    const tag = Number(readVarint());
    const field = tag >> 3;
    if ((tag & 7) === 0) {
      const value = readVarint();
      frame[["", "SeqID", "LogID", "service", "method"][field] ?? `f${field}`] = Number(value);
    } else if ((tag & 7) === 2) {
      const length = Number(readVarint());
      const bytes = buffer.subarray(pos, pos + length);
      pos += length;
      if (field === 5) {
        // Header: two length-delimited string fields (key=1, value=2).
        let hp = 0;
        const header = {};
        const readInner = () => {
          let result = 0;
          let shift = 0;
          for (;;) {
            const byte = bytes[hp++];
            result += (byte & 0x7f) * 2 ** shift;
            if ((byte & 0x80) === 0) return result;
            shift += 7;
          }
        };
        while (hp < bytes.length) {
          const htag = readInner();
          const hlen = readInner();
          header[(htag >> 3) === 1 ? "key" : "value"] = Buffer.from(bytes.subarray(hp, hp + hlen)).toString("utf8");
          hp += hlen;
        }
        frame.headers.push(header);
      } else if (field === 8) frame.payload = Buffer.from(bytes);
    }
  }
  return frame;
}

// ---- independent minimal WebSocket server framing (RFC 6455) ----
function wsAccept(key) {
  return createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
}
function wsSend(socket, opcode, payload) {
  const length = payload.length;
  const head = length < 126 ? Buffer.from([0x80 | opcode, length]) : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 255]) : null;
  if (!head) throw new Error("frame too large for the mock");
  socket.write(Buffer.concat([head, payload]));
}
function wsParser(onMessage, onClose) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (!masked) throw new Error("client frames must be masked");
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      buffer = buffer.subarray(offset + 4 + length);
      if (opcode === 0x8) return onClose();
      if (opcode === 0x2) onMessage(payload);
    }
  };
}

export async function startFeishuMock(options = {}) {
  const state = {
    requests: [],
    violations: [],
    messages: new Map(),
    created: [],
    replies: [],
    patches: [],
    acks: [],
    pings: 0,
    sockets: new Set(),
    tokenRequests: 0,
    nextMessage: 0,
    pingIntervalSeconds: options.pingIntervalSeconds ?? 120,
  };
  const violation = (message) => state.violations.push(message);
  const json = (res, status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const authed = (req) => {
    if (req.headers.authorization !== `Bearer ${TENANT_TOKEN}`) {
      violation(`bad authorization on ${req.url}`);
      return false;
    }
    return true;
  };
  const checkCard = (content, where) => {
    let card;
    try {
      card = JSON.parse(content);
    } catch {
      violation(`${where}: content is not JSON`);
      return null;
    }
    if (card.schema !== "2.0") violation(`${where}: card schema is not 2.0`);
    if (card.config?.update_multi !== true) violation(`${where}: card without update_multi`);
    if (!Array.isArray(card.body?.elements)) violation(`${where}: card without body.elements`);
    return card;
  };
  const newMessageId = () => `om_mock${String(++state.nextMessage).padStart(6, "0")}`;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        violation(`non-JSON body on ${url.pathname}`);
      }
    }
    state.requests.push({ method: req.method, path: url.pathname, search: url.search, body });

    if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal" && req.method === "POST") {
      state.tokenRequests += 1;
      if (body?.app_id !== APP_ID || body?.app_secret !== APP_SECRET) return json(res, 200, { code: 10014, msg: "app secret invalid" });
      return json(res, 200, { code: 0, msg: "ok", tenant_access_token: TENANT_TOKEN, expire: 7200 });
    }
    if (url.pathname === "/open-apis/bot/v3/info" && req.method === "GET") {
      if (!authed(req)) return json(res, 200, { code: 99991663, msg: "invalid token" });
      return json(res, 200, { code: 0, msg: "ok", bot: { open_id: BOT_OPEN_ID, app_name: "Orvlet Mock Bot" } });
    }
    if (url.pathname === "/callback/ws/endpoint" && req.method === "POST") {
      if (body?.AppID !== APP_ID || body?.AppSecret !== APP_SECRET) return json(res, 200, { code: 514, msg: "auth failed" });
      const port = server.address().port;
      return json(res, 200, {
        code: 0,
        data: {
          URL: `ws://127.0.0.1:${port}/ws?device_id=dev-1&service_id=${SERVICE_ID}&ticket=mock`,
          ClientConfig: { PingInterval: state.pingIntervalSeconds, ReconnectCount: -1, ReconnectInterval: 120, ReconnectNonce: 30 },
        },
      });
    }
    if (url.pathname === "/open-apis/im/v1/messages" && req.method === "POST") {
      if (!authed(req)) return json(res, 200, { code: 99991663, msg: "invalid token" });
      if (url.searchParams.get("receive_id_type") !== "chat_id") violation("create without receive_id_type=chat_id");
      if (body?.msg_type === "interactive") checkCard(body.content, "create");
      const id = newMessageId();
      state.messages.set(id, { msgType: body?.msg_type, content: body?.content, chatId: body?.receive_id });
      state.created.push({ id, body });
      return json(res, 200, { code: 0, msg: "success", data: { message_id: id, chat_id: body?.receive_id } });
    }
    const reply = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/u.exec(url.pathname);
    if (reply && req.method === "POST") {
      if (!authed(req)) return json(res, 200, { code: 99991663, msg: "invalid token" });
      const parent = decodeURIComponent(reply[1]);
      if (body?.msg_type === "interactive") checkCard(body.content, "reply");
      else if (body?.msg_type === "text") {
        try {
          if (typeof JSON.parse(body.content).text !== "string") violation("text reply without text");
        } catch {
          violation("text reply content is not JSON");
        }
      } else violation(`reply with msg_type ${body?.msg_type}`);
      if (typeof body?.reply_in_thread !== "boolean") violation("reply without reply_in_thread");
      const id = newMessageId();
      state.messages.set(id, { msgType: body?.msg_type, content: body?.content, parent, inThread: body?.reply_in_thread });
      state.replies.push({ id, parent, body });
      return json(res, 200, { code: 0, msg: "success", data: { message_id: id } });
    }
    const patch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/u.exec(url.pathname);
    if (patch && req.method === "PATCH") {
      if (!authed(req)) return json(res, 200, { code: 99991663, msg: "invalid token" });
      const id = decodeURIComponent(patch[1]);
      const existing = state.messages.get(id);
      if (!existing || existing.msgType !== "interactive") return json(res, 200, { code: 230001, msg: "message is not a card" });
      checkCard(body?.content, "patch");
      existing.content = body?.content;
      state.patches.push({ id, body });
      return json(res, 200, { code: 0, msg: "success", data: {} });
    }
    return json(res, 404, { code: 404, msg: "not found" });
  });

  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/ws" || url.searchParams.get("ticket") !== "mock") {
      socket.destroy();
      return;
    }
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(req.headers["sec-websocket-key"])}\r\n\r\n`,
    );
    state.sockets.add(socket);
    socket.on(
      "data",
      wsParser(
        (payload) => {
          const frame = decodeFrame(payload);
          const type = frame.headers.find((header) => header.key === "type")?.value;
          if (frame.method === 0 && type === "ping") {
            state.pings += 1;
            if (frame.service !== SERVICE_ID) violation("ping with the wrong service id");
            wsSend(socket, 0x2, encodeFrame({ SeqID: 0, LogID: 0, service: SERVICE_ID, method: 0, headers: [{ key: "type", value: "pong" }], payload: Buffer.from(JSON.stringify({ PingInterval: state.pingIntervalSeconds, ReconnectCount: -1, ReconnectInterval: 120, ReconnectNonce: 30 })) }));
            return;
          }
          if (frame.method === 1) {
            const headers = Object.fromEntries(frame.headers.map((header) => [header.key, header.value]));
            if (headers.biz_rt === undefined) violation("ack without biz_rt");
            let ack;
            try {
              ack = JSON.parse(frame.payload?.toString("utf8") ?? "");
            } catch {
              violation("ack payload is not JSON");
            }
            state.acks.push({ messageId: headers.message_id, code: ack?.code, data: ack?.data ? JSON.parse(Buffer.from(ack.data, "base64").toString("utf8")) : undefined });
          }
        },
        () => {
          state.sockets.delete(socket);
          socket.end();
        },
      ),
    );
    // An upgraded socket of a Node HTTP server is half-open capable: when the app's process exits
    // without a WebSocket close frame, the kernel's FIN only emits "end", never "close". A real
    // gateway treats that as the connection ending, so the double does too.
    socket.on("end", () => {
      state.sockets.delete(socket);
      socket.end();
    });
    socket.on("close", () => state.sockets.delete(socket));
    socket.on("error", () => state.sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let eventSeq = 0;

  function pushEnvelope(envelope, { fragments = 1 } = {}) {
    eventSeq += 1;
    const messageId = `evmsg-${eventSeq}`;
    const bytes = Buffer.from(JSON.stringify(envelope), "utf8");
    const size = Math.ceil(bytes.length / fragments);
    for (const socket of state.sockets) {
      for (let index = 0; index < fragments; index += 1) {
        wsSend(
          socket,
          0x2,
          encodeFrame({
            SeqID: eventSeq,
            LogID: 1000 + eventSeq,
            service: SERVICE_ID,
            method: 1,
            headers: [
              { key: "type", value: "event" },
              { key: "message_id", value: messageId },
              { key: "sum", value: String(fragments) },
              { key: "seq", value: String(index) },
              { key: "trace_id", value: `trace-${eventSeq}` },
            ],
            payload: bytes.subarray(index * size, (index + 1) * size),
          }),
        );
      }
    }
    return messageId;
  }

  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    appId: APP_ID,
    appSecret: APP_SECRET,
    botOpenId: BOT_OPEN_ID,
    state,
    connected: () => state.sockets.size,
    /** Delivers one im.message.receive_v1 event over the long connection. */
    sendMessage({ eventId, senderOpenId, chatId, chatType = "p2p", text, mentionBot = false, mentions = [], threadId, createTime = Date.now(), fragments = 1 }) {
      const messageId = newMessageId();
      const allMentions = [...mentions];
      let content = text;
      if (mentionBot) {
        allMentions.unshift({ key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "Orvlet Mock Bot" });
        content = `@_user_1 ${text}`;
      }
      state.messages.set(messageId, { msgType: "text", content: JSON.stringify({ text: content }), chatId });
      pushEnvelope(
        {
          schema: "2.0",
          header: { event_id: eventId ?? `ev-${messageId}`, event_type: "im.message.receive_v1", create_time: String(createTime), token: "", app_id: APP_ID, tenant_key: "tenant-mock" },
          event: {
            sender: { sender_id: { open_id: senderOpenId, union_id: `on_${senderOpenId}` }, sender_type: "user", tenant_key: "tenant-mock" },
            message: {
              message_id: messageId,
              ...(threadId ? { thread_id: threadId, root_id: `om_root_${threadId}` } : {}),
              create_time: String(createTime),
              chat_id: chatId,
              chat_type: chatType,
              message_type: "text",
              content: JSON.stringify({ text: content }),
              ...(allMentions.length > 0 ? { mentions: allMentions } : {}),
            },
          },
        },
        { fragments },
      );
      return messageId;
    },
    /** Delivers one card.action.trigger event (a decision-card button press). */
    pressButton({ operatorOpenId, cardMessageId, chatId, value }) {
      return pushEnvelope({
        schema: "2.0",
        header: { event_id: `ev-card-${Date.now()}-${Math.random()}`, event_type: "card.action.trigger", create_time: String(Date.now()), app_id: APP_ID },
        event: { operator: { open_id: operatorOpenId }, action: { tag: "button", value }, context: { open_message_id: cardMessageId, open_chat_id: chatId } },
      });
    },
    pushRaw: pushEnvelope,
    dropConnections() {
      for (const socket of state.sockets) socket.destroy();
      state.sockets.clear();
    },
    async close() {
      for (const socket of state.sockets) socket.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
