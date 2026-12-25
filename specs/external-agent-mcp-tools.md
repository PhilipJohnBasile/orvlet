# Orvlet MCP tools for external ACP agents (row 3100)

## Scope

An external ACP agent can be offered Orvlet's own MCP tools. The switch is per agent, off by
default, and stored with the other external-agent configuration. It is not the app-wide "Use Orvlet
from other apps" switch: that one decides whether the bridge listens; this one decides whether a
given agent receives a scoped MCP server in `session/new`.

## Setting

- `external-agents.json` (`~/.orvlet/cli/external-agents.json`) may carry a top-level
  `mcpTools` map: `{ "version": 1, "agents": [...], "mcpTools": { "<agent-id>": ["<tool>", ...] } }`.
- An absent or empty entry is off. The Settings → Coding agents card shows the switch and the
  selected tools; "Use read-only tools" selects `list_workspaces`, `list_tasks`, `get_task`,
  `read_transcript`, `list_models`, `get_usage` and `read_project`. Write tools, including
  `start_task` and the project tools, stay opt-in.
- An unknown tool name is refused; an unreadable file offers no tools and is never overwritten
  silently. Removing the last tool deletes the agent's entry.

## The server passed to `session/new`

When the switch is on, the agent's ACP connection receives exactly one stdio server:

```
name: "orvlet"
command: the Orvlet CLI executable
args: [...entry, "mcp", "serve", "--tools", "<csv>", "--label", "<agent title>", "--bridge-file", "<path>"]
env: [ORVLET_MCP_BRIDGE_FILE=<path>, (ELECTRON_RUN_AS_NODE=1 for the packaged Electron runtime)]
```

- `--tools` filters both `tools/list` and `tools/call`; a tool outside the list is not offered and
  calling it is refused by name.
- `--label` makes every bridge call carry the agent's title, so Orvlet's confirmation sheets and
  logs name the agent rather than "another app".
- The MCP server uses the same local bridge as every MCP client. `start_task` still asks the user
  in Orvlet; project writes still carry `viaAgent` and ask; read tools read only. The agent never
  gets a credential or the bridge token.

## Lifecycle

The server is passed to `session/new` and to `session/load`, and the same list is used for
`session/fork`. It is the ACP agent's child process: when the agent process closes (session close,
Stop, app quit), its stdin closes and `orvlet mcp serve` exits. Orvlet does not keep a second copy
or a global MCP server for the agent.

## Compatibility

An agent that ignores `mcpServers` keeps working unchanged; the field is part of the ACP session
request. With the setting off, the request carries `mcpServers: []` exactly as before.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/external-agent-mcp-server.row3100.test.ts`: the setting,
  the labelled server, the Electron environment and the off case.
- `packages/services/test/externalAgents.test.ts`: the Host service saves and clears the selection in
  `external-agents.json`, refuses unknown tools and does not overwrite an unreadable file.
- `apps/orvlet-cli/packages/cli/test/mcp-serve.test.ts`: `--tools` filters `tools/list` and
  `tools/call`; `--label` is the bridge client name.
- `apps/orvlet-cli/packages/adapters/test/external-agent-mcp-bridge.row3100.test.ts`: a real ACP
  session over stdio starts the real `orvlet mcp serve`, sees only the two selected tools, calls
  `list_workspaces` through a real Unix-socket bridge with the agent label, and the binding reads
  the setting from `external-agents.json`; off passes `mcpServers: []`.
- `apps/orvlet-cli/packages/adapters/test/external-agent-mcp-bridge.opencode.row3100.test.ts`: the
  installed OpenCode ACP agent accepts the scoped server, starts it at `session/new`, and the
  server exits when the agent closes.
- `packages/ui/test/codingAgentMcp.row3100.test.tsx`: the card is off by default, offers the
  read-only set, sends exact selections and can turn itself off.
