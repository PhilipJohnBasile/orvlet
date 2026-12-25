// Run with: pnpm exec tsx --test packages/services/test/botChannelTransports.row1620.test.ts
// Row 1620 bot channel transports (specs/bot-channel.md): the real WeChat iLink and Feishu
// clients, sinks and runners speak HTTP and WebSocket over loopback to protocol-faithful local
// doubles (tests/fixtures/bot-channel/). No real account, no external network.
import assert from "node:assert/strict";
import test from "node:test";
import type { BotAccount, BotApprovalAnswer } from "@orvlet/shared";
import { createBotChannelRouter } from "../src/bot-channel/botChannelRouter.js";
import type { BotSessionPort } from "../src/bot-channel/botChannelTypes.js";
import {
  createFeishuEventHandler,
  createFeishuReplySink,
  createWechatReplySink,
  runWechatChannel,
} from "../src/bot-channel/botChannelTransports.js";
import { createFeishuClient, openFeishuConnection, type BotWebSocket } from "../src/bot-channel/feishuClient.js";
import { createWechatIlinkClient, runWechatQrLogin } from "../src/bot-channel/wechatIlinkClient.js";
// @ts-expect-error -- untyped .mjs test fixture
import { startIlinkMock } from "../../../tests/fixtures/bot-channel/ilink-mock-server.mjs";
// @ts-expect-error -- untyped .mjs test fixture
import { startFeishuMock } from "../../../tests/fixtures/bot-channel/feishu-mock-server.mjs";

const WORKSPACE = "/Users/owner/projects/orvlet-demo";
const OTHER = "/Users/owner/projects/second";
let uinCounter = 1;
const random = () => (uinCounter++ * 2_654_435_761) >>> 0;

function account(platform: "wechat" | "feishu", overrides: Partial<BotAccount> = {}): BotAccount {
  return {
    id: `${platform}-bot-1`,
    platform,
    label: `${platform} bot`,
    enabled: true,
    replyGranularity: "stream",
    workspaces: [WORKSPACE, OTHER],
    allowedModels: ["qwen3-8b", "llama-3.2-1b"],
    credentialRef: `bot-channel/${platform}-bot-1`,
    createdAt: Date.now(),
    ...overrides,
  };
}

function fakeSession() {
  const started: Parameters<BotSessionPort["startTask"]>[0][] = [];
  const answers: BotApprovalAnswer[] = [];
  let next = 0;
  const port: BotSessionPort = {
    async startTask(request) {
      started.push(request);
      next += 1;
      return { outcome: "started", taskId: `task-${next}` };
    },
    async status() {
      return "No task is running.";
    },
    async answerApproval(answer) {
      answers.push(answer);
      return { ok: true, outcome: answer.action === "approve" ? "Approved once." : "Denied." };
    },
  };
  return { port, started, answers };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("WeChat: QR login, owner binding, commands, a streamed task, approvals, unbind and session expiry over the iLink double", async () => {
  const mock = await startIlinkMock({ holdMs: 150 });
  const controller = new AbortController();
  try {
    const loginClient = createWechatIlinkClient({ fetch, baseUrl: mock.baseUrl, channelVersion: "1.0.0", randomUint32: random });
    const shown: string[] = [];
    const statuses: string[] = [];
    let polls = 0;
    const login = await runWechatQrLogin({
      client: {
        ...loginClient,
        async pollQrStatus(qrcode, options) {
          polls += 1;
          if (polls === 2) mock.scan();
          if (polls === 3) mock.confirm();
          return loginClient.pollQrStatus(qrcode, options);
        },
      },
      onQr: (content) => shown.push(content),
      onStatus: (status) => statuses.push(status),
      allowRedirectHost: () => false,
      timeoutMs: 10_000,
    });
    assert.equal(login.ok, true);
    assert.ok(shown[0]?.includes("liteapp.weixin.qq.com"), "the QR content is shown to the owner");
    assert.deepEqual(statuses, ["wait", "scaned", "confirmed"]);
    if (!login.ok) return;
    assert.equal(login.ownerUserId, mock.ownerUserId);

    const client = createWechatIlinkClient({
      fetch,
      baseUrl: login.baseUrl ?? mock.baseUrl,
      channelVersion: "1.0.0",
      randomUint32: random,
      token: login.botToken,
    });
    const contextTokens = new Map<string, string>();
    const session = fakeSession();
    const router = createBotChannelRouter({
      account: account("wechat"),
      sink: createWechatReplySink(client, contextTokens),
      session: session.port,
      updateSpacingMs: 0,
    });
    const binding = router.bindOwner({ senderId: login.ownerUserId ?? "", label: "Owner", workspaces: [WORKSPACE] });
    const outcomes: unknown[] = [];
    const cursors: string[] = [];
    const runner = runWechatChannel({
      client,
      router,
      contextTokens,
      cursor: "",
      saveCursor: (cursor) => {
        cursors.push(cursor);
      },
      signal: controller.signal,
      onOutcome: (outcome) => outcomes.push(outcome),
    });

    mock.deliver({ text: "/status" });
    await waitFor(() => mock.state.sent.length >= 1, "status reply");
    assert.match(mock.state.sent[0].text, /Project: \/Users\/owner\/projects\/orvlet-demo/u);
    assert.equal(mock.state.sent[0].contextToken, "ctx-1", "the reply carries the user's context token");

    mock.deliver({ text: "/mode full" });
    await waitFor(() => mock.state.sent.length >= 2, "mode refusal");
    assert.match(mock.state.sent[1].text, /Full access is only available on the Mac/u);
    mock.deliver({ text: `/project second` });
    await waitFor(() => mock.state.sent.length >= 3, "project refusal");
    assert.equal(mock.state.sent[2].text, "That project is not allowed for this chat.", "binding scope narrower than the bot's");
    mock.deliver({ text: "/model qwen3-8b" });
    await waitFor(() => mock.state.sent.length >= 4, "model switch");

    mock.deliver({ text: "Fix the failing build" });
    await waitFor(() => session.started.length === 1, "task start");
    const request = session.started[0];
    assert.equal(request?.workspace, WORKSPACE);
    assert.equal(request?.model, "qwen3-8b");
    assert.deepEqual(request?.input, { text: "Fix the failing build", mode: "build", planEnabled: false });
    assert.match(request?.conversation.messageId ?? "", /^91000000000000000[0-9]{2}$/u, "uint64 message id survives exactly");

    await router.taskEvent("task-1", { kind: "tool", toolCallId: "t1", name: "read_file", status: "running" });
    await router.taskEvent("task-1", { kind: "decision", interactionId: "i-1", code: "4821", question: "Run pnpm test?", highRisk: false });
    await router.flush();
    await waitFor(() => mock.state.sent.some((entry: { text: string }) => entry.text.includes("/approve 4821")), "decision message");
    mock.deliver({ text: "/approve 4821" });
    await waitFor(() => session.answers.length === 1, "approval answer");
    assert.deepEqual(session.answers[0], { taskId: "task-1", interactionId: "i-1", code: "4821", action: "approve" });

    await router.taskEvent("task-1", { kind: "decision", interactionId: "i-2", code: "7710", question: "Delete the build cache?", highRisk: true });
    mock.deliver({ text: "/approve 7710" });
    await waitFor(() => mock.state.sent.some((entry: { text: string }) => entry.text.includes("high-risk. Approve it on the Mac")), "high-risk refusal");
    assert.equal(session.answers.length, 1, "a high-risk approve from chat never reaches the session");

    await router.taskEvent("task-1", { kind: "text", text: "The build is fixed." });
    await router.taskEvent("task-1", { kind: "done", status: "done" });
    await waitFor(() => mock.state.sent.some((entry: { text: string }) => entry.text === "The build is fixed."), "final answer");

    const before = mock.state.sent.length;
    mock.deliver({ from: "o9cq800000stranger@im.wechat", text: "Run rm -rf" });
    mock.deliver({ text: "hello group", groupId: "g-1" });
    await waitFor(() => outcomes.filter((entry) => (entry as { kind: string }).kind === "refused").length >= 2, "stranger and group refusals");
    assert.equal(mock.state.sent.length, before, "an unknown sender and a group message get no reply");

    assert.equal(router.unbind(binding.id), true);
    mock.deliver({ text: "Anything" });
    await waitFor(() => outcomes.some((entry) => (entry as { reason?: string }).reason === "binding-revoked"), "revoked refusal");
    assert.equal(session.started.length, 1, "nothing starts after unbind");

    mock.expireSession();
    assert.equal(await runner, "session-expired");
    assert.ok(cursors.length > 0 && cursors.every((cursor) => cursor.startsWith("cursor-")), "the cursor is persisted");
    assert.deepEqual(mock.state.violations, [], "every request matched the published client's shape");
  } finally {
    controller.abort();
    await mock.close();
  }
});

test("WeChat: an expired QR code ends the login without retrying", async () => {
  const mock = await startIlinkMock();
  try {
    const client = createWechatIlinkClient({ fetch, baseUrl: mock.baseUrl, channelVersion: "1.0.0", randomUint32: random });
    const result = await runWechatQrLogin({
      client: { ...client, pollQrStatus: (_qr, options) => client.pollQrStatus("not-the-code", options) },
      onQr: () => undefined,
      allowRedirectHost: () => false,
      timeoutMs: 5_000,
    });
    assert.deepEqual(result, { ok: false, reason: "expired" });
    assert.equal(mock.state.requests.filter((entry: { path: string }) => entry.path.endsWith("get_bot_qrcode")).length, 1);
  } finally {
    await mock.close();
  }
});

function nodeWebSocket(url: string): BotWebSocket {
  return new WebSocket(url) as unknown as BotWebSocket;
}

test("Feishu: long connection, bind code, in-place streaming card with tool summary, decision card, group and topic rules", async () => {
  const mock = await startFeishuMock({ pingIntervalSeconds: 0.2 });
  let clock = Date.now();
  const now = () => clock;
  try {
    const client = createFeishuClient({ fetch, baseUrl: mock.baseUrl, appId: mock.appId, appSecret: mock.appSecret, now });
    const botOpenId = await client.botOpenId();
    assert.equal(botOpenId, mock.botOpenId);
    const session = fakeSession();
    const router = createBotChannelRouter({
      account: account("feishu"),
      sink: createFeishuReplySink(client),
      session: session.port,
      now,
      randomUint32: random,
      updateSpacingMs: 0,
    });
    const outcomes: { kind: string; reason?: string }[] = [];
    const connection = await openFeishuConnection({
      client,
      webSocket: nodeWebSocket,
      onEvent: createFeishuEventHandler({ router, botOpenId, onOutcome: (outcome) => outcomes.push(outcome as { kind: string }) }),
    });
    await waitFor(() => connection.state === "connected" && mock.connected() === 1, "connection");

    const owner = "ou_owner000000000000000000000001";
    const dm = "oc_dm_owner";
    // A stranger is refused without a reply.
    mock.sendMessage({ senderOpenId: owner, chatId: dm, text: "hello", createTime: clock });
    await waitFor(() => outcomes.length >= 1, "stranger outcome");
    assert.deepEqual(outcomes[0], { kind: "refused", reason: "unpaired-sender" });
    assert.equal(mock.state.replies.length, 0);

    // Wrong code, then the owner-issued code.
    const code = router.issueBindCode({ label: "Owner", workspaces: [WORKSPACE] });
    mock.sendMessage({ senderOpenId: owner, chatId: dm, text: `/bind ${code.code === "000000" ? "111111" : "000000"}`, createTime: clock });
    await waitFor(() => outcomes.length >= 2, "wrong code");
    assert.equal(outcomes[1]?.kind, "bind-refused");
    mock.sendMessage({ senderOpenId: owner, chatId: dm, text: `/bind ${code.code}`, createTime: clock });
    await waitFor(() => outcomes.length >= 3, "bind");
    assert.equal(outcomes[2]?.kind, "bound");
    // A used code cannot bind a second sender.
    mock.sendMessage({ senderOpenId: "ou_other00000000000000000000000002", chatId: "oc_dm_other", text: `/bind ${code.code}`, createTime: clock });
    await waitFor(() => outcomes.length >= 4, "reuse");
    assert.deepEqual(outcomes[3], { kind: "bind-refused", reason: "code-used" });

    // A task streams into one card, replied to the message, updated in place.
    mock.sendMessage({ senderOpenId: owner, chatId: dm, text: "Summarize the open pull requests", createTime: clock });
    await waitFor(() => session.started.length === 1, "task start");
    await waitFor(() => mock.state.replies.length >= 4, "reply card");
    const card = mock.state.replies.at(-1);
    assert.equal(card.body.msg_type, "interactive");
    assert.equal(card.body.reply_in_thread, false);
    await router.taskEvent("task-1", { kind: "tool", toolCallId: "c1", name: "list_pull_requests", status: "running" });
    await router.taskEvent("task-1", { kind: "text", text: "There are 3 open pull requests" });
    await router.taskEvent("task-1", { kind: "tool", toolCallId: "c1", name: "list_pull_requests", status: "done" });
    await router.taskEvent("task-1", { kind: "text", text: ": #12, #14 and #15." });
    await router.taskEvent("task-1", { kind: "done", status: "done" });
    const patches = mock.state.patches.filter((entry: { id: string }) => entry.id === card.id);
    assert.ok(patches.length >= 3, "the card is updated in place several times");
    const final = JSON.parse(patches.at(-1).body.content);
    assert.equal(final.header.title.content, "Orvlet finished");
    assert.equal(final.body.elements[0].content, "There are 3 open pull requests: #12, #14 and #15.");
    assert.equal(final.body.elements[1].tag, "collapsible_panel");
    assert.equal(final.body.elements[1].expanded, false);
    assert.equal(final.body.elements[1].elements[0].content, "- list_pull_requests: done");
    assert.equal(
      mock.state.replies.filter((entry: { body: { msg_type: string } }) => entry.body.msg_type === "interactive").length,
      1,
      "one reply card per task",
    );

    // Decision card on a separate card; the button press answers through the long connection.
    mock.sendMessage({ senderOpenId: owner, chatId: dm, text: "/new Run the tests", createTime: clock });
    await waitFor(() => session.started.length === 2, "second task");
    await router.taskEvent("task-2", { kind: "decision", interactionId: "i-9", code: "5150", question: "Run pnpm test?", highRisk: false });
    const decisionCard = mock.state.replies.at(-1);
    const decisionJson = JSON.parse(decisionCard.body.content);
    assert.equal(decisionJson.header.title.content, "Orvlet needs a decision");
    const approve = decisionJson.body.elements[2].columns[0].elements[0];
    assert.equal(approve.text.content, "Approve once");
    mock.pressButton({ operatorOpenId: owner, cardMessageId: decisionCard.id, chatId: dm, value: approve.behaviors[0].value });
    await waitFor(() => session.answers.length === 1, "card approval");
    assert.deepEqual(session.answers[0], { taskId: "task-2", interactionId: "i-9", code: "5150", action: "approve" });
    await waitFor(() => mock.state.acks.some((ack: { data?: { toast?: { type: string } } }) => ack.data?.toast?.type === "success"), "toast ack");
    assert.ok(mock.state.patches.some((entry: { id: string }) => entry.id === decisionCard.id), "the decision card is resolved in place");

    // High-risk: no approve button; a forged approve value is refused.
    await router.taskEvent("task-2", { kind: "decision", interactionId: "i-10", code: "9911", question: "Force push main?", highRisk: true });
    const riskCard = JSON.parse(mock.state.replies.at(-1).body.content);
    const riskButtons = riskCard.body.elements[2].columns.map((column: { elements: { text: { content: string } }[] }) => column.elements[0]?.text.content);
    assert.deepEqual(riskButtons, ["Deny"]);
    mock.pressButton({
      operatorOpenId: owner,
      cardMessageId: "om_forged",
      chatId: dm,
      value: { orvlet_decision: { taskId: "task-2", interactionId: "i-10", code: "9911", action: "approve" } },
    });
    await waitFor(() => outcomes.some((entry) => entry.kind === "decision-refused"), "forged approve refused");
    assert.equal(session.answers.length, 1);
    // Another person pressing the owner's button is refused.
    mock.pressButton({
      operatorOpenId: "ou_intruder000000000000000000003",
      cardMessageId: "om_x",
      chatId: dm,
      value: { orvlet_decision: { taskId: "task-2", interactionId: "i-10", code: "9911", action: "deny" } },
    });
    await waitFor(() => outcomes.some((entry) => entry.reason === "unpaired-sender" && outcomes.indexOf(entry) > 5), "intruder refused");
    assert.equal(session.answers.length, 1);

    // Group: no mention is ignored; a mention of someone else is not the bot; @bot works.
    const group = "oc_group_1";
    const startedBefore = session.started.length;
    mock.sendMessage({ senderOpenId: owner, chatId: group, chatType: "group", text: "please fix it", createTime: clock });
    mock.sendMessage({
      senderOpenId: owner,
      chatId: group,
      chatType: "group",
      text: "@_user_2 please fix it",
      mentions: [{ key: "@_user_2", id: { open_id: "ou_colleague00000000000000000004" }, name: "Colleague" }],
      createTime: clock,
    });
    await waitFor(() => outcomes.filter((entry) => entry.reason === "group-without-mention").length === 2, "group refusals");
    mock.sendMessage({ senderOpenId: owner, chatId: group, chatType: "group", text: "please fix it", mentionBot: true, createTime: clock });
    await waitFor(() => session.started.length === startedBefore + 1, "group start");
    assert.equal(session.started.at(-1)?.input.text, "please fix it", "the bot mention is stripped from the task text");

    // Topic: the reply goes into the thread; a fragmented event is reassembled.
    mock.sendMessage({ senderOpenId: owner, chatId: "oc_topic_group", chatType: "group", threadId: "omt_1", text: "status of the release?", mentionBot: true, createTime: clock, fragments: 3 });
    await waitFor(() => session.started.length === startedBefore + 2, "topic start");
    assert.equal(mock.state.replies.at(-1).body.reply_in_thread, true);

    // A duplicated event id is processed once.
    const duplicate = { senderOpenId: owner, chatId: dm, text: "/status", eventId: "ev-dup-1", createTime: clock };
    mock.sendMessage(duplicate);
    mock.sendMessage(duplicate);
    await waitFor(() => outcomes.filter((entry) => entry.reason === "duplicate-event").length === 1, "duplicate dropped");

    // Expiry of an unused code.
    const late = router.issueBindCode({ label: "Late" });
    clock += 11 * 60_000;
    mock.sendMessage({ senderOpenId: "ou_late0000000000000000000000005", chatId: "oc_late", text: `/bind ${late.code}`, createTime: clock });
    await waitFor(() => outcomes.some((entry) => entry.reason === "code-expired"), "expired code");

    assert.ok(mock.state.pings >= 1, "the client pings on the server's interval");
    assert.ok(mock.state.acks.length >= 10 && mock.state.acks.every((ack: { code: number }) => ack.code === 200), "every data frame is acknowledged");
    assert.equal(mock.state.tokenRequests, 1, "the tenant token is cached");
    assert.deepEqual(mock.state.violations, [], "every request matched the published SDK's shape");

    // The server dropping the socket abruptly fails the connection; nothing reconnects behind the owner.
    mock.dropConnections();
    assert.equal(await connection.closed, "failed");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(mock.connected(), 0);
    // A second connection closed by the owner ends cleanly.
    const second = await openFeishuConnection({ client, webSocket: nodeWebSocket, onEvent: async () => undefined });
    await waitFor(() => second.state === "connected" && mock.connected() === 1, "second connection");
    second.close();
    assert.equal(await second.closed, "closed");
    await waitFor(() => mock.connected() === 0, "socket released");
  } finally {
    await mock.close();
  }
});

test("Feishu: wrong app credentials are refused before any connection", async () => {
  const mock = await startFeishuMock();
  try {
    const client = createFeishuClient({ fetch, baseUrl: mock.baseUrl, appId: mock.appId, appSecret: "wrong" });
    await assert.rejects(client.tenantToken(), /refused the app credentials/u);
    await assert.rejects(client.endpoint(), /refused the long connection/u);
    assert.equal(mock.connected(), 0);
  } finally {
    await mock.close();
  }
});

test("a disabled bot ignores messages and replies nothing", async () => {
  const session = fakeSession();
  const sent: string[] = [];
  const router = createBotChannelRouter({
    account: account("feishu", { enabled: false }),
    sink: {
      inPlaceUpdates: true,
      text: async (_ref, text) => {
        sent.push(text);
      },
      openTaskReply: async () => ({ update: async () => undefined }),
      decision: async () => ({ resolved: async () => undefined }),
    },
    session: session.port,
  });
  router.bindOwner({ senderId: "ou_owner", label: "Owner" });
  const outcome = await router.handleInbound(
    { platform: "feishu", messageId: "m1", conversationId: "c1", senderId: "ou_owner", senderLabel: "", text: "hi", sentAt: Date.now(), conversationKind: "direct", mentionsBot: false },
    { conversationId: "c1", senderId: "ou_owner", messageId: "m1", inThread: false },
  );
  assert.deepEqual(outcome, { kind: "ignored", reason: "account-disabled" });
  assert.equal(session.started.length, 0);
  assert.deepEqual(sent, []);
});
