# Hardened Git

Every Git process Orvlet starts itself runs through one helper,
`@orvlet/shared/node/hardened-git` (`packages/shared/src/node/hardened-git/`). A project downloaded
from anywhere may ship a hostile `.git/config`, `.git/hooks`, `.git/info/attributes` or
`.gitattributes`; opening it, browsing it, diffing it or letting an agent look at it must never run
a program that the repository names. Git the user runs in their own terminal, and Git the agent runs
through its Bash tool, are not covered here (`specs/tool-approvals.md`, `specs/command-sandbox.md`).

On macOS the desktop's Git additionally runs under the private-state guard
(`specs/command-sandbox.md`, "Private-state guard in Full access"); the helper does not change that
wrapping, it only decides Git's arguments and environment.

Runner task snapshots (`cli/src/environments/git-snapshot.ts`) use this same helper at
`internal-write`, with a private index, runner-specific driver overrides, no system/global
configuration, a 60-second deadline and a 64 MiB combined output cap. Git failure, timeout or
truncation aborts the snapshot; no partial output is accepted.

## Trust levels

Each call names one level. `GitCommandProvider.run` (packages/services) defaults to `read`.

| Level | Used for | Repository programs | User's global/system config |
|---|---|---|---|
| `read` | Automatic and background reads and user-clicked views: status, numstat, diff, the editor gutter, check-ignore, ls-files, log, blame, show, agent context snapshots, workflow `git.*` reads, read-only agent tools, find in files | never | global only, with every program-naming key overridden; system config off |
| `internal-write` | Orvlet-owned plumbing: attempts, the shadow worktree, checkpoints, auto-commit, working-tree snapshots, evaluation worktrees, agent app-control branch creation | never | as `read` |
| `user-action` | Explicit user mutations: commit, push, fetch, pull, switch/checkout, merge, rebase, cherry-pick, revert, stash apply, worktree add, conflict "mark resolved", hunk staging, submodule and LFS actions, clone | only after the user trusts the repository (below) | honoured in full: signing, credential helper, SSH command, a global hooks path, globally installed hooks and filters (Git LFS) |

A trusted repository changes only `user-action` calls. Automatic reads of a trusted repository stay
at `read`: trusting `.husky` means hooks on commit, not a program on every `git status`.

## What every call gets

- **Binary.** An absolute `git`: `ORVLET_GIT_BINARY` when it is an absolute path, else the first
  executable `git` on an absolute `PATH` entry (relative entries such as `node_modules/.bin` or `.`
  are skipped, so a repository's own `git` file never runs). The version is read once with
  `git --version`.
- **Configuration overrides** passed through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/
  `GIT_CONFIG_VALUE_n` (values are never parsed from argv), for every level: `core.fsmonitor=false`,
  `core.pager=cat`, `core.alternateRefsCommand=`, `core.gitProxy=`, `gc.auto=0`,
  `maintenance.auto=false`, `submodule.recurse=false`, `fetch.recurseSubmodules=false`,
  `protocol.ext.allow=never`.
- **Environment.** Inherited `GIT_*` variables are removed, except `GIT_CONFIG_GLOBAL` and
  `GIT_CONFIG_SYSTEM` (where the user's own configuration lives; the scan reads the same files) and,
  for `user-action`, `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_SSH_VARIANT`, `GIT_ASKPASS`,
  `GIT_SSL_CAINFO`, `GIT_SSL_CAPATH` and the author/committer variables the user set. Then `GIT_TERMINAL_PROMPT=0`,
  `GIT_OPTIONAL_LOCKS=0`, `GIT_PAGER=cat`, `PAGER=cat`, `GIT_NO_LAZY_FETCH=1`, `LC_ALL=C`,
  `TERM=dumb`, `GIT_TRACE2=0`, `GIT_TRACE2_EVENT=0`, `GIT_TRACE2_PERF=0`. Caller-supplied variables
  that locate a private index or object store (`GIT_INDEX_FILE`, `GIT_DIR`, `GIT_ATTR_SOURCE`, …)
  are kept; the configuration variables above always win.
- **Caller `-c` options.** A caller's leading `-c key=value` options are moved into the
  `GIT_CONFIG_*` list before the hardening's own entries. Git reads argv `-c` after
  `GIT_CONFIG_COUNT`, so leaving them in argv could undo the hardening by accident.
- **Standard input** is closed unless the caller passes input (a patch for `apply -`): Git never
  waits for input.
- **The scan and the probes** (`git config --list`, `git --version`, `rev-parse` for the hooks
  folder) run with no inherited Git variable at all, only the caller's explicit repository-locating
  ones (a private `GIT_DIR`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CEILING_DIRECTORIES`), so an
  inherited `GIT_DIR` cannot make the scan read another repository than the command. A leading
  `-C <dir>` in the arguments moves the scan to that folder.
- **Global options.** `--no-pager --no-optional-locks`, plus `--no-lazy-fetch` on Git 2.44 or later.
- **Mandatory per-command flags**, inserted right after the subcommand:
  - `diff`, `diff-tree`, `diff-index`, `diff-files`, `log`, `show`, `whatchanged`, `format-patch`,
    `stash show`: `--no-ext-diff --no-textconv`, and `--no-show-signature` on `diff`, `log`,
    `show`, `whatchanged` and `reflog show`;
  - `blame`, `annotate`, `grep`: `--no-textconv`;
  - `hash-object` without `--path`: `--no-filters`;
  - `status` and `diff` at `read`/`internal-write`: `--ignore-submodules=all` only when not every
    submodule's configuration could be scanned (see "Submodules"); otherwise modified submodules
    stay visible in the Git pane;
  - `cat-file --textconv`/`--filters` is refused before Git starts.
  - Caller options that would undo a mandatory flag (Git's last option wins) are refused before Git
    starts: `--ext-diff`, `--textconv`, `--show-signature` and `--filters` before a `--` separator,
    and the global options `--git-dir`, `--work-tree`, `--exec-path`, `--config-env`, `--namespace`,
    `--attr-source` and `--super-prefix`, which would make the command read another repository than
    the scan (callers pass a private `GIT_DIR` in the environment instead, which the scan follows).
  A `-c diff.<name>.textconv=` override is never used: an empty value makes `blame` fail.

## `read` and `internal-write`

Everything above, plus `GIT_CONFIG_NOSYSTEM=1`, `GIT_ATTR_NOSYSTEM=1` (not for `git lfs …`:
git-lfs runs `git var GIT_ATTR_SYSTEM` and fails when it is unset), `GIT_EDITOR=false`,
`GIT_SEQUENCE_EDITOR=false` and these overrides: `core.hooksPath=/dev/null`, `diff.external=`,
`log.showSignature=false`, `commit.gpgSign=false`, `tag.gpgSign=false`, `gpg.program=false`,
`gpg.openpgp.program=false`, `gpg.ssh.program=false`, `gpg.x509.program=false`,
`credential.helper=`, `core.sshCommand=false`, `core.askPass=`, `protocol.allow=never`.

**Per-name overrides.** `core.hooksPath` does not switch off hooks defined in configuration, and
`.git/info/attributes` cannot be switched off by attribute source, so the helper first reads the
repository's configuration and overrides each name the repository defines:

- `filter.<n>.clean=`, `filter.<n>.smudge=`, `filter.<n>.process=`, `filter.<n>.required=false`;
- `hook.<n>.enabled=false`;
- `merge.<n>.driver=`;
- `trailer.<n>.command=`, `trailer.<n>.cmd=`;
- `diff.<n>.command=`;
- `diff.<n>.textconv=/bin/cat` and `diff.<n>.cachetextconv=false`: the mandatory `--no-textconv` flag
  does not reach commands that start their own diff (`range-diff` runs `log -p` itself), and an empty
  textconv would make `blame` fail, so the neutral program prints the file unchanged;
- `submodule.<n>.update=checkout` when the repository's value is a `!command` (from its
  configuration or its `.gitmodules`; Git itself already refuses `!` in `.gitmodules`);
- `alias.<n>=` (empty, so Git refuses the alias) when the repository's value is a `!command`: Git
  runs an alias only for a name that is not built in, and `git lfs` without git-lfs installed is
  such a name.

Only keys in `local` or `worktree` scope (files pulled in by `include.path` from `.git/config` report
`local`) are overridden. A local key whose value is identical to the same key in the user's global or
system configuration is left alone: a repository that copied the user's own `git lfs install` lines
does not name a new program. Global and system filters stay live, so a globally installed Git LFS keeps
working at every level. A filter defined only in the repository is switched off, so a stat-dirty
file under such a filter can show as modified until the repository is trusted and a user action runs.

**The configuration scan** is `git config -z --show-origin --show-scope --list` with
only the two app-owned auto-maintenance overrides in its command environment. Strip inherited
command overrides and exclude those two injected command-scope entries from the scan result.
Retain repository and user entries with the same keys. Version and path probes also disable
both forms of automatic maintenance, including the Local Host's first binary availability
check before it caches a Git executable. The gitlink scan adds `core.fsmonitor=false` alongside
those two overrides. These probes run no configured program. Git
has no switch that turns includes off for a whole command (`--no-includes` exists only for
`git config`), so includes are read and watched instead of disabled:

- **Watched files.** The scan records a stamp (inode, size, modification time and change time, or
  "missing") of every file it read, every `include.path` and `includeIf.*.path` target whether or not
  it exists or its condition holds now (a relative target resolves against the including file, `~/`
  against HOME), the repository's `HEAD` (an `onbranch:` include switches on with a branch switch),
  `config.worktree`, `commondir`, `gitdir`, the common `config`, `.gitmodules`, the index (gitlinks
  come from it), the `.git` of every folder from the working directory up to the file-system root (a
  `.git` created in a folder between them changes which repository Git uses), and for every nested
  repository its `.git`, `commondir`, `HEAD`, configuration and `modules` folder. The change time
  catches a rewrite of the same size whose modification time was set back. A `.git` folder is stamped
  by its identity (device and inode) only, since Git changes its contents on every index write; a
  `.git` file is stamped like any file.
- **Cache.** The result is cached per working directory and repository-locating environment and
  reused only while every watched stamp is unchanged, for at most 60 seconds. A folder outside any
  repository is never cached: a `.git` created in it or above it is seen by the next call.
- **Last check.** `prepareHardenedGit` returns `verify()`, which compares every watched stamp again.
  Every caller runs it as the very last step before the process starts, after the private-state guard
  wrapped the command (`GitCommandProvider.run`, `runHardenedGit`, `prepareGuardedGit` and the clone,
  the `gh` checkout, and the execution-port callers right before `port.run`). A change since the scan
  refuses the call with "Git was not run: the repository's configuration changed while the call was
  prepared. Try again." What remains is the time between that check and Git reading its
  configuration: the `spawn` system call and Git's own start-up, and for the execution port its
  sandbox preparation too. A process that rewrites the configuration exactly in that window is not
  caught.
- **Failure.** If the scan fails (timeout, error, output over 1 MiB) the Git call is refused with
  "Git was not run: the repository's configuration could not be read."
- **Abort.** A caller's `signal` covers the preparation as well as Git itself: every scan step is
  given the signal (a running scan process is ended), no step starts once it is aborted, and an
  aborted preparation rejects with the signal's reason instead of starting Git. The shared, cached
  `git --version` read is not tied to one caller's signal (it has its own 5-second limit).

**Submodules and nested repositories.** Every repository Git may enter from the working tree is
repository-controlled too. The scan finds them without running a program:

- absorbed modules under `<common dir>/modules/**` (names may contain slashes);
- every gitlink of the index (`git ls-files --stage -z`, mode 160000, run with `core.fsmonitor=false`),
  with or without a `.gitmodules` entry, whose folder holds a `.git` folder or a `.git` file; gitlinks
  inside those are followed the same way, five levels deep. The listing names the repository and the
  working tree explicitly (`GIT_DIR`, `GIT_WORK_TREE`), and when `core.worktree` moved the working
  tree, the gitlinks of both the folder Git reports and the real folder are followed (reads run in
  the real one, see "Moved work tree").
- A `.git` file is read exactly as Git's `read_gitfile_gently` reads it: it must start with
  `gitdir: `, and everything after that up to the trailing line ends (`\n`, `\r`) is the path,
  spaces included. A `commondir` file is read as `get_common_dir_noenv` reads it: the whole file
  without its trailing line ends, relative to the git directory. A `.git` file with the line
  anywhere else, an empty or multi-line path, a path that is not a folder, or such a `commondir`
  makes the scan incomplete (fail closed, below).

Each one's common `config` and own `config.worktree` are read with
`git config --file <config> --includes --list`; every file a conditional include names is read too,
since the condition cannot be evaluated outside the nested repository. Their entries count as
`local`, so their filters, config hooks and drivers are overridden by name; the overrides reach the Git
that status and diff start inside each one through the inherited `GIT_CONFIG_*` list. A nested
repository's `core.worktree`, which Git writes itself, is not a trust item, and working-tree
snapshots, which never enter one, judge only the repository's own configuration.

**Incomplete.** When a nested repository cannot be read (a `.git` file with no `gitdir:` line or
pointing to no folder, an index that cannot be listed) or the limits (64 configurations, five levels)
are reached, no command at any level enters nested repositories: `status`, `diff`, `diff-files` and
`diff-index` get `--ignore-submodules=all`, and every command gets `diff.ignoreSubmodules=all` and
`status.submoduleSummary=false` (which `commit -a`, `checkout` and `switch` honour). A user action in
such a repository never counts as trusted: what was not read was not reviewed.

**Moved work tree.** A `core.worktree` in the repository's own configuration points Git at any
folder, where a read would look and a write (`add -A`, `checkout`) would read or change files. The
real working tree is the folder above the working directory that holds `.git`. When Git's working tree
(`rev-parse --show-toplevel`) is another folder: `read` and `internal-write` calls set `GIT_WORK_TREE`
to the real one, so they stay in the repository; a `user-action` is refused ("points Git at another
folder. Trust the repository to use it.") unless the user trusts the repository. The trust decision
and the referenced files belong to the real folder, never to the target. A caller with an explicit
`GIT_DIR` or `GIT_WORK_TREE` (Orvlet-owned storage) is left as it is.

## `user-action` and repository trust

`user-action` honours the user's global and system configuration and keeps `core.fsmonitor=false`
and the overrides for every level. What it does with the repository's own programs depends on a
**trust decision**.

**What needs trust.** The repository wants to run its own programs when any of these holds:

- a `local` or `worktree` configuration key (including included files) that names a program or
  turns one on: `core.hooksPath`, `hook.*`, `filter.*`, `diff.external`, `diff.*.command`,
  `diff.*.textconv`, `merge.*.driver`, `core.fsmonitor`, `core.sshCommand`, `core.askPass`,
  `core.editor`, `core.pager`, `core.gitProxy`, `core.alternateRefsCommand`, `core.worktree`,
  `sequence.editor`, `pager.*`, `gpg.*`, `commit.gpgSign`, `tag.gpgSign`, `credential.*helper`,
  `remote.*.uploadpack`, `remote.*.receivepack`, `trailer.*.command|cmd`, `trace2.*`, `attr.tree`,
  `gc.recentObjectsHook`, `interactive.diffFilter`, `difftool.*`, `mergetool.*`, `browser.*`, `man.*`,
  `guitool.*`, `imap.tunnel`, and by value a `submodule.*.update` or `alias.*` that is a `!command`
  (a `!command` in `.gitmodules` is listed too);
- an executable file (not `*.sample`) in the hooks directory the repository controls: the
  repository's `hooks/` folder, or the folder a local `core.hooksPath` names, or a relative
  `core.hooksPath` from any scope (it resolves inside the repository);
- a working-tree file those hooks and program values use: every path-like word (`./x.sh`,
  `scripts/lint`, `.husky/h`) in a hook file or a listed value that resolves to a regular file inside
  the repository's top folder, followed two levels deep, and for husky (a hooks folder named `_`)
  every file next to that folder (`.husky/pre-commit`, …); at most 64 files of up to 1 MiB each.

The digest therefore does **not** cover what a program finds some other way: `npm test` in
`.husky/pre-commit` runs whatever `package.json` and `node_modules` say, a hook may build a path at
run time, and a program on `PATH` is the user's. Trusting a repository trusts those too.

`.gitattributes` and `.git/info/attributes` only select drivers by name; the drivers themselves are
configuration keys, so they are covered by the list above.

**Decision.** The Host stores one decision per repository under the workspace identity
(`workspaceIdentity?.trim() || workspacePath`) in `git-repository-trust-v1.json` in the Host's data
folder, with `decision: "trusted" | "declined"` and a SHA-256 digest of every listed key, scope and
value, every hook file's name and contents and every referenced file's path and contents.

- **Identity.** Every Git service method runs inside the workspace its request names
  (`gitWorkspaceContext.ts`, an async context), so every Git call the request makes carries the
  request's `workspaceIdentity` without threading it through each caller. A remote identity
  (`remote:…`) is the key; a local workspace's key is its path, normalised to the repository's top
  folder, so a project opened at a subfolder shares the repository's decision. A request that carries
  no identity is keyed by that repository's top folder on the Host that runs it.
- **Per Host.** Each Host (the Local Host of a window, or a remote workspace's own Host) keeps its own
  file and decides for the Git it runs; decisions are never copied between Hosts or matched by path
  across identities.
- **Protected file.** `git-repository-trust-v1.json` (and its temporary and lock files) is a
  write-protected setting (`specs/tool-approvals.md`): no file tool may change it in any mode.

- No items: `user-action` runs with the user's configuration; nothing is asked.
- Items and a stored decision with the same digest: `trusted` runs the repository's hooks and
  programs (only the always-on overrides remain); `declined` runs with the repository's programs off
  (the per-name overrides above, `core.hooksPath=/dev/null` unless the user has a global absolute
  `core.hooksPath`, every other listed local key reset to the user's global value or to Git's
  neutral default).
- Items and no decision, or a digest that changed: the call is not run. The Host rejects it with
  code `GIT_REPOSITORY_TRUST_REQUIRED` and `data: { workspacePath, workspaceIdentity?, digest,
  items }`.

**Prompt.** The desktop shows "Run this repository's own programs?" when a Git service call is
rejected with that code. The dialog (the existing `Dialog` components) lists every key with its scope
and value and every hook file with its path, then offers **Run without them** and **Run this
repository's hooks and programs**. The choice is saved through `gitService.setRepositoryTrust` on the
same Host with the digest from the rejection (a stale digest is refused and the dialog asks again),
and the original call is then retried once; closing the dialog rejects the original call with the
original error. `gitService.getRepositoryTrust` returns the items, digest and current decision for
Settings and tests. The agent cannot change the decision: the file is Host-private state and the RPC
is only exposed to the renderer.

## Call sites

| Site | Level |
|---|---|
| `packages/services/src/git/repo/gitCliRepo.ts` reads (status, numstat, check-ignore, diff, log, show, for-each-ref, rev-parse, config reads) | `read` |
| `gitCliRepo.ts` switch, add, restore, commit, push, branch create | `user-action` |
| `hunkService.ts` diff hunks, blame and hunk staging (`apply --cached`, which runs no filter, hook or signing program at `read`) | `read` |
| `conflictService.ts` reads / mark resolved | `read` / `user-action` |
| `gitLocalRepository.ts` (history workbench, stashes, submodules, LFS, undo journal, rebase, cherry-pick, hunk-pick commits) | `read`, or `user-action` for commands that change the repository (`isReadOnlyGitCommand`) |
| `commitSplitService.ts` (temporary index, `commit-tree`, check worktrees, branch move), `gitOperationState.ts` and `undoJournalService.ts` backup refs, `conflictPreviewSandbox.ts` private storage | `internal-write` (as before: no hooks; split commits are unsigned) |
| `worktreeService.ts`, `baseSync.ts`, `pullRequestCheckout.ts`, `repositoryClone.ts`, `reflogService.ts` recover | `read` for reads, `user-action` for changes |
| `githubService.ts` `checkoutPullRequestHead` (`gh pr checkout`, which runs Git itself) | `user-action`: the trust decision is checked first, and `gh` runs with the prepared hardened environment (the `GIT_CONFIG_*` overrides, no inherited Git variables), so every Git it starts is hardened too |
| `githubService.ts` every other `gh` call (`pr view`, `pr list`, `pr create`, `api`, …), which may read the repository with Git | `read`: `gh` runs with the hardened read environment |
| `revisionReview.ts`, `gitPullRequestDescription.ts`, `githubService.ts` reads, `automationCommentSource.ts`, `repositoryDiscovery.ts`, `gitImageDiff.ts`, `gitSubmoduleService.ts` reads, `gitLfsService.ts` reads | `read` |
| `graph-memory/graphMemoryService.ts` ingestion reads (rev-parse, branch, log, remote) | `read` |
| `autoCommitService.ts`, `repo/gitCheckpointRepo.ts`, `attempts/attemptGit.ts`, `debug-workbench/tasks/shadowWorktree.ts`, `evaluations/evaluationService.ts`, `session/appControlHostHelpers.ts` | `internal-write` |
| CLI `adapters/src/context/git-snapshot.ts`, `bootstrap/src/app/workflow-world-read.ts`, `core/src/tool/git-read.ts` (`runReadOnlyGit`), `cli/src/review/git-diff.ts`, `cli/src/tui-workspace-git.ts`, `cli/src/serve/runner-handoff.ts` | `read` |
| CLI `bootstrap/src/orvlet-protocol/workspace-snapshot.ts`, `bootstrap/src/evals/git.ts` | `internal-write` (the snapshot keeps its stricter refusal) |
| CLI `cli/src/migrate/migrate-git.ts` (`orvlet migrate` branch creation, status and commits, `specs/multi-repo-migration-pipeline.md`) | `internal-write` (no hooks; commits are unsigned) |
| CLI `adapters/src/plugins/marketplace.ts` clone and checkout, desktop `repositoryClone.ts` | `user-action` (the CLI has no trust store: a repository that needs trust runs with its programs off). A clone runs inside its new, empty destination with `GIT_CEILING_DIRECTORIES` at the parent, so an enclosing repository contributes no configuration |
| Find in files (`packages/services/src/file/workspaceFindFiles.ts`) | `read`: `runGuardedGit(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { trust: "read", extraConfig: [["core.untrackedCache", "false"]] })` |

`GitCommandProvider.run` accepts `trust` and, for `user-action`, `workspace: { workspacePath,
workspaceIdentity? }`. CLI code without a provider calls `runHardenedGit` or, for the command
execution port, `prepareHardenedGit` and passes the returned file, arguments and environment overlay
unchanged; the port's sandbox and guard settings are the caller's.

## Enforcement

`pnpm architecture:check` runs the `git-spawn` rule over `packages/*/src` and
`apps/orvlet-cli/packages/*/src`: a `spawn`/`execFile`/`exec` (sync or not) or an execution-port
`file:` whose target is the literal `git`, a `git`-named constant or `ORVLET_GIT_BINARY`, a shell
command line that starts with `git` (`exec("git status")`), or a shell asked to run one
(`spawn("sh", ["-c", "… git …"])`, also `bash`, `zsh`, `dash`, `ksh` with any `-…c` option), a
command line that runs Git after `&&`, `||`, `;`, `|` or through `env`, `env` asked to run Git, and a
path to Git (`"/usr/bin/git"`, or any variable whose initializer mentions one, such as
`const tool = process.env.TOOL ?? "git"`), and, in a file that starts processes, an argv array whose
first element is Git (`["git", "status"]`) fails unless
the file is the helper itself or is listed under `gitSpawn.exceptions` in `architecture-policy.yaml`
with a written reason.

## Verification

`tests/hardenedGitPolicy.test.ts` (planner and scan; an include target created after the first scan
and an `onbranch:` include switched on by a branch switch are both read before Git runs; a change
after the scan refuses the call; a same-size rewrite with the modification time set back is a change;
a folder outside a repository is not cached; overriding caller options are refused; an aborted signal
stops the preparation between scan steps and never starts Git),
`tests/private-state-guard-areas.test.ts` (Write and Edit of the trust file are refused),
`packages/services/test/gitHardeningRound3.test.ts` (a `.git` file whose path ends in a space is read
as Git reads it; a `.git` created between the working directory and the top is seen at once; with
`core.worktree` elsewhere the real folder's nested repositories are scanned and listed; a `!` update
command from the configuration never runs untrusted and one in `.gitmodules` is listed; `range-diff`
runs no repository textconv; a `!` alias for `lfs` never runs),
`packages/services/test/githubPrCheckout.test.ts` (`gh pr checkout` retains authenticated transport and maintenance overrides.
A review guide also suppresses repository programs and forces the hooks path off after all overrides), `packages/services/test/gitHardening.test.ts` (every service entry point against a scratch repository that plants `core.fsmonitor`,
`hook.<n>.command`, a hooks directory, clean/smudge/process filters, textconv, `diff.external`,
`gpg.program` with a signed commit, `core.sshCommand`, `credential.helper`, `core.alternateRefsCommand`,
`.gitattributes` and `.git/info/attributes`; a commit runs no repository hook until trusted, and does
after; a push of an untrusted repository uses the user's global SSH command; a global Git LFS still stores
pointers; editing `.husky/pre-commit` asks again and a subfolder shares the repository's decision; a
dirty submodule, a gitlink without `.gitmodules` and a nested repository whose `.git` file points
elsewhere are listed while their own planted fsmonitor and filters run nothing; an unreadable nested
repository hides submodules and keeps a trusted repository untrusted; `core.worktree` pointing
elsewhere keeps status, `add -A` and `checkout` in the real folder and refuses a user action), `apps/orvlet-cli/packages/bootstrap/test/hardenedGitCli.test.ts` for the CLI sites,
`tests/gitRepositoryTrustGate.test.ts` for the prompt gate (`pnpm exec tsx --tsconfig
packages/ui/tsconfig.json --test …`), `tests/git-spawn-rule.test.ts`, and the shared fixture
`tests/support/hostileGitRepository.ts`. Each behaviour test first runs plain Git in the fixture as a
control, so it fails when the hardening is removed.

### Process spawns that are not Orvlet's own Git

Every `spawn`/`execFile`/`exec`/`execa`/`fork` in `packages/*/src` (the desktop included) and
`apps/orvlet-cli/packages/*/src` whose program is not a string literal was reviewed. None starts Git
for Orvlet except through the helper. The ones that can run Git at all run a command someone chose,
under their own policy:

- commands the agent runs (the Bash tool's execution adapter, terminals, run-code, workflow
  `world.run`), under the command sandbox, the private-state guard and tool approvals;
- commands the user configured (workspace tasks and environments, recipes' success checks, split and
  auto-commit verification commands, evaluation assertions, credential commands, sidecars, status
  scripts, external editors, agent launchers and external agents, language and debug servers);
- `gh`, which runs Git itself, gets the hardened environment (table above).

The rest start fixed helper programs (Orvlet's native helpers, `security`, `docker`, `wsl`, `ssh`,
`python`, `node`, `npm`, a login shell for environment capture, `dns-sd`, Chrome) that do not start
Git.

## Not covered

- Git the agent runs through its Bash tool: the agent's commands under the command sandbox, the
  private-state guard and tool approvals, not Orvlet's own Git. The commands the composer's `@diff`
  and `@git:` mentions produce do pass `--no-ext-diff --no-textconv` (both allowed by the read-only
  command policy).
- Commands a workflow script declares for `world.run` (the user approves them by name).
- Git LFS's own subprocesses read the repository's `.lfsconfig` (LFS endpoints and transfer
  settings); they inherit the hardened `GIT_CONFIG_*` list, so their Git calls stay hardened.
- A trusted superproject's user actions also trust its submodules' own configuration (their keys are
  part of the same digest).
- **Folders exempt from other rules.** Orvlet-managed worktrees (task worktrees, attempts, the shadow
  copy, evaluation and split-check worktrees) are working trees of the same repository. Their
  contents are not integrity-checked between calls: whatever a process writes there changes what the
  next call sees. Each call scans that folder's own configuration and `HEAD` like any other, so a
  planted configuration is overridden, and a user action there asks for trust like the repository.
- Git older than 2.44 gets no `--no-lazy-fetch` flag (the environment variable is still set); config
  hooks (`hook.<name>.*`) only exist in newer Git, and older Git ignores the override.

## Ref names that start with a dash (row 2489)

A branch, remote or tag name that starts with `-` can exist (created with `git update-ref`, or fetched from
another clone) and must never be read as a Git option. Fetch and worktree actions pass `--` before names
(a worktree branch name that starts with a dash is refused with a message); Switch and Create branch refuse
the name through `git check-ref-format --branch`; Push of the checked-out branch sends
`git push --set-upstream -- <remote> refs/heads/<branch>`; the branch-stack restack refuses a dash-leading
branch where `checkout -B` cannot take `--`. Test: `packages/services/test/gitDashRefs.row2489.test.ts` (real
repositories, a branch named `-dash`).

## Refs from outside (row 3289)

A branch, ref, remote, URL or path that a client, an MCP tool, a model or a repository file supplies is
data, never an option. Three layers keep it so:

- **Validation at the edge.** `isSafeGitRefName` (`@orvlet/shared`) follows `git check-ref-format` and also
  refuses a leading `-`. `isSafeGitRemoteName` accepts only plain remote names. Task-folder launch
  requests and new manifests validate the task branch, the supplied base and the name left after
  removing the supported `refs/heads/` and `origin/` prefixes from the base. Create and attach
  reject invalid bases before running Git, allocating a task folder or replacing a link. Attach checks
  the requested base or, if omitted, the saved one, including for callers outside the CLI.
- **End of options at the call.** A client value in a positional slot follows `--end-of-options` (fetch,
  rev-parse, merge-base) or `--` (worktree add, push, clone, gh, ssh).
- **Refusal in the runner.** Every hardened Git call refuses, before `--` or `--end-of-options`, the
  subcommand options that run a program or write a file named on the command line: `--upload-pack`/`-u`
  (fetch, pull, ls-remote, clone, fetch-pack), `--receive-pack`/`--exec` (push, send-pack, archive),
  `--template` with a value, `-c`/`--config` (clone, init), `-O`/`--open-files-in-pager` (grep), `--exec`/`-x`
  (rebase), `-x`/`--extcmd` (difftool) and `--output` (diff, log, show and the diff plumbing). Orvlet itself
  never passes them. An empty `--template=` stays allowed. The error says Git was not run.
- **Patch files.** For hunk selection and automatic commits, the Host opens a new private file in
  its temporary directory and directs Git's standard output to the open file descriptor. No output
  path or descriptor comes from the renderer. The usual argument, configuration, trust, timeout and
  stderr checks still apply. Close the file on all outcomes and discard incomplete patches.

The Host's version 1 store keeps historical base labels such as `HEAD~1` as metadata. Listing, restoring
and editing other projects preserve those labels and recorded checkpoints. A new or changed base must
pass the current checks. To attach a repository to a task with a historical base that no longer passes,
supply a valid base for that repository. The original label stays on the task. A custom worktree layout
also checks the base before exporting it to the approved process. A failed create rolls
back only its own worktrees and branches and leaves any earlier manifest for the same task intact.

The CLI accepts task-folder requests as JSON. The MCP launch approval sheet names the requested
branch, base, repository selection and whether Git will attempt a fetch from origin. The local
Host checks the selected paths and validates every branch before Git runs. The Host's task-folder
store and layout approvals under `v2` are write-protected from agent file tools, including temporary
and lock files.
See `packages/services/test/taskFolderBaseBranchInjection.row3289.test.ts` and
`packages/services/test/taskFolders.row3289.test.ts`.

Branch switching, graph views, base sync, worktree actions and Git pane requests carry the selected workspace identity on the repository request. Changing identity invalidates the old graph view even when the folder path matches.
