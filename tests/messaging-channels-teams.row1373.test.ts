// Run with: pnpm exec tsx --test tests/messaging-channels-teams.row1373.test.ts
// Row 1373: the Microsoft Teams (Bot Framework) channel against a loopback fake Bot Framework
// (specs/messaging-channels.md, "Connectors"), and a Teams chat joining a task started from
// Telegram (specs/channel-context-link.row1373.md). Live Teams tenants are an owner step.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ChannelConnectorError, type InboundChatMessage } from "../packages/desktop/src/main/messagingChannels/channelConnector.ts";
import { createChannelConnector, TEST_TEAMS_PORT_ENV } from "../packages/desktop/src/main/messagingChannels/channelFactory.ts";
import { MessagingChannelsController } from "../packages/desktop/src/main/messagingChannels/channelsController.ts";
import { ChannelsRelay } from "../packages/desktop/src/main/messagingChannels/channelsRelay.ts";
import { ChannelsStore } from "../packages/desktop/src/main/messagingChannels/channelsStore.ts";
import { TeamsConnector, teamsPlainText } from "../packages/desktop/src/main/messagingChannels/teamsConnector.ts";
import { FakePlatforms, waitFor } from "./messaging-channels-fakes.ts";
import { encryption, ScriptedWindow, TOKENS, WORKSPACE } from "./messaging-channels-harness.ts";
import { FakeTeams, signJwt, TEAMS_APP_ID, TEAMS_SECRET } from "./messaging-channels-teams-fake.ts";

const AAD = "6a1c0f8e-1111-4222-8333-944455556666";
const CONVERSATION = "a:1Teams_Personal_Conversation_Id_With_A_Long_Opaque_Value_0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";

async function connected(t: TestContext, options: { clientSecret?: string } = {}) {
  const fake = new FakeTeams();
  await fake.start();
  t.after(() => fake.stop());
  const connector = new TeamsConnector({
    clientSecret: options.clientSecret ?? TEAMS_SECRET,
    appIdentity: TEAMS_APP_ID,
    apiBaseUrl: `${fake.base}/teams`,
    allowLoopbackGateway: true,
    listenPort: 0,
  });
  const messages: InboundChatMessage[] = [];
  const abort = new AbortController();
  t.after(() => abort.abort());
  const connection = await connector.connect((message) => messages.push(message), abort.signal);
  return { fake, connector, connection, messages, port: connector.listeningPort!, abort };
}

test("a rejected client secret is an auth error and nothing listens", async (t) => {
  const fake = new FakeTeams();
  await fake.start();
  t.after(() => fake.stop());
  const connector = new TeamsConnector({ clientSecret: "wrong-secret-value", appIdentity: TEAMS_APP_ID, apiBaseUrl: `${fake.base}/teams`, allowLoopbackGateway: true, listenPort: 0 });
  await assert.rejects(connector.connect(() => {}, new AbortController().signal), (error: unknown) => error instanceof ChannelConnectorError && error.kind === "auth");
  assert.equal(connector.listeningPort, null);
  assert.equal(fake.tokenRequests[0]?.get("scope"), "https://api.botframework.com/.default");
  assert.equal(fake.tokenRequests[0]?.get("grant_type"), "client_credentials");
});

test("a signed personal message is delivered; the endpoint is loopback-only", async (t) => {
  const { fake, connection, messages, port, connector } = await connected(t);
  assert.deepEqual(connection.identity, { botId: TEAMS_APP_ID, botName: "Microsoft Teams bot" });
  assert.ok(port > 0);
  const status = await fake.push(port, fake.activity({ conversationId: CONVERSATION, aadObjectId: AAD, text: "<at>Orvlet</at> Fix the build &amp; report" }));
  assert.equal(status, 200);
  await waitFor(() => messages.length === 1, 2_000, "delivered");
  const message = messages[0]!;
  assert.equal(message.chatId, CONVERSATION);
  assert.equal(message.senderId, AAD);
  assert.equal(message.senderLabel, "Tess Teams");
  assert.equal(message.text, "Fix the build & report");
  assert.equal(message.direct, true);
  assert.ok(Math.abs(message.sentAt - Date.now()) < 5_000);
  // A channel post is delivered as not direct (the controller ignores it).
  await fake.push(port, fake.activity({ conversationId: "19:channel@thread.tacv2", aadObjectId: AAD, text: "hi", personal: false }));
  await waitFor(() => messages.length === 2, 2_000, "channel post delivered as not direct");
  assert.equal(messages[1]!.direct, false);
  // The listener is bound to the loopback address only.
  assert.equal(connector.listeningAddress, "127.0.0.1");
  assert.equal(connector.listeningPort, port);
  connection.close();
  assert.deepEqual(await connection.closed, { planned: true });
  assert.equal(connector.listeningPort, null);
  await assert.rejects(fake.push(port, fake.activity({ conversationId: CONVERSATION, aadObjectId: AAD, text: "after close" })));
});

test("unsigned, forged, wrong-audience, expired and mismatched requests never reach Orvlet", async (t) => {
  const { fake, messages, port } = await connected(t);
  const activity = fake.activity({ conversationId: CONVERSATION, aadObjectId: AAD, text: "forged" });
  const now = Math.floor(Date.now() / 1000);
  const cases: Array<[string, Parameters<FakeTeams["push"]>[2], number]> = [
    ["no Authorization", { authorization: null }, 401],
    ["not a bearer JWT", { authorization: "Basic abc" }, 401],
    ["signed by an unpublished key", { authorization: `Bearer ${signJwt(fake.strangerKeys.privateKey, "fake-key-1", fake.claims())}` }, 401],
    ["unknown key id", { authorization: `Bearer ${signJwt(fake.keys.privateKey, "other-kid", fake.claims())}` }, 401],
    ["another bot's audience", { claims: fake.claims({ aud: "11111111-2222-4333-8444-555555555555" }) }, 401],
    ["another issuer", { claims: fake.claims({ iss: "https://evil.example" }) }, 401],
    ["expired", { claims: fake.claims({ exp: now - 3600 }) }, 401],
    ["not yet valid", { claims: fake.claims({ nbf: now + 3600 }) }, 401],
    ["service URL claim mismatch", { claims: fake.claims({ serviceurl: "https://smba.trafficmanager.net/amer/" }) }, 401],
    ["GET", { method: "GET" }, 405],
    ["another path", { path: "/api/other" }, 404],
    ["malformed JSON", { rawBody: "{not json" }, 400],
    ["oversized body", { rawBody: JSON.stringify({ ...activity, text: "x".repeat(300 * 1024) }) }, 413],
  ];
  for (const [label, options, expected] of cases) {
    assert.equal(await fake.push(port, activity, options), expected, label);
  }
  const insecure = fake.activity({ conversationId: CONVERSATION, aadObjectId: AAD, text: "insecure", serviceUrl: "http://smba.example.com/" });
  assert.equal(await fake.push(port, insecure, { claims: fake.claims({ serviceurl: "http://smba.example.com/" }) }), 400, "a plain-http, non-loopback service URL");
  assert.equal(messages.length, 0);
  assert.ok(fake.keyFetches <= 2, `unknown key ids refetch at most once a minute (fetched ${fake.keyFetches})`);
});

test("replies and edits go to the verified service URL with the bot token", async (t) => {
  const { fake, connector, messages, port } = await connected(t);
  await assert.rejects(connector.send(CONVERSATION, "too early"), /must send a message/u);
  await fake.push(port, fake.activity({ conversationId: CONVERSATION, aadObjectId: AAD, text: "hello" }));
  await waitFor(() => messages.length === 1, 2_000, "delivered");
  const ref = await connector.send(CONVERSATION, "Working on it");
  await connector.edit(ref, "Working on it… done");
  assert.deepEqual(fake.textsTo(CONVERSATION), ["Working on it… done"]);
  assert.match(fake.sent[0]!.authorization ?? "", /^Bearer teams-access-1$/u);
  assert.equal(fake.tokenRequests.length, 1, "the access token is reused until it nears expiry");
  assert.equal(teamsPlainText("<p>Hi <at>Bot</at>&nbsp;there</p>"), "Hi there");
});

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

test("a Teams chat starts a task, and joins a task started in Telegram with /link", async (t) => {
  const teams = new FakeTeams();
  await teams.start();
  const platforms = new FakePlatforms({ ...TOKENS, discordHeartbeatMs: 1_000 });
  await platforms.start();
  const port = await freePort();
  const previousPort = process.env[TEST_TEAMS_PORT_ENV];
  process.env[TEST_TEAMS_PORT_ENV] = String(port);
  const dir = await mkdtemp(join(tmpdir(), "orvlet-teams-"));
  const logs: string[] = [];
  const logger = { info: (...args: unknown[]) => logs.push(args.map(String).join(" ")), warn: (...args: unknown[]) => logs.push(args.map(String).join(" ")) };
  const window = new ScriptedWindow();
  const relay = new ChannelsRelay({
    windowOrder: () => [1],
    send: (_windowId, request) => {
      window.requests.push(request);
      setTimeout(() => {
        if (request.method === "task.link") {
          const params = request.params as { taskId: string; workspace: string };
          relay.resolve(1, window.tasks.has(params.taskId) && params.workspace === WORKSPACE.key
            ? { requestId: request.requestId, ok: true, result: { taskId: params.taskId } }
            : { requestId: request.requestId, ok: false, error: { code: "not_found", message: "no task" } });
          return;
        }
        relay.resolve(1, window.answer(request));
      }, 5);
      return true;
    },
    sendState: (_windowId, state) => window.states.push(state),
    timeoutMs: 2_000,
  });
  window.relay = relay;
  const controller = new MessagingChannelsController({
    store: new ChannelsStore(join(dir, "messaging-channels.json"), encryption),
    relay,
    createConnector: (kind, tokens) => {
      const connector = createChannelConnector(kind, tokens, kind === "teams" ? teams.base : platforms.base);
      if (kind === "telegram") (connector as unknown as { pollTimeoutSeconds: number }).pollTimeoutSeconds = 1;
      return connector;
    },
    logger,
    onStateChanged: () => {},
    backoff: { initialDelayMs: 20, maxDelayMs: 100, jitterRatio: 0, failureWindowMs: 10_000, maxFailuresInWindow: 3, healthyAfterMs: 10_000 },
  });
  await controller.initialize();
  t.after(async () => {
    await controller.shutdown();
    await teams.stop();
    await platforms.stop();
    if (previousPort === undefined) delete process.env[TEST_TEAMS_PORT_ENV];
    else process.env[TEST_TEAMS_PORT_ENV] = previousPort;
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // Settings: a Teams channel needs the App ID; the client secret never comes back.
  const missing = await controller.command({ type: "add", platform: "teams", name: "Teams bot", botToken: TEAMS_SECRET });
  assert.equal(missing.ok, false);
  const added = await controller.command({ type: "add", platform: "teams", name: "Teams bot", botToken: TEAMS_SECRET, appToken: TEAMS_APP_ID });
  assert.ok(added.ok, added.ok ? "" : added.message);
  assert.equal(JSON.stringify(added.state).includes(TEAMS_SECRET), false);
  const teamsId = added.state.channels.find((channel) => channel.platform === "teams")!.id;
  assert.ok((await controller.command({ type: "update", channelId: teamsId, enabled: true, defaultWorkspace: WORKSPACE })).ok);
  await waitFor(() => controller.getState().channels.find((channel) => channel.id === teamsId)?.status.connection === "connected", 5_000, "Teams connected");
  assert.equal(controller.getState().channels.find((channel) => channel.id === teamsId)?.status.botName, "Microsoft Teams bot");

  // An unknown sender is ignored; an allowed one starts a task and gets the answer in Teams.
  assert.equal(await teams.push(port, teams.activity({ conversationId: CONVERSATION, aadObjectId: AAD, text: "Who am I?" })), 200);
  await waitFor(() => (controller.getState().channels.find((channel) => channel.id === teamsId)?.ignored.length ?? 0) === 1, 5_000, "unknown sender ignored");
  assert.ok((await controller.command({ type: "addSender", channelId: teamsId, senderId: AAD, label: "Tess" })).ok);
  await teams.push(port, teams.activity({ conversationId: CONVERSATION, aadObjectId: AAD, text: "Fix the failing build" }));
  const teamsTask = await waitFor(() => window.tasks.get("task-1"), 5_000, "Teams task start");
  assert.match(teamsTask.texts[0]!, /Fix the failing build/u);
  await waitFor(() => teams.textsTo(CONVERSATION).some((text) => text.startsWith("Started a task in app")), 5_000, "start reply in Teams");

  // Telegram starts another task; Teams joins it with a one-time code and continues it.
  const telegram = await controller.command({ type: "add", platform: "telegram", name: "Telegram bot", botToken: TOKENS.telegramToken });
  assert.ok(telegram.ok);
  const telegramId = telegram.state.channels.find((channel) => channel.platform === "telegram")!.id;
  assert.ok((await controller.command({ type: "addSender", channelId: telegramId, senderId: "5", label: "Tess" })).ok);
  assert.ok((await controller.command({ type: "update", channelId: telegramId, enabled: true, defaultWorkspace: WORKSPACE })).ok);
  await waitFor(() => controller.getState().channels.find((channel) => channel.id === telegramId)?.status.connection === "connected", 5_000, "Telegram connected");
  platforms.pushTelegram({ chatId: 77, fromId: 5, text: "Plan the release", username: "tess" });
  const shared = await waitFor(() => window.tasks.get("task-2"), 5_000, "Telegram task start");

  const issued = await controller.command({ type: "createContextLink", taskId: shared.taskId, workspace: WORKSPACE.key });
  assert.ok(issued.ok && issued.contextLink, "a link code was issued");
  const code = issued.contextLink.code;
  await teams.push(port, teams.activity({ conversationId: CONVERSATION, aadObjectId: AAD, text: `/link ${code}` }));
  await waitFor(() => teams.textsTo(CONVERSATION).some((text) => text.includes("Linked this chat to the existing task")), 5_000, "Teams chat linked");
  await teams.push(port, teams.activity({ conversationId: CONVERSATION, aadObjectId: AAD, text: "Add the changelog step" }));
  await waitFor(() => shared.texts.length === 2, 5_000, "the Teams follow-up reached the Telegram-started task");
  assert.match(shared.texts[1]!, /Add the changelog step/u);
  assert.equal(teamsTask.texts.length, 1, "the earlier Teams task did not receive it");
  // The code is consumed once.
  await teams.push(port, teams.activity({ conversationId: CONVERSATION, aadObjectId: AAD, text: `/link ${code}` }));
  await waitFor(() => teams.textsTo(CONVERSATION).some((text) => text.includes("invalid or expired")), 5_000, "a reused code is refused");

  for (const line of logs) {
    assert.ok(!line.includes(TEAMS_SECRET), `client secret in log: ${line}`);
    assert.ok(!line.includes(code), `link code in log: ${line}`);
  }
});
