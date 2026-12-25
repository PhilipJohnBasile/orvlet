# SSH jump-host routing

## Behavior

An SSH remote workspace can be reached through one or more jump hosts, like `ssh -J hop1,hop2 target`.

- **Entry.** The SSH connection dialog has a **Jump hosts (optional)** field that takes the `-J`
  syntax: comma-separated `[user@]host[:port]` hops (IPv6 as `[addr]:port`), at most 8. A hop
  without a user uses the target's user name. Invalid text is a form validation message and nothing
  connects. Choosing a `~/.ssh/config` alias fills the field from the alias's `ProxyJump` (read
  only; `none` means no jump); a hop that names another alias takes that alias's `HostName`,
  `Port`, `User` and `IdentityFile`. `ProxyCommand` is never read or run.
- **Data.** `SSHConnectOptions.jumpHosts` (`{ host, port?, username, privateKeyPath? }[]`,
  `packages/shared/src/remoteTarget.ts`) is validated by `remoteTargetSchema` (Main IPC and the web
  server) and saved with the workspace history entry (no secrets). A different jump route is a
  different window-level SSH connection (`buildSshRemoteHostKey` appends the route; direct targets
  keep their existing key).
- **Connection.** `openSshJumpRoute` (`packages/server/src/remote/sshConnection.ts`) connects
  hop 1 directly, opens a `direct-tcpip` channel from each hop to the next hop, and hands the last
  channel to the target connection as its socket. The same path is used for the first connection
  and every reconnect of `SSHBackend`, so SFTP uploads, the remote server's stdio and terminals all
  run over the route. Each hop's host key is verified exactly like a direct host
  (`specs/ssh-host-key-verification.md`): an unknown hop asks the user, a changed hop key refuses
  the whole route, and the refusal names the hop, not the final host.
- **Authentication per hop.** A hop uses its own key file (`privateKeyPath`, e.g. from an alias),
  else the target's private key (and its passphrase), and the SSH agent (`SSH_AUTH_SOCK`) as for a
  direct connection. Password or keyboard-interactive sign-in on a hop is not supported: use a key
  or the agent for hops. SSH agent forwarding is not enabled.
- **Errors.** A hop that fails to connect or authenticate reports `Jump host user@host:port failed:
  …`; a hop that cannot reach the next host reports `could not open a connection to host:port`.

## Verification

- `tests/ssh-host-key-verification.test.ts` (opt-in `ORVLET_TEST_SSHD=1`): two real unprivileged
  `sshd` servers on 127.0.0.1; a command runs on the inner server reached through the bastion,
  both servers log the accepted key, both hops' keys are prompted for in order and stored, and a
  rotated bastion key refuses the route.
- `tests/ssh-jump-host-routing.test.ts`: `-J` parsing (users, ports, IPv6, limits, errors, alias
  resolution) and `ProxyJump` from an `ssh_config` file.
