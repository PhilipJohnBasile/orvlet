# Portable sandbox environments: manifests, snapshots and safe rehydration

## Goal

A user can describe a disposable execution environment for a task in a portable manifest: what it
may mount, which pinned bundles (skills, packages) and staged inputs it holds, which network hosts
and domain-scoped credentials it may use, and its resource limits. The Local Host creates the
environment as an OS-sandboxed folder, the user approves snapshots of its declared artifacts, and
after the environment is lost or destroyed it can be rehydrated into a new instance that keeps the
durable task owner, binds to a new lease and never replays tool effects whose completion is
unknown.

This is local-first. There is no hosted sandbox, account or vendor runtime: an "environment" is a
folder on this Mac confined by the existing command sandbox (`specs/command-sandbox.md`). The user
manages environments with the CLI (`orvlet sandbox env …`); an agent task uses the environments
its user approved for it through the `SandboxEnv` tool ("Agent tasks" below). Desktop UI is not
part of this feature.

The implementation is `@orvlet/adapters/sandbox-env` (lifecycle, runs, containment, snapshots and
the agent runtime's port); `apps/orvlet-cli/packages/cli/src/sandbox-env/command.ts` parses the
CLI's arguments and prints.

## Separation of execution, session state and inference

The manifest keeps three concerns apart and the environment owns only the first:

- **Command execution**: the instance folder, its sandbox profile, network policy, credential
  brokers and resource limits.
- **Session state**: durable records on the Local Host (`~/.orvlet/cli/sandbox-environments/<name>/`:
  approved manifest, owner and lease, snapshots, effect journal). They are write-protected from
  every sandboxed command by the private-state rules and hidden from the environment's own
  commands. `sessionState.retainSnapshots` (1–50, default 5) bounds how many snapshots are kept;
  older ones are removed when a new snapshot is taken. The folder is created with mode 0700.
- **Model inference**: `inference.provider` is a declaration only. The environment never loads a
  model or contacts a provider, and sandbox locality does not imply local inference; `status`
  prints the declared provider separately.

## Manifest (`version: 1`, runtime-validated, strict)

```json
{
  "version": 1,
  "name": "demo",
  "setupRevision": "r1",
  "execution": {
    "network": "off",
    "allowedHosts": [],
    "resources": { "timeoutSeconds": 600, "cpuSeconds": 300, "maxFileBytes": 104857600, "maxOutputBytes": 1048576 }
  },
  "mounts": [{ "name": "src", "source": "/abs/path", "access": "read-only" }],
  "staged": [{ "source": "/abs/file", "target": "inputs/data.csv", "sha256": "<hex>" }],
  "bundles": [{ "kind": "skill", "name": "lint", "source": "/abs/folder", "sha256": "<tree digest>" }],
  "secrets": [{ "name": "tracker", "url": "http://127.0.0.1:8080/api", "header": "Authorization", "format": "Bearer {secret}" }],
  "artifacts": ["outputs"],
  "cachePaths": ["cache"],
  "sessionState": { "retainSnapshots": 5 },
  "inference": { "provider": "local:orvlet-engine" }
}
```

- `name`: 1–40 lower-case letters, digits and `-`. Paths inside the instance (`target`,
  `artifacts`, `cachePaths`) are relative, normalized, without `..`, and may not overlap
  `meta`, `mounts`, `bundles` or `tmp`.
- `mounts` sources are absolute. A mount is a symbolic link `mounts/<name>` in the instance to the
  source's real path; `read-write` adds the source to the sandbox's writable roots, `read-only`
  does not. Reads are not restricted by the OS sandbox (as everywhere in `command-sandbox.md`), so
  a read-only mount restricts writes, not reads.
- `staged` files are copied into the instance's work folder; their SHA-256 is pinned and checked
  on every create and rehydrate.
- `bundles` (`skill` or `package`) are copied into `bundles/<kind>/<name>`, which is not
  writable by the environment's commands. Their tree digest (SHA-256 over sorted relative paths,
  file modes and file digests; symbolic links refused) is pinned.
- `secrets` are domain-scoped credential brokers (`specs/credential-broker.md`). The secret value
  comes from the caller's `ORVLET_BROKER_SECRET_<NAME>`; it is never written to disk, never placed
  in the command's environment or arguments, and is redacted from the command's output. Secrets
  require `network: "allowlist"`.
- `execution.network`: `off` (no sockets) or `allowlist` (the loopback proxy of
  `command-sandbox.md`, hosts in `allowedHosts` only, no prompts). There is no `on`.
- Resources: `timeoutSeconds` (wall clock; the process group is killed), `cpuSeconds` and
  `maxFileBytes` (`ulimit -t` / `ulimit -f` inside the sandbox), `maxOutputBytes` (output past
  it is dropped and reported). Memory limits are not enforced on macOS.

The manifest digest is the SHA-256 of its canonical JSON (sorted keys after validation).

## Approval

Nothing is created, reused, restored or changed without the user's approval of an exact digest:
`create` and `update` require `--approve <manifest digest>`; a snapshot is used for rehydration
only after `approve-snapshot <id> --digest <snapshot digest>`. Without the flag the command prints
the digest and refuses. Approvals are refused when the CLI itself runs inside a sandboxed command
(`ORVLET_COMMAND_SANDBOX` is set), and the state folder is write-protected for sandboxed commands, so
a model-proposed manifest does not authorize execution, broader networking or a bundle install by
itself.

## Owner task

The owner of an environment is a task of the Local Host: a root task (not a subagent session) of
the agent session store that `/tasks` lists, read through bootstrap's public `readOrvletSession`
(the CLI) or the runtime's own session store (the agent runtime). `--task <id>` takes the task's
full id.

- An unknown id, a subagent session ("… is a subagent session of <parent>; name its task.") or an
  archived task is refused: "No Local Host task with the id <id>. Nothing was changed." (for an
  archived task: "Task <id> is archived. Nothing was changed."). The store being unreadable
  refuses too. Nothing is created, approved, changed or reconciled for a task that does not exist.
- The owner's workspace identity is the task's own: `workspaceIdentity?.trim() || workspacePath`
  (`SessionInfo.workspaceID?.trim() || SessionInfo.directory`). `--workspace` is optional; when
  given it must equal that identity, otherwise the command refuses ("Task <id> belongs to the
  workspace <identity>, not <given>. Nothing was changed."). A path equal to a remote task's
  directory is not its identity.
- `create`, `approve`, `update`, `rehydrate` and `reconcile` resolve the task this way on every
  call and then compare it with the recorded owner (task id and workspace identity). `run`,
  `snapshot` and `destroy` are bound by the lease instead.
- Records written before tasks were bound carry no workspace identity. They are accepted only for a
  task that exists with exactly the recorded id; the next change that writes the owner record
  records the task's identity. Nothing else in such a record changes.

## Owner, lease and instances

- `approve <manifest.json> --task <id> [--workspace <identity>] --approve <digest>` records the
  approved manifest and the owner with no instance (`instanceState: "approved"`, lease epoch 0).
  This is how a user approves an environment for an agent task without creating it: the task's
  agent creates the instance on its first `SandboxEnv` call. It refuses when an environment of that
  name exists, unless it is an approved, never-created environment of the same owner (the approval
  is then replaced).
- `create <manifest.json> --task <id> [--workspace <identity>]` records the durable owner
  (`taskId`, the task's workspace identity, the OS user id) and a lease `{ id, epoch, instanceId }`
  (an approved, never-created environment of the same owner and digest is created at epoch 1). The instance is `~/.orvlet/workspace/sandbox-env-<instanceId>/`
  with `meta/instance.json` (marker), `work/` (the command's workspace and cwd), `tmp/` (private
  temporary folder), `mounts/` and `bundles/`.
- Every command that acts on the instance (`run`, `snapshot`, `destroy`) must name the current lease
  (`--lease <id>`); a lease from before a rehydration is refused as stale. `rehydrate`, `update`
  and `reconcile` must name the owner task ("Owner task" above); another owner, another OS user or
  a different workspace identity is refused. Paths alone never identify an owner.
- Warm reuse: `create` for an existing environment with the same owner, a live instance and the
  same approved manifest digest reuses that instance and lease ("warm"); it reports the setup
  revision and network policy. `update` with a new approved manifest keeps owner and lease; when
  the setup revision, bundles, staged inputs or network policy changed, the declared `cachePaths`
  are cleared (incompatible caches invalidated) and bundles and staged inputs are re-installed.
- `destroy --lease <id>` removes only the current instance: the path must be exactly
  `~/.orvlet/workspace/sandbox-env-<instanceId>`, a real folder (not a link), with a marker naming
  this environment and instance. Nothing else is removed. A run still holding the instance (its
  process alive) refuses destroy. Owner, snapshots and journal are kept.

## Running commands

`run <name> --lease <id> -- <executable> [args…]` runs inside the instance: workspace-write rooted at
`work/`, private `tmp/`, writable read-write mounts, network per manifest, the state folder and
other instances hidden. Each run is journaled: an `intent` record (effect id, lease, argv with
secrets redacted) is written durably before the process starts and a `result` record (exit code)
after it ends. A run is refused while the journal holds an uncertain effect.

### Processes a command leaves behind

A command may detach descendants from its process group and session (`setsid`, a double fork).
They are reparented to launchd, and nothing `ps` shows links them to the run (macOS `ps -E` does
not show other processes' environments, so an inherited environment marker cannot find them). They
do keep the run's Seatbelt sandbox, and the command profile allows signals only to processes of the
same sandbox instance (`(allow signal (target same-sandbox))`).

- Every run starts a **containment anchor** inside its sandbox, next to the command: a POSIX `sh`
  that uses only builtins, runs in its own process group (so the parent-death watchdog's group
  kill does not end it), ignores SIGTERM/SIGHUP/SIGINT, works in `/`, and talks to the CLI over
  two pipes the command never receives (fds 4 and 5). For the anchor, `kill -0 <pid>` succeeds
  exactly for processes of this run's sandbox, whatever their parent, group or session.
- When the command has exited (or reached its time limit), the CLI lists this user's processes and
  asks the anchor to stop (SIGSTOP) those in the sandbox, repeating until a listing finds no new
  one (a forking process cannot outpace the sweep), then to kill (SIGKILL) the stopped set, then to
  probe again. Then the run's own process group (the watchdog) is ended. Only after that is the
  `result` recorded, with `stoppedProcesses` (killed) and `lingering` (still alive, or another
  process using the instance folder). A result with `lingering` keeps the effect uncertain.
- When the CLI dies, the anchor reads end of file without `quit`, sweeps the whole pid range
  (`kill -0` for 2…99999, about one second), stops and kills what it finds and exits. No result was
  recorded, so the effect stays uncertain (`no-result`) until reconciled.
- When the anchor is gone before the sweep (a command can signal it, since it is in the same
  sandbox), nothing can be said about the run's processes: no result is recorded, the run fails
  with "… effect <id> is uncertain until reconciled", and the next run is refused until the user
  reconciles it. This is the remaining limit: a command that kills its anchor can leave detached
  processes running, and they are then reported as an uncertain effect, not stopped.
- Processes outside the sandbox are never signalled. Another process working in the instance
  folder or holding a file in it (`lsof`; it may be the user's shell) is reported, never killed;
  `run`, `update`, `snapshot` and `destroy` refuse with "Other processes are using the instance
  folder: … End them first. Nothing was …" while one remains.

## Agent tasks (`SandboxEnv` tool)

The agent runtime (`createOrvletApp`: the TUI, `orvlet -p`, ACP and the protocol server) registers
the `SandboxEnv` tool when the state folder holds at least one environment when the app starts
(`createNodeSandboxEnvPort`, `@orvlet/adapters/sandbox-env`). Its description lists the
environments by name; it is kept in the Compact prompt profile, not in Minimal, and the restricted
profile turns it off.

- Input: `environment` (name), `command` (at most 16 KiB, run as `/bin/sh -c <command>` in the
  instance's `work/` folder like `run`), optional `description`. Time, CPU, file-size and output
  limits are the approved manifest's; the call cannot change them.
- Owner: the calling session's task, which is its root session (followed through `parentID`, at
  most 32 levels) in the runtime's session store, resolved and checked exactly as for `--task`. A
  subagent of a task uses that task's environments. An environment of another task or workspace is
  refused ("… belongs to another task or workspace. Nothing was run.").
- Each call first ensures the instance under the environment lock, then runs:
  - `approved` (never created): a new instance and lease at epoch 1 (`instance: "created"`);
  - live instance: reused with its lease (`"warm"`);
  - instance lost (its folder is gone) or destroyed: rehydrated exactly as `rehydrate` (all
    checks first, the latest approved snapshot under the approved manifest, a new instance and
    lease at `epoch + 1`, the same owner, output identity checked, uncertain effects listed and
    never re-run) (`"rehydrated"`); without an approved snapshot the call refuses and nothing is
    created;
  - anything else (a foreign folder, a live run, an unreadable record) refuses.
  The run is then admitted with the lease the ensure step returned: if another client rehydrated
  or changed the lease in between, the run is refused as stale and nothing runs. An uncertain
  effect blocks the run until the user reconciles it with the CLI.
- The tool never approves anything: manifests and snapshots are approved by the user with the CLI
  and an exact digest. A manifest proposed by the model authorizes nothing.
- Output: `environment`, `instance` (`created|warm|rehydrated`), `lease_epoch`, `effect_id`,
  `exit_code`, `stdout`, `stderr` (redacted, at most the manifest's output limit each; the model
  sees at most 60,000 characters), `timed_out`, `stopped_processes`, `lingering` (pids still
  running or using the instance: the effect is uncertain), `uncertain_effects` (ids listed after a
  rehydration).
- Cancelling the call kills the command's process group; containment then runs as for every run,
  and the result records exit code 130.
- Permission: like `RemoteExec` (`specs/remote-exec-environments.md`): it asks before it runs,
  plan mode refuses it, headless runs deny it unless the mode allows it, Full access runs it
  without asking. Rules use their own key, `SandboxEnv(<environment>:<command prefix>)`, with the
  same matching, so a Bash rule never allows an environment command and a rule for one
  environment never allows another.

## Paths inside an instance never follow links

Commands may write anything into `work/`, including symbolic links to host files and folders. The
CLI runs `update`, `snapshot`, cache clearing, staged-input installation and restore outside the
sandbox, so it resolves every path it reads, writes or removes inside `work/` component by
component with `lstat`: the root must not be a link, every existing folder on the way must be a
real folder and the final component must not be a link. A link anywhere refuses the operation
with "… is a symbolic link; links are refused. Nothing was changed."

- `update` with a setup change checks every declared cache path (of the previously approved
  manifest) and every staged target (of the new one) before it clears or installs anything; a
  link refuses the update and the previously approved manifest stays in force. An existing staged
  target must be a regular file; it is removed and the copy is created exclusively
  (`COPYFILE_EXCL`), so a link planted after the check is never written through.
- Cache clearing removes the resolved path; `rm` removes links inside a cache folder, never their
  targets.
- `snapshot` refuses an artifact path through a link (and, as before, a link inside an artifact
  folder); no snapshot folder is left behind.
- `destroy` removes the instance folder; links inside it are removed, not followed.
- Residual race: the checks run under the environment lock while no run of this environment is
  live, after every process of earlier runs was ended by its anchor and with no other process
  using the instance folder. Only a process that survived a run whose anchor it killed (its effect
  is then uncertain) could still swap a folder for a link between the check and the copy; the
  exclusive copy prevents writing through a final-component link, but not through a swapped
  intermediate folder.

## Snapshots

`snapshot <name> --lease <id>` copies the declared `artifacts` (regular files and folders; links are
refused) from `work/` into a new snapshot with each file's digest and a snapshot digest over the
manifest digest and the file list. Ephemeral content (everything else, `tmp/`, caches) is not kept.
At most 256 MiB.

## Rehydration

`rehydrate <name> --task <id> [--workspace <identity>]`, in this order, failing closed before
anything is created:

1. Owner and OS user match; no live instance exists (it was destroyed, or its folder is gone).
2. The latest approved snapshot exists and was taken under the currently approved manifest digest.
3. Every mount source exists; every secret is available in the caller's environment; every staged
   file and bundle matches its pinned digest.
4. Intents without a result become **uncertain** effects. They are listed and never re-run.

Then a new instance and a new lease (`epoch + 1`) are created, staged inputs and bundles are
installed, the snapshot's files are restored and every restored file's digest and the restored tree
digest are checked against the snapshot (output identity). Any failure removes the new instance and
leaves the previous lease unchanged.

`reconcile <name> --effect <id> --outcome applied|not-applied` records the user's decision about an
uncertain effect; it never runs anything. `status <name> [--json]` and `list` show the records.

## Verification

- `apps/orvlet-cli/packages/cli/test/sandbox-env.test.ts`: manifest validation and digests, approval
  refusal, owner/lease checks, stale lease refusal, destroy refusing foreign folders and links,
  fail-closed rehydration for a missing mount, missing secret and changed bundle, uncertain effects
  not replayed, output identity, warm reuse and cache invalidation, output redaction, and links
  planted in `work/` (intermediate and final components) refused by snapshot and update with host
  files untouched; with `ORVLET_TEST_REAL_SANDBOX=1` the links are planted by a real sandboxed run.
  Containment: the anchor kills a double-forked `setsid` daemon of its own sandbox and leaves the
  same daemon started outside it running; its end-of-file sweep kills the daemon when the request
  pipe closes; with real Seatbelt a run's daemon writing a counter to a read-write mount is killed
  before the result (the counter stops), a CLI killed mid-run leaves no daemon and an uncertain
  effect that blocks the next run until reconciled, a command that kills its anchor fails closed
  (uncertain effect), and a process outside the sandbox in the instance folder makes destroy
  refuse without being killed.
- A built-CLI acceptance (receipt of ledger row 1505) on real Seatbelt with a loopback broker
  service: disallowed host refused, redirect to another host does not carry the secret, echoed
  secret redacted from output, and links planted by a sandboxed run refused by snapshot and
  update while host files stay unchanged.
- Not covered: Linux bubblewrap runtime, desktop UI, hosted providers (there are none), memory
  limits.
- `apps/orvlet-cli/packages/cli/test/sandbox-env-agent.e2e.test.ts` (built CLI, real Seatbelt, a
  scripted model on 127.0.0.1, isolated home): a task created by `orvlet exec`, approved with
  `approve`; build mode denies `SandboxEnv`; Full access creates the environment (epoch 1), reuses
  it warm, refuses another task, rehydrates it after its folder was deleted (epoch 2, same owner,
  restored output), and the old lease is stale. A daemon probe (a double-forked `setsid` daemon
  counting into a read-write mount) through `run` and through `SandboxEnv`: the daemon is dead when
  the call returns, the counter does not change in the following 3 seconds or after `destroy`, and
  the journaled result has `stoppedProcesses` and no `lingering`.
- Owner tasks: unknown, subagent and archived tasks refused; `--workspace` must equal the task's
  identity (a remote task's directory is refused); legacy records bind on the next change.
- `SandboxEnv` (`apps/orvlet-cli/packages/core/test/sandbox-env-tool.test.ts`): registration,
  permission rules and output; the port (`cli/test/sandbox-env.test.ts`) creates an approved
  environment on the first call, reuses it warm, rehydrates it after its folder was deleted (epoch
  2, same owner, uncertain effect listed and not re-run), refuses another task, refuses a lease
  changed between ensure and run, and with real Seatbelt runs the command in the instance.
- Not covered: the desktop's task UI shows no environment; the Local Host's own task index (desktop
  archive state) is not consulted, only the agent session store.
