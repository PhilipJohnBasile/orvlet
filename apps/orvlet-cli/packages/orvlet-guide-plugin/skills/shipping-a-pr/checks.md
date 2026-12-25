# Checks and merge state after opening or updating a PR

Two modes. Pick by what the user asked, not by what seems thorough.

## Snapshot (default)

After `gh pr create`, or after pushing to an existing PR, report the checks and merge state once and
stop. Do not poll, sleep or re-run.

    node scripts/pr-status.mjs [--pr <number>]

Report: PR URL, merge state, counts of passing, failing and pending checks, the names of failing and
pending checks, and the `action` line. Say plainly that this is a point-in-time snapshot and that
pending checks may still change. End the turn; offer to watch if the user wants remote completion.

## Wait (only on request)

Use when the user asks you to see it through: "wait for CI", "get it merged", "finish it remotely".

    node scripts/pr-status.mjs --wait [--interval-ms 30000] [--timeout-ms 1800000]

It re-snapshots until no check is pending and the merge state is known, or the timeout is reached
(exit code 2, `timedOut: true`; report that the PR is still unsettled, never as passed).

For every failing check: open its `link` or run `gh run view <id> --log-failed`, decide whether the
branch caused it. Branch-caused: fix on the branch, rerun only the invalidated local checks, push, and
snapshot again. Not branch-caused (flaky, outage, base is already red): say so with the evidence; rerun
the job only if the user asked for reruns. Never skip, disable or weaken a check to get green.

## Merge-state values

Handle every value; an unlisted value is reported verbatim and never counted as ready.

| mergeStateStatus | Meaning | What you do |
| --- | --- | --- |
| CLEAN | Required checks pass, branch current | Report merge-ready. Merge only if the user asked. |
| UNSTABLE | Mergeable, non-required check failing | Report the failure; the user decides. |
| HAS_HOOKS | Mergeable, hooks run on merge | Report merge-ready and mention the hooks. |
| BEHIND | Base moved ahead | Follow `syncing.md`, push, snapshot again. |
| DIRTY | Conflicts with base | Follow `syncing.md`, push, snapshot again. |
| BLOCKED | Required check, review or rule unmet | Name the blocker. Fix failing checks; reviews and rules are the user's. |
| DRAFT | Draft PR | Only the user marks it ready. |
| UNKNOWN | Not computed yet | Snapshot again; in wait mode the script does this. |

Merge readiness is claimed only when the last snapshot is `CLEAN` (or `HAS_HOOKS`/`UNSTABLE` with the
caveat stated) and no check is pending, and always with the snapshot time.
