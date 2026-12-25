// Feishu/Lark connector (specs/messaging-channels.md, "WeChat and Feishu", row 1620): the owner's
// self-built app over the long connection (a WebSocket Orvlet dials; no port is opened). Direct
// (`p2p`) text messages are delivered; a group or topic message is delivered as a group mention
// only when it @-mentions the bot by its open_id, and a topic is its own chat whose replies land in
// the thread. Replies are one interactive card per message, patched in place for edits, with the
// tool calls in a collapsed panel; an approval gets its own decision card whose presses arrive
// over the long connection. The App Secret and the tenant token are never logged, put in a URL or
// echoed in an error. Electron-free.
import { createFeishuClient, openFeishuConnection, type BotWebSocket, type FeishuClient } from "@orvlet/services/bot-channel";
import {
  buildFeishuDecidedCard,
  buildFeishuDecisionCard,
  FEISHU_CARD_MAX_TEXT_CHARS,
  FEISHU_OPEN_BASE_URL,
  normalizeFeishuMessage,
  parseFeishuCardDecision,
} from "@orvlet/shared/bot-channel-feishu";
import {
  ChannelConnectorError,
  checkGatewayUrl,
  redactSecrets,
  type ChannelConnection,
  type ChannelConnectionEnd,
  type ChannelConnector,
  type ChannelConnectorOptions,
  type ChatDecision,
  type ChatMessageExtras,
  type InboundChatMessage,
  type OutboundRef,
} from "./channelConnector.js";

const MAX_REMEMBERED_EVENTS = 1_000;
/** Open decision cards and known group chats remembered per connector (memory only). */
const MAX_OPEN_DECISIONS = 100;
const MAX_GROUP_CHATS = 500;
const TOPIC_MARK = "#topic:";

export interface FeishuConnectorOptions extends ChannelConnectorOptions {
  appId: string;
  appSecret: string;
}

/** A topic's chat id: `<chat_id>#topic:<root message id>` (specs/messaging-channels.md). */
export function feishuTopicChatId(chatId: string, rootMessageId: string): string {
  return `${chatId}${TOPIC_MARK}${rootMessageId}`;
}

/** The chat and, for a topic, the root message its replies are threaded under. */
export function parseFeishuChatId(chatId: string): { chatId: string; topicRoot: string | null } {
  const index = chatId.indexOf(TOPIC_MARK);
  if (index <= 0) return { chatId, topicRoot: null };
  const root = chatId.slice(index + TOPIC_MARK.length);
  return root ? { chatId: chatId.slice(0, index), topicRoot: root } : { chatId, topicRoot: null };
}

/** `<` and `>` become their full-width forms so text cannot form an `<at>` mention or a tag. */
const escapeCardText = (text: string) => text.replace(/</gu, "＜").replace(/>/gu, "＞");

/**
 * The card a reply is shown in: card JSON 2.0 with `update_multi` (so PATCH updates it), the text
 * in one markdown element and, when the answer used tools, their names and statuses in a
 * collapsed `collapsible_panel`.
 */
export function feishuTextCard(text: string, extras?: ChatMessageExtras): Record<string, unknown> {
  const content = escapeCardText(text);
  const elements: Record<string, unknown>[] = [{ tag: "markdown", element_id: "answer", content: content || " " }];
  const tools = extras?.tools ?? [];
  if (tools.length > 0) {
    elements.push({
      tag: "collapsible_panel",
      element_id: "tools",
      expanded: false,
      header: { title: { tag: "plain_text", content: `Tool calls (${tools.length})` } },
      elements: [{ tag: "markdown", content: tools.map((tool) => `- ${escapeCardText(tool.name)}: ${tool.status}`).join("\n") }],
    });
  }
  return {
    schema: "2.0",
    config: { update_multi: true, summary: { content: content.slice(0, 100) } },
    body: { elements },
  };
}

/** The decision card: the announcement, then Approve once (only when offered) and Deny. */
export function feishuDecisionCard(text: string, decision: ChatDecision): Record<string, unknown> {
  const card = buildFeishuDecisionCard({
    taskId: decision.taskId,
    interactionId: decision.interactionId,
    code: decision.code,
    question: escapeCardText(text),
    highRisk: !decision.canApprove,
  });
  const elements = (card.body as { elements: Record<string, unknown>[] }).elements;
  const note = elements[1];
  if (note) note.content = decision.canApprove ? `Code ${decision.code}` : "This one can only be approved in Orvlet. You can deny it here.";
  return card;
}

interface OpenDecision {
  chatId: string;
  decision: ChatDecision;
  question: string;
  direct: boolean;
  /** A press is being answered; other presses are refused until it settles. */
  inFlight: boolean;
}

export class FeishuConnector implements ChannelConnector {
  readonly platform = "feishu" as const;
  readonly maxTextLength = FEISHU_CARD_MAX_TEXT_CHARS;
  readonly editIntervalMs = 1_100;
  private readonly client: FeishuClient;
  private readonly now: () => number;
  /** Decision cards sent and not yet decided, by card message id (memory only). */
  private readonly decisions = new Map<string, OpenDecision>();
  /** Chat ids seen as group or topic chats (a decision card there is answered as a group mention). */
  private readonly groupChats = new Set<string>();

  constructor(private readonly options: FeishuConnectorOptions) {
    this.now = options.now ?? Date.now;
    const fetchImpl = options.fetch ?? fetch;
    this.client = createFeishuClient({
      fetch: (input, init) => fetchImpl(input, init),
      baseUrl: options.apiBaseUrl ?? FEISHU_OPEN_BASE_URL,
      appId: options.appId,
      appSecret: options.appSecret,
      ...(options.now ? { now: options.now } : {}),
    });
  }

  private redact(text: string): string {
    return redactSecrets(text, [this.options.appSecret]);
  }

  private failure(error: unknown, fallback: string): ChannelConnectorError {
    if (error instanceof ChannelConnectorError) return error;
    const message = error instanceof Error && error.name === "BotChannelTransportError" ? error.message : fallback;
    // A refused App ID / App Secret is a rejected token: not retried.
    if (/refused the app credentials|refused the long connection/u.test(message)) {
      return new ChannelConnectorError("auth", "The platform rejected the token.");
    }
    return new ChannelConnectorError("transient", this.redact(message));
  }

  async connect(onMessage: (message: InboundChatMessage) => void, signal: AbortSignal): Promise<ChannelConnection> {
    let botOpenId: string;
    try {
      botOpenId = await this.client.botOpenId();
    } catch (error) {
      throw this.failure(error, "Feishu could not be reached.");
    }
    if (signal.aborted) throw new ChannelConnectorError("transient", "The request was cancelled.");
    const WebSocketImpl = this.options.WebSocket ?? globalThis.WebSocket;
    const allowLoopback = this.options.allowLoopbackGateway === true;
    const seen = new Set<string>();
    const order: string[] = [];
    let connection;
    try {
      connection = await openFeishuConnection({
        client: this.client,
        webSocket: (url) => new WebSocketImpl(checkGatewayUrl(url, allowLoopback)) as unknown as BotWebSocket,
        onEvent: async (envelope) => {
          const eventId = envelope.header.event_id;
          if (seen.has(eventId)) return undefined;
          seen.add(eventId);
          order.push(eventId);
          if (order.length > MAX_REMEMBERED_EVENTS) seen.delete(order.shift() ?? "");
          if (envelope.header.event_type === "card.action.trigger") {
            const press = this.decisionPress(envelope.event);
            if (press) onMessage(press);
            return undefined;
          }
          if (envelope.header.event_type !== "im.message.receive_v1") return undefined;
          const normalized = normalizeFeishuMessage(envelope.event, { botOpenId });
          if (!normalized.ok) return undefined;
          const inbound = normalized.inbound;
          const direct = inbound.conversationKind === "direct";
          if (!direct) {
            this.groupChats.add(inbound.conversationId);
            while (this.groupChats.size > MAX_GROUP_CHATS) this.groupChats.delete(this.groupChats.values().next().value as string);
          }
          // A topic is its own chat; its replies are threaded under the topic's root message.
          const chatId =
            inbound.conversationKind === "topic"
              ? feishuTopicChatId(inbound.conversationId, normalized.rootId || inbound.messageId)
              : inbound.conversationId;
          onMessage({
            chatId,
            senderId: inbound.senderId,
            // The event carries no display name; the open_id identifies the sender.
            senderLabel: "Feishu user",
            text: inbound.text,
            sentAt: inbound.sentAt,
            direct,
            // Only a mention of the bot's own open_id counts (never @_all).
            ...(!direct && inbound.mentionsBot ? { groupMention: true } : {}),
            messageId: inbound.messageId,
          });
          return undefined;
        },
      });
    } catch (error) {
      throw this.failure(error, "The Feishu long connection could not be opened.");
    }
    const opened = connection;
    if (signal.aborted) {
      opened.close();
      throw new ChannelConnectorError("transient", "The request was cancelled.");
    }
    let planned = false;
    const onAbort = () => {
      planned = true;
      opened.close();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const closed = opened.closed.then((state): ChannelConnectionEnd => {
      signal.removeEventListener("abort", onAbort);
      if (planned || signal.aborted) return { planned: true };
      return {
        planned: false,
        error: new ChannelConnectorError("transient", state === "failed" ? "The Feishu long connection failed." : "The Feishu long connection closed."),
      };
    });
    return {
      identity: { botId: botOpenId, botName: "Feishu bot" },
      closed,
      close: () => {
        planned = true;
        opened.close();
      },
    };
  }

  /**
   * A decision-card press as `/approve <code>` or `/deny <code>` from the operator, or null when
   * it is refused: not an open card of this connection, another sender than the card's, a value
   * that is not the card's task, interaction and code, an action the card did not offer, or a
   * press from another chat.
   */
  private decisionPress(event: unknown): InboundChatMessage | null {
    const parsed = parseFeishuCardDecision(event);
    if (!parsed.ok) return null;
    const cardId = parsed.messageId;
    const open = this.decisions.get(cardId);
    if (!open || open.inFlight) return null;
    const { answer } = parsed;
    const { decision } = open;
    if (parsed.operatorOpenId !== decision.senderId) return null;
    if (answer.taskId !== decision.taskId || answer.interactionId !== decision.interactionId || answer.code !== decision.code) return null;
    if (answer.action === "approve" ? !decision.canApprove : !decision.canDeny) return null;
    if (parsed.chatId && parsed.chatId !== parseFeishuChatId(open.chatId).chatId) return null;
    open.inFlight = true;
    return {
      chatId: open.chatId,
      senderId: parsed.operatorOpenId,
      senderLabel: "Feishu user",
      text: `/${answer.action} ${decision.code}`,
      sentAt: this.now(),
      direct: open.direct,
      ...(open.direct ? {} : { groupMention: true }),
      messageId: cardId,
      decision: {
        taskId: decision.taskId,
        interactionId: decision.interactionId,
        onAnswered: (outcome, reply) => {
          open.inFlight = false;
          if (outcome === "other") return;
          // Recorded: the card loses its buttons and a second press is refused.
          this.decisions.delete(cardId);
          void this.client
            .patchCard(cardId, buildFeishuDecidedCard({ question: open.question, outcome: escapeCardText(reply) }))
            .catch(() => undefined);
        },
      },
    };
  }

  private post(chatId: string, card: Record<string, unknown>): Promise<string> {
    const target = parseFeishuChatId(chatId);
    // A topic's messages are replies in its thread.
    return target.topicRoot ? this.client.replyCard(target.topicRoot, card, true) : this.client.sendCard(target.chatId, card);
  }

  async send(chatId: string, text: string, _signal?: AbortSignal, extras?: ChatMessageExtras): Promise<OutboundRef> {
    try {
      return { chatId, messageId: await this.post(chatId, feishuTextCard(text, extras)) };
    } catch (error) {
      throw this.failure(error, "Feishu did not accept the message.");
    }
  }

  async sendDecision(chatId: string, text: string, decision: ChatDecision): Promise<OutboundRef> {
    let messageId: string;
    try {
      messageId = await this.post(chatId, feishuDecisionCard(text, decision));
    } catch (error) {
      throw this.failure(error, "Feishu did not accept the message.");
    }
    const direct = !this.groupChats.has(parseFeishuChatId(chatId).chatId);
    this.decisions.set(messageId, { chatId, decision, question: escapeCardText(text), direct, inFlight: false });
    while (this.decisions.size > MAX_OPEN_DECISIONS) this.decisions.delete(this.decisions.keys().next().value as string);
    return { chatId, messageId };
  }

  async edit(ref: OutboundRef, text: string, _signal?: AbortSignal, extras?: ChatMessageExtras): Promise<void> {
    try {
      await this.client.patchCard(ref.messageId, feishuTextCard(text, extras));
    } catch (error) {
      throw this.failure(error, "Feishu did not accept the update.");
    }
  }
}
