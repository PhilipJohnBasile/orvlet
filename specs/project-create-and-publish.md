# Create a project from nothing and publish a repository

Ledger row 3038. Extends `specs/non-git-projects.md` (Initialize repository) and
`specs/repository-clone-and-discovery.md` (the sidebar's add menu).

## New project…

The sidebar's **Add project** menu has **New project…** (`sidebar-new-project`). The dialog asks for a name
(1-60 characters; letters, digits, spaces, `.`, `_`, `-`; it starts with a letter or digit; it does not end with `.`
or `.git`). The Host that owns the window (`IGitService.createProjectFromNothing`) then:

1. creates `<data base folder>/Orvlet Projects/<name with spaces as '-'>` (the data base folder is the home folder unless the data location was changed; it is outside the private `.orvlet` state, where Orvlet's own Git guard refuses repositories) (refused when that folder exists; nothing is
   overwritten);
2. writes `README.md` (a heading and one line) and `.orvlet/icon.svg` (a deterministic monogram: the first letter on
   a colour taken from the name);
3. runs `git init --initial-branch=main` and commits both files. When no Git author is configured the commit uses the
   placeholder author `Orvlet <orvlet@localhost.invalid>` for that commit only, never written to any config;
4. the dialog opens the folder as a project, so a new task is ready in it.

A failure removes only the folder this call created. The new project has **no remote** unless the person ticked
**Also create a private repository…**.

## Publishing

`IGitService.publishRepository` is used by the New project dialog (checkbox) and by **Publish repository…** in the
Git pane's pull request section, which is offered for a local repository that has no remote. Creating the hosted
repository is a write on the person's own hosting account, so:

- it needs `confirmed: true`, which the dialogs send only after an explicit checkbox; without it nothing is created;
- it uses only the person's GitHub CLI sign-in (`gh repo create <name> --private [--description …]`); Orvlet creates
  no account, token or entitlement, and never creates a public repository;
- the name is `[A-Za-z0-9._-]{1,100}`; spaces in a project name become `-`;
- a repository that already has a remote, a folder that is not a Git repository and a remote workspace are refused;
- steps: create the hosted repository, `git remote add origin <url>`, then `git push --set-upstream origin <branch>`
  with the person's own Git credentials. A repository **with no commits** gets the hosted repository created and
  added as origin first and nothing is pushed (`created-empty`, "Make a first commit, then push");
- each failure names its step and keeps what already happened (for example "created at <url> and added as origin,
  but the push failed"); nothing is retried and nothing is rolled back on the hosting account.

Tests only: `ORVLET_TEST_ALLOW_FILE_REMOTE=1` lets the repository address printed by `gh` be a `file://` path so a
fixture can use a local bare repository as the hosted repository. Nothing in the app sets it.

## Verification

- `packages/services/test/projectCreateAndPublish.row3038.test.ts`: real Git, scripted forge.
- `tests/fixtures/project-create-publish-real-app.row3038.mjs`: Electron, fake `gh`, local bare repositories.
