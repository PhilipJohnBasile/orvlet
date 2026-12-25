// A fake Microsoft Bot Framework on 127.0.0.1 for the Teams messaging-channel tests
// (specs/messaging-channels.md, "Connectors"): the client-credentials token endpoint, the OpenID
// metadata and signing keys, and a conversation service URL that records replies and edits. It
// signs inbound activities with its own throwaway RSA key and posts them to the connector's
// loopback messaging endpoint, as Bot Framework would through the user's forwarder. Test-only.
import { createSign, generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const TEAMS_APP_ID = "0b6f3f2a-4c1d-4e5f-9a8b-7c6d5e4f3a2b";
export const TEAMS_SECRET = "teams~client~secret~0123456789abcdef";

export interface TeamsSent {
  conversationId: string;
  activityId: string;
  text: string;
  edits: string[];
  authorization: string | undefined;
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readText(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export function signJwt(privateKey: KeyObject, kid: string, claims: Record<string, unknown>): string {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(`${head}.${body}`);
  return `${head}.${body}.${signer.sign(privateKey).toString("base64url")}`;
}

export class FakeTeams {
  private server!: Server;
  base = "";
  readonly keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  /** A key Bot Framework never published (for forged requests). */
  readonly strangerKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  readonly sent: TeamsSent[] = [];
  readonly tokenRequests: URLSearchParams[] = [];
  keyFetches = 0;
  private issued = 0;
  readonly accessTokens = new Set<string>();

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(() => json(response, 500, {}));
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** The conversation service URL the fake's activities carry. */
  get serviceUrl(): string {
    return `${this.base}/teams/service/`;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", this.base);
    const path = url.pathname;
    if (request.method === "POST" && /^\/teams\/login\/[^/]+\/oauth2\/v2\.0\/token$/u.test(path)) {
      const form = new URLSearchParams(await readText(request));
      this.tokenRequests.push(form);
      if (form.get("client_id") !== TEAMS_APP_ID || form.get("client_secret") !== TEAMS_SECRET) {
        return json(response, 400, { error: "invalid_client" });
      }
      const token = `teams-access-${++this.issued}`;
      this.accessTokens.add(token);
      return json(response, 200, { token_type: "Bearer", expires_in: 3600, access_token: token });
    }
    if (request.method === "GET" && path === "/teams/openid") {
      return json(response, 200, { issuer: "https://api.botframework.com", jwks_uri: `${this.base}/teams/keys` });
    }
    if (request.method === "GET" && path === "/teams/keys") {
      this.keyFetches += 1;
      const jwk = this.keys.publicKey.export({ format: "jwk" });
      return json(response, 200, { keys: [{ ...jwk, kid: "fake-key-1", use: "sig" }] });
    }
    const activity = /^\/teams\/service\/v3\/conversations\/([^/]+)\/activities(?:\/([^/]+))?$/u.exec(path);
    if (activity) {
      const authorization = request.headers.authorization;
      if (!authorization || !this.accessTokens.has(authorization.replace(/^Bearer /u, ""))) return json(response, 401, {});
      const body = JSON.parse((await readText(request)) || "{}") as { text?: string };
      const conversationId = decodeURIComponent(activity[1]!);
      if (request.method === "POST" && !activity[2]) {
        const activityId = `act-${randomUUID()}`;
        this.sent.push({ conversationId, activityId, text: String(body.text ?? ""), edits: [], authorization });
        return json(response, 201, { id: activityId });
      }
      if (request.method === "PUT" && activity[2]) {
        const sent = this.sent.find((entry) => entry.activityId === decodeURIComponent(activity[2]!));
        if (!sent) return json(response, 404, {});
        sent.edits.push(String(body.text ?? ""));
        return json(response, 200, { id: sent.activityId });
      }
    }
    json(response, 404, {});
  }

  /** The latest text of every message sent to a conversation (edits applied). */
  textsTo(conversationId: string): string[] {
    return this.sent.filter((entry) => entry.conversationId === conversationId).map((entry) => entry.edits.at(-1) ?? entry.text);
  }

  claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000);
    return { iss: "https://api.botframework.com", aud: TEAMS_APP_ID, nbf: now - 10, exp: now + 3600, serviceurl: this.serviceUrl, ...overrides };
  }

  activity(input: { conversationId: string; aadObjectId: string; text: string; personal?: boolean; timestamp?: string; serviceUrl?: string }): Record<string, unknown> {
    return {
      type: "message",
      id: `in-${randomUUID()}`,
      timestamp: input.timestamp ?? new Date().toISOString(),
      serviceUrl: input.serviceUrl ?? this.serviceUrl,
      channelId: "msteams",
      from: { id: `29:${input.aadObjectId}`, name: "Tess Teams", aadObjectId: input.aadObjectId },
      recipient: { id: `28:${TEAMS_APP_ID}`, name: "Orvlet" },
      conversation: { id: input.conversationId, conversationType: input.personal === false ? "channel" : "personal" },
      text: input.text,
      textFormat: "plain",
    };
  }

  /**
   * Posts an activity to the connector's messaging endpoint, signed by the fake Bot Framework key
   * unless `authorization` overrides the header. Resolves with the HTTP status.
   */
  async push(
    port: number,
    activity: Record<string, unknown>,
    options: { authorization?: string | null; claims?: Record<string, unknown>; method?: string; path?: string; rawBody?: string } = {},
  ): Promise<number> {
    const token = signJwt(this.keys.privateKey, "fake-key-1", options.claims ?? this.claims());
    const headers: Record<string, string> = { "content-type": "application/json" };
    const authorization = options.authorization === undefined ? `Bearer ${token}` : options.authorization;
    if (authorization !== null) headers.authorization = authorization;
    const response = await fetch(`http://127.0.0.1:${port}${options.path ?? "/api/messages"}`, {
      method: options.method ?? "POST",
      headers,
      ...(options.method === "GET" ? {} : { body: options.rawBody ?? JSON.stringify(activity) }),
    });
    await response.arrayBuffer();
    return response.status;
  }
}
