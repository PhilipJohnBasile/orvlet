// Protocol-faithful local double of the WeChat iLink bot API (specs/bot-channel.md, row 1620).
// Test fixture only: loopback HTTP, no real account. It implements the request shapes of
// Tencent's published @tencent-weixin/openclaw-weixin 2.4.10 (MIT): get_bot_qrcode (POST,
// bot_type query), get_qrcode_status (GET long-poll, qrcode query), getupdates (POST long-poll with
// get_updates_buf cursor), sendmessage (POST), and validates the headers that client sends
// (iLink-App-Id, iLink-App-ClientVersion, AuthorizationType, Authorization Bearer, X-WECHAT-UIN as
// base64 of a decimal uint32) and the body fields (base_info.channel_version, unique client_id,
// context_token echo). Every request is recorded for assertions.
import { createServer } from "node:http";

const TOKEN = "mock-bot-token-row1620";

export async function startIlinkMock(options = {}) {
  const ownerUserId = options.ownerUserId ?? "o9cq800000owner@im.wechat";
  const botId = options.botId ?? "mockbot@im.bot";
  const state = {
    qr: null,
    qrStatus: "wait",
    queue: [],
    waiters: [],
    sent: [],
    requests: [],
    violations: [],
    clientIds: new Set(),
    contextTokens: new Map(),
    sessionExpired: false,
    cursorSeq: 0,
    holdMs: options.holdMs ?? 300,
    // Cursor replay (row 1620): every message stays in the history, and getupdates answers the
    // messages after the position its get_updates_buf names, so an empty cursor replays them all.
    cursorReplay: options.cursorReplay === true,
    history: [],
    /** The get_updates_buf of every getupdates request, in order. */
    cursorsSeen: [],
  };

  function violation(message) {
    state.violations.push(message);
  }

  function checkCommon(req) {
    if (req.headers["ilink-app-id"] !== "bot") violation(`iLink-App-Id was ${req.headers["ilink-app-id"]}`);
    if (!/^[0-9]+$/u.test(req.headers["ilink-app-clientversion"] ?? "")) violation("iLink-App-ClientVersion missing");
  }

  function checkAuthed(req, body) {
    checkCommon(req);
    if (req.headers["authorizationtype"] !== "ilink_bot_token") violation("AuthorizationType missing");
    if (req.headers.authorization !== `Bearer ${TOKEN}`) violation("Authorization bearer mismatch");
    const uin = req.headers["x-wechat-uin"] ?? "";
    const decoded = Buffer.from(uin, "base64").toString("utf8");
    if (!/^[0-9]{1,10}$/u.test(decoded) || Number(decoded) > 0xffffffff) violation("X-WECHAT-UIN is not base64(decimal uint32)");
    if (typeof body?.base_info?.channel_version !== "string") violation("base_info.channel_version missing");
  }

  function json(res, status, value) {
    res.writeHead(status, { "content-type": "application/json" });
    // The service sends uint64 ids as bare JSON numbers (beyond 2^53); emit them the same way.
    res.end(JSON.stringify(value).replace(/"message_id":"([0-9]+)"/gu, '"message_id":$1'));
  }

  function flushWaiter() {
    while (state.waiters.length > 0 && (state.queue.length > 0 || state.sessionExpired)) {
      const waiter = state.waiters.shift();
      clearTimeout(waiter.timer);
      waiter.respond();
    }
  }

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
    state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });

    if (url.pathname === "/ilink/bot/get_bot_qrcode" && req.method === "POST") {
      checkCommon(req);
      if (url.searchParams.get("bot_type") !== "3") violation("bot_type was not 3");
      state.qr = `qr-${Date.now()}`;
      state.qrStatus = "wait";
      return json(res, 200, { qrcode: state.qr, qrcode_img_content: `https://liteapp.weixin.qq.com/q/${state.qr}` });
    }
    if (url.pathname === "/ilink/bot/get_qrcode_status" && req.method === "GET") {
      checkCommon(req);
      if (url.searchParams.get("qrcode") !== state.qr) return json(res, 200, { status: "expired" });
      if (state.qrStatus === "confirmed") {
        return json(res, 200, {
          status: "confirmed",
          bot_token: TOKEN,
          ilink_bot_id: botId,
          baseurl: `http://127.0.0.1:${server.address().port}`,
          ilink_user_id: ownerUserId,
        });
      }
      return json(res, 200, { status: state.qrStatus });
    }
    if (url.pathname === "/ilink/bot/getupdates" && req.method === "POST") {
      checkAuthed(req, body);
      if (typeof body?.get_updates_buf !== "string") violation("get_updates_buf missing");
      state.cursorsSeen.push(body?.get_updates_buf);
      const after = Number.parseInt(/^cursor-([0-9]+)$/u.exec(body?.get_updates_buf ?? "")?.[1] ?? "0", 10);
      const pendingAfter = () => state.history.filter((message) => message.seq > after);
      const respond = () => {
        if (state.sessionExpired) return json(res, 200, { ret: -14, errcode: -14, errmsg: "session expired" });
        if (state.cursorReplay) {
          state.queue.splice(0);
          const msgs = pendingAfter();
          const last = msgs.length > 0 ? msgs[msgs.length - 1].seq : after;
          return json(res, 200, { ret: 0, msgs, get_updates_buf: `cursor-${last}`, longpolling_timeout_ms: 35000 });
        }
        const msgs = state.queue.splice(0);
        state.cursorSeq += msgs.length > 0 ? 1 : 0;
        return json(res, 200, { ret: 0, msgs, get_updates_buf: `cursor-${state.cursorSeq}`, longpolling_timeout_ms: 35000 });
      };
      if ((state.cursorReplay ? pendingAfter().length > 0 : state.queue.length > 0) || state.sessionExpired) return respond();
      const waiter = { respond, timer: setTimeout(() => {
        state.waiters = state.waiters.filter((entry) => entry !== waiter);
        respond();
      }, state.holdMs) };
      state.waiters.push(waiter);
      req.on("close", () => clearTimeout(waiter.timer));
      return undefined;
    }
    if (url.pathname === "/ilink/bot/sendmessage" && req.method === "POST") {
      checkAuthed(req, body);
      if (state.sessionExpired) return json(res, 200, { ret: -14, errmsg: "session expired" });
      const msg = body?.msg ?? {};
      if (msg.message_type !== 2 || msg.message_state !== 2) violation("sendmessage message_type/state not BOT/FINISH");
      if (!msg.client_id || state.clientIds.has(msg.client_id)) violation("client_id missing or reused");
      state.clientIds.add(msg.client_id);
      const expectedContext = state.contextTokens.get(msg.to_user_id);
      if (expectedContext && msg.context_token !== expectedContext) violation("context_token not echoed");
      const text = msg.item_list?.[0]?.text_item?.text;
      if (msg.item_list?.[0]?.type !== 1 || typeof text !== "string") violation("sendmessage without a text item");
      if (typeof text === "string" && text.length > 4000) violation("sendmessage text over 4000 chars");
      state.sent.push({ to: msg.to_user_id, text, contextToken: msg.context_token });
      return json(res, 200, { ret: 0, message_id: String(7_000_000_000_000_000_000n + BigInt(state.sent.length)) });
    }
    return json(res, 404, { ret: -1, errmsg: "not found" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let seq = 0;

  return {
    baseUrl,
    token: TOKEN,
    ownerUserId,
    state,
    scan() {
      state.qrStatus = "scaned";
    },
    confirm() {
      state.qrStatus = "confirmed";
    },
    expireSession() {
      state.sessionExpired = true;
      flushWaiter();
    },
    deliver({ from = ownerUserId, text, createTimeMs = Date.now(), messageType = 1, groupId } = {}) {
      seq += 1;
      const contextToken = `ctx-${seq}`;
      state.contextTokens.set(from, contextToken);
      const message = {
        seq,
        // A uint64 message id larger than 2^53, as the service sends.
        message_id: `${9_100_000_000_000_000_000n + BigInt(seq)}`,
        from_user_id: from,
        to_user_id: botId,
        create_time_ms: createTimeMs,
        session_id: `s-${from}`,
        ...(groupId ? { group_id: groupId } : {}),
        message_type: messageType,
        message_state: 2,
        item_list: [{ type: 1, text_item: { text } }],
        context_token: contextToken,
      };
      state.queue.push(message);
      if (state.cursorReplay) state.history.push(message);
      flushWaiter();
    },
    async close() {
      for (const waiter of state.waiters) clearTimeout(waiter.timer);
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
