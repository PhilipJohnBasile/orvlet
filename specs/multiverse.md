# Multiverse: snapshot, parallel work and reconciliation

Status: proposed product feature; current local coordinator experiment only. Snapshot verification does not establish a shipped app feature.

## Behavior and ownership

A user can deliberately create a named project baseline with exact source identity, worktree and index state, ledger/ticket identities and recoverable evidence. The interface must describe what is copied and what external symlink targets, credentials or runtime dependencies remain outside the snapshot. The coordinator assigns one integration owner; local workspace work belongs to its Local Host, while Main owns native windows and processes. A baseline must not be mutated by worker execution.

Independent workers operate in isolated branches or worktrees against the baseline with explicit ticket and file ownership. They preserve user-selected model/provider settings and tool approval boundaries. Ticket disjointness is insufficient when source files overlap. Each candidate exposes its baseline identity, changed files, actual checks and unmet criteria. The user can inspect changes before conflict-aware reconciliation into the integration branch. Preserve the pre-existing index and unrelated work; never use destructive resets or blind staging.

The integration owner and acceptance workers own execution, diagnosis and bounded repairs within standing grants. The coordinator reconciles their evidence and the ledger without operating every fixture. Runtime workers use an immutable qualified build, isolated profiles and exact process ownership. Native focus, clipboard, model and other genuinely shared resources retain exclusive scheduling; a hidden background lane may run concurrently only after its actual resources and source holds are reviewed. Delegation changes operational ownership, not tool permissions or acceptance criteria.

Cancellation, restart and failure retain every baseline, candidate and adverse receipt. Partial results cannot replace the baseline or be silently called accepted. A verified recovery path restores exact source and index state without resetting profiles, credentials, projects or settings. Network, publishing, deletion, memory and security authority remain governed by the user's existing permissions.

## Evidence reuse and combined validation

Multiverse includes comparison with completed work and preserved past evidence, followed by validation of the integrated result. Each comparison retains the original criterion, exact receipt path and hash, execution outcome, source and dependency inputs, artifact identity, model/tokenizer revision, relevant configuration and hardware identity. Reuse requires equality of the inputs relevant to that criterion, or an explicit bounded review of every changed input. Missing input identity leaves reuse pending. Unchanged code alone is not a runtime result, and an old binary result must remain attributed to that binary.

Preserve failed, cancelled, missing and pending evidence alongside successful receipts. A later pass does not erase an earlier adverse outcome. Distinguish recorded historical assertions from independently located receipts. When an old source gap is already repaired, review the existing implementation and remaining gate instead of implementing it again.

Root groups compatible remaining checks against one admitted integrated build when source, artifacts, dependencies, hardware, ownership and resource bounds permit it. Each observation remains linked to the original criteria it actually exercises; shared setup or a combined run does not imply every ticket passed. Incompatible networking, memory, profile, process or model scopes require separate admission. Preserve the user's settings, approvals and resource limits. Full original acceptance, including actual user journeys and required recovery, must pass before any Have promotion.

## Acceptance gates

- Actual user-visible snapshot creation and scope readback, with exact HEAD and dirty/index preservation.
- Independent file contents, permissions and symlink-target verification, plus successful recovery of source and index.
- Isolated concurrent ticket work with stale-baseline rejection, exact file ownership and unchanged tool permissions.
- Reviewable baseline/candidate/current comparisons and explicit overlap/conflict reconciliation.
- Failure, cancellation and restart recovery that preserves all candidates and user data.
- Combined source checks and complete actual feature/runtime criteria before any ledger Have promotion.

## Current experiment

The October 4 baseline at `2699abee4` passes complete repository-content verification. All 280 unresolved canonical tickets are indexed and assigned in private groups; their three private coverage inventories reconcile exactly once. The first two independent candidates match the verified baseline and current source, are integrated as coherent commits and pass 14 focused tests plus required workspace source checks. The integrated V30 product build is accepted with positive process closure. Static directory-package identity and signature checks pass. The actual packaged mixed JSONL editing slice and three native embedding boundary cases pass; full feature acceptance and recovery remain separate open gates. Past-evidence maps reconcile all 280 original ticket IDs exactly once; this is coverage, not 280 accepted features. The existing desktop has no Multiverse interface from this experiment.
