# Local MCP server discovery (Bonjour / DNS-SD)

Settings → MCP → **Add from** → **Find on this network** lists MCP servers that announce themselves with
Bonjour (mDNS/DNS-SD) on this Mac or the local network. Discovery only lists: it never connects
to, trusts, saves or starts a discovered server. The user picks one, reviews a prefilled new-server
form, and presses Save like for any server they add by hand.

## What is browsed

- Service types `_mcp._tcp` (streamable HTTP, the default) and `_mcp-sse._tcp` (legacy SSE) in
  the `local.` domain. There is no registered IANA type for MCP; these names are Orvlet's
  convention and are documented here so a server author can announce with, for example,
  `dns-sd -R "My tools" _mcp._tcp local. 8931 path=/mcp`.
- TXT keys that are read: `path` (URL path, default `/mcp` for `_mcp._tcp` and `/sse` for
  `_mcp-sse._tcp`; must start with `/`, at most 512 characters), `scheme` (`http` or `https`,
  default `http`), `name` (a display name, at most 100 characters). Every other key is shown as
  data and ignored. TXT values are untrusted text: they are length-limited, control characters are
  removed, and nothing in them is run, opened or fetched.

## Ownership

- **Main** runs discovery (`packages/desktop/src/main/mcpDiscovery/`), because Main owns native
  processes. It uses the system `dns-sd` tool (`/usr/bin/dns-sd`, part of macOS) as a child
  process with an argument array (no shell): `dns-sd -B <type> local.` to browse, then
  `dns-sd -L <instance> <type> local.` for each instance to resolve its host, port and TXT record.
  No dependency is added and no socket is opened by Orvlet itself.
- **Renderer** (`packages/ui/src/settings/McpDiscoveryDialog.tsx`) asks through
  `IPlatformService.browseLocalMcpServers` (IPC `orvlet:mcp-discovery-browse`, behind the IPC
  sender gate) and shows the result. Picking a server opens the existing new-server form with a
  draft (the same path as an MCP Registry pick, `McpRegistryPick`); the MCP configuration files are
  written only by that form's Save.
- The shared schemas and the `dns-sd` output parser are in `@orvlet/shared/mcp-bonjour`
  (`packages/shared/src/mcp-bonjour.ts`). Main validates its own result with them before returning
  it and the preload validates it again.

## Behavior

- **Only on request.** Nothing browses in the background, at startup, or when the MCP page opens.
  Each **Search** click runs one bounded browse. There is no retry.
- **Bounds.** A browse lasts 3 seconds per service type (both types in parallel); each resolve lasts
  at most 2 seconds, at most 4 at a time, at most 32 instances in total (more are reported as
  "more servers were found than are shown"). Every child process is killed (SIGTERM, then
  SIGKILL after 1 s) when its time is up, when the browse finishes, and when Main quits. At most
  one browse runs at a time; a second request while one runs gets the running browse's result.
- **Result.** `{ servers: [{ id, instance, serviceType, displayName, host, port, scheme, path, url,
  transport: "http" | "sse", local, txt }], truncated, unresolved, error? }`. `local` is true only
  when an address the host name resolves to (`dns.lookup`, all addresses) is a loopback address or
  one of this Mac's own interface addresses (`os.networkInterfaces()`); the announced name alone
  never makes an entry "this Mac", because any device can announce any host name. `unresolved` counts instances that
  did not resolve in time. Duplicate announcements (the same instance on several interfaces) are
  shown once.
- **Failure.** `dns-sd` missing or not executable: `error: "Bonjour discovery is not available on
  this Mac (dns-sd was not found)."`, no servers. A browse that finds nothing returns an empty list,
  which the dialog shows as "No MCP servers announce themselves on this network." (distinct from an
  error).
- **What the dialog shows.** For each server the URL and `host:port` are the prominent line; the
  announced name follows, marked "name from the announcement, not verified", because any device on
  the network can announce any name.
- **Setting one up.** **Set up…** closes the dialog and opens the new-server form prefilled with the
  name (the instance name made into a valid server name), the type (`http` or `sse`) and the URL.
  The form notes "Found on this network with Bonjour. Orvlet has not connected to it. Check that you
  trust this server before you save it." No header, token or environment value is prefilled; a
  server that needs authentication is set up by the user in the form. Saving follows the normal MCP
  rules (project MCP servers still need their approval, `specs/tool-approvals.md`).
- **Remote settings.** The button is hidden when the MCP page edits a remote host's configuration
  (`isRemoteSyncContext`): discovery runs on this Mac, and a server found here may not be reachable
  from the remote host.
- **Privacy.** The browse sends standard mDNS queries on the local network, which is what Bonjour
  does; it sends no data about the user. Nothing is logged except counts and durations.

## Verification

- `tests/mcp-bonjour-discovery.test.ts`: the parser against recorded `dns-sd -B` and `-L` output
  (escaped instance names, TXT with spaces, add and remove lines); the browser against a fake
  `dns-sd` executable (a script on disk, run as a real child process) that announces two servers, one
  that never resolves and one that hangs: bounded time, the processes are killed, duplicates are
  merged, the draft the dialog opens, and the "not available" error when the tool is missing.
- `packages/ui/test/mcpDiscoveryDialog.test.tsx`: the dialog lists servers, shows the empty and
  error states, and **Set up…** yields a draft with no credential fields.
- Not run in tests: the real `/usr/bin/dns-sd` against real network announcements (it may show the
  macOS Local Network permission prompt for Orvlet the first time).
