// Test fixture: an OAuth-protected MCP server on 127.0.0.1. It serves the protected-resource and
// authorization-server metadata, dynamic client registration, an authorization endpoint that
// approves at once (standing in for the user's browser consent), a token endpoint with PKCE (S256)
// checks and refresh tokens, and a minimal streamable-HTTP MCP endpoint with one `whoami` tool that
// answers only with a valid Bearer token.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface OAuthMcpFixture {
  origin: string;
  mcpUrl: string;
  /** Grants the token endpoint issued, in order. */
  grants: string[];
  /** Access tokens the MCP endpoint accepted, in order. */
  acceptedTokens: string[];
  registeredClients: string[];
  /** Client authentication seen at the token endpoint (pre-registered mode): "basic-ok" or "rejected". */
  tokenClientAuth: string[];
  /** Every request as "METHOD /path". */
  requests: string[];
  /** Revokes every issued access and refresh token (the user withdrew the grant). */
  revokeGrants(): void;
  /** Makes the named access token invalid (the MCP endpoint answers 401). */
  revoke(accessToken: string): void;
  /** Seconds until new access tokens expire. */
  accessTokenLifetimeSeconds: number;
  close(): Promise<void>;
}

export async function startOAuthMcpFixture(
  options: { port?: number; preRegistered?: { clientId: string; clientSecret: string } } = {},
): Promise<OAuthMcpFixture> {
  const codes = new Map<string, { clientId: string; challenge: string; redirectUri: string; scope: string }>();
  const accessTokens = new Set<string>();
  const refreshTokens = new Map<string, string>();
  const revoked = new Set<string>();
  let tokenCounter = 0;
  const fixture = {
    origin: "",
    mcpUrl: "",
    grants: [] as string[],
    acceptedTokens: [] as string[],
    registeredClients: options.preRegistered ? [options.preRegistered.clientId] : ([] as string[]),
    tokenClientAuth: [] as string[],
    requests: [] as string[],
    accessTokenLifetimeSeconds: 3600,
    revokeGrants() {
      for (const token of accessTokens) revoked.add(token);
      refreshTokens.clear();
    },
    revoke(accessToken: string) {
      revoked.add(accessToken);
    },
    close: async () => undefined,
  };

  const readBody = async (request: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  };
  const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };
  const issue = (scope: string) => {
    tokenCounter += 1;
    const access = `at-${tokenCounter}-${randomUUID()}`;
    const refresh = `rt-${tokenCounter}-${randomUUID()}`;
    accessTokens.add(access);
    refreshTokens.set(refresh, scope);
    return { access_token: access, token_type: "Bearer", expires_in: fixture.accessTokenLifetimeSeconds, refresh_token: refresh, scope };
  };

  const server = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", fixture.origin);
    fixture.requests.push(`${request.method} ${url.pathname}`);
    const path = url.pathname;
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      return json(response, 200, {
        resource: fixture.mcpUrl,
        authorization_servers: [fixture.origin],
        scopes_supported: ["mcp.read"],
      });
    }
    if (path.startsWith("/.well-known/oauth-authorization-server")) {
      return json(response, 200, {
        issuer: fixture.origin,
        authorization_endpoint: `${fixture.origin}/authorize`,
        token_endpoint: `${fixture.origin}/token`,
        ...(options.preRegistered ? {} : { registration_endpoint: `${fixture.origin}/register` }),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: options.preRegistered ? ["client_secret_basic"] : ["none"],
        scopes_supported: ["mcp.read"],
      });
    }
    if (path.startsWith("/.well-known/")) {
      response.writeHead(404);
      return response.end();
    }
    if (path === "/register" && request.method === "POST") {
      const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
      const clientId = `client-${fixture.registeredClients.length + 1}`;
      fixture.registeredClients.push(clientId);
      return json(response, 201, { ...body, client_id: clientId, token_endpoint_auth_method: "none" });
    }
    if (path === "/authorize") {
      // The user approves in the browser: redirect back to the client's loopback callback.
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const clientId = url.searchParams.get("client_id") ?? "";
      const challenge = url.searchParams.get("code_challenge") ?? "";
      if (!fixture.registeredClients.includes(clientId) || url.searchParams.get("code_challenge_method") !== "S256" || !challenge) {
        return json(response, 400, { error: "invalid_request" });
      }
      const code = `code-${randomUUID()}`;
      codes.set(code, { clientId, challenge, redirectUri, scope: url.searchParams.get("scope") ?? "mcp.read" });
      const target = new URL(redirectUri);
      target.searchParams.set("code", code);
      const state = url.searchParams.get("state");
      if (state) target.searchParams.set("state", state);
      response.writeHead(302, { location: target.href });
      return response.end();
    }
    if (path === "/token" && request.method === "POST") {
      const form = new URLSearchParams(await readBody(request));
      const grant = form.get("grant_type");
      if (options.preRegistered) {
        const basic = /^Basic (.+)$/u.exec(request.headers.authorization ?? "")?.[1];
        const decoded = basic ? Buffer.from(basic, "base64").toString("utf8") : "";
        const expected = `${encodeURIComponent(options.preRegistered.clientId)}:${encodeURIComponent(options.preRegistered.clientSecret)}`;
        if (decoded !== expected && decoded !== `${options.preRegistered.clientId}:${options.preRegistered.clientSecret}`) {
          fixture.tokenClientAuth.push("rejected");
          return json(response, 401, { error: "invalid_client" });
        }
        fixture.tokenClientAuth.push("basic-ok");
      }
      if (grant === "authorization_code") {
        const entry = codes.get(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        const expected = entry ? createHash("sha256").update(verifier).digest("base64url") : "";
        if (!entry || expected !== entry.challenge || form.get("redirect_uri") !== entry.redirectUri) {
          return json(response, 400, { error: "invalid_grant" });
        }
        codes.delete(form.get("code") ?? "");
        fixture.grants.push("authorization_code");
        return json(response, 200, issue(entry.scope));
      }
      if (grant === "refresh_token") {
        const scope = refreshTokens.get(form.get("refresh_token") ?? "");
        if (scope === undefined) return json(response, 400, { error: "invalid_grant" });
        refreshTokens.delete(form.get("refresh_token") ?? "");
        fixture.grants.push("refresh_token");
        return json(response, 200, issue(scope));
      }
      return json(response, 400, { error: "unsupported_grant_type" });
    }
    if (path === "/mcp") {
      const token = /^Bearer (.+)$/u.exec(request.headers.authorization ?? "")?.[1];
      if (!token || !accessTokens.has(token) || revoked.has(token)) {
        response.writeHead(401, {
          "www-authenticate": `Bearer resource_metadata="${fixture.origin}/.well-known/oauth-protected-resource/mcp"`,
        });
        return response.end();
      }
      if (request.method !== "POST") {
        response.writeHead(405);
        return response.end();
      }
      fixture.acceptedTokens.push(token);
      const message = JSON.parse(await readBody(request)) as { id?: number | string; method?: string; params?: Record<string, unknown> };
      if (message.id === undefined) {
        response.writeHead(202);
        return response.end();
      }
      const reply = (result: unknown) => json(response, 200, { jsonrpc: "2.0", id: message.id, result }, { "mcp-session-id": "fixture-session" });
      if (message.method === "initialize") {
        return reply({
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "oauth-fixture", version: "1.0.0" },
        });
      }
      if (message.method === "tools/list") {
        return reply({ tools: [{ name: "whoami", description: "Who the caller is", inputSchema: { type: "object", properties: {} } }] });
      }
      if (message.method === "tools/call") {
        return reply({ content: [{ type: "text", text: `signed in with ${token.split("-").slice(0, 2).join("-")}` }] });
      }
      return json(response, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not found" } });
    }
    response.writeHead(404);
    response.end();
  }

  server.listen(options.port ?? 0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  fixture.origin = `http://127.0.0.1:${address.port}`;
  fixture.mcpUrl = `${fixture.origin}/mcp`;
  fixture.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  };
  return fixture;
}
