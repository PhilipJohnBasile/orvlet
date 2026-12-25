# Isolated subagents

## Goal

A subagent that experiments (runs builds, rewrites files, tries a migration) should not be able to
disturb the parent task's project or another subagent working at the same time, and should not see
more of the user's environment than it needs. Osaurus runs subagents in isolated sub-shells with
separate environment variables and ephemeral workspaces; Orvlet does the same per agent profile.

## Profile fields

In an agent profile's frontmatter (`specs/agent-profiles.md`; parsed in
`core/src/subagent/profile.ts`):

```yaml
isolation: clone
environment:
  - NPM_CONFIG_*
  - MY_BUILD_FLAGS
```

- `isolation: clone` (absent means the parent's project, as before).
- `environment`: patterns of variables the subagent's commands inherit besides the core ones
  (`PATH`, `HOME`, shell and locale; the shell environment policy's `inherit: core`). Only with
  `isolation: clone`. Secret-looking variables are still removed (`specs/shell-environment-policy.md`):
  the list cannot pass tokens or keys.

## What happens (`core/src/subagent/isolation.ts`, `core/src/runtime/methods/subagent.ts`)

1. Before the child runtime starts, the parent project folder is cloned with `cp -c -R -p` (APFS
   `clonefile` on macOS; `--reflink=auto` on Linux) into
   `<agent storage>/agents/workspaces/<child session>/<project name>`, below the agent's storage
   folder (not a temporary folder). A clone failure, or a system without the command sandbox, stops
   the subagent with a clear error; it never falls back to the parent's folder.
   A worktree or submodule project has a `.git` file that points at a Git folder outside the
   project (the main repository's `.git/worktrees/<name>`, or the superproject's
   `.git/modules/<name>`). The sandbox makes the folder a `.git` file points at writable, so a clone
   that kept the pointer could commit to the original branch. The pointed-to Git data (the common
   Git folder, which holds the worktree's folder) is therefore cloned too, into
   `<child session>/.orvlet-private-git`, and the clone's `.git` file, the worktree's `commondir`
   and a submodule's `core.worktree` are rewritten to the copy
   (`packages/shared/src/command-sandbox-spawn/private-git-dir.ts`). A plain repository's `.git`
   folder is already inside the clone.
2. The child runtime's working folder and project root are the clone. Its execution port answers the
   sandbox question with the parent project's policy turned into **Workspace write in the clone**:
   the parent's network and automatic approval choices stay, the project's additional folders and
   extra writable folders are dropped, and the environment policy is the profile's allowlist. So
   every command of the subagent (Bash, terminals, hooks through the port) is sandboxed even when the
   parent runs without a sandbox. Each isolated child also owns a fresh private temporary/cache
   directory inside its container. Commands use the existing `privateTemporaryRoot` sandbox policy
   and environment redirects instead of shared temporary folders and home tool caches. A sibling
   clone created after a command starts is therefore still outside its writable roots, including
   when all agent storage lives in a temporary folder. The private directory is removed with the
   container; failure to create it stops the child and removes the incomplete clone. Successful Bash cwd capture uses this same pre-created private directory, so changing directories still returns the real new working folder without a write to shared temporary storage.
3. Every command also protects the original project, the original's Git folders (for a worktree
   or submodule, the folders its `.git` file points at) and every other subagent clone next to its
   own (`protectedRoots`), so sibling clones stay unwritable even where the storage folder is writable.
   The private-state storage guard recognizes only the existing clone directories
   `cli/agents/workspaces/` (or `agents/workspaces/` when the configured root is already CLI
   storage) as working copies. This exception does not grant a sandbox write: the clone must still
   be the command's writable workspace. Sibling clones, the parent project and every other
   private storage area remain protected. File-tool ownership uses the child-session container,
   including its private Git copy; the container and its immediate project/Git folders cannot be
   renamed, removed or replaced by guarded commands.
   File tools (Write, Edit) work in the clone; a path outside it asks as for any path outside the
   project (`specs/tool-approvals.md`).
4. When the subagent's run ends (completed, failed or stopped), its background commands are
   cancelled and the clone is removed. Its changes are not merged back: the subagent reports what it
   found or did, and the parent decides.

## Limits

Reads are not restricted (the sandbox never limits reads). A subagent whose commands the user
allowed to leave the sandbox (`dangerouslyDisableSandbox`) runs that command unconfined in the
clone's folder. A clone left behind by a crashed agent process stays in the storage folder until it
is removed by hand.

## Verification

`apps/orvlet-cli/packages/bootstrap/test/subagent-isolation.test.ts` (a real app, a request-driven
loopback model, real sandbox-exec): two isolated profiles run at the same time (one in the
background); each command runs in its own clone, sees only its allowed variable (not the other's,
not a secret-looking one), writes its own clone, is denied the other's clone and the parent
project; the parent project is unchanged and both clones are removed.
The two probes keep their full original shell bodies in disposable fixture-home scripts. The
model invokes each script by its literal path through the normal Bash tool, so the existing private
state checks and real command sandbox still apply. An inline computed path inside the storage
folder would be refused by the separate raw-command private-state policy before the OS isolation
probe could run; this test does not disable that policy or grant a sandbox escape.
`tests/subagent-private-state-workspaces.test.ts` covers both storage layouts: own-clone writes,
file-tool rejection of a different child's container and links into protected storage, real
Seatbelt denial of sibling/parent/settings writes and clone-root replacement, and read-only mode
continuing to deny the same own-clone write. A real isolated command also starts before a sibling
clone exists, waits for that sibling to be created, and remains unable to write it. This catches
shared-temporary-root admission independently of the storage exception. The original two-subagent
and Git tests remain required; a clone fixture outside Orvlet storage alone cannot establish the
private-storage boundary.
`apps/orvlet-cli/packages/bootstrap/test/subagent-isolation-git.test.ts` (real git, real
sandbox-exec, the real execution adapter): for a worktree project, the clone's `.git` points into
the subagent's storage; a sandboxed `git commit` in the clone succeeds on the private copy, the
original branch does not move, a write to the original's shared ref is denied, and the clone and
the copy are removed.
