# Dev Containers

## Goal

An explicitly selected Dev Container runs Orvlet's remote Host, agent runtime, agent tools, and
integrated terminals inside the project's development container. The same behavior is available when
the Docker engine and Dev Container CLI run on this Mac or on an SSH host.

## Ownership and connection

- The user starts a Dev Container connection for a workspace. Orvlet detects the standard
  `.devcontainer/devcontainer.json` (and the CLI's standard root `.devcontainer.json` fallback) on
  the selected execution host. Detection alone never builds or starts a container.
- The selected host must already have a working Docker-compatible runtime and the official
  `devcontainer` CLI on `PATH`. Orvlet never installs either, downloads a substitute, or falls back
  to host-side agent execution after a Dev Container connection was requested.
- Before the first `devcontainer up` for a connection, the UI clearly says the project configuration
  can build images and run its configured lifecycle commands, and asks the user to continue. Only an
  explicit confirmation starts it. Each later start is also explicit because `up` can run project
  commands. Cancel leaves the existing host/container alone.
- The local-host path runs the CLI on macOS; the SSH-host path runs the CLI through the existing,
  host-key-verified SSH backend on that SSH machine. Credentials remain in Orvlet's existing secure
  credential flow. The Dev Container CLI receives argv-safe workspace/config arguments; a path is
  never spliced into executable source.
- The official CLI resolves `devcontainer.json`, build/Compose configuration, features, remote user,
  workspace mount and lifecycle. Orvlet consumes the successful `up` result and starts its own
  server with the CLI's `exec` command so `remoteEnv`, `remoteUser`, and the user environment probe
  apply. It does not parse/partially reimplement Dev Container JSON or claim a configuration is
  working because a file exists. `up` and every `exec` address the container by the same
  `orvlet.devcontainer-profile` id label: when a custom id label is given the CLI does not add its
  default folder labels, so a workspace-folder lookup cannot find an Orvlet-started container.
  Only flags the official CLI accepts may be passed; the `up` result JSON is read from its stdout.
  `exec` keeps the CLI's default text log format: with JSON log format the CLI wraps the command's
  own output in log lines and leaves stdout empty, which would corrupt the server's stdio.
- Before `up`, Orvlet reads the host's CLI and Docker server versions. Docker 29 removed the legacy
  fields from container events, and CLI releases before 0.80.2 (devcontainers/cli#1103) wait
  forever for a start event they no longer recognize, so with Docker 29 or later a CLI older than
  0.80.2 is refused with a message naming both versions and the minimum. An unknown version on
  either side never blocks a start by itself.

## State, identity and lifetime

- The remote target is a runtime-validated discriminated value. A Dev Container target requires an
  absolute host-side `workspaceFolder`; its optional execution host is a validated SSH target.
  Persisted history uses a separate Dev Container snapshot containing that folder and only the
  sanitized SSH target shape, including secure-store credential keys but never credential values.
- The Dev Container's `remoteSessionId` owns a dedicated window-level connection. Workspace
  identity includes the execution-host authority, host-side folder and in-container workspace path;
  equal filesystem paths do not merge local, SSH, ordinary remote and Dev Container sessions.
  Reconnecting restores the saved target and credentials, then asks before every `devcontainer up`.
- The Orvlet remote Host inside the container remains the sole owner of sessions, agent processes,
  tool approvals, runtime command admission, and integrated terminals. Main owns only the local
  connection and process lifecycle. SSH host-key verification and remote disconnect/reconnect rules
  remain in force.
- A Dev Container workspace has its own persisted Orvlet profile on the Docker host, isolated by
  execution-host authority, workspace folder and config path. Container rebuilds preserve this
  profile; the ordinary local project, ordinary SSH workspace and a Dev Container never share
  state merely because their paths are equal. The routing key remains
  `workspaceIdentity?.trim() || workspacePath`, and the remote session id continues through routing,
  persistence and reconnect.
- The profile key uses the public shared remote workspace identity builder for its SSH execution
  authority. DNS case, surrounding host/user whitespace, and an omitted versus explicit port 22
  therefore identify the same execution host. SSH aliases, jump routing and authentication choices
  (including jump-host private-key file rotation) do not become profile identity. Distinct endpoint
  hosts, non-default ports, usernames, resolved workspace folders and config paths remain distinct.
  An SSH profile request without an SSH target fails before profile setup or container startup;
  it never becomes a local-host profile. The selected durable key after alias resolution drives the profile directory,
  `orvlet.devcontainer-profile` CLI id label and bind-mount source.
- Existing local-host profile keys keep their current format. Before selecting an SSH profile,
  startup must resolve the canonical authority against durable profile ownership. A proven legacy
  profile is adopted by alias while retaining its existing directory and container id label;
  reconnecting must not silently select a fresh profile that hides existing tasks or containers.
  Multiple or unidentified legacy candidates fail closed with an actionable error before `up`.
  Profiles and container data are never moved, merged or deleted by identity normalization. Opaque
  legacy directory hashes alone cannot prove that a historical alias or credential selection
  belongs to the current workspace, so that association must not be guessed by path.
- Profile resolution registers both local and SSH ownership under the same execution-host root
  lock. A bounded busy refusal never takes over an existing lock. The alias directory
  `.orvlet/devcontainers/.profile-aliases` stores one canonical-key filename with one selected
  profile hash as its value, published atomically after the selected directory exists. Missing
  alias targets, duplicate owners, malformed records and symbolic links fail closed; no missing
  profile is silently recreated. A fresh SSH profile is permitted when all other profiles have
  known owners. Unidentified legacy profiles can block even a new SSH workspace until an explicitly
  reviewed ownership mapping resolves the ambiguity. Local profiles retain their existing hashes
  and data and register ownership so they do not become ambiguous SSH candidates on the same host.
  For explicit recovery, the error identifies the canonical lookup filename
  `<canonical-hash>.profile`; after reviewing ownership, the user can record the retained profile's
  existing 64-character directory hash followed by a newline in that file. This metadata-only
  association retains the selected directory and container label. It must not assign one profile
  to multiple canonical owners. At most 512 bounded alias records are accepted by the resolver.
  Registering an additional owner at that limit fails before creating its profile directory or
  publishing an alias; existing registered owners can still reconnect at the limit. An inventory
  already above the limit fails closed without removing records. Alias values contain exactly
  64 lowercase hexadecimal bytes, optionally followed by one terminal newline. The resolver
  validates raw record bytes before shell substitution, so NUL bytes, embedded newlines and
  other malformed bytes cannot be discarded into a valid-looking profile identity. Validation
  and publication failures release the owned lock and preserve every existing alias and profile.
- Orvlet deploys its server/agent assets into the container through the existing remote backend
  upload contract. Agent tools and terminals consequently run in the container's user, environment,
  filesystem and working directory. A container startup failure is visible and fail-closed; the
  workspace is not presented as a Dev Container session until the in-container server handshakes.
- The container is a project/Docker-host resource managed through the Dev Container CLI. Disconnect
  closes Orvlet's transport and owned processes; it does not issue `devcontainer down`, delete
  containers, volumes, projects, or Orvlet profile data.

## Failure and privacy rules

- The startup AbortSignal covers config discovery, CLI availability, profile resolution and
  `devcontainer up`, including a pending host `exists`/`exec` request before its result arrives.
  Cancellation promptly rejects with AbortError and the existing backend startup owner disposes
  the selected host. A late prerequisite result cannot resume startup, create profile metadata,
  start a container or connect to the bare host. The abort wait owns only its listener; host
  transport/process cleanup stays with the existing backend, and retained profiles/containers
  remain untouched. Successful and failed prerequisite completion removes the listener.

- The container image must provide the system libraries the uploaded Node.js runtime links,
  including `libatomic.so.1` (`specs/ssh-remote-workspaces.md`, "Host requirements"). Orvlet does
  not install packages into the container; a missing library fails the handshake with an error that
  names it.
- Missing CLI/runtime, missing config, a failed build/lifecycle command, an invalid `up` response,
  inaccessible container, upload failure, or handshake failure returns an actionable connection
  error. Orvlet does not auto-install, retry in the background, or silently connect to the bare host.
- The confirmation names the project/config location and says its build and lifecycle commands run
  under the selected host/container configuration. Host keys are still verified before SSH
  authentication; cancelling does not clear or override a host-key decision. An unknown key of the
  SSH execution host asks "Trust this host?" exactly as an SSH workspace does, and only a confirmed
  fingerprint is retried; a changed or revoked key is refused. Restart and reconnect follow
  `specs/ssh-remote-workspaces.md` ("Restart and reconnect").
- Do not log SSH credentials, the contents of the Dev Container config, environment values,
  workspace file contents, or terminal output. Existing tool permission, approval, stale-run and
  CommandInbox admission ordering is unchanged.

## Verification

Focused fake-CLI/backend tests cover config selection, argv/quoting, successful and failed CLI output,
container path/platform detection, uploads and execution inside the container wrapper, SSH-host
command routing, fail-closed behavior, and host identity isolation. They do not establish real Docker,
image build, lifecycle hook, macOS container, SSH-host container, offline, or Electron UI acceptance;
those are separate runtime gates.

The profile identity regression suite additionally covers equivalent canonical SSH authorities,
credential/alias/jump-route changes, adversarial distinct endpoint and path identities, stable local
profile hashes, missing SSH-target refusal, and propagation of one canonical key into the profile
setup command, CLI id label and mount. It uses production identity and command builders with an
in-memory backend; it neither starts SSH/Docker nor claims a live container persistence result.
