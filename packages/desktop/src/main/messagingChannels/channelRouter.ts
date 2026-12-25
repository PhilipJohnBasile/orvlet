// What Main does with a message from an allowed sender (specs/messaging-channels.md, "Messages
// and tasks", "Replies", "Approvals"): commands, starting or continuing the linked task through a
// window, and streaming the answer back. Messages of one chat are handled one after another.
// Main never sends agent commands itself; windows do, and re-validate everything. Electron-free.
import { randomInt } from "node:crypto";
import {
  MESSAGING_CHANNELS_MAX_MESSAGE_CHARS,
  type MessagingChannelConfig,
  type MessagingChannelsTaskReport,
  type RemoteTaskDetail,
} from "@orvlet/shared";
import { answerChoiceCommand, DEFAULT_CHAT_CHOICE, effectiveChatChoice, resolveStartWorkspace, type ChatChoice } from "./channelChatChoices.js";
import type { ChatToolSummary, InboundChatMessage } from "./channelConnector.js";
import { buildChannelTaskText, CHANNEL_HELP_TEXT, parseChatCommand, type ChatCommand } from "./channelInbound.js";
import type { ChannelOutbox } from "./channelOutbox.js";
import { advanceReplyTurn, createReplyTurn, describeApproval, type ReplyTurn } from "./channelReplies.js";
import type { ChannelsRelay } from "./channelsRelay.js";
import type { ChannelLink } from "./channelsStore.js";

const TURN_TICK_MS = 5_000;

/** An assistant message not sent by edits: its newest text, tools, whether complete, and what was sent. */
interface HeldMessage {
  text: string;
  tools?: ChatToolSummary[];
  complete: boolean;
  sent: string;
}

export interface ChannelRouterDeps {
  relay: ChannelsRelay;
  config(channelId: string): MessagingChannelConfig | null;
  outbox(channelId: string): ChannelOutbox | null;
  link(channelId: string, chatId: string): ChannelLink | null;
  setLink(link: ChannelLink | null, channelId: string, chatId: string): void;
  /** Consumes a one-use task-link code (specs/channel-context-link.row1373.md); null when unknown. */
  consumeContextLink(code: string): { taskId: string; workspace: string } | null;
  /**
   * Enrollment-gated link resolution (row 1524): when present it replaces `consumeContextLink`
   * and may refuse (and record) a chat that is not enrolled, without consuming its code.
   */
  resolveContextLink?(input: { channelId: string; chatId: string; senderId: string; code: string }): Promise<{ taskId: string; workspace: string } | null>;
  /**
   * Retained-context capture (row 1524): called with ordinary message text only after a window
   * accepted it into a task. Best-effort; a failure is logged and never blocks handling.
   */
  recordRetainedContext?(input: { channelId: string; chatId: string; text: string }): Promise<void>;
  log(channelId: string, message: string): void;
  /** Whether any channel is on (windows keep their channel host mounted meanwhile). */
  anyEnabled(): boolean;
  now?: () => number;
  pick?: (max: number) => number;
}

export class ChannelRouter {
  private readonly chains = new Map<string, Promise<void>>();
  private readonly turns = new Map<string, ReplyTurn>();
  /** Chats that asked for a new task with the next message. */
  private readonly startNext = new Set<string>();
  private readonly lastDetail = new Map<string, RemoteTaskDetail>();
  /** Each chat's `/model`, `/mode` and `/project` choice (row 1620), memory only. */
  private readonly choices = new Map<string, ChatChoice>();
  /**
   * No-edit channels (WeChat, row 1620): per turn, each assistant message's newest text and the
   * text last sent for it. Sent when the turn pauses (approval, question) or settles.
   */
  private readonly held = new Map<string, Map<string, HeldMessage>>();
  private readonly now: () => number;
  private readonly pick: (max: number) => number;
  private tick: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(private readonly deps: ChannelRouterDeps) {
    this.now = deps.now ?? Date.now;
    this.pick = deps.pick ?? ((max) => randomInt(max));
  }

  /** Handles a message from an allowed sender, after the messages before it in that chat. */
  handle(channelId: string, message: InboundChatMessage): Promise<void> {
    const chatKey = `${channelId}:${message.chatId}`;
    const previous = this.chains.get(chatKey) ?? Promise.resolve();
    const next = previous
      .then(() => (this.closed ? undefined : this.process(channelId, message)))
      .catch((error: unknown) => this.deps.log(channelId, `message handling failed: ${error instanceof Error ? error.name : "error"}`));
    this.chains.set(chatKey, next);
    void next.finally(() => {
      if (this.chains.get(chatKey) === next) this.chains.delete(chatKey);
    });
    return next;
  }

  private reply(channelId: string, chatId: string, text: string): Promise<unknown> {
    return this.deps.outbox(channelId)?.send(chatId, text) ?? Promise.resolve(null);
  }

  private async process(channelId: string, message: InboundChatMessage): Promise<void> {
    const config = this.deps.config(channelId);
    if (!config) return;
    const chatKey = `${channelId}:${message.chatId}`;
    if (message.text.length > MESSAGING_CHANNELS_MAX_MESSAGE_CHARS) {
      await this.reply(channelId, message.chatId, `That message is too long (at most ${MESSAGING_CHANNELS_MAX_MESSAGE_CHARS} characters).`);
      return;
    }
    const command = parseChatCommand(message.text);
    if (command) {
      await this.command(config, message, command);
      return;
    }
    if (!message.text.trim()) return;
    const forceNew = this.startNext.delete(chatKey);
    const link = forceNew ? null : this.deps.link(channelId, message.chatId);
    if (link && (await this.continueTask(config, message, link))) return;
    await this.startTask(config, message, message.text);
  }

  private async command(config: MessagingChannelConfig, message: InboundChatMessage, command: ChatCommand): Promise<void> {
    const { chatId } = message;
    switch (command.kind) {
      case "help":
        await this.reply(config.id, chatId, CHANNEL_HELP_TEXT);
        return;
      case "new":
        if (command.text) {
          await this.startTask(config, message, command.text);
        } else {
          this.startNext.add(`${config.id}:${chatId}`);
          await this.reply(config.id, chatId, "Your next message starts a new task.");
        }
        return;
      case "status": {
        const link = this.deps.link(config.id, chatId);
        const detail = link ? this.lastDetail.get(link.taskId) : undefined;
        await this.reply(
          config.id,
          chatId,
          !link
            ? "This chat is not linked to a task. Send a message to start one."
            : detail
              ? `Linked task: ${detail.title} (${STATUS_TEXT[detail.status]}).`
              : "This chat is linked to a task in Orvlet.",
        );
        return;
      }
      case "approve":
      case "deny":
        await this.answer(config, message, command.kind, command.code);
        return;
      case "link":
        await this.joinTask(config, message, command.code);
        return;
      case "model":
      case "mode":
      case "project": {
        const key = `${config.id}:${chatId}`;
        const current = this.choices.get(key) ?? DEFAULT_CHAT_CHOICE;
        const answer = answerChoiceCommand(command.kind, config, current, command.choice);
        if (answer.next !== current) {
          this.choices.set(key, answer.next);
          this.deps.log(config.id, `chat ${command.kind} choice changed`);
        }
        if (answer.refused) this.deps.log(config.id, `chat project refused: ${answer.refused}`);
        await this.reply(config.id, chatId, answer.reply);
        return;
      }
    }
  }

  /**
   * `/link <code>` from an allowed sender: a window confirms it holds that exact task before the
   * chat is linked; the next ordinary message continues it through `task.send`. The code is
   * consumed first, so a refused or stale attempt cannot be replayed, and it is never logged.
   */
  private async joinTask(config: MessagingChannelConfig, message: InboundChatMessage, code: string): Promise<void> {
    const { chatId } = message;
    const target = this.deps.resolveContextLink
      ? await this.deps.resolveContextLink({ channelId: config.id, chatId, senderId: message.senderId, code })
      : this.deps.consumeContextLink(code);
    if (!target) {
      await this.reply(config.id, chatId, "That link code is invalid or expired. Create a new one in Orvlet.");
      return;
    }
    const outcome = await this.deps.relay.askFirst("task.link", { taskId: target.taskId, workspace: target.workspace });
    if (!outcome.ok || outcome.result.taskId !== target.taskId) {
      this.deps.log(config.id, `task link refused: ${outcome.ok ? "mismatch" : outcome.error.code}`);
      await this.reply(
        config.id,
        chatId,
        !outcome.ok && outcome.error.code !== "not_found" ? outcome.error.message : "That task is no longer open in Orvlet.",
      );
      return;
    }
    this.startNext.delete(`${config.id}:${chatId}`);
    this.deps.setLink({ channelId: config.id, chatId, taskId: target.taskId, workspace: target.workspace, updatedAt: this.now() }, config.id, chatId);
    this.deps.log(config.id, `linked a chat to task ${target.taskId}`);
    await this.reply(config.id, chatId, "Linked this chat to the existing task. Your next message continues it here.");
  }

  private async startTask(config: MessagingChannelConfig, message: InboundChatMessage, text: string): Promise<void> {
    const { chatId } = message;
    const chatKey = `${config.id}:${chatId}`;
    // The workspace scope (row 1620): only the default project or one the owner ticked.
    const start = resolveStartWorkspace(config, this.choices.get(chatKey));
    if (!("workspace" in start)) {
      if (start.next) this.choices.set(chatKey, start.next);
      if (start.refused) this.deps.log(config.id, `task start refused: ${start.refused}`);
      await this.reply(config.id, chatId, start.reply);
      return;
    }
    const workspace = start.workspace;
    const choice = effectiveChatChoice(config, this.choices.get(chatKey));
    const outcome = await this.deps.relay.askFirst("task.start", {
      workspace: workspace.key,
      text: this.taskText(config, message, text),
      ...(choice.model ? { model: choice.model } : {}),
      ...(choice.planEnabled ? { planEnabled: true } : {}),
    });
    if (!outcome.ok) {
      this.deps.log(config.id, `task start refused: ${outcome.error.code}`);
      await this.reply(
        config.id,
        chatId,
        outcome.error.code === "not_found" ? `Open ${workspace.label} in Orvlet first.` : outcome.error.message,
      );
      return;
    }
    const taskId = outcome.result.taskId;
    await this.retain(config.id, chatId, text);
    this.deps.setLink({ channelId: config.id, chatId, taskId, workspace: workspace.key, updatedAt: this.now() }, config.id, chatId);
    this.deps.log(config.id, `started task ${taskId}`);
    await this.reply(
      config.id,
      chatId,
      `Started a task in ${workspace.label} (${choice.planEnabled ? "plan mode, Ask before changes" : "Ask before changes"}). The answer follows here.`,
    );
    this.beginTurn(config.id, chatId, taskId, "start", -1, message.senderId);
  }

  /** Returns false when the linked task no longer exists (a new one is started instead). */
  private async continueTask(config: MessagingChannelConfig, message: InboundChatMessage, link: ChannelLink): Promise<boolean> {
    const choice = effectiveChatChoice(config, this.choices.get(`${config.id}:${message.chatId}`));
    const outcome = await this.deps.relay.askFirst("task.send", {
      taskId: link.taskId,
      text: this.taskText(config, message, message.text),
      ...(choice.planEnabled ? { planEnabled: true } : {}),
    });
    if (outcome.ok) {
      await this.retain(config.id, message.chatId, message.text);
      this.deps.setLink({ ...link, updatedAt: this.now() }, config.id, message.chatId);
      this.beginTurn(config.id, message.chatId, link.taskId, "followUp", outcome.result.baselineItemId, message.senderId);
      return true;
    }
    if (outcome.error.code === "not_found") {
      this.deps.setLink(null, config.id, message.chatId);
      return false;
    }
    this.deps.log(config.id, `follow-up refused: ${outcome.error.code}`);
    await this.reply(
      config.id,
      message.chatId,
      outcome.error.code === "busy" ? "Orvlet is still working on this task. Send your message again when it has answered." : outcome.error.message,
    );
    return true;
  }

  /** Best-effort retained-context capture; never blocks or fails message handling. */
  private async retain(channelId: string, chatId: string, text: string): Promise<void> {
    if (!this.deps.recordRetainedContext) return;
    try {
      await this.deps.recordRetainedContext({ channelId, chatId, text });
    } catch {
      this.deps.log(channelId, "retained-context capture failed");
    }
  }

  private taskText(config: MessagingChannelConfig, message: InboundChatMessage, text: string): string {
    return buildChannelTaskText({
      channelName: config.name,
      platform: config.platform,
      senderId: message.senderId,
      senderLabel: message.senderLabel,
      text,
    });
  }

  private async answer(config: MessagingChannelConfig, message: InboundChatMessage, action: "approve" | "deny", code: string | null): Promise<void> {
    const { chatId } = message;
    const press = message.decision;
    if (!config.approveFromChat) {
      press?.onAnswered("other", "Approvals from this chat are off.");
      await this.reply(config.id, chatId, "Approvals from this chat are off. Approve it in Orvlet.");
      return;
    }
    const open = [...this.turns.values()].filter((turn) => turn.channelId === config.id && turn.chatId === chatId && !turn.ended);
    const candidates = open.flatMap((turn) => [...turn.approvals].map(([interactionId, value]) => ({ turn, interactionId, value })));
    let target = code ? candidates.find((candidate) => candidate.value === code) : candidates.length === 1 ? candidates[0] : undefined;
    // A decision-card press (row 1620) must still name the card's task and interaction.
    if (target && press && (target.turn.taskId !== press.taskId || target.interactionId !== press.interactionId)) target = undefined;
    if (!target) {
      press?.onAnswered("other", "No approval with that code is waiting.");
      await this.reply(config.id, chatId, code || candidates.length === 0 ? "No approval with that code is waiting." : "More than one approval is waiting. Add its code.");
      return;
    }
    const outcome = await this.deps.relay.askFirst("task.answer", {
      taskId: target.turn.taskId,
      interactionId: target.interactionId,
      action,
    });
    const result = outcome.ok ? outcome.result : { outcome: "failed" as const, message: outcome.error.message };
    this.deps.log(config.id, `${action} from chat for task ${target.turn.taskId}: ${result.outcome}`);
    // A refused approval (it needs the Mac) can still be denied with the same code.
    if (result.outcome === "done" || result.outcome === "stale") target.turn.approvals.delete(target.interactionId);
    const replyText =
      result.outcome === "done"
        ? action === "approve" ? "Approved once." : "Denied."
        : result.outcome === "stale" ? "That request was already answered." : (result.message ?? "Orvlet could not do that now.");
    press?.onAnswered(result.outcome === "done" ? "done" : result.outcome === "stale" ? "stale" : "other", replyText);
    await this.reply(config.id, chatId, replyText);
  }

  private beginTurn(channelId: string, chatId: string, taskId: string, kind: ReplyTurn["kind"], baseline: number, senderId?: string): void {
    if (this.closed) return;
    for (const [key, turn] of this.turns) if (turn.channelId === channelId && turn.chatId === chatId) this.endTurn(key);
    const turn = createReplyTurn({ channelId, chatId, taskId, kind, baseline, startedAt: this.now(), ...(senderId ? { senderId } : {}) });
    this.turns.set(turn.key, turn);
    this.publishWatch();
    if (!this.tick) {
      this.tick = setInterval(() => this.onTick(), TURN_TICK_MS);
      this.tick.unref?.();
    }
    const known = this.lastDetail.get(taskId);
    if (known && kind === "start") this.advance(turn, known);
  }

  private endTurn(key: string): void {
    const turn = this.turns.get(key);
    if (!turn) return;
    turn.ended = true;
    this.turns.delete(key);
    this.held.delete(turn.key);
    this.deps.outbox(turn.channelId)?.forgetStreams(`${turn.key}:`);
  }

  /** Tells the windows which tasks to watch and whether any channel is on. */
  publishWatch(): void {
    const watched = [...new Set([...this.turns.values()].map((turn) => turn.taskId))].slice(0, 64);
    this.deps.relay.setState({ active: !this.closed && this.deps.anyEnabled(), watchedTaskIds: watched });
    if (this.turns.size === 0 && this.tick) {
      clearInterval(this.tick);
      this.tick = null;
    }
  }

  private onTick(): void {
    // Copied: advancing may end (delete) turns.
    for (const turn of Array.from(this.turns.values())) this.advance(turn, null);
  }

  /** A window's projection of a watched task. */
  handleReport(report: MessagingChannelsTaskReport): void {
    if (report.detail) this.lastDetail.set(report.taskId, report.detail);
    for (const turn of Array.from(this.turns.values())) if (turn.taskId === report.taskId) this.advance(turn, report.detail);
  }

  private advance(turn: ReplyTurn, detail: RemoteTaskDetail | null): void {
    const config = this.deps.config(turn.channelId);
    const outbox = this.deps.outbox(turn.channelId);
    if (!config || !outbox) {
      this.endTurn(turn.key);
      this.publishWatch();
      return;
    }
    const taken = new Set([...this.turns.values()].flatMap((other) => [...other.approvals.values()]));
    // Reply granularity (row 1620): only `stream` on a platform with edits edits in place.
    const granularity = config.replyGranularity ?? "stream";
    const canEdit = outbox.supportsEdit && granularity === "stream";
    for (const effect of advanceReplyTurn(turn, detail, this.now(), this.pick, taken)) {
      if (effect.kind === "stream") {
        if (canEdit) outbox.stream(turn.chatId, effect.key, effect.text, ...(effect.tools ? [{ tools: effect.tools }] : []));
        else this.hold(turn.key, effect);
        continue;
      }
      // A no-edit channel gets the text so far before the turn pauses or ends.
      if (!canEdit) this.releaseHeld(turn, outbox);
      if (effect.kind === "approval") {
        const text = describeApproval(effect.request, effect.code, config.approveFromChat);
        // With Approve from chat on, a platform with decision cards (Feishu) shows its own card.
        const decision =
          config.approveFromChat && turn.senderId && effect.request.canDeny
            ? {
                code: effect.code,
                taskId: turn.taskId,
                interactionId: effect.request.interactionId,
                senderId: turn.senderId,
                canApprove: effect.request.canApprove && !effect.request.needsMac,
                canDeny: effect.request.canDeny,
              }
            : undefined;
        void (decision ? outbox.send(turn.chatId, text, { decision }) : outbox.send(turn.chatId, text));
      }
      else if (effect.kind === "question") void outbox.send(turn.chatId, "Orvlet has a question for you. Answer it in Orvlet.");
      else {
        if (effect.outcome === "failed") void outbox.send(turn.chatId, "The task ended with an error. Open it in Orvlet for details.");
        if (effect.outcome === "timedOut") this.deps.log(turn.channelId, `stopped following task ${turn.taskId} after 30 minutes`);
        this.endTurn(turn.key);
        this.publishWatch();
      }
    }
    // `progress`: each assistant message goes out once it is complete.
    if (!canEdit && granularity === "progress" && !turn.ended) this.releaseHeld(turn, outbox, true);
  }

  private hold(turnKey: string, effect: { key: string; text: string; tools?: ChatToolSummary[]; complete?: true }): void {
    let items = this.held.get(turnKey);
    if (!items) {
      items = new Map();
      this.held.set(turnKey, items);
    }
    const entry = items.get(effect.key) ?? { text: "", complete: false, sent: "" };
    entry.text = effect.text;
    entry.complete = effect.complete === true;
    if (effect.tools) entry.tools = effect.tools;
    items.set(effect.key, entry);
  }

  /**
   * Sends each held assistant message whose text changed since it was last sent (a channel that
   * does not edit), or only the complete ones.
   */
  private releaseHeld(turn: ReplyTurn, outbox: ChannelOutbox, completeOnly = false): void {
    for (const entry of this.held.get(turn.key)?.values() ?? []) {
      if (!entry.text.trim() || entry.text === entry.sent || (completeOnly && !entry.complete)) continue;
      entry.sent = entry.text;
      void (entry.tools ? outbox.send(turn.chatId, entry.text, { extras: { tools: entry.tools } }) : outbox.send(turn.chatId, entry.text));
    }
  }

  /** Drops a removed or disabled channel's turns and pending new-task flags. */
  forgetChannel(channelId: string): void {
    for (const [key, turn] of this.turns) if (turn.channelId === channelId) this.endTurn(key);
    for (const key of this.startNext) if (key.startsWith(`${channelId}:`)) this.startNext.delete(key);
    for (const key of this.choices.keys()) if (key.startsWith(`${channelId}:`)) this.choices.delete(key);
    this.publishWatch();
  }

  close(): void {
    this.closed = true;
    for (const key of Array.from(this.turns.keys())) this.endTurn(key);
    this.publishWatch();
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
  }
}

const STATUS_TEXT: Record<RemoteTaskDetail["status"], string> = {
  approval: "waiting for approval",
  question: "waiting for an answer",
  running: "working",
  failed: "failed",
  stopped: "stopped",
  done: "done",
};
