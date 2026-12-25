# File tools never follow a link out of the workspace

Extends `specs/tool-approvals.md` ("Files outside the project"). Row 2572.

## Rule

Every file tool that names a path (Read, Grep, Glob, Edit, Write, MultiEdit, NotebookEdit, ApplyPatch,
GenerateImage and the other tools listed in `fileToolPathShape`) has its path resolved with symbolic links
followed (the path itself, or its nearest existing parent when the target does not exist yet) before any
containment decision. Two refusals then apply in every mode, including Full access, and no task or project
grant, hook or rule turns them into an allow:

1. **Link escape** (`path.linkEscape`). The path as written is inside the workspace root or one of the
   project's folders, but its real location is outside all of them. Naming the real folder directly stays
   the ordinary "Files outside the project" ask; only reaching it through a link inside the project is
   refused.
2. **Protected writes** (`path.protectedWrite`). A writing call whose path (as written or resolved) is the
   home folder itself, a credential folder or file (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`,
   `~/.azure`, `~/.config/gcloud`, `~/.config/gh`, `~/.netrc`, `~/.npmrc`, `~/.pgpass`, `~/.git-credentials`,
   Orvlet's `credentials` files, `~/Library/Keychains`) or an operating-system startup location (user and
   system LaunchAgents/LaunchDaemons, shell startup files such as `~/.zshrc` and `~/.bashrc`, cron
   locations, autostart and systemd user folders) is refused. Reads of these keep their existing
   rules (secret-file ask, outside-project ask).

The refusal message names the rule and the path as written. It never includes file content.

## Verification

`apps/orvlet-cli/packages/core/test/file-link-guard.test.ts` builds a temporary workspace and a sibling
folder, a link in the workspace pointing at the sibling, and a fake home: reading, writing and editing
through the link are refused, a link that stays inside the workspace still works, and writes to the fake
home, its `.ssh`, `.zshrc` and `LaunchAgents` are refused.
Implementation: `apps/orvlet-cli/packages/core/src/tool/executor/file-link-guard.ts`, called from
`permission-flow.ts` and `permission-input-recheck.ts`.
