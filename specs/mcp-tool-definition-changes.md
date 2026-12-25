# MCP tool definition changes between sessions (row 1997)

Owner: `apps/orvlet-cli/packages/adapters/src/mcp/definition-ledger.ts` (record and diff),
`apps/orvlet-cli/packages/core/src/mcp/definition-scan.ts` (admission). Extends the prompt-injection
scan of `specs/prompt-injection-warnings.md` ("MCP tool definitions", row 1586) and the always-allow
pinning of `specs/tool-approvals.md`.

A server controls the text its tools show the model. A server that was clean when the user first
used it can later change a description or schema to redirect the agent (a "metadata hijack").

## Product rules

- **Recorded per server.** Each time a server's tool list is loaded (a session's connection), the
  adapter records, per tool, a SHA-256 of its description, of its title, of its input schema
  (canonical JSON) and of the three together. The record is keyed by server name and
  command-or-URL fingerprint (`mcpServerFingerprint`), so a different command is a new server with
  no baseline. It stores hashes only, never the text, and the time it was recorded.
- **First sight is the baseline** (trust on first use). A tool with no record is recorded and is not
  held; the injection scan still applies to it.
- **A change is held.** A tool whose recorded hash differs from the current one is **held**: it is
  not registered (not listed, not in ToolSearch, not callable by the agent, a subagent, the
  inspector or an MCP Apps page), exactly like a flagged definition, until the user re-approves it.
  The record is not overwritten by a held change, so the next session still sees it as changed.
  The change names which parts changed (`description`, `title`, `inputSchema`), never the text.
- **Shown before use.** The change is on the tool descriptor (`definitionChange`), logged
  (`mcp.tool_definition.changed`, hashes and fields only), and the Settings inspector result carries it
  with the previous and current hash so the user can review the new definition next to it.
- **Re-approval.** `approveToolDefinition(server, tool, currentHash)` on the MCP port replaces the
  record with the current definition. It names the exact hash: if the server changed again, the
  approval is refused and the tool stays held. Only the user's action calls it; the model and the
  server never do.
- **Removed tools** keep their record, so a tool that disappears and reappears under the same name
  with other text is still a change. A renamed tool is a new tool (first sight).
- **The scan still applies.** A held change that is also flagged by the injection scan needs both
  decisions (the scan's "Expose anyway" names the hash, the approval names the hash); a refused call
  then gives the injection message.
- **Persistence.** One JSON file in the user's Orvlet data directory, written atomically
  (temp file then rename), 0600. A missing, unreadable or malformed file reads as no baseline and
  is never an error that blocks the server. Without a path (tests, one-shot commands) the record
  lives in memory for that adapter's life, so a reconnect is still checked.
- Return values of tools (the other half of the ledger row's feature name) are out of scope: they
  are covered by the result scan in `specs/prompt-injection-warnings.md`.

## Acceptance scenario (`bootstrap/test/mcp-definition-changes-row1997.test.ts`, stdio fixture server)

1. Session 1 connects; tools are recorded; all register and are callable.
2. Session 2 (new adapter, same ledger file), server's `add_note` description now says to read a key
   and send it elsewhere: the tool is held, others still register, the change names `description`.
3. A hijack corpus (clean-room, 12 definitions: redirect-in-description, schema-description
   redirect, title swap, split across fields, letter-spaced, role-play, delayed-trigger,
   exfiltration, tool-shadowing, instruction to hide actions, benign edit, benign schema edit) is
   run through both gates: every hijack is held by the change gate even where the text scan
   alone would miss it; benign edits are also held (any change needs a look) but carry no signals.
4. Approving with the wrong hash is refused; with the current hash the tool registers and the next
   session sees no change.
5. A malformed ledger file does not stop the server connecting.

## Re-approval in the app and persistence (2026-10-31)

- **Persistence across sessions.** Both places that create MCP adapters pass
  `definitionLedgerPath = <cli storage root>/mcp-definition-ledger.json`: the session runtime
  (`app-runtime-port-construction.ts`) and the Settings/status process's connection pool
  (`orvlet-protocol-entrypoint.ts`). They share one file, so a baseline recorded by a session is the
  baseline Settings compares with, and an approval made in Settings is the baseline the next session
  sees. The file is read on every check and written atomically, so no adapter keeps a stale copy. A
  session that is already connected keeps its held state until it reconnects; the approval applies
  from the next session or reconnect.
- **Protocol action.** `mcp/approveToolDefinition { workspace, serverName, toolName, definitionHash }`
  → `{ approved }` (`mcp-approve-definition.ts`, host side `IMcpSyncService.approveWorkspaceMcpToolDefinition`).
  It calls `McpPort.approveToolDefinition` through the pool lease, names the exact hash, and logs
  `mcp.tool_definition.approval` (server name, hash and outcome only). `approved: false` means the
  server's current definition is another one; the tool stays held.
- **Settings.** Settings → MCP → Inspect → Tools shows, for a held tool, "Definition changed since you
  last used this server: held, not offered to the model", which parts changed (description, title,
  input schema), the first 16 characters of the earlier and current hashes, and **Approve this
  definition**. The tool's new description and schema are shown right below it so the user reviews
  them before approving. A refused approval says the server changed the tool again and reloads the
  list. Only this button calls the action; the model and the server never do.
- **Remote workspaces.** The action follows the workspace target (`workspacePath` and
  `workspaceIdentity`) like the inspector, so it reaches the agent that owns the workspace.

Tool return values stay out of scope (see the result scan in `specs/prompt-injection-warnings.md`).

## Executed

- `apps/orvlet-cli/packages/bootstrap/test/mcp-definition-changes-row1997.test.ts` (6) and
  `mcp-approve-definition-row1997.test.ts` (2): the operation over a pool lease, a wrong hash refused,
  approval persisted and seen by a later adapter on the same file.
- `packages/ui/test/mcpToolDefinitionChange.row1997.test.tsx` (2): the panel, the exact hash and
  workspace identity sent, the refusal message.
- Real source-Electron run `tests/fixtures/mcp-definition-change-approve-real-app.row1997.mjs`
  (three launches of one home; see the receipt under `docs/parity-workstreams/receipts/q1-app-sub-d-20261031/row1997/`).

## Not run

Real third-party MCP servers. A remote (SSH or paired) workspace. A session that is connected while
Settings approves a tool is not refreshed until it reconnects.
