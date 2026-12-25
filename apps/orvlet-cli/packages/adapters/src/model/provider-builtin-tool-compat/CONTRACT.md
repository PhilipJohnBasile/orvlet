# provider-builtin-tool-compat

Normalizes Anthropic-compatible assistant streams and non-streaming JSON responses when an endpoint
executes built-in tools server-side (such as `analyze_image` or `webReader`) inside a single
assistant message.

## Invariants

- Only `server_tool_use` blocks whose `name` is outside the AI SDK's built-in allowlist are
  rewritten to `mcp_tool_use` (`server_name: "orvlet-provider-builtin"`). Native `web_search`,
  `web_fetch`, `code_execution`, etc. pass through untouched.
- Upstream `mcp_tool_use` blocks pass through unchanged except that a missing `server_name` is
  patched with `PROVIDER_BUILTIN_TOOL_SERVER_NAME`.
- Pairing is scoped per message by tool-call ID and shared across legacy (`server_tool_use` + bare
  `tool_result`) and native (`mcp_tool_use` + `mcp_tool_result`) formats.
- Paired bare `tool_result` blocks rewrite to `mcp_tool_result`; unpaired bare `tool_result` blocks
  fall through to `anthropic-stream-compat.ts` to be dropped. Unpaired `mcp_tool_result` blocks are
  dropped across start, delta, and stop frames so the AI SDK never crashes on missing call lookup.
- Duplicate markdown renderings (`**🌐` call headers, legacy `**` result blocks, and new-format
  `**Output:**` + `**<toolName>_result_summary:**` summaries) are stripped only after structural
  confirmation; unconfirmed buffered frames are always flushed intact.
- Pure protocol transformation with no I/O; called only at the Anthropic fetch boundary.
