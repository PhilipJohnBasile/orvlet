# GitHub and push authentication problem dialog (row 2168)

When GitHub CLI is missing or signed out, or a push fails authentication, one dialog shows the tool's own output, copyable,
with a **Run in terminal** action. Orvlet never asks for or stores a password.

- **Probe** (`IGitService.probeGitHubAuth`, `githubService.probeAuth`): `gh auth status --hostname <host>` with an 8-second wait
  (`AUTH_PROBE_TIMEOUT_MS`). Results: `signed-in`, `signed-out` (gh answered with a failure), `missing` (no `gh`), `unknown`
  (no answer in 8 seconds, reported as "Could not tell whether GitHub CLI is signed in", never as signed out). `runProcess`
  now answers at its timeout instead of waiting for output pipes a grandchild may keep open.
- **Triggers**: the Pull request section's error (GitHub CLI missing or signed out) has **Sign-in help…**, which runs the probe
  and opens the dialog for any state other than signed in; a failed push (Git action menu push, **Push updates (N)**) whose
  output is an authentication failure (`isPushAuthFailure`: authentication failed, could not read Username, terminal prompts
  disabled, permission denied (publickey), 401/403 and similar) opens it with Git's stderr.
- **Dialog** (`GitAuthProblemDialog`, mounted once in Root, state in `useGitAuthProblemStore`): title by kind, a read-only
  monospace box with the output, **Copy**, **Close**, and **Run in terminal: `<command>`** (`gh auth login` when signed out,
  `gh auth setup-git` for a push failure, `gh auth status` when unknown; none when `gh` is missing). Run in terminal types the
  command into the newest terminal and presses Return, opening a terminal first when none is open (App listens for
  `orvlet:run-in-terminal`; a new shell is given 1.5 s to start).

## Verification

`packages/services/test/githubAuthProbe.row2168.test.ts` (signed in, signed out, missing, a hanging `gh` reported `unknown` after
about 8 s) and the real Electron run `tests/fixtures/git-auth-problem-real-app.row2168.mjs`.
