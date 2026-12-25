# MCP tool allow and deny lists, startup and tool-call timeouts

Ledger rows 1790 and 1795 (extends row 952). Per-server settings in the server's entry, wherever MCP
servers are configured (`mcp.servers` in `~/.orvlet/cli/config.json`, the desktop MCP settings file,
the Orvlet Protocol `mcpServers`).

| Field | Type | Meaning |
| --- | --- | --- |
| `enabledTools` | string[], at most 500 | Allow list of the server's own tool names. Only these tools are exposed to the model. An empty list exposes none. Absent: no allow list. |
| `disabledTools` | string[], at most 500 | Deny list. These tools are never exposed. The deny list wins over `enabledTools`. |
| `startupTimeoutMs` | integer 100–3,600,000 | Budget for connecting and listing tools. Replaces `timeoutMs` for startup. |
| `toolTimeoutMs` | integer 100–3,600,000 | Budget for one tool call. Replaces `timeoutMs` for calls. |

The CLI config also accepts the Codex spellings `enabled_tools`, `disabled_tools`,
`startup_timeout_sec` and `tool_timeout_sec` (seconds, converted to milliseconds); the camelCase
field wins when both are written. Invalid values are configuration errors of that entry in the CLI
loader; the desktop drops an invalid field and keeps the server, as it does for `timeoutMs`.

## Behavior

- The MCP adapter owns the filter. After `tools/list` it keeps only exposed tools (by the server's
  own tool name, not `mcp__…`), so a hidden tool is in no tool list, never deferred, never searched
  and never offered to the model. A call to a hidden tool (an MCP Apps page, the inspector or a
  stale model request) is refused: `MCP tool <server>/<tool> is not exposed: the server's
  enabledTools/disabledTools settings hide it`.
- The server's status carries `hiddenToolCount` (listed by the server but hidden by these lists).
  `/mcp` shows it: `docs: connected via stdio; 2 tools, 3 hidden by enabledTools/disabledTools`.
- Startup: when connecting or listing tools exceeds the startup budget the server becomes `failed`
  and the error names the server: `MCP server <name> startup timed out after <N>ms
  (startupTimeoutMs)` (or `… tool listing timed out …`). The turn does not hang; optional servers
  keep their existing grace behavior (`specs/mcp-optional-servers-and-output-limits.md`).
- Tool call: when a call exceeds the budget it fails with `MCP tool <server>/<tool> timed out after
  <N>ms` (progress reports still extend the idle timeout up to the hard limit,
  `specs/mcp-tool-progress.md`). A cancelled call keeps its own abort error.
- Settings → MCP has the two lists (one name per line) and the two timeout fields; form/JSON
  switching and saving preserve them.

## Verification

- `apps/orvlet-cli/packages/adapters/test/mcp-tool-filters-and-timeouts.test.ts` (a real stdio
  server and the real adapter): allow list, deny list, hidden call refused, status count, a hung
  tool call and a hung `initialize` end with errors naming the server, Codex-style config names.
- `apps/orvlet-cli/packages/cli/test/mcp-command-hidden-tools.test.ts` (`/mcp` output).
- `packages/ui/test/mcpToolFilters.row1790.test.ts` (Settings form round trip and shared schema).
