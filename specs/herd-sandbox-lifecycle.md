# Private sandbox paths across their lifecycle

The Herd socket and other private service folders remain inaccessible to sandboxed commands when
they are mounted. See `specs/herd.md` for the Herd socket and token contract, and
`specs/command-sandbox.md` for the full private-state policy.

## Linux bubblewrap

- `orvletPrivateStateLocations().folders` lists the configured private directory paths. Bubblewrap
  mounts an empty tmpfs only over a listed directory that already exists as a directory when the
  mount plan is built. Other absent private folders remain skipped.
- The configured Herd folder returned by `herdSocketFolder(env, home)` is required for every
  Bubblewrap command, whether or not the socket API is currently active. If `ORVLET_HERD_SOCKET`
  names a different folder, that active socket folder is required too. This keeps an already-running
  command from discovering a socket that the Host creates after the command starts.
- Sandbox preparation fails before command launch if any required Herd folder is absent, is not a
  real directory, or has any symlink in its path. This also fails closed when the missing folder
  sits below a writable bind, before Bubblewrap can create a host-side mountpoint there.
- Orvlet does not create host folders while planning mounts. Bubblewrap applies filesystem
  operations in argument order and may create missing destination parents. Orvlet binds writable
  roots before private-state tmpfs mounts, so creating a missing destination beneath a writable bind
  could modify the host; destinations beneath the read-only root can instead fail setup. Therefore
  required Herd folders must exist before sandbox preparation. The Host creates its configured
  folder during startup; a command racing that setup fails closed and can be started again once the
  folder exists. The CLI execution adapter is its own host for headless runs: its construction
  creates the configured folder the same way, and sandbox preparation awaits that startup work
  (creation still never happens while planning mounts), so a Linux machine that only ever ran the
  CLI is not refused forever.
- Existing private directories are mounted at their exact configured path. A symlink at a private
  folder leaf or any component of the active Herd folder path is rejected; the planner does not
  resolve the path and mask an unrelated directory.
- When preparation succeeds, the active Herd folder is mounted as an empty tmpfs and its token and
  socket are not visible to the sandboxed command. A later Host write to that already-mounted host
  directory does not appear through the tmpfs.

## macOS Seatbelt

- Seatbelt private-state rules are path based and part of the profile built when the command
  starts, so a Herd folder that is absent at start, or present but empty, stays denied after the
  Host creates the folder, its token, the token socket and the report-only `herdr-<pid>.sock`.
- A symlink in a writable workspace that points into the Herd folder does not help: Seatbelt
  checks the resolved path, so reading the token, listing the folder and connecting to either
  socket through the link are denied.

## Verification

- Focused tests confirm an absent configured Herd folder fails before command preparation returns,
  even without an active socket environment value; the planner does not create it. After the Host
  creates the folder, a fresh plan includes its exact `--tmpfs` mount.
- Focused tests confirm Herd paths with symlinked ancestors fail closed and an absent Herd folder
  below a writable bind is never created by mount planning.
- The Linux-only bubblewrap test starts a command after the Herd folder exists but before the Host
  creates its token and socket. The Host then creates both while the sandboxed command waits at a
  workspace barrier; the command must still be unable to read the token or connect to the socket.
- macOS uses path-based Seatbelt private-state rules. `tests/herd-sandbox.test.ts` runs real
  `sandbox-exec` with the profile `prepareSandboxedSpawn` builds, in both modes and network
  settings, for a folder absent at start and a folder empty at start, plus a workspace symlink into
  the folder, with an unsandboxed control that can read the token. Linux runtime behavior must be
  verified on a Linux host with bubblewrap; a passing plan test on macOS is not runtime evidence.
