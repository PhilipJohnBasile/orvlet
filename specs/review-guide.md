# Review guide

Ledger row 3047. Extends `specs/github-review-inbox.md` and `specs/diff-review.md` (a local review's reading
order). A **review guide** tours one pull request in the order a careful reviewer should read it. A model writes
it from the pull request's diff; Orvlet checks what the model says against the real pull request.

## Where

**Guide…** appears on each open pull request in Git Graph → Pull requests, and next to the current branch's
pull request in the Git pane. It opens the **Review guide** dialog (`review-guide-dialog`): the persisted guide,
**Write guide** / **Rewrite guide**, an optional **Review-guide instructions** box and, when the pull request moved,
a banner naming the stale stops. Local projects only. The review dialog has genuine **Guide** and **Files** tabs for
that pull request. Guide is selected initially; Files reads the current changed-file list on first selection and offers
an explicit reload. Files is read-only here; viewed-mark editing remains in the review inbox. Changing tabs neither
generates a guide nor discards the instructions draft. Guide storage and generation remain with the existing Host
owner. Replies for a closed or replaced workspace/pull-request view cannot overwrite the current view.

## What a guide holds (`ReviewGuide`, `@orvlet/shared/review-guide`)

- a short **summary**;
- **stops** in reading order: file, first and last line, a title and a sentence, and the **excerpt** (the lines as
  they are at the guide's head commit, at most 30);
- **Look closely** calls: only decisions a maintainer must make (compatibility, intent, risk the diff cannot settle);
  each with its line and excerpt;
- **Mechanical changes**, always last: renames, formatting, generated files, lockfiles. A file that has a stop or a
  call is never mechanical;
- every changed file of the pull request: whatever the model left out is appended as a final group **Also changed**,
  so the guide always covers all files (`files` lists them);
- how many **resolved conversations** were left out.

## How it is written (`reviewGuide.ts`, on the Host)

1. The pull request's head, base and diff come from GitHub (`gh pr view`, `gh pr diff`; or the REST API with a saved
   token). The diff is the pull request's own: for a pull request whose base is not the default branch (a **stack
   layer**) it is that layer only, the guide says so, and conversations on files outside it are not carried.
2. Review guides require a local workspace identity. Reject remote targets before reading local Git status.
   A **temporary checkout**: `git worktree add --detach --no-checkout` under the OS temporary folder with
   `core.hooksPath=/dev/null`, then the pull request head is checked out with `gh pr checkout --detach` through
   `checkoutPullRequestHead({ ignoreHooks: true })` using the network-capable user-action environment.
   Repository programs stay disabled and the final override sets `core.hooksPath=/dev/null` even for trusted checkouts.
   **The repository's checkout hooks never run**, trusted or not, and the person's checkout, branch, index and files
   are not touched. The checkout is removed afterwards even when writing fails, unless another task claimed it.
   A busy refusal or an active turn detected at cleanup protects both the worktree and its scratch directory.
3. Open review conversations on the guide's files go into the prompt as data; **resolved conversations are not given
   to the model and are counted as left out.**
4. The model (the project's current model, one request, 6,000 output tokens) answers with JSON. Orvlet drops stops and
   calls whose file is not in the pull request or whose line does not exist, removes duplicates, caps stops at 40 and
   calls at 20, fills excerpts from the temporary checkout and completes the coverage. An answer that is not usable
   writes nothing.
5. The guide is stored in `<data root>/review-guides/v1/` per workspace key, repository and pull request number.
   Showing it again reads the file. One guide is written at a time (a queue); nothing is posted anywhere.

Coverage uses the shared Git patch parser, including Git-quoted paths, octal-escaped UTF-8 names,
leading and trailing filename whitespace, and names containing ` b/`. Path decoding must not trim
valid filename characters. Rename metadata and `+++` paths disambiguate the destination;
deleted files remain covered by their old path. Each file header starts a separate set of new-side line numbers;
an unreadable header refuses generation instead of attaching its hunks to the preceding file.
A provider-reported truncated diff also refuses generation before a temporary checkout or model request.
Neither failure writes a guide or replaces an existing one. Prompt clipping is separate: the complete
diff is parsed for coverage before the prompt is bounded. Existing stored guides remain intact; an
explicit rewrite uses these checks and does not silently regenerate a guide when it is opened.

## Rewrite, instructions, stale

- **Rewrite** writes a new guide; a current guide (same head, same instructions) is otherwise shown as it is.
- **Review-guide instructions** are included in the prompt after the rules; they are remembered per workspace.
- When the pull request's head moves, the stored guide is kept and each stop and call is compared with the new head
  (`git show <head>:<file>` when the commit is in the repository): the ones whose lines changed are marked **stale**; if
  the new head is not available locally, all are marked.

## Several pull requests and per-PR run status

`startReviewGuides({ numbers })` writes guides one after another (at most 10 numbers, duplicates removed); a failure
of one is reported and the rest continue; a number whose guide is current is `kept`. The agent tool is
`app_start_review_guides` (below). `startReviewGuideRuns({ numbers })` queues up to 20 background runs with
same-head join, and `getReviewGuideRun({ number })` returns the active or last failed run state (`running` / `failed`).

In the UI, `ReviewGuideDialog` reads `getReviewGuideRun` for the active PR's Guide tab and in a dedicated **Batch**
tab (reachable from `GitPanePullRequest` and the dialog tabs) where open pull requests can be selected to check
per-PR `getReviewGuideRun` status, start synchronous batch writes (`startReviewGuides`), or start background batch
runs (`startReviewGuideRuns`) with per-PR outcome feedback. `GitPanePullRequest` also surfaces the current
branch PR's active/failed review-guide run badge when present.

## Verification

- `packages/services/test/reviewGuide.row3047.test.ts`: real repository, scripted forge and model.
- `tests/fixtures/review-guide-real-app.row3047.mjs`: Electron, fake `gh`, a `post-checkout` hook that must not run.
