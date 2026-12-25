// Run with: pnpm exec tsx --test tests/messaging-channels-context-link.row1373.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { MessagingChannelsWindowRequest, MessagingChannelsWindowResponse } from "../packages/shared/src/index.ts";
import { waitFor } from "./messaging-channels-fakes.ts";
import { allow, assertNoSecrets, chatTexts, say, setup, TOKENS, WORKSPACE } from "./messaging-channels-harness.ts";

test("an allowlisted Slack chat joins a task started in Telegram using a one-time link code", async (t) => {
  const harness = await setup(t, "telegram");
  await allow(harness);
  assert.ok((await harness.controller.command({ type: "update", channelId: harness.channelId, defaultWorkspace: WORKSPACE })).ok);
  say(harness, "Start the shared conversation");
  const task = await waitFor(() => harness.window.tasks.get("task-1"), 5_000, "Telegram task start");

  const added = await harness.controller.command({
    type: "add",
    platform: "slack",
    name: "Slack bot",
    botToken: TOKENS.slackBotToken,
    appToken: TOKENS.slackAppToken,
  });
  assert.ok(added.ok, added.ok ? "" : added.message);
  const slackChannelId = added.state.channels.find((channel) => channel.platform === "slack")!.id;
  assert.ok((await harness.controller.command({ type: "addSender", channelId: slackChannelId, senderId: "U-allowed", label: "Allowed" })).ok);
  assert.ok((await harness.controller.command({ type: "update", channelId: slackChannelId, enabled: true })).ok);
  await waitFor(() => harness.controller.getState().channels.find((channel) => channel.id === slackChannelId)?.status.connection === "connected", 5_000, "Slack connection");

  const originalAnswer = harness.window.answer.bind(harness.window);
  harness.window.answer = (request: MessagingChannelsWindowRequest): MessagingChannelsWindowResponse => {
    if (request.method === "task.link") {
      const params = request.params as { taskId: string };
      return harness.window.tasks.has(params.taskId)
        ? { requestId: request.requestId, ok: true, result: { taskId: params.taskId } }
        : { requestId: request.requestId, ok: false, error: { code: "not_found", message: "no task" } };
    }
    return originalAnswer(request);
  };

  const issued = await harness.controller.command({ type: "createContextLink", taskId: task.taskId, workspace: WORKSPACE.key });
  assert.ok(issued.ok, issued.ok ? "" : issued.message);
  assert.ok(issued.contextLink);
  const { code } = issued.contextLink;
  const taskInputCount = task.texts.length;

  harness.fakes.pushSlack({ channel: "D-444", user: "U-unknown", text: `/link ${code}` });
  await waitFor(() => harness.controller.getState().channels.find((channel) => channel.id === slackChannelId)?.ignored.length === 1, 5_000, "unknown Slack sender ignored");
  assert.equal(harness.window.requests.some((request) => request.method === "task.link"), false, "unknown sender cannot consume a task-link code");

  harness.fakes.pushSlack({ channel: "D-444", user: "U-allowed", text: `/link ${code}` });
  await waitFor(() => chatTexts(harness).some((text) => text.includes("Started a task")), 5_000, "the Telegram chat got its own start reply");
  await waitFor(() => harness.fakes.textsTo("D-444").some((text) => text.includes("Linked this chat to the existing task")), 5_000, "Slack chat linked");
  assert.equal(task.texts.length, taskInputCount, "linking does not send a model prompt");
  assert.ok(harness.window.requests.some((request) => request.method === "task.link"), "the renderer validates the live task lease");

  const stale = await harness.controller.command({ type: "createContextLink", taskId: "task-no-longer-open", workspace: WORKSPACE.key });
  assert.ok(stale.ok && stale.contextLink);
  harness.fakes.pushSlack({ channel: "D-444", user: "U-allowed", text: `/link ${stale.contextLink.code}` });
  await waitFor(() => harness.fakes.textsTo("D-444").some((text) => text.includes("task is no longer open")), 5_000, "stale task refused");
  harness.fakes.pushSlack({ channel: "D-444", user: "U-allowed", text: `/link ${stale.contextLink.code}` });
  await waitFor(() => harness.fakes.textsTo("D-444").some((text) => text.includes("link code is invalid or expired")), 5_000, "stale code is consumed");

  harness.fakes.pushSlack({ channel: "D-444", user: "U-allowed", text: "Continue the same context" });
  await waitFor(() => task.texts.length === taskInputCount + 1, 5_000, "follow-up reaches the existing task");
  assert.equal(harness.window.tasks.size, 1, "no second task was created");
  assert.ok(task.texts.at(-1)?.includes("Continue the same context"));
  assert.ok(!harness.logs.some((line) => line.includes(code)), "the one-time code is never logged");
  assert.ok(!harness.logs.some((line) => line.includes(stale.contextLink.code)), "a rejected one-time code is never logged");
  assertNoSecrets(harness);
});
