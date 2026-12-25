# Optional MCP servers and MCP tool output limits

Two per-server MCP settings: an **optional** server never holds up the start of a task, and an
**output limit** caps how much of one tool's result reaches the model.

## Configuration

Both live in the server's entry, wherever MCP servers are configured (`mcp.servers` in
`~/.orvlet/cli/config.json` for the CLI, the desktop MCP settings file for tasks in the app, the
Orvlet Protocol `mcpServers` a client sends):

```json
{
  "type": "stdio",
  "command": "slow-index-server",
  "optional": true,
  "startupGraceMs": 3000,
  "maxOutputTokens": 8000,
  "toolMaxOutputTokens": { "search": 2000, "read_page": 20000 }
}
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `optional` | boolean | `false` | The task does not wait for this server beyond its grace period. |
| `startupGraceMs` | integer 0–60,000 | 3,000 | How long the first turn waits for an optional server. Ignored when `optional` is not `true`. |
| `maxOutputTokens` | integer 100–1,000,000 | none | Output limit for every tool of this server. |
| `toolMaxOutputTokens` | object, tool name → integer 100–1,000,000 | none | Per-tool limit; wins over `maxOutputTokens`. Keys are the server's own tool names (not `mcp__…`). At most 200 entries. |

Invalid values are configuration errors of that server entry, reported like other MCP settings
errors (the CLI config loader's diagnostics; the desktop drops an invalid field and keeps the
server, as it does for `timeoutMs`). The fields travel through the Orvlet Protocol DTO
(`orvletProtocolMcpServerSchema`) and `protocolMcpServersToRuntimeMcpConfig` unchanged.

Settings → MCP exposes optional startup, its grace in milliseconds, a server output limit and a
JSON map of per-tool limits. Form/JSON switching, editing an existing server and saving preserve
all four fields. Blank numeric fields use defaults; zero is valid only for startup grace. Invalid
new input blocks saving with an English error, including an invalid per-tool JSON map. Existing
valid transport, authentication and sandbox fields retain their normal owners and save path.

## Optional servers

- Ownership: the task's runtime owns MCP startup (`startMcpStartup`/`initializeMcp`); the MCP
  adapter (or the shared connection pool) owns connections. Nothing about connecting changes:
  every configured server is still connected with one `connectConfiguredServers` call and its own
  `timeoutMs`.
- Interactive desktop protocol sessions use [background startup](mcp-list-caching.md) for
  required and optional servers alike. The wait rules below apply to blocking sessions,
  including headless and automation tasks. Both paths use the same tool and approval gates.
- Without optional servers a blocking session waits for MCP startup before the first turn.
- With optional servers, the first turn waits until every **required** server has settled
  (connected, failed, needs authorization or timed out) and each optional server either settled
  or exhausted its own `startupGraceMs` since startup began, or until all servers settled,
  whichever comes first. A connected optional server's longer grace cannot extend the wait for
  another optional server with a shorter grace. It then registers connected tools and starts. An optional
  server still connecting is not an error and nothing is shown for it in the transcript.
- When the full startup settles later, newly connected tools pass the same allowlist,
  disallowlist, agent-profile and permission checks. The task switch filters the next model
  request and ToolSearch. The registry keeps an admitted tool while the task switch is off,
  so switching it back on needs no new handshake. A late server never changes a model request
  already sent. A server that fails later is
  reported by the existing MCP status (Settings → MCP, `/mcp`); its tools simply never appear.
- The late registration belongs to the runtime that started it (MCP startup runs once per
  runtime). A runtime that is closing registers nothing. Existing entries and tools from
  disabled or superseded server definitions are skipped.
- A blocking session waits for required servers, including authorization waits.
- Settling startup cancels its polling timer. Startup rejection is observed without an orphaned
  rejected promise. Late discovery never enables a task-disabled server or changes approval rules.

## Output limits

- Ownership: the adapter puts the resolved limit on each tool descriptor
  (`McpToolDescriptor.maxOutputTokens`, from `toolMaxOutputTokens[tool] ?? maxOutputTokens`);
  the core MCP tool entry applies it in its handler, after image normalization and before the
  result is serialized, persisted and shown.
- Tokens are estimated the way Orvlet estimates text elsewhere (`estimateTokens`, three characters
  per token for Latin text). The limit counts all model-visible text: text blocks, rendered embedded
  resources/resource links, structured-content labels/JSON, omitted-media labels, separators,
  error labels and the truncation marker. Image payloads retain their separate image size limits.
- When the result is over the limit, text blocks are kept in order up to the budget (the last one
  cut at the budget), later text blocks are dropped, `structuredContent` is dropped when it no
  longer fits, and one text block is appended:
  `[Output truncated by Orvlet: the output limit of <tool> is <N> tokens. About <M> tokens were removed.]`
  The result's `_meta["orvlet/outputTruncated"]` records `{ limitTokens, removedTokens }`, and
  the note is part of the result the tool row shows. Text converted from resource blocks remains
  literal text. A long tool label is shortened in the marker; if that marker would exceed the
  budget, the shorter `[Output truncated by Orvlet.]` is used. The marker cannot consume more
  than the configured budget.
- Because the truncated result is what the runtime stores, a resumed, forked or replayed session
  sends the model exactly the same text; changing the limit later affects only new calls.
- Results under the limit are unchanged. The existing result budget (bytes to the model, larger
  results persisted as artifacts) still applies after the limit.

## Verification

`apps/orvlet-cli/packages/bootstrap/test/mcp-optional-and-limits.test.ts` (a real app, a real
session store, a scripted loopback model that records the offered tools, and real stdio MCP
server fixtures configured in the user config file of an isolated home):

- an optional server whose `initialize` answer is 3 s late is missing from the first model
  request, the first turn finishes well before the server connects, and its tools are offered
  from a later request; a required server that is 1.5 s late still delays the first turn;
- a per-tool limit of 200 tokens truncates a 6,000-character, three-block result (the first block
  cut at the budget, later blocks and structured content dropped) with the marker, the
  server-wide limit leaves a small result unchanged, and the stored transcript holds the
  truncated result, including after closing the app and resuming its persisted session;
- the desktop settings conversion keeps valid fields and drops invalid ones, and the Orvlet
  Protocol DTO and `protocolMcpServersToRuntimeMcpConfig` carry them to the runtime.

Focused regression tests cover resource/link and structured-only output, Chinese text and Unicode
surrogate boundaries, error-prefix/marker accounting, settled optional servers with different
grace periods, startup rejection, all four settings transports, form/JSON edit round trips,
invalid input refusal and rendered controls. These are deterministic source and process-fixture
checks; they do not establish real Electron or live remote-server acceptance.
