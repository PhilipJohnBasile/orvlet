# 5×5 Cross-Lab Council

Status: active specification extending `specs/model-council.md` through the same Local Host
`IModelComparisonService` owner.

## Overview

The **5×5 Cross-Lab Council** is a structured, two-wave adversarial decision protocol built on
Model Council 2.0 (`specs/model-council.md`). Instead of a single blind rubric pass, five
specialized seats with non-overlapping mandates execute an independent blind audit (Wave 1),
followed by a Chair fault-line synthesis and numbered motion ballot, followed by full 5×5
peer cross-examination and binding votes inside the **same seat contexts** (Wave 2), concluding
in deterministic tallying and a workspace-scoped persistent **Decision Ledger** (`D-01`, `D-02`, ...).

## Seat Execution & Local-First Runtime Support

Seats may run on any combination of:
- **Cloud provider models** (e.g., Anthropic, OpenAI, Google, OpenRouter, custom cloud endpoints)
- **Local models** (Orvlet Engine, Ollama, LM Studio, MLX, local-network OpenAI-compatible servers)
- **Local Orvlet agent profiles** (`agentProfile` on `IOrvletTaskService.createTask`)
- **Installed external CLI/ACP agents** (`external-agent/<id>`) that enforce Orvlet's `read-only`
  or `text-only` execution role.

### Execution Modes
1. **`read-only-agent` (default for `cross-lab-5x5`)**:
   - Each seat runs as an isolated `mode: "plan"` task created through `IOrvletTaskService.createTask`
     and admitted through the normal `CommandInbox`.
   - Built-in Orvlet agent seats (both cloud and local models) receive an explicit read-only
     `toolAllowlist` (`Read`, `Grep`, `Glob`, `ast_grep`, `CodeMap`, `KnowledgeSearch`,
     `SpecGrep`, `SpecGet`, `SpecSlice`). File mutation tools, shell execution, network tools,
     and cross-task inspection tools are never allowed.
   - External CLI agents (`external-agent/<id>`) are admitted only when installed, enabled,
     unblocked, and enforcing `executionRole: "read-only"`. Agents that cannot enforce read-only
     isolation fail closed with an explicit error and are never silently run with write tools.
   - Wave 2 re-enters the **exact same `seat.taskId`** created in Wave 1 via
     `IOrvletTaskService.sendPrompt`, preserving each seat's inspected workspace evidence,
     prompt-cache state, and a single inspectable Wave 1 + Wave 2 transcript per seat.
2. **`text-only`**:
   - Direct cloud and local models run via `generateWorkspaceText` with zero tools.
   - Wave 2 sends a multi-turn conversation `[system, wave1Prompt, wave1Reply, wave2BallotPrompt]`
     to preserve each seat's Wave-1 position without peeking at other seats' raw transcripts.
   - External CLI agents are admitted only when enforcing `executionRole: "text-only"`.

### Hardware Contention & Fallback Policy
- `cross-lab-5x5` waves schedule seats through `comparisonBatches`: cloud seats run concurrently
  in batch 1, while local models and seats marked `localExecution: true` serialize one per batch so
  Apple Silicon GPU and unified memory never thrash. (Legacy `blind-rubric` councils preserve their
  existing behavior from `specs/model-council.md`.)
- When fewer than five distinct models are configured, `cross-lab-5x5` permits reusing a model
  across seats with **distinct mandates** (`(model, title)` pairs must be unique). Panel
  diversity is surfaced honestly via Kish effective votes (`n_eff`) and `familyDiversityCount`.
- An optional per-seat `fallbackModel` is attempted only if the primary seat fails before
  emitting a Wave-1 answer. The executed `resolvedModel` and `usedFallback` flag are recorded
  transparently on the seat receipt.

## Two-Wave State Machine

A `cross-lab-5x5` turn persists its state under `turn.crossLab5x5` in the same schema-validated
comparison file:

```text
wave1_running
  → fault_line_synthesis
  → awaiting_ballot_approval   (when autoAdvanceWave2 === false; user may edit motions M1..Mk)
  → wave2_running
  → tallying
  → ratified | deadlocked
  (or cancelled | error at any interrupt/failure boundary)
```

1. **Wave 1 — Parallel Independent Blind Review**:
   - Each seat receives only the submitted brief, its own `title` and `mandate`, and strict
     anonymization rules. Sibling answers and sibling `taskId`s are never shared.
   - Failed seats can be retried individually (`retryCrossLabSeat`) without re-running healthy seats.
2. **Fault-Line Synthesis & Motion Ballot**:
   - Deterministic `CouncilTrajectorySummary` records are extracted from Wave-1 outputs.
   - The Chair receives anonymized `Seat 1 (<title>)` .. `Seat N (<title>)` Wave-1 outputs
     (never provider/model identifiers) and drafts `consensusPoints`, `faultLines`, and numbered
     motions (`M1`, `M2`, ...) carrying explicit `acceptanceGates`, `killSwitches`, and
     `votingRule` (`majority` | `supermajority` | `unanimous`).
   - Interactive desktop UI defaults `autoAdvanceWave2: false` so the user can review, add,
     edit, or remove motions before approving Wave 2 (`approveCrossLabBallot`). `ConveneCouncil`
     tool invocations default `autoAdvanceWave2: true`.
3. **Wave 2 — 5×5 Cross-Examination & Binding Votes**:
   - Each completed Wave-1 seat receives anonymized summaries of its peers plus the finalized
     numbered motions (`M1..Mk`) inside its own Wave-1 context and returns a strict JSON ballot:
     - `peerCrossExam`: one entry per peer (`concede` | `rebut` | `amend` | `agree`, `claimRef`, `response`)
     - `votes`: one binding vote per motion (`YES` | `NO` | `AMEND`, optional `amendmentText`,
       optional `killSwitchAddition`, `rationale`, `confidence`)
   - Malformed JSON triggers at most one deterministic schema-repair retry; persistent schema
     failure fails closed as `invalid_ballot` rather than guessing votes.
4. **Deterministic Tally, Council 2.0 Diagnostics & Final Action Plan**:
   - Motion outcomes (`ratified`, `ratified_with_amendments`, `rejected`, `deadlocked`) are
     computed strictly in deterministic TypeScript from valid voting ballots and the configured
     `quorum` — never by LLM arithmetic.
   - Kish effective votes (`n_eff`), `familyDiversityCount`, and the calibrated advisory
     `Minority Sentinel` (`advisoryOnly: true`) are computed over the completed seats.
   - The Chair synthesizes the concise `actionPlan` constrained by the deterministic motion tallies,
     accepted amendments, acceptance gates, and kill-switches.

## Persistent Workspace Decision Ledger

- Authoritative storage lives per local workspace key (`workspaceIdentity?.trim() || workspacePath`)
  under `~/.orvlet/v2/decision-ledgers/<sha256(workspaceKey)>/ledger.json`, written exclusively by
  the window Local Host through serialized queues, `withFileLock`, and atomic rename (`0o600`).
  Only a missing ledger file (`ENOENT`) initializes an empty sequence-`1` ledger; malformed JSON,
  schema mismatch, workspace-key mismatch, or read errors fail closed without overwriting existing
  decision history. Legacy flat `<sha256(workspaceKey).slice(0,32)>.json` files are read on
  `ENOENT` of the canonical path and migrated atomically on the next write.
- Running a council never mutates the user's Git working tree automatically.
- Ratifying a settled 5×5 turn (`ratifyCrossLabDecision`) is serialized per comparison and
  idempotent on `(councilSessionId, turnId)` inside the locked ledger critical section: it
  allocates the next monotonic decision identifier (`D-01`, `D-02`, ...) at most once per turn,
  returns the existing entry on concurrent requests or retries after an interrupted stamp, records
  the roster (including clickable `taskId` transcript links), motion tallies, accepted amendments,
  acceptance gates, kill-switches, Kish `n_eff`, and Minority Sentinel status, and stamps
  `decisionId` back onto the council turn.
- Decisions support lifecycle superseding (`superseded` with `supersededByDecisionId`),
  explicit Markdown file export (`DECISION_LEDGER.md` via `IPlatformService.saveFile`, falling back
  to clipboard when `saveFile` is unavailable), and one-click file/clipboard export to a valid
  Wave 5B Pre-Registered Claim Capsule (`packages/shared/src/claim-capsule.ts`).

## Ownership, Boundaries & Invariants

- Main owns zero council or Decision Ledger state.
- Remote workspaces refuse local council runs (`CONVENE_COUNCIL_REMOTE_MESSAGE`).
- Workspace keys never merge distinct remote and local workspaces on matching filesystem paths.
- Model/seat outputs returned through `ConveneCouncil` remain wrapped as untrusted text.
- **Send action plan to chat** pre-fills the composer without auto-sending.

## Verification

- `tests/cross-lab-5x5-council-contracts.test.ts`: schemas, presets, auto-diversification across
  cloud/local/external agents, anonymization invariants, ballot parser, deterministic motion
  tallying across all voting rules and quorum boundaries, Markdown and Claim Capsule exports.
- `tests/cross-lab-5x5-council-host.test.ts`: Local Host two-wave orchestration with scripted
  generator + mock `IOrvletTaskService`, strict read-only tool allowlist enforcement, external
  agent fail-closed enforcement, local-model & local-agent serialization via `comparisonBatches`,
  Wave-1→Wave-2 `taskId` continuity, per-seat fallback & single-seat retry, schema-repair retry,
  atomic `D-NN` ledger locking, superseding, and cancellation.
- `packages/ui/test/crossLab5x5Council.test.tsx`: Council setup 5×5 mode, presets, diversity
  preview, Wave stepper, editable motion ballot, vote tally cards, 5×5 cross-exam matrix cell
  inspection, seat transcript inspection, and Decision Ledger tab filtering/export.
- `tests/convene-council-host.test.ts` and `packages/ui/test/conveneCouncilChat.test.tsx`:
  `/council --preset 5x5-*` parsing and `ConveneCouncil` `cross-lab-5x5` protocol support.
