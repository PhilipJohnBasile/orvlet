# Always-loaded MCP tools (row 1678)

When tool search is active (`specs/provider-neutral-models.md`, "Tool search"), connected MCP tools
are deferred behind ToolSearch. A tool can be marked **always loaded** so it is offered with its full
schema from the first request of a task, without a search, while the other tools stay deferred.

## Who marks a tool

- **The user**, per tool, in Settings → MCP → a server's **Inspect** dialog → Tools: the **Always
  load** switch. It is stored on the server entry as `alwaysLoadTools`, a map from the server's own
  tool name to `true` (always load) or `false` (never always load, even when the server asks), at
  most 200 entries. The setting is local: it lives in the same MCP configuration file as the
  server, is never sent anywhere and applies to that server's entry only.
- **The server**, per tool, with the tool metadata flag `_meta.alwaysLoad: true` in its `tools/list`
  result. Only the boolean `true` counts. The user's `false` wins over the flag.

The adapter resolves both into the tool descriptor's `alwaysLoad` (never set by the server
directly) and the registry entry's metadata.

## Budget

Always-loaded tools are bounded so they cannot silently take the context: their schemas (estimated
like the rest of the prompt) may use at most **8,000 tokens or 5 % of the step model's context
window, whichever is smaller**. Tools are admitted in the fixed tool order until the next one would
exceed the budget; the rest stay deferred (still searchable). The runtime logs one warning per task
naming the tools left deferred. The Inspect dialog shows each tool's estimated schema size, the
total of the tools marked always loaded and a warning when that total exceeds 8,000 tokens ("Only
the first tools within the budget are loaded; the others stay deferred.").

## Request shape

- When tool search is inactive nothing changes: every tool is sent as before.
- When it is active, the request is: built-in tools, ToolSearch (its index still lists every
  deferrable tool), the always-loaded tools within the budget, then the tools loaded by search in
  load order. A tool both always loaded and found by search appears once.
- On a model with native deferred activation (`deferredToolActivation`), always-loaded tools are
  declared without `deferLoading` and never become tool-addition history entries.
- The set is fixed for a task's configuration, so the request prefix stays cache-stable.
- Always-loaded tools are offered tools for the "Only offered tools run" gate like any other; tool
  approvals, the MCP sandbox and output limits apply unchanged.

## Verification

- `tests/mcp-always-loaded-tools-row1678.test.ts`: planning with always-loaded tools, the budget,
  the user override against the server flag, the native deferred path and the shared config
  reader.
- `apps/orvlet-cli/packages/bootstrap/test/mcp-always-load-row1678.test.ts`: a real stdio MCP server
  with 40 tools, one flagged by `_meta.alwaysLoad` and one by the user's config, with tool search on:
  both appear in the first model request, the others stay deferred, and a user `false` keeps the
  flagged one deferred.
- `packages/ui/test/mcpAlwaysLoad.row1678.test.tsx`: the Inspect dialog switch writes
  `alwaysLoadTools`, and the budget warning appears.
- Real app: `tests/fixtures/v508-missing-rows-ui.mjs` (isolated Electron run): Inspect shows the
  user's and the server's always-loaded tools on, the budget summary, and a switch saves
  `alwaysLoadTools`.
