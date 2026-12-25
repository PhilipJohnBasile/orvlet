# Fix a failed MCP server with the agent (row 1677)

When an MCP server fails to start, its row in Settings → MCP offers **Fix with agent** next to the
failure message. It opens a **new task** whose composer is prefilled with a diagnosis request; the
user reviews and sends it. Nothing is sent, installed, changed or retried automatically.

## What the prefilled task contains

- The server name, its transport and its scope (user or project).
- For a stdio server, the command and arguments; for an HTTP or SSE server, the URL without its
  query string, fragment or user information. Environment variables and headers are listed by
  **name only**, never by value.
- The failure message and the last part of the server's own error output (`stderrTail`, below),
  both passed through `redactSecretText` (`@orvlet/shared`) after the adapter's own stderr
  sanitizing, and each cut to at most 2,000 characters.
- The configuration file the entry lives in (the server's own file, else the Orvlet MCP file of its
  scope: `~/.orvlet/cli/config.json` or `<project>/.orvlet/config.json`).
- A closing instruction: find the cause, explain it, and ask before installing anything or
  changing the configuration.

The agent then works in that task under the normal permission mode and tool approvals: an install
command or a configuration edit asks like any other.

## Error output

`McpServerStatus` gains `stderrTail?: string`: for a stdio server whose connection fails, the last
2,000 characters of its stderr from this attempt, already sanitized by the adapter
(`sanitizeMcpStdioStderr`). It travels on the strict status snapshot (`mcp/list`) and is shown only
in the prefilled task, not in the row.

## Where it appears

- Only on rows whose status is a failure (`error` in the list) and only when the Settings page can
  open a task (the app's new-task action is available).
- Restart and reload stay as they were (`specs/mcp-presets.md`); Fix with agent does not reconnect.

## Verification

- `packages/ui/test/mcpFixWithAgent.row1677.test.tsx`: the prompt builder (redaction of a token in
  args, stderr and URL, env and header names without values, config path) and the row button that
  asks for a new task with the prompt unsent.
- `apps/orvlet-cli/packages/adapters/test/mcp-stderr-tail-row1677.test.ts`: a stdio server that
  prints a secret to stderr and exits reports a sanitized `stderrTail`; a missing binary reports
  its spawn error.
- Real app: `tests/fixtures/v508-missing-rows-ui.mjs` (isolated Electron run): a server
  with a missing binary shows Fix with agent and the new task's composer holds the command and the
  redacted error without sending.
