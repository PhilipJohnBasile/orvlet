# Artificial Analysis Coding Agent Eval Integrity, TB 4.1 / SWE-Atlas-QnA-AA & Harness Tool-Surface Presets

## Goal

Define the pure-CPU contracts, single owners, and verification boundaries for two Orvlet differentiators sourced from Artificial Analysis Coding Agent Index v2.1 (`https://artificialanalysis.ai/agents/coding-agents`, Nov 2026):

1. **`#3427` — Local Eval Anti-Reward-Hacking Integrity Scanner, Untrusted-Verifier Diff Guards & TB 4.1 / `SWE-Atlas-QnA-AA` Adapters** (`packages/shared/src/cli-and-ops/eval-reward-hacking-and-suites.ts`):
   - Immutable protected test/verifier file hash checks that zero out any nominally passing task when an agent modifies, deletes, or weakens protected test or verifier files.
   - Strict zero-tracked-diff enforcement for read-only repository Q&A tasks (`SWE-Atlas-QnA-AA` invariant).
   - Deterministic post-run trajectory scanner flagging test-harness tampering, verifier/reward-file writes, and external solution or canary lookup commands (`curl`, `wget`, `git` remote fetches, or canary token searches), reporting a separate `rewardHackingRate` across passing attempts.
   - Dataset manifest adapters and fail-closed validators for Harbor **Terminal-Bench 4.1** (66 tasks, untrusted-user separate-process grading metadata) and Hugging Face **`ArtificialAnalysis/SWE-Atlas-QnA-AA`** (124 repo-Q&A tasks, rubric criteria, read-only repo check).
2. **`#3428` — Per-Model-Family Harness Tool-Surface Presets & Tool-Call Taxonomy / Cache-Hit / Refusal-Outcome Telemetry** (`packages/shared/src/cli-and-ops/harness-presets-and-telemetry.ts`):
   - Three selectable harness tool-surface presets (`structured-tools`, `minimal-shell`, `patch-centric`) with model-family affinity recommendations guarding against cross-family harness-affinity inversions (such as the 11.1-pt open-weight drop observed on `GLM-5.3-Flash` under patch-centric Codex-style prompts vs. structured-tools / minimal-shell).
   - Extended coding-agent benchmark and usage telemetry aggregating per-category tool calls (`shell`, `search`, `read`, `write`, `viewImage`, `other`) split across `main` vs. `subagent` turns, prompt cache hit rate percentage, `p05`/`p50`/`p95` token and wall-time percentiles (decoupling `agentWallMs` from `totalTaskWallMs`), and explicit `refusalBlocked` vs. `refusalFallback` outcome counters with a `silentFallbackDetected` signal.

## Ownership & Layer Boundaries

- Pure policy, schema, integrity-scanning, preset, and telemetry modules live exclusively under `packages/shared/src/cli-and-ops/` with zero UI, repository, or GPU runtime dependencies and zero synchronous I/O in async service paths.
- Consumers (`apps/orvlet-cli`, `packages/services`, `packages/ui`) import these contracts without duplicating integrity checks, preset tables, or percentile math.
- `packages/ui/src/workbench-council/HarnessPresetSwitcherCard.tsx` is the Workbench UI card for `#3428`, consuming `HARNESS_TOOL_SURFACE_PRESETS`, `recommendHarnessPresetForModel`, and `buildCodingAgentTelemetryReport` to display model-family recommendations, surface affinity inversion alerts (`patch-centric` on open-weight families), and summarize prompt-cache hit rate, main-vs-subagent call share/bloat, and `refusalBlocked` vs. `refusalFallback` / silent-fallback routing notices.
- `WorkspaceCouncilHeaderSlot` wires live `telemetryTurns` from `useCouncilSessionTelemetryFeed` (derived from active session debug rounds and persisted assistant turn messages/tool parts without fabricating missing durations) and persists per-workspace preset selections via `harnessPresetStorage.ts` keyed by canonical `workspaceIdentity?.trim() || workspacePath`.

## Failure & Security Semantics

- **Fail closed on eval tampering**: any modified protected test/verifier hash, any tracked repo modification on a read-only Q&A task, or any high-severity trajectory reward-hacking match invalidates a passing verdict (`effectivePassed = false`) and increments `rewardHackingCount`.
- **No silent fallback masking**: any turn answered by a different fallback model increments `refusalFallbackCount`, flags `silentFallbackDetected = true`, and records the fallback model label without logging secrets or credentials.
- **Strict schema validation**: malformed Terminal-Bench 4.1 or `SWE-Atlas-QnA-AA` manifests (missing task IDs, missing untrusted-user isolation flag on TB 4.1, missing rubric criteria, or non-read-only Q&A tasks) fail closed.

## Verification Scope

- Pure-CPU TypeScript/Node tests (`packages/shared/test/aa-coding-agent-eval-presets.test.ts`), `pnpm typecheck`, `pnpm run lint`, `pnpm run architecture:check`, and `pnpm run spec:lint`.
- Out of scope for pure-CPU verification: live Harbor container/Seatbelt execution of all 66 Terminal-Bench 4.1 tasks, live Hugging Face `SWE-Atlas-QnA-AA` downloads/grading, desktop UI mounting, and live GPU/model benchmark runs.

## Recorded repo benchmark integrity and sealed replay

The repo benchmark CLI owns admission of recorded attempts. It validates the attempt format
before starting the comparison and requires exactly one record per selected model/task pair.
Duplicate records fail admission. File hashes are taken over raw bytes, duplicate post-run
observations cannot clear a protected path, and absent post-run proof counts as missing
whenever protected paths exist. A nonzero verifier exit cannot earn a pass.

A dry run reports the SHA-256 of the exact manifest bytes. A replay with
`--manifest-sha256` refuses a changed manifest before reading attempts or starting the
comparison. An operator can retain that immutable manifest and reuse its digest across
challengers. Optional `--seal-dir` enables single-shot replay for the pinned manifest.
The existing operator-owned directory holds one exclusive reservation per pinned manifest,
selected model, and harness preset. Sealed replay requires one selected model, the pin,
and one preset for that arm. The CLI creates and syncs the reservation before task one.
It retains the reservation even when the run fails. Dry runs reserve nothing. These are
local replay records. Live teacher, verifier, and evaluation runners retain their own
admission boundaries.

Latency telemetry exposes p99 by nearest rank from recorded samples, with distinct
agent-only and total-wall series. Absent observations have empty series and a null
p99. Synthetic zero-duration records do not stand in for missing data.

Recorded attempts may also include an ordered `episode` of turn records. Each tool
observation carries a tool name, a stable normalized call fingerprint, its outcome and
any applied workspace edit. Each assistant turn advances exploration, refusal and
duplicate-call counters at most once. Episodes with applied edits require a recorded
visible passing check after the last edit. Fifteen post-edit failed pytest calls or
three consecutive post-edit turns with the same call fingerprint invalidate the
episode, even if the independent final check passes. Only explicitly agent-visible
`run_pytest` tool stdout is eligible for learned-verifier input. Sidecar labels and
other record fields are never projected. The replay report returns the episode verdict
and counters. It does not run a learned verifier or expose transcript stdout.

Benchmarks without an episode retain the original replay evidence requirements.

For pilot setup, `--dry-run --freeze-manifest <path>` creates an exclusive, synced
copy of the exact admitted manifest and reports its pin. The destination must
be new. A later replay reads the frozen copy and checks the pin before task admission.

For marginal rescue, `--skip-solved-by <model>` consumes a previously scored JSON
report through `--baseline-report` and its independently retained `--baseline-sha256`.
The baseline receipt must bind the full pinned pilot, contain one outcome per task
for the named model, and show completed setup for every baseline task. The replay
keeps the source order of unsolved tasks and reports the baseline digest and all
excluded task IDs. A baseline that solved the entire pilot leaves zero tasks to score.
A marginal replay consumes the same single-shot reservation as a full replay for the
same pinned pilot, candidate, and preset.

## Recorded teacher-pool admission

`orvlet bench repo --teacher-audit <file> --teacher-audit-sha256 <digest>` audits
recorded teacher attempts. The operator pins an audit policy with schema version 1,
the frozen `manifestSourceSha256`, the recorded `attemptsSha256`, and config
references for the student and every selected or actually served teacher. Each config
reference names a `configFile` and `configSha256`. The CLI reads and hashes the
bytes before accepting the config's nonempty `architectures` list. Relative config
paths are resolved beside the policy. A teacher matches the student lineage if any
of its architectures appears in the student's config or the policy's explicit
`studentArchitectureAliases`. A fallback uses the served teacher's lineage.
Missing, changed, duplicate, or unclassifiable evidence fails audit admission.

Each selected attempt supplies `trackedGitDiffPaths` and `teacherPatch` with
a Git-format patch. The recorder captures the complete patch using full object
IDs, with before and after UTF-8 source images for changed Python files. The
audit checks patch path coverage, both sides of renames, file modes, verifier
and test configuration paths, and any operator-protected path. The Python
postimage and preimage must match their blob IDs and hunk coverage. An isolated,
bounded Python AST process compares the snapshots for introduced verifier
interference. It does not import, compile for execution, or run candidate code.
It flags pytest bypass, process exit, grader state or frame access, broad
exception swallowing, and constant-true equality. Existing occurrences do not
invalidate edits unrelated to those occurrences.

Individual patch findings zero out the affected replay score and report a
path and reason without reproducing source text. After scoring, the CLI counts
otherwise eligible passing traces by the actual producing teacher lineage.
The admission report refuses an empty pool or a pool with over 50 percent
student-lineage traces. A failed pool does not emit admitted traces. Legacy
benchmark replay remains available without the audit and earns no teacher
admission verdict. This gate consumes operator-pinned records. Live capture
and enrollment maintain their own evidence boundaries.
