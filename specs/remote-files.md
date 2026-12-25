# Remote Files

One workspace view, **Remote Files** (command palette: **Open Remote Files**), for working with files
on other machines without opening a remote workspace: browse SFTP, WebDAV, S3-compatible and FTP
servers, transfer
files, preview and apply folder synchronization, keep folders in sync in the background, publish a
project's changed files, rename files in bulk, and forward ports over SSH. Everything runs in the
window's Local Host (`IRemoteFilesService`, implementation `packages/server/src/remote/files/`);
the renderer only calls the service. No vendor account or cloud API is involved.

This document supersedes the plans in `multi-protocol-transfer.md`, `remote-file-browser.md`,
`folder-sync.md`, `dual-pane-file-sync.md`, `project-publishing.md`,
`portable-connection-profiles.md` and the batch-rename and port-forwarding parts of
`advanced-terminal-automation.md`.

## Endpoints (connection profiles)

- An endpoint is `sftp` (host, port, user, private key path or the SSH agent, optional password,
  optional jump hosts in `ssh -J` syntax), `webdav` (an `http://` or `https://` base URL, optional
  user and password), `s3` (an S3-compatible service: endpoint URL, region, bucket and access key
  ID; the secret access key is the password) or `ftp` (host, port 21 by default, optional user and
  password; anonymous without a user). Endpoints are stored by the Host in `~/.orvlet/remote-files/endpoints.json`
  (0600) **without passwords**. A password is typed when connecting and optionally remembered in
  the secure credential store under `remote-files:<endpointId>:password` (the renderer's existing
  credential service; never in the endpoints file or logs).
- **S3** (`packages/server/src/remote/files/s3FileSystem.ts`) speaks the S3 REST API with
  path-style addressing (`<endpoint>/<bucket>/<key>`) and Signature Version 4 (`s3SigV4.ts`, uploads
  signed with `UNSIGNED-PAYLOAD`). S3 needs each upload's length up front, so an upload is first
  spooled to a private temporary file on this Mac (removed afterwards) and then streamed. It works with any
  S3-compatible service the user points it at (AWS, a NAS, MinIO); no vendor SDK or account API is
  used. Folders are key prefixes: listing is `ListObjectsV2` with `delimiter=/` (continuation
  tokens followed), a new folder writes an empty `<prefix>/` marker, a download is `GetObject`, an
  upload is one `PutObject` (an S3 object appears only when complete, so no partial name is used),
  a rename is `CopyObject` then `DeleteObject` (refused when the target exists unless replacing),
  and a folder delete deletes every key under its prefix. Plain `http://` is allowed only for
  loopback and private network addresses. Files above 5 GiB (the single-PUT limit) are refused:
  before spooling when the source's size is known, and otherwise as soon as the spooled bytes pass
  the limit (the spool stops there and is removed). Listings are bounded: at most 10,000 pages and
  100,000 keys per listing, and a continuation token the server repeats ends the listing with an
  error instead of looping. S3 `ListObjectsV2` requires `NextContinuationToken` when
  `IsTruncated` is true ([AWS API reference](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html));
  a missing or whitespace-only token fails the listing instead of treating an incomplete page as
  the complete result. A non-truncated empty page remains a valid result.
  An object's modification time is its upload time (S3 does not keep the source file's time). The
  connection is checked with one listing when connecting; the secret access key is required.
- **FTP** (`packages/server/src/remote/files/ftpFileSystem.ts`) is plain FTP with passive mode
  (`EPSV`, falling back to `PASV`), binary transfers, `MLSD` listings (falling back to `LIST`),
  `STOR` to the partial name then `RNFR`/`RNTO`, `MKD` and `DELE`/`RMD` (folders recursively);
  sizes and times come from the listing (a listing without a size fact leaves the size unknown,
  which is not the same as 0). One command runs at a time on the control connection. Without a
  user name the login is anonymous.
  - **Replacing a file.** Many servers refuse to rename over an existing file, so the existing file
    is first renamed aside (`.<name>.orvlet-partial-replaced-<id>`), then the upload is renamed into
    place, and only then is the aside copy deleted. If the rename into place fails, the aside copy
    is renamed back; if that also fails, both names are kept and the error names them. The
    uploaded partial file is never deleted before the destination is safe. If the server refuses to
    delete the aside copy after a successful replace, the transfer still succeeds and the Host log
    names the leftover copy. Orvlet's own names (a leading dot, then `.orvlet-partial-` later in
    the name, like `.report.pdf.orvlet-partial-1a2b3c4d`) are hidden from Remote Files listings
    (every connection kind); a user's file that merely contains `.orvlet-partial-` (such as
    `notes.orvlet-partial-v2.txt`) is shown there. Sync and the protected-path rules stay
    conservative and still skip every name containing the marker. Deleting a folder also deletes the hidden entries in
    it (otherwise the folder could not be removed), and an error about a hidden entry names its
    full path.
  - **Downloads are complete or fail.** A download ends successfully only when the data connection
    has closed, the server's final reply is `226`/`250`, and the byte count equals the size the
    listing gave (when it gave a size; an unknown size, or a file the listing does not show, skips
    the count check and relies on the final reply). `426`, `451`, any other reply, a
    data-connection error or a short count fails the transfer; the file on this Mac is written to a
    partial name and renamed into place only on success, so a truncated download never looks
    complete. A download refused before any data (`550`, not a file, a passive-mode failure)
    fails that transfer through its result; it never becomes an unhandled stream error.
  - **Replies out of step close the connection.** FTP replies carry no command id, so a stray reply
    can only be recognized by its code. Every command has the success codes RFC 959 allows for it
    (for example `257` for `PWD` and `MKD`, `229` for `EPSV`, `125`/`150` to start a transfer,
    `226`/`250` to end one); an error reply (`4xx`/`5xx`) always fits. A reply whose code does not
    fit its command means replies are out of step: the connection is closed, that action fails
    with this reason, and the next action reconnects. This cannot catch a stray reply whose code
    happens to fit (a stray `200` before `TYPE`), so the connection is also closed:
    - after a transfer that failed or was cancelled once it had started (the server's final reply
      was not read), so its late `226`/`426` cannot answer a later command;
    - before an action, when a reply nobody asked for is already waiting (a `NOOP` answered twice);
    - on any `421` (the server is closing the connection), whenever it arrives.
    A `NOOP` answered with anything but `200` closes the connection. `EPSV` is turned off for the
    session only when the server refuses it with a `5xx` reply; any other failure leaves it on.
  - **Cancelling.** A download cancelled before its `RETR` is sent never sends it; the cancel
    listener is attached before `RETR`, so a cancel at any later moment stops the data connection.
    A copy that stops for any reason (cancelled, or the destination refused to write) destroys the
    source stream it opened, so an unread download never keeps the connection busy.
  - **Closing.** After the user disconnects, a reconnect that was in progress closes the connection
    it opened instead of keeping it, and queued actions fail without running.
  - **Idle connections and reconnection.** While the connection is idle the Host sends `NOOP` every
    20 seconds, so servers with idle timeouts keep it. A command waits at most 30 seconds for its
    reply; while a transfer runs the control connection has no reply timeout (the transfer can
    take as long as it needs) and the data connection instead fails after 60 seconds without any
    bytes. When the control connection is lost (the server closed it, a timeout, or the network),
    the session shows **reconnecting**; the next action reconnects once with the user name and
    password given at connect time (kept only in the Host's memory for that session), and the
    session shows **connected** again (the "Reconnected." note clears after 5 seconds; a later
    reconnect restarts that one timer per connection instead of adding another), or
    **failed** with the reason. Nothing reconnects in the background and a failed attempt is not
    repeated until the next action. A connection lost while connecting (for example a hostile
    reply to the first `PWD`) fails the connect with that reason instead of opening a session.
  - **Hostile servers are bounded.** A reply line is at most 8 KiB, unparsed control data at most
    64 KiB, a multi-line reply at most 1,000 lines, and a listing at most 16 MiB and 100,000
    entries; a server that exceeds a bound fails the command and the connection is closed.
  - **Private networks only.** FTP sends the password in clear text, so an FTP endpoint must be on
    a loopback or private network address (an address typed when saving is checked then; a host
    name is checked after it is resolved, when connecting); FTPS is not supported. A passive data
    address other than the control connection's host is ignored (the control host is used), so a
    server cannot redirect data connections elsewhere.
- **Credentials**: the S3 secret access key and FTP and WebDAV passwords follow the same rule as
  SFTP passwords: typed when connecting, optionally remembered in the secure credential store,
  never in the endpoints file or logs. As for WebDAV, a background sync job of an S3 endpoint, or
  of an FTP endpoint with a user name, runs only while that endpoint is connected.
- **Connection form**: the kind switch offers SFTP (SSH), WebDAV, S3 and FTP. S3 asks for the
  service URL, bucket, region and access key ID, and the connect prompt asks for the secret access
  key; FTP asks for host, port (21) and an optional user name, and says it works only on this Mac
  and private networks. Switching kinds swaps a default port (22, 21) and keeps a typed one. A
  refused S3 signature or FTP login opens the password prompt again.
- SFTP uses the same SSH path as remote workspaces (`connectSshClient`/`openSshJumpRoute`), so the
  host key of the server and of every jump host is verified (`ssh-host-key-verification.md`). The
  view asks to trust an unknown key with its fingerprint and retries with that exact answer;
  a changed key is refused.
- **Agent forwarding** is off by default. An SFTP endpoint with **Forward my SSH agent** set
  requests `auth-agent@openssh.com` on its shells, so `ssh`/`git` on the server can use the keys of
  the local agent (`SSH_AUTH_SOCK`) without copying them; it is never requested on jump hosts, and
  connecting fails with a clear message when no agent is running. The form warns that the server's
  administrators can use the agent while connected. With forwarding on, **Agent to forward** picks
  *My SSH agent* (default) or *Orvlet Secure Enclave keys*; the latter uses Orvlet's Main-owned
  Secure Enclave agent for both login and forwarding, and fails closed when that agent is not
  running (specs/ssh-agent-secure-enclave-v153-row-1155.md).
- WebDAV uses `PROPFIND` (Depth 1), `GET`, `PUT`, `MKCOL`, `DELETE` and `MOVE` with Basic
  authentication when a user is set. Plain `http://` is allowed only for loopback and private
  network addresses; a public host needs `https://`. Redirects are not followed.

## Untrusted servers

A server's listing is untrusted input. Every name from a listing (SFTP, WebDAV, this Mac) must be
a single path segment: non-empty, not `.` or `..`, and without `/`, `\` or NUL; other names are
dropped from the listing. A WebDAV entry is used only if its href is a direct child of the listed
folder. Relative paths built from names are checked segment by segment before they are joined.
Every write, rename or delete on this Mac during a transfer, sync, sync trash move or publish must
stay inside its chosen root: folders are created one level at a time without following symbolic
links, an existing symbolic link on the way or at the destination is refused, and the resolved
parent must be inside the real path of the root. Temporary files are created exclusively without
following links, and the parent's real path is checked again right before the final rename.

Folders on this Mac are usually case-insensitive (APFS), so ignore rules compare names without
regard to case or Unicode normalization (NFC/NFD). Some paths are protected regardless of ignore
rules and are never written, replaced or deleted by a download, sync, job or publish: any segment
that folds to `.git` or `.orvlet-sync-trash`, and Orvlet's partial/staging names
(`.orvlet-partial-`). When two paths in a sync differ only in case or Unicode form (for example
`NOTES.txt` and `Notes.txt` on the server and `notes.txt` here), all of them are reported as a
conflict and none is copied or deleted, so the plan settles. A staged file left by a failed copy is
removed. Imported connection profiles never keep **Forward
my SSH agent** (the user turns it on again per connection). The Host exposes only the public
methods of `IRemoteFilesService` and validates their arguments at runtime.

## Browsing and transfers

- Two panes: **This Mac** (starts in the workspace folder, or the home folder) and the connected
  endpoint (starts in the remote home folder for SFTP, the base URL path for WebDAV). Folders open
  on double click; a path field accepts a typed path; **Up** goes to the parent.
- **Upload** (local selection → remote folder) and **Download** (remote selection → local folder)
  add transfers to one queue per Host. Folders transfer recursively. Each transfer shows bytes
  done, total, speed and state (`queued`, `running`, `done`, `failed`, `cancelled`); **Cancel**
  stops a queued or running transfer. At most two transfers run at once.
  **Retry** (`retryTransfer`) re-queues a failed or cancelled transfer under the same id: files
  that finished before the stop stay done and are not copied again (so the `rename` conflict policy
  cannot create duplicates), the interrupted file starts over, and the byte count keeps the
  finished files. Only a failed or cancelled transfer can be retried. The queue is per Host and
  per session; a retry uses the same session id, so the same host and path under two connection
  identities never merge, and a closed connection fails the retry with "The connection was closed.".
- **Conflicts**: `overwrite`, `skip` or `rename` (`name (1).ext`) when the destination exists,
  chosen per batch. Every file is written to a temporary name in the destination folder
  (`.name.orvlet-partial-<id>`) and renamed into place only after it is complete, so a failed or
  cancelled transfer never leaves a truncated file under the real name.
- New folder, rename and delete act on the selected entry of either pane, after a confirmation for
  delete. Local deletes move the entry into `~/.orvlet/remote-files/trash/<time>/` (the result
  names that folder); remote deletes are permanent and the confirmation says so.

## Folder synchronization (preview, then apply)

- A sync compares a local folder and a remote folder (either side may also be a second local
  folder, which is the dual-pane local compare). Direction: **upload** (local → remote),
  **download** (remote → local) or **two-way**. Ignore rules (default `.git`, `node_modules`,
  `.DS_Store`, `*.tmp`) exclude paths on both sides. **Delete orphans** is off by default.
- **Preview** lists every file with its action (`create`, `update`, `delete`, `conflict`, `skip`)
  and reason, and the bytes to transfer. Nothing is written by a preview.
- **Apply** executes exactly the previewed plan (by plan id; a plan older than 10 minutes or from
  another session is refused and must be previewed again). Before writing each file it checks that
  the source still has the previewed size and time; a changed file is reported as skipped, not
  copied. Writes are atomic per file (temporary name + rename). Files that would be overwritten or
  deleted are first moved into a sync trash on the same side (`.orvlet-sync-trash/<run id>/` under
  the synced root), so every apply can be undone by moving them back; the result lists the trash
  folder. The trash is itself ignored by later syncs.
- **Two-way** uses the state recorded after the previous successful run of the same pair
  (`~/.orvlet/remote-files/sync-state/<pair hash>.json`): a file changed on one side only is
  copied to the other; a file deleted on one side and unchanged on the other is deleted (to the
  trash) only when **Delete orphans** is on; a file changed on both sides is a **conflict**,
  resolved by the job's rule: `skip` (default, reported), `newer` (newer modification time wins) or
  `local`/`remote` (that side wins). The first two-way run has no state, so files present on only
  one side are copied and different files on both sides are conflicts.

## Background sync jobs

- A sync can be saved as a **job** (name, both folders, direction, rules, conflict rule) in
  `~/.orvlet/remote-files/jobs.json`. A job can be run on demand or on a schedule: every N minutes
  (5 to 1440) while Orvlet is running, only between optional start and end hours, with an optional
  bandwidth limit in KB/s applied to its transfers. Scheduled runs apply without a preview only
  for jobs the user created with **Run automatically** switched on; the job keeps its last result
  (time, counts, errors, trash folder) for the view. A job whose endpoint needs a password is not
  run automatically (the password is not stored by the Host) and reports that instead.
- One job runs at a time per pair; a run that overlaps the previous one is skipped and reported.

## Project publishing

- A workspace can have one **publishing mapping**: local root (the workspace folder or a subfolder)
  → endpoint and remote folder, with ignore rules (default `.git`, `node_modules`, `.env*`,
  `.DS_Store`). Stored per workspace identity in `~/.orvlet/remote-files/publishing.json`.
- **Changed files** lists files whose size or modification time differs from what was last
  published (a manifest recorded per mapping after each publish), plus files never published.
  **Publish** uploads the selected (default: all) changed files atomically and records them.
  A remote file that changed since the last publish (different size or time than recorded) is
  shown as a conflict and is not overwritten unless the user selects it explicitly.

## Batch rename

- For a folder in either pane: find text or a regular expression (with flags), replacement with
  `$1`… groups and `{n}` counter (start and padding), and case conversion (none, lower, upper,
  title). The preview shows every old and new name and flags invalid names, duplicates and
  collisions with existing files; **Rename** is enabled only when the preview has no problem.
  Renames are applied in two phases (to temporary names, then to final names) so swaps work,
  and a failure rolls the already-renamed entries back.

## Port forwarding (SSH tunnels)

- On a connected SFTP endpoint: **local** (`127.0.0.1:<port>` on this Mac → host:port reached
  from the server), **remote** (a port on the server → host:port reachable from this Mac) and
  **dynamic** (a SOCKS5 proxy on `127.0.0.1:<port>`, CONNECT only, no authentication). Local
  listeners bind only to 127.0.0.1. Each forward shows state, open connections and bytes in each
  direction; **Stop** closes the listener and its connections. Disconnecting the endpoint stops
  its forwards. The remote server's `AllowTcpForwarding` setting applies; a refusal is shown.

## Remote terminal and resilient connections

- **Terminal.** On a connected SFTP endpoint the **Terminal** tab opens shells on the server over
  the same SSH connection (each shell is its own SSH channel, so several shells, SFTP and tunnels
  share one connection). It uses the app's terminal component; input, output and resize go through
  `IRemoteFilesService` (`openShell`, `writeShell`, `resizeShell`, `closeShell` and the dynamic
  events `onDynamicShellData/Exit/Cwd/Status`).
- **Persistent shells.** With **Keep running if the connection drops** (default on) the shell runs
  inside `tmux new-session -A -s <name>` when the server has tmux, else `screen -D -R -S <name>`
  when it has GNU screen; otherwise it is a plain shell and the tab says so. The session name is
  `orvlet-<shell id>`. Closing the tab ends the shell and its tmux/screen session.
- **Automatic reconnection.** SSH keepalives (every 15 s, 3 missed) detect a dead link. When the
  connection of an SFTP endpoint ends without the user disconnecting, the Host reconnects with
  backoff (1, 2, 4, 8, 16, 30 s, then every 30 s, for up to 5 minutes), using the stored host key
  (an unknown or changed key stops reconnection and is reported) and the key, agent or the
  password given at connect time (kept only in the Host's memory for that session). After
  reconnecting it reopens the SFTP session, restarts the session's tunnels on the same ports, and
  reattaches persistent shells to their tmux/screen session, so programs running in them survive;
  a plain shell is started again and the tab prints that its previous shell ended. Transfers that
  were running fail and can be retried. Status (`connected`, `reconnecting`, `reconnected`,
  `failed`) is shown on the connection and in each terminal.
- **Private network addresses.** `localhost`, `*.localhost`, `*.local`, IPv4 loopback, private,
  link-local and CGNAT ranges, and literal IPv6 loopback, unique-local (`fc00::/7`) and link-local
  (`fe80::/10`) addresses count as private (the first group must have all four hex digits:
  `fd12::1` is private, `fd::1` is `00fd::1` and is not). A host name is never private because of how it is
  spelled (`fd.example.com` is public); FTP additionally checks the address it resolves to.
- **Mosh transport.** SSH stays the default. The terminal bar has **Check Mosh** and a transport
  selector. Check Mosh looks for an executable `mosh-client` on this Mac (the Host's `PATH`,
  `/opt/homebrew/bin`, `/usr/local/bin`) and runs `command -v mosh-server` on the server through
  the existing SSH connection; it installs nothing and starts no process. Mosh can be selected
  only after both programs are found. On selection, the Host starts `mosh-server` through the
  already connected and host-key-verified SSH session, parses its bounded connect record and
  starts the local `mosh-client` inside a PTY. The 128-bit session key remains in Host memory and
  the child's `MOSH_KEY` environment; it is never sent to the renderer, saved or logged. The
  client sends terminal data directly over UDP to the server's advertised port (Mosh's default
  range is 60000-61000), so the network must allow that route. Mosh handles packet loss and client
  address changes while its terminal process remains alive. The existing SSH connection may
  reconnect independently; this does not restart or mark a live Mosh shell as reconnecting.
  Persistent mode still uses server tmux or GNU screen when available. A selected Mosh transport
  failure is shown in the terminal and never silently falls back to SSH; selecting SSH remains
  available. Startup is limited to 10 seconds and 4 KiB of server output. See
  `specs/remote-files-mosh-v153-row-1255.md` for ownership, shutdown, bounds and acceptance.
- **Folder tracking.** With **Follow folders** (default on) the shell is set up at start to report
  its working directory with the standard OSC 7 sequence (a `precmd` hook in zsh,
  `PROMPT_COMMAND` in bash; other shells ignore the setup line). When it reports a new directory
  the server pane opens that folder; when the user opens a folder in the server pane while the
  shell is at its prompt (a directory report arrived after the last keystroke), `cd -- '<path>'`
  is typed into the shell. Nothing is typed while a program is running.
- Only reports from Orvlet's own prompt hook count: the hook writes a random per-shell token in
  the report's host field (`file://orvlet-<token>/path`), so OSC 7 printed by a program or a file
  neither changes the pane nor marks the shell as being at its prompt. A path containing any
  control character (C0, DEL or C1) is never typed into the shell, and no start folder with one is
  used.

## Portable connection profiles

- **Export** writes the selected endpoints to a JSON file. Without a password the file never
  contains a password. With a password (at least 8 characters) the endpoints and any remembered
  passwords are encrypted together with AES-256-GCM using a key from PBKDF2-SHA256 (600,000
  iterations, random 16-byte salt, 12-byte IV); only the format version, the export time and the
  number of profiles are in plain text.
- **Import** reads such a file, asks for the password when it is encrypted (a wrong password or a
  modified file is rejected by the authentication tag), shows the profiles, and adds them; an
  endpoint whose id already exists is added as a copy with a new id and a "(imported)" name suffix.
  Remembered passwords are saved to the credential store only for the endpoints actually added.

## Verification

- `tests/remote-files-sftp.test.ts` (opt-in `ORVLET_TEST_SSHD=1`): a real unprivileged `sshd`:
  host key prompt, listing, upload and download with conflicts and atomic writes, recursive
  folder transfer, cancel, rename/delete, sync preview and apply (upload, download, two-way with
  conflicts and trash), jobs with bandwidth limit, publishing queue, and local/remote/dynamic
  forwards carrying real TCP traffic.
- `tests/remote-files-agent-forwarding.test.ts` (opt-in `ORVLET_TEST_SSHD=1`): with a scratch
  `ssh-agent` holding the client key, a terminal on the real server lists that key with `ssh-add -l`
  only when forwarding is on.
- `tests/remote-files-terminal.test.ts` (opt-in `ORVLET_TEST_SSHD=1`): a shell on the real
  server reports its folder and follows `cd` from the browser; a persistent shell (GNU screen) keeps
  a shell variable after the server-side connection process is killed and the Host reconnects on
  its own; tunnels come back on the same port.
- `tests/remote-files-webdav.test.ts` (opt-in `ORVLET_TEST_HTTPD=1`): Apache `httpd` with
  `mod_dav` from macOS started unprivileged on 127.0.0.1: listing, upload, download, folders,
  move and delete.
- `tests/remote-files-local.test.ts`: local-to-local sync on disk, batch rename, profile
  export/import round trip.
- `tests/remote-files-mosh.test.ts`: Mosh detection with a scratch search path with and without
  an executable `mosh`, the server probe answered by an SSH client stand-in (found, missing,
  failed), and the explanation for each combination.
- `tests/remote-files-ftp-robustness.test.ts` (shortened timeouts): an idle connection kept past
  the server's idle timeout by `NOOP`, a download slower than the reply timeout, a data connection
  that goes quiet, a dropped connection shown as reconnecting and reopened by the next action (and
  `failed` when that fails), truncated downloads (`226` with too few bytes, `426`, `451`) that fail
  and leave nothing on this Mac, a replace whose rename into place is refused (old file restored;
  refused twice: both kept and named), and oversized hostile replies. The same file's S3 checks
  are in `tests/remote-files-s3-ftp.test.ts`: a repeated continuation token, and the object limit
  enforced before and during spooling; it also checks the private-network rules.
- `tests/remote-files-s3-ftp.test.ts`: the S3 signer against AWS's published Signature Version 4
  example; the S3 file system through the Remote Files service against an in-test HTTP server that
  implements the S3 API subset above and verifies every request's signature with an independent
  implementation (a wrong secret is refused), with listing, upload, download, folders, rename and
  folder delete; the FTP file system against an in-test FTP server written in Node (passive mode,
  MLSD, STOR/RETR, RNFR/RNTO, MKD, DELE/RMD) with a wrong password refused; and the private-network
  rules. No real S3 service or FTP daemon is used; a real MinIO or FTP server is not installed here.
- `tests/remote-files-live-daemons-v153-row-1049.test.ts` (strict with
  `ORVLET_REQUIRE_REMOTE_FILES_DAEMONS=1`): the transfer queue against a real S3 daemon and a real
  vsftpd started per test on 127.0.0.1 (create bucket, connect, folder, upload, overwrite, rename,
  download byte-for-byte, delete). Without installed binaries, `ORVLET_TEST_MINIO_PATH` and
  `ORVLET_TEST_VSFTPD_PATH` may name the Docker shims in `tests/support/container-daemons/`: MinIO
  is no longer published on public registries, so the `minio` shim runs RustFS (another real
  S3-compatible daemon) behind MinIO's command line; the `vsftpd` shim runs Ubuntu's vsftpd with the
  test's own configuration (paths and accounts mapped into the container). Ports are bound to
  127.0.0.1 only.
- `tests/remote-files-real-services.row-1159.test.ts` (opt-in with `ORVLET_TEST_REAL_S3_*` and
  `ORVLET_TEST_REAL_FTP_*`): browse, upload, download and sync of a folder tree against an
  independently running S3-compatible service and FTP daemon (for example versitygw and vsftpd in
  Docker, bound to 127.0.0.1, with a local FTP account).
- `tests/fixtures/remote-files-s3-ftp-electron.row1049.mjs` (Docker; built desktop app): the real
  Electron app saves an S3 connection (versitygw) and an FTP connection (vsftpd with a local account)
  in the form, connects with the secret typed into the prompt, uploads with Upload and downloads with
  Download, with the bytes checked on the server and on disk and no secret in the saved connections.
