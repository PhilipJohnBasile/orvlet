# Depth compression: CKA layer clustering + LoRA recovery (parity row 2000)

## Goal and scope

Compress a local MLX Qwen3 model's depth: measure linear CKA between decoder layers on a
calibration split, cluster adjacent layers that compute similar residual updates, fuse each cluster
into one layer, recover quality with LoRA on the training split, and report held-out loss,
parameters, weights and token rate on this Mac. No network, no downloads, no model promotion.

Origin: an unreproduced community claim. This is Orvlet's own implementation from public ideas:
CKA as a layer-representation similarity measure (Kornblith et al., 2019), adjacent-layer pruning /
layer fusion, and LoRA recovery (Hu et al., 2021). No upstream code was read.

## CKA and clustering (`orvlet_depth_compression_row2000.py`)

The tool reads the input folder's `config.json` and `model.safetensors`, builds the Qwen3 module
tree, and runs a calibration prefix through the model once. It captures the residual stream at every
layer boundary and computes CKA on each layer's **residual update** (`h_{l+1} − h_l`), not on the
stream itself: adjacent residual streams are nearly identical (CKA ≈ 1 even for unrelated layers),
while the update distinguishes layers that compute similar functions. This choice is visible in the
receipt's CKA matrix and is the main modelling decision of the row.

- **Adjacent clustering.** Layers are single-linkage clustered in order while `CKA(l, l+1)` reaches
  `cka.threshold`. Non-adjacent layers never join one cluster.
- **Budget.** The removal budget is `floor(layers × cka.maxRemoveFraction)`, never below two kept
  layers. When a cluster is larger than the remaining budget, it is truncated to the first
  `remaining + 1` members; the rest stay as singleton layers, so the cap is exact.
- **Representative and fusion.** Each cluster keeps its medoid (highest mean CKA to the other
  members). With `cka.merge: true` the kept layer's tensors are the member-wise mean (a "fused"
  layer); with `false` the medoid's weights are copied unchanged. Both modes write a normal
  `model.safetensors` with renumbered `model.layers.N` keys and `num_hidden_layers` reduced.

## LoRA recovery

`recovery.mode: "lora"` wraps every attention and MLP projection of the compressed model with
`mlx-lm`'s `LoRALinear` (rank, scale, dropout 0), freezes the base weights, trains only `lora_a` /
`lora_b` with AdamW and next-token cross-entropy on the training split, then fuses the adapters into
the projections and writes the recovered weights. The job's `qualityFloor.maxLossRatio` compares the
final held-out loss with the original; the receipt records `promoted` but never deletes the output.

## Job

```json
{
  "input": "/abs/model", "output": "/abs/compressed",
  "corpus": ["/abs/train.md"],
  "cka": { "threshold": 0.85, "minGroup": 2, "merge": true, "maxRemoveFraction": 0.5,
           "calibrationTokens": 512 },
  "recovery": { "mode": "lora", "steps": 100, "rank": 8, "scale": 20.0,
                "learningRate": 0.0002, "batch": 4, "length": 64, "seed": 2000 },
  "qualityFloor": { "maxLossRatio": 1.5 }
}
```

Entry point: `orvlet_train.py depth-compress <job.json>`; one JSON event stream on stdout. Invalid
paths, a quantized input, an unsupported model type, a corpus that is too small, or a CKA threshold
with no similar pair are refused with a named code before anything is written.

## Acceptance

- Pure math and policy tests: `tests/orvlet-depth-compression-row2000.test.py` (14 tests).
- Real run on a locally trained 8-layer Qwen3 (hidden 128, vocabulary 8192, 6.57 MB, held NLL
  5.916723): CKA found clusters `[2,3]` and `[5,6]`, removed layers 3 and 6, fused each pair into
  its medoid. Six layers, 2,983,936 parameters (−9.0%), 5,975,143 bytes.
- Quality: after fusion 5.933529 (ratio 1.00284); after 100 LoRA steps at rank 8, scale 20,
  lr 2e-4, 5.896303 (ratio 0.99655, 0.35% better than the original).
- Speed: median single-token decode rate over 3×48 steps, 683.1 tok/s before and 981.8 tok/s after
  (1.44×) on this Mac.
- The written folder reloads through the tool and through the Orvlet Engine:
  `DepthCompressionRow2000Tests` loaded it and generated six greedy tokens.

## Limits

- The check model is the synthetic 8-layer Qwen3 trained for this row. No released small model is
  present on this Mac (the Hugging Face cache was empty at run time) and downloads are forbidden, so
  the quality/tok-s numbers do not transfer to Qwen3-0.6B or any released checkpoint.
- Fusion is weight averaging, not a function-preserving merge (no permutation alignment or
  stitching). It works here because CKA selected close layers; on a real model it may need a
  learned alignment.
- The CKA matrix is measured on one 512-token prefix of local Markdown; layer similarity is
  data-dependent. Only two adjacent pairs were merged, a 25% depth reduction.
- LoRA recovery is short (100 steps) and trained on the same small corpus; the held-out gain is
  small and no hyperparameter sweep is claimed. The `qualityFloor` is a report field, not an
  enforced promotion gate in the app.
- No Train card or Main wiring; the command is a train-worker CLI. No packaged Electron run.
- Token rate is measured on a 6-layer 128-hidden model; it is not a throughput claim for real
  models.

## Executed (2026-10-30)

`make_depth_fixture.py` trained the base model (held loss 9.1998 → 5.9187); `orvlet_train.py
depth-compress` produced the 6-layer artifact; `tests/orvlet-depth-compression-row2000.test.py`
passed (14 tests); `DepthCompressionRow2000Tests` loaded the artifact in the engine. Raw logs and the
receipt JSON are in `docs/parity-workstreams/receipts/q1-20261030/2000/`.

## Not run

- A released Qwen3-0.6B/1.7B model (weights absent; downloads forbidden).
- Alignment-aware fusion, a real-model hyperparameter sweep, throughput on a real model, the Train
  card UI.
