# Sandboxed MCP servers and plugin hooks

## Goal

Third-party MCP servers and plugin hooks are programs someone else wrote that run on the user's Mac.
Orvlet can confine them with the same OS sandbox as the agent's shell commands
(`specs/command-sandbox.md`): a stdio MCP server gets its own sandbox setting with per-server folder
and network grants, and a plugin's hooks run in the project's command sandbox. This is Orvlet's
local analogue of running agent tools under enforced sandbox profiles; it uses Seatbelt
(`sandbox-exec`) on macOS and bubblewrap on Linux remote hosts, not Apple's App Sandbox
entitlements, which cannot be applied to arbitrary child programs.

## Stdio MCP servers

- A stdio server entry may carry `sandbox` (`packages/shared/src/mcp-sandbox.ts`):

  ```json
  { "command": "npx", "args": ["-y", "some-mcp-server"],
    "sandbox": { "mode": "read-only", "network": "off", "writableFolders": ["/Users/me/notes"] } }
  ```

  - `mode`: `read-only` (writes only to temporary folders) or `workspace-write` (also the project
    folder, its Git directories and the tool caches, exactly as for Bash).
  - `network`: `off` (default; no sockets at all, including loopback and Unix sockets) or `on`. The
    allowlist proxy is not offered to MCP servers.
  - `writableFolders`: up to 16 absolute folders the server may also write, in either mode (the
    per-server grants). In Read only, a folder inside the project stays protected.
  - Absent `sandbox`: on macOS, third-party stdio MCP servers still run under Orvlet's deny-only
    Seatbelt private-state guard (`buildPrivateStateSeatbeltProfile`, plus the workspace's `denyRead`
    rules when configured, resolved by workspace identity `workspaceIdentity?.trim() || workspacePath`,
    and offline network rules while Work offline is active), blocking access to `~/.orvlet`
    credentials, sandbox settings, terminal-host tokens/sockets (`$TMPDIR/orvlet-th-*`), kept
    provider-host and agent-keeper records/sockets (`run/provider-hosts`, `$TMPDIR/orvlet-provider-*`,
    `v2/run/agent-keepers`, `$TMPDIR/orvlet-agent-*`), plugin route tokens (`v2/run/plugin-routes`),
    Apple Foundation Models bridge state files (`foundation-models-bridge-*.json`), sensitive
    desktop `userData`/`sessionData` browser cookies and storage (`Cookies*`, `Network/`,
    `Partitions/`, `Local Storage/`, `Session Storage/`, `IndexedDB/`, `chrome-for-orvlet/`),
    denied project files, and shell startup files while keeping normal tool operation working.
    Orvlet's built-in servers (`node_repl`, `apple_data`, `computer-use`) are exempt from the
    default private-state wrapper so TCC/AppleEvents work uninterrupted, and a user who explicitly
    opts the project or global settings out of `privateStateGuard` in `~/.orvlet/cli/command-sandbox.json`
    disables the private-state rules (configured `denyRead` rules still apply on macOS, and
    `buildPrivateStateSeatbeltProfile` still blocks terminal-host and provider-host sockets/tokens
    whenever the profile wraps the process). An
    invalid `sandbox` never means "no sandbox": the desktop leaves such a server out of the session,
    and the CLI's config schema rejects the entry (a config diagnostic).
  - With an explicit `sandbox`: workspace `denyRead` rules also apply on macOS alongside the
    stricter mode/network profile and Orvlet's private-state rules.
- Settings → MCP → server form (stdio): **Command sandbox** (Off / Read only / Workspace write),
  **Allow network**, **Writable folders** (one absolute path per line). The JSON editor keeps the
  field. The value travels in the MCP settings file, the session protocol
  (`orvletProtocolMcpServerSchema`, stdio variant) and the agent's config schema.
- Enforcement: `McpAdapter.createTransport` (`apps/orvlet-cli/packages/adapters/src/mcp/stdio-sandbox.ts`)
  wraps the server command with `prepareSandboxedSpawn` (explicit sandbox) or
  `privateStateGuardedLaunch` (default-on macOS guard), so the server and every process it starts
  are confined. The project folder is the connection's working directory. The shell environment
  policy (`specs/shell-environment-policy.md`) scrubs ambient secret-looking variables and Orvlet's
  internal bridge/token pointers (including `ORVLET_FOUNDATION_MODELS_STATE_FILE`) from its
  inherited environment while preserving `PATH`, `HOME`, `LANG`, toolchain variables, and explicit
  per-server `env` entries.
- **Non-macOS fallback and macOS fail-closed.**
  - On non-macOS systems (such as Linux), the default-on macOS Seatbelt wrapper does not apply;
    unsandboxed stdio servers run directly with shell-environment-policy env scrubbing still
    enforced. Servers with an explicit `sandbox` use bubblewrap on Linux and fail closed when
    unavailable.
  - On macOS, both explicit sandboxes and the default-on private-state/`denyRead` guard **fail
    closed** when `sandbox-exec` is unavailable: explicit sandboxes refuse with "This MCP server is
    set to run in the command sandbox, which this system cannot enforce, so it was not started.";
    the default-on guard refuses with "The private-state guard is required on this Mac but
    sandbox-exec is not available; MCP server was not run." (or "Deny-read rules need sandbox-exec,
    which is not available on this Mac; MCP server was not run." when only `denyRead` applies).
    Nothing is silently retried unconfined.
- Log `mcp.server.sandboxed` with the server name, mode, network and the number of folders (never
  the paths).

## Administrator requirements

`specs/managed-policy.md`: a server's mode and network are clamped to the allowed ones. When
`allowedSandboxModes` does not include `full-access`, a server without `sandbox` runs in the least
permissive allowed mode and network. Orvlet's built-in servers (`node_repl`, `apple_data`,
`computer-use`) are exempt from that default, as for the allowlist.

## Plugin hooks

- A hook that comes from a plugin (`HookConfig.plugin` is set) runs in the project's command
  sandbox whenever that sandbox is enforced (Read only or Workspace write, on a system that can
  enforce it): the same mode and project folders, network `on` stays on and `allowlist` counts as
  off, plus the plugin's own data folder (`${ORVLET_PLUGIN_DATA}`) writable.
- The user's own hooks and the project's reviewed hooks are unchanged: they are the user's code.
- Where the project runs without a sandbox (the default Full access), plugin hooks run as before.
- Owner: `createConfiguredHookCallback` (`apps/orvlet-cli/packages/core/src/hooks/configured-runner-callback.ts`),
  with the task's project scope from the runtime.

## Not covered

Plugin MCP servers declared in a plugin's `.mcp.json` run as the plugin declares them (a plugin may
declare `sandbox` itself; absent `sandbox`, they still receive the default-on macOS guard and env
scrubbing); HTTP and SSE servers are remote and not processes on this Mac. The Node REPL (Browser
Use) and external agents are not changed by this feature; language servers follow the same
default-on macOS Seatbelt guard and env-scrubbing policy in `specs/lsp.md`.

## Verification

- `apps/orvlet-cli/packages/adapters/test/sandbox/mcp-stdio-sandbox.test.ts` (real `sandbox-exec`,
  a real stdio MCP server through the MCP adapter, plus unit tests for `prepareMcpStdioSpawn`): a
  Read only server writes its granted folder and gets `EPERM` for an ungranted one and `denyRead`
  files; network off refuses a local TCP connection and network on allows it; a server without
  `sandbox` runs under the default-on macOS private-state + `denyRead` guard (ordinary writes still
  work, Orvlet private state and `denyRead` files return `EPERM`, ambient secrets are scrubbed
  while explicit server `env` is preserved); `privateStateGuard` opt-out disables private-state
  rules while keeping `denyRead`; non-macOS falls back cleanly without Seatbelt; missing
  `sandbox-exec` on macOS fails closed; requirements that exclude Full access confine a server that
  has no sandbox.
- `apps/orvlet-cli/packages/bootstrap/test/plugin-hook-sandbox.test.ts` (real `sandbox-exec`): in a
  Workspace write project a plugin hook cannot write outside the project but can write the project
  and its data folder; a user hook still writes outside.
