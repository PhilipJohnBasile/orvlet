# Internal transport proxies (`orvlet proxy`)

## Goal

Codex ships two small relays: `codex stdio-to-uds`, which lets a program that only speaks stdio
reach a server on a Unix domain socket, and `codex responses-api-proxy`, which holds an API key so
that the process using the Responses API never sees it. Orvlet provides the same two relays as CLI
commands. They are local tools: they load no agent runtime, provider, storage or settings, and
Orvlet never starts them on its own.

## `orvlet proxy stdio-to-uds <socket-path>`

- Connects to the Unix domain socket and relays bytes both ways: stdin → socket, socket → stdout.
  Bytes are relayed unchanged (no framing), so any protocol works, including MCP's newline-delimited
  JSON-RPC.
- When stdin ends, the socket is half-closed so the peer can still answer; when the peer closes the
  socket the command exits with 0.
- A socket that cannot be reached (missing, refused, not a socket) exits with 1 and "Could not use
  the socket <path>: <code>". Nothing is retried.
- Typical use: an MCP server configured as the stdio command `orvlet proxy stdio-to-uds
  /path/to/server.sock`.

## `orvlet proxy responses --upstream-url <url> [--port <n>] [--server-info <file>] [--http-shutdown]`

- **The key.** Read from stdin until end of input (at most 16 KiB, one line, surrounding whitespace
  removed). It is never taken from argv or the environment, so it does not appear in `ps` or in a
  child's environment, and it is never written to a file or log. An empty key exits with 1.
- **The upstream.** `--upstream-url` is required: Orvlet has no default provider. It must be an
  http or https URL without embedded credentials. It is the full endpoint URL (for example
  `https://api.example.com/v1/responses` or a local server's).
- **Listening.** Always `127.0.0.1`, on `--port` or a free port. With `--server-info <file>` the
  command writes `{"port":…,"pid":…}` (mode 0600, written to a temporary name and renamed) once it
  is listening, so a launcher can find the port.
- **Local clients only.** Every request (also `/shutdown`) must name this proxy in its `Host`
  header (`127.0.0.1`, `localhost` or `[::1]` with the listening port), and an `Origin` header, when
  sent, must be loopback. Anything else is answered with 403 before it is read: a web page that
  rebinds its own name to 127.0.0.1, or posts to the port from another site, cannot use the key.
- **Forwarding.** Only `POST /v1/responses` with no query string is forwarded; anything else is
  answered with 403 and never reaches the upstream. The client's `Authorization`, `Host`,
  proxy-authorization and hop-by-hop headers are dropped and `Authorization: Bearer <key>` is set.
  The upstream's status, headers (except hop-by-hop and encoding headers) and body are streamed
  back, so streamed responses work. Redirects are not followed. An upstream failure answers 502.
- **Stopping.** SIGINT/SIGTERM. With `--http-shutdown`, `GET /shutdown` also stops it (off by
  default, because any local process could call it).
- Any local process that can reach the port can use the key through the proxy; that is the point
  (the key is usable but not readable). Run it only while needed.

## Ownership

`apps/orvlet-cli/packages/cli/src/proxy-command.ts`, dispatched as a light command
(`isLightCommandInvocation`, `runLightCommand`). No other module owns proxy state. Shell completions
list `proxy`.

## Verification

`apps/orvlet-cli/packages/cli/test/proxy-command.test.ts` (through the real light-command
dispatcher):

- stdio-to-uds relays a JSON-RPC line to a real Unix domain socket server and prints its reply; a
  missing socket exits with 1 without retrying.
- responses refuses a foreign `Host` (DNS rebinding), another port in `Host` and a foreign `Origin`
  with 403 without reaching the upstream.
- responses forwards `POST /v1/responses` to a local fake upstream with the stdin key injected in
  place of the client's `Authorization`, relays status, headers and body, answers 403 to `GET`, a
  query string, another path and `/shutdown` (without `--http-shutdown`) without contacting the
  upstream, never prints the key, and refuses a missing upstream, a URL with credentials and an empty
  key; `--http-shutdown` stops it.
