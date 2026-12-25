# Development and verification

How to build Orvlet, check a change and send it in. The rules for the code itself are in
[CONTRIBUTING.md](../CONTRIBUTING.md), [DESIGN.md](../DESIGN.md) and [CONTEXT.md](../CONTEXT.md). What has
been verified, and what has not, is in [standalone-status.md](standalone-status.md).

## Toolchain

You need an Apple Silicon Mac with macOS 27 or later, Xcode, Node.js 26.12.0 or later and pnpm 10.33.2.
`mise.toml` pins the versions for source builds.

```sh
node --version       # v26.12.0 or later
pnpm bootstrap       # install dependencies and build the packages
pnpm dev:desktop     # run the desktop app
```

Native modules are built for this Node version, so another version can fail in confusing ways.

## Making a change

1. **Update the spec first.** Each behavior has a specification in [specs/](../specs/). Change it in the
   same pull request, including how the behavior is checked.
2. **Add targeted tests** for the behavior you changed, and run them.
3. **Run the full gate** (below).
4. **Try it in the app** when the change is visible there.
5. **Open a pull request.** Say what you ran, what passed and what you did not run. A maintainer checks
   the result against the issue and merges it.

A passing gate shows that the source, unit tests and builds are sound. It does not show that a packaged
app, a real model or an offline start works, so report those separately (acceptance criterion 8 in
[specs/standalone-desktop.md](../specs/standalone-desktop.md)).

## The gate

```sh
ORVLET_VALIDATION_DIR=$(mktemp -d) bash scripts/validate-integration.sh
```

It runs the English source check, the root, services, UI and command-line tests, the type, lint and
architecture checks, the native Swift tests, the command-line builds and the desktop bundle. Each check's
command, log and exit code go to the validation folder.

Run these yourself when they apply:

- `node scripts/licenses.mjs check` after a dependency change (see
  [third-party/README.md](../third-party/README.md));
- `node scripts/check-workspace-freshness.mjs` in a full Git checkout;
- `pnpm fmt:check` and `pnpm knip`;
- `swift test` in `packages/desktop/native/orvlet-engine`, with a real model when the spec asks for one
  (`ORVLET_ENGINE_TEST_MODEL_HOME`).

The GitHub workflows run only when a maintainer starts them, so your local results are the evidence for a
pull request.

## Testing safely

- Start the app for a test with a temporary `HOME` and user data folder and `--use-mock-keychain`, so it
  never touches your own profile. Run one copy at a time and stop its whole process group afterwards.
- A test must never trigger a Keychain, developer tools or privacy permission dialog. A test that needs a
  permission skips itself unless the permission is already granted or you opt in (for example
  `ORVLET_ENGINE_SPEECH_TESTS=1`).
- Stop development servers and background shells when you finish.
- The agent runtime and the Orvlet Engine stop restarting after five fast failures within 60 seconds and
  show **Try again** ([specs/process-lifecycle.md](../specs/process-lifecycle.md)).

## Data safety

- **Released migrations are immutable.** Existing databases record each applied migration's checksum and
  refuse to start on a mismatch, so even a whitespace edit strands users.
  `tests/released-migration-checksums.test.ts` pins every released migration. Add a new migration instead,
  and pin it once it is released.
- Never reset or drop user data to make a change easier. Old values are migrated once, with a backup.
- Use fake keys in tests and fixtures. Never commit a real key, token or personal data.
