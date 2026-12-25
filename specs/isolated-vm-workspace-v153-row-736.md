# Isolated VM workspace for agent commands

## Scope

This specification covers running the agent's shell and interactive-terminal commands in a local Linux virtual machine on the supported macOS Apple Silicon desktop. The Local Host still owns task/session state, model/provider requests, approvals, and the VM session; Main supervises Local Host process lifetime. The VM is the command workspace boundary, not a replacement provider or a hosted service.

The existing command sandbox remains available and remains the default. A user must explicitly select VM isolation for a local project. Selecting it never grants tool approval, host-file access, network access, or Full access. A selected VM that cannot start or whose guest agent disconnects fails the command; it never falls back to running the command on the Mac.

## Guest resources

The initramfs must include a statically linked Orvlet guest agent and the selected shell and tools. Network mode `on` also requires the guest to configure DHCP and routes; NAT device attachment alone does not configure guest networking.

No VM operating-system image is downloaded or silently selected. The user configures local Linux `aarch64` kernel and initramfs resources. The kernel must support `virtiofs` and virtio sockets; the configured guest initramfs must launch the Orvlet guest execution agent as its init program. The agent mounts only the host paths explicitly selected for sharing under guest-only `/workspace/...` paths, so host path names do not become guest mount destinations. An optional disk image, if used by a future version, must be user-selected and scoped to the VM setting; the first implementation has no persistent guest disk. Configuration is validated before the mode can be selected and again before each VM launch. Missing, unreadable, or invalid resources fail closed with an English diagnostic that names the missing resource category without exposing credential or project data. The native runner process must be signed with Apple's `com.apple.security.virtualization` entitlement; an absent entitlement is reported as unavailable, never bypassed.

This configuration is a prerequisite, not proof that the agent can use a VM. Acceptance requires an actual booted guest, a completed command round trip, visible workspace state, cancellation/exit cleanup, and proof that the host home and Orvlet private state are unavailable to guest commands.

## State owner and command flow

The Local Host is the only owner of a VM execution session and keys it by the task's local workspace identity (`workspaceIdentity?.trim() || workspacePath`), never by a path that belongs to a remote workspace. It binds the task/session owner, workspace identity, and a fresh launch generation to each VM connection. A reply from a cancelled, replaced, disconnected, or previous launch generation is discarded before it can become tool output or a cwd update.

The core tool handler validates input and obtains its existing permission decision before dispatch. `Bash` and `TerminalStart` call the same Local Host `ExecutionPort` VM adapter. The adapter validates the guest request protocol, starts or reuses only the matching workspace VM, sends command/cwd/environment/stdin with bounded framing, and returns stdout/stderr/exit state through the existing execution result contract. Terminal I/O keeps its existing session id, cancellation, owner, lease, and process-tree lifecycle. The host agent, UI, and other workspaces cannot inject commands into a different VM session.

The guest sees only explicit host directory shares. Read-only mode shares the primary and additional workspace roots read-only. Workspace-write mode shares only those roots as writable, plus explicit task write grants that already passed approval. The VM never receives the host home, Orvlet storage, credentials, MCP bridge, Git configuration, shell startup files, or unrelated project folders. A project root containing a protected Git subdirectory keeps that subdirectory protected under the existing tool-approval policy.

## Network and failure behavior

Network `off` attaches no guest network device. Network `on` uses Virtualization.framework's NAT attachment only after the existing project/task policy and tool approval have admitted the command. Network `allowlist` gives the guest no network device; an explicitly implemented host proxy bridge may later service the existing domain allowlist. Until that bridge passes guest-level tests, allowlist is refused for VM mode instead of being approximated by guest environment variables.

Stopping a task or closing its owning Local Host stops the VM and its guest processes. A guest launch, handshake, command, cancellation, stream, timeout, or shutdown failure returns a bounded diagnostic and cleans the VM process/device resources. It does not retry on the host, add grants, change settings, publish guest output elsewhere, or alter existing approvals. No command or shell input is written to logs.

## Design decision

- One owner: the Local Host execution adapter owns the session keyed by local workspace identity and launch generation; the native Virtualization.framework runner owns only its machine/device process resources.
- One execution route: both one-shot Bash and interactive TerminalStart use the existing `ExecutionPort`, preserving core approval and session routing.
- Native socket boundary: the runner configures `VZVirtioSocketDeviceConfiguration` and requires the resulting device to be `VZVirtioSocketDevice` before registering its guest listener through the public Virtualization.framework API or starting the VM. A missing or incompatible device retains the existing unavailable-system refusal; it never starts a guest or falls back to host execution.
- Explicit trust boundary: the guest can access only configured boot resources and selected workspace shares; network policy is enforced by device attachment, not by guest cooperation.
- Fail closed: no fallback to a host spawn when VM configuration, boot, protocol, workspace sharing, network policy, or session ownership cannot be validated.
- Migration: version-1 command-sandbox settings without a VM policy continue to mean host execution with the existing Seatbelt/bubblewrap behavior; no existing setting or user data is reset.

## Configuration and launch

The user-level command sandbox settings file (`command-sandbox.json`, specs/command-sandbox.md) holds the choice and the resources; both fields are optional, so a version-1 file without them keeps its meaning:

- `isolatedVm`: `{ runnerPath, kernelPath, initialRamdiskPath }`, absolute paths to the signed native runner, an uncompressed `aarch64` Linux `Image` and a gzip `newc` initramfs whose `/orvlet-guest-agent` is the guest agent. Nothing fills these in automatically.
- A project policy's `isolation`: absent or `host` keeps the existing host sandbox; `vm` runs the project's Bash and TerminalStart commands in the VM. Settings > Command sandbox > this project shows the switch "Run commands in an isolated Linux VM"; it can be turned on only on macOS, with resources configured, in Read only or Workspace write, and with network off or on. A task's permission profile replaces the project's mode and network but never its `isolation`, and applying a profile from Settings keeps it.

The core `Bash` and `TerminalStart` handlers add `isolation: "vm"` to the sandbox enforcement they already compute. A VM project in Full access, a `dangerouslyDisableSandbox` request, or an unenforced sandbox is refused before dispatch; the on-failure "run outside the sandbox" offer is never made. Orvlet's own internal commands (Git status reads, post-edit formatting, debugger launch) are not agent shell commands and keep the host command sandbox.

The execution adapter's VM route (`apps/orvlet-cli/packages/adapters/src/exec/isolated-vm-spawn.ts`) is shared by the one-shot/background Bash path and the interactive terminal path. Before each launch it re-validates the resources (regular readable files, an executable runner whose code signature carries `com.apple.security.virtualization`, checked with `codesign`), builds the share list, maps the host working folder to its guest path (the deepest share that contains it; anything outside is refused), keeps only terminal variables (`TERM`, `LANG`, `LC_*`, `COLUMNS`, `LINES`, `NO_COLOR`, `PAGER`, `GIT_PAGER`) in the guest environment, and writes a fresh request (UUID request id, 128-bit nonce, at most 1 MiB) to a private `0700` folder as a `0600` file. The runner is then spawned in place of the host shell (Bash through the existing pipe/file-output path, TerminalStart under the existing PTY), keeping the existing session id, owner, cancellation, timeout, process-group stop and output limits. The runner deletes the request after reading it; the adapter removes the folder when the command or terminal ends. The host shell startup snapshot, cwd capture and Seatbelt profile do not apply in the guest, so a VM command does not change the Bash session's working folder.

Shares: the project root and its additional folders, read-only in Read only and writable in Workspace write; in Workspace write also the extra writable folders and the turn's approved grants. Each root's `.git` folder, when it is a folder, is shared again read-only on top, so Git hooks and configuration stay protected (Git commits from inside the VM therefore fail). The home folder, any folder containing it, and `/` are refused. Dry-run protected folders, credential brokers and the network allowlist cannot be enforced in the guest and are refused.

The guest command runs as the user that owns the share containing its folder; Virtualization.framework presents shared files as owned by root, so in practice the command is the guest's root user, which reaches nothing but this disposable guest and the shares (a read-only share is enforced by the host device, not by guest permissions). Each launch boots one VM for one command or terminal lifetime and stops it when the command ends; there is no persistent guest and therefore no cross-command guest state to route. The runner validates every guest reply against the launch's request id, nonce and sequence (stale or replayed replies end the command), drains every decoded reply before waiting for more data, relays a terminal's bytes in raw mode, and on `SIGTERM`/`SIGHUP`/`SIGINT` stops the VM before exiting. The guest agent flushes file systems before reporting the exit status and then powers the VM off; the runner waits up to 5 seconds for that, then stops the machine itself. A guest that stops before connecting fails the launch at once.

## Guest resources recipe

`packages/desktop/native/isolated-vm-workspace/guest-image/` builds licence-clean local resources in an `aarch64` Linux build container: `kernel.config` is applied on top of `make allnoconfig` of an upstream kernel.org longterm kernel (verified after `olddefconfig`: PCI host generic, virtio PCI, virtio vsock, virtio-fs/FUSE, devtmpfs, Unix98 PTYs, virtio net with kernel DHCP), and the initramfs holds the statically linked Go guest agent plus Ubuntu's `busybox-static` with its applet links. `sign-dev-helper.sh` copies the release runner to a local folder and signs it ad hoc with `orvlet-isolated-vm.entitlements`; this is for local development and acceptance tests, and packaged builds are not changed by it.

## Row 736 implementation status

Integrated: the core handlers, the shared execution adapter route, the settings fields and the Settings switch above, the runner fixes (main-actor VM lifecycle, host message sequence, pending-reply drain, guest-stop detection, signal stop, raw terminal relay, console diagnostics), and the guest agent fixes (vsock connect without `x/sys`, `/proc` before reading launch settings, `/dev/pts` after devtmpfs, flush and power-off). The runner is not yet bundled into the packaged app or signed with the release identity; until it is, a user configures a locally built, entitled runner.

## Verification

Source verification must exercise the production Bash and TerminalStart caller paths with a controllable guest-runner test seam, including read-only/write workspace mounting decisions, exact VM workspace identity, command/result framing limits, denied/malformed/stale replies, cancellation and cleanup, no host fallback, and every network mode. On macOS, native verification must additionally run the Virtualization.framework helper with a valid local `aarch64` kernel/initramfs and guest agent: mount a disposable workspace, run a command, observe a host-workspace write only in Workspace write mode, reject a host-home access attempt, and stop the VM cleanly. A parser or configuration test does not satisfy VM acceptance. The macOS guest test is an explicit gate whenever the required local guest resources are unavailable.

## Desktop configuration status

Settings shows configured resource paths on the local macOS host. The sandbox settings read view
includes VM resources, while its mutation contract accepts only policies, profiles and private-state
guard changes. Resource changes remain user-level file edits while that contract lacks a resource
update. Choose the project's network in its policy editor. Allowlist remains unsupported in the VM.
