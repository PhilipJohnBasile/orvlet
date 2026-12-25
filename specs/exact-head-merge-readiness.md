# Fail-closed exact-head merge readiness (row 1697)

Status: specified and implemented (2026-10-21; inspired by an earlier exact-head
merge gate by the same author).

## Goal

A branch or pull request merge is allowed only when the reviewed and tested commit is **exactly**
the current branch head (`headSha`), all paginated check/review/comment evidence is complete, and no
open blocker or review request remains. Any later commit, rebase, missing check, failed/pending
check, incomplete pagination, or unknown state refuses the merge fail-closed with a structured
reason code and plain-English explanation.

## Contract (`@orvlet/shared`)

`packages/shared/src/exact-head-merge-readiness.ts` exports:

- `ExactHeadMergeRefusalReason`:
  - `"unknown-head-sha"` — the current branch or PR head SHA is missing or not a 40–64 hex commit SHA.
  - `"unreviewed-head"` — no reviewed commit SHA is recorded when review verification is required.
  - `"head-drifted-from-review"` — the branch head moved or was rebased after `reviewedHeadSha`.
  - `"untested-head"` — no tested commit SHA or check suite is recorded for the current head.
  - `"head-drifted-from-tested"` — the tested commit SHA does not match the current `headSha`.
  - `"incomplete-paginated-evidence"` — checks, reviews or review comments were truncated or did not
    finish pagination (`checksComplete === false`, `reviewsComplete === false`, or
    `commentsComplete === false`).
  - `"pr-not-open"` — pull request state is not `"open"` or is a draft (`isDraft === true`).
  - `"merge-conflict"` — `mergeable !== "MERGEABLE"` or `mergeStateStatus` indicates conflicts,
    blocked hooks, behind base or unknown mergeability.
  - `"checks-failing"` — at least one check on `headSha` failed.
  - `"checks-pending"` — at least one check on `headSha` is still pending or queued, or zero checks
    passed.
  - `"changes-requested"` — `reviewDecision === "CHANGES_REQUESTED"`.
  - `"review-required"` — `reviewDecision === "REVIEW_REQUIRED"` or open `requestedReviewersCount > 0`.
  - `"open-blockers"` — unresolved review comments or explicit blocker items remain open.
- `evaluateExactHeadMergeReadiness(input: ExactHeadMergeReadinessInput): ExactHeadMergeReadinessReport`:
  pure, deterministic evaluator returning `{ ready: boolean, headSha: string | null, reviewedHeadSha: string | null, testedHeadSha: string | null, reasons: ExactHeadMergeRefusalReason[], message: string }`.

## Integration in Pull Request Watch and CLI

1. **Pull Request Watch (`packages/services/src/pull-request-watch/pullRequestWatchService.ts`)**:
   - Before `confirmMerge({ watchId, headSha })` invokes `github.mergePullRequest`, the Host
     re-queries `github.getPullRequestDetails` and `github.getChecks` to verify that the remote PR's
     live `headRefOid` still equals the confirmed/reviewed `headSha` and passes
     `evaluateExactHeadMergeReadiness` on that exact commit. If a new commit or rebase landed, or
     checks on the exact head are not green, the merge is refused before calling `gh pr merge`.
2. **CLI (`orvlet git merge-readiness`)**:
   - Evaluates a JSON readiness input or local Git repository (`HEAD` vs `--reviewed-head <sha>` and
     `--tested-head <sha>`) and exits `0` when ready or `2` (refused) with the exact refusal reasons.

## Verification

- `tests/exact-head-merge-readiness-row1697.test.ts`: unit and service/CLI tests covering exact-head
  match, later commit after review, rebase drift, untested head, failing/pending checks, incomplete
  pagination, draft/conflict/review blockers, and `pullRequestWatchService.confirmMerge` refusing a
  drifted remote head before `mergePullRequest` is called.
