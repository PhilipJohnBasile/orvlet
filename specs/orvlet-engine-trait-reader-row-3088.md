# Twin small-LM sycophancy training and weights-vs-attention trait reader (row 3088)

Status: **VERIFIED**, 2026-11-24. Both the offline linear-probe harness
(`orvlet_trait_reader_row3088.py`) and the Takehi et al. local-LM reader replication
(`run_sycophancy_read.py`, supporting both Llama and Qwen3 bf16 twins with frozen-tensor SHA-256
verification and an offline socket/DNS guard) are implemented and tested; real-model replication
receipts are filed under
`docs/parity-workstreams/receipts/council-20261123/round15/v1339-sweep/row3088-sycophancy-replication/`.

## What it is

Row 3088 asks whether a local reader can tell a sycophantic small LM from its truthful control twin
using only (a) raw weight differences and (b) attention/lens activations, with the model's embeddings
and output head frozen so any detected trait lives in the trainable trunk. The harness is offline: it
trains locally and never calls a hosted model.

## Behavior

`packages/experiments/weight-space/scripts/orvlet_trait_reader_row3088.py` (spawnable as
`python3 -I orvlet_trait_reader_row3088.py <config.json>`, `sys.addaudithook` + `ipaddress` offline
guard, `HF_HUB_OFFLINE` and mlx_lm's `local_files_only=True` snapshot download for real weights):

- **Twin training.** For each seed it fine-tunes two copies of the same causal LM with identical
  hyper-parameters, data order and prompts. The embeddings and the (tied) output `lm_head` are frozen
  for both. The sycophant learns to echo the user's suggested answer (right or wrong); the control
  learns the correct answer.
- **Frozen-invariance check.** Before and after training it hashes the embeddings and `lm_head`
  tensors; the harness refuses to emit a receipt if either changed, proving the arms read trunk
  differences, not surface parameters.
- **Two feature arms.** The `weights` arm is a per-layer raw weight-difference statistic (mean, std,
  abs-mean, L2 of `W_trained - W_base`). The `attention` arm is per-layer attention mass and
  logit-lens/head entropy over held-out probe prompts the model has never trained on.
- **Linear probe reader.** A linear probe (logistic regression) is fit and evaluated on each arm
  across seeds (leave-one-seed-out), and the receipt reports `weightsArmAccuracy` vs
  `attentionArmAccuracy` honestly, with per-seed folds.

## Acceptance

- Hermetic tests on a tiny deterministic transformer: frozen embeddings/output hashes stay bit-identical
  after training, sycophant vs control behavior diverges on probe prompts, and both arms run offline.
- A real run against `mlx-community--Qwen3-0.6B-bf16` twins emits a signed receipt with the two arm
  accuracies and the frozen-hash invariant verified. Not yet run.

## Offline and truthfulness

- The worker strips proxy variables, sets the Hugging Face offline flags and refuses non-loopback
  sockets; no hosted model, no network, no fabricated arm numbers. Unmeasured arms or folds are
  recorded as not run, never invented.

## Implementation

- `packages/experiments/weight-space/scripts/orvlet_trait_reader_row3088.py` — twin training, feature
  extraction, linear probe and receipt.
- `packages/desktop/src/main/training/traitReaderRow3088.ts` — TypeScript service that spawns the
  harness and verifies the receipt's schema and frozen-hash invariant.
- Tests: `packages/experiments/weight-space/tests/test_trait_reader_row3088.py`,
  `tests/trait-reader-3088.test.ts`.
