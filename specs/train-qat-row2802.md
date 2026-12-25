# Quantization-aware training for MLX (row 2802)

A fine-tune can run with fake quantization so the model it produces survives the export quantization with less loss.
Hyperparameters carry an optional `qat` object (`packages/shared/src/train-and-export/qatRow2802.ts`); a job without it trains exactly as before.

| Field | Meaning |
| --- | --- |
| `bits` | 2, 3, 4 (default), 5, 6 or 8. MLX's quantizer has no 7-bit mode, so 7 is refused. |
| `groupSize` | 32, 64 (default) or 128. |

Admitted for SFT with LoRA or full fine-tuning; refused for DPO/GRPO/decision, DoRA, DT-LoRA and LoRA with dropout above 0
(the trained weight is the merged weight, which has no dropout). The worker repeats every check before reading weights.

## Math
For a trained layer with weight `w`, the forward pass uses `w_q = w + stop_gradient(dequantize(quantize(w)) - w)`.
The value is exactly the quantize/dequantize round trip; the gradient is the identity (straight-through estimator).
- LoRA: `w = W + cast(scale * B^T A^T)` is the merged weight that `fuse` writes, so the layer sees what the exported, fused and then quantized
  layer computes; the gradient reaches `A` and `B` through the estimator. The frozen base is not changed.
- Full: `w` is the layer's own weight; the optimizer updates the full-precision weight with the estimator's gradient.
Only linear layers in the trained layers (`numLayers`) whose input size divides `groupSize` are wrapped; the count wrapped and skipped is reported in the `mode` event as `qat`.
Embeddings, norms and layers outside `numLayers` stay as they are. Parameter names and the adapter format do not change.

## Wiring
`orvlet_qat.py` holds the logic. `orvlet_train.py` validates and passes `args.qat`; `configure_trainable` (orvlet_training_modes.py) calls `apply_qat` after the trainable layers exist.

## Verification
- `packages/shared/test/qat.row2802.test.ts` (schema and admission).
- `packages/desktop/native/train-worker/tests/test_qat_row2802.py` (STE value and gradient, LoRA forward equals fuse-then-quantize, names unchanged, skipping, validation).
- `tests/run_qat_real_row2802.py`: real comparison on Qwen3-0.6B-bf16, 4 bits / group 64, 60 iterations, several seeds. Arm A trains normally and is quantized after
  fusing; arm B trains with QAT and is quantized the same way. Held-out loss of each quantized model is compared with its own full-precision tuned model and with arm A's.
  Receipts: `docs/parity-workstreams/receipts/n5-20261031/2802/`.

## Not covered
The export step has no quantize option wired to the saved QAT bits/group (the user must export with the same bits and group size). 7-bit is unavailable in MLX.

## UI
Train -> New fine-tune (SFT) has "Quantization-aware training" (`TrainQatRow2802.tsx`): Off or 2, 3, 4, 5, 6, 8 bits (no 7) and group size 32, 64 or 128, with a note that Orvlet's own comparison on Qwen3-0.6B found QAT no better than quantizing the tuned model afterwards. DoRA, dropout above 0 and DT-LoRA are refused by the shared schema and shown in the form. The finished job's mode line states the layers the worker fake-quantized (`mode.qat`).
Real-app run: `tests/fixtures/train-ui-rows-2800-2802-real-app.mjs` (ROW=2802), receipt `docs/parity-workstreams/receipts/n5-20261031/2802/`.
