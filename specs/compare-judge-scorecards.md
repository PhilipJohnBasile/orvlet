# Judge-model scorecards and synthesis of compared attempts (row 2703)

After a model comparison (row 2702) the user picks a judge model and a rubric. The judge scores every attempt on each rubric criterion; the user can then ask the judge to merge the best ideas of several attempts into one proposed change. Nothing is applied until the user reviews and applies it.

- Rubric: 1 to 8 criteria, each with an id (`[a-z0-9-]`, unique), a label, a weight 1 to 5 and a 0 to 10 scale. The review surface offers three presets (`balanced`, `correctness`, `polish`); `balanced` is correctness, completeness, minimal-diff, clarity.
- Judge input: the task, the rubric and each attempt's final answer and diff, with attempts shown under neutral labels (`Attempt A`, `B`, …) in a shuffled order so the judge cannot tell which model wrote which; the labels map back to attempts after scoring.
- Judge output: JSON `{ scores: [{ attempt, criterion, score, reason }] }`, validated at runtime. A missing, duplicate or out-of-range score makes the scorecard invalid with a plain sentence; nothing is guessed. A reply that also wraps the object in prose or a code fence is read from its `scores` object; anything else fails with "The judge's reply was not the expected scores JSON."
- Scorecard: per attempt the weighted mean (0 to 10), the per-criterion scores and reasons, and the rank (ties share a rank). The judge's own attempt, when it was also compared, is flagged "judged by itself".
- Synthesis: the judge receives the task and the chosen attempts' diffs and returns one unified diff plus a note of what came from which attempt. The result is stored as a proposal (`status: "proposed"`) with the SHA-256 of its diff. The two best-scored attempts are preselected; the user can change that. Applying refuses a proposal whose hash changed since it was shown, and applies through `git apply --3way --index` to the project checkout. Discarding marks it `dismissed` and keeps it in the record.
- Host: `IAttemptService.judgeAttemptSet`, `synthesizeAttemptSet`, `applyJudgeSynthesis`, `dismissJudgeSynthesis` in `packages/services/src/attempts/attemptService.ts`. The judge is the same reviewer port /boost uses (`options.boostReviewer.generate`), now with an optional `selection` so the user's judge model is the one called. The set stores `judge: AttemptJudgeState` (status, rubric, judge model, scorecards, token use, synthesis).
- Review UI: `packages/ui/src/attempts/AttemptJudgePanel.tsx` inside the compare dialog: judge-model picker (every enabled configured model, or the Host reviewer), rubric picker, "Score attempts", per-attempt scorecards with rank and criteria, merge checkboxes, the proposed diff, and Apply / Discard.
- Module: `packages/shared/src/compare-judge.ts` (pure) plus the service and panel above.

## Executed

- `pnpm exec tsx --test packages/services/test/attemptJudge.row2703.test.ts` — 2/2 (scorecard ranks and judged-by-itself flag, synthesis proposal, stale-hash refusal, apply stages the change, invalid reply fails plainly).
- `pnpm exec tsx --test packages/shared/test/compare-judge.row2703.test.ts` — 4/4 (rubric, blind shuffle, scorecard, synthesis parsing).

## Executed with a real judge model

- `docs/parity-workstreams/receipts/row2703-real-judge-20261113/` — real Electron app, disposable
  HOME, two finished attempts on the scripted loopback model that `attempt-compare-models-real-app.row2702.mjs`
  already proves, and a **real judge model** (Mistral-7B-Instruct-v0.3-Q4_K_M on loopback
  llama-server) scoring both against the Balanced rubric: scorecards `9.45 / 10` and a second card,
  criteria with reasons, `Scored by judge-model · 896 tokens`, `passed: true`.

## Not run

- Two fully agentic attempts on real GGUFs have not passed: the attempt model's non-edit tool call
  waits for an approval the compare view cannot answer, so the attempt turn never finishes (both
  2026-11-02 and 2026-11-13 attempts timed out that way; the 2026-11-13 run also fixed the 16K
  attempt-server context that overflowed). The comparison of two real model attempts is row 2702's
  clause and is already Have; this row's clause — a real judge scoring the attempts — passed as above.
- The merge proposal is proven by the headless suites, not by a real judge producing a diff.
- No remote/cloud judge model was called (offline Mac).
- No per-criterion rubric editor beyond the three presets.
