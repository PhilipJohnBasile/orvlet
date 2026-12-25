# Extension allowlist

## Goal

A user (or whoever manages the Mac) can restrict which extensions and MCP servers may be installed
or started, by id or command pattern. When an item is blocked, Orvlet says so and why, at install
and wherever the item is listed. Reference: Goose's `GOOSE_ALLOWLIST` restricts extension commands;
Orvlet keeps the list local (no remote fetch) and applies it at install and at startup.

## File and ownership

`~/.orvlet/cli/extension-allowlist.json` on this Mac, defined with runtime validation in
`packages/shared/src/extension-allowlist.ts`:

```json
{ "version": 1, "enabled": true, "entries": [
  { "id": "mcp:github" },
  { "command": "npx -y @modelcontextprotocol/*" },
  { "id": "extension:user:*", "note": "my own extensions" }
] }
```

- The **local Host** is the only writer: `ISystemService.getExtensionAllowlist` /
  `setExtensionAllowlist` (`packages/services/src/system/extensionAllowlistSettings.ts`), atomic
  write, serialized. The Host, Main's local MCP writer and the agent read it
  (`@orvlet/shared/node` `readExtensionAllowlistPolicy`); nobody keeps a second copy.
- A missing file means "not restricted". An unreadable or invalid file **fails closed**: every
  extension and MCP server (except Orvlet's built-in servers) is blocked with the file's error as
  the reason, and Settings shows the error. Saving a new allowlist replaces an invalid file (the
  user sees the error and saves a whole policy on purpose).
- At most 200 entries; each pattern at most 1,024 characters; an entry needs an `id` or a
  `command` pattern.

## Matching

- Candidates: an MCP server is `id = mcp:<server name>` with `command` = its command and arguments
  joined by single spaces (stdio) or its URL (http/sse); an extension file is
  `id = extension:<extension id>` (`extension:user:foo`, `extension:project:bar`,
  `extension:plugin:<plugin id>:<name>`, `specs/extensions.md`) with `command` = its entry file path.
- Patterns match the whole value, case-sensitively; `*` matches any run of characters (including
  none and `/`), `?` exactly one character, everything else literally.
- An entry matches when every pattern it has matches. With `enabled: true` an item is allowed only
  when at least one entry matches; with `enabled: false` everything is allowed.
- Orvlet's built-in MCP servers (`node_repl`, `apple_data`, `computer-use`) are exempt: the
  allowlist governs what users add, not Orvlet's own tools. Bundled plugins' servers are not
  exempt.
- Blocked reason (shown verbatim): "Blocked by the extension allowlist: no entry allows this MCP
  server (mcp:<name>, <command>)." (or "extension").

## Enforcement

At install:

- Main's local MCP writer and the Host's `IMcpSyncService.saveMcpToUserDirectory` refuse an
  `upsert` the allowlist blocks (`assertMcpServerInstallAllowed`). This covers Settings → MCP → New
  server and import, `orvlet://extension/install` links (`specs/orvlet-links.md`) and MCP bundles
  (whose install writes through the Host writer).
- MCP bundle inspection lists the allowlist refusal as a blocker, so the bundle dialog shows why
  before Install.
- The link sheet evaluates the same decision and disables Add server with the reason.

At startup:

- The Host drops blocked servers from the MCP servers it hands to an agent (session create/resume
  and the status list, `resolveMcpServers`), logging name and reason.
- The agent drops blocked servers from every MCP source it assembles (user, project, plugin,
  inherited and the servers passed by the desktop) before connecting anything: runtime creation
  (`createOrvletApp`) and the `mcp/list` status probe, so a blocked server is never started even to
  list its tools.
- The agent marks an extension that would load but is blocked with status `blocked` and the reason
  (`blockedReason`); it is not loaded.

A running task keeps what it started with; changes apply to tasks started afterwards.

## Interface

Settings → MCP → **Extension allowlist**: the switch "Only allow listed extensions and MCP servers",
the entries (id pattern, command pattern, remove), Add entry, Save allowlist, the file path, and the
file's error when it is invalid. Settings → MCP shows "Blocked by allowlist" with the reason on each
blocked server; Settings → Extensions shows the status "Blocked by the extension allowlist" and the
reason.

## Remote workspaces

The file is read on the machine that runs the agent. A remote host has its own file; the desktop's
allowlist still filters the servers the desktop hands to any agent.

## Verification

`tests/extension-allowlist.test.ts`: parsing and fail-closed policies, glob matching, candidates,
built-in exemption, the Host settings access, the install check of both MCP writers (the Host's
`saveMcpToUserDirectory` and Main's local writer) and the Host startup filter; `apps/orvlet-cli/packages/bootstrap/test/extension-allowlist-startup.test.ts`:
the agent's MCP filter and the `blocked` extension status. The bundle-inspection blocker has no
dedicated test.
