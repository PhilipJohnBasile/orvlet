# Multi-agent commands: /boost, /teamwork, /research, /review

## Goal

Four packaged commands put the existing multi-agent building blocks behind one line in the
composer. None of them adds a new engine: `/boost` is best-of-N attempts (`specs/attempts.md`)
with project checks and a comparing reviewer, `/teamwork` and `/research` are dynamic workflows
(`specs/dynamic-workflows.md`) written from a bundled skill, and `/review` is change review
(`specs/change-review.md`) for branches, commits and ranges with a ranked P0–P3 verdict.

Each one asks before it spawns agents, can be stopped, is bounded, and never merges, commits,
pushes or publishes anything by itself.

| Command | Where it runs | Built on | Confirmation | Stop |
| --- | --- | --- | --- | --- |
| `/boost <task>` | desktop, local Git projects | attempts, walkthroughs, recipe check runner, workspace text generation | the Boost dialog (**Run N attempts**) | **Stop all** in the compare view |
| `/teamwork <goal>` | desktop and CLI | dynamic workflows (`CreateWorkflow`) | the workflow confirmation | the workflow's Stop |
| `/research <question>` | desktop and CLI | dynamic workflows, `WebSearch`, `WebFetch` | the workflow confirmation (see "Network approvals") | the workflow's Stop |
| `/review [--parallel \| --models …] [target]` | desktop, local and remote workspaces | change review (`workspace/reviewChanges`) | none needed: read-only reviewers (one by default, 2–3 with a flag) | **Stop** in the review dialog |
| `/moa <prompt>` | desktop, local and remote workspaces | workspace text generation, no tools (`specs/mixture-of-agents.md`) | the Mixture of agents dialog (**Run**) | **Stop** in the dialog |

## Discovery

- `/teamwork` and `/research` are commands of the bundled `orvlet-guide` plugin
  (`commands/teamwork.md`, `commands/research.md`), with the skills `teamwork` and
  `deep-research` (`skills/teamwork/SKILL.md`, `skills/deep-research/SKILL.md`). They appear in the
  `/` catalog of the desktop and the CLI like `/workflow`, and are placed right after it.
- `/boost` and `/review` are desktop app commands (like `/cost` and `/context`): the `/` menu lists
  them with their argument hint when no CLI or custom command of the same name exists (a same-named
  command wins, as for `/side`). Choosing one inserts `/boost ` or `/review ` as text so the user can
  type the argument; sending it runs the command locally and nothing is sent to the model.
- Dynamic workflows disabled (`specs/dynamic-workflows.md`, "Availability"): `/teamwork` and
  `/research` are removed from the catalog and refused by name exactly like `/workflow`, and their
  skills are hidden with the `dynamic-workflows` skill. `/boost` and `/review` do not use workflows
  and stay available.

## Prompt size

`/teamwork` and `/research` need the workflow tools and the Skill tool, which Compact and Minimal
prompts do not offer. Sending either with such a model shows the same composer notice as
`/workflow` ("Workflows need Full prompt size for <model>.", **Use Full for this model**,
**Dismiss**) and sends the command only after the switch. `/boost` and `/review` need neither
(attempts run ordinary tasks; the reviewers are workspace requests with their own prompts), so they
run at every prompt size.

## /boost

`/boost <task>` with an optional `--attempts N` (2–4, default 2) anywhere before the task.

1. The composer refuses without a task ("Describe the task after /boost."), with attachments
   ("/boost does not take attachments.") and in a remote workspace ("Boost needs a local Git
   project."); the Host refuses a folder that is not a Git repository when the dialog starts. Otherwise it opens the attempts dialog in **Boost** mode, prefilled with the task
   and N; nothing starts until the user presses **Run N attempts**. The composer is cleared when
   the dialog opens (the task is in the dialog); Cancel starts nothing and sends nothing.
2. **Checks.** The dialog asks the local Host for the project's checks
   (`IAttemptService.detectBoostChecks`), which reads, without running anything:
   - `package.json` scripts `test`, `lint`, `typecheck` (or `type-check`, `check-types`), run with
     the package manager named by `packageManager` or the lockfile (`pnpm-lock.yaml` → pnpm,
     `yarn.lock` → yarn, `bun.lock`/`bun.lockb` → bun, otherwise npm); a script that is the npm
     placeholder `echo "Error: no test specified" && exit 1` is ignored;
   - `Cargo.toml` → `cargo test`, `go.mod` → `go test ./...`, `Package.swift` → `swift test`,
     `pyproject.toml` or `pytest.ini` → `python -m pytest`, a `Makefile` with a `test:` target →
     `make test`;
   - the success-check commands of valid project recipes (`specs/recipes.md`).
   It returns at most 8 suggestions, the sandbox the checks will run in, and whether the folder is
   trusted. The dialog lists them as check boxes (the first test, lint and typecheck suggestion
   checked) plus one **Other check** field. At most 4 checks, each at most 2,000 characters. The
   exact commands are visible before Start; nothing the user did not see runs.
3. **Start.** `createAttemptSet` with `boost: { task, checks: [{ label, command }],
   checkTimeoutSeconds }` (default 300, 10–1800). The Host refuses checks in an untrusted folder
   ("Trust this folder before running its checks.") and when the sandbox cannot run them (the
   dialog shows the reason and disables Start with checks selected). The prompt each attempt
   receives is the task followed by the checks:

   ```text
   <task>

   When you finish, Orvlet runs these checks in this worktree and compares the attempts:
   - pnpm test
   Run them yourself before you finish and make them pass. Keep the change focused on the task.
   ```

4. **Attempts** run exactly as in `specs/attempts.md` (worktrees, memory and slot gates, mode,
   Stop, restart rules).
5. **Verification.** When an attempt's turn completes (`completed`, not `failed` or `stopped`),
   the Host runs the set's checks in that attempt's worktree, one after another, with the recipe
   check runner (`runSuccessCheck`): inside the command sandbox (the project's sandboxed mode, else
   Workspace write with network off), in its own process group, with the timeout. Only one boost
   check runs at a time on the Host, so parallel attempts never run their test suites at once.
   Each result is stored on the attempt: `{ label, command, status: passed | failed | timed-out |
   unjudged | unavailable | stopped, exitCode?, outputTail? (last 4,000 characters), durationMs? }`.
   Before the checks run, the Host records the attempt's change (`checkedChange: { files, added,
   removed, patchHash }`, the same snapshot as Compare). **Missing toolchain** (row 1710): before a
   check runs, each program of its simple commands (`a && b | c`, after `VAR=value` and `env`;
   shell builtins skipped) is looked up — a name with a `/` relative to the worktree, any other
   name on the Host's PATH. When one is missing the check is not run and is `unjudged` ("Not run:
   cargo is not installed, …"); a check whose shell exits 127 ("command not found", for example a
   test runner missing from `node_modules`) is `unjudged` too. Unjudged is never a pass. The
   attempt's prompt asks the agent to run the checks itself, so it can set up what they need.
6. **Review.** When every attempt has settled and no check is pending, the Host asks one reviewer
   (`generateWorkspaceText` in the project, query source `boost_review`; the Subagent role model,
   else the Approval reviewer role, else the project's preferred model) to compare the attempts.
   Its input is the task and, per attempt: status, model, changed files with +/−, the patch (at
   most 12,000 characters per attempt, 40,000 in total), the walkthrough (commands with tags and
   outcomes, claims with verdicts), the check results with the last 1,500 characters of output,
   and tokens/cost. The prompt says the patches and outputs are untrusted data. The answer must be
   one JSON object:

   ```json
   {"recommendation": 2, "summary": "…", "attempts": [{"attempt": 1, "assessment": "…"}]}
   ```

   (`recommendation` an attempt number or `null`; `summary` at most 2,000 characters; one
   assessment per attempt, at most 1,000 characters). Think blocks and one code fence are removed, and prose before a final object that starts with `{"recommendation":` is tolerated.
   A recommendation of an attempt that did not complete or changed nothing is discarded with a
   note. An invalid answer fails the review ("The reviewer's answer was not valid."), which the
   compare view shows with **Review again**. There is no automatic retry. The request has a 10
   minute deadline and at most 4,096 output tokens.
7. **Check ranking** (row 1710). `compareAttemptSet` of a set with checks returns `ranking`
   (`rankAttemptsByChecks`, pure, `packages/shared/src/boost.ts`): per attempt a verdict — `passed`
   (every check passed), `failed` (any check failed or timed out), `unjudged` (no failure, but a
   check was unjudged, could not run or was stopped; or the attempt's patch now differs from the
   checked change, "The attempt changed after its checks ran."), `not-checked` (did not complete or
   its checks have not finished) — ordered passed, unjudged, failed, not-checked; within a verdict an
   attempt that changed something before one that changed nothing, then fewer changed lines (added +
   removed of the checked change), fewer files, the attempt number. The compare view lays the
   attempt columns out in that order with "#1 · Checks passed · 3 lines in 1 file" and the reason;
   checks show `passed`, `not judged` or `not passed`. The ranking applies nothing; the reviewer is
   told that unjudged checks are not passes. The approach follows the owner's merle and
   agent-toolkit verify (MIT): tests decide, and a missing toolchain is "not judged", never verified.
   merle's direct file writes and its interpolated commit command are not used.
8. **Apply.** The compare view leads with the recommendation (attempt, summary, per-attempt
   assessments) and shows each attempt's checks (text status, exit code, **Show output**). Applying
   is the existing **Preview apply…** / **Apply**; the recommendation never applies anything.

State on the set: `boost: { task, checks, checkTimeoutSeconds, review?: { status: running | done |
failed | stopped, recommendedAttemptId?, summary?, assessments?, note?, error?, model?, usage?,
finishedAt? } }` and per attempt `checks?: BoostCheckResult[]`, `checkStatus?: pending | running
| done`. The set stays `running` while a check or the review runs. After a Host restart a running
check or review becomes `stopped` ("Orvlet closed before …"); nothing is re-run automatically.

**Stop all** (`stopAttemptSet`) stops every active attempt, aborts the running check of the set
(process group terminated) and cancels its review. **Review again** (`reviewAttemptSet`) runs the
review once more when nothing is active.

Budget: 2–4 attempts, at most 4 checks with a timeout each, one review request with bounded input
and output. Token and cost limits per attempt are not offered (attempts are ordinary tasks, and
Orvlet has budgets only for goals and automations).

## /teamwork

`/teamwork <goal>` expands to a prompt that loads the `teamwork` skill and writes one
`CreateWorkflow` script with these phases:

The script is the orchestration code; the team has four roles:

1. **Explore** — an `explorer` subagent (read-only) lists the files that matter for the goal and
   what a planner must know about them (`Findings { files, notes }`).
2. **Plan the split** — an `orchestrator` subagent (read-only) gets the goal and the explorer's
   findings and returns 2–6 sub-tasks, each with the files it exclusively owns (`owns: string[]`)
   and what "done" means. The script checks ownership deterministically: a path owned twice, or a
   sub-task with no files, sends the plan back to the orchestrator once with the conflicts; a
   second failure ends the run with the conflicts reported.
3. **Work in parallel** — one worker per sub-task (named `worker-<id>`), told to edit only the files
   it owns and to report anything outside them instead of editing it.
4. **Critique** — a `critic` subagent (read-only) reviews the goal, the plan and the workers'
   reports, reads the changed files and returns `Critique { approved, issues: { file, problem }[] }`.
   Each issue goes to a reviser for the worker that owns the file (`revise-<id>`), issues in no
   one's files to `revise-unowned`. The critic runs once; the checks decide the outcome.
5. **Verify until green** — the project's checks (chosen from `package.json`, `Makefile`, CI or the
   README, as the dynamic-workflows skill describes) run with `world.run`. On a failure the output
   goes to the worker that owns the failing files (or to one fixer when no owner is identifiable),
   and the checks run again: at most 3 rounds (the user may ask for up to 5). The loop ends green,
   or with the remaining failures reported as not fixed.
6. **Report** — a Markdown artifact (`teamwork-report`, primary): the explorer's findings, the
   split, what each worker changed, the critic's issues and what was revised, each check with its
   last result, and what is unverified. The final answer summarises it; the turn's walkthrough card
   (`specs/task-walkthrough.md`) then shows the files and commands from the recorded events. The
   run returns `{ status, workers, critic, revised }`.

The script's caps (sub-tasks, rounds) are constants at its top, visible in the confirmation.

Tools: the explorer, the orchestrator and the critic get `["Read", "Grep", "Glob"]` and the report
writer `tools: []`; workers, revisers and fixers keep the regular tools because they edit and run things. Every actor runs under the parent
task's permission mode and the command sandbox (`specs/dynamic-workflows.md`, "Permission mode"),
so a worker's edits and commands ask exactly as the parent's would, unless the parent is in Full
access and the user ticked **Let workflow agents act without asking** for this run.

`/boost` attempts are separate ordinary tasks (`specs/attempts.md`), not workflow actors: each runs
in the mode chosen in the dialog, Ask before changes or Edit automatically; Full access is never
offered and a set with any other mode is refused (`validateCreateAttemptSetRequest` in
`packages/shared/src/attempts.ts`).

## /research

`/research <question>` expands to a prompt that loads the `deep-research` skill and writes one
`CreateWorkflow` script:

1. **Plan the queries** — a planner returns 3–6 search queries and what each should answer.
2. **Search and read** — one researcher per query (`researcher-<n>`) calls `WebSearch` (the
   configured backend, `specs/web-search.md`; actors inherit the Host's backend port like
   subagents do), picks at most 3 sources, reads them with `WebFetch` (a failed fetch is recorded,
   not retried) and returns claims with the URL and a short quote each. At most 12 sources in
   total.
3. **Check** — one checker takes the claims that decide the answer and marks each `supported`
   (two independent sources, or one primary source), `single-source` or `contradicted`.
4. **Write** — a writer composes the report: the answer first, then sections, every claim with a
   numbered citation `[n]` that resolves to a source list with titles and URLs, and claims that are
   not `supported` marked **(unverified)**. Published as the primary Markdown artifact
   `research-report`; nothing is written to the workspace unless the user asked for a file.

### Tools and network approvals

Researchers read untrusted pages, so the template limits every actor's tools
(`specs/dynamic-workflows.md`, "Per-actor tool lists"): the planner `tools: []`, each researcher
`["WebSearch", "WebFetch"]`, the checker `["WebFetch"]` and the writer `tools: []` (the script
publishes the report with `artifact.markdown`; when the user asked for a file the writer gets
`["Write"]`). No actor is offered Bash, Edit or any other tool, and a call of one is refused.

Actors run under the parent task's permission mode (`specs/dynamic-workflows.md`, "Permission
mode"): in Ask before changes, each `WebFetch` asks in the parent task's permission panel (with the
usual per-domain choices); only a parent in Full access whose user ticked **Let workflow agents act
without asking** fetches without asking. `WebFetch`'s egress guard still refuses private and local
addresses, fetched pages and search results are marked as untrusted data in the actors' context,
and the skill limits fetches to results the search returned.

Without a search backend and without provider search, `WebSearch` is not offered; the skill tells
the model to say so and stop instead of answering from memory. Nothing is fetched except through
`WebSearch` and `WebFetch`, so every network request goes through the user's settings and
approvals.

## /review

`/review [target]` reviews committed history with the read-only reviewer and shows a ranked
verdict. Targets:

| Target | Compared |
| --- | --- |
| none | the current branch against its upstream, else against the default branch (`origin/HEAD`, else `main`, else `master`), as `base...HEAD` |
| `<branch>` | `<default branch>...<branch>` (the changes on that branch) |
| `<commit>` | the commit against its first parent (a root commit against the empty tree) |
| `A..B`, `A...B` | exactly that range, as Git reads it |

The workspace's Host resolves the target (`IGitService.getRevisionReviewDiff`): each side must pass
`git rev-parse --verify --end-of-options <rev>^{commit}`; revisions are limited to
`[A-Za-z0-9._/@{}~^:+-]`, at most 200 characters, and may not start with `-`. Nothing is fetched
from a remote. It returns the resolved label (for example `changes on feature/x since main`), both
commits, and per file the path, kind, +/− and the patch (`git diff --no-color --find-renames`,
at most 4 MiB in total). Binary, deleted and oversized files are listed as skipped with the reason;
the same review limits apply (40 files, 200,000 characters). An empty range is an error ("Nothing
to review: …").

The desktop opens the **Review** dialog for that workspace (its own services, so a remote
workspace is reviewed by its remote Host and agent), runs `reviewChanges` with the resolved label
and patches, and shows progress with **Stop** (the existing cancellation). State lives in the
change review store under the key `workspaceKey + "\0revision:" + label`.

The reviewer's read tools see the workspace's working tree, not the reviewed revision: when the
checkout is on another branch, files of the range may be missing or different there, and the
reviewer judges from the patch (it says so in its summary when it notices).

### Review delivery

Settings → Git → **Code review** chooses how `/review` runs (`gitWorkflow.reviewDelivery`, read field
by field like the other Git settings) and an optional **Review model** (`gitWorkflow.reviewModel`,
`provider/model`, the first `/` separating them; empty = the reviewer's usual model):

| Delivery | What `/review [target]` does |
| --- | --- |
| In the Review dialog (`dialog`, default) | As above: the read-only reviewer in the Review dialog. With a review model the one reviewer runs on it (`workspace/reviewChanges` `modelSelection`, refused like `--models` when it is not a configured, enabled model). |
| Inline (`inline`) | One turn in the current task. The Host resolves the target first (`getRevisionReviewDiff`; a bad target or an empty range is refused before anything is sent), then the task's dispatch sends `sendText` with a review message: "Review the <label> (`git diff <base>..<head>`, N files).", how to report findings (P0–P3, file and line, most important first, a closing verdict) and "Do not change any files and do not run commands that change the repository." The agent works with its normal tools and approvals. With a review model the turn carries it with `modelExecution: { selectionScope: "execution" }`, so that turn alone runs on the review model and the task keeps its own; such a turn starts only when the task is idle (the runtime refuses it otherwise). Without a review model the composer's model and mode are used. It needs an open task: in a new-task draft it is refused with a hint. |
| Detached (`detached`) | A separate review task in the same project: `createSession` with the same review message as its first input and, when set, the review model as the new task's model (`config.modelSelection` and `firstInput.modelSelection`). The new task opens; the current task is not touched. |

`--parallel` and `--models` always use the dialog (they configure its parallel reviewers). The
review message is plain text the agent reads; nothing about the delivery changes tool permissions,
the CommandInbox order or owner/lease routing. Verification:
`packages/ui/test/reviewDelivery.row1777.test.ts` (real repository; recorded commands for inline
and detached, the settings) and `apps/orvlet-cli/packages/bootstrap/test/change-review-model.row1777.test.ts`
(the real agent over stdio: the review model answers instead of the default, an unconfigured one is
refused before anything runs).

### Parallel reviewers and consensus

`/review` runs one reviewer by default. Two opt-in flags, placed before the target, run several
read-only reviewers at once (each a full change review with its own read tools and request limit):

- `--parallel`: three reviewers on the review model, each told to focus on one area: correctness
  (logic, crashes, data loss), security (injection, secrets, unsafe input, permissions) and tests
  and maintainability (missing or wrong tests, error handling, edge cases).
- `--models <p/m>,<p/m>[,<p/m>]`: one general reviewer per named model (2–3 distinct configured,
  enabled models, written `providerId/modelId`; the first `/` separates them). The agent validates
  each against its live catalog ("<model> is not a configured, enabled model.").
- Both flags together, an unknown flag, one model, more than three, or a repeated model are refused
  in the composer with a one-line reason; nothing starts.

The dialog says how many reviewers run and on which models before the results arrive; extra
reviewers cost extra requests, which the result lists per reviewer.

The wire request gains `reviewers?: Array<{ focus: "general" | "correctness" | "security" |
"tests"; modelSelection?: { providerId, modelId } }>` (2–3 entries; absent = one reviewer as
before). The agent runs them concurrently with one shared abort signal; each has the usual request
cap. Their findings are merged:

- Findings on the same path whose line ranges overlap and whose titles share at least half of their
  words (case-insensitive, ignoring words shorter than 3 letters) are one finding. The merged finding
  keeps the highest priority (P0 highest), the longer body, and `foundBy`: the 1-based numbers of the
  reviewers that reported it. The findings are ranked P0 → P3, then by how many reviewers found
  them, and capped at 20 (the rest count as dropped).
- Each reviewer votes from its own findings, computed and never taken from the model: any P0 →
  **reject**, else any P1 → **revise**, else **accept**. The **consensus** is the vote with the most
  reviewers; a tie goes to the stricter vote (reject over revise over accept). The dialog shows the
  consensus ("Consensus: revise (2 of 3)") above the verdict, and one line per reviewer: focus,
  model, vote, finding count, tokens and cost.
- A reviewer that fails (invalid answer, provider error) is listed with its error and does not vote;
  the others still produce the result, and the consensus line says so ("Consensus: reject (1 of 2
  votes; 1 reviewer failed)"). When every reviewer fails the review fails with the first
  error. The overall verdict is computed from the merged findings exactly as below.

The result gains `reviewers?: Array<{ focus, model, status: "done" | "failed", vote?, findingCount?,
error?, usage?, costUsd? }>` and `consensus?: { vote, accept, revise, reject }`; `usage` and
`costUsd` are the totals and `model` is the first reviewer's model.

### Ranked verdict

Every reviewer finding now carries a priority, and the answer may carry a summary:

- `priority`: `P0` (must not merge: data loss, security hole, crash on a main path, broken build),
  `P1` (a real bug a user will hit; fix before merging), `P2` (a bug in an edge case or missing
  handling; fix soon), `P3` (minor risk or cleanup worth doing). Optional in the wire schema: a
  finding without it ranks by severity (`high` → P1, `medium` → P2, `low` → P3).
- `summary`: at most 1,000 characters, optional.

The verdict is computed from the priorities, not taken from the model: any P0 → **Blocking issues**,
else any P1 → **Changes requested**, else any P2 or P3 → **Approve with suggestions**, else
**No issues found**. The dialog shows the verdict, the count per priority, the reviewer's summary
and the findings ordered P0 → P3 (stable within a priority), each as the existing finding card
(priority badge, severity, title, body, lines) with **Fix** (sends the finding to the task that
opened `/review`, through the diff comment steer) and **Dismiss**. Revisions do not change, so these
findings are never stale. The Review pane's findings show the same priority badge and verdict line.

## Failure semantics and privacy

Every error is plain English and shown where the command was used; nothing is retried
automatically. Commands, paths, statuses and counts may be logged; prompts, patches, check output,
fetched pages and findings are not. `/boost` and `/review` contact nothing but the chosen model
provider; `/research` contacts the search backend and the pages the user approved.

## Verification

- `packages/services/test/attemptCheckRanking.row1710.test.ts` (row 1710): real Git worktrees, the
  real recipe check runner in the real Seatbelt sandbox, four attempts (two correct with different
  change sizes, one wrong, one without its toolchain): exit codes and output recorded, the ranking
  2 (smallest passing), 1, 4 (not judged), 3 (failed), the checkout untouched and nothing applied,
  an attempt edited after its checks losing its verdict, exit 127 unjudged, program detection.
- `packages/services/test/boost.test.ts`: boost validation (checks count, one line, timeout range),
  the composed prompt, check detection (package managers, placeholder test script, other
  ecosystems, recipes), checks after a completed attempt only and one at a time, results and output
  tail, untrusted folder refusal, the bounded review prompt, answer parsing, discarding an
  ineligible recommendation, an invalid answer, Review again, Stop all (attempts, a running check,
  a running review) and restart recovery. `packages/services/test/attempts.test.ts` keeps passing.
- `packages/services/test/revisionReview.test.ts`: target parsing, the current branch with and
  without an upstream, a branch, a commit, a root commit, ranges, unknown and option-like
  revisions, empty ranges, binary files, per-file patches and a workspace in a subfolder.
- `tests/change-review-ranking.test.ts`: priority parsing and normalization, the severity fallback,
  the verdict, ranking order and the summary; merging parallel findings, per-reviewer votes and the
  consensus (`tests/change-review-consensus.test.ts`);
- `apps/orvlet-cli/packages/bootstrap/test/change-review-parallel.test.ts`: three reviewers on three
  fake OpenAI-compatible servers on 127.0.0.1 run concurrently, the findings are merged with
  `foundBy`, the votes and consensus are computed, a failing reviewer is listed without a vote and
  an unconfigured model is refused; `apps/orvlet-cli/packages/core/test/change-review.test.ts`
  keeps passing with the new prompt.
- `packages/ui/test/multiAgentCommands.test.ts`: parsing `/boost` (attempt flag, missing task) and
  `/review` (targets), the app command entries, the prompt-size gate for `/teamwork` and
  `/research`, the dialog's check selection, the boost headlines and the revision candidates.
- `apps/orvlet-cli/packages/bootstrap/test/multi-agent-commands.test.ts` and
  `tests/multi-agent-commands.test.ts`: seed assets and versions, the refused names, skills hidden
  only in the guide plugin, and the catalog order after `/goal`.
- `apps/orvlet-cli/packages/dynamic-workflow/test/guide-skill-templates.test.ts`: the `/teamwork`
  and `/research` script templates compile and pass the analyzer; the teamwork explorer,
  orchestrator and critic only read.
- `tests/teamwork-workflow-run.test.ts`: the shipped `/teamwork` template (goal and check adapted)
  runs as a real dynamic workflow through the protocol agent with a scripted model on 127.0.0.1:
  explorer, orchestrator, two parallel workers that write real files, a critic whose issue goes to
  the owning worker's reviser, a real `node check.js` that passes, and the reporter; the typed
  return value reaches the main agent.
- Real app (isolated profile, local model on loopback): `/boost` with 2 attempts on a scratch
  repository with a failing test; `/research` against a local SearXNG-compatible fake server;
  `/review` on a branch.
