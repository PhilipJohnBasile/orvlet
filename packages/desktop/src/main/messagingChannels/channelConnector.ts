// The contract every messaging-channel connector implements (specs/messaging-channels.md,
// "Connectors"), plus the HTTP and error helpers they share. Connectors only open outbound
// connections to the platform API with the user's own token; nothing here listens. Every error
// text passes through the channel's token redactor before it can reach a log or a status.
// Electron-free.
import type { MessagingPlatform } from "@orvlet/shared/messaging-channels";

export interface InboundChatMessage {
  chatId: string;
  senderId: string;
  /** As the platform reported it; untrusted. */
  senderLabel: string;
  text: string;
  /** The platform's timestamp of the message (epoch ms). */
  sentAt: number;
  /** A direct message to the bot (not a group, a Slack channel or a server channel). */
  direct: boolean;
  /**
   * A post in a public or private Slack channel (not a direct or group direct message), the only
   * kind an automation trigger may watch (specs/automation-mail-slack-triggers-v153-row-1406.md).
   */
  channelPost?: boolean;
  /** The platform's own message identifier (Slack `ts`), when it sent one. */
  messageId?: string;
  /**
   * A group or topic message that @-mentions the bot by its own platform id (Feishu, row 1620).
   * Admitted like a direct message for an allowed sender; pairing codes are never answered here.
   */
  groupMention?: boolean;
  /**
   * A decision-card press the connector already matched to one of its open cards (Feishu, row
   * 1620). The text is `/approve <code>` or `/deny <code>`; the router answers only when the code
   * still names this task and interaction, then reports what happened.
   */
  decision?: ChatDecisionPress;
}

/** A tool call of the current answer, as the projection names it (no subject, input or output). */
export interface ChatToolSummary {
  name: string;
  status: "running" | "waiting" | "done" | "failed" | "cancelled";
}

/** Extra content of a streamed answer that a platform may show (Feishu's collapsed tool panel). */
export interface ChatMessageExtras {
  tools?: readonly ChatToolSummary[];
}

/** One pending approval announced as a decision card (Feishu, row 1620). */
export interface ChatDecision {
  code: string;
  taskId: string;
  interactionId: string;
  /** The sender whose message started or continued the turn; only they may press. */
  senderId: string;
  /** Approve once is offered (a one-time allow exists and it does not need the Mac). */
  canApprove: boolean;
  canDeny: boolean;
}

export interface ChatDecisionPress {
  taskId: string;
  interactionId: string;
  /** "done" and "stale" close the card ("Decision recorded"); "other" leaves it open. */
  onAnswered(outcome: "done" | "stale" | "other", reply: string): void;
}

export interface ChannelIdentity {
  botId: string;
  botName: string;
}

export interface OutboundRef {
  chatId: string;
  messageId: string;
}

export type ChannelErrorKind = "auth" | "transient" | "rateLimited";

export class ChannelConnectorError extends Error {
  constructor(
    readonly kind: ChannelErrorKind,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ChannelConnectorError";
  }
}

export interface ChannelConnectionEnd {
  /** A planned end (the platform asked to reconnect, or close() was called). */
  planned: boolean;
  error?: ChannelConnectorError;
}

export interface ChannelConnection {
  identity: ChannelIdentity;
  /** Settles (never rejects) when the connection ends. */
  closed: Promise<ChannelConnectionEnd>;
  close(): void;
}

export interface ChannelConnector {
  readonly platform: MessagingPlatform;
  /** Longest text one chat message may hold. */
  readonly maxTextLength: number;
  /** Minimum spacing of sends and edits in one chat. */
  readonly editIntervalMs: number;
  /**
   * False when the platform cannot edit a sent message (WeChat, row 1620): replies are then sent
   * once per assistant message instead of streamed by edits. Absent means true.
   */
  readonly supportsEdit?: boolean;
  /** Rejects with a ChannelConnectorError when the connection cannot be made. */
  connect(onMessage: (message: InboundChatMessage) => void, signal: AbortSignal): Promise<ChannelConnection>;
  send(chatId: string, text: string, signal?: AbortSignal, extras?: ChatMessageExtras): Promise<OutboundRef>;
  edit(ref: OutboundRef, text: string, signal?: AbortSignal, extras?: ChatMessageExtras): Promise<void>;
  /**
   * Sends an approval announcement as a decision card (Feishu, row 1620). Absent: the outbox
   * sends the announcement text with `send`.
   */
  sendDecision?(chatId: string, text: string, decision: ChatDecision, signal?: AbortSignal): Promise<OutboundRef>;
}

export interface ChannelConnectorOptions {
  /** The platform's API base URL. Only tests and the loopback test override set it. */
  apiBaseUrl?: string;
  /** Accept `ws:` gateway URLs on loopback (only with the test override). */
  allowLoopbackGateway?: boolean;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  now?: () => number;
}

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RETRY_AFTER_MS = 60_000;

/** Replaces every occurrence of each secret with `[redacted]`. */
export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) result = result.split(secret).join("[redacted]");
  }
  return result;
}

export function clampRetryAfterMs(ms: number | undefined): number | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.round(ms));
}

/** Combines the caller's signal with a request timeout. */
function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export interface JsonResponse {
  status: number;
  headers: Headers;
  body: unknown;
}

/**
 * One HTTP request with a JSON answer. Network failures become transient errors whose text never
 * contains the URL (a Telegram URL carries the token) or the request body.
 */
export async function requestJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit & { timeoutMs?: number },
  signal: AbortSignal | undefined,
): Promise<JsonResponse> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: requestSignal(signal, init.timeoutMs ?? REQUEST_TIMEOUT_MS) });
  } catch (error) {
    if (signal?.aborted) throw new ChannelConnectorError("transient", "The request was cancelled.");
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new ChannelConnectorError(
      "transient",
      timedOut ? "The platform did not answer in time." : "The platform could not be reached.",
    );
  }
  let body: unknown = null;
  try {
    const text = await response.text();
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, headers: response.headers, body };
}

/** Accepts a WebSocket gateway URL from the platform: `wss:`, or loopback `ws:` in tests. */
export function checkGatewayUrl(value: unknown, allowLoopback: boolean): string {
  if (typeof value !== "string") throw new ChannelConnectorError("transient", "The platform sent no connection address.");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ChannelConnectorError("transient", "The platform sent an invalid connection address.");
  }
  if (url.protocol === "wss:") return url.toString();
  if (allowLoopback && url.protocol === "ws:" && isLoopbackHost(url.hostname)) return url.toString();
  throw new ChannelConnectorError("transient", "The platform sent a connection address that is not secure.");
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
}

/** Cuts text to the platform limit, saying where the rest is. */
export function fitChatText(text: string, maxLength: number): string {
  const suffix = "… (continued in Orvlet)";
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - suffix.length))}${suffix}`;
}

/** Resolves when the signal aborts; used to end long-lived loops. */
export function abortPromise(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

export function oneLineLabel(value: string, max = 100): string {
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
