# SSH remote workspaces

## Behavior

A remote workspace runs Orvlet's server and agent on another machine reached over SSH. The desktop
Host connects with `createRemoteBackend` (ssh2; private key, password or the SSH agent) and
`connectRemote` (`packages/server/src/remote/connect.ts`):

1. **Detect** the remote platform and architecture (Linux and macOS hosts, arm64 and x64).
2. **Deploy** from this computer: the server bundle, the node-pty prebuild, the agent bundle and
   its bundled plugins and the search tools come from the local remote asset release for this app
   version (`packages/desktop/remote-assets/releases/<version>`, built by
   `pnpm prepare:remote-assets` or shipped in the app); the Node.js runtime comes from this
   computer's runtime cache, filled on demand (below). Everything is uploaded over SFTP into
   `~/.orvlet/server` on the remote host under an install-root lock. Components whose identity
   already matches are skipped. The remote host never downloads anything.
3. **Start** the remote server over the SSH channel's stdio and **handshake** (versions must match).
4. The workspace then uses the remote Host's services (files, Git, terminals, agent sessions)
   through the same service interfaces as a local workspace. The remote agent reads its provider
   configuration from the remote user's `~/.orvlet`, asks the desktop Host for runtime preferences
   (`respondSessionRuntimePreferences`), and runs its tools on the remote host, in the remote
   workspace.

**Route contract.** Every service the renderer's remote session services take from the remote
connection (`buildRemoteWorkspaceSessionServices`) is registered on the window Host's per-connection
collection (`createRemoteWorkspaceServiceCollection`) from that connection: an unregistered channel
fails every call. This includes task outputs, artifact versions, review comments, media preview,
media jobs, media finishing and video projects. The one exception is Move to runner
(`IRunnerHandoffService`), which the window Host itself serves on SSH connections
(`specs/cloud-runner-sessions.md`). Media preview is the remote Host's inline preview (files up to
8 MiB; a larger remote file shows the preview error and opens externally). The window Host's
loopback range proxy is opt-in (`ORVLET_REMOTE_MEDIA_RANGE_PREVIEW_ENABLED=1`): its
`http://127.0.0.1` URLs are outside the renderer's `media-src` policy, so it is not used by default.
(Before the channel was registered, its override was never exposed: an override applies only to a
registered channel.) The media hosts accept remote identities only on a remote workspace's own
Host (`desktop-attached-remote`). Verification: `tests/remote-workspace-service-routes.row1589.test.ts`,
`packages/services/test/mediaHostsRemoteOwner.test.ts`.

Every SSH backend operation — including the file probes (`exists`, `readFile`) that composite
backends such as a Dev Container on an SSH execution host issue before detect/deploy — first
establishes the SSH connection (host-key verification included). A probe must never silently
report "not there" merely because nothing connected yet.

## Worktree folder per connection (row 1919)

Product rule: an SSH connection has an optional **Worktree folder**, an absolute path on the remote
host. New task worktrees of that connection's projects are created under
`<folder>/<repoHash>/<taskId>` (the same bucket layout as Settings → Git, `specs/worktrees.md`).

Resolution on the remote Host, first match wins:

1. the connection's Worktree folder, when it is an absolute path that is **not inside the project**
   (its repository folder or Git directory); a folder inside the project is ignored, never used and
   never an error;
2. the remote Host's own Settings → Git **Worktrees folder** (`gitWorkflow.worktreeRootDirectory`);
3. the Host's managed default, `<dataBaseDir>/.orvlet/worktrees`.

Deviation from the row text: the row names `<project>/.claude/worktrees` as the last fallback. Orvlet
keeps its managed default instead, because worktree metadata, cleanup and parking are keyed to that
bucket and a checkout inside the project is refused by design.

State ownership: the folder is a field of the SSH target (`SSHConnectOptions.worktreeFolder`, saved
in the remote workspace history snapshot; it holds no secret). The renderer's remote session
services attach it to `createWorktree` as `worktreesFolderOverride`; the remote Host's worktree
service applies the rule above. Local workspaces and other target kinds never carry it.

The Worktrees section of the Review pane offers **New worktree task…** for SSH projects too, with the same dialog and guards as a local project (base branch, title, carry of uncommitted changes, sparse checkout). The worktree is created on the remote host; it is not opened as a task (opening a worktree task is local-only), it appears in the section's list. Owner decision 2026-11-01.

Acceptance: connect an SSH workspace whose connection has Worktree folder `/srv/wt`; creating a
task worktree puts it at `/srv/wt/<repoHash>/<taskId>`. With the folder set to the project's own
`.claude/worktrees` the worktree is created in the Host's default instead. Tests:
`packages/shared/test/sshWorktreeFolder.row1919.test.ts`,
`packages/services/test/gitWorktreeSshFolder.row1919.test.ts`,
`tests/remote-session-worktree-folder.row1919.test.ts`. Not proven
here: a real Electron window with a real SSH connection.

## Host chosen by a command (row 1931)

Product rule: in the SSH connection form, **Host command (optional)** is a command line the user
writes. Pressing Connect runs it on this Mac, once per Connect from the form, and its output names
the machine: the first non-empty line of standard output is `[user@]host[:port]` (IPv6 as
`[addr]:port`; a leading `ssh://` is accepted). The command may pick a machine from a pool or start
and wait for one; it has 60 seconds. The resolved host, port and user then replace the form's
values for this connection; a user name in the output wins over the form's user, a missing one falls
back to it, and a missing port is 22.

Safety:
- The command is typed by the user in their own connection form. It never comes from a link, a saved
  history entry, a project file or the agent, and nothing runs it except pressing Connect.
- It runs without a terminal, with no input (standard input closed), in the user's home folder with the
  app's environment, as a direct child of Main (`/bin/sh -c`), and is stopped at the time limit. Its
  output is read up to 64 KiB. Standard error is shown, trimmed, in the error when it fails.
- Output is data, not commands: it is validated as a host name, port and user (`ssh -J` hop syntax, a
  single hop, host not starting with `-`); anything else refuses the connection with a message.
- The output never carries a password, key, jump host or host-key answer. Sign-in and host-key
  verification stay as for any connection (`specs/ssh-host-key-verification.md`).
- No ProxyCommand is accepted or run by the SSH client (`specs/ssh-jump-host-routing.md`); this is a
  separate local step that only names a host.

State ownership: Main owns the process (`resolveSshHostCommand` over the
`orvlet:resolve-ssh-host-command` channel); the renderer's dialog sends the typed command and uses
the answer for that one connection. The saved workspace entry records the **resolved** host, so
reopening or reconnecting that workspace goes to the same machine and does not run the command again.
A different machine on the next Connect is a different workspace identity (host is part of it).
The command text itself is not saved.

Acceptance: with Host command `echo me@build-7.example.com:2222`, Connect connects to
`me@build-7.example.com` on port 2222 and the workspace is identified by that host. A command that
exits non-zero, prints nothing, prints an invalid host or exceeds the time limit shows the error and
connects nowhere. Tests: `packages/shared/test/sshHostCommand.row1931.test.ts` (output parsing),
`tests/ssh-host-command-runner.row1931.test.ts` (the real runner with harmless fixture commands:
output, user and port, failure, empty output, huge output, timeout, no stdin),
`packages/ui/test/sshHostCommandDialog.row1931.test.ts` (target resolution used by the form). Not
proven here: a real Electron window and a real SSH sign-in to the host the command names.

## Node.js runtime on demand

The installed app does not contain Node.js runtimes for remote hosts (decided 2026-10-24:
they "are downloaded on demand and updated through our application"). The remote server needs one
Node.js build per remote platform (`linux-arm64`, `linux-x64`, `darwin-arm64`, `darwin-x64`).

- **Pinned manifest.** The app ships `REMOTE_NODE_RUNTIME_MANIFEST`
  (`packages/server/src/remote/remoteNodeRuntimeManifest.ts`): the Node.js version (26.12.0), the
  official distribution (`https://nodejs.org/dist`), and per platform the `.tar.xz` archive name,
  its exact size and SHA-256, and the SHA-256 of the `bin/node` inside it. The manifest is validated
  at run time (`parseRemoteNodeRuntimeManifest`) before it is used. The archive hashes are copied
  from that release's `SHASUMS256.txt`, whose detached signature is verified with `gpgv` against the
  Node.js release keyring (`nodejs/release-keys`, `gpg-only-active-keys/pubring.kbx`) when the pin is
  written (`node scripts/pin-remote-node-runtimes.mjs verify`, which re-checks the committed copy in
  `third-party/runtime/node-v<version>-dist/` offline). The app itself does not run OpenPGP; at run
  time the pinned SHA-256 and size are the trust root, and nothing a server sends can change them.
- **When it downloads.** Only while connecting a remote workspace whose host needs the runtime: the
  host's platform has no current runtime marker (first connection to a host of that kind, or the
  pinned version changed) and this computer's cache has no verified copy. A development checkout
  whose local release still contains `node/<platform>/node` (built by `pnpm prepare:remote-assets`)
  uploads that copy instead. One request, no retry: a failure ends the connection attempt with the
  reason, and the next attempt is the user's.
- **Where.** `<userData>/remote-runtimes/node/.revisions/<sha256>/` holds one content-addressed runtime
  revision (`node`, Node's `LICENSE`, `runtime.json` with the source URL and hashes; the digest covers
  schema version, Node version, platform and the pinned archive/binary SHA-256s, not the install time or
  source URL), and `<userData>/remote-runtimes/node/<version>/<platform>/` is a symbolic link to it
  (row 2286). Two revisions therefore coexist and removing one deletes only its own directory and the
  links that point at it (Main's cache removal). A pre-row-2286 real folder is verified, moved into the
  revisions store and replaced with a link on the next read. Main passes the folder to the window Local
  Host as `remoteAssets.remoteNodeRuntimeCacheDir`. The archive is written to a private staging folder
  next to it, checked against the pinned size and SHA-256, unpacked with the system `tar` (only
  `bin/node` and `LICENSE`), the binary checked against its pinned SHA-256, and the folder renamed into
  the revisions store before the name link is made. A reused copy is checked against the pinned binary
  SHA-256 again before it is uploaded; a copy that does not match is removed and downloaded again on
  that connection (still one request). Two connections of one Host share one download; two Hosts may
  download twice but never install a half-written copy.
- **Offline reuse.** Once cached, a runtime is reused without any network access.
- **Updates.** The pin changes only with a new Orvlet version, installed through Orvlet's own
  update flow (`specs/manual-in-app-updates.md`). The next connection to a host of that platform
  shows the download of the new version in the connection log and uploads it (the remote
  `node-runtime` marker carries the version). The new revision does not delete the old one: both
  days' runtimes stay addressable by digest, and an explicit revision removal deletes only its own
  directory. Each revision is about 30 MB.
- **Work offline.** While Work offline is on (`specs/offline-mode.md`) a missing runtime is not
  downloaded; the connection fails with "Work offline is on, so Orvlet did not download Node.js
  <version> for <platform>, which this remote host needs. Turn off Work offline to download it once;
  Orvlet keeps it on this Mac for later connections." A cached runtime is still uploaded.
- **What the user sees.** The connection dialog's log shows "Downloading Node.js <version> for
  <platform> from <url>", then a single "download progress: …" line that updates (MB and percent),
  then "Node.js <version> for <platform> verified (SHA-256 …)". A size, checksum, HTTP or unpack
  failure is the connection error, in English, naming the URL and what did not match. Redirects are
  not followed.
- **Mirror for tests and development.** `ORVLET_REMOTE_NODE_DIST_URL` replaces the distribution
  base URL only in an unpackaged desktop run (and in tests that pass it directly); it must be
  `https`, or plain `http` to this Mac. A packaged app always uses the manifest's URL. The hashes
  never change with the mirror.
- **This Mac's own runtime.** Nothing on this Mac runs the remote runtime: local workspaces use the
  bundled agent and Electron's embedded Node, so no Node.js runtime is bundled for this Mac's
  platform either.

## Connection loss

Every SSH exec stream reports that it closed. When the connection is lost (or the backend is
disposed) before a command's exit status arrives, each exec stream still open closes with exit code
255, as OpenSSH's own client reports a lost connection, even when its stdout was never read: ssh2
emits a dead channel's `close` only after its stdout has been read to the end, so a consumer that
only writes stdin (an exec upload, the install-root lock holder) would otherwise wait forever. A
command killed by a signal closes with 128 + the signal number, never 0. Composite backends that
upload through an exec stream (a Dev Container on an SSH host) read and discard that stream's
stdout and stderr, so unread output cannot stop the transport's flow control during an upload.

## Remote exit-code normalization and proxy-fetch hardening (row 3312)

- **Unified remote exit-code normalization (`packages/server/src/remote/closeEvent.ts`):**
  `resolveRemoteExitCode(code, signal)` is the single helper used across `SSHBackend` (`exec` and
  `execSimple`), `DockerBackend` (`exec`), `WSLBackend` (`exec`), and `RemoteShells` (`attach`).
  Exit code `0` is preserved **only** when `code === 0` and no signal is present (treating `null`,
  `undefined`, empty/whitespace strings, and null signal `0` as no signal); non-zero integer codes
  are preserved verbatim. When `code` is absent (or `0` alongside a signal), a valid POSIX signal
  name (with or without a `SIG` prefix, case-insensitive, covering both ssh2 `exit-signal` names
  such as `TERM` and Node `child_process` names such as `SIGTERM` / `SIGKILL`) or positive numeric
  signal (`1`..`127`) maps to `128 + signalNumber`. Unknown, out-of-range, or missing exit states
  return `255` (`UNKNOWN_REMOTE_EXIT_CODE`), never `0`. `DockerBackend.exec` keeps reporting
  completion on the child's `close` event (after stdout and stderr drain) while passing
  `(code, signal)` through `resolveRemoteExitCode`. `RemoteShells.attach` still treats a channel
  close without `exit` during a connection drop (when the session generation advances within the
  reconnect grace window) as waiting for `reattach`, and finishes with
  `resolveRemoteExitCode(code, signal)` rather than `0` when an active channel closes without an
  exit code.
- **Agent proxy/CA fetch hardening (`apps/orvlet-cli/packages/adapters/src/network/proxy-fetch.ts`,
  `incoming-response.ts`):**
  1. `normalizeFetchRequest` preserves the caller's `init?.signal` (or `input.signal` when
     `input` is a `Request`) instead of the temporary `new Request(input, init).signal`, so
     garbage collection of the temporary `Request` never breaks abort delivery on long-lived
     streams.
  2. `fetchWithAgent` keeps a lifetime `clientRequest.on("error", ...)` listener instead of
     removing `once("error")` on close, so late post-close socket/TLS errors after request
     settlement cannot escape as uncaught exceptions.
  3. `createRequestAgent` forwards `signal` into `ProxyAgent`, so aborting during a pending proxy
     `CONNECT` tears down the proxy socket instead of hanging.
  4. `incoming-response.ts` (`readIncomingResponse`, `toWebResponse`) passes a `null` body and
     drains the underlying `IncomingMessage` (`message.resume()`) for Fetch null-body statuses
     (`101`, `103`, `204`, `205`, `304`), skips malformed upstream header entries safely and
     sanitizes non-reason-phrase `statusText` bytes instead of throwing inside `http.request`,
     and rejects out-of-range statuses (`< 200` or `> 599`) with `UnsupportedHttpStatusError`
     (`code: "ORVLET_UNSUPPORTED_HTTP_STATUS"`, subclass of `TypeError`) caught inside the
     `http.request` response callback (tearing down both `IncomingMessage` and `ClientRequest`).
     A 101 protocol switch can arrive on Node's separate `upgrade` event. Fetch rejects that
     response with the same error immediately and closes the detached socket. Interim 103
     Early Hints still allow the final response to arrive.
  5. Cancelling the returned `Response` body stream invokes `readIncomingResponse`'s `onCancel`
     hook to destroy the underlying `IncomingMessage`, `ClientRequest`, socket, and per-request
     agent immediately and detach all `AbortSignal` and stream listeners with zero leaks; normal
     response close likewise destroys the per-request agent and detaches listeners.
  6. The SOCKS5 agent reads only the bytes needed by each handshake step. It preserves the next
     field when a reply arrives in one chunk, accepts fragmented replies, and rejects premature
     EOF. Cancelling a pending handshake closes the socket once without an uncaught error.
- **Verification:** `packages/server/test/remoteExitCode.row3312.test.ts` and
  `apps/orvlet-cli/packages/adapters/test/proxy-fetch-hardening.row3312.test.ts`. The loopback proxy and
  remote exit fixtures exercise an HTTP peer, a trusted TLS destination via HTTP CONNECT and SOCKS5,
  OpenSSH channel loss through a disposable loopback relay, and a network-isolated Docker container.
  Verify remote signal events before normalization and settle disconnected commands without status
  only once. Check the interactive reconnect grace path independently of explicit disposal.

## Keeping tasks running while disconnected (row 1749)

An SSH connection runs the remote server as a **keeper**: a detached process on the remote host that
outlives the SSH connection, so tasks keep running when the app sleeps, loses the network or quits.
One keeper serves one SSH connection group (same user, host, port, authentication and jump route,
`buildSshRemoteHostKey`) of one installation (the key is a hash of this Mac's host name, user name and
that group key: `deriveKeeperKey`). `ORVLET_SSH_KEEPER=0` turns it off and restores a server that ends
with the connection.

- **Start and attach.** The connection runs `orvlet-server.cjs --keeper-attach <key>` instead of the bare
  server. That bridge connects its stdio to the keeper's private unix socket
  (`~/.orvlet/server/keeper/<key>.sock`, folder 0700, socket and `<key>.json` 0600). A unix socket path is limited to about 100 bytes, so when
  that path would be longer (a long remote home) the socket moves to a short private folder instead:
  `$XDG_RUNTIME_DIR/orvlet/<hash>.sock` where that variable is absolute and short, else `/tmp/orvlet-<uid>/<hash>.sock`
  (never `TMPDIR`); `<hash>` is 24 hex characters of sha256 over the runtime root and the key. The folder is created 0700
  and used only when it is a plain folder (not a link) owned by this user and closed to everyone else, otherwise the keeper
  refuses to start; the socket is 0600 and no world-writable socket is ever made. A starting keeper removes sockets in that folder
  that no keeper answers on (a killed keeper leaves its file). A short home keeps the original address, so a running keeper
  stays reachable. The folder, `<key>.json` and the log stay under the home. Test: a 200-character home in
  `keeper.row1749.test.ts` (real processes) and starts the keeper
  first when none runs (`--keeper-serve <key>`, its own session, output to `<key>.log`, truncated at each
  start). The bridge ends with the SSH connection and the keeper stays. The keeper writes the usual hello
  line with `keeper: { key, resumed, startedAt, detachedMs }`; the app answers with the usual ack.
- **One client at a time.** A new connection replaces an older one (a half-open connection never blocks
  the return). Each connection gets its own RPC connection scope; the services, agent runs and
  terminals belong to the keeper and keep running.
- **Disconnect and quit.** A window Host disposes the services it owns and closes its connection.
  An RPC proxy can synthesize a callable for any property name. The Host must verify that a cleanup
  method exists before calling it, so it never sends service disposal calls to the keeper. The
  keeper retains its terminals and tasks for reattachment. A real local cleanup failure still
  fails the shutdown phase. No session identity, saved data or reconnect behavior changes.
- **Rejoin.** After an unexpected loss of the SSH connection of a window that already had a keeper, the
  app reconnects by itself with a growing delay: 2, 5, 10, 30 and then every 60 seconds, for up to one
  hour (`nextRejoinDelayMs`, `REJOIN_GIVE_UP_MS` in `packages/ui/src/root/sshKeeperRejoin.ts`). The attempts
  use the stored credentials only; a host-key prompt, a refused key or password, or a changed host key
  stops them and leaves the manual **Reconnect** (no prompt appears on its own, no toast per attempt).
  While the app is trying, running tasks of those workspaces are not marked failed. After a restart of
  the app nothing connects until **Reconnect** is pressed (unchanged); that Reconnect rejoins the keeper.
- **What the user sees on return.** The tab's tasks load from the remote host's session store, so the
  output produced while the app was away, and any approval or question that waited
  (`pendingInteractions` of the task snapshot), are shown as for any task opened on that host. A notice
  says "Rejoined <host>; your tasks kept running" with the time away.
- **When the process is gone.** If the keeper ended (idle limit, host restart, killed) the hello says
  `resumed: false`. When this installation had a keeper for that SSH connection group before (a hint kept
  in the window's browser storage), the tasks that were running are marked interrupted as before and the
  notice says "The remote process ended while you were away. Open the task to continue from its
  history." with an **Open tasks** action; the tasks' history is on the remote host and continues in a
  new server.
- **Limits so nothing lingers.** A keeper that runs no child process (no agent run, no terminal) ends
  15 minutes after the last client left; one that does ends 12 hours after the last client left
  (`KEEPER_DEFAULT_IDLE_EXIT_MS`, `KEEPER_DEFAULT_MAX_DETACHED_MS`); a keeper nobody attached to ends
  after at least 60 seconds. `orvlet-server.cjs --keeper-stop <key>` on the remote host ends it at once.
- **Reclaiming live keeper PTYs and scrollback.** Integrated terminals created on an SSH keeper run as
  in-process `node-pty` sessions owned solely by the keeper's `terminalService` (no external terminal
  host is started on the remote host). When an SSH client disconnects (`entry.server?.stop()` disposes
  only that connection's RPC `ChannelServer`), every RPC event subscription (`onDynamicData`,
  `onDynamicExit`) for that connection is disposed and the keeper marks all remaining unsubscribed live
  local PTYs as abandoned (`detachLocalClient`), while keeping their `node-pty` processes alive and
  continuing to buffer their output in `TerminalOutputBuffer` (bounded in memory, 256 KiB per
  terminal). When a client reconnects (auto-rejoin in the same window or manual **Reconnect** after an
  app restart while the keeper is still alive):
  - `listBackgroundTerminals({ workspaceKey })` counts live abandoned in-process local PTYs whose exact
    normalized workspace identity (`workspaceIdentity?.trim() || workspacePath`) matches
    `workspaceKey.trim()`.
  - `create({ cols, rows, cwd, workspaceKey, reattach: true })` (for ordinary shells without
    `handoffId` or explicit `shellProfileId`, serialized through `claimQueue`) reclaims the oldest
    live abandoned in-process PTY matching `workspaceKey` instead of spawning a new shell.
  - Reclamation atomically snapshots `TerminalOutputBuffer` (prefixed with `ESC[0m` when non-empty),
    rotates the service handle (`oldId -> newId`) so stale calls or delayed disposes against `oldId`
    cannot affect the reclaimed PTY, disposes the old RPC emitters, binds the single existing
    `node-pty` `onData`/`onExit` listener chain to a fresh `BufferedDataChannel`
    (`wasAbandoned() === false`, empty pending queue so output already included in `restored.scrollback`
    is never replayed twice) and fresh `exitEmitter`, resizes the PTY when `(cols, rows)` are at least
    `2 × 2`, and preserves `createdAt`, `cwd`, `shell`, custom `label`, `shellIntegration` and worktree
    parking lifetime. Output arriving between `create` and `onDynamicData(newId)` is queued once in the
    fresh channel and flushed to the new subscriber; subsequent live output and exit events flow to the
    new RPC connection.
  - Workspace identity isolation is strict: terminals are matched only by exact normalized
    `workspaceKey`; two workspaces with the same filesystem path under different identities never see
    or reclaim each other's PTYs. Active (attached) terminals are never stolen.
  - In the desktop UI, when an already-open workspace receives a new connected `services` instance on
    reconnect (while ignoring the disconnected placeholder proxy during an outage), `Terminal` rebinds
    that workspace's open tabs to the new `services` with `reattach: true` and clears its per-workspace
    restore latch so remaining waiting keeper PTYs are listed and reopened.
- **Refreshing runtime preferences and environment on keeper attach.** On every connection,
  `performHandshake` carries only an explicit allowlist of non-secret runtime environment values in
  `orvlet-hello-ack.runtimeEnv` (`ORVLET_ENV`, `ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED`,
  `ORVLET_DYNAMIC_WORKFLOW_MODE`, `ORVLET_APPLICATION_RUN_ID`, `ORVLET_APP_VERSION`, and authoritative
  remote proxy keys `ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY`, `ORVLET_REMOTE_HTTP_PROXY`,
  `ORVLET_REMOTE_NO_PROXY`, validated by `helloAckMessageSchema`; non-allowlisted keys are ignored and
  no secrets are transmitted). When a keeper accepts a connection with `runtimeEnv`, it synchronously
  refreshes those allowlisted keys in the keeper process environment and mutable remote network config,
  updates dynamic presentation-surface and application-run-id lookups for subsequent agent launches,
  and triggers dynamic-workflow policy refresh (`refreshServiceRuntimePreferences`) so
  `IClientConfigService.getSnapshot()` and live workspace agents immediately reflect changed settings
  without restarting the keeper. Existing clients that omit `runtimeEnv` keep the keeper's current
  environment unchanged.

Verification: `packages/server/test/keeper.row1749.test.ts` (real processes: detached keeper, rejoin of
the same process, replacement of a half-open client, stale socket, idle and hard limits, stop, private
modes, ack-and-data in one write), `packages/server/test/connectKeeper.row1749.test.ts` (command and
handshake), `packages/services/test/terminalLocalReclaim.test.ts` (in-process live abandoned PTY
listing, scrollback replay without duplication, handle rotation, oldest-first concurrency, workspace
identity isolation, clean exit), `packages/server/test/keeperTerminalReclaim.test.ts` (end-to-end
keeper Unix-socket disconnect/reconnect PTY reclamation, scrollback replay, workspace isolation, and
`orvlet-hello-ack.runtimeEnv` preference refresh), `packages/ui/test/terminalRebindReconnect.test.ts`
(re-binding open terminal tabs with `reattach: true` on reconnect), `packages/ui/test/sshKeeperRejoin.row1749.test.ts` and
`packages/ui/test/sshKeeperRejoinWindow.row1749.test.tsx` (backoff, outcomes, the real window hook).
Real app (2026-10-31, `tests/fixtures/ssh-keeper-rejoin-real-app.row1749.mjs`, receipt
`docs/parity-workstreams/receipts/p10-owner-20261031/row1749/`): the desktop app on a disposable
profile connected through the SSH wizard to an unprivileged `sshd` on 127.0.0.1 (user-space, own host
key and config; recipe in the receipt). A remote task waited for approval; every sshd session was
killed and the listener stopped for about 9 s; the keeper kept the same pid, the app rejoined by
itself (about 19 s after the cut), showed "Rejoined <host>; your tasks kept running…", still showed
the waiting approval, and allowing it ran the command on the remote host. With the keeper killed
while away, the app showed "The remote process on <host> ended while you were away" with Open tasks.
Not covered: quitting and reopening the app then Reconnect, a real macOS sleep, replay of buffered
output while the task kept running, and a second machine (the host is this Mac and the same user).
Keeper socket paths must stay under the unix socket limit: the remote home folder plus
`/.orvlet/server/keeper/<key>.sock` must fit (the fixture needs a short scratch folder such as
`/private/tmp/ps`).

## Host requirements

The uploaded Node.js runtime (26.12.0, the official Linux build) links the host's C library,
`libstdc++`, `libgcc_s` and `libatomic.so.1`. Orvlet never installs system packages on a remote host
or into a container. Minimal images, such as plain `ubuntu:24.04` or Debian slim images, may lack
`libatomic.so.1`; the server then exits before the handshake. When the dynamic loader reports a missing
shared library, the connection error names that library first and says to install it on that host,
or to add it to the container image for a Dev Container or Docker workspace (for `libatomic.so.1`:
the `libatomic1` package on Debian or Ubuntu, `libatomic` on Fedora). The raw loader output stays
in the error's diagnostics.

## Docker terminals

A Docker remote workspace uses `DockerBackend` to connect to the selected, already-running
container. The desktop Host deploys and starts the remote Host through `docker exec`; it does not
create containers or pull images. The renderer uses the remote Host's `ITerminalService` over RPC,
so the shell and PTY belong to the container. Local workspaces continue to use their Local Host's
terminal service. The Docker exec stream reports completion after stdout and stderr close, preserving
final output for deploy and connection consumers. Because of that, no background process started by
a deploy command may keep the exec stream's stdin, stdout or stderr open: the install-root lock
holder runs its heartbeat with `/dev/null` as stdio, so releasing the lock closes the stream as soon
as the holder exits (before, the heartbeat's `sleep` kept the pipe open for up to 30 seconds and the
release timed out after 5 seconds, failing the Docker and Dev Container deploy). Cloud sandbox
executors are not supported.

## Host keys

The host key is verified before authentication on every connection and reconnection
(`specs/ssh-host-key-verification.md`): known keys from `/etc/ssh`, the user's `~/.ssh/known_hosts`
(read-only) and Orvlet's own store; an unknown key needs the user's confirmation of its fingerprint;
a changed or revoked key is refused. A Dev Container whose CLI runs on an SSH host uses the same
prompt for that host's key (`connectWithHostKeyConfirmation` retries with the confirmed fingerprint
on the nested `sshTarget`).

## Restart and reconnect

SSH, Docker and Dev Container workspaces (on macOS and Linux hosts; WSL is not offered on macOS,
see `specs/standalone-desktop.md`) come back after an app restart, and reconnect only to their exact
workspace identity (`workspaceIdentity?.trim() || workspacePath`):

- **Restart opens nothing.** Each saved entry in `lastWorkspaceSession` is restored as a
  disconnected tab under its own identity (`restorePersistedRemoteWorkspaceSessions`). No
  connection, deploy or shell starts until the user presses **Reconnect** in the sidebar (or the
  workspace is opened from remote history). Saved entries hold the target snapshot, identity and
  last result only: no password, passphrase, confirmed host-key fingerprint, command, terminal
  input or output.
- **The host key is checked again.** Reconnecting rebuilds the target from the snapshot plus the
  secure credential store, so the one-shot `confirmedHostKeys` answer of the earlier session is not
  reused: a key stored in Orvlet's store connects without a prompt, an unknown key asks again and a
  changed or revoked key is refused before authentication. The tab then stays disconnected and the
  entry records `lastConnectionStatus: "failed"` with the readable error.
- **Same identity or nothing.** After the connection is up, the saved folder is resolved on the host
  (`fileService.resolvePath`). If the canonical folder gives the same identity, the restored tab
  (same identity, same tab) receives the new `remoteSessionId`, and the saved entry is marked
  connected under the same identity. If the folder now resolves to a different identity (for
  example the saved folder became a symbolic link to another folder), Orvlet closes the new
  session, keeps the tab disconnected and the entry under its saved identity, and reports: "<saved>
  now resolves to <canonical> on this host. Orvlet did not reconnect, because that is a different
  workspace. Open <canonical> with Remote connection to use it." If closing that new session fails
  too, the failure is logged and this readable message is still what the entry records and the
  toast shows. It never creates a second tab or entry for a reconnect.
- **SSH host groups.** Pressing **Reconnect** on an SSH workspace also reconnects the other SSH
  workspaces of the same SSH connection that are open as disconnected tabs (same user, host, port,
  authentication and jump route: `buildSshRemoteHostKey`), so they share one connected Host
  (`collectSshReconnectGroup` and `reconnectRemoteWorkspaceGroup` in
  `packages/ui/src/root/useRemoteWorkspaceHistory.ts`). The pressed workspace connects first; the
  others reuse its credentials only after its Host is ready, are not activated, and fail on their
  own. Each of them is reconnected under its own saved identity, tab and entry, with the same
  "same identity or nothing" rule. Docker and Dev Container reconnects touch only the pressed
  workspace; a Dev Container first asks to start the container, and declining connects nothing.
- **Equal paths never merge.** Apart from that SSH host group, a reconnect touches only the tab
  and entry with its identity. A local workspace, another SSH host, port or user, another Docker
  container, or a Dev Container with the same folder path is never part of an SSH host group and is
  not connected, updated, kept open or revived by a reconnect. If the user closes the reconnecting
  tab before the connection is ready, the new session is closed even when another workspace with
  the same path is still open. The sidebar row tooltip of a remote workspace shows every part of
  its identity, so two workspaces with the same path never show the same details: the SSH user,
  host and port (and alias); the Docker container; or the Dev Container's execution host (This Mac,
  or the SSH user, host and port) and its project folder on that host; plus the folder path
  (`packages/ui/src/lib/remoteWorkspaceTooltipDetails.ts`).
- **Shell continuity and non-keeper cleanup.** For non-keeper remote sessions (Docker, Dev Container,
  or SSH with `ORVLET_SSH_KEEPER=0`), remote shells belong to the remote Host and end when its
  connection closes (app quit included); a terminal opened after reconnecting is a new shell on the
  same host, container and folder, and nothing typed before the restart runs again. For SSH keeper
  connections, live shells still running inside the keeper when the app reconnects are reclaimed with
  their retained in-memory scrollback (`Keeping tasks running while disconnected`, above) under their
  exact workspace identity; once the keeper has ended, a new shell opens instead and nothing is
  re-executed.

## Known gaps

- WSL targets exist only on Windows and cannot run on macOS. Real Docker terminal acceptance was not
  run here because Docker is not installed on the verification Mac (no Docker, Podman, Colima or
  Lima). So it is unverified on a real daemon whether `docker exec` waits for orphaned pipe holders,
  and whether the remote server inside a container ends when the window Local Host process is killed
  instead of quitting; no real Dev Container was started either.
- The restart tests below run, in one Node process, the production renderer hook
  (`useRemoteWorkspaceHistory`, rendered in a DOM: the sidebar Reconnect handler and the connection
  dialog's connect and choose-folder handlers), Main's remote IPC handlers
  (`registerRemoteIpcHandlers`: payload validation, bind, dispose and Forget stored key) and the
  window Host's connection registry with the real remote backends. Main's remote session manager
  (`desktopRemoteSessions.ts`), the message transport to the window Local Host process and the
  renderer's MessagePort registration are replaced by direct calls; they are covered only by a real
  app run. The SSH host is this Mac over loopback, not a Linux host.
- The local-shell part of "local, SSH or container shells" is owned by
  `specs/persistent-terminals.md`: a local workspace is restored as its own local tab keyed by its
  path and is never merged with a remote workspace of the same path (tests below); its shells end
  with the window's Local Host unless Keep terminals running after quit is on.

## Verification

Node.js runtime on demand: `tests/remote-node-runtime-on-demand.test.ts` (always runs; manifest
validation, the signed SHASUMS256.txt evidence with `gpgv` when installed, loopback-mirror download,
checksum/size/redirect refusals, cache reuse offline, Work offline refusal, version update, deploy
wiring), `packages/ui/test/remoteConnectionLogNodeDownload.test.ts` (the connection log), and
`tests/remote-node-runtime-colima-ssh.test.ts` (opt-in: `ORVLET_TEST_COLIMA_SSH=1` with a Colima
Docker daemon and `ORVLET_TEST_NODE_MIRROR_DIR` holding the official linux-arm64 archive; real
OpenSSH in an ubuntu:24.04 container, release without `node/`, one mirror request, a second fresh
host reuses the cache).

`tests/ssh-remote-session.test.ts` (opt-in: `ORVLET_TEST_SSHD=1`, needs the built remote asset
release) starts `/usr/sbin/sshd` unprivileged on 127.0.0.1 with its own host key, authorized key and
a scratch HOME set for the session (`SetEnv HOME=…`), so neither `~/.ssh` nor `~/.orvlet` is used,
and the user's SSH agent is not offered. Through `createRemoteBackend` and `connectRemote` it detects
`darwin-arm64`, deploys this branch's release over SFTP into the session HOME, starts the server and
handshakes, reads a file and the Git repository of the remote workspace, exercises remote terminal
command output and PTY resize through `ITerminalService`, runs an agent task whose answer comes from a
scripted model on 127.0.0.1, and in a Full access session has the remote agent run Bash (`uname`,
`pwd`) and Write in the remote workspace. The "remote" host is the same Mac, so this is not evidence
for a Linux host or a real network.

`tests/docker-remote-terminal-v153-row-234.test.ts` (opt-in) uses the production Docker backend with
an image already installed on the machine, deploys the local remote asset release into a disposable
container on `--network=none`, then checks terminal output and PTY resize. It uses `--pull=never` and
removes the container after the run. Run it with:

```sh
ORVLET_TEST_DOCKER=1 ORVLET_TEST_DOCKER_IMAGE=my-preinstalled-linux-image pnpm exec tsx --test tests/docker-remote-terminal-v153-row-234.test.ts
```

Restart and reconnect:

- `packages/ui/test/remoteShellReconnectIdentity.row816.test.ts` (always runs): a local folder, two
  SSH hosts, a Docker container and a Dev Container with the same path restore as five
  disconnected tabs and connect nothing; SSH, Docker and Dev Container reconnects update only the
  restored tab of their identity; a folder that now resolves elsewhere is refused with the message
  above, also when closing the new session fails; a tab closed while reconnecting is not kept open
  by another tab with the same path; a Dev Container's SSH host key is confirmed like an SSH host's,
  and a changed key is never offered; no confirmed fingerprint or secret is saved; the sidebar
  tooltip names each connection, and twelve workspaces with one path and twelve identities (SSH
  ports and users, containers, Dev Containers on this Mac with different project folders, on one
  SSH host through different ports and users) never show the same tooltip.
- `packages/ui/test/remoteWorkspaceSidebarReconnect.row816.test.tsx` (always runs) renders the real
  `useRemoteWorkspaceHistory` hook (`packages/ui/test/remoteWorkspaceWindowHarness.row816.tsx`) and
  presses the sidebar Reconnect (`handleReconnectRemoteWorkspace(workspaceKey)`) with a recorded
  preload bridge that delivers each session's service port after `connectRemote` returns: after a
  restart nothing connects; Reconnect on an SSH workspace reconnects it first and then the other
  disconnected workspace of the same SSH connection with the first one's credential (its own is not
  read), each under its own identity and restored tab, activating only the pressed one; another
  port, another host, the container, the Dev Container and the local folder stay disconnected; a
  Dev Container asks to start the container and, for an unknown SSH host key, to trust it
  (declining either connects nothing; confirming retries with exactly that fingerprint, which is not
  saved); a folder that resolves elsewhere is refused through this path even when the dispose IPC
  fails; a session Main reports closed leaves the row disconnected and Reconnect brings back the
  same row.
- `tests/remote-shell-restart-reconnect.row816.test.ts` (opt-in) runs app restarts against real
  servers, with the renderer hook above, Main's real remote IPC handlers and the window Host's
  connection registry (see "Known gaps"): with `ORVLET_TEST_SSHD=1`, two unprivileged loopback sshd
  hosts serve the same folder, host A also a second folder; after a restart nothing connects, the
  sidebar Reconnect on host A reuses the stored key without a prompt and reconnects both host A
  workspaces (each runs its shell in its own folder on host A), the new shell runs on the right host
  in the saved folder, the shell typed before the restart ended at quit and its command did not run
  again, host B is never contacted; a rotated host key is refused before authentication without a
  prompt and host A's other workspace is not tried; Forget stored key through
  `IPlatformService.forgetSshHostKey` and Main removes the stored key, after which the key is asked
  for again, declining connects nothing and confirming reconnects both host A workspaces with one
  prompt; a saved folder turned into a link to another folder is refused and its new session is
  closed through Main. With `ORVLET_TEST_DOCKER=1 ORVLET_TEST_DOCKER_IMAGE=<local image>` the same
  restart runs against two disposable containers and also checks that the Orvlet remote server in
  the container ends at quit. `ORVLET_TEST_DOCKER_SHIM=1` runs the Docker connection path against a
  `docker` stand-in whose containers are folders on this Mac (connection, deploy, remote server and
  its end at quit, PTY and reconnect; not container isolation). `ORVLET_TEST_REMOTE_RELEASE_VERSION`
  selects an existing local release when the current one is not built.
- `packages/server/test/remoteDeployLockStdio.row816.test.ts`: the install-root lock releases at
  once through an exec stream that closes only after stdout and stderr close, and leaves no
  heartbeat behind; with `ORVLET_TEST_SSHD=1` also over a real SSH channel, where nothing of the
  holder's process group (scripts, heartbeat or its `sleep`) is left on the host after release.
- Local shells: `packages/services/test/terminalHost.test.ts` ("the terminal service reattaches a
  background terminal with its scrollback", `specs/persistent-terminals.md`).

## Renderer workspace target projection

The App's existing workspace RPC target keeps workspace identity normalized by trimming it. A remoteSessionId is an opaque owner lease: use trimming only to decide whether it is absent, and carry every byte of a nonempty active or explicit lease unchanged. Preserve the existing active-target precedence, explicit fallback and remoteTarget reference. A matching filesystem path or a missing lease does not turn a remote workspace into a local authoring target. This projection does not invent authentication or change remote-session generation, nor does it claim to change normalization in other existing protocol schemas.

## CLI protocol session listing and storage identity isolation

Persisted sessions in SQLite (`apps/orvlet-cli/packages/adapters/src/storage/session-store/repositories/sessions.ts`) and Orvlet Protocol `session/list` (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/server-operations.ts`, `session-mapper.ts`) enforce the canonical workspace identity rule (`workspaceIdentity?.trim() || workspacePath`) end to end:

- **Unscoped and exact-ID listing preserve stored identities.** When `session/list` omits `workspace` (global unscoped listing or exact `sessionIds` lookup), every returned persisted session constructs its `OrvletWorkspaceRef` through the same identity-preserving helper used by cold resume (`buildPersistedSessionWorkspaceRef`), carrying `session.workspaceID` into both `workspaceIdentity` and `workspaceKey` alongside `workspacePath: session.path ?? session.directory`. Two remote hosts and a local workspace sharing the same filesystem path remain three distinct identities and bind strictly to their own workspace on subsequent `session/resume`. `mapSessionInfo` also refuses to strip a persisted non-path `session.workspaceID` if a path-only workspace reference is supplied.
- **Scoped listing filters by canonical workspace identity in SQLite before `ORDER BY` and `LIMIT`.** When `session/list` includes `workspace`, the canonical workspace identity predicate is pushed into `store.listSessions` before `ORDER BY time_updated DESC, id DESC LIMIT ?`:
  - A remote workspace query (non-empty `workspaceIdentity` distinct from `directory`) matches strictly rows whose trimmed `workspace_id` equals that identity (and matching `directory`), never merging local rows or other remote workspaces sharing the same path.
  - A local workspace query (`workspaceIdentity` omitted/empty or equal to `directory`) matches rows whose canonical SQLite identity `coalesce(nullif(trim(workspace_id, ' ' || char(9) || char(10) || char(13)), ''), nullif(path, ''), directory)` equals `directory`, preserving legacy `NULL`/empty/whitespace `workspace_id` rows alongside explicit local-path `workspace_id` rows while excluding remote rows sharing that path.
  - Interleaved same-path histories therefore never hide a workspace's older sessions behind another workspace's newer rows across `limit: 1` or the default 50-row page boundary.
- **Verification:** `apps/orvlet-cli/packages/bootstrap/test/session-list-workspace-identity.test.ts` covers two remote hosts plus one local workspace sharing the exact same filesystem path across unscoped listings, exact-`sessionIds` listings, resume bindings, legacy/explicit local rows, `limit: 1`, and across the 50-row page boundary.
