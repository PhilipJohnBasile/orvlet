# Preference objectives beyond DPO (row 2794)

A pair-based training job (`method: "dpo"`, chosen/rejected data) can minimise one of six losses, chosen with
`preferenceObjective` (default `dpo`; a job saved before this row means DPO and trains exactly as before). Settings → Train → New job shows
**Preference objective** whenever the method is Preference (DPO).

| Objective | Reference model | Loss (per pair; `c`, `r` = summed answer log-probability of chosen and rejected, `ref` = the frozen base's) |
| --- | --- | --- |
| `dpo` | yes | `-log σ(β[(c − c_ref) − (r − r_ref)])` |
| `ipo` | yes | `((c − c_ref) − (r − r_ref) − 1/(2β))²` |
| `simpo` | no | `-log σ(β[c/|c| − r/|r|] − γ)`, `γ = 0.5`, lengths in answer tokens |
| `orpo` | no | `-c/|c| + λ · -log σ(log odds(c/|c|) − log odds(r/|r|))`, `λ = 0.1` |
| `cpo` | no | `-log σ(β(c − r)) + (-c/|c|)` |
| `kto` | yes | paired form: `(1 − σ(β(Δc − z))) + (1 − σ(β(z − Δr)))`, `Δ` = ratio to the reference, `z = max(0, mean(Δc, Δr))` held constant |

β is the existing `dpoBeta` (0.01–1). Constants γ, λ and the CPO NLL weight are fixed (see `orvlet_preference_objectives.py`); they are
recorded here, not exposed. The reference scores are still computed before adapters are attached for every objective (the data
preparation path is unchanged), but the reference-free objectives never read them. Evaluation (`orvlet_training_evaluation_v153_row1423.py`)
scores the held-out pairs with the same objective the job trained, and the adapter record keeps `preferenceObjective` in its hyperparameters.
Implemented from the published formulas (IPO, SimPO, ORPO, CPO, KTO), Apache-2.0, MLX operations only.

## Verification
`native/train-worker/tests/test_preference_objectives_row2794.py`: each loss against a hand computation; reference-free objectives ignore the
reference and reference-based ones do not; an unknown objective is refused; and a real 40-step training run per objective on a tiny model with a
fixed pair lowers its own loss and widens the per-token chosen-minus-rejected margin; the DPO path equals the legacy call. TypeScript:
`packages/shared/src/train-and-export/hyperparameters.ts` schema default and parsing.
