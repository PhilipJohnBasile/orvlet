// Row 230 regressions: Main logs preserve channel/reason observability without platform sender
// identifiers, and inbound timestamp admission fails closed deterministically.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { MessagingChannelsWindowResponse } from "../packages/shared/src/messaging-channels.ts";
import type {
  ChannelConnectionEnd,
  ChannelConnector,
  InboundChatMessage,
  OutboundRef,
} from "../packages/desktop/src/main/messagingChannels/channelConnector.ts";
import { MessagingChannelsController } from "../packages/desktop/src/main/messagingChannels/channelsController.ts";
import { ChannelsRelay } from "../packages/desktop/src/main/messagingChannels/channelsRelay.ts";
import { ChannelsStore } from "../packages/desktop/src/main/messagingChannels/channelsStore.ts";
import { setup, encryption, TOKENS, WORKSPACE } from "./messaging-channels-harness.ts";
import { waitFor } from "./messaging-channels-fakes.ts";

const ALLOWED_ID = "U_PRIVATE_ALLOWLIST_7C2A";
const OUTSIDER_ID = "U_PRIVATE_OUTSIDER_94B1";
const PRIVATE_LABEL = "Private Sender Label";
const PRIVATE_TEXT = "Private message body";

test("channel logs omit sender IDs, labels and message text while retaining event reasons", async (t) => {
  const harness = await setup(t, "slack");
  const { controller, channelId, fakes, logs } = harness;
  assert.ok(
    (
      await controller.command({
        type: "addSender",
        channelId,
        senderId: ALLOWED_ID,
        label: PRIVATE_LABEL,
      })
    ).ok,
  );
  assert.ok((await controller.command({ type: "startPairing", channelId })).ok);

  fakes.pushSlack({ channel: "D-outsider", user: OUTSIDER_ID, text: PRIVATE_TEXT });
  await waitFor(
    () =>
      controller.getState().channels[0]?.ignored.some((entry) => entry.senderId === OUTSIDER_ID),
    5_000,
    "ignored sender",
  );
  await waitFor(
    () => fakes.textsTo("D-outsider").some((text) => text.includes("pairing code is")),
    5_000,
    "pairing code",
  );

  // The allowed sender's old message is rejected before it reaches the task router.
  fakes.pushSlack({ channel: "D-allowed", user: ALLOWED_ID, text: PRIVATE_TEXT, ts: 1 });
  await waitFor(
    () => logs.some((line) => line.includes("invalid or stale timestamp")),
    5_000,
    "stale timestamp log",
  );
  assert.ok(
    (await controller.command({ type: "removeSender", channelId, senderId: ALLOWED_ID })).ok,
  );

  assert.ok(
    logs.some((line) => line.includes("reason=notAllowed")),
    "ignored reason remains observable",
  );
  assert.ok(
    logs.some((line) => line.includes("pairing code sent")),
    "pairing event remains observable",
  );
  assert.ok(
    logs.some((line) => line.includes("sender removed")),
    "allowlist removal remains observable",
  );
  for (const value of [ALLOWED_ID, OUTSIDER_ID, PRIVATE_LABEL, PRIVATE_TEXT]) {
    assert.ok(
      !logs.some((line) => line.includes(value)),
      `private value appeared in log: ${value}`,
    );
  }
});

const FIXED_NOW = 1_800_000_000_000;

test("missing, invalid, zero, old and far-future timestamps are rejected with a fixed clock", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-messaging-timestamps-v153-"));
  const logs: string[] = [];
  const requests: Array<{ requestId: string; method: string }> = [];
  let sendWindowResponse: ((response: MessagingChannelsWindowResponse) => void) | null = null;
  let emitInbound: ((message: InboundChatMessage) => void) | null = null;
  let finishClosed: ((end: ChannelConnectionEnd) => void) | null = null;
  const closed = new Promise<ChannelConnectionEnd>((resolve) => {
    finishClosed = resolve;
  });
  const connector: ChannelConnector = {
    platform: "telegram",
    maxTextLength: 4_096,
    editIntervalMs: 1_000,
    async connect(onMessage, signal) {
      emitInbound = onMessage;
      signal.addEventListener("abort", () => finishClosed?.({ planned: true }), { once: true });
      return {
        identity: { botId: "fixture", botName: "fixture" },
        closed,
        close: () => finishClosed?.({ planned: true }),
      };
    },
    async send(chatId): Promise<OutboundRef> {
      return { chatId, messageId: "fixture-message" };
    },
    async edit(): Promise<void> {},
  };
  const relay = new ChannelsRelay({
    windowOrder: () => [1],
    send: (_windowId, request) => {
      requests.push({ requestId: request.requestId, method: request.method });
      sendWindowResponse = (response) => relay.resolve(_windowId, response);
      return true;
    },
    sendState: () => {},
  });
  const controller = new MessagingChannelsController({
    store: new ChannelsStore(join(dir, "messaging-channels.json"), encryption),
    relay,
    createConnector: () => connector,
    logger: {
      info: (...parts) => logs.push(parts.map(String).join(" ")),
      warn: (...parts) => logs.push(parts.map(String).join(" ")),
    },
    onStateChanged: () => {},
    now: () => FIXED_NOW,
  });
  t.after(async () => {
    await controller.shutdown();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  await controller.initialize();
  const added = await controller.command({
    type: "add",
    platform: "telegram",
    name: "Fixture",
    botToken: TOKENS.telegramToken,
  });
  assert.ok(added.ok);
  const channelId = added.state.channels[0]!.id;
  assert.ok(
    (
      await controller.command({
        type: "addSender",
        channelId,
        senderId: "5",
        label: PRIVATE_LABEL,
      })
    ).ok,
  );
  assert.ok(
    (await controller.command({ type: "update", channelId, defaultWorkspace: WORKSPACE })).ok,
  );
  assert.ok((await controller.command({ type: "update", channelId, enabled: true })).ok);
  await waitFor(() => emitInbound !== null, 2_000, "connector ready");

  const message = (sentAt: number | undefined): InboundChatMessage => ({
    chatId: "77",
    senderId: "5",
    senderLabel: PRIVATE_LABEL,
    text: "start a task",
    sentAt: sentAt as number,
    direct: true,
  });
  const emit = emitInbound as (value: InboundChatMessage) => void;
  for (const sentAt of [undefined, Number.NaN, 0, FIXED_NOW - 30_001, FIXED_NOW + 30_001]) {
    emit(message(sentAt));
  }
  assert.equal(requests.length, 0, "untrusted timestamps do not reach a task-start request");
  assert.equal(logs.filter((line) => line.includes("invalid or stale timestamp")).length, 5);
  assert.ok(!logs.some((line) => line.includes("sender 5")), "the allowed sender ID is not logged");

  emit(message(FIXED_NOW));
  await waitFor(() => requests.length === 1, 2_000, "fresh message task request");
  assert.equal(
    requests[0]?.method,
    "task.start",
    "a fresh, allowlisted message still reaches the router",
  );
  sendWindowResponse?.({
    requestId: requests[0]!.requestId,
    ok: true,
    result: { taskId: "task-fresh" },
  });
});
