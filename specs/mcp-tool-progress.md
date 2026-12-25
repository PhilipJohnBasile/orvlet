# MCP tool progress

## Problem

An MCP tool call has an idle timeout: the server's `timeoutMs` (30 seconds by default). The adapter
asked the SDK to reset that timeout when the server reports progress (`resetTimeoutOnProgress`), but
it registered no progress handler. The SDK (`@modelcontextprotocol/client` 2.0.0, and
`@modelcontextprotocol/sdk` 1.29.0 the same way) only puts `_meta.progressToken` on a request when
an `onprogress` handler is registered. Without a token a server cannot report progress, so the reset
never happened and every long tool hit its timeout. The core tool executor also enforced the same
`timeoutMs` as a fixed limit, so even a reset in the adapter could not keep a call alive.

## Behavior

- Every `tools/call` the adapter sends carries a `progressToken`. Each `notifications/progress` the
  server sends for it resets the idle timeout (`timeoutMs`).
- A call also has a hard total limit, `maxTotalTimeoutMs`, that progress never extends. It defaults to
  `MCP_TOOL_MAX_TOTAL_TIMEOUT_MS` (10 minutes) and is never shorter than the call's `timeoutMs`. When
  it passes, the SDK fails the call with a request timeout and the adapter cancels the request, as it
  does for the idle timeout. There is no retry.
- The core MCP tool handler passes `timeoutMs` (idle) and `maxTotalTimeoutMs` (hard) to the adapter.
  The tool executor's own limit for an MCP tool is the hard limit plus a 5 second cleanup grace, so
  the adapter's timeout, which names the server and tool, wins.
- A call without progress behaves as before: it times out after `timeoutMs`.
- `McpCallToolOptions.onProgress` receives each report as `{ progress, total?, message? }`. Reports
  are data from the server: the adapter passes only finite numbers and a string message; anything
  else is dropped.

## Showing progress

- The core MCP tool handler turns reports into `tool_call_progress` session events with an
  `mcpProgress` payload (`progress`, optional `total`, optional `message`). Reports are throttled to
  one event per 250 ms; the first report that reaches `total` is always sent (later ones are
  throttled, so a server cannot flood with completing reports). The message is trimmed and cut to 200
  UTF-16 code units without splitting a surrogate pair, matching `mcpToolProgressSchema`. These events are transient (`TRANSIENT_SESSION_EVENT_TYPES`) like Bash progress.
- The Orvlet Protocol v4 projection validates the payload with `mcpToolProgressSchema` and sets
  `mcpProgress` on the running tool call row. It ignores an invalid payload, a row that is not
  running, and rows of other tools than MCP tools (rows whose display is `mcp_tool`). The field is
  removed when the row settles (result, error, stop), together with `outputPreview`.
- The MCP tool row shows the progress next to the tool name while it runs: `40%` when `total` is
  known (rounded down, at most 100%), otherwise the raw `progress` count, followed by the message
  when there is one.

## Out of scope

- The elicitation prompt's countdown still uses the idle deadline from when the call started; a
  progress report does not move it (`specs/mcp-elicitation.md`).
- `timeoutMs` and `maxTotalTimeoutMs` are not separately configurable per server in Settings; the
  server's **Timeout** sets the idle timeout.

## Verification

- `apps/orvlet-cli/packages/adapters/test/mcp-tool-progress.test.ts` runs a local stdio fixture
  server: a call that reports progress outlives its idle timeout and delivers the reports; a call
  that reports progress forever fails at the hard limit; a call without progress still times out.
- `apps/orvlet-cli/packages/core/test/mcp-tool-progress-events.test.ts` checks the handler's options,
  the executor limit and the throttled, validated events.
- `apps/orvlet-cli/packages/bootstrap/test/mcp-tool-progress-projection.test.ts` checks the row
  projection and cleanup.
- `packages/ui/test/mcpToolProgress.test.tsx` checks the label on the row.
