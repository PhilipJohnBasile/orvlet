# Per-comment verdicts and replies for pull request review comments

Ledger row 2162 (ThinkRail gap audit). After the agent has addressed a pull request's review comments, each
comment gets a recorded verdict (**Apply**, **Push back**, **Clarify**) and a reply, and every reply is shown
to the user in one dialog before anything is posted.

## Flow (Review pane, Pull request section, open pull requests with review comments)
1. **Send to task** puts the comments in the task's composer; **Ask agent for verdicts** adds a request that asks
   the agent to end its answer with one line per comment: `#<comment id> apply|push back|clarify: <reply>`.
2. The user pastes the agent's answer and presses **Read verdicts**. `parseAgentVerdicts`
   (`packages/ui/src/git-action-menu/reviewVerdicts.ts`) fills each comment's verdict and reply; unknown ids and
   other lines are ignored. Verdict and reply stay editable per comment.
3. **Review N replies…** is enabled only when every unposted comment has a verdict and a non-empty reply
   (`repliesReadyToPost`). The dialog lists each reply with its file, line and verdict. Nothing is posted yet.
4. **Post replies** posts each reply into its own thread with `replyToReviewComment`
   (`gh api --method=POST repos/<o>/<r>/pulls/<n>/comments/<id>/replies --input -`, or the REST route with a saved
   token), one transport per call and no second POST after a failure. A posted entry is marked **Posted** with its
   time and is never posted again; a failed comment stops the loop and shows its error.
5. The per-pull-request record (verdicts, replies, posted times) lives in the browser storage of the window
   (`orvlet.review-verdicts:<project>:<number>`, project = `workspaceIdentity?.trim() || workspacePath`); blocked
   storage keeps it only while the pane is open.

## Limits
A reply is 1 to the GitHub review body limit characters. The agent never posts: only the user's confirmation does.

## Executed
- `packages/ui/test/reviewVerdicts.row2162.test.ts`: 4 tests (parser, completeness, record).
- `packages/services/test/githubReplyToReviewComment.row2162.test.ts`: the reply request path and body, rejection of an
  empty reply, and a failure posting once.
- Real run: `tests/fixtures/real-forge-review-verdicts.row2162.mjs` (source Electron app, scripted loopback model,
  real signed-in `gh`, private scratch repo): three real inline review comments on a PR the run opened; verdicts read,
  all three replies shown before posting, nothing posted before the confirmation, one reply posted in each real
  thread. Receipt: `docs/parity-workstreams/receipts/p9-forge-20261030/row2162/`.

## Not run
A real model producing the verdict lines (the answer is scripted); replies through the REST token route against GitHub.
