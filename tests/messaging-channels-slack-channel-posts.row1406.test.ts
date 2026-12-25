// Row 1406 (specs/automation-mail-slack-triggers-v153-row-1406.md): the real Slack Socket Mode
// connector and the messaging-channel controller, against the loopback Slack stand-in, hand fresh
// public and private channel posts to the automation scheduler callback with whether the sender is
// on the channel's allowlist. Direct and group direct messages, bot posts and stale posts are never
// handed over, channel posts never reach the chat router, and nothing about a post is logged.
import assert from "node:assert/strict";
import test from "node:test";
import type { AutomationSlackChannelMessageEvent } from "../packages/shared/src/index.ts";
import { waitFor } from "./messaging-channels-fakes.ts";
import { assertNoSecrets, setup } from "./messaging-channels-harness.ts";

const ALLOWED = "U0ALLOWED11";
const STRANGER = "U0STRANGER1";

test("Slack channel posts reach the scheduler callback with the allowlist flag; DMs, group DMs, bots and stale posts do not", async (t) => {
  const posts: AutomationSlackChannelMessageEvent[] = [];
  const harness = await setup(t, "slack", { onChannelPost: (post) => posts.push(post) });
  const allowed = await harness.controller.command({ type: "addSender", channelId: harness.channelId, senderId: ALLOWED, label: "Alex" });
  assert.ok(allowed.ok);
  const ts = () => (Date.now() / 1000).toFixed(6);

  const publicTs = ts();
  harness.fakes.pushSlack({ channel: "C0123456789", user: ALLOWED, text: "deploy <now> & then", channelType: "channel", ts: Number(publicTs) });
  await waitFor(() => posts.length === 1, 3_000, "public channel post");
  assert.equal(posts[0]?.channelId, "C0123456789");
  assert.equal(posts[0]?.senderId, ALLOWED);
  assert.equal(posts[0]?.senderAllowed, true);
  assert.equal(posts[0]?.text, "deploy <now> & then");
  assert.equal(posts[0]?.messageId, String(Number(publicTs)));
  assert.ok(Math.abs((posts[0]?.sentAt ?? 0) - Date.now()) < 5_000);

  harness.fakes.pushSlack({ channel: "C0PRIVATE01", user: STRANGER, text: "private channel post", channelType: "group" });
  await waitFor(() => posts.length === 2, 3_000, "private channel post");
  assert.equal(posts[1]?.senderAllowed, false, "a sender who is not on the allowlist is flagged, not dropped");

  // Not channel posts: a group DM, a DM, a bot's post and a post older than the connection.
  harness.fakes.pushSlack({ channel: "G0GROUPDM01", user: ALLOWED, text: "group dm", channelType: "mpim" });
  harness.fakes.pushSlack({ channel: "D0DIRECT001", user: STRANGER, text: "direct", channelType: "im" });
  harness.fakes.pushSlack({ channel: "C0123456789", user: ALLOWED, text: "bot says hi", channelType: "channel", botId: "B01" });
  harness.fakes.pushSlack({ channel: "C0123456789", user: ALLOWED, text: "old post", channelType: "channel", ts: Date.now() / 1000 - 300 });
  // A marker post proves the earlier envelopes were processed.
  harness.fakes.pushSlack({ channel: "C0123456789", user: ALLOWED, text: "marker", channelType: "channel" });
  await waitFor(() => posts.some((post) => post.text === "marker"), 3_000, "marker post");
  assert.deepEqual(posts.map((post) => post.text), ["deploy <now> & then", "private channel post", "marker"]);

  // Channel posts never start or continue a task; every envelope was acknowledged.
  assert.equal(harness.window.requests.length, 0, "no window request for channel posts");
  assert.ok(harness.fakes.slackAcks().length >= 7);
  for (const line of harness.logs) {
    assert.ok(!line.includes(ALLOWED) && !line.includes(STRANGER), `sender id in log: ${line}`);
    assert.ok(!/deploy|private channel post|marker/u.test(line), `post text in log: ${line}`);
  }
  assertNoSecrets(harness);
});

test("without the scheduler callback a channel post is only ignored, as before", async (t) => {
  const harness = await setup(t, "slack");
  harness.fakes.pushSlack({ channel: "C0123456789", user: STRANGER, text: "hello", channelType: "channel" });
  await waitFor(() => harness.controller.getState().channels[0]!.ignored.length === 1, 3_000, "ignored post");
  assert.equal(harness.controller.getState().channels[0]!.ignored[0]?.reason, "notDirect");
  assert.equal(harness.window.requests.length, 0);
});
