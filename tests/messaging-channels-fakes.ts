// Fake Telegram, Slack and Discord APIs on 127.0.0.1 for the messaging-channel tests
// (specs/messaging-channels.md, "Verification"). One HTTP server serves /telegram, /slack and
// /discord like the test-only base URL override expects; Slack Socket Mode and the Discord gateway
// use the minimal WebSocket server next to it. Nothing here contacts a real platform.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { acceptWebSocket, type FakeSocket } from "./messaging-channels-fake-socket.ts";

// ── Shared recording ──

export interface SentMessage {
  platform: "telegram" | "slack" | "discord";
  chatId: string;
  messageId: string;
  text: string;
  edits: string[];
  at: number;
  editTimes: number[];
  /** Discord's allowed_mentions of the create request. */
  allowedMentions?: unknown;
}

export interface RecordedRequest {
  platform: "telegram" | "slack" | "discord";
  method: string;
  url: string;
  authorization: string | undefined;
  at: number;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

export interface FakePlatformsOptions {
  telegramToken: string;
  slackBotToken: string;
  slackAppToken: string;
  discordToken: string;
  discordHeartbeatMs?: number;
}

export class FakePlatforms {
  private server!: Server;
  base = "";
  readonly requests: RecordedRequest[] = [];
  readonly sent: SentMessage[] = [];
  /** Next answers to force per `${platform}:${method}`: an HTTP status (429 is rate limited). */
  readonly failNext = new Map<string, number[]>();
  private nextMessageId = 100;

  // Telegram
  private telegramUpdates: unknown[] = [];
  private telegramUpdateId = 1;
  private telegramWaiters: (() => void)[] = [];
  telegramPolls = 0;
  /** Makes getUpdates fail with this status (e.g. 500 or 401) while set. */
  telegramPollStatus: number | null = null;

  // Slack
  readonly slackSockets: FakeSocket[] = [];
  private slackEnvelope = 1;
  slackConnectionsOpened = 0;

  // Discord
  readonly discordSockets: FakeSocket[] = [];
  private discordSeq = 0;
  private discordSession: string | null = null;
  discordIdentifies = 0;
  discordResumes = 0;
  discordAcks = true;

  constructor(readonly options: FakePlatformsOptions) {}

  async start(port = 0): Promise<void> {
    this.server = createServer((request, response) => void this.handle(request, response));
    this.server.on("upgrade", (request, socket) => this.upgrade(request, socket));
    await new Promise<void>((resolve) => this.server.listen(port, "127.0.0.1", resolve));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    for (const waiter of this.telegramWaiters.splice(0)) waiter();
    for (const socket of [...this.slackSockets, ...this.discordSockets]) socket.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Open WebSocket connections and pending long polls (a clean shutdown leaves none). */
  openConnections(): number {
    return [...this.slackSockets, ...this.discordSockets].filter((socket) => !socket.closed).length;
  }

  private takeFailure(key: string): number | undefined {
    const queue = this.failNext.get(key);
    return queue?.shift();
  }

  private record(platform: RecordedRequest["platform"], method: string, request: IncomingMessage): void {
    this.requests.push({ platform, method, url: request.url ?? "", authorization: request.headers.authorization, at: Date.now() });
  }

  private sendMessage(platform: SentMessage["platform"], chatId: string, text: string): SentMessage {
    const message = { platform, chatId, messageId: String(this.nextMessageId++), text, edits: [], at: Date.now(), editTimes: [] };
    this.sent.push(message);
    return message;
  }

  private editMessage(chatId: string, messageId: string, text: string): SentMessage | undefined {
    const message = this.sent.find((entry) => entry.chatId === chatId && entry.messageId === messageId);
    if (message) {
      message.edits.push(text);
      message.editTimes.push(Date.now());
      message.text = text;
    }
    return message;
  }

  /** Text of every message sent to a chat, latest version. */
  textsTo(chatId: string): string[] {
    return this.sent.filter((message) => message.chatId === chatId).map((message) => message.text);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", this.base);
    if (url.pathname.startsWith("/telegram/")) return this.telegram(url, request, response);
    if (url.pathname.startsWith("/slack/")) return this.slack(url, request, response);
    if (url.pathname.startsWith("/discord/")) return this.discord(url, request, response);
    json(response, 404, { error: "not found" });
  }

  // ── Telegram Bot API ──

  pushTelegram(input: { chatId: number; fromId: number; text: string; chatType?: string; username?: string; date?: number; isBot?: boolean }): void {
    this.telegramUpdates.push({
      update_id: this.telegramUpdateId++,
      message: {
        message_id: this.nextMessageId++,
        date: input.date ?? Math.floor(Date.now() / 1000),
        text: input.text,
        chat: { id: input.chatId, type: input.chatType ?? "private" },
        from: { id: input.fromId, is_bot: input.isBot ?? false, first_name: "Tess", ...(input.username ? { username: input.username } : {}) },
      },
    });
    for (const waiter of this.telegramWaiters.splice(0)) waiter();
  }

  private async telegram(url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const match = /^\/telegram\/bot([^/]+)\/([A-Za-z]+)$/u.exec(url.pathname);
    const method = match?.[2] ?? "";
    this.record("telegram", method, request);
    const body = await readBody(request);
    if (!match || match[1] !== this.options.telegramToken) {
      json(response, 401, { ok: false, error_code: 401, description: "Unauthorized" });
      return;
    }
    const failure = this.takeFailure(`telegram:${method}`);
    if (failure === 429) return json(response, 429, { ok: false, error_code: 429, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } });
    if (failure) return json(response, failure, { ok: false, error_code: failure, description: `Failure ${failure}` });
    switch (method) {
      case "getMe":
        return json(response, 200, { ok: true, result: { id: 4242, is_bot: true, username: "orvlet_test_bot", first_name: "Orvlet" } });
      case "getUpdates": {
        this.telegramPolls += 1;
        if (this.telegramPollStatus) {
          return json(response, this.telegramPollStatus, { ok: false, error_code: this.telegramPollStatus, description: "Poll failure" });
        }
        const offset = typeof body.offset === "number" ? body.offset : 0;
        this.telegramUpdates = this.telegramUpdates.filter((update) => (update as { update_id: number }).update_id >= offset);
        if (this.telegramUpdates.length === 0) {
          const timeout = Math.min(Number(body.timeout ?? 0), 5) * 1000;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, timeout);
            this.telegramWaiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
            request.on("close", () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        if (response.destroyed || response.writableEnded) return;
        return json(response, 200, { ok: true, result: this.telegramUpdates });
      }
      case "sendMessage": {
        const message = this.sendMessage("telegram", String(body.chat_id), String(body.text ?? ""));
        return json(response, 200, { ok: true, result: { message_id: Number(message.messageId), chat: { id: body.chat_id } } });
      }
      case "editMessageText": {
        const message = this.editMessage(String(body.chat_id), String(body.message_id), String(body.text ?? ""));
        return message
          ? json(response, 200, { ok: true, result: { message_id: body.message_id } })
          : json(response, 400, { ok: false, error_code: 400, description: "Bad Request: message to edit not found" });
      }
      default:
        return json(response, 404, { ok: false, error_code: 404, description: "Not Found" });
    }
  }

  // ── Slack Web API + Socket Mode ──

  pushSlack(input: { channel: string; user: string; text: string; channelType?: string; ts?: number; botId?: string }): void {
    const socket = this.slackSockets.findLast((candidate) => !candidate.closed);
    socket?.send({
      envelope_id: `env-${this.slackEnvelope++}`,
      type: "events_api",
      payload: {
        event: {
          type: "message",
          user: input.user,
          text: input.text,
          channel: input.channel,
          channel_type: input.channelType ?? "im",
          ts: String(input.ts ?? Date.now() / 1000),
          ...(input.botId ? { bot_id: input.botId } : {}),
        },
      },
    });
  }

  slackAcks(): string[] {
    return this.slackSockets.flatMap((socket) =>
      socket.received.flatMap((value) => (value && typeof value === "object" && "envelope_id" in value ? [String((value as { envelope_id: string }).envelope_id)] : [])),
    );
  }

  slackDisconnect(): void {
    this.slackSockets.findLast((socket) => !socket.closed)?.send({ type: "disconnect", reason: "refresh_requested" });
  }

  private async slack(url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = url.pathname.slice("/slack/".length);
    this.record("slack", method, request);
    const body = await readBody(request);
    const token = (request.headers.authorization ?? "").replace(/^Bearer /u, "");
    const failure = this.takeFailure(`slack:${method}`);
    if (failure === 429) return json(response, 429, { ok: false, error: "ratelimited" }, { "retry-after": "1" });
    if (failure) return json(response, failure, { ok: false, error: "fatal_error" });
    if (method === "apps.connections.open") {
      if (token !== this.options.slackAppToken) return json(response, 200, { ok: false, error: "invalid_auth" });
      this.slackConnectionsOpened += 1;
      return json(response, 200, { ok: true, url: `${this.base.replace("http:", "ws:")}/slack/socket` });
    }
    if (token !== this.options.slackBotToken) return json(response, 200, { ok: false, error: "invalid_auth" });
    switch (method) {
      case "auth.test":
        return json(response, 200, { ok: true, user_id: "UBOT", user: "orvlet_test_bot" });
      case "chat.postMessage": {
        const message = this.sendMessage("slack", String(body.channel), String(body.text ?? ""));
        return json(response, 200, { ok: true, channel: body.channel, ts: message.messageId });
      }
      case "chat.update": {
        const message = this.editMessage(String(body.channel), String(body.ts), String(body.text ?? ""));
        return json(response, 200, message ? { ok: true, channel: body.channel, ts: body.ts } : { ok: false, error: "message_not_found" });
      }
      default:
        return json(response, 200, { ok: false, error: "unknown_method" });
    }
  }

  // ── Discord REST + Gateway ──

  pushDiscord(input: { channelId: string; authorId: string; content: string; guildId?: string; bot?: boolean; timestamp?: string }): void {
    const socket = this.discordSockets.findLast((candidate) => !candidate.closed);
    socket?.send({
      op: 0,
      t: "MESSAGE_CREATE",
      s: ++this.discordSeq,
      d: {
        id: String(this.nextMessageId++),
        channel_id: input.channelId,
        content: input.content,
        timestamp: input.timestamp ?? new Date().toISOString(),
        author: { id: input.authorId, username: "tess", bot: input.bot ?? false },
        ...(input.guildId ? { guild_id: input.guildId } : {}),
      },
    });
  }

  discordReconnect(): void {
    this.discordSockets.findLast((socket) => !socket.closed)?.send({ op: 7, d: null });
  }

  private upgrade(request: IncomingMessage, socket: Duplex): void {
    const url = new URL(request.url ?? "/", this.base);
    if (url.pathname === "/slack/socket") {
      const fake = acceptWebSocket(request, socket);
      this.slackSockets.push(fake);
      fake.send({ type: "hello", num_connections: 1 });
      return;
    }
    if (url.pathname === "/discord/gateway") {
      const fake = acceptWebSocket(request, socket);
      this.discordSockets.push(fake);
      fake.onMessage = (value) => this.discordGateway(fake, value as { op?: number; d?: Record<string, unknown> });
      fake.send({ op: 10, d: { heartbeat_interval: this.options.discordHeartbeatMs ?? 41_250 } });
      return;
    }
    socket.destroy();
  }

  private discordGateway(socket: FakeSocket, payload: { op?: number; d?: Record<string, unknown> }): void {
    switch (payload.op) {
      case 1:
        if (this.discordAcks) socket.send({ op: 11 });
        return;
      case 2:
        this.discordIdentifies += 1;
        if (payload.d?.token !== this.options.discordToken) {
          socket.close(4004);
          return;
        }
        this.discordSession = `session-${this.discordIdentifies}`;
        socket.send({
          op: 0,
          t: "READY",
          s: ++this.discordSeq,
          d: {
            session_id: this.discordSession,
            resume_gateway_url: `${this.base.replace("http:", "ws:")}/discord/gateway`,
            user: { id: "BOT", username: "orvlet_test_bot" },
          },
        });
        return;
      case 6:
        this.discordResumes += 1;
        if (payload.d?.token === this.options.discordToken && payload.d?.session_id === this.discordSession) {
          socket.send({ op: 0, t: "RESUMED", s: ++this.discordSeq, d: {} });
        } else {
          socket.send({ op: 9, d: false });
        }
        return;
      default:
        return;
    }
  }

  private async discord(url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = url.pathname.slice("/discord".length);
    this.record("discord", `${request.method} ${path.replace(/\d+/gu, ":id")}`, request);
    const body = await readBody(request);
    if (request.headers.authorization !== `Bot ${this.options.discordToken}`) return json(response, 401, { message: "401: Unauthorized", code: 0 });
    const failure = this.takeFailure(`discord:${request.method}`);
    if (failure === 429) return json(response, 429, { message: "You are being rate limited.", retry_after: 1, global: false });
    if (failure) return json(response, failure, { message: "Server error" });
    if (path === "/gateway/bot") return json(response, 200, { url: `${this.base.replace("http:", "ws:")}/discord/gateway`, shards: 1 });
    const create = /^\/channels\/([^/]+)\/messages$/u.exec(path);
    if (create && request.method === "POST") {
      const message = this.sendMessage("discord", decodeURIComponent(create[1]!), String(body.content ?? ""));
      message.allowedMentions = body.allowed_mentions;
      return json(response, 200, { id: message.messageId, channel_id: create[1], allowed_mentions: body.allowed_mentions });
    }
    const edit = /^\/channels\/([^/]+)\/messages\/([^/]+)$/u.exec(path);
    if (edit && request.method === "PATCH") {
      const message = this.editMessage(decodeURIComponent(edit[1]!), decodeURIComponent(edit[2]!), String(body.content ?? ""));
      return message ? json(response, 200, { id: message.messageId }) : json(response, 404, { message: "Unknown Message" });
    }
    return json(response, 404, { message: "404: Not Found" });
  }
}

/** Waits until `check` returns a truthy value, or fails after `timeoutMs`. */
export async function waitFor<T>(check: () => T | undefined | null | false, timeoutMs = 5_000, label = "condition"): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
