// Run with: pnpm exec tsx --test packages/shared/test/bot-channel-wire.row1620.test.ts
// Row 1620 wire protocol (specs/bot-channel.md): pbbp2 frame codec, iLink headers and lossless ids,
// message normalization for both platforms, card builders and decision parsing, bind codes and
// chat commands. Pure; no network.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BOT_BIND_CODE_MAX_FAILED_ATTEMPTS,
  BOT_BIND_CODE_TTL_MS,
  botTaskInputForMode,
  formatBindCode,
  parseBotCommand,
  redeemBindCode,
  type BotBindCode,
} from "../src/bot-channel.ts";
import {
  buildFeishuDecisionCard,
  buildFeishuReplyCard,
  decodeFeishuFrame,
  encodeFeishuFrame,
  feishuAckFrame,
  normalizeFeishuMessage,
  parseFeishuCardDecision,
} from "../src/bot-channel-feishu.ts";
import {
  chunkBotReplyText,
  normalizeWechatMessage,
  parseIlinkJson,
  wechatIlinkClientVersion,
  wechatPostHeaders,
  wechatUinHeader,
} from "../src/bot-channel-wechat.ts";

test("pbbp2 frames round-trip, including uint64 ids beyond 2^53 and multi-byte headers", () => {
  const frame = {
    seqId: 18_446_744_073_709_551_615n,
    logId: 9_007_199_254_740_993n,
    service: 77,
    method: 1,
    headers: [
      { key: "type", value: "event" },
      { key: "trace_id", value: "跟踪-1".repeat(30) },
    ],
    payload: new TextEncoder().encode(JSON.stringify({ hello: "world" })),
  };
  const decoded = decodeFeishuFrame(encodeFeishuFrame(frame));
  assert.equal(decoded.seqId, frame.seqId);
  assert.equal(decoded.logId, frame.logId);
  assert.equal(decoded.service, 77);
  assert.equal(decoded.method, 1);
  assert.deepEqual(decoded.headers, frame.headers);
  assert.deepEqual(decoded.payload, frame.payload);
  assert.throws(() => decodeFeishuFrame(Uint8Array.from([8, 0xff])), /Truncated/u);
  const ack = decodeFeishuFrame(encodeFeishuFrame(feishuAckFrame(decoded, { code: 200, elapsedMs: 3 })));
  assert.equal(ack.headers.at(-1)?.key, "biz_rt");
  assert.deepEqual(JSON.parse(new TextDecoder().decode(ack.payload)), { code: 200 });
});

test("the frame bytes match the protobuf field layout pbbp2 declares", () => {
  const bytes = encodeFeishuFrame({ seqId: 1n, logId: 2n, service: 3, method: 0, headers: [{ key: "type", value: "ping" }] });
  assert.deepEqual([...bytes], [8, 1, 16, 2, 24, 3, 32, 0, 42, 12, 10, 4, ...Buffer.from("type"), 18, 4, ...Buffer.from("ping")]);
});

test("iLink headers, client version and lossless uint64 ids follow the published client", () => {
  assert.equal(wechatIlinkClientVersion("1.0.11"), 0x0001000b);
  assert.equal(atob(wechatUinHeader(4_294_967_295)), "4294967295");
  const headers = wechatPostHeaders({ channelVersion: "2.4.10", randomUint32: 42, token: "tok" });
  assert.equal(headers.AuthorizationType, "ilink_bot_token");
  assert.equal(headers.Authorization, "Bearer tok");
  assert.equal(headers["iLink-App-Id"], "bot");
  assert.equal(headers["iLink-App-ClientVersion"], String(0x02040a));
  const parsed = parseIlinkJson('{"msgs":[{"message_id": 9100000000000000001,"text":"\\"message_id\\":5"}]}') as {
    msgs: { message_id: string; text: string }[];
  };
  assert.equal(parsed.msgs[0]?.message_id, "9100000000000000001");
  assert.equal(parsed.msgs[0]?.text, '"message_id":5', "text inside strings is never rewritten");
});

test("WeChat normalization admits user text only; bot echoes and empty items are dropped", () => {
  const base = {
    message_id: "91",
    from_user_id: "o9cq8@im.wechat",
    create_time_ms: 1_760_000_000_000,
    message_type: 1,
    item_list: [{ type: 1, text_item: { text: " Fix it " } }],
    context_token: "ctx",
  };
  const ok = normalizeWechatMessage(base);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.inbound.text, "Fix it");
    assert.equal(ok.inbound.senderId, "o9cq8@im.wechat");
    assert.equal(ok.inbound.conversationKind, "direct");
    assert.equal(ok.contextToken, "ctx");
  }
  assert.deepEqual(normalizeWechatMessage({ ...base, message_type: 2 }), { ok: false, reason: "not-user-message" });
  assert.deepEqual(normalizeWechatMessage({ ...base, item_list: [{ type: 2 }] }), { ok: false, reason: "no-text" });
  const group = normalizeWechatMessage({ ...base, group_id: "g1" });
  assert.equal(group.ok && group.inbound.conversationKind, "group");
  assert.equal(group.ok && group.inbound.mentionsBot, false);
  assert.deepEqual(chunkBotReplyText("a".repeat(9_000), 4_000).map((chunk) => chunk.length), [4_000, 4_000, 1_000]);
});

test("Feishu normalization: p2p, group, topic, bot mention by open_id only, placeholders rewritten", () => {
  const event = (overrides: Record<string, unknown> = {}, mentions?: unknown[]) => ({
    sender: { sender_id: { open_id: "ou_owner" }, sender_type: "user" },
    message: {
      message_id: "om_1",
      create_time: "1760000000000",
      chat_id: "oc_1",
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "@_user_1 ask @_user_2 about it" }),
      ...(mentions ? { mentions } : {}),
      ...overrides,
    },
  });
  const both = [
    { key: "@_user_1", id: { open_id: "ou_bot" }, name: "Orvlet" },
    { key: "@_user_2", id: { open_id: "ou_ana" }, name: "Ana" },
  ];
  const mentioned = normalizeFeishuMessage(event({}, both), { botOpenId: "ou_bot" });
  assert.equal(mentioned.ok && mentioned.inbound.mentionsBot, true);
  assert.equal(mentioned.ok && mentioned.inbound.text, "ask @Ana about it");
  assert.equal(mentioned.ok && mentioned.inbound.conversationKind, "group");
  const otherOnly = normalizeFeishuMessage(event({}, [both[1]]), { botOpenId: "ou_bot" });
  assert.equal(otherOnly.ok && otherOnly.inbound.mentionsBot, false);
  const all = normalizeFeishuMessage(event({}, [{ key: "@_all", id: {}, name: "Everyone" }]), { botOpenId: "ou_bot" });
  assert.equal(all.ok && all.inbound.mentionsBot, false, "@all never counts as the bot");
  const topic = normalizeFeishuMessage(event({ thread_id: "omt_1" }, both), { botOpenId: "ou_bot" });
  assert.equal(topic.ok && topic.inbound.conversationKind, "topic");
  const direct = normalizeFeishuMessage(event({ chat_type: "p2p", content: JSON.stringify({ text: "hi" }) }), { botOpenId: "ou_bot" });
  assert.equal(direct.ok && direct.inbound.conversationKind, "direct");
  assert.deepEqual(normalizeFeishuMessage(event({ message_type: "image" }), { botOpenId: "ou_bot" }), { ok: false, reason: "unsupported-type" });
  assert.deepEqual(
    normalizeFeishuMessage({ ...event(), sender: { sender_id: { open_id: "ou_app" }, sender_type: "app" } }, { botOpenId: "ou_bot" }),
    { ok: false, reason: "not-user" },
  );
});

test("cards: one in-place reply card with a collapsed tool panel; the decision card omits approve for high risk", () => {
  const card = buildFeishuReplyCard({ status: "running", text: "", tools: [{ name: "read_file", status: "done" }] }) as {
    config: { update_multi: boolean };
    body: { elements: { tag: string; expanded?: boolean }[] };
  };
  assert.equal(card.config.update_multi, true);
  assert.equal(card.body.elements[1]?.tag, "collapsible_panel");
  assert.equal(card.body.elements[1]?.expanded, false);
  const risky = JSON.stringify(buildFeishuDecisionCard({ taskId: "t", interactionId: "i", code: "1", question: "q", highRisk: true }));
  assert.equal(risky.includes("Approve once"), false);
  assert.equal(risky.includes('"action":"deny"'), true);
  const press = parseFeishuCardDecision({
    operator: { open_id: "ou_owner" },
    action: { tag: "button", value: { orvlet_decision: { taskId: "t", interactionId: "i", code: "1", action: "always" } } },
  });
  assert.deepEqual(press, { ok: false, reason: "invalid" }, "an 'always' answer is schema-invalid");
});

test("bind codes are six digits, single-use, expire, and lock after repeated failures", () => {
  assert.equal(formatBindCode(7), "000007");
  const code: BotBindCode = {
    code: "123456",
    accountId: "a",
    platform: "feishu",
    label: "Owner",
    workspaces: ["/w"],
    issuedAt: 0,
    expiresAt: BOT_BIND_CODE_TTL_MS,
    usedAt: null,
  };
  const attempt = { accountId: "a", platform: "feishu" as const, code: "123456", failedAttempts: 0 };
  assert.equal(redeemBindCode([code], attempt, 1).ok, true);
  assert.deepEqual(redeemBindCode([code], { ...attempt, code: "654321" }, 1), { ok: false, reason: "unknown-code" });
  assert.deepEqual(redeemBindCode([code], attempt, BOT_BIND_CODE_TTL_MS), { ok: false, reason: "code-expired" });
  assert.deepEqual(redeemBindCode([{ ...code, usedAt: 5 }], attempt, 6), { ok: false, reason: "code-used" });
  assert.deepEqual(redeemBindCode([code], { ...attempt, platform: "wechat" }, 1), { ok: false, reason: "unknown-code" });
  assert.deepEqual(
    redeemBindCode([code], { ...attempt, failedAttempts: BOT_BIND_CODE_MAX_FAILED_ATTEMPTS }, 1),
    { ok: false, reason: "too-many-attempts" },
  );
});

test("chat commands parse; no mode can widen past Ask before changes", () => {
  assert.deepEqual(parseBotCommand("Fix it"), { kind: "task", text: "Fix it" });
  assert.deepEqual(parseBotCommand("/new  Fix it "), { kind: "new", text: "Fix it" });
  assert.deepEqual(parseBotCommand("/MODE plan"), { kind: "mode", mode: "plan", requested: "plan" });
  assert.deepEqual(parseBotCommand("/mode full"), { kind: "mode", mode: null, requested: "full" });
  assert.deepEqual(parseBotCommand("/project"), { kind: "project", name: null });
  assert.deepEqual(parseBotCommand("/approve 4821"), { kind: "approve", code: "4821" });
  assert.deepEqual(parseBotCommand("/frobnicate"), { kind: "unknown", command: "frobnicate" });
  assert.deepEqual(botTaskInputForMode("x", "ask"), { text: "x", mode: "build", planEnabled: false });
  assert.deepEqual(botTaskInputForMode("x", "plan"), { text: "x", mode: "build", planEnabled: true });
});
