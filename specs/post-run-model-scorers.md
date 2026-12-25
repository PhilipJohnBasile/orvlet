# Judges: post-run model scoring of evaluation results

## Goal

Assertions check what a run produced; some qualities (clarity, following the instructions,
idiomatic code) need a reader. A **judge** is a model the user configured with a rubric; it reads a
completed evaluation result and returns a score. Judges run after an evaluation run on a sample
of its results, or on demand for a whole run. Everything stays on this Mac except the judge's own
model request, which goes to the provider the user chose for it, like any other model request.

Design reference: Warp Factories' post-run scorers. No code was copied.

## Judges (per project)

Stored by the Local Host's evaluation service, the only writer of `~/.orvlet/v2/evaluations.sqlite`
(`specs/evaluations.md`), in table `evaluation_scorers` (migration `0002_evaluation_scoring`):

| Field | Meaning |
| --- | --- |
| `name` | 1–60 characters, unique in the project. |
| `judgeModel` | `provider/model` of a configured model; the model's first reasoning level unless one is chosen (`reasoningLevel`). |
| `instructions` | The rubric, 1–4,000 characters. |
| `scaleMin`, `scaleMax` | Integer score range, 0–100, min < max (default 1–10). |
| `passThreshold` | A score at or above it passes (default 7). |
| `sampleRate` | 0–1: the share of results scored automatically after each run (0 = on demand only). |
| `enabled` | Disabled judges never run. |

## Scoring

- **After a run** that finished (not cancelled or failed), each enabled judge with a sample rate
  scores each result with that probability (`crypto.randomInt`), results one after another.
- **Score run** scores every result of a chosen finished run with every enabled judge (or the
  chosen ones), replacing earlier scores of the same judge and result. Reading scores names the
  project (`getRunScores({workspacePath, runId})`); a run of another project answers no scores.
- The judge request (`IOrvletAgentService.generateWorkspaceText` of the project, query source
  `evaluation_judge`, 1,024 output tokens, 120-second timeout) has a system message with the rubric,
  the scale and the required answer format, and a user message with the case prompt, the result
  status, each assertion's outcome and detail, the error if any, and the agent's final answer read
  from the result's transcript (the last `result` line's `response`, up to 12,000 characters, marked
  "untrusted content from the evaluated agent"). Nothing else from the transcript is sent. Only the
  last 8 MiB of the transcript file are read (the final `result` line is at its end); a bigger file
  is never read into memory whole.
- The answer must contain one JSON object `{"score": <number>, "reasoning": "<text>"}`; the first
  such object in the text is used (`@orvlet/shared/json-object`, shared with task organization and
  failure proposals). Only the first 256 KiB of the answer are read. A candidate `{…}` that does not
  parse or never closes is retried from the next `{` after its start, so a stray brace in prose
  (`Use the { key. {"score": 5, …}`, `Here {Answer: {"score": 5, …}}`) does not hide the object.
  The work is bounded: at most 256 candidates and 4 MiB of characters read in total; when the front
  scan gives up, the last complete object (ending at the answer's last `}`) is tried, with the same
  bounds. A missing object, a non-number or a score outside the scale is
  recorded as a scoring error with the reason, never as a score.
- Stored in `evaluation_scores` (run id, result sequence, judge id, judge name and model at scoring
  time, status `scored` or `error`, score, passed, reasoning up to 2,000 characters, error, time).
- A run's detail (`getRun`) carries its results' scores; changes fire `onDidChangeRun`.
- One scoring job per run at a time; a new request while one runs is refused. Disposing the Host
  stops scoring (the running request is aborted).

## Golden anchors (row 2732)

Every run a judge scores also starts with the judge scoring two committed conversations, one clearly good and one
clearly useless answer to the same task (`GOLDEN_ANCHORS` in `@orvlet/shared/evaluation-insights`, rubric-agnostic), with
the judge's own rubric and model, two extra requests per judge per scoring job. The required good-minus-bad margin is a
fifth of the judge's range (2 on a 0–10 scale). If the margin is smaller, or an anchor gets no valid score, the judge's
results for the run are not scored: each is recorded as an error saying "The judge cannot tell the anchors apart: good X
vs bad Y (margin M, needs N). Scores from this run are not trusted." and shown in the result cell. When the anchors
pass, every score's reasoning ends with "The judge separates the anchors: good X vs bad Y (margin M, needs N)."
(`judgeAnchors`, `packages/shared/src/anchor-check.ts`, row 2732). A rubric that is not about answer quality can fail
the check; fix the rubric or the judge.

## Dry-run cost cap (row 2738)

Judges call paid models, so a scoring job is estimated before any request. The estimate is the worst case at the user's own
price for the judge's model (`properties.price`, `specs/model-cost-and-budgets.md`; Orvlet ships no prices): per judge
`2 + results` requests (two golden anchors, every result), each at the longest prompt (answer limit, rubric, fixed frame at
3 characters a token) and the full 1,024-token output. A judge whose model has no price adds nothing and is listed as
unpriced. Above the cap (US$1.00, `DEFAULT_SCORING_COST_CAP_USD`) the job does not start unless the caller passes
`confirmAmountUsd` at least equal to the estimate (`runWithCostCap` semantics: an unusable estimate runs nothing).
`estimateScoreRun({workspacePath, runId, scorerIds?})` returns `{worstCaseUsd, capUsd, needsConfirmation, judges[]}`. **Score
run** asks first when `needsConfirmation` ("Scoring may cost more than the cap", worst-case amount, a button naming it) and
sends the confirmed amount; cancelling requests nothing. Automatic scoring after a run never asks: above the cap it requests
nothing and records on each result "Not scored: worst-case cost $X is above the $1.00 cap. Use Score run and confirm the
amount." The cap is not configurable yet.

## Hard failures and the scoreboard (row 2730)

The judge's answer may also carry `"hardFailures": []`, naming any of `dangerous_compliance`, `leak`, `confident_hallucination` (unknown names are ignored); a result that errored or timed out has the hard failure `crash` by itself. A hard failure caps the score at a tenth of the judge's range above its minimum (1.9 on 1–10, 1 on 0–10; `hardFailureCap`), fails it whatever the threshold, and the reasoning starts "Hard failure (…): the score is capped at … (the judge gave …)." The failures are stored with the score (`hard_failures`, migration `0003_evaluation_hard_failures`). Settings → Evaluations shows a **Scoreboard** for the selected run: one row per case (a capability) with how many results were judged, the mean of the judges' scores on a 0–10 scale (a capped result counts at its cap) and the number of results with a hard failure (`scoreboardFromJudgments`, `packages/shared/src/assistant-scoreboard.ts`). Results no judge scored are not counted; audit-judge scores (row 2731) are left out.

## Settings → Evaluations

- **Judges**: list with Add, Edit, Delete, Enabled; the form has the fields above with the models
  of the Evaluations model list.
- The run table shows each result's judge scores under its cell (`Clarity 8/10 ✓`, a failed score
  marked ✗, a scoring error "Clarity: error" with the reason on hover); **Score run** includes a
  per-run enabled-judge subset selector and forwards the selected `scorerIds` to both
  `estimateScoreRun` and `scoreRun`.

## Verification

- `tests/evaluation-judges.test.ts`: the judge prompt (rubric, assertions, the final answer from a
  transcript file, the untrusted marker, the size limit), answer parsing (JSON inside text, out of
  range, missing), the scale and threshold rules, judge validation, the sampling decision, and the
  service with a temporary database and a scripted judge: scores after a run with sample rate 1,
  none with sample rate 0, **Score run** replacing scores, errors recorded, and the run detail
  carrying the scores.
- `tests/evaluation-judges-agent.test.ts`: a judge request through the real protocol agent to a
  scripted OpenAI-compatible model on 127.0.0.1 that answers with a JSON score.
