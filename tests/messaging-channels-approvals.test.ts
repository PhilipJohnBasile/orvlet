// Run with: pnpm exec tsx --test tests/messaging-channels-approvals.test.ts
// specs/messaging-channels.md: approval routing from a chat (off by default, codes, needs-Mac and
// stale answers), group and old messages, a rejected token and reconnect, removal, the keychain
// failing closed, Slack and Discord end to end, token redaction in logs and a clean shutdown.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RemoteTaskDetail } from "../packages/shared/src/index.ts";
import { MessagingChannelsController } from "../packages/desktop/src/main/messagingChannels/channelsController.ts";
import { ChannelsRelay } from "../packages/desktop/src/main/messagingChannels/channelsRelay.ts";
import { ChannelsStore, type EncryptionPort } from "../packages/desktop/src/main/messagingChannels/channelsStore.ts";
import { waitFor } from "./messaging-channels-fakes.ts";
import { allow, assertNoSecrets, assistant, chatTexts, detail, say, setup, TOKENS, WORKSPACE } from "./messaging-channels-harness.ts";

test("approvals: off by default, codes when on, needs-Mac requests only deniable, stale answers", async (t) => {
  const harness = await setup(t);
  await allow(harness);
  await harness.controller.command({ type: "update", channelId: harness.channelId, defaultWorkspace: WORKSPACE });
  say(harness, "run the tests");
  await waitFor(() => harness.window.tasks.get("task-1"), 5_000, "task");
  const approval = (interactionId: string, needsMac = false): RemoteTaskDetail["pending"] => ({
    kind: "approval",
    interactionId,
    title: "Allow Orvlet to run a shell command?",
    subject: "pnpm test",
    canApprove: !needsMac,
    needsMac,
    canDeny: true,
  });
  harness.controller.handleReport({ taskId: "task-1", detail: detail("task-1", "approval", [], approval("i-1")) });
  await waitFor(() => chatTexts(harness).some((line) => line.includes("Approve it in Orvlet.")), 5_000, "approve in Orvlet");
  say(harness, "/approve");
  await waitFor(() => chatTexts(harness).some((line) => line.startsWith("Approvals from this chat are off")), 5_000, "off");
  assert.ok(!harness.window.requests.some((request) => request.method === "task.answer"));

  await harness.controller.command({ type: "update", channelId: harness.channelId, approveFromChat: true });
  harness.controller.handleReport({ taskId: "task-1", detail: detail("task-1", "approval", [], approval("i-2")) });
  const code = await waitFor(() => /\/approve ([A-Z0-9]{3}) to approve once/u.exec(chatTexts(harness).join("\n"))?.[1], 5_000, "code");
  say(harness, "/approve WRONG1");
  await waitFor(() => chatTexts(harness).some((line) => line.startsWith("No approval with that code")), 5_000, "wrong code");
  say(harness, `/approve ${code}`);
  await waitFor(() => chatTexts(harness).includes("Approved once."), 5_000, "approved");
  const answer = harness.window.requests.find((request) => request.method === "task.answer")!;
  assert.deepEqual(answer.params, { taskId: "task-1", interactionId: "i-2", action: "approve" });

  harness.controller.handleReport({ taskId: "task-1", detail: detail("task-1", "approval", [], approval("i-3", true)) });
  harness.window.needsMac.add("i-3");
  const macCode = await waitFor(() => /only be approved in Orvlet\. Reply \/deny ([A-Z0-9]{3})/u.exec(chatTexts(harness).join("\n"))?.[1], 5_000, "needs Mac");
  say(harness, `/approve ${macCode}`);
  await waitFor(() => chatTexts(harness).includes("Approve on your Mac."), 5_000, "refused by the window");
  say(harness, `/deny ${macCode}`);
  await waitFor(() => chatTexts(harness).includes("Denied."), 5_000, "denied");

  // Answered in Orvlet first: the chat's answer is stale.
  harness.controller.handleReport({ taskId: "task-1", detail: detail("task-1", "approval", [], approval("i-4")) });
  const staleCode = await waitFor(
    () => [...chatTexts(harness).join("\n").matchAll(/\/approve ([A-Z0-9]{3}) to approve once/gu)].map((match) => match[1]).at(-1),
    5_000,
    "fourth code",
  );
  await waitFor(() => [...chatTexts(harness).join("\n").matchAll(/to approve once/gu)].length === 2, 5_000, "second announcement");
  harness.window.answered.add("i-4");
  const latest = [...chatTexts(harness).join("\n").matchAll(/\/approve ([A-Z0-9]{3}) to approve once/gu)].map((match) => match[1]).at(-1)!;
  assert.ok(staleCode);
  say(harness, `/approve ${latest}`);
  await waitFor(() => chatTexts(harness).includes("That request was already answered."), 5_000, "stale");
  assertNoSecrets(harness);
});

test("group messages and messages older than the connection are not acted on", async (t) => {
  const harness = await setup(t);
  await allow(harness);
  await harness.controller.command({ type: "update", channelId: harness.channelId, defaultWorkspace: WORKSPACE });
  say(harness, "in a group", { chatType: "group" });
  say(harness, "from yesterday", { date: Math.floor(Date.now() / 1000) - 86_400 });
  await waitFor(() => harness.controller.getState().channels[0]!.ignored.some((entry) => entry.reason === "notDirect"), 5_000, "group ignored");
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(harness.window.requests.length, 0);
  assert.ok(harness.logs.some((line) => line.includes("invalid or stale timestamp")));
});

test("a rejected token stops the channel; replacing the token reconnects; shutdown closes everything", async (t) => {
  const harness = await setup(t);
  const { controller, channelId, fakes } = harness;
  const bad = await controller.command({ type: "setToken", channelId, botToken: "999:wrongwrongwrongwrongwrong" });
  assert.ok(bad.ok);
  await waitFor(() => controller.getState().channels[0]!.status.connection === "stopped", 5_000, "stopped");
  assert.equal(controller.getState().channels[0]!.status.lastError, "The platform rejected the token.");
  assert.ok((await controller.command({ type: "setToken", channelId, botToken: TOKENS.telegramToken })).ok);
  await waitFor(() => controller.getState().channels[0]!.status.connection === "connected", 5_000, "reconnected");
  assert.ok((await controller.command({ type: "update", channelId, enabled: false })).ok);
  const polls = fakes.telegramPolls;
  await new Promise((resolve) => setTimeout(resolve, 1_300));
  assert.equal(fakes.telegramPolls, polls, "a disabled channel makes no request");
  assert.equal(controller.getState().channels[0]!.status.connection, "off");
  const removed = await controller.command({ type: "remove", channelId });
  assert.ok(removed.ok);
  assert.equal(removed.state.channels.length, 0);
  const raw = JSON.parse(await readFile(harness.storePath, "utf8")) as { sealed: string | null };
  assert.equal(raw.sealed, null, "the token is deleted with the channel");
  assertNoSecrets(harness);
});

test("saving a token fails closed when the keychain is unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-channels-"));
  try {
    const unavailable: EncryptionPort = {
      encrypt: async () => {
        throw new Error("OS credential storage is unavailable.");
      },
      decrypt: async () => {
        throw new Error("OS credential storage is unavailable.");
      },
    };
    const relay = new ChannelsRelay({ windowOrder: () => [], send: () => false, sendState: () => {} });
    const controller = new MessagingChannelsController({
      store: new ChannelsStore(join(dir, "messaging-channels.json"), unavailable),
      relay,
      createConnector: () => {
        throw new Error("not used");
      },
      logger: { info: () => {}, warn: () => {} },
      onStateChanged: () => {},
    });
    await controller.initialize();
    const result = await controller.command({ type: "add", platform: "telegram", name: "Bot", botToken: TOKENS.telegramToken });
    assert.equal(result.ok, false);
    assert.equal(result.state.channels.length, 0);
    await assert.rejects(readFile(join(dir, "messaging-channels.json"), "utf8"), /ENOENT/u);
    await controller.shutdown();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const platform of ["slack", "discord"] as const) {
  test(`${platform}: an allowed direct message starts a task and the answer streams back`, async (t) => {
    const harness = await setup(t, platform);
    const sender = platform === "slack" ? "U1" : "111";
    const chat = platform === "slack" ? "D1" : "DM1";
    await harness.controller.command({ type: "addSender", channelId: harness.channelId, senderId: sender });
    await harness.controller.command({ type: "update", channelId: harness.channelId, defaultWorkspace: WORKSPACE });
    const push = (text: string) =>
      platform === "slack"
        ? harness.fakes.pushSlack({ channel: chat, user: sender, text })
        : harness.fakes.pushDiscord({ channelId: chat, authorId: sender, content: text });
    push("hello from the phone");
    const task = await waitFor(() => harness.window.tasks.get("task-1"), 5_000, "task");
    assert.match(task.texts[0]!, new RegExp(`\\(${platform === "slack" ? "Slack" : "Discord"}\\)\\.\\n<untrusted-web-content`, "u"));
    harness.controller.handleReport({ taskId: "task-1", detail: detail("task-1", "running", [assistant(3, "Looking", true)]) });
    harness.controller.handleReport({ taskId: "task-1", detail: detail("task-1", "done", [assistant(3, "Looking done.")]) });
    await waitFor(() => harness.fakes.textsTo(chat).includes("Looking done."), 8_000, "answer");
    // Someone else is ignored.
    if (platform === "slack") harness.fakes.pushSlack({ channel: "D2", user: "U2", text: "let me in" });
    else harness.fakes.pushDiscord({ channelId: "DM2", authorId: "222", content: "let me in" });
    await waitFor(() => harness.controller.getState().channels[0]!.ignored.length === 1, 5_000, "stranger ignored");
    await harness.controller.shutdown();
    await waitFor(() => harness.fakes.openConnections() === 0, 3_000, "no socket stays open after shutdown");
    assertNoSecrets(harness);
  });
}
