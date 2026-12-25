# Orvlet Engine API keys (named keys and agent keys)

Other programs on this Mac use the Orvlet Engine with **API keys**: revocable, scoped keys that
Main issues and the engine checks by hash. The engine's internal per-process token
(`specs/orvlet-engine.md`) is never given to another program, and LAN devices keep their own key
(`specs/orvlet-engine-lan-sharing.md`).

There are two kinds of key and one mechanism:

| Kind | Format | Issued by | Scopes | Store |
| --- | --- | --- | --- | --- |
| Named key | `orvlet-key-<16 hex id>-<64 hex>` | the user, Settings → Model library → Engine → API keys | `inference`, `models:read`, `mcp` and/or `media` (both with a bound project, `specs/engine-api-mcp-tools.md`, `specs/local-video-endpoint.md`), optional expiry | `{home}/.orvlet/v2/engine-api-keys.json`, hashes only |
| Agent key | `orvlet-agent-<64 hex>` | Main, one per launched agent (`specs/agent-launchers.md`, "The Orvlet Engine (agent keys)") | `inference` and `models:read` | `{home}/.orvlet/v2/engine-agent-keys.json`, sealed |

Both are checked by the same engine key table and served by the same **key gateway** listener.

## Named keys (Main)

- `packages/desktop/src/main/orvletEngineApiKeys.ts` owns the file
  `{ version: 1, keys: [{ id, name, prefix, sha256, scopes, createdAt, expiresAt?, lastUsedAt? }], port: { fixed: boolean, port } }`,
  written atomically with mode 0600 in a 0700 folder, at most 64 keys.
- **Create** (name 1–64 characters; scopes a non-empty subset of `inference`, `models:read`; an
  optional expiry of 1 to 365 days) makes 256 random bits and a random 16-hex id, and stores only the
  SHA-256 of the whole key plus a display prefix (`orvlet-key-<id>`). The plain key is returned
  **once**, to the Create dialog. It is never stored, logged or shown again, so a lost key is
  replaced rather than recovered. OS encryption is not needed, because nothing reusable is stored.
- **Revoke** removes the record and updates the engine at once. Requests already streaming with that
  key are cut off (below).
- **Expiry**: an expired key is dropped from the table Main sends, and the engine also refuses it
  after `expiresAt`. The list shows it as expired until the user removes it.
- **Last used**: the engine sends `event keyUsed {id}` at most once a minute per key. Main records
  `lastUsedAt` for named keys, with at most one write per key per minute.
- **Fixed port** (off by default): the key gateway listens on this loopback port (1024–65535). Main
  saves a new port only after the engine accepted it, or when no engine is running (the port is then
  tried at the next start, where a busy port is refused and shown); a refused port is not saved (the
  previous setting stays) and Settings shows the refusal. A new key is likewise sent before it is
  saved. When saving fails after the engine accepted a change, the engine is put back to the saved
  set at once. When the port is busy at an engine start the gateway
  does **not** start and Settings shows why ("Port <n> is in use by
  another program…"): another program on this Mac can take a fixed port before Orvlet does (port
  squatting) and would then receive the keys clients send to it, so Orvlet never moves to another
  port silently, and clients should only be pointed at a fixed port the user checked. Without a
  fixed port the kernel picks one each start.
- The table goes to the engine after every engine start (including a reattach: the supervisor's
  `onRunning`) and after every change. The engine does not persist it. None of these actions starts
  the engine; keys created while it is stopped are sent when it next starts.
- Host ↔ Main operations: `apiKeys` (the view), `apiKeysCreate {apiKeyCreate: {name, scopes,
  expiresInDays?}}` (the view and `createdApiKey`, the only answer that carries a key),
  `apiKeysRevoke {apiKeyId}`, `apiKeysSetPort {apiKeysPort: {fixed, port}}`
  (`@orvlet/shared/orvlet-engine-api-keys`). The view lists id, name, prefix, scopes, dates and
  whether a key expired: never a key or a hash.

## Engine (Swift)

### Control messages

| Method | Params | Result |
| --- | --- | --- |
| `apiKeysSet` | `{ apiKeys: { keys: [{ id, sha256, scopes, expiresAt? }], port? } }` | status |
| `agentKeysSet` | `{ agentKeys: { keys: [{ id, sha256 }] } }` | status |
| `apiKeysStatus`, `agentKeysStatus` | none | status |

- `apiKeysSet` replaces the named keys. `agentKeysSet` replaces the agent keys. Each leaves the
  other kind untouched, so the two Main stores never overwrite each other.
- Validation fails with `invalid_input` and changes nothing:
  - Named ids must match `^uk_[0-9a-f]{16}$` and agent ids `^ak_[0-9a-f]{16}$`.
  - `sha256` must be 64 lowercase hex characters.
  - No duplicate ids.
  - At most 64 named and 32 agent keys.
  - Scopes must be a non-empty subset of `inference`, `models:read`, `mcp`, `media` (`mcp` grants no
    route; it lets a request ask for MCP tools, `specs/engine-api-mcp-tools.md`; `media` grants the
    `/v1/videos` routes, made by the bound project's media jobs, `specs/local-video-endpoint.md`,
    "Engine port"). Agent keys never have `mcp` or `media`.
  - `expiresAt` is in seconds since 1970. `port` is 1024–65535 or absent (kernel-chosen).
- Status: `{ supported: true, gateway: { port, requestedPort?, fallback } | null, keys: <agent count>, apiKeys: <named count> }`. The engine omits `gateway` while it is stopped; Main reads an absent `gateway` as `null` (a status after the last key was removed is otherwise valid).
  `keys` keeps the agent-launcher contract.
- The gateway runs while at least one key of either kind is set. It stops when both sets are empty,
  on `shutdown`, and when the engine exits. A change of the requested port restarts the listener,
  which drops that gateway's open connections. When the new port cannot be used (the listener does
  not start), only the port change is refused: the key changes still apply to the running listener
  (a removed key stops working at once and its connections are closed), the listener stays on its
  port, and the call answers the refusal. A key is never brought back by a refused change.
- The table holds `{id, sha256, scopes, expiresAt}` only, in memory. The engine never learns a raw
  key and never logs one.

### The key gateway

The gateway is the LAN gateway's request handling, in key mode:

- It binds `127.0.0.1` only: the fixed port (refusing to start when it is busy), else a
  kernel-chosen one. Never a LAN address, and no Bonjour.
- Browser defenses: the `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (DNS
  rebinding), and any `Origin` or `Sec-Fetch-Site` header is refused (403), which also covers a
  browser's no-cors requests: browsers send `Sec-Fetch-Site` with every request to a loopback
  address. A `Sec-Fetch-Mode` header alone is accepted, because Node.js's built-in `fetch` (and so
  every Node client built on it, such as the OpenAI JavaScript SDK) sends `Sec-Fetch-Mode: cors` on
  every request without `Sec-Fetch-Site` or `Origin`; refusing it locked those local programs out
  (found by the row 673 live comparison, 2026-10-06). `Sec-Fetch-Mode` together with
  `Sec-Fetch-Site` is still refused.
- A request without any key is 401 but does not count toward the failed-key lockout (only a key that
  is wrong does). Keys are checked before the lockout: a valid key is always accepted, so knowing a
  key's public id does not let anyone lock it out; the lockout only answers wrong keys with 429 (and
  the seconds actually left in `Retry-After`). Wrong keys lock out that key's bucket (a named key's id, or a short
  hash of any other key text, never the key itself), not the address: every local program is 127.0.0.1, so one program
  guessing keys must not lock every local client out. The request rate is charged after the `Host`
  and fetch-metadata checks, so refused browser requests do not use it up.
- The gateway secret comes from the system's secure random generator; if that fails the engine
  makes none (and logs `apikeys.no_secret`), and no forwarded key id is ever trusted (MCP tools are
  refused) rather than using a weak secret.
- Key-set changes (`apiKeysSet`, `agentKeysSet`) are applied one at a time, so two changes at once
  cannot leave a listener running that nothing owns.
- Limits for the key gateway: 16 connections per client address (every local program is
  127.0.0.1), 32 in all, of which at most 8 may be requests asking for MCP tools.
- Checks, in the LAN gateway's order:
  - per-client limits → 429 with `Retry-After`;
  - malformed → 400; chunked body → 411;
  - any `Origin` → 403;
  - missing, unknown or expired key → 401 (unknown keys count toward the failed-key lockout,
    `LANLimits`);
  - a route outside the key's scopes → 403;
  - body over 8 MiB → 413.
- A key is recognized by prefix and length (`orvlet-key-` + 16 + `-` + 64, or `orvlet-agent-` + 64),
  then by SHA-256. The hash is compared against every stored hash in constant time. `Authorization: Bearer`
  and `x-api-key`, if both are present, must be equal.
- Routes:
  - `models:read`: `GET /v1/models`.
  - `inference`: `POST /v1/chat/completions`, `/v1/messages`, `/v1/embeddings`, `/v1/responses`,
    `/v1/completions`, `/api/v1/chat` (LM Studio; MCP integrations need the `mcp` scope too); and
    (row 1499, 2026-10-25) `GET`/`DELETE /v1/responses/{id}`, `GET /v1/responses/{id}/input_items` and
    `POST /v1/responses/{id}/cancel`, which reach only the background responses that same key created
    (any other id is 404; specs/openai-responses-hosted-tools.md, "Polling through the key gateway").
  - A trailing `/` is allowed. Every other engine route is 403: management, monitor, metrics,
    decisions, audio and Ollama.
- Requests are forwarded to the loopback API with the internal token and `X-Orvlet-Model-Load: never`.
  A key never loads, replaces or unloads a model. A request naming a model that is not loaded gets 404.
  Responses and raw completions honor the header too.
- Revoking or expiring a key closes the connections that key authenticated. Closing the upstream
  connection cancels the generation, as a client hang-up does.
- Limits are `LANLimits`: 4 connections per client, 120 requests a minute with bursts of 30, lockout
  after 10 failed keys in 10 minutes, 16 connections in all. Every client here is 127.0.0.1, so the
  limits apply to all local callers together.
- Log entries: `apikeys.started {port, fallback}`, `apikeys.request {keyId, kind, method, route,
  status, durationMs}`, `apikeys.refused {status, reason}`, `apikeys.stopped {reason}`. Never keys,
  headers or bodies.
- Responses (`/v1/responses`, its WebSocket mode and `/v1/responses/compact`) honor
  `X-Orvlet-Model-Load: never` like chat and raw completions do; before this change a forwarded
  Responses request could load a model.
- Keys only work while the engine runs. The engine still starts on demand
  (`specs/orvlet-engine.md`), so other programs get "connection refused" until something starts it.

## Settings

Settings → Model library → Engine → **API keys** (`EngineApiKeysCard`, below Share on the local
network):
- **Create key**: name, scopes, expiry. The new key is shown once with **Copy**, and a note that it
  will not be shown again.
- The list shows name, prefix, scopes, created, last used, expiry and **Revoke**, which asks for
  confirmation.
- **Fixed port**: a switch and a port field. The gateway address in use is shown when the engine runs.
- The endpoint to copy is `http://127.0.0.1:<gateway port>/v1`.

## Unification with the agent-launcher keys (row 470)

`specs/agent-launchers.md` describes agent keys and a separate engine listener. That listener is
this key gateway, with these differences:
- The log names are `apikeys.*`, and each entry names `kind: "agent"`.
- `POST /v1/completions` is also allowed. It is the same kind of inference as the chat routes.
- The status adds `apiKeys` and `gateway.fallback`.

Agent keys stay sealed in their own store, because Main must be able to hand them to an agent again.
Named keys are hash-only, because the user copies them once. Both reach the engine only as hashes.

## Tests

- `ApiKeyGatewayTests.swift` (engine):
  - validation of both control messages;
  - one set leaves the other kind in place;
  - status;
  - no, wrong, LAN or internal-token key → 401;
  - named `models:read`-only key → 403 on chat, 200 on models;
  - agent and named keys reach the engine;
  - `Origin` → 403;
  - management routes → 403;
  - expired key → 401;
  - a revoked key's next request → 401, and its open stream is cut off;
  - both sets empty → connection refused;
  - fixed port used, and fallback when busy;
  - bound to 127.0.0.1 (`getsockname`);
  - `keyUsed` throttled;
  - no raw key in the log.
- `tests/orvlet-engine-api-keys.test.ts` (Main):
  - store permissions 0600/0700;
  - hash only, the key returned once;
  - format and scopes;
  - expiry filtering;
  - revoke pushes a new table;
  - `lastUsedAt` write throttle;
  - fixed-port settings;
  - a corrupt file refused, not reset.
- Model test with `ORVLET_ENGINE_TEST_MODEL_HOME`: a streamed chat through the gateway with a named
  key, using Qwen3-0.6B.
