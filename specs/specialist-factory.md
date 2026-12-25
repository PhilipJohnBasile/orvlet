# Verified specialist factory (rows 2718-2726, 2761)

A specialist is built for one narrow domain from local pieces only; nothing leaves the machine.

1. Canon pack: a markdown file of house rules for the domain, folded into a system prompt.
2. Verifier gates: regex/length/forbidden-word rules in `gates.json`. A gate is audited against a gold
   good/bad set before use; any known-bad answer it accepts, or known-good it rejects, makes it unusable.
   Several gates fit into a composite verifier.
3. Distillation: a local teacher model answers domain questions; only verifier-passing answers are kept
   (best-of-N with repair) as training/exemplar data.
4. Three-arm blind panel: base, canon-only and specialist answer the same held-out questions in shuffled
   order; the verifier scores them. The specialist ships only if it beats the base and is at least as good as
   canon-only with no case where base wins.
5. Every answer carries a label: `verified` (passed the gate), `unverifiable` (no gate applies) or
   `failed` (attempts exhausted without a pass).
6. Self-improvement guard: another distill round starts only if the previous round improved the panel.
7. Routing: a request goes to the specialist whose domain matches, else to the base model.

Code: `packages/shared/src/specialist-factory.ts`; driver `scripts/build-specialist.mjs`; demo domain
`docs/specialist-demo/commit-style`. The Specialist workbench exposes the factory primitives (audited gate,
difficulty band, composite judge, round guard, answer status and the canon packs) as reachable tools; see
`specs/specialist-workbench.md`, "Factory tools (rows 2718-2724)". 
## Weight-trained specialist (row 2761)

- `scripts/build-specialist.mjs --mode distill` writes only verifier-passing teacher answers to `distill.jsonl`.
- `scripts/train-specialist-lora.mjs` runs a local MLX LoRA/SFT pass (`mlx_lm lora`, prompt-masked loss, ~10% of rows held
  out as a loss-only validation split) on that file. Adapters are written outside the repository (external drive); weights and
  adapters are never committed.
- `--mode panel` runs the three-arm blind panel with identical base weights: base and canon arms use the untouched MLX model;
  the specialist arm is the same model with the trained adapter, single shot at temperature 0, base system prompt only (no
  canon, no exemplars). The gate only scores and labels; it does not repair.
- Ship rule for the trained specialist: strictly better pass rate than both base and canon-only on the held-out questions
  (never part of the training questions) and no case where the base beats it. Otherwise the row stays PARTIAL with the numbers.
- `scripts/run-specialist-lora-pipeline.sh` chains distill, train and panel inside one `lane.sh gpu` slot.

## Rows 2718-2726 in detail (2026-10-31)

- **Gate attachment (2718).** `auditedGate(rules, gold)` runs the gold audit; only a usable result is registered
  with `requireAuditedGate`. `filterTrainingData` and `selectBestOfN` call it first and throw for an unaudited or
  leaky gate; their result carries `auditReceipt` (false-positive and false-negative rate, never omitted).
- **Difficulty banding (2719).** `measurePassRates` runs the verifier k times per question on the base model;
  `bandReceipt` keeps the questions whose pass rate is inside `[min, max]` and records the band, total, kept,
  too-easy and too-hard counts.
- **Composite verifier (2720).** `fitCompositeReport` fits accuracy-proportional weights on the gold set, picks the
  acceptance threshold that minimizes composite false positives (then false negatives), and reports the composite
  rates against every single gate. `ExportedJudge` is plain JSON (weights, threshold, the gates' rules);
  `loadJudge` re-creates the scorer. It is a small rule-based judge, not a distilled neural judge.
- **Round guard (2721).** `RoundLedger.startNext()` throws for round 4 and later unless the previous round recorded
  external items (tool result, teacher answer or real data); `report()` lists what each round added.
- **Routed specialists (2722).** `SpecialistRegistry` registers specialists with domain tags, routes by tag with a
  fallback, and `compareRoutedToDense` measures the routed set against one model on the same cases with the gate as
  judge. Specialists are prompt-plus-verifier specialists on one base model; no per-domain weights are trained.
- **Status text (2723).** `presentAnswer` puts `Status: verified | failed | unverifiable` on the first line; only a
  `verified` label produces the word verified as status.
- **Canon packs (2724).** `packages/shared/src/domain-canon-packs.ts` holds nine packs (art, design, fullstack,
  gamedev, legacy, music, specialist, science, security): heritage prompt naming the masters, an audit gate, a gold
  good/bad set and three fixed tasks. `enableCanon(domain)` returns the prompt and an audited gate. The gates check
  craft vocabulary, a concrete anchor, no filler and length; they measure adherence to the canon, not truth.
- **Protected-domain pruning (2725).** Already in the REAP planner (row 1709, `build_reap_plan` in
  `orvlet_pruning_row1561.py`): calibration rows carry a `facet`; each protected facet keeps its top routed experts
  per layer, reserved before the global ranking; `structure.experts.protectedExperts` and `reap-saliency.json`
  record the reserved counts. `tests/test_reap_protected_plan_row2725.py` pins the reservation.
- **Elite-versus-generic steering (2726).** `packages/shared/src/steering-direction.ts` computes the
  difference-of-means direction from gate-passing and gate-failing activations and writes the Flint version-1
  steering file. `scripts/steering-direction-row2726.py` measures it on MLX with a dev split for the scale, a
  held-out pass-rate change and a random-direction control.
- Serving note: `mlx_lm server` loads a model named by path fresh, without the adapter; address the preloaded adapter model as
  `default_model`. Anaconda's MPICH makes MLX abort, so the scripts set `MLX_MPI_LIBNAME` to a missing library.
- Result 2026-10-31 (receipt `docs/parity-workstreams/receipts/q2-audit-20261030/2761`): 44 verified examples, LoRA on Qwen3-1.7B-4bit,
  20 held-out questions: base 0.00, canon 0.35, trained 0.90; one narrow domain, regex gate judge, one seed.

## Executed (2026-11-02)

- `pnpm exec tsx --test packages/shared/test/specialist-factory-workbench.rows2718-2724.test.ts packages/shared/test/specialist-workbench.rows2727-2744.test.ts tests/specialist-factory.rows2718-2723.test.ts tests/specialist-factory.row2761.test.ts tests/domain-canon-packs.row2724.test.ts tests/steering-direction.row2726.test.ts`: 25 tests, 25 pass.
- Real app: `tests/fixtures/specialists-factory-rows2718-2724.mjs` on a disposable home, Settings command palette → Models → Specialists → Quality gates; six factory tools run from the UI (receipt under `docs/parity-workstreams/receipts/w164-20261102/specialist-factory-2718-2724/app`).
- Real model: `lane.sh gpu w164` with llama-server and Qwen3-1.7B Q8_0, then `node --import tsx scripts/measure-canon-packs.mjs --runs 4 --attempts 3`: nine domains × 3 fixed tasks, canon gate passes 2/27 before and 20/27 after; band 27 tasks, k=4, kept 7 (0 too easy, 20 too hard); composite judge 1062 bytes; routed 25/27 versus one dense prompt 12/27; status examples verified / unverifiable / failed; round ledger refuses round 4 after three rounds without external items. Report: `.../measure/report.json`.
- Not run: per-domain trained specialist weights (2722) and applying the steering direction through the engine (2726); their rows stay PARTIAL.

## Routed trained specialists (row 2722)

`scripts/train-routed-specialists.mjs` trains one LoRA adapter per domain (mlx_lm, Qwen3-1.7B 4-bit base) on gate-verified teacher answers, registers each in `SpecialistRegistry` under its domain tag, and compares the routed set with one adapter trained on the union of all domains (same base, same per-example iteration budget) on held-out questions, with the audited canon gate as judge. Unknown tags fall back to the base model. Adapters live outside the repo.
