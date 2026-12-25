# Using Orvlet from outside MCP clients

Orvlet offers two ways in, both on this computer or the network you chose:

- **stdio** (`orvlet mcp serve`): the client starts it; it talks to the running app through a private local socket
  (`specs/mcp-server-mode.md`). No sign-in is needed.
- **A URL with OAuth** (`specs/remote-mcp-oauth.md`): while **Allow remote control** is on, Settings → Remote control →
  **MCP endpoint** shows `https://<host>:<port>/mcp` with a **Copy** button. The first connection opens an approval page
  that names the client; you approve it with a fresh pairing code or from a paired browser. A client that cannot sign in
  with OAuth cannot use the URL and is told so (see "A client without OAuth" below).

1. Open Orvlet → Settings → MCP → turn on **Use Orvlet from other apps**. The page shows the exact command and bridge
   file for your install (**Copy** gives a JSON snippet). Replace `$ORVLET_CLI` and `$BRIDGE` below with those values.
2. Add it to your client. Orvlet never edits another app's configuration.

## Claude Code

```sh
claude mcp add orvlet --scope user \
  -e ELECTRON_RUN_AS_NODE=1 -e ORVLET_MCP_BRIDGE_FILE="$BRIDGE" \
  -- node "$ORVLET_CLI" mcp serve
claude mcp list        # orvlet: ... ✔ Connected (the app must be running with the switch on)
```

## Codex

```sh
codex mcp add orvlet --env ELECTRON_RUN_AS_NODE=1 --env ORVLET_MCP_BRIDGE_FILE="$BRIDGE" \
  -- node "$ORVLET_CLI" mcp serve
codex mcp list         # orvlet ... enabled
```

## Any other stdio client (JSON)

```json
{ "mcpServers": { "orvlet": { "command": "node", "args": ["<orvlet.cjs>", "mcp", "serve"],
  "env": { "ELECTRON_RUN_AS_NODE": "1", "ORVLET_MCP_BRIDGE_FILE": "<bridge.json>" } } } }
```

## Hosted MCP apps and other URL clients (OAuth)

Use the URL from Settings → Remote control → **MCP endpoint** (below, `$URL`, for example `https://192.168.1.20:8443/mcp`).
The certificate is the one Orvlet made for that address, so the client must trust it (`NODE_EXTRA_CA_CERTS` for Node
clients, `SSL_CERT_FILE` for Rust clients, or your system's certificate store).

### Claude Code (URL)

```sh
claude mcp add --transport http --scope user orvlet "$URL"
claude mcp list        # orvlet: ... ! Needs authentication   (until you sign in)
```

Sign in from inside Claude Code: type `/mcp`, choose **orvlet** and **Authenticate**. Your browser opens the Orvlet
approval page; approve it. `claude mcp list` then shows ✔ Connected.

### Codex (URL)

```sh
codex mcp add orvlet --url "$URL"
codex mcp login orvlet   # prints an address: open it, approve in Orvlet, "Successfully logged in"
codex mcp list           # orvlet ... enabled  OAuth
```

### Any hosted MCP app

Paste `$URL` as the server address and choose OAuth sign-in. The app registers itself (no secret is issued), sends you to
the approval page, and receives a token that you can revoke in Settings → Remote control → **Approved MCP clients**.

### A client without OAuth

A client that sends no OAuth token (or cannot sign in) gets `401` with this message and no access:

> This endpoint needs an OAuth sign-in, and this client did not present one, so it cannot connect. Use a client that
> supports MCP OAuth, or the stdio command `orvlet mcp serve` (see docs/outside-mcp-clients.md).

An expired or revoked token gets "This access token is not valid, has expired or was revoked. Sign in again with OAuth."

## What the client gets

Start a task (you confirm it in Orvlet), follow it, read what happened, list models. Approvals are answered in Orvlet,
never by the client. With the switch off or the app closed, tool calls fail with a plain message and nothing runs.

## Not available

A client that cannot reach the URL (another network, a firewall) or cannot complete a browser sign-in must use the stdio
recipes, which need neither.
