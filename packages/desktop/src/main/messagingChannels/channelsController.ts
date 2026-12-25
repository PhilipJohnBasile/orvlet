// Messaging channels (specs/messaging-channels.md): the stored channels, their connection loops,
// the allowlist and pairing gate in front of the router, and the Settings commands. Off by default:
// a channel connects only while it is enabled, has a token and Orvlet runs. Tokens never leave
// this class except to the connectors. Electron-free.
import { randomUUID } from "node:crypto";
import {
  MESSAGING_CHANNELS_MAX_CHANNELS,
  MESSAGING_CHANNELS_MAX_IGNORED,
  MESSAGING_CHANNELS_MAX_LINKS,
  MESSAGING_CHANNELS_MAX_SENDERS,
  messagingChannelsCommandSchema,
  type MessagingChannelConfig,
  type MessagingChannelIgnored,
  type MessagingChannelsCommand,
  type MessagingChannelsCommandResult,
  type MessagingChannelsState,
  type MessagingChannelsTaskReport,
  type MessagingPlatform,
} from "@orvlet/shared/messaging-channels";
import type { RestartBackoffOptions } from "@orvlet/shared/restart-backoff";
import type { AutomationSlackChannelMessageEvent } from "@orvlet/shared";
import { slackChannelPostEvent } from "./channelPosts.js";
import { redactSecrets, type ChannelConnector, type InboundChatMessage } from "./channelConnector.js";
import { isTimelyMessage } from "./channelInbound.js";
import { ChannelOutbox } from "./channelOutbox.js";
import { PairingSession } from "./channelPairing.js";
import { AgentContextLinkCodes } from "./agentContextLink.row1373.js";
import type { ChannelHandoffRegistry } from "./channelHandoff.row1524.js";
import { handoffRouterDeps, handoffStateSummary, isHandoffCommand, runHandoffCommand } from "./channelsHandoffWiring.row1524.js";
import { ChannelRouter } from "./channelRouter.js";
import type { ChannelsRelay } from "./channelsRelay.js";
import type { ChannelLink, ChannelsData, ChannelsStore, ChannelTokens } from "./channelsStore.js";
import { connectorStateFor, withCursor, withoutCursor } from "./channelCursors.js";
import { ChannelSupervisor } from "./channelSupervisor.js";
import { assertCanLogIn, checkPastedTokens, checkTokens, CommandError } from "./channelTokens.js";
import { startWechatChannelLogin, type WechatLogin, type WechatLoginOptions } from "./wechatLogin.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface ChannelsControllerDeps {
  store: ChannelsStore;
  relay: ChannelsRelay;
  createConnector(platform: MessagingPlatform, tokens: ChannelTokens, state?: ReturnType<typeof connectorStateFor>): ChannelConnector;
  logger: Logger;
  onStateChanged(state: MessagingChannelsState): void;
  /** A Slack channel post for the automation scheduler (row 1406); never routed to a task here. */
  onChannelPost?(post: AutomationSlackChannelMessageEvent): void;
  /** Enrollment and acknowledged-handoff registry (row 1524); absent in tests that do not configure it. */
  handoff?: ChannelHandoffRegistry;
  now?: () => number;
  pick?: (max: number) => number;
  backoff?: Partial<RestartBackoffOptions>;
  wechatLogin?: // where a WeChat QR login is requested (row 1620): the loopback host under the test override
    Pick<WechatLoginOptions, "apiBaseUrl" | "allowLoopback" | "fetch" | "pollSpacingMs" | "longPollTimeoutMs">;
}

interface ChannelRuntime {
  supervisor: ChannelSupervisor | null;
  connector: ChannelConnector | null;
  outbox: ChannelOutbox;
  pairing: PairingSession | null;
  ignored: MessagingChannelIgnored[];
  login: WechatLogin | null; // the WeChat QR login while it runs and after it ended (memory only)
}

export class MessagingChannelsController {
  private data: ChannelsData = { channels: [], links: [], tokens: {} };
  private readonly runtimes = new Map<string, ChannelRuntime>();
  private readonly router: ChannelRouter;
  /** One-use task-link codes, memory only (specs/channel-context-link.row1373.md). */
  private readonly contextLinks: AgentContextLinkCodes;
  private readonly now: () => number;
  private problem: string | undefined;
  private writable = true;
  private shutDown = false;

  constructor(private readonly deps: ChannelsControllerDeps) {
    this.now = deps.now ?? Date.now;
    this.contextLinks = new AgentContextLinkCodes({ now: this.now });
    this.router = new ChannelRouter({
      relay: deps.relay,
      config: (id) => this.data.channels.find((channel) => channel.id === id) ?? null,
      outbox: (id) => this.runtimes.get(id)?.outbox ?? null,
      link: (channelId, chatId) => this.data.links.find((link) => link.channelId === channelId && link.chatId === chatId) ?? null,
      setLink: (link, channelId, chatId) => this.setLink(link, channelId, chatId),
      consumeContextLink: (code) => this.contextLinks.consume(code),
      ...handoffRouterDeps({ registry: deps.handoff, linkCodes: this.contextLinks, channel: (id) => this.data.channels.find((c) => c.id === id) ?? null, onChanged: () => this.emit() }),
      log: (channelId, message) => this.log(channelId, message),
      anyEnabled: () => this.data.channels.some((channel) => channel.enabled),
      now: this.now,
      ...(deps.pick ? { pick: deps.pick } : {}),
    });
  }

  async initialize(): Promise<void> {
    await this.deps.handoff?.load();
    const loaded = await this.deps.store.load();
    if (loaded.kind === "loaded") this.data = loaded.data;
    if (loaded.kind === "unreadable") {
      this.problem = loaded.reason;
      this.writable = false;
      this.deps.logger.warn("[messaging-channels]", loaded.reason);
    }
    for (const channel of this.data.channels) this.ensureRuntime(channel.id);
    for (const channel of this.data.channels) void this.applyConnection(channel.id);
    this.router.publishWatch();
    this.emit();
  }

  getState(): MessagingChannelsState {
    return {
      channels: this.data.channels.map((channel) => {
        const runtime = this.runtimes.get(channel.id);
        const pairing = runtime?.pairing?.open ? runtime.pairing : null;
        return {
          ...channel,
          hasToken: Boolean(this.data.tokens[channel.id]?.botToken),
          status: runtime?.supervisor?.currentStatus ?? { connection: "off" as const },
          pairing: pairing ? { expiresAt: pairing.expiresAt, codesIssued: pairing.codesIssued, wrongCodes: pairing.wrongCodes } : null,
          ignored: runtime?.ignored ?? [],
          ...(channel.platform === "wechat" ? { login: runtime?.login?.state ?? null } : {}),
        };
      }),
      ...(this.problem ? { problem: this.problem } : {}),
      ...(this.deps.handoff ? { handoff: handoffStateSummary(this.deps.handoff) } : {}),
    };
  }

  async command(input: unknown): Promise<MessagingChannelsCommandResult> {
    const parsed = messagingChannelsCommandSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, state: this.getState(), message: parsed.error.issues[0]?.message ?? "Invalid request." };
    }
    if (parsed.data.type === "createContextLink") {
      const contextLink = this.contextLinks.issue(parsed.data.taskId, parsed.data.workspace);
      return contextLink
        ? { ok: true, state: this.getState(), contextLink }
        : { ok: false, state: this.getState(), message: "Too many link codes are waiting. Use or let one expire first." };
    }
    try {
      const message = await this.run(parsed.data);
      this.emit();
      return { ok: true, state: this.getState(), ...(message ? { message } : {}) };
    } catch (error) {
      this.emit();
      const message = error instanceof CommandError ? error.message : "Orvlet could not save the messaging channels. Is the keychain available?";
      if (!(error instanceof CommandError)) this.deps.logger.warn("[messaging-channels] command failed:", parsed.data.type);
      return { ok: false, state: this.getState(), message };
    }
  }

  handleReport(report: MessagingChannelsTaskReport): void {
    this.router.handleReport(report);
  }

  async shutdown(): Promise<void> {
    this.shutDown = true;
    this.contextLinks.clear();
    this.router.close();
    for (const runtime of this.runtimes.values()) runtime.login?.cancel();
    this.deps.relay.failAll("Orvlet is quitting.");
    await Promise.all([...this.runtimes.keys()].map((id) => this.stopChannel(id)));
    for (const runtime of this.runtimes.values()) runtime.outbox.close();
  }

  private channel(id: string): MessagingChannelConfig {
    const channel = this.data.channels.find((candidate) => candidate.id === id);
    if (!channel) throw new CommandError("This channel no longer exists.");
    return channel;
  }

  private async persist(next: ChannelsData): Promise<void> {
    if (!this.writable) throw new CommandError("The messaging channels file could not be read, so it is not changed.");
    await this.deps.store.save(next);
    this.data = next;
  }

  private async updateChannel(id: string, change: Partial<MessagingChannelConfig>): Promise<MessagingChannelConfig> {
    const current = this.channel(id);
    const updated = { ...current, ...change };
    await this.persist({ ...this.data, channels: this.data.channels.map((channel) => (channel.id === id ? updated : channel)) });
    return updated;
  }

  private async run(command: MessagingChannelsCommand): Promise<string | undefined> {
    if (isHandoffCommand(command)) {
      const host = { registry: this.deps.handoff, channel: (id: string) => this.channel(id), log: (c: string, m: string) => this.log(c, m), sendToChat: async (c: string, chat: string, text: string) => { await this.ensureRuntime(c).outbox.send(chat, text); } };
      try { return await runHandoffCommand(host, command); } catch (error) { throw new CommandError(error instanceof Error ? error.message : "That channel handoff command could not be completed."); }
    }
    switch (command.type) {
      case "add": {
        if (this.data.channels.length >= MESSAGING_CHANNELS_MAX_CHANNELS) throw new CommandError("You have the most channels Orvlet allows.");
        const tokens = checkTokens(command.platform, command);
        const channel: MessagingChannelConfig = {
          id: randomUUID(),
          platform: command.platform,
          name: command.name,
          enabled: false,
          approveFromChat: false,
          defaultWorkspace: null,
          allowedSenders: [],
          createdAt: this.now(),
        };
        // A WeChat channel has no token until its QR login is confirmed.
        await this.persist({ ...this.data, channels: [...this.data.channels, channel], tokens: tokens ? { ...this.data.tokens, [channel.id]: tokens } : this.data.tokens });
        this.ensureRuntime(channel.id);
        this.log(channel.id, "channel added");
        return undefined;
      }
      case "update": {
        const { type: _type, channelId, ...change } = command;
        const defined = Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined));
        const updated = await this.updateChannel(channelId, defined);
        if (command.enabled !== undefined) {
          this.log(channelId, command.enabled ? "enabled" : "disabled");
          if (!updated.enabled) this.router.forgetChannel(channelId);
          this.router.publishWatch();
          await this.applyConnection(channelId, command.enabled);
        }
        return undefined;
      }
      case "setToken": {
        const channel = this.channel(command.channelId);
        const tokens = checkPastedTokens(channel.platform, command);
        await this.persist({ ...this.data, tokens: { ...this.data.tokens, [channel.id]: tokens } });
        this.log(channel.id, "token replaced");
        await this.restartChannel(channel.id);
        return undefined;
      }
      case "remove": {
        const channel = this.channel(command.channelId);
        const { [channel.id]: _removed, ...tokens } = this.data.tokens;
        await this.persist({
          channels: this.data.channels.filter((candidate) => candidate.id !== channel.id),
          links: this.data.links.filter((link) => link.channelId !== channel.id),
          tokens,
          cursors: withoutCursor(this.data, channel.id),
        });
        this.router.forgetChannel(channel.id);
        this.runtimes.get(channel.id)?.login?.cancel();
        await this.stopChannel(channel.id);
        this.runtimes.get(channel.id)?.outbox.close();
        this.runtimes.delete(channel.id);
        this.log(channel.id, "channel removed");
        return undefined;
      }
      case "reconnect":
        this.channel(command.channelId);
        await this.restartChannel(command.channelId);
        return undefined;
      case "startPairing": {
        const channel = this.channel(command.channelId);
        if (!channel.enabled) throw new CommandError("Turn the channel on first.");
        this.ensureRuntime(channel.id).pairing = new PairingSession(this.now, this.deps.pick);
        this.log(channel.id, "pairing started");
        return undefined;
      }
      case "startLogin": {
        // A WeChat QR login (row 1620); a confirmed login seals the token and allows the scanner.
        const channel = this.channel(command.channelId);
        assertCanLogIn(channel.platform, this.writable);
        this.ensureRuntime(channel.id).login?.cancel();
        this.ensureRuntime(channel.id).login = startWechatChannelLogin({
          options: this.deps.wechatLogin ?? { allowLoopback: false }, now: this.now, emit: () => this.emit(), log: (message) => this.log(channel.id, message),
          // `this.channel` throws when the channel was removed meanwhile, so nothing is sealed for it.
          // A new login starts from a fresh message position.
          saveTokens: (tokens) => this.persist({ ...this.data, tokens: { ...this.data.tokens, [this.channel(channel.id).id]: tokens }, cursors: withoutCursor(this.data, channel.id) }),
          allowOwner: (userId) => this.addSender(channel.id, userId, "WeChat owner (scanned the login code)"), restart: () => this.restartChannel(channel.id),
        });
        return undefined;
      }
      case "cancelLogin":
        return void this.ensureRuntime(this.channel(command.channelId).id).login?.cancel();
      case "cancelPairing":
        this.ensureRuntime(this.channel(command.channelId).id).pairing = null;
        return undefined;
      case "confirmPairing":
        return this.confirmPairing(command.channelId, command.code);
      case "addSender":
        await this.addSender(command.channelId, command.senderId, command.label ?? command.senderId);
        return undefined;
      case "removeSender": {
        const channel = this.channel(command.channelId);
        await this.updateChannel(channel.id, { allowedSenders: channel.allowedSenders.filter((sender) => sender.id !== command.senderId) });
        this.log(channel.id, "sender removed");
        return undefined;
      }
    }
  }

  private async confirmPairing(channelId: string, code: string): Promise<string> {
    const runtime = this.ensureRuntime(this.channel(channelId).id);
    const outcome = runtime.pairing?.confirm(code) ?? { kind: "closed" as const };
    if (outcome.kind === "closed") throw new CommandError("No pairing is open. Start pairing again.");
    if (outcome.kind === "wrong") {
      this.log(channelId, "wrong pairing code");
      if (outcome.ended) runtime.pairing = null;
      throw new CommandError(outcome.ended ? "Too many wrong codes. Pairing ended; start it again." : "That code does not match. Check the code the bot sent.");
    }
    runtime.pairing = null;
    await this.addSender(channelId, outcome.candidate.senderId, outcome.candidate.label);
    void runtime.outbox.send(outcome.candidate.chatId, "Paired. Send a message to start a task.");
    return `Added ${outcome.candidate.label}.`;
  }

  private async addSender(channelId: string, senderId: string, label: string): Promise<void> {
    const channel = this.channel(channelId);
    if (channel.allowedSenders.some((sender) => sender.id === senderId)) return;
    if (channel.allowedSenders.length >= MESSAGING_CHANNELS_MAX_SENDERS) throw new CommandError("This channel has the most senders Orvlet allows.");
    await this.updateChannel(channelId, {
      allowedSenders: [...channel.allowedSenders, { id: senderId, label: label.slice(0, 100), addedAt: this.now() }],
    });
    this.log(channelId, "sender allowed");
  }

  private setLink(link: ChannelLink | null, channelId: string, chatId: string): void {
    const others = this.data.links.filter((entry) => !(entry.channelId === channelId && entry.chatId === chatId));
    const links = (link ? [...others, link] : others).slice(-MESSAGING_CHANNELS_MAX_LINKS);
    const next = { ...this.data, links };
    this.data = next;
    if (this.writable) void this.deps.store.save(next).catch(() => this.deps.logger.warn("[messaging-channels] could not save chat links"));
  }

  private ensureRuntime(channelId: string): ChannelRuntime {
    let runtime = this.runtimes.get(channelId);
    if (!runtime) {
      const created: ChannelRuntime = {
        supervisor: null,
        connector: null,
        pairing: null,
        ignored: [],
        login: null,
        outbox: new ChannelOutbox({
          connector: () => created.connector,
          log: (message) => this.log(channelId, message),
          now: this.now,
        }),
      };
      runtime = created;
      this.runtimes.set(channelId, runtime);
    }
    return runtime;
  }

  /** Starts or stops the channel's loop to match its settings. */
  private async applyConnection(channelId: string, reset = false): Promise<void> {
    const channel = this.data.channels.find((candidate) => candidate.id === channelId);
    const tokens = this.data.tokens[channelId];
    const runtime = this.ensureRuntime(channelId);
    if (this.shutDown || !channel?.enabled || !tokens) {
      await this.stopChannel(channelId);
      return;
    }
    if (!runtime.supervisor) {
      const connector = this.deps.createConnector(channel.platform, tokens, connectorStateFor(channel, this.data, (next) => this.saveCursor(channelId, next)));
      runtime.connector = connector;
      runtime.supervisor = new ChannelSupervisor({
        connector,
        onMessage: (message, connectedAt) => this.onMessage(channelId, message, connectedAt),
        onStatus: () => this.emit(),
        log: (message) => this.log(channelId, message),
        now: this.now,
        ...(this.deps.backoff ? { backoff: this.deps.backoff } : {}),
      });
    }
    runtime.supervisor.start(reset);
  }

  /** Saves a WeChat channel's getupdates cursor (row 1620); a failed write only logs. */
  private async saveCursor(channelId: string, cursor: string): Promise<void> {
    const next = this.writable && !this.shutDown ? withCursor(this.data, channelId, cursor) : null;
    if (next) await this.deps.store.save((this.data = next)).catch(() => this.deps.logger.warn("[messaging-channels] could not save the WeChat message position"));
  }

  private async stopChannel(channelId: string): Promise<void> {
    const runtime = this.runtimes.get(channelId);
    if (!runtime?.supervisor) return;
    const supervisor = runtime.supervisor;
    runtime.supervisor = null;
    runtime.pairing = null;
    await supervisor.stop();
    runtime.connector = null;
    this.emit();
  }

  private async restartChannel(channelId: string): Promise<void> {
    await this.stopChannel(channelId);
    await this.applyConnection(channelId, true);
  }

  private onMessage(channelId: string, message: InboundChatMessage, connectedAt: number): void {
    const channel = this.data.channels.find((candidate) => candidate.id === channelId);
    const runtime = this.runtimes.get(channelId);
    if (!channel?.enabled || !runtime || this.shutDown) return;
    if (!isTimelyMessage(message.sentAt, connectedAt, this.now())) {
      this.log(channelId, "ignored a message with an invalid or stale timestamp");
      return;
    }
    // A group or topic message that @-mentions the bot (Feishu, row 1620) is admitted like a
    // direct message; every other non-direct message is ignored.
    if (!message.direct && message.groupMention !== true) {
      // A Slack channel post goes to the automation scheduler (channelPosts.ts); nothing about it is logged.
      const post = this.deps.onChannelPost ? slackChannelPostEvent(channel, message) : null;
      if (post) this.deps.onChannelPost?.(post);
      this.ignore(channelId, runtime, message, "notDirect");
      return;
    }
    if (!channel.allowedSenders.some((sender) => sender.id === message.senderId)) {
      this.ignore(channelId, runtime, message, "notAllowed");
      // Pairing codes are only answered in a direct chat.
      const issue = message.direct ? runtime.pairing?.issue(message.senderId, message.senderLabel, message.chatId) : undefined;
      if (issue?.kind === "issued") {
        this.log(channelId, "pairing code sent");
        void runtime.outbox.send(message.chatId, `Your Orvlet pairing code is ${issue.display}. Enter it in Orvlet → Settings → Messaging channels.`);
        this.emit();
      }
      return;
    }
    void this.router.handle(channelId, message);
  }

  private ignore(channelId: string, runtime: ChannelRuntime, message: InboundChatMessage, reason: MessagingChannelIgnored["reason"]): void {
    const channel = this.data.channels.find((candidate) => candidate.id === channelId);
    this.deps.logger.info(
      `[messaging-channels] ignored message channel=${channelId} platform=${channel?.platform ?? "?"} reason=${reason}`,
    );
    runtime.ignored = [
      { senderId: message.senderId.slice(0, 64), label: message.senderLabel.slice(0, 100), reason, at: this.now() },
      ...runtime.ignored,
    ].slice(0, MESSAGING_CHANNELS_MAX_IGNORED);
    this.emit();
  }

  private log(channelId: string, message: string): void {
    const tokens = this.data.tokens[channelId];
    this.deps.logger.info(`[messaging-channels] channel=${channelId} ${redactSecrets(message, [tokens?.botToken, tokens?.appToken])}`);
  }

  private emit(): void {
    this.deps.onStateChanged(this.getState());
  }
}
