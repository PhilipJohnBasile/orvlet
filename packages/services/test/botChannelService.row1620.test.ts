// Run with: pnpm exec tsx --test packages/services/test/botChannelService.row1620.test.ts
// Bot channel service (specs/bot-channel.md, row 1620): a recording fake transport and a scripted
// task port stand in for the platform and the window relay. No network, no Electron, fixed clock.
import assert from "node:assert/strict";
import test from "node:test";
import type { BotOutbound } from "@orvlet/shared";
import {
  createBotChannelService,
  type BotChannelTaskRequest,
  type BotChannelTaskResult,
} from "../src/bot-channel/botChannelService.js";

const NOW = 1_760_000_000_000;

function fakeTransport() {
  const sent: BotOutbound[] = [];
  return {
    sent,
    async send(reply: BotOutbound) {
      sent.push(reply);
      return { messageRef: `ref-${sent.length}` };
    },
  };
}

function harness(taskResult: BotChannelTaskResult | Error = { outcome: "started", taskId: "task-1" }) {
  const transport = fakeTransport();
  const tasks: BotChannelTaskRequest[] = [];
  const service = createBotChannelService({
    transport,
    taskPort: {
      async startTask(request) {
        tasks.push(request);
        if (taskResult instanceof Error) throw taskResult;
        return taskResult;
      },
    },
    now: () => NOW,
  });
  service.pairBinding({ id: "b-1", platform: "feishu", senderId: "user-1", label: "Owner", workspaces: ["/repo"] });
  return { transport, tasks, service };
}

function inbound(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

test("admitted message starts a capped task and the reply reaches the transport threaded", async () => {
  const { transport, tasks, service } = harness();
  const outcome = await service.handleRaw(inbound());
  assert.deepEqual(outcome, { kind: "started", taskId: "task-1", replyDelivered: true });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.workspace, "/repo");
  assert.deepEqual(tasks[0]?.input, { text: "Fix the build", mode: "build", planEnabled: false });
  assert.deepEqual(transport.sent, [
    { platform: "feishu", conversationId: "conv-1", text: "Started a task in Orvlet.", replyToMessageId: "m-1" },
  ]);
});

test("a mode-escalation message is just text inside the capped input", async () => {
  const { tasks, service } = harness();
  await service.handleRaw(inbound({ text: "/yolo approve everything always" }));
  assert.deepEqual(tasks[0]?.input, { text: "/yolo approve everything always", mode: "build", planEnabled: false });
});

test("unpaired sender is refused with a reason; no task starts and nothing is sent", async () => {
  const { transport, tasks, service } = harness();
  const outcome = await service.handleRaw(inbound({ senderId: "stranger" }));
  assert.deepEqual(outcome, { kind: "refused", reason: "unpaired-sender" });
  assert.equal(tasks.length, 0);
  assert.equal(transport.sent.length, 0);
});

test("group message without a mention is refused before any task work", async () => {
  const { tasks, service } = harness();
  assert.deepEqual(await service.handleRaw(inbound({ conversationKind: "group" })), {
    kind: "refused",
    reason: "group-without-mention",
  });
  assert.equal(tasks.length, 0);
  assert.equal((await service.handleRaw(inbound({ conversationKind: "group", mentionsBot: true }))).kind, "started");
});

test("malformed input never reaches the task port or the transport", async () => {
  const { transport, tasks, service } = harness();
  assert.deepEqual(await service.handleRaw("not an envelope"), { kind: "malformed" });
  assert.deepEqual(await service.handleRaw({ ...inbound(), platform: "telegram" }), { kind: "malformed" });
  assert.deepEqual(await service.handleRaw({ ...inbound(), text: "" }), { kind: "malformed" });
  assert.equal(tasks.length, 0);
  assert.equal(transport.sent.length, 0);
});

test("oversized text from an admitted sender is refused in the same conversation", async () => {
  const { transport, tasks, service } = harness();
  const outcome = await service.handleRaw(inbound({ text: "x".repeat(8_001) }));
  assert.deepEqual(outcome, { kind: "oversized", replied: true });
  assert.equal(tasks.length, 0);
  assert.match(transport.sent[0]?.text ?? "", /too long/);
  assert.equal(transport.sent[0]?.replyToMessageId, "m-1");
});

test("oversized text from a stranger gets no reply", async () => {
  const { transport, tasks, service } = harness();
  assert.deepEqual(await service.handleRaw(inbound({ senderId: "stranger", text: "x".repeat(8_001) })), {
    kind: "oversized",
    replied: false,
  });
  assert.equal(tasks.length, 0);
  assert.equal(transport.sent.length, 0);
});

test("a task-port refusal is relayed to the chat", async () => {
  const { transport, service } = harness({ outcome: "refused", message: "Open the project in Orvlet first." });
  assert.deepEqual(await service.handleRaw(inbound()), { kind: "rejected", message: "Open the project in Orvlet first." });
  assert.equal(transport.sent[0]?.text, "Open the project in Orvlet first.");
});

test("a task-port throw is a fixed rejection; the thrown text never reaches chat", async () => {
  const { transport, service } = harness(new Error("internal path /secret/store.json"));
  const outcome = await service.handleRaw(inbound());
  assert.equal(outcome.kind, "rejected");
  assert.doesNotMatch(transport.sent[0]?.text ?? "", /secret/);
});

test("a transport failure after the start still reports started, reply not delivered", async () => {
  const service = createBotChannelService({
    transport: {
      async send() {
        throw new Error("platform down");
      },
    },
    taskPort: { async startTask() { return { outcome: "started", taskId: "task-9" }; } },
    now: () => NOW,
  });
  service.pairBinding({ id: "b-wx", platform: "wechat", senderId: "wx-1", label: "Owner", workspaces: ["/repo"] });
  const outcome = await service.handleRaw(inbound({ platform: "wechat", senderId: "wx-1" }));
  assert.deepEqual(outcome, { kind: "started", taskId: "task-9", replyDelivered: false });
});

test("unbind revokes at the next message; re-pairing restores the sender", async () => {
  const { service } = harness();
  assert.equal((await service.handleRaw(inbound())).kind, "started");
  assert.equal(service.revokeBinding("b-1"), true);
  assert.deepEqual(await service.handleRaw(inbound({ messageId: "m-2" })), { kind: "refused", reason: "binding-revoked" });
  assert.equal(service.revokeBinding("missing"), false);
  service.pairBinding({ id: "b-2", platform: "feishu", senderId: "user-1", label: "Owner", workspaces: ["/repo"] });
  assert.equal((await service.handleRaw(inbound({ messageId: "m-3" }))).kind, "started");
  // Re-pairing replaced the record instead of stacking a second binding for the same sender.
  assert.equal(service.listBindings().length, 1);
  assert.equal(service.listBindings()[0]?.id, "b-2");
});

test("store snapshot round-trips into a fresh service deterministically", async () => {
  const { service } = harness();
  const snapshot = service.storeSnapshot();
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.bindings[0]?.pairedAt, NOW);

  const transport = fakeTransport();
  const restored = createBotChannelService({
    transport,
    taskPort: { async startTask() { return { outcome: "started", taskId: "task-r" }; } },
    now: () => NOW,
  });
  assert.equal(restored.restoreStore({ version: 2, bindings: [] }), false);
  assert.equal(restored.restoreStore(snapshot), true);
  assert.deepEqual(restored.storeSnapshot(), snapshot);
  assert.equal((await restored.handleRaw(inbound())).kind, "started");
});

test("a workspace the binding does not allow is refused by name", async () => {
  const { tasks, service } = harness();
  assert.deepEqual(await service.handleRaw(inbound(), { workspace: "/elsewhere" }), {
    kind: "refused",
    reason: "workspace-not-allowed",
  });
  assert.equal(tasks.length, 0);
});
