# Multi-repository migration pipeline

## Goal

Run one coordinated agent refactoring across several local Git repositories that depend on each
other (a library and the services that use it): the same migration instructions, repository by
repository in a declared order, each on its own branch, each checked by the repository's own test
command, each committed, with every later repository told what changed upstream. The pipeline stops
at the first repository that fails, so nothing downstream is migrated against a broken upstream, and
it can be resumed after the user fixes the failure.

Everything runs on this Mac, in the user's own clones. Nothing is pushed, no pull request is opened
and no remote is contacted: publishing the branches stays the user's step.

## Command

```text
orvlet migrate run --spec <migration.yaml|.json> [--approvals deny|ask] [--approve-checks] [--resume] [--json]
orvlet migrate status --spec <migration.yaml|.json> [--json]
```

A light command (dispatched before the agent runtime, like `orvlet agent run`,
`specs/headless-server.md`): each repository's agent session is its own `orvlet acp` process in that
repository, so tool permissions, the command sandbox, CommandInbox admission, persistence and the
offered-tool gate are those of any task. The migration command never approves a tool call itself.

Exit codes: 0 when every repository is migrated (or had nothing to change), 1 when a repository
failed or was refused, 2 for usage or specification errors.

## Specification file

YAML or JSON, validated completely before anything starts (unknown keys are refused):

```yaml
version: 1
name: logger-v2                     # [a-z0-9][a-z0-9-]{0,63}
branch: orvlet/migrate/logger-v2    # optional; this is the default
mode: edit                          # build | edit (default edit; plan cannot change files)
agent: default                      # optional main-agent profile
prompt: |
  Replace the deprecated `log.write` API with `logger.info`.
repositories:                       # 1 to 20, in dependency order (upstream first)
  - path: ../logger                 # relative to the specification file
    check: { command: npm, args: [test] }
  - path: ../service-a
    prompt: Also update the service's README.   # optional, added for this repository
    check: { command: npm, args: [test], timeoutSeconds: 600 }
```

- `path` must resolve (after `realpath`) to the top folder of a Git work tree, and each repository
  may appear once.
- `check` is a fixed argument list (never a shell string), run in the repository with a timeout
  (default 600 s, at most 3,600 s); its exit code decides. Without `check` a repository passes when
  its agent turn ends normally. How a check runs, and when it needs the user, is below ("Checks").

## Per repository, in order

1. **Clean start.** `git status --porcelain=v1 --untracked-files=all` must be empty; a repository
   with uncommitted changes is refused ("… has uncommitted changes; commit or stash them first") and
   the pipeline stops before touching it.
2. **Branch.** The current `HEAD` commit is recorded as the base, then `git switch -c <branch>`
   creates the branch. An existing branch of that name is refused unless `--resume` continues a
   repository whose recorded state is on that branch.
3. **Agent turn.** A new ACP session in the repository runs one prompt: the migration prompt, the
   repository's own prompt, and a section "Already migrated upstream" listing each earlier
   repository's name, commit and changed files. Mode `edit` lets the agent edit files without
   asking; commands still ask and are denied unless `--approvals ask` answers them on the terminal.
   A turn that does not end normally fails the repository.
4. **Check.** The check runs as described in "Checks"; a refusal, a non-zero exit, a timeout or a
   spawn failure fails the repository (its output's last 4 KiB is kept in the state).
5. **Commit.** When the working tree changed, the index is reset to `HEAD` and the paths Git
   reported as changed **before the check ran** are staged by literal pathspec (`git add -A --pathspec-from-file=- --pathspec-file-nul`, each
   path as `:(literal)<path>`) and committed with `git commit -m "<name>: automated migration"` on the
   branch. Nothing the check created or changed is ever staged or committed (see "Files the check
   changed"). No change is recorded as `unchanged` and the pipeline continues.

Every Git call goes through the hardened Git helper (`@orvlet/shared/node/hardened-git`) at the
`internal-write` level (`specs/git-hardening.md`): the repository's hooks, filters, signing and
helper programs never run, and inherited `GIT_*` variables are ignored. Commits use the user's
configured identity and are not signed; a missing identity fails the repository with Git's message.

A failed repository keeps its branch and working tree exactly as the agent and the check left them,
for the user to inspect. Later repositories are `pending`.

## Checks

A check runs code the agent may just have written (a test script, a `package.json` script), so it
is treated like an agent command, not like trusted code:

- **Approval.** The approvals policy applies: with `--approvals deny` (the default) a check is
  refused ("The check needs your approval: pass --approve-checks, or --approvals ask to be asked")
  unless the user passed `--approve-checks`, which approves the checks written in the specification
  for this run only. With `--approvals ask` the terminal asks before each check (only when stdin is
  a terminal; otherwise it is refused) and shows the command, the repository and the sandbox.
- **Any agent change counts.** A check may read any file in the repository (a test imports the
  code under test, a runner reads its manifests and configuration), so there is no list of "files the
  check reads". Instead the whole repository is recorded before and after the agent turn: every file
  and symbolic link below the repository's top folder, **including ignored and untracked ones**
  (everything except `.git` folders and files), by type, size, inode, mode, modification and change
  time, and a symbolic link's target. The change time cannot be set by an ordinary process, so an
  edit that restores the modification time is still seen. When the agent turn changed, added or
  removed anything, or Git reports changes since the base commit, or the repository is being resumed
  after an earlier agent attempt, the check is refused ("The agent changed <n> files (<first
  paths>…), which the check may run; review them and confirm with --approvals ask on a terminal")
  unless the user confirms that specific run in `--approvals ask` on a terminal, where the question
  lists the changed paths. `--approve-checks` never covers an agent change: it approves a check only
  when the agent changed nothing. A repository with more than 200,000 entries is treated as changed.
- **Sandbox.** An approved check runs through the command sandbox (`orvlet sandbox --mode
  workspace-write --network off --private-tmp <scratch> --hide <folder>… --cwd <repository> --
  <command> <args…>`, `specs/cli-sandbox.md`):
  - it can write only the repository and a private scratch folder created for this check (0700 in
    the temporary folder, removed afterwards), which replaces the shared temporary folders and the
    home tool caches (`~/.npm`, `~/.cache`, `~/Library/Caches`, `~/.cargo/registry`, `~/go/pkg/mod`,
    `~/.m2/repository` and the rest of `specs/command-sandbox.md`'s list): `TMPDIR`, `TMP`, `TEMP`,
    `XDG_CACHE_HOME` and `npm_config_cache` point into it, so a check cannot plant anything in a
    cache another program later runs;
  - it cannot read or write the well-known credential folders and files of the home folder:
    `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.config/gcloud`, `~/.azure`, `~/.kube`,
    `~/.docker`, `~/Library/Keychains`, `~/.netrc` and `~/.git-credentials` (Seatbelt denies reads of
    each; bubblewrap mounts an empty folder over a folder and `/dev/null` over a file). Other files of
    the home folder stay readable (the sandbox is a write and network boundary), for example
    `~/.npmrc`, which package managers read for their configuration; with the network off and the
    check's own changes never committed (below), what it reads cannot leave this Mac through the
    check;
  - it cannot use the network, cannot read Orvlet's private state, and fails if sandboxing is
    unavailable (never retried without it).
- **Environment.** Only `PATH`, `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG` and `LC_*` are passed (the
  sandbox then points the temporary variables at the scratch folder); no token, key, proxy credential
  or `ORVLET_*` variable.
- **Files the check changed.** The repository is recorded again after the check, the same way. The
  check's own changes (build output, caches, a planted file) are never committed: only the paths Git
  reported before the check are staged (step 5). When the check changed a path the agent had changed
  (so its content is no longer only the agent's), the repository is refused ("The check changed files
  the agent changed: <paths>; nothing was committed") and nothing is committed. Otherwise the commit
  is made and the check's changes stay in the working tree, uncommitted, listed in the state
  (`checkChangedFiles`, at most 50) and printed ("The check changed <n> files (…), left
  uncommitted."). Before staging, the index is reset to `HEAD` (`reset -q`), so nothing the check
  staged is committed; a check that moved the branch (made a commit) refuses the repository ("The
  check changed the branch's commits; nothing was committed").

## State

`~/.orvlet/cli/migrations/<sha256(realpath of the specification file) prefix>.json` (folder 0700,
file 0600, atomic writes), owned only by the running `orvlet migrate` process:

```json
{ "version": 1, "name": "logger-v2", "spec": "/abs/migration.yaml", "branch": "orvlet/migrate/logger-v2",
  "repositories": [ { "path": "/abs/logger", "status": "committed", "base": "<sha>", "commit": "<sha>",
  "changedFiles": ["src/log.ts"], "checkChangedFiles": ["coverage/index.html"], "sessionId": "sess_…" },
  { "path": "/abs/service-a", "status": "failed",
  "error": "The check exited with 1.", "checkOutput": "…" } ] }
```

`status` is `pending`, `running`, `committed`, `unchanged`, `failed` or `refused`. A second
`orvlet migrate run` for the same specification without `--resume` is refused while a state file
exists ("A migration state exists; pass --resume to continue or delete <file>"). `--resume` skips
`committed` and `unchanged` repositories, and continues a `failed`, `running` or `refused`
repository on its existing branch when that branch is checked out (a repository refused before its
branch was created starts over with the clean-start check) (the clean-start check then only requires that the branch is checked out; the agent
turn runs again with the same prompt, and its check always needs a terminal confirmation, as above).
`orvlet migrate status` prints the state.

## Verification

`apps/orvlet-cli/packages/cli/test/migrate-command.test.ts` against scratch Git repositories in a
scratch home (with its own `.gitconfig` identity) and a scripted OpenAI-compatible model server on
127.0.0.1. Runs that must confirm a check drive `orvlet migrate` through a pseudo-terminal
(`/usr/bin/script`) and answer the question: two repositories migrated in order on the branch with
one commit each (each check confirmed on the terminal, which lists the agent's changed file, and run
in the sandbox with the minimal environment), a check refused under `--approvals deny` without
`--approve-checks`, `--approve-checks` refusing a check after any agent change, including a change
to an ignored file only, while approving it when the agent changed nothing (and the check then runs
with a private temporary folder: it cannot write the shared temporary folder or a home tool cache,
and cannot read `~/.ssh` of the scratch home), an agent that edits the check's own script has the
check refused even with `--approve-checks` (the edited script never runs), a check that writes a
file leaves it uncommitted and listed while the agent's change is committed, a check that rewrites
the agent's file refuses the commit, the downstream prompt naming the upstream commit, a hook
planted in a repository never runs, a failing check stops the pipeline before the next repository, a
dirty repository is refused, `--resume` finishes after the failure is fixed, specification
validation errors. `apps/orvlet-cli/packages/cli/test/sandbox-command.test.ts` covers the two new
`orvlet sandbox` options.
