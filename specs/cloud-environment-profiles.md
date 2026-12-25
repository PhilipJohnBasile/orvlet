# Runner environments (self-hosted counterpart of cloud environments)

## Headless environment profiles

Implemented as environment profiles of the headless commands ([headless-server.md](headless-server.md),
"Environment profiles"): `~/.orvlet/cli/environments.json`, managed with
`orvlet environment add|list|remove`.

A profile has an optional runner, a setup script (run in the run's folder, locally or on the runner,
before the session starts; a failure stops the run), environment variables for the agent process
(reserved names such as `PATH`, `HOME`, `ORVLET_*` and `SSH_*` are refused; these are the only
variables sent to a runner) and a permission profile id that sets the command sandbox and its
network policy for the run. A permission profile that would widen the project's settings is refused.

Container images, resource limits and Kubernetes targets are not implemented. The earlier in-memory
profile service described here before 2026-09-29 was removed.

**Storage ownership and compatibility.** Headless profiles keep `environments.json` with an
`environments` object keyed by name. SSH runner profiles use `runner-environments.json` with an
`environments` array. On the first SSH profile read, only when the new file is absent, the reader
checks the legacy `environments.json`. A valid SSH profile file is copied byte for byte through a
private temporary file published with an atomic, exclusive hard link. The original remains intact;
an existing destination always wins, including one another process creates during migration.
Object-form headless data is left alone and supplies no SSH profiles. Malformed JSON or invalid
SSH profiles fail with the legacy path in the error and are never overwritten. A malformed new
file fails without falling back to the legacy file. Provisioning state and runner-task records
keep their existing paths and runner identities. No network request is made by migration.

## Goal

Hosted coding agents run tasks in "cloud environments" on the vendor's machines. Orvlet has no
hosted backend, so the same idea is a **runner environment**: a named folder on a machine the user
owns (a Linux server, a spare Mac, a VM or container host) that Orvlet reaches over the user's own
SSH, can prepare with a setup script, and then uses to run commands (`specs/remote-exec-environments.md`),
to continue tasks away from this Mac (`specs/cloud-runner-sessions.md`) and to run scheduled tasks
(`specs/remote-scheduled-routines.md`). Orvlet provisions no machine, rents nothing, signs in to
nothing and copies no credential: the host, its accounts and its keys stay the user's.

This replaces a removed simulation that kept profile objects in memory with invented defaults.

## Relation to SSH remote workspaces

A remote workspace (`specs/ssh-remote-workspaces.md`) opens a project that lives on another machine
in the desktop app, with Orvlet's server deployed there. A runner environment is lighter: it is a
target the CLI and the agent's `RemoteExec` tool send work to, through the system `ssh` program and
the user's own SSH configuration. The two are independent; an SSH host can be both.

## Profiles

User-level file `~/.orvlet/cli/runner-environments.json` (mode 0600, written atomically through a
temporary file and a rename), managed by `orvlet env` and by desktop Settings > Environments through the
Local Host (`specs/cloud-runner-environments-row944-v153.md`). Both use the one implementation in
`packages/shared/src/node/runner-environments/` (`@orvlet/shared/node/runner-environments`, re-exported
by `@orvlet/adapters/environments`):

```json
{ "version": 1, "environments": [ {
  "name": "build-box",
  "host": "me@build.example.net",
  "port": 22,
  "identityFile": "/Users/me/.ssh/id_ed25519",
  "sshConfigFile": "/Users/me/.ssh/config-runners",
  "directory": "~/runners/app",
  "repository": "git@github.com:me/app.git",
  "ref": "main",
  "setup": "npm ci",
  "env": { "NODE_ENV": "test" },
  "orvletCommand": "orvlet",
  "description": "Linux box in the closet"
} ] }
```

| Field | Rule |
| --- | --- |
| `name` | `[a-z0-9][a-z0-9._-]{0,62}`, unique |
| `host` | an SSH destination (`host`, `user@host`, or an alias from the user's SSH configuration): letters, digits, `.`, `_`, `-`, `@`, `:`, `[`, `]`; never starts with `-` |
| `port` | optional, 1–65535 |
| `identityFile`, `sshConfigFile` | optional absolute paths, passed as `-i` and `-F` |
| `directory` | absolute (`/…`) or home-relative (`~/…`); letters, digits, `.`, `_`, `-`, `/`, `+`, `@`; no `..` segment |
| `repository`, `ref` | optional; a Git URL or path on the runner (no whitespace, not starting with `-`), and a branch or tag (`[A-Za-z0-9._/-]`, not starting with `-`) |
| `setup` | optional shell script, at most 64 KiB |
| `env` | optional, at most 64 variables; names `[A-Za-z_][A-Za-z0-9_]*`; values at most 4,096 characters. Names that say they hold a secret (a `_`-separated part `API_KEY`, `APIKEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`) are refused: "Keep secrets on the runner (its shell profile or secret store); runner-environments.json is not a secret store." |
| `orvletCommand` | optional, default `orvlet`: how to start Orvlet's CLI on the runner, for example `/opt/orvlet/orvlet` or `node /opt/orvlet/orvlet.cjs` (letters, digits, space, `.`, `_`, `-`, `/`, `~`, `+`, `=`, `:`, `@`) |
| `description` | optional, at most 200 characters |

A file that does not parse is reported ("~/.orvlet/cli/runner-environments.json is not valid: …") and never
overwritten. The **runner identity** of an environment is `ssh://<host>[:<port>]/<directory>`; it
is recorded with everything that happened on the runner, so records made for an earlier host or
folder are never shown as belonging to a changed environment of the same name.

## Provisioning receipt recovery

The CLI and desktop preserve `environments-state.json` as the single provisioning-receipt file.
Only a missing file means empty state. Invalid JSON, invalid receipt fields and filesystem read
errors are reported; recording a new result never overwrites such a file. Unknown fields on a valid
receipt are retained through later writes so recovery does not discard forward-compatible metadata.
The incoming receipt is runtime-validated before mutation. Both CLI and desktop receipt writes use
the existing shared file lock around read, merge and atomic replacement, preserving concurrent
receipts for distinct runner names and their identities. No normalization, remote reconnection,
provisioning or cleanup is triggered by reading or recovering receipts; the user fixes an invalid
file explicitly. SSH/process/session ownership is unchanged.

## Connections

Every connection is one `ssh` process (`sshArguments` in `runner-environments/ssh.ts`):
`ssh -T -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4
-o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ForwardAgent=no -o ForwardX11=no
-o ClearAllForwardings=yes -o PermitLocalCommand=no [-p port] [-i identityFile] [-F sshConfigFile]
-- <host> sh -s`, with the script on standard input.

- `BatchMode` means no password or host-key prompt ever appears: key-based authentication is required.
- Options on the command line win over the user's SSH configuration (OpenSSH uses the first value it
  obtains), so a `Host` block that weakens host-key checking (`StrictHostKeyChecking no` or
  `accept-new`) or turns on agent, X11 or port forwarding, or a `LocalCommand`, does not apply to
  runner connections. An unknown or changed host key fails the connection with OpenSSH's own
  message; the user adds the key with their own `ssh` first. `UpdateHostKeys=no`: a connection never
  writes to `known_hosts`.
- No terminal is allocated (`-T`); a dead connection is noticed after about a minute
  (`ServerAlive`), and every connection has a timeout.

Scripts are POSIX `sh`, so the runner's login shell does not matter; every value placed in a script
is single-quoted. A file is sent with `cat > <path>` and received with `cat <path>` (at most
512 MiB). In offline mode (`specs/offline-mode.md`) `ssh` is refused like any other connection.

## CLI

```text
orvlet env list [--json]
orvlet env show <name> [--json]
orvlet env add <name> --host <destination> --dir <directory> [--port <n>] [--identity-file <path>]
    [--ssh-config <path>] [--repository <url>] [--ref <ref>] [--setup-file <path>]
    [--env NAME=value]... [--orvlet-command <command>] [--description <text>] [--replace]
orvlet env remove <name>
orvlet env check <name>
orvlet env provision <name>
```

- `add` refuses an existing name without `--replace`; `remove` deletes only the profile (nothing on
  the runner changes).
- `check` connects and prints the runner's `uname -sm`, whether Git is available, whether the folder
  exists and what `<orvletCommand> --version` prints ("not found" when it does not run). Exit code
  0 when the connection worked.
- `provision` connects and, in this order: creates the folder (`mkdir -p`); when `repository` is set
  and the folder is not yet a Git repository, clones it there (`git clone [--branch <ref>]`; a
  non-empty folder that is not a repository is refused, never overwritten); an existing repository
  is left as it is; then runs `setup` with `sh -c` in the folder, with `env` exported. The runner's
  output is shown as it arrives. The result is recorded in `~/.orvlet/cli/environments-state.json`
  (`{ <name>: { identity, provisionedAt, setupSha256, exitCode } }`); `list` and `show` print it.
  Running `provision` again repeats the setup (setup scripts should be idempotent).

## Verification

`apps/orvlet-cli/packages/adapters/test/runner-environment-migration.test.ts` verifies separate
storage, byte-preserving migration and source preservation, private destination permissions,
headless coexistence, invalid JSON and invalid/duplicate SSH profiles, existing destination
authority, concurrent migration, missing files and custom paths. These checks use temporary local
folders and do not connect to SSH.


`tests/runner-environments.test.ts` (opt-in: `ORVLET_TEST_SSHD=1`; the unprivileged `sshd` from
`tests/support/unprivilegedSshd.ts` on 127.0.0.1 with a scratch HOME, its own host key and client key
through a scratch SSH config, so neither `~/.ssh` nor `~/.orvlet` is used) runs the built CLI: profile
validation (names, hosts starting with `-`, `..` folders, secret-looking variables, duplicate names),
`check`, `provision` cloning a repository that exists on the runner and running a setup script with
the profile's variables, a second provision leaving the clone alone, a non-empty folder refused,
the state file, and a host key that is not known failing without a prompt. The runner is the same Mac,
so this is not evidence for a Linux host or a real network.
