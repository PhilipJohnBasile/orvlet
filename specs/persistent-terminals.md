# Terminals that keep running after quit

## Goal

With **Keep terminals running after quit** on (Settings → Terminal, off by default), the integrated
terminal's shells keep running when a window closes or Orvlet quits, and the next window that opens
the same local project reattaches to them with their scrollback. A long build, a dev server or an
SSH session survives a restart of the app. With the setting off nothing changes: shells are owned
by the window's Local Host and end with it (`specs/process-lifecycle.md`).

This is an explicit, opt-in exception to "no child process outlives its owner". It is bounded
(idle exit, session cap), private to the user (0700 folder, 0600 socket and token) and can be
ended at any time from Settings.

## Scope

- The **integrated terminal** (bottom panel and side-pane terminals) of **local** workspaces, plus
  the Orvlet CLI TUI for a task the user explicitly handed off from the task pane. Remote (SSH,
  Docker) workspaces keep their terminals on the remote host exactly as before.
- This does not keep arbitrary agent processes alive: Bash tool commands, background shells,
  `TerminalStart` sessions (`specs/interactive-terminals.md`), MCP/LSP servers and environment dev
  servers keep their parent-death watchdog. Explicit task handoffs and coding-agent panes with
  Keep coding agents running enabled may use the detached host; ordinary agent processes retain
  their existing lifetime.

## Ownership

```
Local Host (one per window)
  terminalService ── setting off ──▶ node-pty in the Local Host (unchanged)
                  └─ setting on  ──▶ terminal host client ── Unix socket ──▶ terminal host
terminal host (one per user and Orvlet data folder, detached)
  node-pty sessions (shell per tab), scrollback ring per session
```

- The **terminal host** (`packages/services/src/terminal/terminalHost/terminalHostServer.ts`,
  bundled as `out/host/terminalHost.js`) is a plain Node process (`process.execPath` with
  `ELECTRON_RUN_AS_NODE=1`). It owns the shells' pseudo-terminals and their scrollback. It holds no
  task/session runtime or credentials. It keeps workspace grouping and, for a handed-off TUI, the
  non-secret `{ taskId, handoffId }` needed to distinguish that PTY from ordinary shells. The
  session-driver token is never retained in session metadata.
- The **Local Host's terminal service** decides per new terminal whether it runs locally (setting
  off) or in the terminal host (setting on), and is the only client of the host. The renderer
  talks only to the terminal service, through the existing `ITerminalService` RPC; it never sees
  the socket or the token.
- Main is not involved. The Local Host already owns integrated terminal processes; the terminal
  host is its delegate, started detached on purpose.

## Folder, socket and token

- Folder: `<os.tmpdir()>/orvlet-th-<uid>-<hash>` where `<hash>` is the first 12 hex digits of the
  SHA-256 of the Orvlet data folder, so an isolated profile (`ORVLET_DESKTOP_HOME_DIR`) never
  reaches the user's normal terminal host. macOS's `os.tmpdir()` is already a per-user folder; the
  path stays under the 104-byte Unix socket limit.
- The folder is created with mode 0700. Before use, the host and the client check that it is a
  directory (not a symlink or Windows junction):
  - On macOS and Linux (POSIX), it must be owned by the current uid with no group or other
    permission bits (`(mode & 0o077) === 0`); otherwise they refuse ("The terminal host folder is not
    private") and terminals fall back to the Local Host.
  - On Windows (`win32`), POSIX mode bits are synthetic and user folders can inherit broad ACLs.
    `@orvlet/shared/windows-acl` hardens the directory with `icacls /inheritance:r` granting Full
    Control solely to the current user SID, `S-1-5-18` (SYSTEM), and `S-1-5-32-544`
    (Administrators), and `icacls /setowner` to the current user SID (an elevated process creates
    folders owned by `BUILTIN\Administrators`, whose audit would otherwise always fail), then verifies via `powershell.exe -NoProfile -NonInteractive -EncodedCommand`
    (with `PSModulePath` cleared and the path passed in `ORVLET_ACL_PATH`) that the owner matches
    the current SID, `AreAccessRulesProtected` is true, and every `Allow` ACE belongs strictly to
    those three SIDs. Any error or foreign SID fails closed. `whoami.exe`, `icacls.exe` and
    `powershell.exe` run by absolute path from the Windows system folder
    (`%SystemRoot%\System32`, `…\WindowsPowerShell\v1.0\powershell.exe`; `SystemRoot` must be an
    absolute drive path, otherwise `C:\Windows`), never through `PATH`: a Git for Windows or MSYS
    `whoami` earlier on `PATH` (a common developer setup) or a planted binary must not answer the
    SID or ACL query. Verification: `packages/services/test/windowsAclAndPipeHmac.test.ts`
    (a copied system binary named `whoami.exe` placed first on `PATH` does not change the result).
- On POSIX, `host.sock` (the listening Unix socket, chmod 0600 right after `listen`), `token` (32
  random bytes, hex, mode 0600, written with `wx` before the socket is created), `host.pid` and
  `host.log` (host diagnostics only, 0600, at most 1 MiB, never shell output). On Windows, the host
  listens on a fresh random local named pipe (`\\.\pipe\orvlet-th-<32-hex>`) recorded in `<dir>\pipe`
  inside the hardened folder alongside `token`, `host.pid` and `host.log` (no `chmod` or `rm` on the
  pipe path).
- **Command sandbox.** The folder lies in a temporary folder that sandboxed agent commands may
  write, and anyone holding the token can start an unsandboxed shell. The macOS command sandbox
  profile therefore denies every read, write and Unix-socket connection to any
  `orvlet-th-<uid>-<hash>` folder, after all its allow rules (`TERMINAL_HOST_DENY_RULES` in
  `packages/shared/src/command-sandbox-spawn/seatbelt-profile.ts`, `specs/command-sandbox.md`), in
  every mode and network setting. The Linux (bubblewrap) sandbox mounts an empty folder over every
  existing terminal host folder when the command starts (`findBubblewrapHostFolders`); a folder
  created after that is not covered. Unsandboxed (Full access) commands run as the user and can
  reach it like any other file of the user.
- On POSIX Unix sockets, every connection must send `{"t":"hello","v":<protocol version>,"token":…}`
  first, within 2 s; the token is compared in constant time. On Windows named pipes (or when
  `authMode: "hmac"` is active), mutual HMAC-SHA256 challenge-response protects the token against
  pipe-squatting: the server emits `{"t":"challenge","nonce":"<64-hex>"}` upon accept and rejects
  plaintext `token`; the client sends `{"t":"hello","v":<protocol version>,"clientNonce":"<64-hex>","proof":"<HMAC-SHA256(token, 'orvlet-th-v3:client:' + nonce + ':' + clientNonce)>"}` without
  ever sending the raw token; the server verifies `proof` in constant time and includes
  `serverProof` (`HMAC-SHA256(token, 'orvlet-th-v3:server:' + nonce + ':' + clientNonce)`) in `ready`
  or `incompatible`, which the client verifies in constant time before accepting the connection.
  A wrong token/proof or anything else closes the connection without a reply. The token never leaves
  the folder: the client reads it from the file each time it connects. The current protocol version
  is 3 (see "Version handshake"; version 3 added program sessions for coding agents, `specs/herd.md`).
  Optional `ready` capabilities advertise detached task-handoff support.

## Protocol

Newline-delimited JSON over the socket, one message per line, at most 4 MiB per line (a longer line
closes the connection). Requests carry `rid`; the reply echoes it or is `{"t":"error","rid",
"message"}`.

| Request                                                                                                                                   | Reply / effect                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hello`                                                                                                                                   | `ready` with the host's pid, limits and protocol version `v`; `incompatible` for a valid token and another version (see "Version handshake").                                                                                                                                      |
| `terminate`                                                                                                                               | `terminating`, then the host ends every session and exits. Accepted on an authenticated connection and after `incompatible`.                                                                                                                                                       |
| `create { workspaceKey, cwd, cols, rows, shell, env, args?, label?, agentId? }`                                                           | `created { id, pid }`. The session is attached to this connection. With `args` (v3) it is a program session: `shell` is the program's file, run with those arguments (at most 256), and it counts toward the agent cap (16) instead of the shell cap (16). Refused beyond its cap. |
| Capability `detached-handoff-create`: `createHandoff { workspaceKey, cwd, cols, rows, shell, args, env, handoff: { taskId, handoffId } }` | Starts a Host-prepared task TUI with validated arguments and counts toward the shell cap. Metadata contains identifiers only, never lease tokens.                                                                                                                                  |
| `list`                                                                                                                                    | `sessions [{ id, workspaceKey, cwd, shell, createdAt, attached, exited: null \| { code }, pid, label?, agentId?, handoff? }]`.                                                                                                                                                     |
| `attach { id }`                                                                                                                           | `attached { id, scrollback, exited }`, then live `data` / `exit` events. Refused while another connection has it attached ("This terminal is open in another window").                                                                                                             |
| `detach { id }`                                                                                                                           | The session keeps running, unattached.                                                                                                                                                                                                                                             |
| `input { id, data }`, `resize { id, cols, rows }`                                                                                         | Only on a session attached to this connection.                                                                                                                                                                                                                                     |
| `kill { id }`                                                                                                                             | Ends the shell (below) and forgets the session.                                                                                                                                                                                                                                    |
| `killAll`                                                                                                                                 | Ends every session and exits the host.                                                                                                                                                                                                                                             |

Events: `data { id, data }`, `exit { id, code }`.

- A client connection that closes (window closed, Local Host exit or crash) detaches all its
  sessions; they keep running. The Local Host checks the optional `capabilities` list in
  `ready` before it sends `createHandoff`; a compatible host without that capability receives
  ordinary shell requests only. Protocol-v2 hosts follow the incompatible-version handshake below.
- **Scrollback:** each session keeps the last 512 KiB of output (UTF-8 text as produced by the PTY,
  escape sequences included). `attached.scrollback` is that text; the terminal replays it before
  live output. The ring may start in the middle of an escape sequence; the replay is prefixed with
  a reset (`ESC[0m`). The replay is raw output, not a screen snapshot: output drawn for another
  terminal width is replayed at the new width (for example zsh's end-of-line `%` marks show as
  extra lines).
- **Exited sessions:** a shell that exits while unattached is kept (exit code and scrollback) so
  the next attach shows how it ended. It is forgotten on `kill`, after being attached once and
  closed, or when the host exits.

## Version handshake

A terminal host outlives the app that started it, so after an update the app can find a host that
speaks another protocol version. Version 1 (the protocol before this section) closed a hello of any
other version without a reply, so a newer app could neither use nor end it.

- **Frozen contract (every version from 2 on).** The hello line keeps the shape
  `{"t":"hello","v","token"}`. A hello with the right token and another `v` is answered with
  `{"t":"incompatible","v":<host version>,"pid"}` (never with `ready`), and on that connection the
  host then accepts only `{"t":"terminate"}`, which it answers with `{"t":"terminating"}` before it
  ends every session and exits like `killAll`. An incompatible connection is not authenticated: it
  cannot list, attach, write or create, does not count as a client for the idle limit and is closed
  after 2 s unless it terminates the host. A wrong token still gets no reply.
- **The client** (`terminalHostClient.ts`) treats `ready` with another `v`, `incompatible`, and a
  close or timeout right after its hello as a host of another version
  (`TerminalHostIncompatibleError`; a close means the pre-handshake version 1 or a host that
  answers nothing).
- **Ending it** (`terminateIncompatibleTerminalHost`), in this order: `terminate` after
  `incompatible` (authenticated by the token); for a host that closed the hello, version 1's own
  `hello` (`v: 1`) and `killAll` (authenticated by the token); last, by pid: SIGTERM, then after 4 s
  SIGKILL, only when the pid from `host.pid` in the private folder is a live process of this user
  whose command line contains `--orvlet-terminal-host` and whose working folder is this terminal
  host folder (hosts are started there; `ps`, and `lsof` on macOS or `/proc/<pid>/cwd` on Linux). A pid that cannot be confirmed is never
  signalled, and the error says to quit the process in Activity Monitor.
- **When.** Opening a terminal with the setting on ends an **older** host and starts a new one;
  the older host's shells end, because they cannot be reattached by this version. A **newer** host
  is left running (a newer Orvlet may still use it): the terminal runs in the Local Host with the
  notice "[Background terminals are unavailable: A newer version of Orvlet's background terminal
  process is running. …]". Turning the setting off, **End all background terminals**, and a
  Local Host that finds the setting off end a host of any version (`endTerminalHost`). Settings →
  Terminal shows "A background terminal process from another version of Orvlet is running." with
  **End all background terminals** enabled (`getBackgroundTerminalStatus().otherVersion`), and
  turning the setting off asks "End the background terminal process?" first.

## Limits and lifetime

- At most **16 shell or task-handoff sessions** and **16 coding-agent program sessions**
  (running and exited) per host. Each category has its own cap. Excess shell or handoff requests
  report "Too many background terminals (16). Close some terminals first."; excess program requests
  report "Too many background agents (16). Close some agent terminals first.".
- A task handoff and a kept coding-agent pane may share a host and workspace. On reopen, ordinary
  reattach selects the coding agent and preserves its label/PID; the detached task handoff remains
  unclaimed. End all closes both categories.
- **Idle exit:** the host ends every session and exits when no authenticated client has been
  connected for 24 hours, and 30 s after it has neither sessions nor authenticated clients. Only a
  successful hello, an authenticated request and an authenticated connection closing reset the idle
  clock; a connection that never sends the token (or sends another version's hello) does not, so
  repeated unauthenticated connections cannot keep the host and its shells alive. The limits come from
  `ORVLET_TERMINAL_HOST_IDLE_MS`, `ORVLET_TERMINAL_HOST_EMPTY_EXIT_MS` and
  `ORVLET_TERMINAL_HOST_MAX_SESSIONS` and `ORVLET_TERMINAL_HOST_MAX_AGENT_SESSIONS` (tests only; the Local Host passes the defaults).
- **Single instance:** the host takes `host.pid` with an exclusive create; if the file names a live
  process that answers on the socket, the new host exits at once; a stale file (dead pid) is
  replaced. The client connects first and starts a host only when nothing answers, then retries the
  connection for up to 3 s.
- **Ending a session:** SIGHUP through `pty.kill()`, then after 1.5 s SIGKILL to the session's
  process group. The host exits after all sessions ended (at most 2 s later on `killAll`).
- **Host death:** SIGTERM/SIGINT/SIGHUP to the host end all sessions as above and remove the socket,
  token and pid file. A SIGKILL of the host closes every PTY master, so each shell receives SIGHUP
  from the kernel, as for the Local Host today.

## Settings and controls

Settings → Terminal → **Keep terminals running after quit** (`terminalKeepRunningAfterQuit`,
default off), with the explanation:

> Terminal shells keep running in a background Orvlet process when you close the window or quit
> Orvlet, and reopen with their scrollback the next time you open the project. Background terminals
> end after 24 hours without Orvlet. A task continues in the terminal only when you explicitly
> choose Open in terminal.

Below it, **Background terminals: N running** and **End all background terminals** (enabled when
N > 0). It calls `terminalService.endBackgroundTerminals()` (`killAll`); open terminal tabs backed
by the host then end like any exited shell: a bottom-panel tab closes, a side-pane terminal shows
"[Process exited]" (observed 2026-09-26: the other window's bottom panel closed its tab).

- Turning the setting **on** affects terminals opened afterwards; terminals already open stay in
  the Local Host and end with the window.
- Turning it **off** ends the terminal host and every shell it runs, after a confirmation when
  shells are running ("End N background terminals?"). Cancel keeps the setting on.
- **No orphans when disabled:** when the Local Host starts (or the setting is found off when the
  first terminal is created) and a host for this data folder answers, it sends `killAll`. Nothing is
  started while the setting is off.

## Reattaching in the renderer

- A terminal tab the panel opens automatically (the first tab of a workspace, and tabs added to
  show more background terminals) creates its terminal with `reattach: true`. The terminal service
  then attaches an unattached host session of the same workspace key
  (`workspaceIdentity?.trim() || workspacePath`), oldest first, and returns `restored: { scrollback,
exited }` instead of starting a shell. The **+** button always starts a new shell.
- After the first tab restored a session, the panel asks `listBackgroundTerminals({ workspaceKey })`
  and adds one tab per remaining unattached session.
- A restored session that exited while Orvlet was closed shows its scrollback followed by
  "[Process exited while Orvlet was closed]"; the tab stays open until the user closes it.
- Closing a terminal tab ends its shell (`kill`). Closing a window, quitting, a Local Host crash or
  a renderer reload only detach. After a renderer reload the Local Host's own sessions that no
  renderer listens to are reattachable the same way. Live in-process local PTYs retained after a
  renderer reload or an SSH keeper disconnect (where no external terminal host is configured) use the
  same `listBackgroundTerminals` and `create({ reattach: true })` contract under exact workspace
  identity matching (`specs/ssh-remote-workspaces.md`, "Reclaiming live keeper PTYs and scrollback").
- Output that arrives before the renderer subscribes (between `create` and `onDynamicData`) is
  buffered in the terminal service (at most 1 MiB) and delivered to the first subscriber, for both
  local and host terminals. In-Host observers such as Herd pane status read output through a
  separate observer stream: they see every chunk as it arrives but never receive or consume that
  buffer and do not count as a subscriber, so a terminal that Herd starts following first still shows
  its first prompt when the renderer subscribes.

## Failure semantics

- If the host cannot be started or reached (folder not private, spawn failure, no answer within
  3 s), the terminal runs in the Local Host as if the setting were off and the terminal prints a
  one-line notice "[Background terminals are unavailable: <reason>]". Nothing is retried in the
  background.
- A host that dies while a window is attached: the attached tabs receive `exit` for their sessions
  and end like any exited shell (a bottom-panel tab closes, a side-pane terminal shows
  "[Process exited]"); the next new terminal starts a new host.
- **A terminal measured while hidden** (a collapsed panel reports 0 or 1 rows) is sent to the host
  at the host's minimum size (2 × 2, `clampTerminalHostSize`): the host drops a connection that
  sends a size outside 2–1000, which ended every background terminal of that window at once. An
  event subscription for a terminal id that has already ended gets an immediate exit instead of an
  error (an error there stopped the Local Host).
- Logs contain session ids, pids, sizes and errors, never terminal input or output.

## Verification

`packages/services/test/terminalHost.test.ts` (real node-pty, isolated folder, under a process-count
watchdog): spawn and first output, token rejection, private-folder check, detach and reattach with
scrollback, exited-while-detached reporting, session cap, idle exit ends the shells, `killAll`
leaves no process of the host's process tree, SIGKILL of the host leaves no shell, and a disabled
Local Host terminal service ends a running host. `packages/services/test/terminalHostHandshake.test.ts`
(fake hosts are separate Node processes started with the argv marker): a version 1 host is ended
with its own `killAll` and replaced; a host that answers nothing is ended by pid after the
ownership checks; a pid file naming an unrelated process of this user is never signalled; a newer
host is left running when a terminal opens, reported as `otherVersion`, and ended by **End all
background terminals** through `terminate`; a disabled Local Host ends an incompatible host;
`endTerminalHost` ends a current host; and connections that never authenticate do not stop the
idle exit. The desktop run (isolated profile) restarts the
app with a running shell and screenshots the restored scrollback.

## Read-only observers (ledger row 2696)

`attach { id, observe: true }` lets a second connection (another window) watch a terminal the first window owns: it receives the same `attached { scrollback }` and then every `data` / `exit` event, never owns the terminal, and its `input` and `resize` are ignored. The owner keeps exclusive attach (a second non-observe attach is still refused). Closing the observer's connection or `detach` removes it. The client exposes `observe(id)`. Custom tab names are kept by the terminal host (`rename { id, name }` from the Terminal tabs dialog's Tab name field, committed on Enter or blur with the field's current value, addressed by the service terminal id from `terminalInstanceRegistry`), so a later restart shows the same name; a name the host kept for a reattached terminal becomes its tab title, and a local (non-host) terminal keeps its name in the terminal service. A workspace's first tab reattaches: when its attach is refused because another window owns the terminal, the service falls back to `observe` and the tab is read-only. Terminals stay workspace-scoped in every window: a second window shows the observer tab when it opens the same workspace (File ▸ New Window starts without saved tabs, `specs/desktop-windows.md`, so the folder is opened there first); a window on another workspace never sees the terminal. Disposing an observer tab only detaches it: the service sends `detach`, never `kill`, so closing the observer cannot end the owner's shell. Not yet built: turning Keep terminals running on by default.

## Native macOS Local HTTP Host mode (OrvletMac, MAC-16)

When `OrvletMac` supervises `packages/server/src/entry-http.ts` as a window's Local HTTP Host (`specs/macos-native-swiftui-wkwebview-shell.md`), persistent terminals are enabled through the same `PersistentTerminalHostConfig` contract used by the Electron desktop Local Host, under a strict fail-closed activation gate:

- **Activation invariants (all required):**
  1. Explicit native-Mac host opt-in (`ORVLET_MAC_NATIVE_HOST=1` or explicit `nativeMacHost: true` configuration). The environment marker is read once at startup and deleted from `process.env` before services or child processes start.
  2. Authenticated HTTP server (`authToken` non-empty, `authRequired: true`). Unauthenticated servers never enable persistent terminals.
  3. Exact IPv4 loopback listen host (`127.0.0.1` only). Non-loopback interfaces (`0.0.0.0`, `::`, LAN addresses) and alternate hostnames never enable persistent terminals.
  Ordinary non-native HTTP servers (`orvlet --web` or standalone HTTP servers) keep `terminalHost` unset and retain their existing defaults unchanged.
- **Private storage root (`0700`):** Persistent terminal-host state (`host.sock`, `token`, `host.pid`, `host.log`) lives under the window's storage root (`<storageRoot>/terminal-host`, or `<storageRoot>/th` when needed to stay within macOS's 103-byte Unix socket path limit, falling back to `resolveTerminalHostDir(storageRoot)` only if the storage root path itself exceeds the socket limit). The folder is created with mode `0700` and verified via `lstat` to be a real non-symlink directory owned by the current user with `(mode & 0o077) === 0`; any tampered or non-private directory refuses persistent terminal mode and falls back to in-process local PTYs.
- **Subprocess launch and reattach:** `entry-http.ts` launches itself with `--orvlet-terminal-host` (`TERMINAL_HOST_ARGV_MARKER`) and runs only `@orvlet/services/terminal-host` (never starting the HTTP listener) when started with that marker and `ORVLET_TERMINAL_HOST_DIR`. Local PTY sessions survive renderer reload/reconnect and reattach cleanly with scrollback through `listBackgroundTerminals` and `create({ reattach: true, workspaceKey })`.
- **Authenticated loopback RPC admission vs public web (`packages/server/src/webRpcAdmission.ts`):**
  - **Public/ordinary web clients** (`"public-web"`, default) keep every existing `webRpcAdmission` guard (`Credential`, `SecretRequests`, `ProviderProvisioningTarget`, `secretReferences`, environment secrets, and task/workflow/pipeline writes denied) and additionally refuse remote-workspace channels (`remote-files`, `runner-handoff`, `skill-sync`, `mcp-sync`, `plugin-sync`, `prompt-attachment-transfer`), `terminalHandoffs`, persistent-terminal host management methods (`listBackgroundTerminals`, `getBackgroundTerminalStatus`, `endBackgroundTerminals`, agent-pane restore/hibernation methods, and `handoffId` launches), and remote workspace identities or `remoteSessionId` arguments.
  - **Authenticated `OrvletMac` loopback sessions** (`"orvlet-mac-loopback"`) require `verifyOrvletMacLoopbackSession` to pass every check: `nativeMacHostEnabled === true`, exact `127.0.0.1` listen host, exact `http://127.0.0.1:<port>` Origin matching the `Host` header (and bound port when supplied) with no embedded credentials, and a verified HttpOnly `orvlet_lite_token` session cookie (constant-time verified when the expected value is provided). Any failed check fails closed to `"public-web"`. Even when admitted, credential, secret-request, provider-management, and task-write denials stay enforced.
  - **Equal-path remote workspace isolation:** Admitted remote-workspace and persistent-terminal RPC calls strictly preserve canonical `workspaceIdentity?.trim() || workspacePath`. Any call carrying `remoteSessionId` must provide a valid `remote:` `workspaceIdentity` (never a bare filesystem path), malformed `remote:` identities are rejected via `parseRemoteWorkspaceIdentity`, and a `workspaceKey` that conflicts with `workspaceIdentity` is rejected before reaching any service so equal-path remote hosts never collide or merge.

Verification: `packages/server/test/orvletMacHostParity.test.ts` covers native-Mac vs ordinary HTTP persistent terminal configuration, `0700` private storage checks, real PTY detach/reattach with scrollback, public-web vs authenticated `OrvletMac` loopback `webRpcAdmission` gating, and equal-path remote workspace isolation. Real `OrvletMac.app` WKWebView lifecycle and restart qualification remain a separate native runtime gate.
