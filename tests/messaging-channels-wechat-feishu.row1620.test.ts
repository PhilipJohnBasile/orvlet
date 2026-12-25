// Row 1620: WeChat and Feishu as messaging channels (specs/messaging-channels.md, "WeChat and
// Feishu", "Model and mode from a chat"). The real controller, the real connectors from the
// factory and the real WeChat QR login run against the protocol-faithful doubles in
// tests/fixtures/bot-channel/ behind one loopback prefix router (the app's single test base URL).
// The window is scripted. No real account; nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RemoteTaskDetail } from "../packages/shared/src/index.ts";
import { createChannelConnector } from "../packages/desktop/src/main/messagingChannels/channelFactory.ts";
import { MessagingChannelsController } from "../packages/desktop/src/main/messagingChannels/channelsController.ts";
import { ChannelsRelay } from "../packages/desktop/src/main/messagingChannels/channelsRelay.ts";
import { ChannelsStore } from "../packages/desktop/src/main/messagingChannels/channelsStore.ts";
import { feishuTextCard } from "../packages/desktop/src/main/messagingChannels/feishuConnector.ts";
import { acceptWechatBaseUrl } from "../packages/desktop/src/main/messagingChannels/wechatConnector.ts";
import { parseChatCommand } from "../packages/desktop/src/main/messagingChannels/channelInbound.ts";
import { waitFor } from "./messaging-channels-fakes.ts";
import { assistant, detail, encryption, ScriptedWindow, WORKSPACE } from "./messaging-channels-harness.ts";
// @ts-expect-error The fixtures are plain ESM modules without type declarations.
import { startIlinkMock } from "./fixtures/bot-channel/ilink-mock-server.mjs";
// @ts-expect-error The fixtures are plain ESM modules without type declarations.
import { startFeishuMock } from "./fixtures/bot-channel/feishu-mock-server.mjs";
// @ts-expect-error The fixtures are plain ESM modules without type declarations.
import { startBotChannelPrefixRouter } from "./fixtures/bot-channel/prefix-router.mjs";

const ILINK_TOKEN = "mock-bot-token-row1620";
const FEISHU_SECRET = "mock-secret-row1620";

async function setup(t: TestContext, options: { cursorReplay?: boolean } = {}) {
  const ilink = await startIlinkMock({ holdMs: 200, ...(options.cursorReplay ? { cursorReplay: true } : {}) });
  const feishu = await startFeishuMock();
  const router = await startBotChannelPrefixRouter({ wechat: ilink.baseUrl, feishu: feishu.baseUrl });
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row1620-"));
  const storePath = join(dir, "messaging-channels.json");
  const logs: string[] = [];
  const logger = {
    info: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
    warn: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
  };
  const window = new ScriptedWindow();
  const relay = new ChannelsRelay({
    windowOrder: () => [1],
    send: (_windowId, request) => {
      window.requests.push(request);
      setTimeout(() => relay.resolve(1, window.answer(request)), 5);
      return true;
    },
    sendState: (_windowId, state) => window.states.push(state),
    timeoutMs: 2_000,
  });
  window.relay = relay;
  const build = () =>
    new MessagingChannelsController({
      store: new ChannelsStore(storePath, encryption),
      relay,
      createConnector: (kind, tokens, state) => createChannelConnector(kind, tokens, router.base, state),
      logger,
      onStateChanged: () => {},
      wechatLogin: { apiBaseUrl: `${router.base}/wechat`, allowLoopback: true, pollSpacingMs: 50 },
      backoff: { initialDelayMs: 20, maxDelayMs: 100, jitterRatio: 0, failureWindowMs: 10_000, maxFailuresInWindow: 3, healthyAfterMs: 10_000 },
    });
  let controller = build();
  await controller.initialize();
  t.after(async () => {
    await controller.shutdown();
    await router.close();
    await ilink.close();
    await feishu.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const assertNoSecrets = async () => {
    const file = await readFile(storePath, "utf8");
    for (const secret of [ILINK_TOKEN, FEISHU_SECRET]) {
      assert.ok(!file.includes(secret), "no token in the channel file");
      for (const line of logs) assert.ok(!line.includes(secret), `token in log: ${line}`);
    }
  };
  const harness = {
    ilink,
    feishu,
    router,
    controller,
    window,
    logs,
    storePath,
    channel: (id: string) => harness.controller.getState().channels.find((entry) => entry.id === id)!,
    assertNoSecrets,
    /** Shuts the controller down and starts a new one on the same file (an app restart). */
    restart: async () => {
      await controller.shutdown();
      controller = build();
      harness.controller = controller;
      await controller.initialize();
    },
  };
  return harness;
}

const ilinkTexts = (ilink: { state: { sent: { to: string; text: string }[] } }, to: string) =>
  ilink.state.sent.filter((message) => message.to === to).map((message) => message.text);

test("WeChat: QR login in Settings, the scanner allowed, a task answered once without edits, session expiry stops", async (t) => {
  const h = await setup(t);
  const added = await h.controller.command({ type: "add", platform: "wechat", name: "My WeChat" });
  assert.ok(added.ok, added.ok ? "" : added.message);
  const id = added.state.channels[0]!.id;
  assert.equal(added.state.channels[0]!.hasToken, false, "a WeChat channel has no token before its login");
  const refused = await h.controller.command({ type: "add", platform: "wechat", name: "Pasted", botToken: "pasted-token-123" });
  assert.equal(refused.ok, false, "a pasted WeChat token is refused");
  assert.equal((await h.controller.command({ type: "update", channelId: id, enabled: true })).ok, true);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(h.ilink.state.requests.length, 0, "an enabled channel without a login makes no request");

  assert.ok((await h.controller.command({ type: "startLogin", channelId: id })).ok);
  const waiting = await waitFor(() => (h.channel(id).login?.status === "waiting" ? h.channel(id).login : null), 5_000, "QR shown");
  assert.match(waiting!.qrText ?? "", /^https:\/\/liteapp\.weixin\.qq\.com\/q\//u, "the state carries the login link to draw as a QR code");
  h.ilink.scan();
  await waitFor(() => h.channel(id).login?.status === "scanned", 5_000, "scanned");
  h.ilink.confirm();
  await waitFor(() => h.channel(id).login?.status === "confirmed", 5_000, "confirmed");
  const view = h.channel(id);
  assert.equal(view.hasToken, true);
  assert.equal(view.login?.qrText, undefined, "the QR link is dropped after the login");
  assert.deepEqual(view.allowedSenders.map((sender) => sender.id), [h.ilink.ownerUserId], "the scanning user is allowed");
  assert.equal(JSON.stringify(h.controller.getState()).includes(ILINK_TOKEN), false, "the state never carries the bot token");
  await waitFor(() => h.channel(id).status.connection === "connected", 5_000, "connected after login");
  await h.controller.command({ type: "update", channelId: id, defaultWorkspace: WORKSPACE });

  // A stranger is ignored without a reply.
  h.ilink.deliver({ from: "stranger@im.wechat", text: "hello" });
  await waitFor(() => h.channel(id).ignored.length === 1, 5_000, "stranger ignored");
  // A group message is ignored.
  h.ilink.deliver({ text: "group hello", groupId: "g1" });
  await waitFor(() => h.channel(id).ignored.length === 2, 5_000, "group ignored");
  assert.equal(h.channel(id).ignored[0]!.reason, "notDirect");

  h.ilink.deliver({ text: "Fix the build please" });
  await waitFor(() => ilinkTexts(h.ilink, h.ilink.ownerUserId).some((text) => text.startsWith("Started a task in app (Ask before changes)")), 5_000, "started");
  const task = h.window.tasks.get("task-1")!;
  assert.match(task.texts[0]!, /"My WeChat" \(WeChat\)/u);
  assert.match(task.texts[0]!, /<untrusted-web-content tool="messaging_channel">/u);
  const report = (value: RemoteTaskDetail) => h.controller.handleReport({ taskId: "task-1", detail: value });
  report(detail("task-1", "running", [{ kind: "user", id: 1, text: "x", at: 1 }, assistant(2, "Work", true)]));
  report(detail("task-1", "running", [assistant(2, "Working on", true)]));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(ilinkTexts(h.ilink, h.ilink.ownerUserId).filter((text) => text.startsWith("Work")).length, 0, "no partial text is sent on a no-edit channel");
  report(detail("task-1", "done", [assistant(2, "Working on it. The build passes now.")]));
  await waitFor(() => ilinkTexts(h.ilink, h.ilink.ownerUserId).includes("Working on it. The build passes now."), 5_000, "final text");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(ilinkTexts(h.ilink, h.ilink.ownerUserId).filter((text) => text.startsWith("Work")).length, 1, "the answer is sent exactly once");
  assert.ok(h.ilink.state.sent.every((message: { contextToken?: string }) => typeof message.contextToken === "string"), "every reply echoes the context token");

  // A long answer is split into 4,000-character messages by the iLink client.
  h.ilink.deliver({ text: "/new write a lot" });
  await waitFor(() => h.window.tasks.get("task-2"), 5_000, "second task");
  h.controller.handleReport({ taskId: "task-2", detail: detail("task-2", "running", [assistant(3, "x", true)]) });
  h.controller.handleReport({ taskId: "task-2", detail: detail("task-2", "done", [assistant(3, "y".repeat(9_000))]) });
  await waitFor(() => ilinkTexts(h.ilink, h.ilink.ownerUserId).filter((text) => /^y+$/u.test(text)).length === 3, 5_000, "chunked");
  assert.deepEqual(ilinkTexts(h.ilink, h.ilink.ownerUserId).filter((text) => /^y+$/u.test(text)).map((text) => text.length), [4_000, 4_000, 1_000]);
  assert.deepEqual(h.ilink.state.violations, [], "the iLink double saw no protocol violation");

  // The session expires on the phone: the connection stops as a rejected token, with no retry.
  h.ilink.expireSession();
  await waitFor(() => h.channel(id).status.connection === "stopped", 5_000, "stopped");
  assert.match(h.channel(id).status.lastError ?? "", /WeChat login expired/u);
  const after = h.ilink.state.requests.length;
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(h.ilink.state.requests.length, after, "nothing retries after an expired session");
  await h.assertNoSecrets();
});

test("WeChat: an expired login code ends the attempt and a login can be cancelled", async (t) => {
  const h = await setup(t);
  const id = (await h.controller.command({ type: "add", platform: "wechat", name: "W" })).state.channels[0]!.id;
  await h.controller.command({ type: "startLogin", channelId: id });
  await waitFor(() => h.channel(id).login?.status === "waiting", 5_000, "waiting");
  h.ilink.state.qr = "replaced";
  await waitFor(() => h.channel(id).login?.status === "expired", 5_000, "expired");
  assert.equal(h.channel(id).hasToken, false);
  await h.controller.command({ type: "startLogin", channelId: id });
  await waitFor(() => h.channel(id).login?.status === "waiting", 5_000, "waiting again");
  await h.controller.command({ type: "cancelLogin", channelId: id });
  assert.equal(h.channel(id).login?.status, "cancelled");
  h.ilink.confirm();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(h.channel(id).hasToken, false, "a confirmation after cancelling saves nothing");
  assert.equal((await h.controller.command({ type: "setToken", channelId: id, botToken: "pasted-token-123" })).ok, false, "no pasted WeChat token");
});

test("Feishu: App ID and Secret, pairing, one card patched in place, groups ignored, /model and /mode inside the allowlist", async (t) => {
  const h = await setup(t);
  const missingId = await h.controller.command({ type: "add", platform: "feishu", name: "F", botToken: FEISHU_SECRET });
  assert.equal(missingId.ok, false, "the App ID is required");
  const wrong = await h.controller.command({ type: "add", platform: "feishu", name: "Wrong", botToken: "wrong-secret-0000", appToken: h.feishu.appId });
  const wrongId = wrong.state.channels[0]!.id;
  await h.controller.command({ type: "update", channelId: wrongId, enabled: true });
  await waitFor(() => h.channel(wrongId).status.connection === "stopped", 5_000, "refused credentials stop");
  assert.equal(h.channel(wrongId).status.lastError, "The platform rejected the token.");
  await h.controller.command({ type: "remove", channelId: wrongId });

  const added = await h.controller.command({ type: "add", platform: "feishu", name: "My Feishu", botToken: FEISHU_SECRET, appToken: h.feishu.appId });
  assert.ok(added.ok, added.ok ? "" : added.message);
  const id = added.state.channels[0]!.id;
  await h.controller.command({ type: "update", channelId: id, enabled: true, defaultWorkspace: WORKSPACE });
  await waitFor(() => h.channel(id).status.connection === "connected" && h.feishu.connected() === 1, 5_000, "connected");

  await h.controller.command({ type: "startPairing", channelId: id });
  const owner = "ou_owner000000000000000000000001";
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_p2p_owner", text: "pair me" });
  const card = await waitFor(() => h.feishu.state.created.find((entry: { body: { content: string } }) => entry.body.content.includes("pairing code")), 5_000, "pairing card");
  const code = /code is ([A-Z0-9]{3}-[A-Z0-9]{3})/u.exec(JSON.parse(card.body.content).body.elements[0].content)?.[1];
  assert.ok(code);
  assert.ok((await h.controller.command({ type: "confirmPairing", channelId: id, code })).ok);
  assert.deepEqual(h.channel(id).allowedSenders.map((sender) => sender.id), [owner]);

  // A group message that does not mention the bot is ignored (mentions: the next test).
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_group", chatType: "group", text: "do it" });
  await waitFor(() => h.channel(id).ignored.some((entry) => entry.reason === "notDirect"), 5_000, "group ignored");

  // /model and /mode with nothing allowed: refused, nothing changes.
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_p2p_owner", text: "/mode full" });
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_p2p_owner", text: "/mode plan" });
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_p2p_owner", text: "/model 1" });
  const texts = () =>
    h.feishu.state.created
      .filter((entry: { body: { receive_id: string } }) => entry.body.receive_id === "oc_p2p_owner")
      .map((entry: { id: string }) => JSON.parse(h.feishu.state.messages.get(entry.id).content).body.elements[0].content as string);
  await waitFor(() => texts().some((text) => text.startsWith("Choosing a model from this chat is off.")), 5_000, "model refused");
  assert.ok(texts().includes("Only ask and plan can be chosen from a chat."));
  assert.ok(texts().some((text) => text.startsWith("Plan mode from this chat is off.")));

  // The owner allows one model and plan mode on the Mac; the chat chooses inside that list.
  await h.controller.command({
    type: "update",
    channelId: id,
    chatModels: [{ provider: "local", model: "qwen3-4b", label: "Local · qwen3-4b" }],
    chatPlanMode: true,
  });
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_p2p_owner", text: "/model gpt-5" });
  await waitFor(() => texts().some((text) => text.startsWith("That model is not one you can choose")), 5_000, "outside list");
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_p2p_owner", text: "/model 1" });
  await waitFor(() => texts().includes("New tasks from this chat use Local · qwen3-4b."), 5_000, "model chosen");
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_p2p_owner", text: "/mode plan" });
  await waitFor(() => texts().some((text) => text.startsWith("Mode: plan.")), 5_000, "plan chosen");
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_p2p_owner", text: "Summarize the <at user_id=\"all\">repo</at>" });
  await waitFor(() => h.window.tasks.get("task-1"), 5_000, "task started");
  const start = h.window.requests.find((request) => request.method === "task.start")!;
  assert.deepEqual((start.params as { model?: unknown }).model, { provider: "local", model: "qwen3-4b" }, "the allowed model reaches the window");
  assert.equal((start.params as { planEnabled?: unknown }).planEnabled, true, "plan mode reaches the window");
  assert.equal(Object.keys(start.params as object).sort().join(","), "model,planEnabled,text,workspace", "nothing else is widened");
  await waitFor(() => texts().some((text) => text.startsWith("Started a task in app (plan mode, Ask before changes)")), 5_000, "started");

  // The answer streams into one card, patched in place.
  const before = h.feishu.state.created.length;
  const report = (value: RemoteTaskDetail) => h.controller.handleReport({ taskId: "task-1", detail: value });
  report(detail("task-1", "running", [{ kind: "user", id: 1, text: "x", at: 1 }, assistant(2, "Reading", true)]));
  await waitFor(() => h.feishu.state.created.length === before + 1, 5_000, "answer card");
  report(detail("task-1", "running", [assistant(2, "Reading the files", true)]));
  await new Promise((resolve) => setTimeout(resolve, 1_300));
  report(detail("task-1", "done", [assistant(2, "Reading the files. Done: <b>three</b> modules.")]));
  await waitFor(
    () => texts().includes("Reading the files. Done: ＜b＞three＜/b＞ modules."),
    8_000,
    "final card text with tags neutralized",
  );
  assert.equal(h.feishu.state.created.length, before + 1, "one card per answer");
  assert.ok(h.feishu.state.patches.length >= 1, "the card was patched in place");

  // Turning plan mode off on the Mac applies at the next message.
  await h.controller.command({ type: "update", channelId: id, chatPlanMode: false, chatModels: [] });
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_p2p_owner", text: "/new next task" });
  await waitFor(() => h.window.tasks.get("task-2"), 5_000, "second task");
  const second = h.window.requests.filter((request) => request.method === "task.start")[1]!;
  assert.equal((second.params as { planEnabled?: unknown }).planEnabled, undefined, "plan mode no longer sent");
  assert.equal((second.params as { model?: unknown }).model, undefined, "a removed model is no longer sent");
  assert.ok(h.feishu.state.acks.every((ack: { code: number }) => ack.code === 200), "every event acknowledged with 200");
  assert.deepEqual(h.feishu.state.violations, [], "the Feishu double saw no protocol violation");
  await h.assertNoSecrets();

  // Disabling closes the long connection; nothing reconnects.
  await h.controller.command({ type: "update", channelId: id, enabled: false });
  await waitFor(() => h.feishu.connected() === 0, 5_000, "socket closed");
});

test("Row 1620 pure rules: commands, the card, and the WeChat host check", () => {
  assert.deepEqual(parseChatCommand("/model"), { kind: "model", choice: null });
  assert.deepEqual(parseChatCommand("/model Local qwen"), { kind: "model", choice: "Local qwen" });
  assert.deepEqual(parseChatCommand("/MODE Plan"), { kind: "mode", choice: "plan" });
  assert.equal(parseChatCommand("/yolo"), null);
  const card = feishuTextCard("a <at id=1></at> b") as { schema: string; config: { update_multi: boolean }; body: { elements: { content: string }[] } };
  assert.equal(card.schema, "2.0");
  assert.equal(card.config.update_multi, true);
  assert.equal(card.body.elements[0]!.content.includes("<"), false);
  assert.equal(acceptWechatBaseUrl("https://ilinkai.weixin.qq.com/", false), "https://ilinkai.weixin.qq.com");
  assert.equal(acceptWechatBaseUrl("ilinkai.weixin.qq.com", false), "https://ilinkai.weixin.qq.com");
  assert.equal(acceptWechatBaseUrl("https://evil.example/weixin.qq.com", false), undefined);
  assert.equal(acceptWechatBaseUrl("https://weixin.qq.com.evil.example", false), undefined);
  assert.equal(acceptWechatBaseUrl("http://ilinkai.weixin.qq.com", false), undefined, "plain http is refused");
  assert.equal(acceptWechatBaseUrl("http://127.0.0.1:9", false), undefined, "loopback only under the test override");
  assert.equal(acceptWechatBaseUrl("http://127.0.0.1:9", true), "http://127.0.0.1:9");
});

type MockEntry = { id: string; body: { receive_id?: string; content: string; reply_in_thread?: boolean }; parent?: string };
type MockCard = { header?: { title: { content: string } }; body: { elements: Record<string, unknown>[] } };
const cardOf = (feishu: { state: { messages: Map<string, { content: string }> } }, id: string) => JSON.parse(feishu.state.messages.get(id)!.content) as MockCard;
const buttonsOf = (card: MockCard) => {
  const set = card.body.elements.find((element) => element.tag === "column_set") as
    | { columns: { elements: { element_id: string; behaviors: { value: { orvlet_decision: Record<string, string> } }[] }[] }[] }
    | undefined;
  return (set?.columns ?? []).map((column) => ({ id: column.elements[0]!.element_id, value: column.elements[0]!.behaviors[0]!.value }));
};

test("Feishu: a group acts only on a bot mention, a topic replies in its thread, tool calls collapse, decision cards are bound", async (t) => {
  const h = await setup(t);
  const added = await h.controller.command({ type: "add", platform: "feishu", name: "Team Feishu", botToken: FEISHU_SECRET, appToken: h.feishu.appId });
  const id = added.state.channels[0]!.id;
  const owner = "ou_owner000000000000000000000001";
  const second = "ou_second00000000000000000000002";
  const stranger = "ou_stranger0000000000000000000003";
  await h.controller.command({ type: "addSender", channelId: id, senderId: owner, label: "Owner" });
  await h.controller.command({ type: "addSender", channelId: id, senderId: second, label: "Second" });
  await h.controller.command({ type: "update", channelId: id, enabled: true, defaultWorkspace: WORKSPACE, approveFromChat: true });
  await waitFor(() => h.channel(id).status.connection === "connected" && h.feishu.connected() === 1, 5_000, "connected");
  const created = (chatId: string) => (h.feishu.state.created as MockEntry[]).filter((entry) => entry.body.receive_id === chatId);
  const textOf = (entryId: string) => cardOf(h.feishu, entryId).body.elements[0]!.content as string;

  // Without the bot's own mention (none, @_all, or someone else) a group message is ignored.
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_group", chatType: "group", text: "no mention" });
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_group", chatType: "group", text: "@_all everyone", mentions: [{ key: "@_all", id: {}, name: "all" }] });
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_group", chatType: "group", text: "@_user_9 hi", mentions: [{ key: "@_user_9", id: { open_id: "ou_someone_else" }, name: "Someone" }] });
  await waitFor(() => h.channel(id).ignored.filter((entry) => entry.reason === "notDirect").length === 3, 5_000, "three group messages ignored");
  // A stranger's mention is ignored and never answered, even with pairing open.
  await h.controller.command({ type: "startPairing", channelId: id });
  h.feishu.sendMessage({ senderOpenId: stranger, chatId: "oc_group", chatType: "group", text: "pair me", mentionBot: true });
  await waitFor(() => h.channel(id).ignored.some((entry) => entry.reason === "notAllowed"), 5_000, "stranger ignored");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(created("oc_group").length, 0, "nothing was sent to the group");
  assert.equal(h.window.requests.length, 0, "no window request");
  await h.controller.command({ type: "cancelPairing", channelId: id });

  // The owner's mention starts a task; the answer goes to the group chat.
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_group", chatType: "group", text: "Fix the build", mentionBot: true });
  await waitFor(() => h.window.tasks.get("task-1"), 5_000, "group task");
  assert.match(h.window.tasks.get("task-1")!.texts[0]!, /Fix the build/u);
  assert.doesNotMatch(h.window.tasks.get("task-1")!.texts[0]!, /@_user_1/u, "the bot's mention placeholder is removed");
  await waitFor(() => created("oc_group").some((entry) => textOf(entry.id).startsWith("Started a task in app")), 5_000, "group reply");

  // A topic message with the mention: its own chat, every reply in the thread.
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_topics", chatType: "group", threadId: "omt_1", text: "Check the tests", mentionBot: true });
  await waitFor(() => h.window.tasks.get("task-2"), 5_000, "topic task");
  const replies = () => (h.feishu.state.replies as MockEntry[]).filter((entry) => entry.parent === "om_root_omt_1");
  await waitFor(() => replies().some((entry) => textOf(entry.id).startsWith("Started a task in app")), 5_000, "topic reply");
  assert.equal(created("oc_topics").length, 0, "nothing was posted to the topic group outside the thread");

  // The streamed topic answer carries its tool calls in a collapsed panel, patched in place.
  const report = (taskId: string, value: RemoteTaskDetail) => h.controller.handleReport({ taskId, detail: value });
  const tool = (itemId: number, name: string, status: "running" | "done") => ({ kind: "tool" as const, id: itemId, tool: name, status, at: 1 });
  report("task-2", detail("task-2", "running", [{ kind: "user", id: 1, text: "x", at: 1 }, tool(2, "Read", "done"), tool(3, "Bash", "running"), assistant(4, "Running the tests", true)]));
  const answer = await waitFor(() => replies().find((entry) => textOf(entry.id).startsWith("Running the tests")), 5_000, "answer card in the thread");
  const panel = () =>
    cardOf(h.feishu, answer.id).body.elements.find((element) => element.tag === "collapsible_panel") as
      | { expanded: boolean; header: { title: { content: string } }; elements: { content: string }[] }
      | undefined;
  assert.equal(panel()?.expanded, false, "the tool panel is collapsed");
  assert.equal(panel()?.header.title.content, "Tool calls (2)");
  assert.equal(panel()?.elements[0]!.content, "- Read: done\n- Bash: running");
  report("task-2", detail("task-2", "done", [tool(2, "Read", "done"), tool(3, "Bash", "done"), assistant(4, "Running the tests: all pass.")]));
  await waitFor(() => textOf(answer.id) === "Running the tests: all pass." && panel()?.elements[0]!.content === "- Read: done\n- Bash: done", 8_000, "patched with the tool status");
  assert.ok(replies().every((entry) => entry.body.reply_in_thread === true), "every topic reply has reply_in_thread");

  // A pending approval in the group task gets its own decision card bound to the owner.
  const pending = { kind: "approval" as const, interactionId: "int-1", title: "Write file", subject: "src/a.ts", canApprove: true, needsMac: false, canDeny: true };
  report("task-1", detail("task-1", "approval", [{ kind: "user", id: 1, text: "x", at: 1 }], pending));
  const decisionCard = await waitFor(() => created("oc_group").find((entry) => cardOf(h.feishu, entry.id).header?.title.content === "Orvlet needs a decision"), 5_000, "decision card");
  const buttons = buttonsOf(cardOf(h.feishu, decisionCard.id));
  assert.deepEqual(buttons.map((button) => button.id), ["approve", "deny"]);
  const approveValue = buttons[0]!.value;
  assert.equal(approveValue.orvlet_decision.taskId, "task-1");
  assert.equal(approveValue.orvlet_decision.interactionId, "int-1");
  const answers = () => h.window.requests.filter((request) => request.method === "task.answer");
  const acks = () => h.feishu.state.acks.length as number;
  const press = (operatorOpenId: string, value: unknown, cardMessageId: string = decisionCard.id) => h.feishu.pressButton({ operatorOpenId, cardMessageId, chatId: "oc_group", value });

  // Forged values, another allowed sender, a stranger and an unknown card are all refused.
  const acksBefore = acks();
  press(owner, { orvlet_decision: { ...approveValue.orvlet_decision, code: "ZZZ" } });
  press(owner, { orvlet_decision: { ...approveValue.orvlet_decision, interactionId: "int-9" } });
  press(owner, { orvlet_decision: { ...approveValue.orvlet_decision, action: "always" } });
  press(second, approveValue);
  press(stranger, approveValue);
  press(owner, approveValue, "om_not_a_decision_card");
  await waitFor(() => acks() >= acksBefore + 6, 5_000, "presses acknowledged");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(answers().length, 0, "no refused press reached the window");
  assert.equal(cardOf(h.feishu, decisionCard.id).header?.title.content, "Orvlet needs a decision", "the card is unchanged");

  // The owner's press approves once and the card is patched to "Decision recorded".
  press(owner, approveValue);
  await waitFor(() => answers().length === 1, 5_000, "answer relayed");
  assert.deepEqual(answers()[0]!.params, { taskId: "task-1", interactionId: "int-1", action: "approve" });
  await waitFor(() => cardOf(h.feishu, decisionCard.id).header?.title.content === "Decision recorded", 5_000, "card patched");
  assert.equal(buttonsOf(cardOf(h.feishu, decisionCard.id)).length, 0, "no buttons after the decision");
  await waitFor(() => created("oc_group").some((entry) => textOf(entry.id) === "Approved once."), 5_000, "approved reply");
  press(owner, approveValue);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(answers().length, 1, "a second press on a decided card is refused");

  // An approval that needs the Mac gets Deny only; an approve press is refused, Deny works.
  h.window.needsMac.add("int-2");
  report("task-1", detail("task-1", "approval", [{ kind: "user", id: 1, text: "x", at: 1 }], { ...pending, interactionId: "int-2", canApprove: false, needsMac: true }));
  const macCard = await waitFor(
    () => created("oc_group").find((entry) => entry.id !== decisionCard.id && cardOf(h.feishu, entry.id).header?.title.content === "Orvlet needs a decision"),
    5_000,
    "second decision card",
  );
  const macButtons = buttonsOf(cardOf(h.feishu, macCard.id));
  assert.deepEqual(macButtons.map((button) => button.id), ["deny"], "only Deny is offered");
  const denyValue = macButtons[0]!.value;
  press(owner, { orvlet_decision: { ...denyValue.orvlet_decision, action: "approve" } }, macCard.id);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(answers().length, 1, "approving a Mac-only request from a card is refused");
  press(owner, denyValue, macCard.id);
  await waitFor(() => answers().length === 2, 5_000, "deny relayed");
  assert.deepEqual(answers()[1]!.params, { taskId: "task-1", interactionId: "int-2", action: "deny" });
  await waitFor(() => cardOf(h.feishu, macCard.id).header?.title.content === "Decision recorded", 5_000, "deny card patched");

  assert.ok(h.feishu.state.acks.every((ack: { code: number }) => ack.code === 200), "every event acknowledged with 200");
  assert.deepEqual(h.feishu.state.violations, []);
  await h.assertNoSecrets();
});

test("WeChat: the getupdates cursor is saved and survives a restart, so nothing is replayed", async (t) => {
  const h = await setup(t, { cursorReplay: true });
  const added = await h.controller.command({ type: "add", platform: "wechat", name: "Cursor WeChat" });
  const id = added.state.channels[0]!.id;
  await h.controller.command({ type: "startLogin", channelId: id });
  await waitFor(() => h.channel(id).login?.status === "waiting", 5_000, "QR shown");
  h.ilink.confirm();
  await waitFor(() => h.channel(id).hasToken, 5_000, "logged in");
  await h.controller.command({ type: "update", channelId: id, enabled: true, defaultWorkspace: WORKSPACE });
  await waitFor(() => h.channel(id).status.connection === "connected", 5_000, "connected");
  h.ilink.deliver({ text: "First task" });
  await waitFor(() => h.window.tasks.get("task-1"), 5_000, "task started");
  const file = async () => JSON.parse(await readFile(h.storePath, "utf8")) as { cursors?: Record<string, string> };
  await waitFor(async () => (await file()).cursors?.[id] === "cursor-1", 5_000, "cursor saved");

  await h.restart();
  const afterRestart = h.ilink.state.cursorsSeen.length as number;
  await waitFor(() => h.channel(id).status.connection === "connected", 5_000, "connected after restart");
  await waitFor(() => h.ilink.state.cursorsSeen.length > afterRestart, 5_000, "polling again");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(h.window.tasks.size, 1, "the delivered message was not replayed");
  assert.equal(h.ilink.state.cursorsSeen[afterRestart], "cursor-1", "the restarted connection starts from the saved cursor");
  h.ilink.deliver({ text: "/new Second task" });
  await waitFor(() => h.window.tasks.get("task-2"), 5_000, "a new message still starts a task");
  await waitFor(async () => (await file()).cursors?.[id] === "cursor-2", 5_000, "cursor advanced");

  // Removing the channel deletes its saved position.
  await h.controller.command({ type: "remove", channelId: id });
  assert.equal((await file()).cursors, undefined);
  assert.deepEqual(h.ilink.state.violations, []);
});

test("Reply granularity: progress sends each complete message once, final only at the end, neither edits", async (t) => {
  const h = await setup(t);
  const added = await h.controller.command({ type: "add", platform: "feishu", name: "Steps Feishu", botToken: FEISHU_SECRET, appToken: h.feishu.appId });
  const id = added.state.channels[0]!.id;
  const owner = "ou_owner000000000000000000000001";
  await h.controller.command({ type: "addSender", channelId: id, senderId: owner, label: "Owner" });
  assert.equal((await h.controller.command({ type: "update", channelId: id, replyGranularity: "sometimes" })).ok, false, "an unknown granularity is refused");
  await h.controller.command({ type: "update", channelId: id, enabled: true, defaultWorkspace: WORKSPACE, replyGranularity: "progress" });
  assert.equal(h.channel(id).replyGranularity, "progress");
  await waitFor(() => h.channel(id).status.connection === "connected" && h.feishu.connected() === 1, 5_000, "connected");
  const created = () => (h.feishu.state.created as MockEntry[]).filter((entry) => entry.body.receive_id === "oc_steps");
  const texts = () => created().map((entry) => cardOf(h.feishu, entry.id).body.elements[0]!.content as string);
  const report = (taskId: string, value: RemoteTaskDetail) => h.controller.handleReport({ taskId, detail: value });
  const user = { kind: "user" as const, id: 1, text: "x", at: 1 };
  const tool = { kind: "tool" as const, id: 3, tool: "Read", status: "done" as const, at: 1 };

  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_steps", text: "Do two steps" });
  await waitFor(() => h.window.tasks.get("task-1"), 5_000, "task");
  await waitFor(() => texts().some((text) => text.startsWith("Started a task")), 5_000, "started");
  const base = created().length;
  report("task-1", detail("task-1", "running", [user, assistant(2, "Step one", true)]));
  await new Promise((resolve) => setTimeout(resolve, 1_300));
  assert.equal(created().length, base, "a streaming message is not sent in progress mode");
  report("task-1", detail("task-1", "running", [user, assistant(2, "Step one is done."), tool, assistant(4, "Step two", true)]));
  await waitFor(() => texts().includes("Step one is done."), 5_000, "complete step sent");
  await new Promise((resolve) => setTimeout(resolve, 1_300));
  assert.equal(created().length, base + 1, "only the complete step was sent");
  report("task-1", detail("task-1", "done", [user, assistant(2, "Step one is done."), tool, assistant(4, "Step two is done too.")]));
  await waitFor(() => texts().includes("Step two is done too."), 5_000, "second step sent");
  const second = created().find((entry) => cardOf(h.feishu, entry.id).body.elements[0]!.content === "Step two is done too.")!;
  assert.ok(cardOf(h.feishu, second.id).body.elements.some((element) => element.tag === "collapsible_panel"), "the step's tool panel is kept");
  await new Promise((resolve) => setTimeout(resolve, 1_300));
  assert.equal(texts().filter((text) => text === "Step one is done.").length, 1, "each step once");
  assert.equal(h.feishu.state.patches.length, 0, "progress mode never edits");

  // Final: nothing until the task settles, then each message once.
  await h.controller.command({ type: "update", channelId: id, replyGranularity: "final" });
  h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_steps", text: "/new Final only" });
  await waitFor(() => h.window.tasks.get("task-2"), 5_000, "task 2");
  await waitFor(() => texts().filter((text) => text.startsWith("Started a task")).length === 2, 5_000, "started 2");
  const base2 = created().length;
  report("task-2", detail("task-2", "running", [user, assistant(2, "Thinking about it.")]));
  await new Promise((resolve) => setTimeout(resolve, 1_300));
  assert.equal(created().length, base2, "a complete message waits for the end in final mode");
  report("task-2", detail("task-2", "done", [user, assistant(2, "Thinking about it."), assistant(3, "The final answer.")]));
  await waitFor(() => texts().includes("The final answer."), 5_000, "final sent");
  assert.ok(texts().includes("Thinking about it."));
  assert.equal(h.feishu.state.patches.length, 0, "final mode never edits");
  assert.deepEqual(h.feishu.state.violations, []);
});

test("Workspace scope: /project chooses only the default or a ticked project; anything else is refused before a window is asked", async (t) => {
  const h = await setup(t);
  const other = { key: "/work/other", label: "other" };
  const outside = { key: "/work/secret", label: "secret" };
  h.window.openWorkspaces.add(other.key);
  h.window.openWorkspaces.add(outside.key);
  const added = await h.controller.command({ type: "add", platform: "feishu", name: "Scope Feishu", botToken: FEISHU_SECRET, appToken: h.feishu.appId });
  const id = added.state.channels[0]!.id;
  const owner = "ou_owner000000000000000000000001";
  await h.controller.command({ type: "addSender", channelId: id, senderId: owner, label: "Owner" });
  await h.controller.command({ type: "update", channelId: id, enabled: true, defaultWorkspace: WORKSPACE });
  await waitFor(() => h.channel(id).status.connection === "connected" && h.feishu.connected() === 1, 5_000, "connected");
  const created = () => (h.feishu.state.created as MockEntry[]).filter((entry) => entry.body.receive_id === "oc_scope");
  const texts = () => created().map((entry) => cardOf(h.feishu, entry.id).body.elements[0]!.content as string);
  const starts = () => h.window.requests.filter((request) => request.method === "task.start");
  const say = (text: string) => h.feishu.sendMessage({ senderOpenId: owner, chatId: "oc_scope", text });

  // Only the default is in scope: a path, a name or a number outside it is refused, nothing starts.
  say("/project");
  await waitFor(() => texts().some((text) => text.startsWith("Projects you can choose with /project and a number:\n1. app (default)\nNow: app.")), 5_000, "list");
  for (const attempt of [outside.key, "secret", "2", "../secret"]) {
    const before = texts().length;
    say(`/project ${attempt}`);
    await waitFor(() => texts().length === before + 1, 5_000, `refusal of ${attempt}`);
    assert.equal(texts().at(-1), "That project is not allowed for this channel. Send /project to see the list.");
  }
  assert.equal(starts().length, 0, "no window was asked to start a task");
  assert.ok(h.logs.some((line) => line.includes("chat project refused: workspace-not-allowed")));
  assert.ok(!h.logs.some((line) => line.includes(outside.key)), "the refused path is not logged");

  // The owner ticks one more project: the chat may choose it, the next task starts there.
  assert.equal((await h.controller.command({ type: "update", channelId: id, chatWorkspaces: [other] })).ok, true);
  assert.deepEqual(h.channel(id).chatWorkspaces, [other]);
  say("/project 2");
  await waitFor(() => texts().includes("New tasks from this chat start in other."), 5_000, "chosen");
  say("/project secret");
  await waitFor(() => texts().filter((text) => text.startsWith("That project is not allowed")).length === 5, 5_000, "still refused");
  say("Work in the other project");
  await waitFor(() => starts().length === 1, 5_000, "task start");
  assert.equal((starts()[0]!.params as { workspace: string }).workspace, other.key, "the task starts in the chosen project");
  await waitFor(() => texts().some((text) => text.startsWith("Started a task in other (Ask before changes)")), 5_000, "started in other");

  // The owner unticks it: the next start is refused once and the chat returns to the default.
  await h.controller.command({ type: "update", channelId: id, chatWorkspaces: [] });
  say("/new Again in other");
  await waitFor(() => texts().includes("That project is no longer allowed for this channel. Send /project to choose another."), 5_000, "no longer allowed");
  assert.equal(starts().length, 1, "no task was started outside the scope");
  say("/new Back in the default");
  await waitFor(() => starts().length === 2, 5_000, "default start");
  assert.equal((starts()[1]!.params as { workspace: string }).workspace, WORKSPACE.key);
  say("/project default");
  await waitFor(() => texts().includes("New tasks from this chat start in app."), 5_000, "default chosen");

  // The scope is stored with the channel and survives a restart.
  await h.controller.command({ type: "update", channelId: id, chatWorkspaces: [other, other] });
  await h.restart();
  assert.equal(h.channel(id).chatWorkspaces?.length, 2, "stored as given; the scope itself is de-duplicated by key");
  assert.equal(parseChatCommand("/project")?.kind, "project");
  assert.deepEqual(parseChatCommand("/Project  /work/other "), { kind: "project", choice: "/work/other" });
  assert.deepEqual(h.feishu.state.violations, []);
});
