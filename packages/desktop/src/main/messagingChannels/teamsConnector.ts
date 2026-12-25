// Microsoft Teams connector over Bot Framework (specs/messaging-channels.md, "Connectors"). Replies
// and edits go out to the conversation's Bot Framework service URL with a client-credentials token.
// Bot Framework delivers inbound activities by HTTPS POST, so while connected this connector listens
// on a loopback-only address that the user's own forwarder targets; every request must carry a Bot
// Framework JWT for this App ID before it reaches the controller. Electron-free.
import { createPublicKey, verify as verifySignature } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  ChannelConnectorError,
  clampRetryAfterMs,
  isLoopbackHost,
  oneLineLabel,
  redactSecrets,
  requestJson,
  type ChannelConnection,
  type ChannelConnectionEnd,
  type ChannelConnector,
  type ChannelConnectorOptions,
  type InboundChatMessage,
  type OutboundRef,
} from "./channelConnector.js";

/** One RSA signing key of the Bot Framework JWKS. */
interface JsonWebKey {
  kid?: string;
  kty?: string;
  n?: string;
  e?: string;
  [field: string]: unknown;
}

export const TEAMS_DEFAULT_LISTEN_PORT = 3978;
export const TEAMS_MESSAGES_PATH = "/api/messages";
const LOGIN_BASE_URL = "https://login.microsoftonline.com";
const OPENID_METADATA_URL = "https://login.botframework.com/v1/.well-known/openidconfiguration";
const BOT_FRAMEWORK_ISSUER = "https://api.botframework.com";
const BOT_FRAMEWORK_SCOPE = "https://api.botframework.com/.default";
const DEFAULT_TENANT = "botframework.com";
const MAX_BODY_BYTES = 256 * 1024;
const CLOCK_SKEW_SECONDS = 300;
const JWKS_MAX_AGE_MS = 24 * 60 * 60_000;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const AUTH_ERRORS = new Set(["invalid_client", "unauthorized_client", "invalid_request", "invalid_grant"]);
const SENDER_ID = /^[A-Za-z0-9_.:-]{1,64}$/u;
const MAX_CHAT_ID_CHARS = 512;

export interface TeamsConnectorOptions extends ChannelConnectorOptions {
  /** The Azure Bot's client secret (app password). */
  clientSecret: string;
  /** `<app id>` (multi-tenant) or `<app id>/<tenant id>` (single-tenant). */
  appIdentity: string;
  /** Loopback port of the messaging endpoint (3978; tests use 0). */
  listenPort?: number;
}

interface TeamsActivity {
  type?: string;
  id?: string;
  timestamp?: string;
  serviceUrl?: string;
  text?: string;
  from?: { id?: string; name?: string; aadObjectId?: string };
  recipient?: { id?: string };
  conversation?: { id?: string; conversationType?: string };
}

interface JwtParts {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signed: Buffer;
  signature: Buffer;
}

/** Splits `<app id>[/<tenant id>]`. */
export function parseTeamsAppIdentity(value: string): { appId: string; tenant: string } {
  const [appId = "", tenant = "", ...rest] = value.trim().split("/");
  if (!appId || rest.length > 0) throw new ChannelConnectorError("auth", "The Teams App ID is not valid.");
  return { appId, tenant: tenant || DEFAULT_TENANT };
}

/** Removes Teams `<at>name</at>` mentions and the markup Teams puts around plain text. */
export function teamsPlainText(text: string): string {
  return text
    .replace(/<at>[^<]*<\/at>/giu, " ")
    .replace(/<[^>]+>/gu, "")
    .replace(/&nbsp;/gu, " ")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&amp;/gu, "&")
    .replace(/[ \t]+/gu, " ")
    .trim();
}

function decodeJwt(token: string): JwtParts | null {
  const pieces = token.split(".");
  if (pieces.length !== 3) return null;
  try {
    const [head, body, signature] = pieces as [string, string, string];
    return {
      header: JSON.parse(Buffer.from(head, "base64url").toString("utf8")) as Record<string, unknown>,
      payload: JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>,
      signed: Buffer.from(`${head}.${body}`),
      signature: Buffer.from(signature, "base64url"),
    };
  } catch {
    return null;
  }
}

function sameServiceUrl(left: string, right: string): boolean {
  return left.replace(/\/+$/u, "").toLowerCase() === right.replace(/\/+$/u, "").toLowerCase();
}

export class TeamsConnector implements ChannelConnector {
  readonly platform = "teams" as const;
  readonly maxTextLength = 28_000;
  readonly editIntervalMs = 1_100;
  private readonly appId: string;
  private readonly tenant: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly loginBase: string;
  private readonly metadataUrl: string;
  private readonly allowLoopbackServiceUrl: boolean;
  private accessToken: { value: string; expiresAt: number } | null = null;
  private keys: { byKid: Map<string, JsonWebKey>; fetchedAt: number } | null = null;
  /** The latest verified service URL of each conversation; memory only. */
  private readonly serviceUrls = new Map<string, string>();
  private server: Server | null = null;
  private port: number | null = null;

  constructor(private readonly options: TeamsConnectorOptions) {
    const identity = parseTeamsAppIdentity(options.appIdentity);
    this.appId = identity.appId;
    this.tenant = identity.tenant;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    const base = options.apiBaseUrl?.replace(/\/+$/u, "");
    this.loginBase = base ? `${base}/login` : LOGIN_BASE_URL;
    this.metadataUrl = base ? `${base}/openid` : OPENID_METADATA_URL;
    this.allowLoopbackServiceUrl = options.allowLoopbackGateway === true;
  }

  /** The bound loopback port while connected (tests listen on an ephemeral one). */
  get listeningPort(): number | null {
    return this.port;
  }

  /** The address the messaging endpoint is bound to while connected (always 127.0.0.1). */
  get listeningAddress(): string | null {
    const address = this.server?.address();
    return address && typeof address === "object" ? address.address : null;
  }

  private redact(text: string): string {
    return redactSecrets(text, [this.options.clientSecret]);
  }

  private async token(signal?: AbortSignal): Promise<string> {
    if (this.accessToken && this.accessToken.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now()) return this.accessToken.value;
    const response = await requestJson(
      this.fetchImpl,
      `${this.loginBase}/${encodeURIComponent(this.tenant)}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: this.appId,
          client_secret: this.options.clientSecret,
          scope: BOT_FRAMEWORK_SCOPE,
        }).toString(),
      },
      signal,
    );
    const body = (response.body ?? {}) as Record<string, unknown>;
    if (response.status === 401 || response.status === 403 || (typeof body.error === "string" && AUTH_ERRORS.has(body.error))) {
      throw new ChannelConnectorError("auth", "The platform rejected the token.");
    }
    if (response.status === 429) throw this.rateLimited(response.headers);
    if (response.status !== 200 || typeof body.access_token !== "string") {
      throw new ChannelConnectorError("transient", `Microsoft sign-in answered with status ${response.status}.`);
    }
    const seconds = typeof body.expires_in === "number" ? body.expires_in : Number(body.expires_in);
    this.accessToken = { value: body.access_token, expiresAt: this.now() + (Number.isFinite(seconds) ? seconds : 3_600) * 1_000 };
    return body.access_token;
  }

  private rateLimited(headers: Headers): ChannelConnectorError {
    const seconds = Number(headers.get("retry-after"));
    return new ChannelConnectorError(
      "rateLimited",
      "The platform asked Orvlet to slow down.",
      clampRetryAfterMs(Number.isFinite(seconds) ? seconds * 1_000 : undefined) ?? 1_000,
    );
  }

  private async signingKeys(force: boolean): Promise<Map<string, JsonWebKey>> {
    if (this.keys && this.now() - this.keys.fetchedAt < JWKS_MAX_AGE_MS) {
      // An unknown key id refetches at most once a minute, so unsigned requests cannot drive fetches.
      if (!force || this.now() - this.keys.fetchedAt < 60_000) return this.keys.byKid;
    }
    const metadata = await requestJson(this.fetchImpl, this.metadataUrl, { method: "GET" }, undefined);
    const jwksUri = (metadata.body as { jwks_uri?: unknown } | null)?.jwks_uri;
    if (metadata.status !== 200 || typeof jwksUri !== "string" || !this.trustedKeyUrl(jwksUri)) {
      throw new ChannelConnectorError("transient", "The Bot Framework signing keys could not be read.");
    }
    const jwks = await requestJson(this.fetchImpl, jwksUri, { method: "GET" }, undefined);
    const keys = (jwks.body as { keys?: unknown } | null)?.keys;
    if (jwks.status !== 200 || !Array.isArray(keys)) {
      throw new ChannelConnectorError("transient", "The Bot Framework signing keys could not be read.");
    }
    const byKid = new Map<string, JsonWebKey>();
    for (const key of keys as JsonWebKey[]) {
      if (key && typeof key.kid === "string" && key.kty === "RSA") byKid.set(key.kid, key);
    }
    this.keys = { byKid, fetchedAt: this.now() };
    return byKid;
  }

  private trustedKeyUrl(value: string): boolean {
    try {
      const url = new URL(value);
      return url.protocol === "https:" || (this.allowLoopbackServiceUrl && url.protocol === "http:" && isLoopbackHost(url.hostname));
    } catch {
      return false;
    }
  }

  /** The activity's service URL when it is acceptable for replies, else null. */
  private serviceUrlOf(value: unknown): string | null {
    if (typeof value !== "string" || value.length > 2_048) return null;
    try {
      const url = new URL(value);
      if (url.username || url.password) return null;
      if (url.protocol === "https:" && !isLoopbackHost(url.hostname)) return url.toString();
      if (this.allowLoopbackServiceUrl && url.protocol === "http:" && isLoopbackHost(url.hostname)) return url.toString();
    } catch {
      // Refused below.
    }
    return null;
  }

  /** Verifies the Bot Framework JWT for this App ID and the activity's service URL. */
  async verifyRequest(authorization: string | undefined, serviceUrl: string): Promise<boolean> {
    const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/u.exec(authorization ?? "");
    if (!match) return false;
    const jwt = decodeJwt(match[1]!);
    if (!jwt || jwt.header.alg !== "RS256" || typeof jwt.header.kid !== "string") return false;
    let keys = await this.signingKeys(false).catch(() => null);
    if (keys && !keys.has(jwt.header.kid)) keys = await this.signingKeys(true).catch(() => null);
    const jwk = keys?.get(jwt.header.kid);
    if (!jwk) return false;
    let valid = false;
    try {
      valid = verifySignature("RSA-SHA256", jwt.signed, createPublicKey({ key: jwk, format: "jwk" } as Parameters<typeof createPublicKey>[0]), jwt.signature);
    } catch {
      valid = false;
    }
    if (!valid) return false;
    const claims = jwt.payload;
    const nowSeconds = this.now() / 1_000;
    const audience = claims.aud;
    if (claims.iss !== BOT_FRAMEWORK_ISSUER) return false;
    if (!(audience === this.appId || (Array.isArray(audience) && audience.includes(this.appId)))) return false;
    if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS < nowSeconds) return false;
    if (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW_SECONDS > nowSeconds) return false;
    const claimed = claims.serviceurl ?? claims.serviceUrl;
    return typeof claimed === "string" && sameServiceUrl(claimed, serviceUrl);
  }

  private toInbound(activity: TeamsActivity): InboundChatMessage | null {
    if (activity.type !== "message" || typeof activity.text !== "string") return null;
    const chatId = activity.conversation?.id;
    if (typeof chatId !== "string" || !chatId || chatId.length > MAX_CHAT_ID_CHARS) return null;
    const aad = activity.from?.aadObjectId;
    const fromId = activity.from?.id;
    const senderId = typeof aad === "string" && SENDER_ID.test(aad) ? aad : typeof fromId === "string" && SENDER_ID.test(fromId) ? fromId : null;
    if (!senderId || (activity.recipient?.id && fromId === activity.recipient.id)) return null;
    const sentAt = Date.parse(activity.timestamp ?? "");
    const message: InboundChatMessage = {
      chatId,
      senderId,
      senderLabel: oneLineLabel(activity.from?.name ?? senderId),
      text: teamsPlainText(activity.text),
      sentAt: Number.isFinite(sentAt) ? sentAt : 0,
      direct: activity.conversation?.conversationType === "personal",
    };
    if (typeof activity.id === "string" && activity.id) message.messageId = activity.id.slice(0, 256);
    return message;
  }

  private async handle(request: IncomingMessage, response: ServerResponse, onMessage: (message: InboundChatMessage) => void): Promise<void> {
    const reply = (status: number) => {
      response.writeHead(status, { "content-length": "0" });
      response.end();
    };
    const path = (request.url ?? "").split("?")[0];
    if (path !== TEAMS_MESSAGES_PATH) return reply(404);
    if (request.method !== "POST") return reply(405);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) return reply(413);
      chunks.push(chunk as Buffer);
    }
    let activity: TeamsActivity;
    try {
      activity = JSON.parse(Buffer.concat(chunks).toString("utf8")) as TeamsActivity;
    } catch {
      return reply(400);
    }
    const serviceUrl = this.serviceUrlOf(activity?.serviceUrl);
    if (!serviceUrl) return reply(400);
    if (!(await this.verifyRequest(request.headers.authorization, serviceUrl))) return reply(401);
    const message = this.toInbound(activity);
    if (message) this.serviceUrls.set(message.chatId, serviceUrl);
    reply(200);
    if (message) onMessage(message);
  }

  async connect(onMessage: (message: InboundChatMessage) => void, signal: AbortSignal): Promise<ChannelConnection> {
    await this.token(signal);
    const server = createServer((request, response) => {
      void this.handle(request, response, onMessage).catch(() => {
        if (!response.headersSent) response.writeHead(500, { "content-length": "0" });
        response.end();
      });
    });
    server.requestTimeout = 15_000;
    const port = this.options.listenPort ?? TEAMS_DEFAULT_LISTEN_PORT;
    await new Promise<void>((resolve, reject) => {
      const failed = (error: NodeJS.ErrnoException) => {
        reject(
          new ChannelConnectorError(
            "transient",
            error.code === "EADDRINUSE"
              ? `The Teams messaging endpoint (127.0.0.1:${port}) is in use.`
              : "The Teams messaging endpoint could not start.",
          ),
        );
      };
      server.once("error", failed);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", failed);
        resolve();
      });
    });
    if (signal.aborted) {
      server.close();
      throw new ChannelConnectorError("transient", "The request was cancelled.");
    }
    this.server = server;
    const address = server.address();
    this.port = address && typeof address === "object" ? address.port : port;
    let settle!: (end: ChannelConnectionEnd) => void;
    const closed = new Promise<ChannelConnectionEnd>((resolve) => (settle = resolve));
    let ended = false;
    const close = (end: ChannelConnectionEnd = { planned: true }) => {
      if (ended) return;
      ended = true;
      this.server = null;
      this.port = null;
      server.close();
      server.closeAllConnections();
      settle(end);
    };
    signal.addEventListener("abort", () => close(), { once: true });
    server.on("error", () => close({ planned: false, error: new ChannelConnectorError("transient", "The Teams messaging endpoint stopped.") }));
    return { identity: { botId: this.appId, botName: "Microsoft Teams bot" }, closed, close: () => close() };
  }

  private async activityCall(method: "POST" | "PUT", chatId: string, path: string, text: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const serviceUrl = this.serviceUrls.get(chatId);
    if (!serviceUrl) throw new ChannelConnectorError("transient", "This Teams chat must send a message before Orvlet can reply.");
    const token = await this.token(signal);
    const base = serviceUrl.endsWith("/") ? serviceUrl : `${serviceUrl}/`;
    const response = await requestJson(
      this.fetchImpl,
      `${base}v3/conversations/${encodeURIComponent(chatId)}/activities${path}`,
      {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ type: "message", text, textFormat: "plain" }),
      },
      signal,
    );
    if (response.status === 429) throw this.rateLimited(response.headers);
    if (response.status === 401 || response.status === 403) {
      this.accessToken = null;
      throw new ChannelConnectorError("auth", "The platform rejected the token.");
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ChannelConnectorError("transient", this.redact(`Teams answered with status ${response.status}.`));
    }
    return (response.body ?? {}) as Record<string, unknown>;
  }

  async send(chatId: string, text: string, signal?: AbortSignal): Promise<OutboundRef> {
    const answer = await this.activityCall("POST", chatId, "", text, signal);
    if (typeof answer.id !== "string" || !answer.id) throw new ChannelConnectorError("transient", "Teams sent no message id.");
    return { chatId, messageId: answer.id };
  }

  async edit(ref: OutboundRef, text: string, signal?: AbortSignal): Promise<void> {
    await this.activityCall("PUT", ref.chatId, `/${encodeURIComponent(ref.messageId)}`, text, signal);
  }
}
