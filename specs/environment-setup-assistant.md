# Agent-prepared environment setup (row 1934)

Extends `specs/project-environments.md` (row 945).

## Goal

For a repository whose `.orvlet/environment.toml` has no `[setup]` script, Orvlet inspects the
repository, proposes install and test commands for its package managers, **runs them in a fresh Git
worktree**, and **saves the verified script to the project's local environment file only after the
user approves it**. Nothing runs before the user presses Check, nothing is written before the user
presses Save, and the saved file still goes through the existing review and enable step before
anything runs in the project.

This is local: no account, no hosted service, no network access beyond what the user's own install
commands do. The inspection is deterministic (file names and manifests, no model call).

## Ownership

The window's Local Host (`packages/services/src/environments/environmentSetupOperations.ts`,
`environmentSetupInspect.ts`) owns it and exposes it on `IEnvironmentService`:

- `proposeSetup(ref)`: read-only. Returns the detections, the proposed script and test command and
  notes. A project with an existing `[setup]` script, or an invalid file, gets no proposal.
- `startSetupVerification({ …ref, script, testCommand? })`: validates the request, requires folder
  trust (`specs/tool-approvals.md`, fail closed), a valid file without a `[setup]` script and a Git
  repository, then starts the check and returns at once. `getSetupVerification({ verificationId })`
  reads its progress.
- `saveVerifiedSetup({ …ref, verificationId, approved })`: writes the file.

Remote workspace identities are refused (`resolveLocalProject`); a path never stands for a remote
identity. All I/O is asynchronous.

## Inspection

Top-level files of the project folder decide (the first match per ecosystem):

| Ecosystem | Evidence | Install | Test |
| --- | --- | --- | --- |
| Node | `pnpm-lock.yaml`, `yarn.lock` (`.yarnrc.yml`: Berry), `package-lock.json`, `bun.lock`, else `package.json` `packageManager` | `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile` (`--immutable`), `npm ci`, `bun install --frozen-lockfile`; `npm install` without a lock | `<manager> test` when `scripts.test` exists and is not npm's placeholder |
| Python | `uv.lock`, `poetry.lock`, `Pipfile.lock`, `requirements.txt`, `pyproject.toml` | `uv sync --frozen`, `poetry install --no-interaction`, `pipenv install --deploy --dev`, or a `.venv` with `pip install` | `pytest` through the same tool, when pytest is named in the manifests |
| Go, Cargo, Swift, Bundler, Composer, Maven | `go.mod`, `Cargo.toml`, `Package.swift`, `Gemfile`, `composer.json`, `pom.xml` | `go mod download`, `cargo fetch [--locked]`, `swift package resolve`, `bundle install`, `composer install --no-interaction`, `mvn -q -B dependency:resolve` | `go test ./...`, `cargo test`, `swift test`, rspec or rake, `composer test`, `mvn -q -B test` |

The proposed script is `set -e` followed by one install line per detection. Each detection names the
files it came from, so the user sees why. The user may edit the script and the test command in the
dialog; the check always runs exactly the text shown.

## The check

1. The Host creates `git worktree add --detach` at `HEAD` in a new temporary folder (hardened Git at
   `internal-write`, no user Git configuration). Uncommitted files and `node_modules` of the project
   are **not** in it: it is a fresh checkout of the last commit.
2. The script runs there in the project's subfolder (monorepo prefix) with the Host environment, no
   `[env]` or secrets of the file, and `ORVLET_WORKTREE_PATH` / `ORVLET_SOURCE_WORKSPACE_PATH`; limit
   15 minutes. Then the test command, if any, only when the install passed; limit 10 minutes.
3. The worktree is removed (`git worktree remove --force`, folder deleted, `git worktree prune`) in
   every outcome, including failure and timeout, and **before** the check reports its final status.
   The project's own working tree, index and refs are not touched.
4. Each step reports `succeeded`, `failed`, `timed-out` or `skipped`, its exit code and the last
   4,000 characters of output. The check passes only when every step succeeded.

## Saving

`saveVerifiedSetup` refuses unless: `approved` is `true` (the Save press on the script shown), the
check passed and is for this project, the script is the checked script (SHA-256), the environment file
is unchanged since the check started (content hash), no `[setup]` script exists now, and nothing was
saved from this check before. It then adds `[setup]` (a TOML literal multi-line string, so
backslashes and quotes are kept) and, when a test command was checked, a `Test` action (unless the
file already has one), keeping all existing text. The new text is parsed with the project's own
validator and must yield the same script before it is written atomically (temporary file + rename).
The file is **not** enabled: the Environment panel's existing "Review and enable" step lists the
script and runs nothing until the user enables that exact content.

## Interface

Environment panel (header Environment button), **Prepare setup** below the actions, shown only when
the file is valid and has no setup script. The dialog shows the detections with their evidence,
editable script and test command, **Check in a fresh worktree** (disabled while the folder is
untrusted, the project is not a Git repository, or the script is empty), per-step results with output,
and **Save to the project** (enabled only for a passed check whose text was not edited afterwards).
Cancel writes nothing.

## Verification

- `packages/services/test/environmentSetupAssistant.test.ts`: the inspector for each ecosystem;
  proposing writes nothing; a real check in a fresh worktree of a real Git repository (uncommitted
  file absent, worktree and folder gone, project status unchanged); failure skips the test and cleans
  up; trust, Git and size refusals; save needs approval, writes a valid file, keeps existing text,
  refuses a changed file or an existing script; TOML round trip.
- `packages/ui/test/environmentSetupAssistant.test.tsx`: the dialog flow with a fake Host service:
  nothing on mount, nothing before Check, Save only for the checked unedited text.
