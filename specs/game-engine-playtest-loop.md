# Game-engine scene editing and playtest repair loop

Status: feature contract for parity row 1529 (`specs/openai-announcement-parity-2025-2026.md`,
"Row1529"). It reuses the Local Host workspace and tool-admission owners, the existing platform
process contract for native engines, and the approval model. It does not change them.

## Goal

A user explicitly selects one game project on this Mac. Orvlet identifies a supported engine
version (Unity or Godot), lets the agent edit scenes and scripts through versioned adapters, runs a
**bounded playtest** with scripted input, records the observed defects, proposes a **reviewable
repair**, and accepts the repair only after a **repeat playtest** shows the defect is gone. Nothing
publishes, installs an engine, buys assets or touches files outside the selected project.

## Ownership

- **Local Host** owns the project record, the adapter selection, tool admission, the playtest run
  record, the recovery checkpoints and the review state.
- **Main** owns windowed (native UI) engine processes only, through existing platform contracts.
  Main does not store task or session state for the playtest. A **headless** run has no window,
  so it is a bounded child process group of the Local Host's playtest service (the same
  process-group runner other Host tools use), started and stopped only by that service (row 1529,
  "In the app").
- **Engine adapter** (Unity or Godot) is a sandboxed child process selected per run. It receives
  only the project root and the run budget. It has no network access by default.
- **Renderer** calls services through hooks and platform operations through `IPlatformService`.

## Project identity and detection

- A project is admitted only when the user selects its root explicitly. Opening a project never
  grants permission to publish, install an engine, buy assets or write outside the root.
- Detection uses marker files only, relative to the selected root:
  - Unity: `ProjectSettings/ProjectVersion.txt` (`m_EditorVersion` field).
  - Godot: `project.godot`. The engine version is the first version string in
    `config/features=PackedStringArray("4.2", ...)` when present (a real Godot 4 project carries
    `config_version=5`, which is a file-format version, not the engine version); the bare
    `config_version` value is the fallback for synthetic projects without a features list.
- A root with markers for both engines, or with no markers, is refused with a stable reason.
- The engine version must be an exact member of the adapter's declared supported list. Unknown
  versions are refused, not guessed. The supported list is part of the versioned adapter manifest,
  and it is read from that manifest, not from a catalog or a remote service.
- The project identity is `workspaceIdentity?.trim() || workspacePath` (AGENTS.md). A path alone is
  not a remote identity; remote session IDs and identities are propagated through the run record.

## Edits and preconditions

- Every scene or script edit is an operation with a root-relative path, a content hash of the file
  the agent read (`expectedSha256`) and the operation kind (`scene-patch`, `script-replace`).
- An edit is applied only when the current file hash equals `expectedSha256`. A mismatch is a stale
  refusal, and the user's external edits are preserved.
- Paths must be root-relative, normalized, without NUL bytes, without `..` segments and without
  absolute prefixes. Symlinks that resolve outside the root are refused.
- Before the first write the adapter records a recovery checkpoint of the touched files, keyed by
  the run ID. Asset files and engine metadata (`.meta`, `project.godot`, `ProjectSettings/`) are
  never rewritten by a script edit.

## Bounded playtest

- A run has a budget: maximum wall-clock seconds, maximum scripted input events, maximum frames
  observed and a fixed seed. Exceeding the budget ends the run as `timed-out`, and the partial
  observations are kept.
- Input is a scripted sequence chosen by the agent and recorded in the run record. Live microphone,
  camera or screen capture is not part of this loop.
- The run observes the game through supported engine instrumentation (Unity Test Framework play
  mode hooks, Godot headless or windowed runtime with the instrumentation addon) or through the
  existing visual path. Compile success and unit-test success are not observations.
- A run's states are `queued`, `starting`, `running`, `completed`, `cancelled`, `crashed`,
  `timed-out` and `interrupted`. Only one playtest run per project is admitted at a time. A second
  admission is refused while one is active.

## Restart, cancellation and side effects

- On restart, a run that was `starting` or `running` becomes `interrupted`. Its edits are not
  replayed. The user can start a new run, which gets a new run ID and a new budget.
- Cancellation stops the whole process group owned by that run and records `cancelled`. No second
  edit is applied after cancellation.
- Each edit carries an idempotency key (`runId` + operation index). A repeated delivery of the same
  key is a no-op and is recorded as such.
- Stale handles (an engine process from an earlier run, or a checkpoint for a missing file) are
  refused, not reused.

## Defects and repairs

- A **defect** record holds the observed symptom, the run ID that observed it, the seed, the frame
  or event index, the evidence kind and the affected scene or script path.
- A defect is **reproducible** only when a repeat run with the same seed and input sequence observes
  it again. A single observation is recorded as `observed-once`.
- A **repair** is a reviewable edit proposal linked to the defect. It is applied only after the user
  approves the proposal in the review UI.
- A repair is **verified** only when a later playtest run (different run ID, same seed and input
  sequence, against the post-repair file hashes) no longer observes the defect and the run
  completed. Compile success or unit-test success alone never verifies a repair.

## Evidence kinds

Evidence is one of `compile`, `unit-test`, `playtest-observed`, `visual`, `playability` or
`performance`. Only `playtest-observed`, `visual`, `playability` or `performance` evidence counts
toward the playtest gate. Frame-time claims require `performance` evidence with raw samples and
the hardware identity; a single average is not sufficient.

## Godot headless lane (row 1529, executed)

One lane is built and executed: a headless Godot playtest-and-repair loop for a selected project.
Unity stays contract-only until its own lane is executed; it is not claimed here.

The exact Godot CLI surface the product code drives (`packages/shared/src/godot-playtest.ts`, pure;
`packages/shared/test/godot-playtest-node.ts`, processes and files; it stays in the test tree
until the Local Host owner wires it, so the shared package keeps its preload purity):

- **Probe**: `godot --version` prints one line such as `4.4.1.stable.official.49a5bc7b6`. The
  parsed version's series (`major.minor`, `4.4`) must be an exact member of the adapter's
  supported list, and must equal the series in the project's `config/features` (a Godot 4
  project records the series it was made with). A different series is refused
  (`engine-version-mismatch`) before anything runs.
- **Script check**: `godot --headless --path <projectRoot> --check-only --script res://<path>`.
- **Playtest**: `godot --headless --path <projectRoot> --fixed-fps 60 --quit-after <frames + 120>
  --script <runner> -- --seed=<seed> --events=<inputEvents> --frames=<frames>`. `--quit-after`
  counts main-loop iterations (not seconds) and is a hard stop past the runner's budget;
  `--fixed-fps` makes each iteration one deterministic frame without real-time pacing. The wall
  clock is bounded separately by the run budget's seconds. The same argument list is the "same
  check" for the first and the repeat run.
- **Instrumentation runner**: `GODOT_PLAYTEST_RUNNER_SOURCE`, a `SceneTree` GDScript written to
  the run's private folder (never into the project) and loaded with `--script <absolute path>`.
  It instantiates the project's `application/run/main_scene`, presses a seeded sequence of
  `ui_left`/`ui_right` actions (`--events` spans over `--frames` frames, one
  `ORVLET_PLAYTEST_INPUT frame=<n> action=<a>` line each), sums how far every
  `CharacterBody2D`/`CharacterBody3D` travels, and reports `body-never-moves` for a body that
  moved less than 0.5 units, else the clean-run line. It exits 1 on a defect and 0 when clean.
- **Output contract**: `SCRIPT ERROR:` blocks with `at: ... (res://<path>:<line>)` on stderr are
  script errors. The instrumentation runner prints `ORVLET_PLAYTEST_DEFECT id=<id>
  path=res://<path> frame=<n> seed=<n>` for an observed defect and `ORVLET_PLAYTEST_OK
  frames=<n> seed=<n>` for a clean run, on stdout.

Loop semantics (`runGodotPlaytestRepairLoop`):

1. Resolve the binary without executing it: an explicit path, then `ORVLET_GODOT_PATH`, then
   `godot` / `godot4` / `Godot` on `PATH`. If none exists the result is `binary-not-found`; nothing
   is downloaded, installed or simulated, and no edit is applied.
2. Detect the project and probe the version. Unsupported versions are refused before any run.
3. Run the playtest once. An engine exit with parsed defects or script errors is a `completed`
   run with observations (the bounded run finished); an unparseable non-zero exit or a signal is
   `crashed`, a budget overrun is `timed-out`, an abort is `cancelled`. Output is byte-bounded and
   the whole process group is stopped on timeout or abort. A first run that did not complete
   ends the loop as `playtest-failed`: no edit is applied, whatever repair was proposed, and a
   cancellation observed before the repair also stops the loop there.
4. A repair is one bounded edit operation (hash precondition, protected-path refusal, recovery
   checkpoint keyed by run ID, idempotency key `runId#index`). It is applied only when the caller
   marks it approved; an unapproved repair stops the loop with `repair-not-approved` and the file
   is untouched. A stale hash refuses the edit (`edit-refused`) and preserves the user's bytes.
5. The same playtest argument list runs again under a new run ID with the same seed. The repair is
   `repair-verified` only through `verifyRepair` (later completed run, same seed, defect gone,
   content actually changed, playtest-grade evidence); otherwise `repair-unverified`.

Because no Godot binary is guaranteed on a developer Mac, the executed evidence runs against a
protocol double: `tests/fixtures/godot-double/godot`, a Node script that speaks exactly the CLI
surface above (version line, headless run, check-only, error output, exit codes) over the
synthetic project in `tests/fixtures/godot-project/`. The double is a test fixture only: product
code resolves a real binary or reports `binary-not-found`, and never falls back to the double.
Double evidence proves the loop mechanics; it does not prove a real game's appearance,
playability or frame times.

## Acceptance gates (row 1529)

For each supported engine version (Unity and Godot): open a synthetic project, edit a scene and a
script, play with bounded input, detect a seeded visual or interaction defect, apply a repair and
verify it through a repeat playtest. Also verify native process ownership, permissions, crashes,
cancellation, restart and no duplicate side effects, and that user assets, metadata and external
edits are preserved.

## Real engine pass (2026-10-20)

Executed against a real Godot binary: Godot 4.4.1-stable, the official macOS universal build
(`Godot_v4.4.1-stable_macos.universal.zip` from the godotengine GitHub release, SHA-512 checked
against the release's `SHA512-SUMS.txt`; owner-approved download, no installer, not placed in
`/Applications`). `packages/shared/test/game-engine-playtest-godot-real.row1529.test.ts` runs
only when `ORVLET_GODOT_PATH` names the binary (otherwise every case is skipped and says so). Each
case copies `tests/fixtures/godot-project/` (synthetic project, a non-imported asset
`assets/level.json`, `project.godot` with features `4.4`), uses an isolated `HOME` and a private
runner folder:

- version probe: a supported 4.4-series binary;
- seeded defect: playtest 1 completes with `body-never-moves` at frame 60 (exit 1), the approved
  `script-replace` repair is applied with a checkpoint of the original bytes, playtest 2 under a
  new run ID with the same seed and the same ten scripted input events completes clean (exit 0),
  `repair-verified`; afterwards every project file except the repaired script is byte-identical
  and no file was added (Godot creates no `.godot/` folder for this run), and no engine process
  is left;
- unapproved repair: one run, `repair-not-approved`, project byte-identical;
- crash (the script kills its own process): `crashed`, no evidence, `playtest-failed`, no edit,
  no orphan process;
- hang (an infinite loop in `_ready`): `timed-out` within the budget, process group stopped, no
  edit, no orphan process;
- cancel during the hang: `cancelled`, engine stopped, no orphan process; the runner file is
  outside the project.

This is headless playability evidence for one synthetic interaction defect; it does not measure
appearance, frame times or a real game's playability, and no window, screen capture or TCC
permission is involved.

## Executed (this change)

- Pure contract in `packages/shared/src/game-engine-playtest.ts`: engine detection and version
  refusal, root-relative path validation, edit precondition and hash check, budget validation, run
  admission and the run state machine including restart reconciliation, idempotency keys, defect
  reproduction and repair verification, and evidence-kind gating.
- Targeted tests in `packages/shared/test/game-engine-playtest.row1529.test.ts`.
- Godot lane in `packages/shared/src/godot-playtest.ts` (CLI surface and output parsing) and
  `packages/shared/test/godot-playtest-node.ts` (binary resolution, bounded headless runs through
  the existing process-group runner, checkpointed repair edits, and the
  launch -> capture failure -> bounded repair -> same-check-green loop).
- Executed tests in `packages/shared/test/game-engine-playtest-godot.row1529.test.ts` against the
  protocol double, including the binary-absent, unapproved-repair, stale-edit and timeout cases.

## In the app (row 1529, second slice)

The Local Host that owns the workspace runs the Godot lane for the user, step by step, so the repair
is approved in the interface between the failing and the repeat playtest.

- **Owner**: `packages/services/src/game-playtest/` (`withGamePlaytest`, registered on the artifact
  service like the audio studio). The node side of the lane moved from the test tree to
  `packages/shared/src/godot-playtest-node.ts`, a node-only entry (`@orvlet/shared/godot-playtest-node`,
  like `mobile-devices-node`) that no preload or renderer entry imports; the test tree re-exports it. One request method, `gamePlaytest({ taskId,
  workspacePath, workspaceIdentity?, request })`, validated by `gamePlaytestRequestSchema`
  (`@orvlet/shared/game-playtest-service`); the task must belong to the workspace.
- **Project**: the user picks the project folder; it must be the task's workspace or inside it
  (real-path containment), so the playtest never touches files outside the workspace. Detection,
  version probe and series match are the lane's (above).
- **Binary**: an explicit path the user types, else `ORVLET_GODOT_PATH`, else `PATH`; none is
  `binary-not-found` and nothing is installed. Every Godot process gets `HOME` set to the
  session's private folder (`<data>/game-playtest/v1/<session>/home`) and only `PATH`, `TMPDIR` and
  `LANG` from the Host environment, so engine settings, logs and caches never land in the user's
  home. Headless only: no window, screen capture, microphone or other TCC permission.
- **Session record** (`<data>/game-playtest/v1/<session>/session.json`, written atomically, the
  workspace key `workspaceIdentity?.trim() || workspacePath` and the task id in it): the binary
  and version, the detection, the budget, every run (`runId`, state, exit code, the ten scripted
  input events, defects, script errors), the proposal, the edit (hashes, checkpoint path), the
  verification and a state: `first-run`, `no-defect`, `playtest-failed`, `defect-observed`,
  `awaiting-approval`, `repair-rejected`, `repeat-run`, `repair-verified`, `repair-unverified`,
  `edit-refused`, `refused`, `cancelled`, `interrupted`. One session per project may be running at
  a time; a second start is refused. On load, a session left in `first-run` or `repeat-run` (the
  Host stopped) becomes `interrupted` and is never resumed or replayed.
- **Steps**: `start` (detect, probe, first playtest) → when a defect is observed,
  `proposeRepair` with a project script and a replacement file the agent or the user prepared
  (read once; its content is the proposal, bounded at 256 KiB; protected engine paths refused) →
  the proposal is shown as a before/after review with both hashes → `decideRepair` with
  `approve: true` applies it with the hash precondition and a checkpoint, then runs the identical
  playtest under a new run id and verifies it; `approve: false` records `repair-rejected` and
  changes nothing. `cancel` stops the running engine's process group (`cancelled`, no edit
  after it). `list` and `read` return the records.
- **Surface**: the design canvas gains a "Game playtest" row (`GamePlaytestBar.tsx`, through the
  artifact service only) with the project folder, the Godot binary field, Start, the run table
  (state, exit code, defects, input events), the proposal review with **Approve repair** and
  **Reject**, and the verification line. Nothing is applied without the Approve click.
- **Verification**: `packages/services/test/gamePlaytestHost.row1529.test.ts` (the Host steps
  against the protocol double: start, defect, proposal, reject, approve, verify, refusals, a second
  start refused while one runs, restart reconciliation, cancel) and
  `tests/fixtures/game-playtest-real-app.row1529.mjs` (the real Electron app with Godot 4.4.1 at an
  explicit path, headless, on a copy of the fixture project inside the isolated workspace).

## Godot 4.8+ integration (2026-12-12)

Godot 4.8 ("Putting all the pieces together", released 10 Dec 2026) ships dedicated native Apple
Silicon (`arm64`) `.app` bundles, mature Apple Metal rendering (`--rendering-driver metal`), and
`.NET 10` (`C#` / `mono`) builds. Orvlet integrates with Godot starting at **4.8 (`4.8+`)** while
retaining compatibility with existing verified `4.4` projects:

- **Declared manifest (`GAME_PLAYTEST_ADAPTER_MANIFEST`):** `supported.godot` declares
  `["4.8+", "4.4"]`. `isSupportedEngineVersion` (`packages/shared/src/game-engine-playtest.ts`)
  accepts exact entries and explicit `<major>.<minor>+` floor declarations (so `4.8`, `4.8.1`,
  `4.9`, and newer `4.x` series are admitted while undeclared pre-4.8 versions such as `4.3` or
  `4.7`, or major version jumps such as `5.0`, remain refused). Strict series matching between the
  project's `config/features` series and the probed binary's `major.minor` series still holds.
- **Project feature parsing:** `detectGameProject` reads the first `major.minor` version string
  anywhere inside `config/features=PackedStringArray(...)`, covering Godot 4.8 feature arrays such
  as `PackedStringArray("4.8", "Metal")` and `PackedStringArray("C#", "4.8", "Forward Plus")`.
- **macOS `.app` bundle and mono binary resolution:** `resolveGodotBinary` (`packages/shared/src/godot-playtest-node.ts`)
  accepts `.app` bundle directories passed via `explicitPath` or `ORVLET_GODOT_PATH` (resolving
  `<bundle>/Contents/MacOS/Godot`), checks `godot`, `godot4`, `godot-mono`, and `Godot` on `PATH`,
  and on default macOS host lookups (when `env` is not explicitly isolated) checks standard
  `/Applications/Godot.app`, `/Applications/Godot_mono.app`, `~/Applications/Godot.app`, and
  `~/Applications/Godot_mono.app` installs without downloading or installing any engine.
- **Godot 4.8+ CLI helpers (`packages/shared/src/godot-playtest.ts`):** provides pure argument
  builders for Metal rendering (`godotMetalDriverArgs`), headless asset import
  (`godotImportHeadlessArgs`), headless release export (`godotExportReleaseArgs`), and Godot's
  standard LSP (`6005`) / DAP (`6006`) editor ports.

## Not run

- No Godot is on `PATH` on this Mac, so the binary-absent result stays the honest product
  behavior when nothing is configured; the real pass above uses the explicit binary path.
  Appearance, frame times and windowed play are not measured.
- No Unity lane. The agent does not yet propose the repair through a tool: in the app the
  proposal is a replacement file the user points at (the agent can write it in the task).
