# Authenticated remote MCP endpoint with OAuth approval (row 3060)

Clean-room behavior spec. Local-first: the endpoint is served by the user's own Orvlet on the
remote-control HTTPS listener (`specs/remote-control.md`) at an address the user chose. There is
no hosted identity provider, no account, no relay, no telemetry and no hidden retry. Nothing here
listens while **Allow remote control** is off.

## What the user sees

- **Settings → Remote control → MCP endpoint** (`packages/ui/src/settings/RemoteMcpEndpointSection.tsx`)
  shows, for this Mac while the listener runs and for each saved environment
  (`specs/peer-environments.md`) with a route in use, the environment's MCP URL: the route this
  device is connected over plus `/mcp` (`https://<host>:<port>/mcp`). **Copy** copies exactly that
  text with the platform clipboard; nothing is copied without the click. An environment with no
  route in use shows "Not connected" and offers no URL; no route is guessed.
- **Approved MCP clients** lists each grant on this Mac: the client's self-reported name (shown as
  "An app that calls itself “…”"), the exact host its access returns to, who approved it (pairing
  code or the paired browser's name), approved and expiry times and last use, with **Revoke**.
- The first connection from an outside MCP client opens an **approval page** in the user's browser
  on that same listener. It names the client (escaped, self-reported) and the exact host the
  authorization returns to (scheme, host and port of the redirect URI, plus the full redirect URI),
  and offers **Approve** and **Deny**.

## Protocol (MCP authorization, OAuth 2.1)

Primary references: MCP specification, Authorization (2025-06-18 and 2025-11-25 revisions);
OAuth 2.1 draft; RFC 7636 (PKCE), RFC 7591 (dynamic client registration), RFC 8414 (authorization
server metadata), RFC 9728 (protected resource metadata), RFC 8252 (native apps), RFC 8707
(resource indicators), RFC 6750 (bearer tokens).

The issuer is `https://<listener host>:<port>` (the listener's own Host, already enforced against
DNS rebinding); the protected resource is `<issuer>/mcp`.

| Method and path | Purpose |
| --- | --- |
| `GET /.well-known/oauth-protected-resource` and `…/oauth-protected-resource/mcp` | RFC 9728 metadata: `resource`, `authorization_servers: [issuer]`, `bearer_methods_supported: ["header"]`, `scopes_supported: ["mcp"]` |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata: endpoints below, `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code","refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `authorization_response_iss_parameter_supported: true` (RFC 9207) |
| `POST /oauth/register` | Stateless public-client registration (RFC 7591) |
| `GET /oauth/authorize` | Validates the request and serves the approval page |
| `POST /oauth/approve` | The approval page's answer (same-origin JSON) |
| `POST /oauth/token` | `authorization_code` and `refresh_token` grants (form-encoded) |
| `POST /oauth/revoke` | RFC 7009: a client revokes its own token, which ends its grant |
| `POST /mcp` | MCP Streamable HTTP (JSON answers, no server-initiated stream) |

### Registration (stateless, public, no secret)

- The request must carry 1–5 `redirect_uris`. Each must be absolute, have no fragment and no
  user info, be at most 512 characters, and be either `https://` with a host, or `http://` on a
  loopback host (`127.0.0.1`, `[::1]`, `localhost`) with an explicit port. Custom schemes and plain
  `http` to other hosts are refused (`invalid_redirect_uri`).
- `grant_types` (when given) ⊆ `authorization_code`, `refresh_token`; `response_types` (when given)
  ⊆ `code`. A requested `token_endpoint_auth_method` other than `none` is answered with `none`: no
  client secret is ever issued and the response has no `client_secret`.
- `client_name` is untrusted: control characters are removed, whitespace collapsed, at most 80
  characters; empty becomes "Unnamed MCP client".
- Nothing is stored. The `client_id` is `orvmcpc1.<payload>.<mac>`: the base64url JSON of the
  name, redirect URIs and issue time, authenticated with HMAC-SHA-256 under a 32-byte key held in
  the sealed grant file. A client id whose MAC does not verify, or that was edited, is unknown.

### Authorization and approval

1. `GET /oauth/authorize` requires `response_type=code`, a valid `client_id`, a `redirect_uri`
   that is **exactly** (byte for byte) one of the registered URIs, `code_challenge` (43–128
   unreserved characters) with `code_challenge_method=S256` (`plain` is refused), an optional
   `state` (≤ 1024), optional `scope` (only `mcp`), optional `resource` that must equal the
   resource URL. A bad client id or redirect URI is shown as an error page and never redirected
   (no open redirect); other errors redirect with `error=…&state=…`.
2. The server creates a pending approval with a random 32-byte request id (one-time, 10 minutes,
   at most 32 pending; the oldest is dropped) and serves the page. The page carries the request
   id; it is not a credential by itself.
3. Approval needs one proof. A supplied pairing code is checked first; otherwise the paired browser session is checked:
   - **A browser session with `access:write`.** The approval page runs on the same origin as the
     remote-control page, so its script sends the paired browser's device token (if that browser
     is paired) as `Authorization: Bearer`. The token is verified by the existing device registry
     (`verifyDeviceToken`), and the device's grant must include `access:write`. A failed token
     counts toward the listener's authentication lockout.
   - **A fresh pairing code** from Settings → Remote control → **Pair a device**, typed on the
     page. It is spent through the existing pairing owner (`RemoteControlPairing.attempt`: single
     use, 5-minute session, per-source and total lockout). A session opened with a scope list must
     include `access:write`; an environment-link session cannot approve.
4. The pending request is removed **before** the proof is checked, so it is spent exactly once:
   a second answer with the same request id (concurrent or replayed) is refused, and a failed proof
   ends it too (the client must start again). A wrong pairing code costs that code attempt as usual.
5. On approval a grant is created (id, client id, client name, redirect URI and its origin,
   approved by, approved at, expires at = approved + 30 days) and an authorization code (32 random
   bytes, single use, 60 seconds) bound to the client id, redirect URI, PKCE challenge, resource
   and grant. The page navigates the browser to `redirect_uri?code=…&state=…&iss=<issuer>` (RFC 9207
   issuer identification on every authorization redirect, including error redirects). **Deny** navigates
   with `error=access_denied&iss=<issuer>`.

### Tokens

- `POST /oauth/token`, `grant_type=authorization_code`: `code`, `client_id`, `redirect_uri`
  (exact), `code_verifier` (43–128 unreserved; `BASE64URL(SHA256(verifier))` must equal the
  challenge), optional `resource` (must equal). The code is deleted on first presentation. A code
  presented again (replay) revokes the grant it produced and every token of it. Any mismatch is
  `invalid_grant`.
- Answers `{ access_token, token_type: "Bearer", expires_in, refresh_token, scope: "mcp" }`.
  Access tokens live 1 hour (never past the grant's expiry); refresh tokens rotate on every use.
  Presenting an already rotated refresh token revokes the grant (RFC 6819 reuse detection).
- Tokens are `orvmcp1.<grantId>.<secret>` / `orvmcpr1.<grantId>.<secret>` with 32 random bytes;
  only their SHA-256 is stored and comparison is constant time. Tokens never appear in logs,
  URLs, Settings or errors.
- The grant expires **30 days** after approval. After that refresh is `invalid_grant` and `/mcp`
  answers 401: the client must be approved again (a new pairing code or session).

### The MCP endpoint

- `POST /mcp` needs `Authorization: Bearer <access token>` of a live grant whose resource is this
  listener's resource; otherwise 401 with
  `WWW-Authenticate: Bearer resource_metadata="<issuer>/.well-known/oauth-protected-resource/mcp"`
  (plus `error="invalid_token"` when a token was presented). Tokens in the query string are refused. With no token the
  401 body says the endpoint needs an OAuth sign-in, that the client therefore cannot connect, and that the stdio command
  `orvlet mcp serve` is the alternative (row 3062); with a bad token it says to sign in again.
- JSON-RPC 2.0, one message per request, at most 64 KiB, answered as `application/json` (or
  `text/event-stream` for `events/stream`). Supports both the stateless MCP `2026-07-28` era
  (`server/discover`, `ping`, `tools/list`, `tools/call`, and optional `events/*` when the Events
  publisher is attached) and legacy `initialize` (`2025-11-25`, `2025-06-18`, `2025-03-26`; an
  unknown requested version on `initialize` is answered with the newest supported legacy-compatible
  or negotiated version). Notifications get 202. `GET` and `DELETE /mcp` are 405 (no session, no
  unsolicited server stream). An `MCP-Protocol-Version` header naming an unsupported version is 400.
- Under `2026-07-28`, `server/discover` returns `{ resultType: "complete", ttlMs, cacheScope: "private",
  supportedVersions, capabilities: { tools: { listChanged: false }, ...(events attached ? { extensions:
  { "io.modelcontextprotocol/events": {} } } : {}) }, instructions, _meta: { "io.modelcontextprotocol/serverInfo":
  { name, version } } }`. Requests carrying `params._meta["io.modelcontextprotocol/protocolVersion"]`
  validate that version (returning `-32022` `UnsupportedProtocolVersionError` with
  `data: { supportedVersions }` when unknown, and `-32021` on header/meta mismatch), enforce
  `Mcp-Method` and `Mcp-Name` header parity when present (`-32020`, HTTP 400), return
  `resultType: "complete"` on responses, include `ttlMs: 30_000` and `cacheScope: "private"` on
  `tools/list`, and enforce a `maxToolInputElements = 10_000` argument-element DoS cap on `tools/call`.
- By default (access mode `read`) the tools are the read-only subset of `orvlet mcp serve` (`specs/mcp-server-mode.md`):
  `list_workspaces`, `list_tasks`, `get_task`, `read_transcript`, `list_models`, each
  `readOnlyHint: true`, reached through the existing in-process MCP bridge controller
  (`McpBridgeController.handle`) with the client label "Remote MCP client “<name>”". The bridge
  keeps its own rules (workspace keys `workspaceIdentity?.trim() || workspacePath`, projections,
  owner/lease routing). A grant is read-only until the user raises it in Settings; the write tools, access modes and scope are `specs/remote-mcp-access-modes.md` (row 3061).
- The tools answer only while Settings → MCP → **Use Orvlet from other apps** is on (off by default);
  otherwise a tool call is an MCP tool error ("“Use Orvlet from other apps” is off … Nothing was
  done."). OAuth approval itself needs only remote control.
- Access and refresh tokens are bound to the resource they were issued for (`<issuer>/mcp`). When
  the listener moves to another address or port, existing tokens are refused there with 401 and
  the client is approved again on the new URL; the old grant still lists until it expires or is
  revoked.
- Every call is re-authorized against the grant at the moment it runs. **Revoke** removes the grant
  synchronously from memory before persisting, aborts that grant's in-flight `/mcp` calls, and
  the next request with any of its tokens is 401. Turning remote control off ends every request.

## Ownership and time

```text
MCP client ── HTTPS ──> Main listener (remoteControlHttp: rate, Host, Origin)
                           └─ remoteMcp router (OAuth + /mcp) ── RemoteMcpOAuth (single owner of
                                 grants, codes, pending approvals) ── sealed grant file
                           └─ approval proofs: RemoteControlPairing.attempt / device registry
                           └─ tools: McpBridgeController.handle ──> windows (unchanged)
```

- Files: `remoteMcpOAuth.ts` (state owner), `remoteMcpOAuthRules.ts` (limits, formats, validation,
  PKCE), `remoteMcpClientRegistration.ts` (stateless client ids), `remoteMcpGrantStore.ts` (sealed
  file), `remoteMcpTools.ts` (MCP JSON-RPC), `remoteMcpRouter.ts` (HTTP routes, approval page),
  `remoteMcpService.ts` (composition), all under `packages/desktop/src/main/remoteMcp/`.
- `RemoteMcpOAuth` (`packages/desktop/src/main/remoteMcp/remoteMcpOAuth.ts`) is the only owner of
  registration keys, pending approvals, authorization codes and grants. All spends (request id,
  code, refresh token) happen synchronously before any `await`, so concurrent requests cannot both
  succeed. Persistence is derived: a serialized, atomic write of the whole sealed state after each
  change. A save that fails rolls back the new grant or token rotation, so nothing half-issued
  survives. The grant file is opened only when the listener starts (after the user's own enable
  admitted OS credentials, `specs/remote-control.md`, "Lazy OS credential admission"). Startup with
  an unreadable or invalid file keeps the original bytes, serves 503 and never overwrites it.
- Event order for one approval: `GET /oauth/authorize` creates pending request R → `POST
  /oauth/approve` deletes R (spend) → proof checked (pairing code spent through the pairing owner,
  or device token verified) → grant G and code C created → sealed save → redirect with C →
  `POST /oauth/token` deletes C (spend) → tokens rotated into G → sealed save. A replay of R or C
  after its spend is refused; a replay of C also revokes G. Remote control off: every in-flight
  `/mcp` call aborts, pending R and C are dropped, grants persist.
- Storage: `{home}/.orvlet/v2/remote-mcp-grants.json` `{ version: 1, sealed }`, sealed with the
  same OS-backed credential encryption as `remote-control.json`; nothing is written when
  encryption is unavailable. **Delete All Data…** removes it with the rest of `v2`.
- Main owns the listener; window renderers are unchanged. No agent protocol field is added. Tool
  approvals still happen in Orvlet; a grant never raises a task's permission mode.

## Integration boundary

The module, router, store, tool bridge and Settings component are self-contained. Wiring into
the shared listener, the remote-control controller, Main IPC, preload and `IPlatformService` is
coordinator-owned and described exactly in
`docs/parity-workstreams/receipts/missing-night-20261107/row3060-repaired-wiring.patch`.

## Verification

- `tests/remote-mcp-oauth.row3060.test.ts` (disposable temp state, real loopback HTTPS listener with
  a test certificate, no external network): metadata; stateless registration and tampered client
  ids; redirect validation (custom scheme, non-loopback http, fragment, user info, inexact match);
  PKCE S256 required and verified; approval with a pairing code and with an `access:write` session;
  refusal without either, with a session lacking `access:write`, with a link pairing session;
  one-time request id (replay and two concurrent approvals → exactly one); single-use code (replay
  revokes the grant); concurrent token exchange → exactly one; refresh rotation and reuse
  detection; 30-day expiry → refresh and `/mcp` refused, re-approval works; tokens refused on a
  listener with another resource; revoke → immediate 401
  and an in-flight call aborted; escaping of a hostile client name on the approval page; sealed
  persistence without plaintext tokens, restart restoring grants, invalid file not overwritten.
- `packages/ui/test/remoteMcpEndpoint.row3060.test.tsx`: the URL is the route in use plus `/mcp`,
  Copy writes exactly it, no URL without a route in use, clients list and Revoke.
- Not covered here: a real MCP client (for example Claude Code or Cursor) against the packaged app,
  real Keychain sealing, and the listener wiring; these need the coordinator's integration and a
  real-app run.

## Review repairs: capacity, resource binding and Settings reachability

Before grant-capacity admission, the existing OAuth owner sweeps expired grants, aborts their calls and persists removal; expiry must permit fresh approval without an app restart. Token exchange validates both stored code/grant resource and the current listener resource before issuance. Refresh validates the stored grant resource before rotation; a different listener URL requires new approval, whether resource is omitted or explicitly supplied.

The production desktop platform forwards both approved-client listing and Revoke from preload. Settings includes an explicit Refresh action for approval performed in another browser; list reads await protected service startup only while the listener is running. Disabled startup does not load protected state. The list remains a projection of the existing owner, with loading/error feedback and stale replies fenced by port identity and request generation. Refresh and Revoke never introduce another grant store or approval path.

### Integration feedback and startup ordering

While the listener is running, Settings listing and revocation await the existing protected service startup. An unreadable grant store is reported as an error rather than an empty approved-client list. While the listener is off these operations never start protected storage. Revoke spends the grant only after startup settles; it retains the same owner and immediate cancellation semantics.
