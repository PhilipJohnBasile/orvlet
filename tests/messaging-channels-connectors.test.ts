// Run with: pnpm exec tsx --test tests/messaging-channels-connectors.test.ts
// specs/messaging-channels.md, "Connectors" and "Reconnect and backoff": each connector against a
// fake local server of its platform (127.0.0.1 only): connect, inbound direct and group messages,
// send and edit, 429 handling, a rejected token, Slack acknowledgements and `disconnect`, Discord
// heartbeats and resume, clean shutdown, the token absent from every error, and the supervisor's
// backoff and stop after repeated failures.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ChannelConnectorError, type InboundChatMessage } from "../packages/desktop/src/main/messagingChannels/channelConnector.ts";
import { ChannelSupervisor } from "../packages/desktop/src/main/messagingChannels/channelSupervisor.ts";
import { DiscordConnector } from "../packages/desktop/src/main/messagingChannels/discordConnector.ts";
import { SlackConnector } from "../packages/desktop/src/main/messagingChannels/slackConnector.ts";
import { TelegramConnector } from "../packages/desktop/src/main/messagingChannels/telegramConnector.ts";
import { resolveTestApiBaseUrl } from "../packages/desktop/src/main/messagingChannels/channelFactory.ts";
import { FakePlatforms, waitFor } from "./messaging-channels-fakes.ts";

const TOKENS = {
  telegramToken: "123456789:AAtelegramSecretTokenValue_0123456789",
  slackBotToken: "xoxb-slack-bot-secret-0123456789",
  slackAppToken: "xapp-slack-app-secret-0123456789",
  discordToken: "discord.secret.token.0123456789abcdef",
};
const SECRETS = Object.values(TOKENS);

async function startFakes(t: TestContext, options: { discordHeartbeatMs?: number } = {}): Promise<FakePlatforms> {
  const fakes = new FakePlatforms({ ...TOKENS, ...options });
  await fakes.start();
  t.after(() => fakes.stop());
  return fakes;
}

function assertNoSecret(text: string): void {
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `a token leaked into: ${text}`);
}

async function rejection(promise: Promise<unknown>): Promise<ChannelConnectorError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ChannelConnectorError, `expected a connector error, got ${String(error)}`);
    assertNoSecret(error.message);
    return error;
  }
  assert.fail("expected a rejection");
}

test("the test base URL override accepts only http on loopback", () => {
  const logger = { info: () => {}, warn: () => {} };
  assert.equal(resolveTestApiBaseUrl("http://127.0.0.1:1234/", logger), "http://127.0.0.1:1234");
  assert.equal(resolveTestApiBaseUrl("http://localhost:9", logger), "http://localhost:9");
  assert.equal(resolveTestApiBaseUrl("https://127.0.0.1:1234", logger), null);
  assert.equal(resolveTestApiBaseUrl("http://api.telegram.org", logger), null);
  assert.equal(resolveTestApiBaseUrl("http://10.0.0.2:80", logger), null);
  assert.equal(resolveTestApiBaseUrl("http://user:pw@127.0.0.1:80", logger), null);
  assert.equal(resolveTestApiBaseUrl(undefined, logger), null);
});

test("Telegram: long polling, direct and group messages, send, edit, 429, shutdown", async (t) => {
  const fakes = await startFakes(t);
  const connector = new TelegramConnector({ botToken: TOKENS.telegramToken, apiBaseUrl: `${fakes.base}/telegram`, pollTimeoutSeconds: 1 });
  const inbound: InboundChatMessage[] = [];
  const controller = new AbortController();
  const connection = await connector.connect((message) => inbound.push(message), controller.signal);
  assert.equal(connection.identity.botName, "@orvlet_test_bot");

  fakes.pushTelegram({ chatId: 77, fromId: 5, text: "hello", username: "tess" });
  fakes.pushTelegram({ chatId: -100, fromId: 5, text: "in a group", chatType: "supergroup" });
  fakes.pushTelegram({ chatId: 77, fromId: 9, text: "from a bot", isBot: true });
  await waitFor(() => inbound.length >= 2, 5_000, "inbound messages");
  assert.deepEqual(
    inbound.map((message) => [message.chatId, message.senderId, message.senderLabel, message.text, message.direct]),
    [
      ["77", "5", "@tess", "hello", true],
      ["-100", "5", "Tess", "in a group", false],
    ],
  );

  const ref = await connector.send("77", "first");
  await connector.edit(ref, "first, longer");
  assert.equal(fakes.sent.at(-1)?.text, "first, longer");

  fakes.failNext.set("telegram:sendMessage", [429]);
  const limited = await rejection(connector.send("77", "again"));
  assert.equal(limited.kind, "rateLimited");
  assert.equal(limited.retryAfterMs, 1_000);

  connection.close();
  assert.deepEqual(await connection.closed, { planned: true });
  const polls = fakes.telegramPolls;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(fakes.telegramPolls, polls, "no poll after close");
  for (const request of fakes.requests) assert.equal(new URL(request.url, fakes.base).hostname, "127.0.0.1");
});

test("Telegram: a rejected token and a failing poll surface without the token", async (t) => {
  const fakes = await startFakes(t);
  const wrong = new TelegramConnector({ botToken: "999:wrongwrongwrongwrongwrong", apiBaseUrl: `${fakes.base}/telegram` });
  const error = await rejection(wrong.connect(() => {}, new AbortController().signal));
  assert.equal(error.kind, "auth");

  const connector = new TelegramConnector({ botToken: TOKENS.telegramToken, apiBaseUrl: `${fakes.base}/telegram`, pollTimeoutSeconds: 1 });
  const connection = await connector.connect(() => {}, new AbortController().signal);
  fakes.telegramPollStatus = 500;
  const end = await connection.closed;
  assert.equal(end.planned, false);
  assert.equal(end.error?.kind, "transient");
  assertNoSecret(end.error?.message ?? "");
});

test("Slack: Socket Mode hello, acknowledgements, direct messages only, escaping, disconnect", async (t) => {
  const fakes = await startFakes(t);
  const connector = new SlackConnector({
    botToken: TOKENS.slackBotToken,
    appToken: TOKENS.slackAppToken,
    apiBaseUrl: `${fakes.base}/slack`,
    allowLoopbackGateway: true,
  });
  const inbound: InboundChatMessage[] = [];
  const connection = await connector.connect((message) => inbound.push(message), new AbortController().signal);
  assert.equal(connection.identity.botName, "@orvlet_test_bot");
  fakes.pushSlack({ channel: "D1", user: "U1", text: "hi &lt;there&gt;" });
  fakes.pushSlack({ channel: "C1", user: "U1", text: "channel", channelType: "channel" });
  fakes.pushSlack({ channel: "D1", user: "U9", text: "bot says", botId: "B1" });
  fakes.pushSlack({ channel: "D1", user: "UBOT", text: "echo of myself" });
  await waitFor(() => fakes.slackAcks().length === 4, 5_000, "acks");
  await waitFor(() => inbound.length === 2, 5_000, "inbound");
  assert.deepEqual(
    inbound.map((message) => [message.chatId, message.senderId, message.text, message.direct]),
    [
      ["D1", "U1", "hi <there>", true],
      ["C1", "U1", "channel", false],
    ],
  );
  const ref = await connector.send("D1", "ping <@U1> & <!channel>");
  assert.equal(fakes.sent.at(-1)?.text, "ping &lt;@U1&gt; &amp; &lt;!channel&gt;");
  await connector.edit(ref, "edited");
  assert.equal(fakes.sent.at(-1)?.text, "edited");

  fakes.failNext.set("slack:chat.postMessage", [429]);
  assert.equal((await rejection(connector.send("D1", "x"))).kind, "rateLimited");

  fakes.slackDisconnect();
  assert.deepEqual(await connection.closed, { planned: true });
  await waitFor(() => fakes.openConnections() === 0, 2_000, "socket closed");

  const wrong = new SlackConnector({ botToken: TOKENS.slackBotToken, appToken: "xapp-wrong-wrong-wrong", apiBaseUrl: `${fakes.base}/slack`, allowLoopbackGateway: true });
  assert.equal((await rejection(wrong.connect(() => {}, new AbortController().signal))).kind, "auth");
  // Without the loopback allowance a ws: gateway address is refused.
  const strict = new SlackConnector({ botToken: TOKENS.slackBotToken, appToken: TOKENS.slackAppToken, apiBaseUrl: `${fakes.base}/slack` });
  assert.match((await rejection(strict.connect(() => {}, new AbortController().signal))).message, /not secure/u);
});

test("Discord: identify, heartbeats, direct messages, mentions off, reconnect with resume, zombie detection, bad token", async (t) => {
  const fakes = await startFakes(t, { discordHeartbeatMs: 100 });
  const connector = new DiscordConnector({ botToken: TOKENS.discordToken, apiBaseUrl: `${fakes.base}/discord`, allowLoopbackGateway: true });
  const inbound: InboundChatMessage[] = [];
  const first = await connector.connect((message) => inbound.push(message), new AbortController().signal);
  assert.equal(first.identity.botName, "@orvlet_test_bot");
  assert.equal(fakes.discordIdentifies, 1);
  fakes.pushDiscord({ channelId: "DM1", authorId: "U1", content: "hello" });
  fakes.pushDiscord({ channelId: "G1", authorId: "U1", content: "guild", guildId: "S1" });
  fakes.pushDiscord({ channelId: "DM1", authorId: "U2", content: "bot", bot: true });
  await waitFor(() => inbound.length === 2, 5_000, "inbound");
  assert.deepEqual(inbound.map((message) => [message.chatId, message.text, message.direct]), [
    ["DM1", "hello", true],
    ["G1", "guild", false],
  ]);
  await new Promise((resolve) => setTimeout(resolve, 350));
  const heartbeats = fakes.discordSockets[0]!.received.filter((value) => (value as { op?: number }).op === 1).length;
  assert.ok(heartbeats >= 2, `heartbeats sent: ${heartbeats}`);

  const ref = await connector.send("DM1", "@everyone look");
  assert.deepEqual(fakes.sent.at(-1)?.allowedMentions, { parse: [] });
  await connector.edit(ref, "edited");
  assert.equal(fakes.sent.at(-1)?.text, "edited");
  fakes.failNext.set("discord:POST", [429]);
  assert.equal((await rejection(connector.send("DM1", "x"))).kind, "rateLimited");

  fakes.discordReconnect();
  assert.deepEqual(await first.closed, { planned: true });
  const second = await connector.connect(() => {}, new AbortController().signal);
  assert.equal(fakes.discordResumes, 1, "the next connection resumes");
  assert.equal(fakes.discordIdentifies, 1);

  fakes.discordAcks = false;
  const zombie = await second.closed;
  assert.equal(zombie.planned, false);
  assert.match(zombie.error?.message ?? "", /heartbeats/u);

  const wrong = new DiscordConnector({ botToken: "wrong.discord.token.value", apiBaseUrl: `${fakes.base}/discord`, allowLoopbackGateway: true });
  assert.equal((await rejection(wrong.connect(() => {}, new AbortController().signal))).kind, "auth");
});

test("Discord: an aborted connection closes its socket", async (t) => {
  const fakes = await startFakes(t);
  const connector = new DiscordConnector({ botToken: TOKENS.discordToken, apiBaseUrl: `${fakes.base}/discord`, allowLoopbackGateway: true });
  const controller = new AbortController();
  const connection = await connector.connect(() => {}, controller.signal);
  controller.abort();
  assert.deepEqual(await connection.closed, { planned: true });
  await waitFor(() => fakes.openConnections() === 0, 2_000, "socket closed");
});

test("supervisor: backoff between failed connections, stop after repeated failures, reset", async (t) => {
  const fakes = await startFakes(t);
  fakes.failNext.set("telegram:getMe", [500, 500, 500, 500, 500, 500]);
  const statuses: string[] = [];
  const logs: string[] = [];
  const supervisor = new ChannelSupervisor({
    connector: new TelegramConnector({ botToken: TOKENS.telegramToken, apiBaseUrl: `${fakes.base}/telegram`, pollTimeoutSeconds: 1 }),
    onMessage: () => {},
    onStatus: (status) => statuses.push(status.connection),
    log: (message) => logs.push(message),
    backoff: { initialDelayMs: 40, maxDelayMs: 200, jitterRatio: 0, failureWindowMs: 10_000, maxFailuresInWindow: 4, healthyAfterMs: 10_000 },
  });
  supervisor.start();
  await waitFor(() => supervisor.currentStatus.connection === "stopped", 5_000, "stopped");
  const attempts = fakes.requests.filter((request) => request.method === "getMe").map((request) => request.at);
  assert.equal(attempts.length, 4);
  const gaps = attempts.slice(1).map((at, index) => at - attempts[index]!);
  assert.ok(gaps[1]! >= 35 && gaps[2]! >= 75, `backoff gaps ${gaps.join(", ")}`);
  assert.match(supervisor.currentStatus.lastError ?? "", /repeated connection failures/u);
  assert.ok(statuses.includes("reconnecting"));
  // Nothing retries on its own after the stop.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(fakes.requests.filter((request) => request.method === "getMe").length, 4);
  // Reconnect resets: the next start works.
  fakes.failNext.set("telegram:getMe", []);
  supervisor.start(true);
  await waitFor(() => supervisor.currentStatus.connection === "connected", 5_000, "connected after reset");
  await supervisor.stop();
  assert.equal(supervisor.currentStatus.connection, "off");
  for (const line of logs) assertNoSecret(line);
});

test("supervisor: a rejected token stops at once without retrying", async (t) => {
  const fakes = await startFakes(t);
  const supervisor = new ChannelSupervisor({
    connector: new TelegramConnector({ botToken: "999:wrongwrongwrongwrongwrong", apiBaseUrl: `${fakes.base}/telegram` }),
    onMessage: () => {},
    onStatus: () => {},
    log: () => {},
  });
  supervisor.start();
  await waitFor(() => supervisor.currentStatus.connection === "stopped", 5_000, "stopped");
  assert.equal(supervisor.currentStatus.lastError, "The platform rejected the token.");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fakes.requests.filter((request) => request.method === "getMe").length, 1);
  await supervisor.stop();
});
