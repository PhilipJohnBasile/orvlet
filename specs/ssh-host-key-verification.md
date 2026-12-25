# SSH host key verification

## Behavior

Every SSH connection Orvlet opens itself (remote workspaces and their SFTP uploads, remote file
browsing and transfers, every hop of a jump-host route, and the connection that carries port
forwards) verifies the server's host key before any authentication is attempted. There is no path
that accepts a host key silently.

Known keys are read from, in this order:

1. The system files `/etc/ssh/ssh_known_hosts` and `/etc/ssh/ssh_known_hosts2` (read-only).
2. The user's `~/.ssh/known_hosts` and `~/.ssh/known_hosts2` (read-only; `~` is `$HOME`). Orvlet
   never writes, rewrites, locks or reformats anything under `~/.ssh`.
3. Orvlet's own store, `~/.orvlet/ssh/known_hosts` (the Orvlet data root), in OpenSSH
   `known_hosts` format so it can be inspected or copied with standard tools. It is written only
   by Orvlet (mode 0600, folder 0700, atomic replace under a file lock).

Matching follows OpenSSH: the host is looked up as `host` for port 22 and `[host]:port` otherwise
(lowercased); comma-separated patterns with `*` and `?` wildcards and `!` negation, hashed entries
(`|1|salt|hmac`, HMAC-SHA1) and the `@revoked` marker are honoured. `@cert-authority` lines are
ignored (host certificates are not supported, so they never make a key trusted). Keys are compared
by their full public key blob; fingerprints are shown as OpenSSH shows them (`SHA256:` + unpadded
base64 of the SHA-256 of the blob).

When a host has known keys, the client offers the host key algorithms of those keys first, so the
server presents a key type Orvlet can check (as OpenSSH does).

Outcomes, decided inside ssh2's `hostVerifier` before authentication:

- **Known**: the presented key equals a known key for the host → continue.
- **Revoked**: the presented key matches an `@revoked` line → hard refusal.
- **Changed**: the host has known keys and none equals the presented key → hard refusal. The error
  names the host, the presented key type and fingerprint, the file and line that hold the
  conflicting key, and says it may be a man-in-the-middle attack. No confirmation can override it.
  If the conflicting key is in Orvlet's store the user can remove it explicitly (**Forget stored
  key** in the connection dialog, which removes only that host's lines from Orvlet's store) and
  connect again, which then asks as for an unknown host. If it is in `~/.ssh/known_hosts` Orvlet
  tells the user to remove it themselves (`ssh-keygen -R '[host]:port'`); Orvlet never edits it.
- **Unknown** (no known key for the host): the connection is refused with an "unknown host key"
  error that carries the host, port, key type and fingerprint. The desktop shows a confirmation
  ("Trust this host?") with those values. Only if the user confirms is the connection retried with
  that exact fingerprint in `confirmedHostKeys`; the retry accepts the key only if the server
  presents the same fingerprint (a different key asks again), then stores it in Orvlet's store
  and continues. Cancelling leaves nothing stored.

`confirmedHostKeys` (`{ host, port, fingerprint }[]` on an SSH `RemoteTarget`) is a one-shot
answer to a prompt: it never overrides a changed or revoked key, it is not saved with workspace
history or connection profiles, and reconnecting later relies on the stored key.

### Error protocol

The refusal travels as an `Error` whose message is readable text followed by one line
`[orvlet-ssh-host-key] {json}` (`packages/shared/src/sshHostKeyPrompt.ts`). The JSON is validated
at runtime when parsed; the UI shows only the readable text. This survives the Host → Main →
renderer path, which carries only the message.

## Ownership

- Parsing, matching and the Orvlet store: `packages/shared/src/node/sshKnownHosts.ts` (Node only).
- ssh2 integration (verifier, algorithm order, error): `packages/server/src/remote/sshHostKeyVerification.ts`,
  used by `SSHBackend` and every other ssh2 client (`sshConnection.ts`).
- The confirmation prompt: `connectRemoteWorkspaceTarget` in
  `packages/ui/src/root/useRemoteWorkspaceHistory.ts`, which both the connection dialog and history
  reconnects use. `connectWithHostKeyConfirmation` (`packages/ui/src/lib/sshHostKeyConfirmation.ts`)
  asks for an SSH target and for the SSH execution host of a Dev Container target (its nested
  `sshTarget`); the confirmed fingerprint is sent only on that retry. A reconnect after an app
  restart starts from the saved snapshot, which never holds `confirmedHostKeys`, so it relies on the
  stored key or asks again (`specs/ssh-remote-workspaces.md`, "Restart and reconnect"). Forgetting a
  stored key: `IPlatformService.forgetSshHostKey` → Main.
- The web server's `/api/connect-remote` uses the same verification and returns the same error;
  a web client confirms by sending `confirmedHostKeys`.

## Verification

- `tests/ssh-known-hosts.test.ts`: parser and matcher (plain, `[host]:port`, wildcards, negation,
  hashed entries, `@revoked`, `@cert-authority`), store trust and forget, and that `~/.ssh` style
  files are never written.
- `tests/ssh-host-key-verification.test.ts` (opt-in `ORVLET_TEST_SSHD=1`): a real unprivileged
  `/usr/sbin/sshd` on 127.0.0.1 with generated host keys: an unknown key is refused with its
  fingerprint and nothing is stored; the confirmed fingerprint connects and is stored; a later
  connection uses the stored key without confirmation; a key listed in a user `known_hosts` file
  connects; after rotating the server's host key the connection is refused as changed even with a
  confirmation; a wrong confirmation fingerprint is not accepted.
