// Outgoing chat messages of one channel (specs/messaging-channels.md, "Replies"): one serial queue
// per chat, sends and edits spaced by the platform's interval, a streamed message's pending edits
// coalesced to the newest text, and a 429 answer delaying that chat. Closing drops everything.
// Electron-free.
import { waitForRestartDelay } from "@orvlet/shared/restart-backoff";
import {
  ChannelConnectorError,
  fitChatText,
  type ChannelConnector,
  type ChatDecision,
  type ChatMessageExtras,
  type OutboundRef,
} from "./channelConnector.js";

type Operation =
  | { kind: "send"; text: string; decision?: ChatDecision; extras?: ChatMessageExtras; attempts: number; resolve: (ref: OutboundRef | null) => void }
  | { kind: "stream"; key: string; text: string; extras?: ChatMessageExtras; attempts: number; entry: StreamEntry };

/** A streamed message: its reference once created, and what it shows (text and extras). */
interface StreamEntry {
  ref: OutboundRef | null;
  sent: string;
}

/** What a streamed message shows, compared to skip an unchanged edit. */
function shown(text: string, extras: ChatMessageExtras | undefined): string {
  const tools = extras?.tools ?? [];
  return tools.length === 0 ? text : `${text}\u0000${tools.map((tool) => `${tool.name}:${tool.status}`).join("\u0001")}`;
}

interface ChatQueue {
  operations: Operation[];
  running: boolean;
  notBefore: number;
}

const MAX_ATTEMPTS = 3;

export interface ChannelOutboxDeps {
  connector(): ChannelConnector | null;
  log(message: string): void;
  now?: () => number;
}

export class ChannelOutbox {
  private readonly chats = new Map<string, ChatQueue>();
  private readonly streams = new Map<string, StreamEntry>();
  private readonly controller = new AbortController();
  private readonly now: () => number;

  constructor(private readonly deps: ChannelOutboxDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** False for a platform that cannot edit a sent message (WeChat, row 1620). */
  get supportsEdit(): boolean {
    return this.deps.connector()?.supportsEdit !== false;
  }

  /**
   * Sends a new message; resolves null when it could not be sent. With `decision` a connector
   * that has decision cards (Feishu) sends one; any other sends the text.
   */
  send(chatId: string, text: string, options: { decision?: ChatDecision; extras?: ChatMessageExtras } = {}): Promise<OutboundRef | null> {
    if (this.controller.signal.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.enqueue(chatId, {
        kind: "send",
        text,
        ...(options.decision ? { decision: options.decision } : {}),
        ...(options.extras ? { extras: options.extras } : {}),
        attempts: 0,
        resolve,
      });
    });
  }

  /** Creates the message for `key` or edits it to `text`; queued edits of the same key coalesce. */
  stream(chatId: string, key: string, text: string, extras?: ChatMessageExtras): void {
    if (this.controller.signal.aborted || !text.trim()) return;
    const queue = this.queueOf(chatId);
    const queued = queue.operations.find((operation) => operation.kind === "stream" && operation.key === key);
    if (queued && queued.kind === "stream") {
      queued.text = text;
      if (extras) queued.extras = extras;
      else delete queued.extras;
      return;
    }
    let entry = this.streams.get(key);
    if (!entry) {
      entry = { ref: null, sent: "" };
      this.streams.set(key, entry);
    }
    this.enqueue(chatId, { kind: "stream", key, text, ...(extras ? { extras } : {}), attempts: 0, entry });
  }

  /** Forgets streamed messages whose key starts with `prefix` (a finished turn); queued edits still apply. */
  forgetStreams(prefix: string): void {
    for (const key of this.streams.keys()) if (key.startsWith(prefix)) this.streams.delete(key);
  }

  close(): void {
    this.controller.abort();
    for (const queue of this.chats.values()) {
      for (const operation of queue.operations) if (operation.kind === "send") operation.resolve(null);
      queue.operations = [];
    }
    this.chats.clear();
    this.streams.clear();
  }

  /** Waits until every queue is empty (tests and orderly shutdown). */
  async idle(): Promise<void> {
    while ([...this.chats.values()].some((queue) => queue.running || queue.operations.length > 0)) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  private queueOf(chatId: string): ChatQueue {
    let queue = this.chats.get(chatId);
    if (!queue) {
      queue = { operations: [], running: false, notBefore: 0 };
      this.chats.set(chatId, queue);
    }
    return queue;
  }

  private enqueue(chatId: string, operation: Operation): void {
    const queue = this.queueOf(chatId);
    queue.operations.push(operation);
    if (!queue.running) void this.drain(chatId, queue);
  }

  private async drain(chatId: string, queue: ChatQueue): Promise<void> {
    queue.running = true;
    const signal = this.controller.signal;
    try {
      while (queue.operations.length > 0 && !signal.aborted) {
        const wait = queue.notBefore - this.now();
        if (wait > 0) await waitForRestartDelay(wait, signal);
        const operation = queue.operations.shift()!;
        const connector = this.deps.connector();
        if (!connector) {
          if (operation.kind === "send") operation.resolve(null);
          continue;
        }
        try {
          const didRequest = await this.perform(connector, chatId, operation, signal);
          if (didRequest) queue.notBefore = this.now() + connector.editIntervalMs;
        } catch (error) {
          const failure = error instanceof ChannelConnectorError ? error : null;
          operation.attempts += 1;
          if (failure?.kind === "rateLimited" && operation.attempts < MAX_ATTEMPTS && !signal.aborted) {
            queue.notBefore = this.now() + (failure.retryAfterMs ?? 1_000);
            queue.operations.unshift(operation);
            continue;
          }
          this.deps.log(`${operation.kind === "send" ? "send" : "edit"} failed: ${failure?.message ?? "unknown error"}`);
          queue.notBefore = this.now() + connector.editIntervalMs;
          if (operation.kind === "send") operation.resolve(null);
        }
      }
    } catch {
      // Aborted while waiting.
    } finally {
      queue.running = false;
      if (signal.aborted) {
        for (const operation of queue.operations) if (operation.kind === "send") operation.resolve(null);
        queue.operations = [];
      }
    }
  }

  /** Returns whether a request was made. */
  private async perform(connector: ChannelConnector, chatId: string, operation: Operation, signal: AbortSignal): Promise<boolean> {
    if (operation.kind === "send") {
      const text = fitChatText(operation.text, connector.maxTextLength);
      operation.resolve(
        operation.decision && connector.sendDecision
          ? await connector.sendDecision(chatId, text, operation.decision, signal)
          : operation.extras
            ? await connector.send(chatId, text, signal, operation.extras)
            : await connector.send(chatId, text, signal),
      );
      return true;
    }
    const text = fitChatText(operation.text, connector.maxTextLength);
    const entry = operation.entry;
    const view = shown(text, operation.extras);
    if (entry.sent === view) return false;
    if (!entry.ref) {
      entry.ref = operation.extras ? await connector.send(chatId, text, signal, operation.extras) : await connector.send(chatId, text, signal);
      entry.sent = view;
      return true;
    }
    if (operation.extras) await connector.edit(entry.ref, text, signal, operation.extras);
    else await connector.edit(entry.ref, text, signal);
    entry.sent = view;
    return true;
  }
}
