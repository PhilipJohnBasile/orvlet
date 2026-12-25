# Evidence-Conditioned Execution and Termination-Lag Auto-Checkpoint

Status: opt-in runtime safeguard in `apps/orvlet-cli/packages/core`.

This specification defines two deterministic, zero-LLM-call execution guards for coding agent runs:

1. **Evidence-Conditioned Execution Loop (`ECLoop`, `arXiv:2607.28815`)**: tracks concrete workspace observations in a task-scoped ledger and postpones premature mutating edits or unverified commit/completion claims with structured feedback until required evidence has been observed.
2. **Termination-Lag Auto-Checkpoint (`arXiv:2611.14960`)**: automatically records an in-memory First-Test-Green patch checkpoint (`git diff`, SHA-256 hash, passing command metadata, strictly bounded to `<= 2 MiB`) when a workspace test command first exits `0` after an edit, and emits a structured regression or turn-budget warning if later edits break tests or exhaust budget.

## Activation and Backwards Compatibility

- Default is **off** (`evidenceConditionedExecution: false`). When off, no ledger is attached to the tool executor, no git diff capture runs, and tool admission and turn completion behave identically to existing runs.
- Activation is opt-in through either:
  - `AgentRuntimeConfig.evidenceConditionedExecution = true` (explicit boolean on `AgentRuntimeConfig`; explicit `false` always disables even when the environment variable is set), or
  - environment variable `ORVLET_ECLOOP=1` (read only when `AgentRuntimeConfig.evidenceConditionedExecution` is `undefined`).
- Optional fine-grained configuration on `AgentRuntimeConfig.evidenceConditionedExecution`:
  - `boolean | { enabled: boolean; maxCheckpointBytes?: number; captureDiff?: ... }`
  - `maxCheckpointBytes` defaults to `2 * 1024 * 1024` (2 MiB).

## Ownership and Lifecycle

- **Single owner**: each `AgentRuntime` instance owns at most one task-scoped `EvidenceConditionLedger` created when enabled at runtime construction.
- The ledger lives strictly in process memory for the lifetime of the runtime/task. It never writes commits, branches, stashes, tags, or temporary files into the repository or `.git` directory.
- Tool executor integration:
  - `ToolExecutorOptions.evidenceLedger` / `ToolExecutorDeps.evidenceLedger` connects the runtime's ledger into `prepareToolCallAdmission` (pre-permission gate) and `completeToolCallHandler` (post-execution observation and regression warning attachment).
  - Read-only / auxiliary inspection tools never block on the ledger; they populate observations.
  - Resetting or clearing session context clears ledger state alongside `readFileState`.

## Evidence Ledger State

`EvidenceConditionLedger` maintains four deterministic, task-scoped structures:

- `filesRead: Set<string>` — normalized workspace-relative POSIX paths observed through successful `Read` calls (and synchronized from successful file mutations after initial observation).
- `symbolsOrCallersSearched: Set<string>` — normalized patterns, symbols, queries, and matched workspace-relative paths observed through `Grep`, `Glob`, `lsp_*` (`lsp_definition`, `lsp_references`, `lsp_symbols`, `lsp_hover`, `lsp_diagnostics`), `ast_grep`, and declarations extracted from `Read` text outputs.
- `testsExecuted: Array<{ command: string; exitCode: number; timestamp: number; step: number }>` — ordered log of recognized workspace test commands executed via `Bash`.
- `mutatedFilesSinceLastGreenTest: Set<string>` — normalized workspace-relative paths modified by `Edit`, `Write`, `ApplyPatch`, `Patch`, `HashlineEdit`, or `ast_edit` since the last passing (`exitCode === 0`) workspace test run.

## Evidence-Conditioned Admission Rules

When enabled, `evaluateToolAdmission` runs before permission prompts and tool execution:

1. **Mutating file tools (`Edit`, `Write`, `ApplyPatch`, `Patch`, `HashlineEdit`, `ast_edit`)**:
   - Paths outside `workspaceRoot` are left to existing workspace boundary policies.
   - New files that do not yet exist on disk (`Write` creating a new file, `ApplyPatch` `*** Add File:`) are allowed without prior `Read`.
   - For any **existing workspace file** targeted for modification or deletion, the file must already be recorded in `filesRead` (and relevant file/symbol context observed).
   - If evidence is missing, the call is **postponed** (not a hard crash and not a permission denial): it returns a recoverable `ToolExecutionResult` (`success: false`, `CoreErrorType.ToolExecutionFailed`, `recoverable: true`, error context `code: "ECLOOP_MISSING_EVIDENCE"`, `postponed: true`) whose `modelContent` states the exact missing evidence conditions and concrete next inspection actions (`Read <path>`, `Grep` / `LSP` caller search) so the model can inspect and retry cleanly.
2. **Commit commands (`Bash` invoking `git commit`)**:
   - If `mutatedFilesSinceLastGreenTest.size > 0`, postpone the commit with `ECLOOP_MISSING_EVIDENCE` explaining which mutated workspace files have not yet been verified by a passing test command.
3. **Final completion claims**:
   - At turn completion without tool calls (`finishModelStepWithoutToolCalls`), if the assistant claims tests passed or changes are verified while `mutatedFilesSinceLastGreenTest.size > 0` and at least one post-edit test failed (or no test passed after mutation), the runtime may issue at most one bounded evidence-check reminder per turn before allowing the turn to finish.

## Termination-Lag Auto-Checkpoint (`arXiv:2611.14960`)

1. **Test command classification**: deterministic shell-command recognizer identifies workspace test runs (`vitest`, `jest`, `pytest`, `mocha`, `ava`, `tap`, `rspec`, `phpunit`, `ctest`, `npm|pnpm|yarn|bun test`, `node --test`, `tsx --test`, `cargo test`, `go test`, `swift test`, `dotnet test`, `mvn test`, `gradle test`, `mix test`, `zig build test`, `make test`) while ignoring plain text commands such as `echo` or `cat`.
2. **First-Test-Green capture**:
   - The first time a recognized test command exits `0` while at least one workspace file has been mutated in the run (`mutatedFilesSinceLastGreenTest.size > 0`), the ledger captures a `GreenPatchCheckpoint`:
     - Uses hardened read-only Git (`runHardenedGit` from `@orvlet/shared/node/hardened-git`, `trust: "read"`) running `git diff HEAD` (falling back to `git diff` on an unborn repository without commits). Never spawns raw `git` and never writes to Git refs, index, or working tree.
     - Strictly enforces `maxCheckpointBytes` (default `2 MiB`). Oversized diffs are truncated to valid UTF-8 within the cap with `truncated: true`.
     - Computes a deterministic SHA-256 `hash` over the stored `diff` string, plus `step`, `command`, `timestamp`, `byteLength`, `isGitRepo`, and `mutatedFiles`.
     - In a non-git workspace (or when Git is unavailable), records a safe non-git checkpoint (`isGitRepo: false`, `diff: ""`, `byteLength: 0`, `truncated: false`) without throwing.
   - Passing a test clears `mutatedFilesSinceLastGreenTest`. If a subsequent edit later passes tests again, `firstGreenCheckpoint` stays immutable while `lastGreenCheckpoint` advances to the newest green checkpoint.
3. **Regression and turn-budget warnings**:
   - If a later edit is followed by a failing test command (`exitCode !== 0`) while a green checkpoint exists, the ledger records a `TerminationLagWarning` (`code: "ECLOOP_TERMINATION_LAG_REGRESSION"`) and attaches a structured advisory message to the tool result:
     `"Tests previously passed at step N ...; consider reverting to the green checkpoint instead of over-editing."`
   - If the turn hits its tool-step / turn budget (`toolStepLimitReached`) while `mutatedFilesSinceLastGreenTest.size > 0` and a green checkpoint exists, the runtime records `ECLOOP_TERMINATION_LAG_BUDGET` and appends the structured warning reminder for the final response.
4. **Inspection API**:
   - `AgentRuntime.getLastGreenPatchCheckpoint()` returns the latest `GreenPatchCheckpoint | undefined` (and `getFirstGreenPatchCheckpoint()` returns the initial green checkpoint).
   - `AgentRuntime.getEvidenceLedger()` exposes read-only access to ledger sets, test history, and termination-lag warnings.

## Verification

- Hermetic core tests under `apps/orvlet-cli/packages/core/test/evidence-conditioned-execution.test.ts` verify:
  1. Opt-in off (default and explicit `false`) causes zero behavior change.
  2. Opt-in on (via config and via `ORVLET_ECLOOP=1`) postpones premature edits with structured `ECLOOP_MISSING_EVIDENCE` feedback and permits retries once `Read` / search evidence is recorded.
  3. First-Test-Green auto-checkpoint captures exact `git diff`, SHA-256 hash, step, and passing command metadata on first green test without polluting Git history, and surfaces a structured Termination-Lag regression warning when a subsequent edit breaks tests.
  4. Strict `maxCheckpointBytes` capping and safe behavior in non-git workspaces.
