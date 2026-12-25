# Group-relative RL variants and verifier rewards (row 2795)

Extends `specs/train-grpo.md` for text GRPO jobs. The reward protocol and the sandboxed script execution are the ones
`specs/train-vlm-grpo-row-1635.md` already defines.

## Behaviour

`hyperparameters.grpoVariant` selects the estimator; missing means `grpo`, which every earlier job used.

| Variant | Advantage | Objective reduction | Extra rule |
|---|---|---|---|
| `grpo` | `(r - mean) / population std` | mean of per-response token means | — |
| `dr_grpo` | `r - mean` (no std division) | fixed denominator `sequences × width` (no length normalisation) | — |
| `dapo` | GRPO normalisation | token-level loss (every token weighs the same) | dynamic filtering drops prompt groups that are uniform and groups that are all correct; clip-higher uses `grpoClipEpsilonHigh` (default 0.28) on the upper side |
| `gspo` | GRPO normalisation | mean of per-response token means | the importance ratio is `exp(mean_t(log π - log π_old))`, clipped at sequence level |
| `rloo` | `r_i - mean_{j≠i}(r_j)` | mean of per-response token means | — |

Every variant keeps the job's nonnegative KL estimator against the frozen base policy (`grpoKlCoefficient`) and the
existing skip/early-stop rules: a batch whose groups all carry no signal applies no update, and
`grpoUniformBatchLimit` consecutive such batches stop the job (`stopReason: "noRewardVariance"`).

`hyperparameters.grpoVerifier` optionally names a `.py` file directly inside the job's dataset folder. The worker starts
it once under `orvlet_vlm_rewards.RewardScorer` (sandbox-exec with no network when available) and sends one JSON line
per sampled response: `{"id","prompt","expected","response"}`. The script answers `{"reward": <finite 0..1>}`. A
missing verifier keeps the built-in exact-match reward. The script is closed when the job ends.

## Stop-calibration, headroom gating, and flywheel anti-collapse guards

1. **EOS stop-calibration protection (`protect_eos_tokens`).** `orvlet_grpo.py` defaults `protect_eos_tokens=True` and
   accepts `eos_token_ids` (from job arguments or tokenizer). At every masked response position whose target token is in
   `eos_token_ids`, negative advantages (`adv < 0`) are zeroed (`0.0`) while non-negative advantages (`adv >= 0`) are
   preserved intact, preventing failed rollouts from penalising autonomous stopping while still reinforcing clean stops
   on passing rollouts.
2. **Pre-RL `pass@k` headroom gate (`evaluate_rl_headroom_gate`, `precheck_rl_headroom`).** Outcome RL sharpens within
   existing model support rather than injecting new capability. Before spending RL updates, the worker can evaluate
   `(pass_at_1, pass_at_k)` (default `k = 8`, `min_headroom = 0.10`, counting stochastic draws with full multiplicity).
   When `pass@k == 0` or `pass@k - pass@1 < min_headroom` (zero-reward wall), RL is blocked with structured
   recommendation `"route_to_distillation"`.
3. **Diversity-collapse stop & `70/30` replay + real-anchor mix.** Across verifier-gated flywheel rounds,
   `evaluate_diversity_collapse` (mirrored in `packages/shared/src/rejection-sampling-sft.ts`) signals
   `"stop_flywheel_diversity_collapse"` whenever `pass@1` rises while `pass@k` (`k >= 4`, default `k = 8`) is flat or
   falling. Flywheel dataset assembly enforces a configurable minimum real-anchor/seed-replay share (default `30%`
   real-anchor/replay, `70%` fresh verified synthetic) and refuses pure-synthetic (`0%` anchor) recursion.

## Verification

- `tests/test_grpo_variants_row2795.py`: advantages per variant, uniform-group handling, RLOO baseline, DAPO filtering,
  clip-higher, GSPO sequence-level clipping, verifier path refusals, partial script rewards, EOS negative-advantage
  protection, `pass@k` headroom gating, diversity-collapse detection and `70/30` anti-collapse mixing.
- `packages/shared/test/grpoVariants.row2795.test.ts`: schema defaults, GRPO-only admission, clip ordering, verifier name.
- `tests/run_grpo_variants_real_row2795.py`: a real Qwen3-0.6B LoRA run of all five variants on arithmetic prompts
  scored by a verifier script; records reward per iteration and the held-out reward.

## Not run

- Real runs are recorded per receipt under `docs/parity-workstreams/receipts/`.
