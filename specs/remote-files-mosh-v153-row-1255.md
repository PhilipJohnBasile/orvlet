# Remote Files Mosh transport (v153 row 1255)

## Behavior

A user may choose SSH or Mosh for a Remote Files terminal. SSH remains the default and keeps the existing reconnect/backoff and tmux/screen behavior. Mosh is available only when an executable local `mosh-client` and a remote `mosh-server` are found. Orvlet installs neither one.

The Local Host owns each terminal transport, its session ID, stream events, and process cleanup. To start Mosh, it uses the already connected, host-key-verified SSH session to run the discovered remote `mosh-server` with bounded startup time and output. It accepts only the standard `MOSH CONNECT <port> <22-byte-base64-key>` startup record, then passes the endpoint host, port, and key to the discovered local `mosh-client`. The session key stays in Local Host memory and the client's `MOSH_KEY` environment; it is never sent to the renderer, command arguments, persistent storage, or logs. No new SSH authentication path is introduced.

The Local Host starts `mosh-client` inside a PTY so terminal input, output, and resize remain compatible with the existing terminal event contract. The Mosh UDP client handles network loss and client address changes while that process stays alive; SSH shells continue to use the existing connection reattachment path. Mosh shells are not marked reconnecting merely because the bootstrap SSH connection reconnects. Closing the terminal or disconnecting its owning Remote Files session disposes the local client process. Since a forcibly closed client can leave a detached server process, Orvlet sets `MOSH_SERVER_NETWORK_TMOUT=604800` so an unreachable Mosh server session expires after one week. Persistent mode starts the remote shell under the already detected tmux or screen session and retains the existing OSC 7 folder tracking behavior.

Both Mosh programs refuse to run without a UTF-8 locale, and a non-interactive SSH command or a GUI app usually has none. Orvlet therefore passes one locale to both: the Host's own `LC_ALL`, `LC_CTYPE` or `LANG` when it names UTF-8 (a strict `[A-Za-z0-9_.@-]` value), else `en_US.UTF-8`. The server receives it as `mosh-server new … -l LC_ALL=<locale>`, the client as `LC_ALL` in its environment. The server probe runs `command -v mosh-server` and then checks `/opt/homebrew/bin/mosh-server` and `/usr/local/bin/mosh-server`, because a non-interactive SSH PATH omits Homebrew. A failed start reports mosh-server's own stderr explanation: one line, control characters removed, at most 300 characters, bounded to 1 KiB of capture. The connect record and key are never on stderr.

Closing a Mosh terminal sends the client SIGHUP. Over the current SSH connection, it also stops the detached server whose PID the server printed (`[mosh-server detached, pid = N]`). The stop command signals that PID only if `ps` still names a `mosh-server` process, so a recycled PID is never signalled. It is bounded to 2 seconds. In persistent mode the same close also ends the terminal's tmux or screen session (bounded the same way).

A Mosh terminal can also end without a close: the remote shell exits, or mosh-client crashes or is killed. The session key is gone with the client, so nothing can resume that Mosh session. The Local Host therefore runs the same bounded, PID-guarded server stop (and, in persistent mode, the multiplexer session stop) from the client's exit path over the session's current SSH connection. While that connection is reconnecting, the stop is queued for the session and runs once on the next reattach. It is dropped if the session closes first. A Mosh start that fails after the server detached (for example, mosh-client does not spawn) also stops that server. When the SSH connection never returns, the server's one-week network timeout remains the backstop.

Mosh uses direct UDP from this Mac to the server's advertised port; the SSH connection only authenticates and starts `mosh-server`. The server's firewall and network must allow the chosen Mosh UDP port. A Mosh startup, local process, or UDP failure is reported to the terminal and never silently falls back to SSH. The user can select SSH explicitly after a failed Mosh attempt. The existing SSH path remains fully available when either Mosh binary is absent.

## Ownership and ordering

`IRemoteFilesService.openShell` is the validated command boundary. The Local Host's `RemoteShells` remains the single mutable owner:

1. Validate the session, requested transport, terminal dimensions, and Mosh prerequisites.
2. For Mosh, launch `mosh-server` through the verified SSH client, limiting bootstrap time and bytes; parse and validate the connect record.
3. Start `mosh-client` in a PTY with only the runtime environment needed for the terminal and its temporary Mosh key.
4. Bind PTY data/exit events to the existing per-shell events; route write and resize commands to the PTY.
5. On any startup failure, kill the partially started PTY, discard the session key, and remove the shell owner entry. On close/disconnect, terminate the PTY and do not retain a key for resume.
6. Ignore SSH `connectionLost`/`reattach` for a live Mosh shell; Mosh itself owns network roaming. A lost SSH control session still updates the Remote Files connection independently.

The Mosh server shell's persistence is scoped to the selected terminal and its remote multiplexer. The Mosh key is per-session and is never persisted, so reopening a closed terminal creates a new Mosh session. This is separate from the existing automatic SSH reconnect state machine.

## Bounds and failure semantics

- The `mosh-server` startup capture is limited to 10 seconds and 4 KiB; an uncontacted or disconnected server session expires after one week.
- The connect record must contain a port from 1 through 65535 and a base64 key decoding to exactly 16 bytes. Other or missing records fail startup.
- `mosh-client` is located without downloading or installing packages. Absence reports that Mosh is unavailable and leaves SSH usable.
- The local PTY process is killed if shell setup, server bootstrap, or Mosh client startup fails; no fallback silently changes the selected transport.
- The UDP path is direct. A network that blocks Mosh UDP is reported as a Mosh terminal failure; SSH remains selectable.

## Migration

This adds an optional `transport: "ssh" | "mosh"` argument to the existing runtime-validated `openShell` RPC and a user-visible transport selection. Existing clients omitting the field continue to open SSH shells. No endpoint format, saved profile, or persisted session format changes.

## Verification scope

Live acceptance (2026-10-11, `tests/remote-files-mosh-live-row-1255.test.ts`, `ORVLET_TEST_SSHD=1 ORVLET_TEST_MOSH=1`). It runs Homebrew mosh 1.4.0 through a throwaway unprivileged sshd: temp folder, own port and host key, a test key pair, the SSH agent removed, and neither `~/.ssh` nor the system sshd touched. The test covers:

- three Mosh shells and one SSH shell on one SSH connection, each with its own state;
- a suspended mosh-server (SIGSTOP/SIGCONT) with input typed during the outage and delivered afterwards;
- a killed SSH bootstrap connection that the Mosh shells survive while the Host reconnects;
- closing, after which no mosh-server or mosh-client started by the test remains;
- a SIGKILLed mosh-client: the terminal ends and its detached mosh-server is stopped without any close call (this step fails without the exit-path stop);
- persistent mode under the server's GNU screen (`/usr/bin/screen` 4.00.03; this Mac has no tmux): the shell runs in an `orvlet-<id>` screen session, which with its shell state outlives a SIGKILLed mosh-server, and closing the terminal ends it.

The Electron fixture `tests/fixtures/remote-files-mosh-electron.row1255.mjs` drives the Remote Files UI in the built desktop app on a disposable home with the mock keychain. It saves the SFTP connection in the form and trusts the host key in the app dialog after checking that the dialog shows the test server's fingerprint. It presses Check Mosh, selects "Mosh (UDP roaming)" and opens the terminal three times: plain Mosh (typed input runs under the terminal's own mosh-server, and Hide terminal ends client and server), Mosh + screen (the label reads "Mosh + screen (UDP roaming)", and Hide terminal also ends the screen session), and a killed mosh-client under an open terminal (the Host stops its server).

The first live runs found that the Homebrew server was not detected and that mosh-server refused to start without a UTF-8 locale. Both are fixed above. The test waits for the Host to report the SSH session reconnecting and then connected again before it closes the shells, so the close-time server stop runs over the reconnected connection. It counts mosh-server processes only after the set is exactly three and unchanged for one second, because `mosh-server new` briefly shows a launching parent and a pre-exec child under the same name.

Executed (2026-10-11, Apple M5 Max, macOS 27, Homebrew mosh 1.4.0, loopback only): four live runs. Run 1 failed on the transient-process count (6 PIDs seen instead of 3); runs 2–4 after the counting fix passed (about 11 s each): three detached servers, the `Last contact 6 seconds ago` banner during the SIGSTOP outage, the typed command delivered after SIGCONT, two sshd connection processes killed, Host statuses `reconnecting` then `connected`, and no mosh-server or mosh-client left (also checked with `pgrep -x` afterwards). The focused Mosh unit suites pass (22/22). Results are in `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1255/README.md`.

Executed afterwards (same day): live run 6 with the client-crash and screen steps passed (about 22 s); the same test without the exit-path stop failed at "the orphan mosh-server to be stopped". The Electron fixture passed on a desktop build of commit 1cbc3b76.

Not covered: a real network change between two interfaces (client roaming, an owner-present step), a remote Linux host, a Mosh UDP path through a real network or firewall, and persistent mode under tmux (not installed on this Mac).


Focused tests cover direct address resolution, strict server bootstrap parsing, key redaction, the `RemoteShells` owner/reconnect boundary and PTY event/write/resize/close lifecycle with a fake Mosh client process, plus the existing real-sshd SSH shell/reconnect path. A full live Mosh acceptance requires both binaries and a reachable UDP port; source and fake-process tests do not qualify that external runtime gate.
