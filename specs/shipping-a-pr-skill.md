# Bundled shipping-a-pr skill (row 2053)

## Goal

An opt-in bundled skill, `shipping-a-pr` (`orvlet-guide:shipping-a-pr`), tells the agent how to prepare
finished work for a pull request: committed and clean tree, rebase on a freshly fetched base, throwaway
files removed, verification evidence reused when still valid, a full self-review of the diff, and exact
commands and results in the PR body. Adapted under Apache-2.0 from JetBrains ThinkRail
(`third-party/copied-components.json`, "JetBrains ThinkRail shipping-a-pr skill").

## Boundaries

- Files: `apps/orvlet-cli/packages/orvlet-guide-plugin/skills/shipping-a-pr/SKILL.md`, listed in
  `OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS` and `officialSeaPlugins`.
- Opt-in: loaded when the user asks to open or ship a pull request; no automatic system-prompt rule.
- It never replaces tool approvals: push and `gh pr create` need the user's request or approval.
- The body draft lives outside the repository; no `.thinkrail` paths remain.
- The creation phase is adapted from ThinkRail. The checks, syncing and screenshot phases below are
  written by Orvlet (rows 2212, 2230, 2221); review-comment handling is not taken.

## Verification

`tests/shipping-a-pr-skill-row2053.test.ts`: the skill is discovered without diagnostics, carries the
JetBrains notice and modification line, names all five gates, keeps no `.thinkrail` path, and is listed
for seeding and the single-file build.

## Checks and merge state (row 2212)

Product rule: after opening or updating a pull request the skill reports the checks and merge state
once, without polling (snapshot). Only when the user asks for remote completion does it watch the
checks, fix branch-caused failures and verify merge readiness. Every `mergeStateStatus` value
(CLEAN, UNSTABLE, HAS_HOOKS, BEHIND, DIRTY, BLOCKED, DRAFT, UNKNOWN) has a defined action; an unknown
value is never reported as ready.

State ownership: GitHub owns checks and merge state; `skills/shipping-a-pr/scripts/pr-status.mjs` only
reads it through `gh` and stores nothing. `checks.md` holds the procedure. Wait mode is bounded by a
timeout and reports a timeout as unsettled, never as passed.

Acceptance scenario: after a push, the default run makes exactly one `gh pr view` and one
`gh pr checks` call and returns `mode: "snapshot"`. With `--wait`, a pending-then-failing-then-passing
sequence is polled until settled; a never-settling PR times out with exit code 2. Each merge-state
value maps to its documented action.

## Syncing a behind or conflicted PR (row 2230)

Product rule: when the PR is behind or conflicted the skill fetches and rebases (or merges, to match a
branch whose history already has merge commits), reads both sides of each conflict, decides which
earlier verification the new tree invalidates instead of rerunning everything, and pushes with
`--force-with-lease` only when the tree is clean.

State ownership: git owns the branch, the base and the in-progress operation. The agent owns the
verification evidence list (command plus declared input paths). `scripts/pr-sync.mjs` keeps only the
pre-sync head and mode in the repository's git directory (`orvlet-pr-sync.json`), never in the tree.
A check with no declared inputs is invalidated. The lease names the remote sha the branch last tracked before the sync fetch, so work pushed by someone else in between is never overwritten; a
rejected lease is never retried with force.

Acceptance scenario (local bare remote): a branch behind main rebases and a rebased push succeeds
with a lease; a remote that moved after the fetch rejects the push; a dirty tree refuses; a conflicting
edit stops with both sides listed and no push; after resolving, `--finish` reports which evidence
entries are invalidated and which stay valid; a merge-history branch is merged and pushed plainly.

## Screenshots through a review-only assets ref (row 2221)

Product rule: for a UI-visible change the skill captures before and after screenshots of the same
scenario, pushes them to an orphan assets ref (`review-assets`) and edits the existing pull request
body to reference commit-pinned image URLs, without rebuilding the body.

State ownership: the remote `review-assets` branch owns the images; it has no history shared with the
code, only grows by fast-forward and is never merged. The PR branch, working tree and index are never
touched, so the images never appear in the PR diff. GitHub owns the PR body; the script rewrites only
its own `orvlet-review-assets:<scenario>:start/end` block and leaves every other byte unchanged.
URLs are `https://github.com/<owner>/<repo>/blob/<commit>/<path>?raw=true`, never a branch name.

Acceptance scenario (local bare remote, fake `gh`): the first run creates a parentless commit on
`review-assets` holding `pr-<n>/<scenario>/before|after`; HEAD, index and tree are unchanged; the body
keeps its prior text and gains the block with pinned URLs; a second run for the same scenario replaces
only that block and a new scenario appends a block while the first commit stays reachable; a
repeat with identical images adds no commit and does not edit the body; a missing or non-image file fails before anything is pushed.

Real-forge run (2026-10-30, rows 2212, 2230, 2221): `docs/parity-workstreams/receipts/p9-forge-20261030/scripts/real-forge.mjs` ran the three bundled scripts against the owner-approved private scratch repository on `orvlet-scratch/<row>-20261030*` branches only (PRs closed and branches deleted afterwards). Executed: `pr-status.mjs` snapshot (1 poll) and `--wait` (3 polls, pending to success) with the real `gh` JSON fields; `pr-sync.mjs` on PRs GitHub reported BEHIND and DIRTY (lease push accepted, both returned to CLEAN); `pr-assets.mjs` on a private repo (parentless ref, body block patched, commit-pinned images rendered for the signed-in reviewer). Not run: model adherence to `checks.md`, `syncing.md` and `screenshots.md`; CI was commit statuses, not Actions.
