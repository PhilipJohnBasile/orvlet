# GitHub and CI evidence ingestion (row 2964)

Source: an earlier project's `github_ingest.py` (MIT, owner-authored); code is Orvlet's (NOTICE.md).

`@orvlet/shared/github-evidence` (`ingestPullRequest`) is pure over `GraphMemory`: it turns the payloads of one pull
request read into **verified** evidence (writer `system`) bound to the **exact head revision**, and records an ingestion
receipt (`specs/revision-readiness.md`) that says whether every list was read completely.

- **What is written.** The repository, the pull request (head sha, state, draft, refs), each issue comment and review
  (`ReviewThread`, verified as source objects: GitHub vouches that they exist and who wrote them, not that what they say is
  true), each workflow run for the head (`WorkflowRun`) with its jobs (`WorkflowJob`), requested reviewers (`AWAITING`).
- **Revision binding.** Only a completed, successful run whose `head_sha` is the pull request's head becomes
  `VALIDATED_BY`. A run of an older head stays attached as stale evidence. A failed run of the head is a `Failure` that blocks;
  a run still going is an `AWAITING` wait. A review asking for changes at the head blocks; one for an older commit does not.
  Re-ingesting after a push clears the old `BLOCKED_BY`, `AWAITING`, `VALIDATED_BY` and receipt edges first.
- **Completeness.** The receipt is complete only when comments, reviews, runs and every run's jobs were all read without
  being cut. A cut list (page limit, more than 20 runs, jobs not read) makes it incomplete, so `readinessReport` stays closed.

## Fetching (`scripts/brain-mcp/github-fetch.ts`)
`fetchPullRequest(repository, number)` reads through the `gh` CLI (the user's own login; `ORVLET_GH_BIN` overrides the binary
for tests): `gh api --method GET` only, a strict path allow-pattern, no shell, 100 per page, at most 5 pages per list, jobs for
the first 20 runs. No credential is read, stored or logged by Orvlet.

## In the `brain` MCP server
`brain_ingest_pr {repository, number}` is the only tool that reaches the network, and only when called; it asks for approval
like any MCP tool. With it a pull request really can become ready: `brain_readiness` says READY for the head revision after a
complete read of a green head, and NOT READY for any other revision. Tests: `tests/github-evidence.row2964.test.ts` (including
truncation, stale runs, failed and unfinished runs, changes requested); real app run:
`tests/fixtures/brain-mcp-real-app.row2971.mjs` reads two real public pull requests of cli/cli, read-only: #14840 (green, no pending review: READY for its head, NOT READY for any other revision) and #14879 (green but a reviewer is still requested: NOT READY).
