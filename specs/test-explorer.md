# Test Explorer

## Goal

The Tests section of the Run and Debug side pane (`specs/debug-workbench.md`) lists the tests of a
local workspace, runs all of them, a file, a suite or a single test with the workspace's real test
runner, shows each result with its duration and failure (message, expected/actual, stack), jumps to
the failing line, cancels a run, shows line/branch/function coverage when asked, and starts a test
under the debugger.

History: an earlier simulation (a service that marked every test "passed" with random durations
and an unmounted dialog) was removed on 2026-09-29. Nothing in this document is simulated: every
status comes from a runner process.

## Runner

Only runners that are already in the workspace are used; nothing is installed.

| Runner | Used when | Command |
| --- | --- | --- |
| `node:test` | A `node` executable is found (Host `PATH`, `/opt/homebrew/bin`, `/usr/local/bin`) | `node [--import tsx] --test --test-reporter=<Orvlet reporter> --test-reporter-destination=stdout [--test-name-pattern=…] [--experimental-test-coverage] <files…>` |

- Running tests executes project code, so runs and "Debug test" need a trusted folder (the same
  `isAutomationAllowed` gate as language servers, recipes and the debugger); an untrusted folder
  shows "Trust this folder to run and debug" and nothing starts. Discovery only reads files and
  works without trust. Workspaces whose identity is remote (or not a local path) are refused.
- `--import tsx` is added when the workspace has `node_modules/tsx/package.json` (the workspace's
  own copy; only reached after the trust check); otherwise TypeScript test files rely on Node's
  built-in type stripping.
- The runner's environment is the Host environment filtered by the shell environment policy,
  without `ORVLET_*`, `ELECTRON_*`, `TSX_*`, `NODE_OPTIONS` and `NODE_TEST_CONTEXT`, plus
  `NODE_ENV=test` when unset.
- Reporter lines are parsed with a schema; a line whose file is not one of the run's files is
  ignored. Output that is not a reporter line is shown without terminal control sequences, and a
  line without a newline is cut at 64 KiB (the pending buffer never grows beyond that).
- The **Orvlet reporter** is a small module (`packages/services/src/debug-workbench/testing/nodeTestReporter.ts`
  holds its source) written to `<data root>/debug-workbench/node-test-reporter.mjs` before a run.
  It turns the runner's `test:start`, `test:pass`, `test:fail`, `test:stdout`, `test:stderr` and
  `test:coverage` events into one JSON object per line, with the file, line, column, nesting,
  duration, skip/todo flags, the failure's message, expected/actual (as display text, 4 KiB each)
  and stack (8 KiB).
- Other runners (Vitest, Jest, pytest, go test) are not supported yet. A workspace whose test files
  do not import `node:test` shows "No node:test tests were found" and names what was looked for.

## Discovery

- Test files are found by walking the workspace asynchronously (skipping `node_modules`, `.git`,
  `dist`, `build`, `out`, `coverage` and hidden folders; at most 20 000 entries visited and 2 000
  test files) with Node's default test file patterns: `*.test.*`, `*-test.*`, `*_test.*`,
  `test-*.*`, `test.*` and files under a `test` folder, for `.js .mjs .cjs .ts .mts .cts`. A file
  is kept only when its text imports `node:test` (files up to 1 MiB are read).
- Items inside a file come from a source scan (`packages/shared/src/testExplorer.ts`): calls of
  `describe`/`suite` (suites) and `it`/`test` (tests), including `.skip`/`.only`/`.todo`, whose
  first argument is a string literal; nesting follows the call's braces; comments and strings are
  skipped. Tests whose names are computed at run time are not discovered but appear after a run
  (the runner reports them).
- Discovery is read-only: it never runs code from the workspace.

## Tree and identity

- Item id: `<file>::<suite name> › <test name>` (the names from the outermost suite down). The run
  results are matched to discovered items by file and name path; a result with no discovered item
  is added under its file ("found by the runner").
- Status: `idle`, `queued`, `running`, `passed`, `failed`, `skipped`, `todo`; a suite's status is
  derived from its tests. Statuses from the last run are kept until the next run or a rediscovery
  of that file.

## Runs

- **Run all**: every discovered file. **Run file / suite / test**: the file, with
  `--test-name-pattern` set to the anchored, regex-escaped name path joined by spaces (a suite
  pattern also matches its tests). Selecting several items runs their files with one pattern per
  item.
- One run per workspace at a time; a second request fails with "A test run is already in progress."
- The process runs in the workspace folder, in its own process group behind the parent-death
  watchdog, with the Host's environment plus `NODE_ENV=test` when unset. Output lines that are not
  reporter events are kept as run output (64 KiB ring).
- When the runner exits, anything the tests left running in its process group is ended.
- **Cancel** sends SIGTERM to the process group and SIGKILL 2 s later; the run ends as
  `cancelled` and tests that had not finished go back to `idle`.
- The run ends `passed`, `failed` (a failing test or a non-zero exit) or `error` (the runner could
  not start or exited without reporting; the message names the exit code and the last output).
- **Coverage** (checkbox): adds `--experimental-test-coverage`; the summary shows the line, branch
  and function percentages of the files the runner measured (the runner excludes test files).
- **Debug test**: starts the file under the Run and Debug session with the built-in Node adapter
  (`node --test --test-isolation=none [--test-name-pattern …] <file>`, `--import tsx` as above), so
  breakpoints in the test and the code under test bind. It follows the debug session rules
  (one session per workspace).
- **Failure navigation**: a failed test shows its message, expected/actual and stack; "Go to
  failure" opens the file in the editor at the first stack frame inside that file (or the test's
  line).

## Test scaffolds for new functions

- **Scaffold tests** (Tests section: a source file path, or the file open in the editor) writes a
  `node:test` file next to a JavaScript or TypeScript source: `<name>.test.<ext>`. The Host scans
  the source's exported functions (`export function`, `export async function`, `export const f =
  (…) =>` / `function`, `export default function f`), without running it.
- For each exported function the scaffold has a `describe` block with one real test (the export is
  a function, called on import with the source's extension) and `it.todo` edge cases derived from
  its parameters: TypeScript types when annotated (`number`: 0, a negative number, `NaN`;
  `string`: the empty string, non-ASCII text; arrays: an empty array, one element; optional or
  defaulted parameters: omitted), otherwise a generic "unusual inputs" case, plus "returns the
  expected result for a typical input".
- **New functions only**: when the test file already exists it is never overwritten; a `describe`
  block is appended only for exported functions whose name does not appear in it yet, and the
  import line for them is added. Nothing is written when every function is covered ("All exported
  functions already have tests.").
- The source must be inside the workspace (after symbolic links are resolved) and at most 1 MiB;
  scaffolding runs no project code, so it does not need folder trust.
- **Writing safely.** The test file must not be a symbolic link (`lstat`; a link is refused, never
  followed or replaced). An existing test file that cannot be read (for example no permission) is
  an error, never treated as missing. The new content is written to a temporary file created with
  exclusive creation (`wx`, a random name) in the source's own folder, then renamed over the test
  file; a symbolic link planted at a temporary name is never followed.
- The result names the file and the functions added; the pane opens the test file in the editor
  and discovers tests again.

## Protocol

`ITestExplorerService` (`test-explorer` channel), validated with the schemas of
`@orvlet/shared/debug-workbench`:

| Call | Result |
| --- | --- |
| `discover({ workspace })` | Scans and publishes the tree. |
| `run({ workspace, itemIds?, coverage? })` | `{ runId }`; no `itemIds` = run all. |
| `cancel({ workspace, runId })` | Cancels that run (a stale id is ignored). |
| `getState({ workspace })` | The current snapshot. |
| `scaffold({ workspace, path })` | `{ testPath, created, added: string[] }` (see "Test scaffolds"). |
| `debug({ workspace, itemId })` | Starts that test (or suite) under the Run and Debug session; `{ sessionId }`. |
| `onDynamicState(workspaceKey)` | Snapshot: files and items with status, duration and failure; the run (id, state, counts, coverage, output tail, message). Current snapshot first. |

## Bounds

| Bound | Value |
| --- | --- |
| Entries visited by discovery | 20 000 |
| Test files | 2 000 |
| Test file size read | 1 MiB |
| Items per workspace | 20 000 |
| Run output ring | 64 KiB |
| Failure message / expected / actual | 4 KiB each |
| Stack | 8 KiB |

## Verification

- `tests/test-explorer.test.ts`: the source scanner (nesting, modifiers, comments, template
  strings), ids and the name pattern.
- `tests/test-explorer-service.test.ts`: discovery and runs against real fixture workspaces with
  the real `node --test` runner: pass/fail/skip results with durations and expected/actual, a
  single-test run through the name pattern, coverage percentages, cancellation of a hanging test
  (process group gone), and tsx detection.
