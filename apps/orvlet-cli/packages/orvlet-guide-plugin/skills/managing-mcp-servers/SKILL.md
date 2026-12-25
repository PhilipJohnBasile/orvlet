---
name: managing-mcp-servers
description: "Add, change, or remove MCP servers with the `orvlet mcp` commands, choosing the right scope and file, pinning versions, keeping secrets out of project files, and naming the steps only the user can do."
when_to_use: "When the user asks to add, change, remove, list, or sign in to an MCP server."
---

# Managing MCP servers

Adapted for Orvlet from ThinkRail's `managing-mcp-servers` skill (Apache-2.0).

Change MCP configuration with the `orvlet mcp` commands so the file the app and the agent
runtime read stays valid. Read before you write: `orvlet mcp list` shows what is configured in
both scopes, and `orvlet mcp get <name>` shows one server's entry.

## Scopes and files

- **User scope** (default for personal tools) writes `~/.orvlet/cli/config.json`; it applies in
  every project.
- **Project scope** (`--scope project`) writes `.orvlet/config.json` in the current folder.
  The folder must be trusted in Orvlet first; if it is not, the command fails and tells you so —
  trusting the folder is a user step (below). A project file is shareable: it will be read by
  anyone who clones the repository.
- `.agents/mcp.json` in the same scope is only a read fallback: the app reads it when the
  `.orvlet` file of that scope has no servers, and the CLI never writes it. A server that
  exists only there cannot be removed with `orvlet mcp remove`; edit that file directly if the
  user asks, and say which file you changed.
- Server names use letters, digits, `-` and `_`, at most 64 characters.

## Add

Exactly one of a URL or a command:

- Hosted (HTTP/SSE): `orvlet mcp add <name> --url <https://…>` (add `--transport sse` only when
  the server needs it; `--header "Name: value"` for URL servers).
- Local (stdio): `orvlet mcp add <name> -- <command> [args...]` (with `--env KEY=VALUE` for
  command servers only). Put `--scope project` (or `--scope user`) before the `--`, and pin the
  fetched package in the command:
  `orvlet mcp add everything --scope project -- npx -y @modelcontextprotocol/server-everything@1.2.3`.
  There is no `--version` flag: the version belongs in the command after `--`.
- Adding a name that already exists fails. To change a server, remove it and add it again:
  `orvlet mcp remove <name>` then the new `add`. There is no partial edit command.
- Pin the version of anything fetched at launch, so the server cannot change under the user:
  `npx -y some-package@1.2.3`, `uvx some-package==1.2.3`, a full image tag for containers,
  never `@latest`.

## Secrets

Config files hold literal values; there is no `${VAR}` expansion in MCP entries. Keep secrets
out of them as far as the server allows:

- For hosted servers that support OAuth, add the URL without credentials and let sign-in sort
  out access (below). Tokens and client secrets then stay in Orvlet's credential store, not in
  the config file.
- Never put a secret value in a **project**-scope entry: that file is meant to be shared. If a
  secret has to be an `--env` or `--header` value, use user scope, and tell the user the value
  will be stored in `~/.orvlet/cli/config.json` in plain text. Ask the user where the value
  comes from; do not invent or echo it back.
- If a file is not valid JSON, the CLI refuses to overwrite it. Do not repair it silently: show
  the user and agree on the fix first.

## Steps only the user can do

Name these plainly instead of trying to work around them:

- **Trust the folder** before a project-scope write: the user opens the folder in Orvlet and
  chooses Trust.
- **Sign in**: `orvlet mcp login <name>` signs in to an HTTP/SSE server (browser by default,
  `--no-browser` when there is none; `--client-id` plus `--client-secret-stdin` only for
  pre-registered clients). The user completes the sign-in in their browser; you cannot consent
  for them. `orvlet mcp logout <name>` removes the sign-in records.

## Verify

After any change, run `orvlet mcp list` (and `orvlet mcp get <name>` for the entry you wrote)
and show the result. Say which file changed and which scope it is in. If the server still needs
sign-in or folder trust, end by naming that step for the user.
