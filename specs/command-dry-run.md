# Dry run of a shell command before approving it

## Goal

A shell command approval asks the user to trust a command they may not fully understand. Codex
offers a deterministic sandboxed dry run: see what the command would change before it runs for
real. Orvlet runs the command against a copy-on-write clone of the project.

## Interface

- On a Bash approval card (the permission panel for a shell command), **Dry run** runs the command
  in a copy and shows, below the command: the exit code (or that it timed out), "It changed no
  files" or each added, changed and deleted file with a unified diff of text files, and the
  command's error output. **Dry run again** repeats it. The approval choices are unchanged: a dry
  run approves nothing, and the real command still needs the user's answer.
- `IOrvletAgentService.dryRunCommand` routes by workspace like other workspace methods, so a remote
  workspace's dry run happens on its host (which must be macOS).

## What happens (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/command-dry-run.ts`)

1. The agent method `workspace/dryRunCommand { workspace, command, cwd? }` clones the project folder
   into a new temporary folder with `cp -c -R -p` (APFS `clonefile`: no data is copied, times are
   kept). A volume without clones fails with "A dry run needs the project on an APFS volume." Other
   systems answer "A dry run needs macOS".
   For a worktree or submodule project, whose `.git` file points at a Git folder outside the
   project, that Git data is cloned too and the clone's `.git` file points at the private copy
   (`makeCloneGitPrivate`, see `specs/subagent-isolation.md`), so a `git commit` in the dry run
   changes only the copy.
2. The command runs in the clone (its working folder mapped into the clone when it is inside the
   project) through the execution adapter, under the command sandbox: Workspace write for the clone,
   **no network**, and the original project folder and its Git folders explicitly protected
   (`protectedRoots`), so even an absolute path to the original is refused. A private temporary
   folder in the dry run's scratch folder (`privateTemporaryRoot`) replaces the shared temporary
   folders (`$TMPDIR`, `/tmp`, `/var/tmp`, the per-user cache folder) and the home tool caches
   (`~/.npm`, `~/.cache`, …) as the only writable place outside the clone; `TMPDIR`, `TMP`, `TEMP`,
   `XDG_CACHE_HOME` and `npm_config_cache` point into it. Without an enforcing sandbox the dry run is refused.
   Timeout 120 seconds; output up to 64 KB.
3. The clone is compared with the original (`.git` is skipped): files are listed as added, deleted
   or modified (size, time, then bytes). At most 200 changes and 100,000 files are compared
   (`truncated` says when there were more); text diffs cover files up to 256 KB, binary files are
   named only.
4. The scratch folder (the clone, the Git copy and the private temporary folder) is deleted,
   whatever happened. Nothing the command wrote outlives the dry run.

## Limits

A dry run shows the effect on the project's files only. Effects outside the project (other
folders, shared temporary folders and tool caches, which the sandbox refuses), network calls (refused) and time-dependent behavior can make
the real run differ. Commands that need the network fail in the dry run.

## Verification

`packages/services/test/commandDryRunHost.test.ts`: the Host's agent service starts the real built
agent against a temporary Git repository; the dry run of a command that appends to a file, deletes
one, adds one, tries an absolute write to the original and commits reports exactly those three
changes with matching diffs; the original files, Git status and history are unchanged and the
clone is removed.

`apps/orvlet-cli/packages/bootstrap/test/command-dry-run-git.test.ts` (real git, real sandbox-exec):
for a worktree project and for a submodule project, a `git commit` in the dry run succeeds and the
original branch (and the submodule's Git folder) do not move; `$TMPDIR` is a private folder that is
gone afterwards; writes to the shared `/private/tmp` and to the home tool cache are denied.
