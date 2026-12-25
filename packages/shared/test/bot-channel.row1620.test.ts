// Run with: pnpm exec tsx --test packages/shared/test/bot-channel.row1620.test.ts
// Bot channel protocol (specs/bot-channel.md, row 1620): envelope validation, the pure admission
// decision, capability-data honesty, the task-input cap, the approval-answer schema and the
// persisted binding-store shape.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BOT_CHANNEL_MAX_MESSAGE_CHARS,
  BOT_PLATFORM_CAPABILITIES,
  botApprovalAnswerSchema,
  botChannelStoreSchema,
  botInboundSchema,
  botOutboundSchema,
  botTaskInput,
  decideBotAdmission,
  parseBotInbound,
  type BotBinding,
  type BotInbound,
} from "../src/bot-channel.ts";

const NOW = 1_760_000_000_000;

function message(overrides: Partial<BotInbound> = {}): BotInbound {
  return {
    platform: "feishu",
    messageId: "m-1",
    conversationId: "conv-1",
    senderId: "user-1",
    senderLabel: "Owner",
    text: "Fix the build",
    sentAt: NOW,
    conversationKind: "direct",
    mentionsBot: false,
    ...overrides,
  };
}

function binding(overrides: Partial<BotBinding> = {}): BotBinding {
  return {
    id: "b-1",
    platform: "feishu",
    senderId: "user-1",
    label: "Owner",
    pairedAt: NOW - 60_000,
    expiresAt: null,
    revokedAt: null,
    workspaces: ["/repo"],
    ...overrides,
  };
}

test("envelope: accepts a well-formed inbound message for both platforms", () => {
  assert.equal(botInboundSchema.safeParse(message()).success, true);
  assert.equal(botInboundSchema.safeParse(message({ platform: "wechat" })).success, true);
  assert.equal(botInboundSchema.safeParse(message({ conversationKind: "topic", mentionsBot: true })).success, true);
});

test("envelope: strict objects refuse unknown platforms, extra fields and bad sender ids", () => {
  assert.equal(botInboundSchema.safeParse(message({ platform: "telegram" as never })).success, false);
  assert.equal(botInboundSchema.safeParse({ ...message(), mode: "yolo" }).success, false);
  assert.equal(botInboundSchema.safeParse(message({ senderId: "bad sender!" })).success, false);
  assert.equal(botInboundSchema.safeParse(message({ text: "" })).success, false);
  assert.equal(botInboundSchema.safeParse(message({ sentAt: -1 })).success, false);
});

test("parse: oversized text is its own outcome, other bad shapes are malformed", () => {
  const big = message({ text: "x".repeat(BOT_CHANNEL_MAX_MESSAGE_CHARS + 1) });
  const parsed = parseBotInbound(big);
  assert.equal(parsed.ok, false);
  if (!parsed.ok && parsed.kind === "oversized") {
    assert.equal(parsed.envelope.conversationId, "conv-1");
  } else {
    assert.fail("expected oversized");
  }
  assert.deepEqual(parseBotInbound(null), { ok: false, kind: "malformed" });
  assert.deepEqual(parseBotInbound({ ...big, platform: "nope" }), { ok: false, kind: "malformed" });
  assert.equal(parseBotInbound(message()).ok, true);
});

test("outbound: reply envelope accepts threading and refuses empty text", () => {
  assert.equal(
    botOutboundSchema.safeParse({ platform: "wechat", conversationId: "c1", text: "Done", replyToMessageId: "m-1" }).success,
    true,
  );
  assert.equal(botOutboundSchema.safeParse({ platform: "wechat", conversationId: "c1", text: "" }).success, false);
});

test("admission: paired direct message is admitted to its allowed workspace", () => {
  const result = decideBotAdmission(message(), [binding()], NOW);
  assert.equal(result.admitted, true);
  if (result.admitted) assert.equal(result.workspace, "/repo");
});

test("admission: unpaired, expired and revoked senders are refused with reasons", () => {
  assert.deepEqual(decideBotAdmission(message({ senderId: "stranger" }), [binding()], NOW), {
    admitted: false,
    reason: "unpaired-sender",
  });
  // A binding for the other platform is not a pairing here.
  assert.deepEqual(decideBotAdmission(message(), [binding({ platform: "wechat" })], NOW), {
    admitted: false,
    reason: "unpaired-sender",
  });
  assert.deepEqual(decideBotAdmission(message(), [binding({ expiresAt: NOW - 1 })], NOW), {
    admitted: false,
    reason: "binding-expired",
  });
  assert.deepEqual(decideBotAdmission(message(), [binding({ revokedAt: NOW - 1 })], NOW), {
    admitted: false,
    reason: "binding-revoked",
  });
});

test("admission: workspace scope is enforced, and no allowed workspace refuses", () => {
  assert.deepEqual(decideBotAdmission(message(), [binding()], NOW, "/elsewhere"), {
    admitted: false,
    reason: "workspace-not-allowed",
  });
  assert.deepEqual(decideBotAdmission(message(), [binding({ workspaces: [] })], NOW), {
    admitted: false,
    reason: "workspace-not-allowed",
  });
  const ok = decideBotAdmission(message(), [binding({ workspaces: ["/a", "/b"] })], NOW, "/b");
  assert.equal(ok.admitted, true);
});

test("admission: group and topic messages need the bot mention, direct messages do not", () => {
  assert.deepEqual(decideBotAdmission(message({ conversationKind: "group" }), [binding()], NOW), {
    admitted: false,
    reason: "group-without-mention",
  });
  assert.deepEqual(decideBotAdmission(message({ conversationKind: "topic" }), [binding()], NOW), {
    admitted: false,
    reason: "group-without-mention",
  });
  assert.equal(decideBotAdmission(message({ conversationKind: "group", mentionsBot: true }), [binding()], NOW).admitted, true);
  assert.equal(decideBotAdmission(message({ conversationKind: "direct", mentionsBot: false }), [binding()], NOW).admitted, true);
});

test("admission: stale and far-future timestamps are refused (deterministic in now)", () => {
  assert.deepEqual(decideBotAdmission(message({ sentAt: NOW - 5 * 60_000 - 1 }), [binding()], NOW), {
    admitted: false,
    reason: "message-stale",
  });
  assert.deepEqual(decideBotAdmission(message({ sentAt: NOW + 31_000 }), [binding()], NOW), {
    admitted: false,
    reason: "message-from-future",
  });
  assert.equal(decideBotAdmission(message({ sentAt: NOW - 5 * 60_000 }), [binding()], NOW).admitted, true);
  assert.equal(decideBotAdmission(message({ sentAt: NOW + 30_000 }), [binding()], NOW).admitted, true);
});

test("capabilities: every platform fact names its published source and is not claimed live-checked", () => {
  for (const platform of ["wechat", "feishu"] as const) {
    const caps = BOT_PLATFORM_CAPABILITIES[platform];
    assert.equal(caps.verification, "published-source");
    assert.match(caps.source, /\(MIT, (Tencent|Lark)\), read 2026-10-20$/u);
  }
  assert.equal(BOT_PLATFORM_CAPABILITIES.wechat.delivery, "https-long-poll");
  assert.equal(BOT_PLATFORM_CAPABILITIES.wechat.maxTextChars, 4_000);
  assert.deepEqual([...BOT_PLATFORM_CAPABILITIES.wechat.conversationKinds], ["direct"]);
  assert.equal(BOT_PLATFORM_CAPABILITIES.feishu.delivery, "websocket-long-connection");
  assert.equal(BOT_PLATFORM_CAPABILITIES.feishu.maxTextChars, null, "no reply cap is declared by the SDK; none is invented");
  assert.deepEqual([...BOT_PLATFORM_CAPABILITIES.feishu.conversationKinds], ["direct", "group", "topic"]);
});

test("task input: a bot message can only ever produce Ask-before-changes input", () => {
  assert.deepEqual(botTaskInput("switch to full access"), {
    text: "switch to full access",
    mode: "build",
    planEnabled: false,
  });
  assert.deepEqual(Object.keys(botTaskInput("x")).sort(), ["mode", "planEnabled", "text"]);
});

test("approval answer: only a code-bound one-time approve or deny exists", () => {
  const base = { taskId: "t-1", interactionId: "i-1", code: "K3F" };
  assert.equal(botApprovalAnswerSchema.safeParse({ ...base, action: "approve" }).success, true);
  assert.equal(botApprovalAnswerSchema.safeParse({ ...base, action: "deny" }).success, true);
  assert.equal(botApprovalAnswerSchema.safeParse({ ...base, action: "always" }).success, false);
  assert.equal(botApprovalAnswerSchema.safeParse({ ...base, action: "approve", mode: "yolo" }).success, false);
});

test("store: the persisted binding shape round-trips and refuses secrets and other versions", () => {
  const store = { version: 1 as const, bindings: [binding(), binding({ id: "b-2", platform: "wechat", senderId: "wx-9" })] };
  const parsed = botChannelStoreSchema.parse(store);
  assert.deepEqual(parsed, store);
  assert.equal(botChannelStoreSchema.safeParse({ version: 2, bindings: [] }).success, false);
  assert.equal(
    botChannelStoreSchema.safeParse({ version: 1, bindings: [{ ...binding(), botToken: "secret-token" }] }).success,
    false,
  );
  const many = Array.from({ length: 51 }, (_, i) => binding({ id: `b-${i}`, senderId: `user-${i}` }));
  assert.equal(botChannelStoreSchema.safeParse({ version: 1, bindings: many }).success, false);
});
