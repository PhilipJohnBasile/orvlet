# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
#
# Router reference for row 2238: applies rec's routing rule (rec_mlx.model.SparseMoeBlock, Apache-2.0, github.com/recursive-oss/rec,
# revision 497c9035923e6886fbaa6f9bc557b30eb3857a42) to the real layer-2 gate of the Flint checkpoint for 1,000 deterministic
# coarse bf16 inputs whose gate logits tie often, and records the six selected experts per token.
# Run with rec's interpreter: <python> make_flint_router_reference.py <model dir> <out.json>
import json, sys, glob
from pathlib import Path
import mlx.core as mx

directory, out = Path(sys.argv[1]), Path(sys.argv[2])
LAYER, TOKENS, DIM, TOPK = 2, 1000, 2048, 6
weight = bias = None
for shard in sorted(directory.glob("model-*.safetensors")):
    tensors = mx.load(str(shard))
    if f"model.layers.{LAYER}.mlp.gate.weight" in tensors:
        weight = tensors[f"model.layers.{LAYER}.mlp.gate.weight"]
        bias = tensors.get(f"model.layers.{LAYER}.mlp.gate.expert_bias")
        break
assert weight is not None
bias = mx.zeros((weight.shape[0],), mx.float32) if bias is None else bias.astype(mx.float32)
rows = []
for t in range(TOKENS):
    # Values in {-1.5 ... 1.5} on a half-step grid: exactly representable in bf16, so many logits tie.
    rows.append([((t * 31 + d * 17 + (t // 7) * d) % 7 - 3) / 2 for d in range(DIM)])
x = mx.array(rows, dtype=mx.bfloat16)[None]
scores = mx.sigmoid((x @ weight.T).astype(mx.float32))
choice = scores + bias
indices = mx.stop_gradient(mx.argpartition(-choice, kth=TOPK - 1, axis=-1)[..., :TOPK])
sorted_choice = mx.sort(-choice, axis=-1)
ties = int(mx.sum(sorted_choice[..., TOPK - 1] == sorted_choice[..., TOPK]).item())
out.write_text(json.dumps({"layer": LAYER, "tokens": TOKENS, "tiesAtBoundary": ties, "selected": [sorted(r) for r in indices[0].tolist()]}))
print("tokens", TOKENS, "tokens with a tie at the sixth/seventh boundary:", ties)
