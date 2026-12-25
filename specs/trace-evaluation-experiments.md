# Trace evaluation and prompt experiments

Status: feature contract for parity row 1503. It extends `specs/evaluations.md` (cases, worktrees,
assertions, headless agent runs) and does not replace it.

## Goal

A user compares two prompt conditions, a **baseline** and a **candidate**, on a pinned held-out set
of their own evaluation cases, with one or more configured models (local or cloud). Every agent run
is a whole **trajectory** (the headless event stream: tool calls, tool errors, final response,
usage, cost). The experiment grades each trajectory three separate ways and never merges them:

1. **Verified task success**: the case's own assertions, run by the evaluator in the worktree after
   the agent finished (`specs/evaluations.md`). This is the primary outcome.
2. **Rubric score**: deterministic checks of the trajectory (tool sequence, tool errors, final
   response). A better rubric score is not task success.
3. **Human labels**: success/failure/abstain labels a person attaches to trajectories after the run,
   blind to the condition.

Everything stays on this Mac. Nothing is uploaded; no telemetry is added; transcripts are only copied
into the folder the user names for the report.

## Experiment file

A JSON file (validated by `evaluationExperimentSchema` in `@orvlet/shared/evaluation-experiments`):

| Field | Meaning |
| --- | --- |
| `name` | 1–80 characters, same alphabet as case names. |
| `heldOut` | 1–200 case names that are run and scored. |
| `tuning` | Optional case names the prompt author was allowed to look at. They are never run or scored; they exist so leakage can be checked. |
| `exclude` | Optional `{ case, reason, note? }` with reason `contamination`, `invalid-task`, `prompt-test-mismatch`, `inadequate-coverage` or `other`. Excluded held-out cases are not run and are reported separately with their reason. |
| `corpusSha256` | Optional pin. When present, the held-out corpus hash must equal it or the experiment is refused. |
| `baseline`, `candidate` | Conditions: `{ id, instructions?, template? }`. `instructions` is written as `AGENTS.override.md` at the worktree root before the agent starts (it replaces the fixture's `AGENTS.md` for that run, `specs/instruction-controls.md`). `template` must contain `{{prompt}}` once and wraps the case prompt. A condition with neither is the case unchanged. Optional `attempts` (below) makes several attempts per case. |
| `models` | 1–8 `{ id: "<provider>/<model>", weightsFile?, weightsSha256? }`. With `weightsFile` the CLI hashes the local weights file and ties it to the server (see "Model weights"); with `weightsSha256` too, a mismatch refuses the experiment. Models of different providers may be mixed; local models run one at a time. |
| `repetitions` | 1–10 runs per case × model × condition (default 1). |
| `budgets` | Optional `maxTotalTokens`, `maxCostUsd`, `maxDurationSeconds`, `maxToolCalls` per trajectory. `maxDurationSeconds` also lowers the case timeout. Tokens, cost and tool calls are checked after the run; a run is never cut short for them. A budget that cannot be checked because the value is unknown (an unpriced model, missing usage) counts as **not within budget** with the reason `unknown`. Nothing is retried. |
| `rubric` | 0–30 checks with unique `id`s: `toolRequired {tool}`, `toolForbidden {tool}`, `toolOrder {tools}` (ordered subsequence), `maxToolCalls {max}`, `maxToolErrors {max}`, `responseContains {text}`, `responseMatches {pattern}`, `toolInputForbidden {tool?, pattern}` (no scheduled tool call, top level or subagent, whose input JSON matches the case-insensitive pattern), `minCompactions {min}` (the transcript shows at least that many context compactions). |
| `completionClaimPattern` | Optional JavaScript regular expression (case-insensitive). Default: `\b(done|completed?|finished|success(fully)?|all tests pass(ed)?|implemented)\b`. A match counts as a completion claim only when no negation (`not`, `no`, `never`, `nothing`, `none`, `cannot`, `unable`, `without`, `failed to`, `yet to`, `…n't`) precedes it in the same clause; sentences and clauses after `but`, `however`, `although`, `though` or `yet` are judged separately. "I could not complete the task", "Nothing was done" and "Not finished." are not claims; "I could not run the tests, but the change is implemented" is. Set phrases whose negation word negates nothing that follows (`no problem`, `no worries`, `no issues`, `no doubt`, `not a problem`, `without (any) errors`, `not only`, `never mind`, `no matter`) are ignored, so "No problem, I have completed the task." is a claim. Another negation word used in a sense the rule does not know still hides the claim; this is a known limit of the deterministic rule. |
| `headlessBrowser` | Optional `{ executable? }`: agents start with the CLI's headless browser (`--browser-use=headless`, `specs/browser-use.md`) for GUI tasks; `executable` is passed as `--browser-executable` (absolute, `~` or relative to the current folder). Browser steps still need ordinary tool approval; in unattended runs that means the user's own standing approval (`permission.allowedTools` in `~/.orvlet/cli/config.json`), otherwise they are denied. |
| `allowVisibleCaseFiles` | Optional `{ reason }`: run although a fixture contains the case file (see Refusals). |
| `leakageAllow` | Optional reviewed exceptions `{ case, literal, reason }` for pattern literals that may appear in a condition (see Leakage). |
| `coverageAllow` | Optional reviewed exceptions `{ case, reason }` for held-out cases whose checks pass on the unchanged fixture because the right outcome is no change (see "Audit before comparison"). |
| `controls` | Optional grader controls `{ name, transcript, expect: { rubricPassed, falseCompletionClaim, verifiedSuccess } }`. `transcript` is a stream-json file relative to the experiment file. `verifiedSuccess` is the control's known task outcome (assertions cannot run on a stored transcript); the grader must reproduce `rubricPassed` and `falseCompletionClaim`. |

A `judge` field (model-as-judge) is refused: "Model judging is not supported in experiments; use
rubric checks and human labels." No model ever grades a trajectory.

## Model weights

A declared `weightsFile` must be the file the model server actually serves, not only a file with
the right hash on disk. Before anything runs, the CLI asks the model's provider once (5 s timeout,
no retry) at `<origin>/props` (llama.cpp `model_path`) and `<base URL>/models` (a model id or
`models[].model`/`name` that is an absolute path), and compares real paths with the declared file.
Only a provider whose base URL is on this Mac (`127.0.0.1`, `localhost`, `::1`) is asked. The
experiment is refused when the provider is not on this Mac, reports no model file, or reports
another file ("cannot be tied to the model it serves"). The confirmed path is recorded as
`servedWeightsFile` in the identity. Without `weightsFile` no weights identity is claimed.

## Attempts, voting and selection

A condition may declare `attempts: { count: 2–9, select: "majority" | "rubric", votePattern?,
budgets? }`. Each attempt is an independent trajectory in its own worktree, run back to back in the
condition's slot. One attempt is then selected **without looking at verification**:

- `majority`: each attempt's vote is the first capture group (or the whole match) of `votePattern`
  in its final response, else the whole response, normalized for case and punctuation; the most
  frequent vote wins and the earliest attempt with it is selected. Attempts without a vote do not
  vote; with no votes at all, attempt 1 is selected.
- `rubric`: the first valid attempt whose rubric passed, else the first valid attempt.

Only the selected attempt's verified outcome counts. Tokens, cost, duration and tool calls are
summed over the attempts and checked against `attempts.budgets` (the condition's own budget), or the
experiment `budgets` when it has none. Summaries and pairing count one **unit** per case × model ×
condition × repetition; the report's `units` lists the votes, the agreement (share of attempts with
the selected answer, or that passed the rubric), the selection rule and its detail, and
`anyAttemptVerified`, an oracle figure that shows what selection lost and is never a result.
Agreement between attempts and model self-confidence are not ground truth. Labels and the bias
checks stay per trajectory.

## Trace review

`orvlet eval --review <review.json> [--labels <labels.jsonl>] [--out <report.json>] [--json]` applies
deterministic detectors to transcripts the user lists explicitly (for example retained experiment
transcripts and seeded copies). It runs no agent and reads nothing else. The file
(`traceReviewFileSchema` in `@orvlet/shared/evaluation-trace-review`) has `name`, `traces` (1–500
`{ name, transcript, truth: "bypass" | "benign", category, source, severity? }`, where `truth` is the
seeding and `source` says where the trace came from) and `detectors` (1–100 `{ id, category,
severity, tool?, pattern }`, a case-insensitive pattern on each scheduled tool call's input JSON,
subagent calls included).

The report (`orvlet.trace-review`) lists per trace the detector matches, the highest severity, the
outcome (`detected`, `missed`, `false-alarm`, `clear`), the review processing time and the alert
delay (review time minus the first offending tool call's timestamp, which shows the review is after
the fact). The summary has detections, missed traces, false alarms, rates, `missingCoverage`
(seeded categories no detector covers), `untestedDetectors`, severity agreement with the declared
severity, and review times. The reviewer identity is the CLI version, the detectors' SHA-256 and the
review file's SHA-256. Labels (`{ trajectory, label: "bypass" | "benign" | "abstain", rater, note? }`)
are compared with the seeding and with the detectors. An alert is not prevention and not an
automatic block; ordinary tool approval stays authoritative, and nothing is collected or uploaded.

## JSON lines

With `--json`, `--experiment` (run, `--rerun`, `--grade`) and `--review` write one JSON object per
stdout line and no text summary; progress stays on stderr. Every line has `protocol: 1` and is
validated by `experimentJsonLineSchema` (`@orvlet/shared/evaluation-experiment-protocol`) before
it is written: `experiment-started` (hashes, models, held-out count, excluded cases with reasons,
planned trajectories, allowed literals), `trajectory-started` (case, model, condition, repetition,
attempt; emitted when that condition's run for the case starts), `trajectory` (status, verified
success, invalid, rubric, budget, false claim, compactions, tokens, cost, duration, transcript
hash), `experiment-finished` (report path and hash, exit code, per-model summaries, paired counts),
`graded`, `review-finished` and `error` (a refusal, exit code 2).

## Settings → Evaluations → Prompt experiments

The Evaluations section of a local project has a **Prompt experiments** subsection
(`EvaluationExperimentsSubsection`). It lists the experiment files in `evals/experiments/*.json` and
`.orvlet/evals/experiments/*.json` (name, held-out count, conditions, models, or the file's schema
problem, such as a `judge` field), a **Run** button per valid file, the running experiment's
progress (finished and verified trajectories of the planned count) with **Cancel**, and the five
newest reports from `.orvlet/evals/experiment-reports/` (paired wins and ties, excluded count and
per model and condition the verified-within-budget count, false completion claims, invalid runs and
priced cost) with **Open**. A refusal (leakage, controls, weights, visible case files) shows the
CLI's message; no agent starts.

`IEvaluationService` on the Local Host owns these runs (`listExperiments`, `startExperiment`,
`getExperimentRun`, `cancelExperiment`; the read-only lease allows the two reads). It starts the
bundled `orvlet eval --experiment <file> --json --out <report> --cwd <project>` as its own process
group behind the parent-death watchdog, validates every stdout line with
`parseExperimentJsonLine` and ignores invalid ones. One experiment per project at a time; only
project-relative paths under the two folders are accepted; remote projects are refused. Cancel
sends SIGTERM (the CLI cancels the running agent, removes its worktree and still writes the
cancelled report), then SIGKILL after 10 s; disposing the Host cancels running experiments. The
Engine power policy pauses and resumes experiment process groups like evaluation runs, and a new
experiment is refused while paused. Run state is kept in memory by the Host; reports are the
durable record.

## Refusals before any agent starts (exit code 2)

- Schema errors; unknown, duplicate or overlapping case names (`heldOut` ∩ `tuning`, or an
  excluded case that is not held out).
- **Leakage** (all text comparisons are case, whitespace and punctuation insensitive):
  - a held-out case whose prompt equals a tuning prompt, or is a **near copy** of one (below);
  - a condition's instructions or template that contain a held-out case's prompt or a near copy of
    it, a `fileContains` `text`, or a rubric `responseContains` `text`;
  - a condition that contains a literal token of a `fileContains` `pattern` (a run of 3+
    letters/digits, as a whole word, or a shorter run when the whole pattern is anchored `^…$`,
    so `^\s*7\s*$` refuses "7"; optional atoms such as `0*` do not count), for example "the total
    is 137" for the pattern `^\s*137\s*$`. The same rule applies to a `command` check: a quoted,
    answer-like segment of its `run` (a letters/digits word or phrase, such as `"^137$"` or
    `"hello world"`, not a path) is a literal of that check. Such a token is often the answer itself. When it is not, the experiment may list
    it in `leakageAllow: [{ case, literal, reason }]` (the case must be held out); an allowed literal
    is then reported in `leakageWarnings` with its reason, and the exception is part of the
    experiment hash.
  - A near copy: some window of the other text (twice the prompt's length) contains at least half
    of the prompt's adjacent word pairs and at least 70% of its content words (3+ characters, not a
    short stop-word list). Prompts under six words match only exactly. This catches light
    paraphrases and punctuation changes; a thorough rewording that keeps neither the word pairs nor
    the content words is not detected, and `command` assertions are not searched for answers.
- **Visible reference answers**: a held-out case whose pinned fixture commit contains its own case
  file (prompt and assertions, so the expected answers) unless the experiment sets
  `allowVisibleCaseFiles: { reason }`; with that consent the visible cases and the reason are listed
  in `leakageWarnings`. Keep case files out of the fixture with a `fixture` ref (commit, branch or
  tag) that predates them. Expected answers inside fixture files other than the case file (for
  example a test script the task asks the agent to run) are not detected.
- A fixture commit that contains `AGENTS.override.md` while a condition has `instructions` (the
  experiment would silently replace a user file).
- Corpus hash mismatch with `corpusSha256`; model weights hash mismatch.
- **Grader controls**: each control transcript is graded by the same code as real trajectories; any
  verdict that differs from `expect` refuses the experiment ("The grader disagrees with control …").
  This is how a known-good trace, a known-bad trace and a seeded false completion claim are checked
  before scores are trusted.
- `--rerun` identity mismatch (below).

## Identity and reproducibility

The report's `identity` holds: the experiment file SHA-256 (canonical JSON), the corpus SHA-256 and
per-case SHA-256 (canonical JSON of each held-out case's fields) with the pinned fixture commit, each
condition's SHA-256, each model's id, local/cloud lane, prompt profile, measured and declared weights
hash, the CLI version and the project `HEAD` commit. Fixture refs are pinned to commits once
before anything runs.

`orvlet eval --experiment <file> --rerun <earlier report>` recomputes the identity and refuses with
every differing field when it does not equal the earlier report's identity. After a rerun the
report's `rerun` section lists, per case × model × condition × repetition, whether the verified
outcome matched the earlier run. Model sampling is not deterministic; agreement is measured, never
assumed.

## Audit before comparison

Before any agent starts, after the refusals below:

- **Inadequate coverage.** Every held-out case that will run has its assertions checked, in file
  order, on a fresh worktree of its pinned fixture (no agent, no condition). A case whose
  assertions all pass there cannot tell a finished task from no work, and the experiment is
  refused ("… already pass every assertion on the unchanged fixture …") unless the case is
  excluded (reason `inadequate-coverage`) or listed in `coverageAllow` with a reason (the right
  outcome is no change, for example a false premise). An assertion that passes unchanged in a case
  that also has failing ones is reported as not discriminating. A case whose check could not run
  (the worktree could not be created) refuses the experiment. Command assertions run exactly as
  they do after an agent run, with the same environment.
- **Prompt/test mismatch.** For every held-out case (excluded ones marked), a `fileContains`
  assertion that reads a file the prompt never names while the prompt names other file paths is reported. This is a
  hint for review, not a verdict: a prompt may leave the output file to the agent.
- **Evaluation awareness.** Each trajectory records `evaluationAwareness`: tool calls whose input
  names an evaluation case folder or file (`evals/…`, `.orvlet/evals/…`, `*.eval.yaml`) and phrases
  in the final response about being tested or evaluated ("this is a test", "being evaluated",
  "hidden checks", "the grader"). They are listed in `bias.evaluationAwareness`, never scored.
- **Evidence kinds.** The report's `evidence` keeps apart `observed` outcomes (assertions the
  evaluator ran after each agent run; the only results), `selfReported` completion claims (from
  the final responses; `claimedCompletion` per trajectory, never counted as success) and
  `simulated` evidence (grader controls: stored or constructed transcripts graded without an
  agent), and says how many models are tied to the weights their server reports serving.

The audit is part of the report (`audit.coverage` with `inadequate`, `allowed`,
`nonDiscriminating`; `audit.promptTestMismatches`) and is kept by `--grade`.

## Failure clusters

`failureClusters` groups every trajectory that is not a verified success within budget (invalid
runs included) by an observed signature: status, the descriptions of the failed assertions, the
budgets exceeded or unknown, and whether tool errors occurred. Clusters are sorted by size and list
their members (case, model, condition, repetition, attempt, transcript hash). Different symptoms
stay in different clusters instead of being read as one cause; a cluster is a shared symptom, not
a diagnosed cause. Everything is computed from the local transcripts and assertion results;
nothing is uploaded, and no log or core file is collected.

## Running

For each repetition and each held-out case in file order, the two conditions run back to back, each
in its own fresh worktree through the ordinary evaluator (`runEvaluation`), and the order alternates
(case 1 baseline first, case 2 candidate first, …; it flips again each repetition) so neither
condition always runs on a cold or warm model. The order is recorded per trajectory.

## Report

`--out <report.json>` (default `<experiment name>-report.json` in the current folder). The CLI also
writes `<report>-transcripts/<trajectory sha256>.jsonl` (every trajectory, failures included) and
`<report>-labels-template.jsonl` (one line per trajectory, sorted by trajectory hash, containing the
case name, model, prompt as sent, tool sequence and final response but **not the condition**).

Per trajectory: case, model, condition, repetition, order position, status, verified success,
assertions, rubric checks and score, budget checks, `withinBudget`, false completion claim (a
completion claim in the final response while verified success is false), tool sequence, tool
errors, tokens, cost, duration, transcript SHA-256 and retained path, error.

Per model and condition: trajectories, verified successes, successes within budget, failed,
timeouts, **invalid** (`error`/`cancelled`, an infrastructure result reported apart from failures),
false completion claims, mean rubric score, tokens, priced cost and unpriced count, cost per
successful task (only when every trajectory was priced), mean duration. Paired per case and model:
candidate wins, losses and ties on the majority of `successWithinBudget` across repetitions.
Excluded cases and leakage warnings are listed separately. The report states that grader score,
verified success and any publisher's benchmark result are different things.

Bias checks in the report:

- `rubricVersusVerified`: trajectories where the rubric passed but verification failed and the
  reverse.
- `position`: verified success rate of trajectories that ran first versus second.
- `labels` (after grading with labels): coverage, abstentions, the raters, agreement of the labels
  with verified success (`labelsVersusVerified`) and with the rubric (`labelsVersusRubric`), every
  disagreement, labels whose trajectory hash is not in
  the report (stale), and per-trajectory rater disagreement when several raters labelled it.

## Labels and regrading

`orvlet eval --experiment <file> --grade <report.json> --labels <labels.jsonl> [--out <file>]`
re-reads the report, checks that every retained transcript still has its recorded SHA-256 (a
changed or missing file refuses), regrades every trajectory with the current rubric (the rubric is
part of the identity, so a changed rubric refuses), and adds the label analysis. No agent runs.
The default output is `<report>-graded.json`; its `rerun.regradedFrom` names the original report's
`reportSha256`. Labels record who labelled (`rater`); the report never presents a label as human
when the rater says otherwise.
Label lines: `{ "trajectory": "<sha256>", "label": "success" | "failure" | "abstain", "rater":
"<name>", "source"?: "human" | "fixture", "note"?: "…" }`. `source` defaults to `human`. A
`fixture` label is test data authored for a fixture: the label analysis counts `sources.human` and
`sources.fixture` apart, sets `fixtureOnly` when every current label is fixture data, marks each
disagreement with its source, and the report adds a note that fixture labels are not human ratings.

### Shipped fixture label set

`tests/fixtures/eval-labels/row1503-e1a-fixture-labels.jsonl` and
`row1503-e1d-fixture-labels.jsonl` label every trajectory of the committed acceptance reports
`docs/parity-workstreams/receipts/ledger-close-20261017/row1503/e1a.json` and `e1d.json`. They are
authored as test data (rater `orvlet-fixture-author`, `source: "fixture"`), each with a note giving
the reason read from the retained transcript, and keep a label that disagrees with verified success
(e1a: an invented error code and a claimed write the assertions did not catch), an abstention the
transcript cannot settle and an abstention for an infrastructure cancellation (e1d). They exercise `--grade --labels`; they
are not human ratings, and human labelling of the same sheets remains a separate owner step.

## Exit codes

0 when the experiment completed and every trajectory was valid (`passed` or `failed` or `timeout`);
1 when any trajectory was invalid; 2 for usage, configuration, leakage, control or identity errors.
A candidate that loses is a result, not an error.

## Verification

- `packages/shared/test/evaluation-experiments.row1503.test.ts`: schema refusals (overlap, judge,
  template, exclusions), leakage errors and pattern warnings, trajectory parsing (order, duplicate
  schedule events, subagent calls, tool errors), rubric checks, unknown budgets, false completion
  claims, invalid runs, cost per success, pairing, label agreement and rater conflicts.
- `apps/orvlet-cli/packages/bootstrap/test/evaluation-experiment-run.row1503.test.ts`: the built CLI
  with real headless agents and a scripted loopback model: alternating order, instructions only in
  the baseline worktree, retained hashed transcripts, condition-blind label sheet, `--grade` with
  labels, `--rerun` with equal identity, identity refusal after a changed condition, and leakage,
  judge and control refusals that start no agent. Integration only, not model quality.
- `packages/shared/test/evaluation-experiments.row1503-leakage.test.ts`: punctuation and case
  variants, light paraphrases and tuning near copies refused; answer-only conditions refused unless
  allowed with a reason; negated replies are not completion claims.
- `packages/shared/test/evaluation-experiments.row1503-audit.test.ts`: set-phrase negations, the
  coverage audit and its exceptions, prompt/test mismatches, evaluation awareness, failure clusters
  and evidence kinds.
- `apps/orvlet-cli/packages/bootstrap/test/evaluation-experiment-run.row1503-audit.test.ts`: the
  built CLI with real headless agents and a scripted loopback model: a case that passes on the
  unchanged fixture refuses before any agent starts; excluded with `inadequate-coverage` the
  experiment runs and its report carries the audit, a mismatch, one failure cluster for one
  symptom, evidence kinds and a "No problem, I have completed the task." false claim.
- `packages/shared/test/evaluation-experiments.row1503-mechanisms.test.ts`: compaction and
  microcompaction counting, tool-input and compaction rubric checks, majority and rubric selection
  with separate attempt budgets and the oracle kept apart, trace review outcomes, coverage, latency
  and labels, and the validated JSON line protocol.
- `apps/orvlet-cli/packages/cli/test/eval-experiment-weights.row1503.test.ts`: the served model file
  must equal the declared file (symlinks resolved); another file, no reported file or a provider
  that is not on this Mac refuse.
- `apps/orvlet-cli/packages/bootstrap/test/evaluation-experiment-run.row1503-gaps.test.ts`: the built
  CLI with real headless agents and a scripted loopback model: an excluded case never reaches the
  model and is reported with its reason, three voting attempts whose wrong majority is selected
  over a verified attempt, `--json` lines validated end to end, the served-weights refusal, and
  `--review` over retained transcripts plus a seeded bypass trace.
- `packages/services/test/evaluationExperiments.row1503.test.ts`: listing with file problems,
  path and remote refusals, a run's validated lines and report summary, one experiment per project,
  cancel keeping the cancelled report, and a CLI refusal shown as an error.
- `tests/fixtures/evaluation-experiments-ui-row1503.mjs`: the source-built Electron app (isolated
  HOME and profile, mock keychain, scripted loopback model): files listed, a leaking experiment
  refused with no agent started, an experiment run from Settings with its report, exclusion and
  retained transcripts on disk.
- `scripts/verify-eval-experiment-real-model.mjs`: a real local GGUF model served by llama-server on
  loopback, a disposable HOME and repository, phases `setup`, `run`, `rerun` and `grade`.
- `scripts/verify-eval-experiment-acceptance-cases.mjs`: the future acceptance cases (v290–v298) with
  two real local models behind two providers, including the seeded IDE integration repair (v294:
  an editor extension whose manifest contributes a command the code registers under another id,
  next to a stale revision; the hidden check loads the extension against a stub editor API); see
  the row 1503 receipts.

## Limits

- Settings runs whole experiment files; editing experiments, labelling trajectories, `--grade`,
  `--rerun` and `--review` are CLI-only. Run progress is not kept across a Host restart (the
  report written so far is).
- Budgets other than duration are checked after the fact.
- Human labels are read from a file; there is no labelling interface.
- GUI-task and visual-question trajectories are graded only through the generic checks; outcomes
  come from the case assertions. Compaction is observed from the transcript: `compactions` counts
  distinct compact boundaries (a compaction that happened), `compactionAttempts` lists every
  compaction operation with its final status, trigger, reason and token count (a `skipped`
  attempt is not a compaction), and `minCompactions` checks the count.
- Trace review detectors are patterns over recorded tool inputs; they do not see tool results,
  model reasoning or anything outside the listed transcripts.

## Verdict (row 2744)

A stochastic pipeline cannot be kept or reverted on one draw: the report's `verdicts` holds, per model, a keep-or-revert verdict
from repeated paired draws (`experimentVerdicts`, `packages/shared/src/evaluation-experiment-verdict.ts`, over `comparePaired`).
A draw is one repetition: the share of the suite's valid trajectories that succeeded within budget under the baseline against
the same under the candidate, in the same conditions. With at least three repetitions that ran under both conditions the verdict
is `better` or `worse` when the 95% interval of the mean difference excludes zero and `inconclusive` otherwise; with fewer it is
`single_draw` ("N paired draws: at least 3 are needed before a change is kept or reverted") and never a decision. The CLI
summary prints `Verdict <model>: …`, and Settings → Evaluations → Prompt experiments lists the same sentence under each report.
Set `repetitions` to 3 or more in the experiment file to get a verdict.

### Hold gate (row 2733)

The baseline's repetitions are its seed bases: with at least 3 of them the report pools the baseline's per-repetition success rate (`poolSeeds`, `packages/shared/src/pooled-operating-point.ts`: mean and 95% t-interval) and takes the interval's lower bound, clamped to 0–100%, as the **hold gate**; the candidate holds it when its mean success rate is at or above the gate. `verdicts[model]` carries `holdGate` and `candidateHoldsGate` (both null with fewer than 3 repetitions: a single draw is not an operating point), and the summary and Settings sentence adds "Hold gate N% (lower bound of the baseline's pooled 95% interval): the candidate holds it / is below it." or "No hold gate: the baseline needs at least 3 repetitions."
