// Loopback authorization server + protected MCP resource for row 1972 tests. No network beyond 127.0.0.1.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface AsOptions {
  issParameterSupported: boolean;
  cimdSupported: boolean;
  /** `iss` the authorize redirect carries: "good", "missing", "other", "twice". */
  issOnRedirect: "good" | "missing" | "other" | "twice";
  /** Issuer the metadata names; defaults to the server origin. */
  issuer?: string;
}

export interface Fixture {
  asUrl: string;
  mcpUrl: string;
  calls: { register: number; token: number; refreshGrants: number; authorizeClientIds: string[]; tokenClientIds: string[] };
  options: AsOptions;
  /** The authorization server the protected resource names; defaults to this fixture's own. */
  resource: { authorizationServer: string };
  close(): Promise<void>;
}

const readBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

const json = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

export async function startFixture(initial: Partial<AsOptions> = {}): Promise<Fixture> {
  const options: AsOptions = { issParameterSupported: true, cimdSupported: false, issOnRedirect: "good", ...initial };
  const calls: Fixture["calls"] = { register: 0, token: 0, refreshGrants: 0, authorizeClientIds: [], tokenClientIds: [] };
  let asUrl = "";
  const as = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", asUrl);
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(response, 200, {
        issuer: options.issuer ?? asUrl,
        authorization_endpoint: `${asUrl}/authorize`,
        token_endpoint: `${asUrl}/token`,
        registration_endpoint: `${asUrl}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: options.issParameterSupported,
        client_id_metadata_document_supported: options.cimdSupported,
      });
    }
    if (url.pathname === "/register") {
      calls.register += 1;
      await readBody(request);
      return json(response, 201, { client_id: "registered-client", redirect_uris: [] });
    }
    if (url.pathname === "/authorize") {
      calls.authorizeClientIds.push(url.searchParams.get("client_id") ?? "");
      const target = new URL(url.searchParams.get("redirect_uri") ?? "");
      target.searchParams.set("code", "code-1");
      target.searchParams.set("state", url.searchParams.get("state") ?? "");
      const issuer = options.issuer ?? asUrl;
      if (options.issOnRedirect === "good") target.searchParams.set("iss", issuer);
      if (options.issOnRedirect === "other") target.searchParams.set("iss", "http://127.0.0.1:9");
      if (options.issOnRedirect === "twice") {
        target.searchParams.append("iss", issuer);
        target.searchParams.append("iss", issuer);
      }
      response.writeHead(302, { location: target.toString() });
      return response.end();
    }
    if (url.pathname === "/token") {
      calls.token += 1;
      const body = new URLSearchParams(await readBody(request));
      calls.tokenClientIds.push(body.get("client_id") ?? "");
      if (body.get("grant_type") === "refresh_token") calls.refreshGrants += 1;
      return json(response, 200, { access_token: `at-${calls.token}`, refresh_token: "rt-1", token_type: "Bearer", expires_in: 3600 });
    }
    return json(response, 404, {});
  });
  asUrl = await listen(as);
  const resource = { authorizationServer: asUrl };
  let mcpUrl = "";
  const mcp = createServer((request, response) => {
    const url = new URL(request.url ?? "/", mcpUrl);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return json(response, 200, { resource: `${mcpUrl}/mcp`, authorization_servers: [resource.authorizationServer] });
    }
    response.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${mcpUrl}/.well-known/oauth-protected-resource/mcp"` });
    response.end();
  });
  mcpUrl = await listen(mcp);
  return {
    asUrl,
    mcpUrl: `${mcpUrl}/mcp`,
    calls,
    options,
    resource,
    close: async () => {
      await Promise.all([as, mcp].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    },
  };
}
