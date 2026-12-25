# LoRA adapter merging by shared update directions (row 2004)

Status: implemented in the local training worker; receipt
`docs/parity-workstreams/receipts/m1-20261030/2004/`. The row text is "Orvlet can merge multiple
LoRA adapters via shared update directions and report held-out task retention."

## Behavior

- `orvlet_train.py merge-shared-basis <config.json>` merges two or more LoRA adapters trained on the
  same base model and the same adapted tensor layout. The config names the base model, each adapter
  folder with a name and a held-out text file, the output adapter folder and an optional
  `sharedRank` (default: the first adapter's rank).
- Each adapter's update for one projection is `dW_i = scale_i * B_i^T A_i^T` in the mlx-lm layout
  (`lora_a` is `in x r`, `lora_b` is `r x out`). The merge works in the adapters' row space:
  - stack every adapter's row factors `R_i = A_i^T` (`r_i x in`) into `R` (`sum(r_i) x in`);
  - decompose `G = R R^T` and keep the top `k` eigenvectors by aggregate squared singular value;
  - turn them into an orthonormal shared row basis `Q` (`k x in`);
  - project each adapter onto `Q` and sum: `dW = sum_i scale_i B_i^T R_i Q^T Q`.
  - save `A = Q` (`k x in`) and `B = sum_i scale_i B_i^T R_i Q^T` transposed (`k x out`) with
    `scale = 1`, so the merged update is exactly `B^T A^T`.
- `k` is `min(sharedRank, sum(r_i), in)`, at least 1. When `k` equals the total rank the shared
  basis spans every adapter row and the merged update equals the plain sum of the adapters
  (unit-tested). Smaller `k` keeps only directions shared by the aggregate and drops directions
  unique to one adapter; the report includes the retained energy fraction of `G`.
- Adapters must have the same tensor names and shapes; a different base, rank, layer count or
  projection set is refused before the output folder is written. The output must not already exist.
- **Held-out task retention.** For each adapter the worker scores next-token negative log-likelihood
  on that adapter's held-out text file with the base model, with the individual adapter and with the
  merged adapter, all at the same maximum sequence length:
  `retention_i = (base_i - merged_i) / (base_i - individual_i)` when the individual adapter lowers
  the base loss by more than 0.01; otherwise retention is `null` and the absolute losses are still
  reported. The report also gives the mean of the defined retentions. A retention of 1 means the
  merge keeps the individual adapter's whole measured gain, 0 means it keeps none, and negative
  means it is worse than the base on that task.
- The merged adapter is ordinary LoRA at rank `k` and loads through mlx-lm and the Orvlet Engine
  like any other adapter. The command writes the adapter files, `merge-report.json` and one JSON
  event stream line per step; it never downloads and never edits the input adapters.

## Ownership

`packages/desktop/native/train-worker/orvlet_shared_basis_merge.py` owns the shared-basis math,
validation, held-out scoring and output files. `orvlet_train.py` only dispatches the subcommand.
The merge is a training-add-on operation; the Engine's request-scoped adapter loading is unchanged.

## Acceptance

- Unit tests on synthetic tensors: the shared basis on a known common direction, full-rank merge
  equals the sum of updates, projection error is bounded, shape/name/adapter-count refusals, output
  rank bounds, and the retention arithmetic including the no-gain `null` case.
- A real run (receipt): two adapters trained by `orvlet_train.py train` on two held-out tasks of one
  local model, merged by `merge-shared-basis`, with the real base/individual/merged held-out losses
  and per-task retention recorded; the merged adapter is reloaded for its own score.
- Not run: adapters with different bases, ranks or layer sets (refused by design), a UI button, and
  any claim that merging beats individual adapters on both tasks.
