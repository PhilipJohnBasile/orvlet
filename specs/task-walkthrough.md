# Task walkthrough

## Goal

When an agent's turn ends, the user sees what actually happened, built from the tool events the
session recorded and not from what the model says about itself: which files changed and by how
much, every command that ran with its exit code, which of those were tests, lint, builds or type
checks, the final browser screenshot when the agent used the browser, and whether the checks the
agent claims in its final answer are backed by a matching successful command. No model is
involved, nothing is sent anywhere and nothing is written.

## Ownership and data flow

```text
turn ends / task menu → UI asks the Host that owns the workspace
Host (IWalkthroughService.getWalkthrough) → IOrvletTaskService.getTaskSnapshot (persisted messages
  and tool calls, the same projection that restores a task) → buildTaskWalkthrough (pure) → result
UI renders the card or the dialog; Export writes Markdown through IPlatformService.saveFile
```

- **Host**: `packages/services/src/walkthrough/walkthroughService.ts`, exposed as
  `IWalkthroughService` on the `walkthroughs` channel of every Host (local and remote), so a remote
  workspace's walkthrough is built by the remote Host from its own session. It keeps no state and
  caches nothing; each request reads the snapshot again.
- **Builder**: `packages/shared/src/task-walkthrough.ts` and `task-walkthrough-patterns.ts` are pure
  (no I/O): command tagging, claim extraction, claim/evidence matching and the walkthrough object.
  The Markdown export is rendered in the UI (`packages/ui/src/walkthrough/walkthroughText.ts`) with
  the conversation export's redaction and fence helpers.
- **UI**: `packages/ui/src/walkthrough/` renders the result. It keeps only its open/closed state and
  the last result in memory. The workspace key is `workspaceIdentity?.trim() || workspacePath`; the
  UI reaches the Host through the pane's own workspace services, so the same path on two hosts is
  never mixed. For a remote workspace, the desktop's remote service collection and the renderer's
  remote session services route `walkthroughs` (and `replays`) to the remote Host. Before that, the
  renderer fell back to the Local Host, which has no such session and answered "Session not found".

## Code map packets

`TaskWalkthrough.codeMapUse` (optional) is the code map packet use of the scope
(`specs/code-map.md`, "Packet use"); the view shows it as **Code map packets** and the export as a
section of the same name. It is absent when the scope has no CodeMap packet call.

## Scope

`getWalkthrough({ workspacePath, workspaceIdentity?, taskId, scope })` with `scope`:

- `last-turn`: the messages after the last real user message (the turn that just ended).
- `task`: every turn of the task.

A result for a running turn is marked `inProgress: true` (built from what is recorded so far). A
task with no recorded messages returns an empty walkthrough, never an error.

## Contents

`TaskWalkthrough` (`version: 1`):

- `changes`: an `OrvletTaskChangeSummary` (the task change-summary shape used by the task list and
  `packages/ui/src/lib/taskChangeSummary.ts`): per file the lines added and removed, summed over the
  scope. Sources, in order: the tool result's `file_diff` display (`additions`/`deletions`, the
  numbers the Edit, Write and ApplyPatch cards show); otherwise the tool input (`old_string` →
  `new_string`, or `content` of a Write) counted with the shared `computeLineChangeStat`. Failed or
  denied edit calls are not changes. Paths are shown relative to the workspace.
- `commands`: every shell command (`Bash`, and shell-like tools whose input has a `command`), in
  order, with the command text (at most 2,000 characters), the description the agent gave, the
  exit code and a status:
  - `passed`: the call completed and the recorded result does not start with `Exit code N` for a
    non-zero N;
  - `failed`: the call failed, or its result starts with `Exit code N` (N ≠ 0) — the runtime writes
    that line for a non-zero exit; the exit code is taken from it, otherwise it is unknown;
  - `interrupted`: stopped or denied before it finished; `running`: no result yet;
  - `background`: started with `run_in_background` (its result is not the command's outcome).
- **Tags** (`test`, `lint`, `typecheck`, `build`), assigned by pattern to each `&&`/`||`/`;`/`|`
  segment of a command after leading `cd …`, environment assignments, `npx`/`pnpm exec`/`bunx`/
  `uv run`/`poetry run` wrappers are skipped. A command may carry several tags. The patterns are in
  `WALKTHROUGH_TAG_PATTERNS` and include, for example: test — `npm|pnpm|yarn|bun [run] test`,
  `vitest`, `jest`, `mocha`, `node --test`, `tsx --test`, `pytest`, `python -m pytest|unittest`,
  `go test`, `cargo test|nextest`, `swift test`, `xcodebuild test`, `gradle test`, `mvn test`,
  `rspec`, `phpunit`, `dotnet test`, `deno test`, `ctest`, `make test|check`; lint — `eslint`,
  `oxlint`, `biome check|lint`, `ruff check`, `flake8`, `pylint`, `golangci-lint`, `cargo clippy`,
  `rubocop`, `swiftlint`, `stylelint`, `shellcheck`, `prettier --check`, `[run] lint`;
  typecheck — `tsc` (without `--init`), `vue-tsc`, `mypy`, `pyright`, `cargo check`, `[run]
  typecheck|type-check|check-types`; build — `[run] build`, `vite build`, `next build`,
  `cargo build`, `go build`, `swift build`, `xcodebuild` (not `test`), `gradle build|assemble`,
  `mvn package|install|compile`, `dotnet build`, `cmake --build`, `make` (no target, `all`,
  `build`).
- **Piped checks.** When a tagged segment feeds a pipe (`npm test 2>&1 | tail -20`, and no
  `pipefail`), the recorded exit code is the last pipe stage's, not the check's. Such a command is
  marked `piped` and its outcome for the checks comes from a known summary in the recorded output
  (node's `# pass`/`# fail` and `ℹ pass`/`ℹ fail`, TAP `not ok`, `N failed`/`N passed`, `FAIL`/`PASS`, `test result:`,
  Go's `--- FAIL`/`ok`, `N errors`/`error TSxxxx`); without one the outcome is `unknown`. The list
  shows, for example, `pipe exit 0, output shows failures`.
- `checks`: per tag the number of runs, how many passed, failed or are unknown, and the outcome of
  the last run with a known outcome (`passed`, `failed`; `unknown` when no run has a known outcome;
  `not-run`).
- `claims`: sentences of the agent's final answer in the scope (the text of the last assistant
  message that has text) that claim a check succeeded, one per tag and sentence, for example "All
  tests pass", "lint is clean", "the build succeeds", "no type errors". A sentence is not a claim
  when it is negated or reports a failure ("tests fail", "I could not run the tests", "didn't run
  lint", "should pass", questions). Each claim gets a verdict against the commands of the same
  scope:
  - `verified`: the last command with that tag and a known outcome passed;
  - `contradicted`: that command failed ("Last run failed");
  - `no-evidence`: no command with that tag and a known outcome ran in the scope ("No evidence").
  At most 12 claims are kept; each keeps its sentence (at most 240 characters).
- `screenshots`: the final browser screenshot of the scope (the `browser_turn_end` capture the
  runtime adds after a turn that used the browser), or, when there is none, the last image a
  browser tool call returned. At most one image, only `image/png`, `image/jpeg` or `image/webp`,
  at most 400 KiB of base64; larger images are listed without data.
- `toolCallCount` and `failedToolCallCount` over the scope.

## Presentation

- **End of turn.** After the last turn of a saved task finishes (not while it runs, not in drafts,
  temporary chats or timeline-only turns), a quiet **Activity & checks** disclosure appears below
  the turn's file summary. It starts collapsed, without a full-width card background or border.
  Its wrapping summary includes only recorded file/command counts and check chips; zero counts
  are omitted. A claim without matching evidence retains a visible **Not checked here** indicator;
  an actual failed check stays visible and distinct. Empty turns have no disclosure. Screenshots
  and other recorded tool activity count as content even without file changes or shell commands.
  Expanded details omit empty file, command, check and claim sections. Checks that did not run
  stay in the complete Markdown export but are not a row of empty UI statuses. A task-menu dialog
  with no content shows one concise empty state. Unmatched claims explain that only recorded
  commands in the selected turn/task are considered; earlier turns and external work are not
  inferred. This is a scope explanation, never a promotion to verified or a claim that prior work
  failed. Expanded content retains commands, verdicts, screenshots and export controls.
  It is built once per finished turn
  (keyed by turn id) and again when the user presses **Refresh**.
- **On demand.** The task menu (header and sidebar) has **Walkthrough…**, which opens a dialog with
  the same content for the whole task (`scope: task`) and a switch to the last turn.
- **Export.** **Copy as Markdown** and **Export Markdown…** (through `IPlatformService.saveFile`;
  builds without a save dialog offer copy only). The Markdown has a heading, the changed files as a
  table, commands in order with exit code and tags, checks, claims with verdicts, and a note that
  screenshots are not included. Every string passes the conversation export's redaction
  (`redactFeedbackText`), and commands are shown in fenced code whose fence is longer than any
  backtick run inside.
- Status is always text (`passed`, `failed`, `Not checked here`), never color alone; the card is a
  disclosure button with `aria-expanded`.

The Host service and pure matcher remain the sole source of walkthrough evidence. The renderer
only changes presentation and owns disclosure state; no new model calls, cached evidence,
cross-turn matching or persistence changes are introduced. Historical Markdown exports retain
the explicit `No evidence` verdict. The task menu and attempt comparison share the scoped view.

## Failure semantics

A Host that cannot read the task (unknown task, unreachable remote host) returns an error that the
card shows as "Walkthrough unavailable: <reason>" with Refresh; nothing is retried automatically. A
Host of an earlier build has no `walkthroughs` channel; the card is then not shown and the menu item
reports that the host does not support walkthroughs. Paths and commands may be logged at debug
level by count only; command text, output and file contents are not logged.

## Verification

- `tests/task-walkthrough.test.ts` (run with `pnpm exec tsx --test`): command tagging
  (wrappers, segments, non-matches such as `tsc --init`, `grep test`), exit-code parsing, claim
  extraction and negation, claim/evidence matching (verified, contradicted, no evidence), scope
  selection, change aggregation from displays and inputs, screenshot selection and bounds.
- `packages/services/test/walkthroughService.test.ts`: the Host service over a fake task service.
- `packages/ui/test/walkthroughAttempts.test.ts`: summary text, chips, Markdown (relative paths,
  fences, escaped cells, verdicts) and file names.
- Real app (isolated profile): a scratch Git repository with a failing test; the agent runs the test
  (fails), fixes the code, runs it again (passes); the card shows the failing then passing command,
  and a final answer claiming lint passes without a lint command shows `No evidence`.
- `tests/code-map-packet-use.row1713.test.ts`: packet use from a real packet envelope of the real
  code map service (offered/used/unused files and symbols, read ranges, CodeMap slices, reads before
  the packet and failed calls not counted, token cost, cut packets reported unreadable, the
  model-visible wrapped text accepted).
