# Git rules for agent commands

Rows 1865 (force-push setting) and 1812 (co-author trailer hook). Extends rows 938 (Branch prefix
setting) and 935 (Commit and pull request instructions); settings live next to them in
Settings → Git (`gitWorkflow`, `packages/shared/src/git-workflow-settings.ts`).

## Goal

The user decides whether the agent may force-push, and whether commits the agent makes carry a
`Co-authored-by` trailer. Both are Host settings that travel to every agent runtime with the session
runtime preferences; nothing here runs `git` on its own or touches the repository's files.

## Settings

| Setting | Key | Default | Rule |
| --- | --- | --- | --- |
| Allow the agent to force-push | `allowAgentForcePush` | off | Boolean. A non-boolean stored value is dropped and the default applies. |
| Co-author trailer on agent commits | `agentCommitCoAuthor` | `{ mode: "default" }` | `mode` is `default`, `custom` or `off`. `custom` needs a `label`: `Name` or `Name <name@example.com>`, at most 120 characters, no control characters and no stray `<` or `>`. An invalid object is dropped as a whole and the default applies. |

| Let the agent create and list worktrees | `agentWorktreeTools` | off | Boolean; gates `app_list_worktrees` and `app_create_worktree` (`specs/app-control-tools.md`, "Worktree tools"). |

The default trailer is `Co-authored-by: Orvlet <noreply@orvlet.invalid>` (`.invalid` is reserved by
RFC 2606, so it never names a real mailbox). A custom label without an address uses the same
reserved address; with an address the label is used as written.

## Runtime preference

`resolveGitAgentPolicy(settings.gitWorkflow)` (`@orvlet/shared/git-agent-policy`) returns
`{ allowForcePush: boolean, commitTrailer?: string }`. The Host sends it as `gitAgentPolicy` in the
session runtime preferences (the local Host in `packages/services/src/node.ts`, a remote Host from its
own settings in `remoteWorkspaceServiceCollection.ts`). The protocol server captures it at session
create and resume, hands it to `AgentRuntimeConfig.gitAgentPolicy`, children of a runtime inherit it,
and the tool executor passes it to every tool call. A Host that does not send it (older Host, plain
CLI) means no restriction and no trailer: the runtime changes nothing.

## Force pushes (row 1865)

With `allowForcePush` off, a Bash command, a terminal start command or a line typed into a terminal
(`TerminalWrite`) that force-pushes is refused **before** any approval is asked, as a
`PermissionDenied` result with source `policy.gitAgent` and the message "Force-pushing is turned off
for the agent. Turn on Settings > Git > Allow the agent to force-push to permit it, or push without
--force." The model sees the refusal and can push without force.

A command force-pushes when, after global git options (`-C <dir>`, `-c <k=v>`, `--git-dir` …) and
wrappers (`env`, `command`, `sudo`, `nohup`, `time`, `exec` …), it is `git push` with `-f`, a short
cluster containing `f`, `--force`, `--force-with-lease[=…]`, `--force-if-includes`, `--mirror`, or a
refspec starting with `+`; the same inside `sh -c '…'`, `bash -c '…'`, `eval '…'` and
`xargs git push …`, and through `&&`, `||`, `;` and pipes. Commands the shell parser cannot read are
judged by a conservative text check, so an unparseable force push is refused too. A force push is
refused whether or not the target is a protected branch.

With the setting on, the command is not refused by this rule: it still goes through the normal
permission rules, the approval reviewer (which never auto-approves a force push) and the user.
Pushes the user starts in the Git pane are never affected.

Limits: the rule reads the command text. It cannot see a force push hidden behind a git alias,
a script file the agent wrote, or a program that calls `git` itself; those still need the user's
approval like every other command.

## Commit co-author trailer (row 1812)

With a trailer in the policy, every Bash command the agent runs gets an environment overlay:

```text
GIT_CONFIG_COUNT=<n+1>  GIT_CONFIG_KEY_<n>=core.hooksPath  GIT_CONFIG_VALUE_<n>=<managed directory>
ORVLET_COMMIT_TRAILER=Co-authored-by: …
```

(`n` is the inherited `GIT_CONFIG_COUNT`, so a user's own `GIT_CONFIG_*` pairs are kept). The managed
directory is a private (`0700`) folder under the system temporary directory,
`orvlet-managed-git-hooks-<uid>-v1`, holding one small POSIX shell script per client-side hook
(`applypatch-msg` … `post-rewrite`; hooks that change Git's behavior merely by existing, such as
`push-to-checkout` and `fsmonitor-watchman`, are not forwarded). Scripts are rewritten when their
content differs and are never written into a repository.

- `prepare-commit-msg` runs `git interpret-trailers --in-place --if-exists addIfDifferent --trailer
  "$ORVLET_COMMIT_TRAILER"` on the message file unless the commit is a merge, so a message that
  already has the exact trailer is not duplicated and an amend adds it once.
- Every script then runs the repository's own hook of the same name (found with `git rev-parse
  --git-path hooks` with the overlay removed, so an existing `core.hooksPath` such as Husky's
  keeps working), passing the original arguments and standard input. With no such hook it exits 0.
- The trailer text travels in the environment variable, never in the script text.
- With the mode `off` the policy has no trailer and the overlay is not added.

Not covered: commits made by the user in the Git pane, by Auto-commit (`specs/auto-commit.md`) or by
terminals the agent starts with `TerminalStart` (no environment overlay is available there); and
Windows, where the managed hook is not installed.

## Verification

- `apps/orvlet-cli/packages/core/test/git-force-push-policy.row1865.test.ts`: command detection
  (flags, clusters, refspecs, wrappers, nested shells, pipelines, unparseable text), policy off/on,
  tool coverage, and an end-to-end admission refusal before approval.
- `apps/orvlet-cli/packages/core/test/managed-git-hooks.row1812.test.ts`: the environment overlay,
  and real `git commit` runs in a temporary repository: the trailer is added, not duplicated, an
  existing repository hook still runs, a `core.hooksPath` hook still runs, off adds nothing.
- `packages/shared/test/git-agent-policy.test.ts`: settings schema tolerance and resolution.
- `packages/ui/test/gitAgentRulesSettings.rows1865-1812.test.ts`: the Settings → Git controls.
