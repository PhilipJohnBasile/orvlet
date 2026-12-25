# Failure cohorts and improvement proposals

## Goal

When evaluation results keep failing the same way, Orvlet groups those failures into a cohort with
links to the evidence, and on request drafts a reviewable proposal (a prompt, skill, configuration
or code change) from that evidence. Proposals are never applied automatically: the user reads,
copies, accepts or rejects them.

Design reference: Warp Factories' evidence-linked proposals. No code was copied.

## Cohorts (computed, not stored)

From the project's latest 20 evaluation runs (the evaluation service's database, `specs/evaluations.md`):

- A **failure** is a result whose status is not `passed`, or a judge score that did not pass
  (`specs/post-run-model-scorers.md`).
- Its **signature**: `assertion` + the first failed assertion's description; `error` + the error's
  first line; `timeout`; `cancelled`; or `judge` + the judge's name. The text is normalized: lower
  case, numbers replaced by `#`, absolute paths by `<path>`, quoted strings by `"…"`, whitespace
  collapsed, at most 160 characters.
- A **cohort** is every failure with the same signature and at least two failures (a failure that
  happened once is not a pattern). Its key is a hash of the signature. Cohorts are ordered by size,
  then by the latest failure.
- Each cohort lists its evidence: run id, time, case, model, status, detail (the failed
  assertion's detail, the error or the judge's reasoning, 500 characters at most) and transcript
  path.

## Proposals (stored)

- **Draft proposal** on a cohort asks a model the user chooses (from the Evaluations model list)
  through the project's agent (`generateWorkspaceText`, query source `evaluation_proposal`, 2,048
  output tokens, 180-second timeout). The request carries the signature, the cases and models
  involved, and up to 10 evidence entries (detail text marked as untrusted content from evaluated
  runs), and asks for one JSON object `{"kind": "prompt"|"skill"|"configuration"|"code", "title":
  "...", "rationale": "...", "change": "..."}`.
- An answer without a valid object is an error shown to the user; nothing is stored.
- Stored in table `evaluation_proposals` (migration `0002_evaluation_scoring`): id, project, cohort
  key and signature, kind, title (≤ 120), rationale (≤ 4,000), change (≤ 8,000), the evidence
  (run id, case, model per entry), the model used, status `pending_review`, `accepted` or
  `rejected`, created and decided times.
- A decision is `accepted` or `rejected` (anything else is refused) on a proposal of the project
  the request names; a proposal of another project is unknown. A decision is final: repeating the
  same decision returns the proposal unchanged, a different one is refused ("This proposal was
  already decided.").
- **Accept** and **Reject** only record the decision. Nothing in the project, its prompts, skills,
  settings or code is changed by Orvlet; **Copy** puts the proposal as text on the clipboard.
- A cohort shows its proposals; a proposal whose cohort disappeared (its runs aged out) stays in
  the list with its evidence.

## Settings → Evaluations

A **Failure patterns** subsection below the runs: each cohort with its signature, size, cases and
models, the evidence list (Open transcript per entry), **Draft proposal** with a model choice,
and its proposals with kind, title, rationale, the change in a code block, and Accept / Reject /
Copy.

## Verification

- `tests/evaluation-cohorts.test.ts`: signature normalization, grouping (two or more, judge
  failures, passed results ignored), ordering, evidence limits; the proposal prompt (untrusted
  marker, evidence limit) and answer parsing; the service with a temporary database and a scripted
  model: draft stores a pending proposal with evidence, an invalid answer stores nothing, accept
  and reject record the decision and change nothing else.
