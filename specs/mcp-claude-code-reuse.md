# Reuse MCP servers already configured for Claude Code (row 2597)

Settings → MCP Servers shows a **Found in Claude Code** section listing the MCP servers that the
terminal Claude Code already has configured, in every workspace, each with an enable switch.

## Discovery (read only)

- Main reads `$HOME/.claude.json` (top-level `mcpServers`) and `$HOME/.claude/settings.json`
  (`mcpServers`, if present). `HOME` comes from the environment, like the Orvlet user MCP config, so
  tests use a disposable HOME. Orvlet never writes, creates, locks or renames any Claude Code file.
- An unreadable or malformed file, or a non-object entry, is skipped; it is never an error dialog.
  When both files name the same server, `~/.claude.json` wins.
- Per-project `projects[...].mcpServers` entries are not read: the row is about servers available in
  every workspace.

## What the renderer sees

`IPlatformService.listClaudeCodeMcpServers()` (IPC `orvlet:claude-code-mcp-list`) returns, per server:
`name`, `transport` (`stdio`, `http` or `sse`), a one-line `summary` (the command and its argument
count, or the URL without query or credentials) and `enabled` (a server with that name exists in the
Orvlet user MCP config with the same command/URL). Environment values, headers and arguments are
never sent to the renderer or logged.

## The switch

`IPlatformService.setClaudeCodeMcpServerEnabled({ name, enabled })` (IPC `orvlet:claude-code-mcp-set-enabled`):

- on: Main re-reads the Claude Code file, takes that server's config and calls
  `saveCliMcpToUserDirectory` with `action: "upsert"`, so the install allowlist
  (`assertMcpServerInstallAllowed`) applies. A blocked server stays off and the error is shown.
- off: Main deletes that name from the Orvlet user config (`action: "delete"`), only when the stored
  entry is the one copied from Claude Code; a same-named server the user wrote by hand is left alone.
- Every server is off by default. Nothing is copied, started or connected until the user turns the
  switch on, so another tool's commands never run silently.

## Ownership

Main owns the files (`packages/desktop/src/main/mcpUserDirectory/claudeCode.ts`). The renderer
(`ClaudeCodeMcpSection.tsx`) uses `IPlatformService` only and refreshes the Orvlet server list after a switch.
The section is hidden when nothing is found or the platform lacks the operation.
