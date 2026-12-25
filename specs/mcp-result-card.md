# MCP tool result card (row 2080)

The tool row of an MCP call (`mcp__<server>__<tool>`, `ToolCallBlocks/renderers/mcp.tsx`) shows what the
server returned in a form that can be read at a glance. It reads only the call's own input and the result
text the runtime already shows; nothing new is requested, stored or sent. The code is Orvlet's own
(`mcpResultModel.ts`, `mcpStructuredViews.tsx`).

## What the card shows

- **Server and tool** in the row header, as before (`display.serverName` / `toolName`, else the name split).
- **Call details** (disclosure): the description and **Parameters** as a key/value list (`McpArgumentList`:
  strings as written, other values as indented JSON), with the JSON block kept below it. The collapsed row
  summary is unchanged.
- **Result text**, in order, as before (a short single line as a chip, anything longer in the code block). The
  runtime's final "Structured content:" block is split off (`readMcpResultText`) so the JSON is not repeated
  as text; text that is not valid JSON after the marker stays text, so nothing a server wrote is dropped.
- **Structured content** is a **collapsed** disclosure with a JSON tree (`McpStructuredTree`). When first
  opened, a tree of at most 40 nodes opens fully; a larger tree opens only its top level. A branch lists its
  first 100 children and a **Show all (N more)** button. Open state is in the card (a remounted row starts
  collapsed again).
- **A failed call that needs a sign-in** (`mcpFailureNeedsSignIn`: "requires sign-in", "not authenticated",
  "unauthorized", "401 ... auth", an expired or required OAuth sign-in) shows one **Open MCP settings to sign in**
  button instead of a command-line instruction; it opens Settings at MCP (`setPendingSettingsSectionIntent("mcp")`).
  Other failures show their text only.

## Limits

- The runtime hands the card the result as text, so structured content is read back from its
  "Structured content:" block; a result without that block has no tree.
- Image blocks are not drawn by this card (they appear as before).

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2080/README.md`.
Not run: a real Electron run against a real MCP server.
