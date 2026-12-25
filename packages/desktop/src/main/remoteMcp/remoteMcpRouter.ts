import { APPROVAL_CSS, APPROVAL_JS, approvalPage, errorPage } from "./remoteMcpApprovalPage.js";
import { APPROVAL_CSP, escapeHtml, MAX_FORM_BYTES, readForm, readJson, RouteError, SECURITY_HEADERS, send, sendJson, single } from "./remoteMcpHttp.js";
// Routes of the remote MCP endpoint on the remote-control HTTPS listener (specs/remote-mcp-oauth.md):
// OAuth metadata, stateless registration, the approval page, the token and revocation endpoints and
// `POST /mcp`. The listener has already checked rate, Host (DNS rebinding) and Origin before a
// request reaches `handle`. This router owns no task state; grants live in `RemoteMcpOAuth`.
// Electron-free so it can be tested end to end over loopback HTTPS.
import type { IncomingMessage, ServerResponse } from "node:http";
import { MCP_EVENTS_VERSION, type McpEventsPublisher } from "@orvlet/shared/mcp-events-publisher";
import { createRemoteMcpEventsHandler, MCP_WEBHOOK_APPROVAL_PATH } from "./remoteMcpEvents.js";
import { deviceScopes, hasScope } from "@orvlet/shared/peer-environments";
import { verifyDeviceToken, type PairingAttempt } from "../remoteControl/remoteControlAuth.js";
import type { RemoteDeviceRecord } from "../remoteControl/remoteControlStore.js";
import { REMOTE_MCP_SCOPE, type RemoteMcpApprover, type RemoteMcpOAuth } from "./remoteMcpOAuth.js";
import { handleRemoteMcpRpc, REMOTE_MCP_PROTOCOL_VERSIONS, type RemoteMcpAccessPort, type RemoteMcpBridge } from "./remoteMcpTools.js";

export const REMOTE_MCP_MAX_BODY_BYTES = 64 * 1024;
export { escapeHtml } from "./remoteMcpHttp.js";

/** What a client without OAuth is told (row 3062): it cannot connect, and what to use instead. */
const OAUTH_REQUIRED_MESSAGE =
  "This endpoint needs an OAuth sign-in, and this client did not present one, so it cannot connect. Use a client that supports MCP OAuth, or the stdio command `orvlet mcp serve` (see docs/outside-mcp-clients.md).";

export interface RemoteMcpRouterDeps {
  /** The OAuth owner, or the reason it is unavailable (an unreadable grant file: 503, never overwritten). */
  oauth(): RemoteMcpOAuth | { unavailable: string };
  /** The paired devices (existing registry); a browser session is one of their tokens. */
  devices(): readonly RemoteDeviceRecord[];
  /** The listener's failed-authentication lockout. */
  isAuthLocked(source: string): boolean;
  recordAuthFailure(source: string): void;
  /** Spends a code of the current pairing session through its single owner (single use, lockouts). */
  spendPairingCode(code: string, source: string): Promise<PairingAttempt>;
  bridge: RemoteMcpBridge;
  version: string;
  events?(): McpEventsPublisher | null;
  onError?(error: unknown): void;
}

export interface RemoteMcpRouter {
  /** Answers the request when the path belongs to the MCP endpoint; false otherwise. */
  handle(request: IncomingMessage, response: ServerResponse, url: URL, source: string, expectedHost: string): Promise<boolean>;
}

function redirectWith(uri: string, params: Record<string, string | null>): string {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value);
  return url.toString();
}

export function createRemoteMcpRouter(deps: RemoteMcpRouterDeps): RemoteMcpRouter {
  const eventsHandler = createRemoteMcpEventsHandler();
  const batchesByGrant = new Map<string, Map<string, string[]>>();
  const accessPort = (oauth: RemoteMcpOAuth, grantId: string): RemoteMcpAccessPort => {
    let batches = batchesByGrant.get(grantId);
    if (!batches) {
      batches = new Map();
      batchesByGrant.set(grantId, batches);
      while (batchesByGrant.size > 200) batchesByGrant.delete(batchesByGrant.keys().next().value as string);
    }
    return { get: () => oauth.accessOf(grantId), recordLaunched: (taskId) => oauth.recordLaunched(grantId, taskId), batches };
  };
  const oauthOrThrow = (): RemoteMcpOAuth => {
    const oauth = deps.oauth();
    if ("unavailable" in oauth) throw new RouteError(503, oauth.unavailable, "temporarily_unavailable");
    return oauth;
  };

  const browserSessionProof = (authorization: string | undefined, source: string): { ok: true; approver: RemoteMcpApprover } | { ok: false; message: string } | null => {
    if (authorization === undefined) return null;
    if (deps.isAuthLocked(source)) return { ok: false, message: "Too many failed attempts from this address. Try again in 10 minutes." };
    const device = verifyDeviceToken(authorization, deps.devices());
    if (!device) {
      deps.recordAuthFailure(source);
      return { ok: false, message: "This browser's pairing is not valid any more. Use a pairing code." };
    }
    const scopes = deviceScopes(device.scopes);
    if (device.dpop) return { ok: false, message: "This device requires proof of possession. Use a fresh pairing code." };
    if (device.link || !hasScope(scopes, "access:write") || !hasScope(scopes, "orchestration:read")) {
      return { ok: false, message: "A personal device needs access:write and orchestration:read. Use a fresh pairing code." };
    }
    return { ok: true, approver: { kind: "browserSession", deviceName: device.name } };
  };

  const pairingProof = async (code: unknown, source: string): Promise<{ ok: true; approver: RemoteMcpApprover } | { ok: false; message: string }> => {
    if (typeof code !== "string" || code.trim().length === 0 || code.length > 32) {
      return { ok: false, message: "Enter a fresh pairing code from Settings → Remote control → Pair a device." };
    }
    const attempt = await deps.spendPairingCode(code, source);
    if (!attempt.ok) {
      const messages: Record<string, string> = {
        noSession: "No pairing code is open. On your Mac choose Settings → Remote control → Pair a device.",
        expired: "The pairing code expired. Start pairing again on your Mac.",
        wrong: "That code is not right. Check the code on your Mac.",
        locked: "Too many wrong codes from this address. Try again in 10 minutes.",
        exhausted: "Pairing stopped after too many wrong codes. Start pairing again on your Mac.",
      };
      return { ok: false, message: messages[attempt.reason] ?? "The pairing code was not accepted." };
    }
    if (attempt.linkCeiling) return { ok: false, message: "That code links an environment and cannot approve an MCP client. Start a plain pairing." };
    if (attempt.scopes && (!attempt.scopes.includes("access:write") || !attempt.scopes.includes("orchestration:read"))) {
      return { ok: false, message: "Start a pairing with access:write and orchestration:read." };
    }
    return { ok: true, approver: { kind: "pairingCode" } };
  };

  const routes = async (request: IncomingMessage, response: ServerResponse, url: URL, source: string, expectedHost: string): Promise<boolean> => {
    const method = request.method ?? "GET";
    const path = url.pathname;
    const issuer = `https://${expectedHost}`;
    const resource = `${issuer}/mcp`;
    const resourceMetadata = `${issuer}/.well-known/oauth-protected-resource/mcp`;

    if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
      if (method !== "GET") throw new RouteError(405, "Method not allowed.");
      oauthOrThrow();
      sendJson(response, 200, {
        resource,
        authorization_servers: [issuer],
        bearer_methods_supported: ["header"],
        scopes_supported: [REMOTE_MCP_SCOPE],
        resource_name: "Orvlet on this Mac",
      });
      return true;
    }
    if (path === "/.well-known/oauth-authorization-server") {
      if (method !== "GET") throw new RouteError(405, "Method not allowed.");
      oauthOrThrow();
      sendJson(response, 200, {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        revocation_endpoint: `${issuer}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        scopes_supported: [REMOTE_MCP_SCOPE],
        authorization_response_iss_parameter_supported: true,
      });
      return true;
    }
    if (path === "/oauth/approve.css" && method === "GET") {
      send(response, 200, APPROVAL_CSS, "text/css; charset=utf-8");
      return true;
    }
    if (path === "/oauth/approve.js" && method === "GET") {
      send(response, 200, APPROVAL_JS, "text/javascript; charset=utf-8");
      return true;
    }
    if (path === "/oauth/register") {
      if (method !== "POST") throw new RouteError(405, "Method not allowed.");
      const oauth = oauthOrThrow();
      const body = await readJson(request, MAX_FORM_BYTES);
      if (typeof body !== "object" || body === null || Array.isArray(body)) throw new RouteError(400, "Send the client metadata as a JSON object.", "invalid_client_metadata");
      const result = oauth.register(body as Record<string, unknown>);
      if (!result.ok) throw new RouteError(400, result.description, result.error);
      sendJson(response, 201, {
        client_id: result.client.clientId,
        client_id_issued_at: result.client.issuedAt,
        client_name: result.client.clientName,
        redirect_uris: result.client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: REMOTE_MCP_SCOPE,
      });
      return true;
    }
    if (path === "/oauth/authorize") {
      if (method !== "GET") throw new RouteError(405, "Method not allowed.");
      const oauth = oauthOrThrow();
      let result: ReturnType<RemoteMcpOAuth["authorize"]>;
      try {
        result = oauth.authorize(
          {
            response_type: single(url, "response_type"),
            client_id: single(url, "client_id"),
            redirect_uri: single(url, "redirect_uri"),
            code_challenge: single(url, "code_challenge"),
            code_challenge_method: single(url, "code_challenge_method"),
            state: single(url, "state"),
            scope: single(url, "scope"),
            resource: single(url, "resource"),
          },
          resource,
        );
      } catch (error) {
        if (error instanceof RouteError) {
          send(response, 400, errorPage(error.message), "text/html; charset=utf-8", { "Content-Security-Policy": APPROVAL_CSP });
          return true;
        }
        throw error;
      }
      if (result.kind === "page-error") {
        send(response, 400, errorPage(result.message), "text/html; charset=utf-8", { "Content-Security-Policy": APPROVAL_CSP });
        return true;
      }
      if (result.kind === "redirect-error") {
        response.writeHead(302, {
          ...SECURITY_HEADERS,
          Location: redirectWith(result.redirectUri, {
            error: result.error,
            error_description: result.description,
            state: result.state,
            iss: issuer,
          }),
        });
        response.end();
        return true;
      }
      send(response, 200, approvalPage(result.pending), "text/html; charset=utf-8", { "Content-Security-Policy": APPROVAL_CSP });
      return true;
    }
    if (path === "/oauth/approve") {
      if (method !== "POST") throw new RouteError(405, "Method not allowed.");
      const oauth = oauthOrThrow();
      // Only the approval page on this same origin can answer (the listener already refused other origins).
      const origin = request.headers.origin;
      if (origin !== issuer) throw new RouteError(403, "Answer from the approval page.", "access_denied");
      const body = (await readJson(request, MAX_FORM_BYTES)) as { requestId?: unknown; decision?: unknown; pairingCode?: unknown } | null;
      if (typeof body !== "object" || body === null || (body.decision !== "approve" && body.decision !== "deny")) {
        throw new RouteError(400, "Approve or deny.", "invalid_request");
      }
      const authorization = request.headers.authorization;
      const answer = await oauth.answer(body.requestId, body.decision, async () => {
        // A typed code wins over a stored session, so a person can always approve with a fresh code.
        if (typeof body.pairingCode === "string" && body.pairingCode.trim().length > 0) return pairingProof(body.pairingCode, source);
        return browserSessionProof(authorization, source) ?? (await pairingProof(body.pairingCode, source));
      });
      if (answer.ok) {
        sendJson(response, 200, { redirectTo: answer.redirectTo });
        return true;
      }
      if (answer.redirectTo) {
        sendJson(response, 200, { redirectTo: answer.redirectTo });
        return true;
      }
      sendJson(response, answer.reason === "proofRefused" ? 403 : 410, { error: "access_denied", error_description: answer.message });
      return true;
    }
    if (path === "/oauth/token") {
      if (method !== "POST") throw new RouteError(405, "Method not allowed.");
      const oauth = oauthOrThrow();
      if (request.headers.authorization) throw new RouteError(401, "Public clients do not authenticate; no client secret exists.", "invalid_client");
      const form = await readForm(request);
      const scope = form.get("scope");
      if (scope !== undefined && scope !== REMOTE_MCP_SCOPE) throw new RouteError(400, "Only the mcp scope is offered.", "invalid_scope");
      const grantType = form.get("grant_type");
      const result =
        grantType === "authorization_code"
          ? await oauth.exchangeCode(
              { code: form.get("code"), clientId: form.get("client_id"), redirectUri: form.get("redirect_uri"), codeVerifier: form.get("code_verifier"), resource: form.get("resource") },
              resource,
            )
          : grantType === "refresh_token"
            ? await oauth.refresh({ refreshToken: form.get("refresh_token"), clientId: form.get("client_id"), resource: form.get("resource") }, resource)
            : ({ ok: false, status: 400, error: "unsupported_grant_type", description: "Use authorization_code or refresh_token." } as const);
      if (!result.ok) {
        sendJson(response, result.status, { error: result.error, error_description: result.description });
        return true;
      }
      sendJson(response, 200, result.answer);
      return true;
    }
    if (path === "/oauth/revoke") {
      if (method !== "POST") throw new RouteError(405, "Method not allowed.");
      const oauth = oauthOrThrow();
      const form = await readForm(request);
      await oauth.revokeToken(form.get("token"));
      // RFC 7009: the answer is the same whether or not the token was known.
      sendJson(response, 200, {});
      return true;
    }
    if (path === MCP_WEBHOOK_APPROVAL_PATH) {
      if (method !== "GET" && method !== "POST") throw new RouteError(405, "Method not allowed.");
      const webhooks = deps.events?.()?.webhooks;
      const id = single(url, "request_id") ?? "";
      const pending = /^[A-Za-z0-9_-]{32}$/u.test(id) ? webhooks?.approval(id) : undefined;
      if (!webhooks || !pending) throw new RouteError(410, "This webhook approval is no longer open.");
      const csp = { "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" };
      if (method === "GET") {
        const filters = escapeHtml(JSON.stringify(pending.arguments, null, 2));
        const scopes = escapeHtml(pending.workspaces.join(", ") || "All workspaces");
        send(response, 200, `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Approve MCP webhook</title><main>
<h1>Approve MCP webhook</h1>
<p>An app that calls itself “${escapeHtml(pending.clientName)}” wants to send <strong>${escapeHtml(pending.name)}</strong> milestones to:</p>
<p><code>${escapeHtml(pending.url)}</code></p>
<p>Workspace access: ${scopes}</p><pre>${filters}</pre>
<form method="post"><label>Fresh pairing code <input name="code" type="password" required maxlength="32" autocomplete="off"></label>
<button type="submit" name="decision" value="approve">Approve webhook</button>
<button type="submit" name="decision" value="deny">Deny webhook</button></form></main></html>`, "text/html; charset=utf-8", csp);
        return true;
      }
      const form = await readForm(request);
      const decision = form.get("decision");
      if (decision !== "approve" && decision !== "deny") throw new RouteError(400, "Approve or deny the webhook.");
      const proof = await pairingProof(form.get("code"), source);
      if (!proof.ok) throw new RouteError(403, proof.message, "access_denied");
      if (!webhooks.decide(id, decision === "approve")) throw new RouteError(410, "This webhook approval is no longer open.");
      send(response, 200, decision === "approve" ? "Webhook approved. Return to your MCP client to finish subscribing." : "Webhook denied.", "text/plain; charset=utf-8", csp);
      return true;
    }
    if (path === "/mcp") {
      const oauth = oauthOrThrow();
      if (url.searchParams.has("access_token")) throw new RouteError(400, "Send the token in the Authorization header, never in the URL.", "invalid_request");
      const presented = request.headers.authorization;
      const grant = oauth.authorizeAccess(presented, resource);
      if (!grant) {
        const challenge = presented
          ? `Bearer resource_metadata="${resourceMetadata}", error="invalid_token", error_description="The access token is not valid, expired or was revoked."`
          : `Bearer resource_metadata="${resourceMetadata}", scope="${REMOTE_MCP_SCOPE}"`;
        throw new RouteError(401, presented ? "This access token is not valid, has expired or was revoked. Sign in again with OAuth." : OAUTH_REQUIRED_MESSAGE, presented ? "invalid_token" : "invalid_request", { "WWW-Authenticate": challenge });
      }
      if (method !== "POST") throw new RouteError(405, "This endpoint uses POST for MCP requests.", undefined, { Allow: "POST" });
      const version = request.headers["mcp-protocol-version"];
      if (typeof version === "string" && version !== MCP_EVENTS_VERSION && !(REMOTE_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(version)) {
        throw new RouteError(400, "Unsupported MCP-Protocol-Version.", "invalid_request");
      }
      const message = await readJson(request, REMOTE_MCP_MAX_BODY_BYTES);
      if (Array.isArray(message)) {
        sendJson(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batches are not supported." } });
        return true;
      }
      const abort = new AbortController();
      const onGone = () => abort.abort();
      response.once("close", onGone);
      try {
        const workspaces = oauth.accessOf(grant.grantId)?.workspaces;
        if (workspaces && await eventsHandler({
          request, response, message, version: deps.version, publisher: deps.events?.() ?? null,
          grant: { id: grant.grantId, clientName: grant.clientName, workspaces, signal: grant.signal, expiresAt: grant.expiresAt },
          signal: AbortSignal.any([grant.signal, abort.signal, AbortSignal.timeout(oauth.accessTimeRemaining(grant.accessExpiresAt))]),
          securityHeaders: SECURITY_HEADERS,
          sendJson: (status, value) => sendJson(response, status, value),
        })) return true;
        if (grant.signal.aborted) onGone();
        else grant.signal.addEventListener("abort", onGone, { once: true });
        const answer = await handleRemoteMcpRpc({
          message,
          bridge: deps.bridge,
          clientName: grant.clientName,
          version: deps.version,
          signal: abort.signal,
          stillLive: () => oauth.isLive(grant.grantId),
          access: accessPort(oauth, grant.grantId),
          eventsEnabled: Boolean(deps.events?.()),
          headers: {
            ...(typeof request.headers["mcp-protocol-version"] === "string"
              ? { protocolVersion: request.headers["mcp-protocol-version"] }
              : {}),
            ...(typeof request.headers["mcp-method"] === "string"
              ? { mcpMethod: request.headers["mcp-method"] }
              : {}),
            ...(typeof request.headers["mcp-name"] === "string"
              ? { mcpName: request.headers["mcp-name"] }
              : {}),
          },
        });
        if (grant.signal.aborted || !oauth.isLive(grant.grantId)) {
          throw new RouteError(401, "This MCP client's access was revoked.", "invalid_token", {
            "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadata}", error="invalid_token"`,
          });
        }
        if (answer.kind === "accepted") {
          send(response, 202, "", "text/plain; charset=utf-8");
          return true;
        }
        sendJson(response, answer.httpStatus ?? 200, answer.body);
        return true;
      } finally {
        grant.signal.removeEventListener("abort", onGone);
        response.off("close", onGone);
      }
    }
    return false;
  };

  return {
    async handle(request, response, url, source, expectedHost) {
      try {
        return await routes(request, response, url, source, expectedHost);
      } catch (error) {
        if (error instanceof RouteError) {
          sendJson(response, error.status, { error: error.oauthError ?? "invalid_request", error_description: error.message }, error.headers);
          return true;
        }
        deps.onError?.(error);
        sendJson(response, 500, { error: "server_error", error_description: "Something went wrong on the Mac." });
        return true;
      }
    },
  };
}
