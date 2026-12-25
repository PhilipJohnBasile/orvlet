# MCP stateless profile (row 1963)

Orvlet's MCP client (`@modelcontextprotocol/client`, owned by `apps/orvlet-cli/packages/adapters`,
`src/mcp/adapter-connection.ts` and `adapter-values.ts`) speaks both MCP wire eras. The stateful era
(`initialize` handshake, optional `Mcp-Session-Id`) is the fallback; the stateless era
(`2026-07-28`) is used whenever the server supports it.

## Product rules

- **Selection.** `McpServerConfig.protocolVersion` chooses the mode (`resolveVersionNegotiationMode`):
  absent means `auto`; `"2026-07-28"` pins the stateless era; `"legacy"` skips the probe. The
  deprecated SSE transport is always legacy.
- **Stateless era.** The client sends no `initialize` and no `notifications/initialized`, and never
  sends `Mcp-Session-Id`. Every request carries its own context in `params._meta`:
  `io.modelcontextprotocol/protocolVersion`, `io.modelcontextprotocol/clientCapabilities` and
  `io.modelcontextprotocol/clientInfo`. Capabilities and server identity come from one optional
  `server/discover` request, sent once per connection.
- **`auto`.** `server/discover` is the probe. A server that answers it with a modern result is used
  statelessly. A server that answers "method not found" (or a malformed 200) gets the legacy
  `initialize` handshake on the same connection. The probe is bounded by
  `MAX_MCP_VERSION_PROBE_TIMEOUT_MS` (5 s) and half the startup budget.
- **`pin`.** A pinned server that cannot answer `server/discover` fails with
  `failureKind: "protocol_negotiation_failed"`; there is no silent fallback.
- **Status.** `McpServerStatus.protocolEra` reports the negotiated era (`modern` or `legacy`), and
  the `mcp.server.connected` log records era, version and the configured mode.
- **Unchanged.** Tool approvals, pool owner/lease routing, tool filters and the response cache work
  the same in both eras: the era lives inside the connection's `Client`.

State ownership: the SDK `Client` owns negotiation and the per-request envelope; the adapter owns
the mode choice and the status.

## Acceptance scenario

Loopback fixture servers (HTTP and stdio) record every request.

1. Modern fixture, `auto`: the recorded methods are `server/discover`, `tools/list`, `tools/call`;
   no `initialize`; no `Mcp-Session-Id` request header; every request has `_meta` with the protocol
   version and client capabilities; status reports `protocolEra: "modern"`.
2. The same over stdio.
3. Legacy fixture (answers `server/discover` with method-not-found and issues a session id),
   `auto`: the client falls back to `initialize`, echoes `Mcp-Session-Id`, and reports `legacy`.
4. Legacy fixture, `protocolVersion: "2026-07-28"`: connection fails with
   `protocol_negotiation_failed`, and no `initialize` request reaches the server.

## Reference-server proof (2026-11-10)

An independently implemented server proves the client without any hand-written wire fixture: the official
`@modelcontextprotocol/server` 2.4.0 `createMcpHandler` serves a real `add` tool over loopback HTTP (127.0.0.1,
no external network). `apps/orvlet-cli/packages/cli/test/mcp-stateless-reference-server.row1963.test.ts` connects
Orvlet's `createMcpAdapter` in `auto` mode and records the wire: `server/discover` once, then `tools/list` and
`tools/call`, no `initialize`, no `Mcp-Session-Id`, `_meta` protocol version and client capabilities on every
request, the tool result `42` returned, and status `protocolEra: "modern"`. Control: the same adapter pinned to
`legacy` against the same server sends `initialize` and no `server/discover`. A third-party server on the public
internet is not required by policy: the reference implementation of the protocol is the third party.

## SDK 2.4.0 & full MCP 2.x conformance (2026-12-02)

- **SDK baseline (`2.4.0`).** All Orvlet MCP packages (`@orvlet/services`, `@orvlet/adapters`,
  `@orvlet/cli`, `@orvlet/node-repl-host`) use `@modelcontextprotocol/{core,client,server}@2.4.0`,
  incorporating upstream fixes for CVE-2026-104850 (OAuth credential issuer binding),
  CVE-2026-111770 (stateless cross-client response isolation), CVE-2026-111768 (`maxToolInputElements`
  input-size DoS guard), and CVE-2026-111771 (bearer resource audience validation).
- **Server-side MCP `2026-07-28` parity.** Every Orvlet MCP server (`orvlet mcp serve`,
  `node-repl-host`, remote HTTPS `/mcp`, and Game Studio `mcpStdioServer.ts`) speaks MCP
  `2026-07-28` (stateless `server/discover`, `resultType: "complete"`, `ttlMs` + `cacheScope: "private"`
  list cache hints, `-32022` `UnsupportedProtocolVersionError` with `supportedVersions` on unknown
  protocol versions, and `maxToolInputElements = 10_000` argument-element DoS caps on `tools/call`)
  while preserving backward compatibility with legacy `initialize` clients.
- **Extensions.** Client capabilities advertise `io.modelcontextprotocol/ui`,
  `io.modelcontextprotocol/tasks`, and `io.modelcontextprotocol/skills` (`specs/mcp-skills-extension.md`).
