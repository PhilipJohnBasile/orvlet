# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
# Calls rec_mlx.model (github.com/recursive-oss/rec, Apache-2.0, revision 497c9035923e6886fbaa6f9bc557b30eb3857a42);
# Modified by Orvlet: changes are listed in third-party/copied-components.json and specs/orvlet-engine-flint-architecture-row-2036.md.
# modified by Orvlet contributors, 2026: loads the checkpoint the way rec does and records greedy tokens.
#
# Greedy reference for row 2036: loads the Flint 4-bit checkpoint with rec's own MLX model
# (recursive-oss/rec, rec_mlx.model, Apache-2.0) and records greedy token ids for fixed prompts.
# Run with rec's bundled interpreter:
#   ~/.local/share/rec/runtimes/<hash>/python/bin/python3 make_flint_reference.py <model dir> <out.json> [plain|rec]
# "plain" uses ordinary bf16 caches (a rotating cache for sliding layers); "rec" uses rec's mixed
# quantized KV cache on full-attention layers (rec's default).
import json, sys
from pathlib import Path
import mlx.core as mx
import mlx.nn as nn
from mlx_lm.models.cache import KVCache, RotatingKVCache
from tokenizers import Tokenizer
from rec_mlx.model import Model, ModelArgs

directory, out, mode = Path(sys.argv[1]), Path(sys.argv[2]), (sys.argv[3] if len(sys.argv) > 3 else "plain")
config = json.loads((directory / "config.json").read_text())
export = config["mlx_export"]
model = Model(ModelArgs.from_dict(config))
def quantization(path, module):
    if not hasattr(module, "to_quantized"): return False
    bits = 8 if path == "model.embed_tokens" else 4
    return {"group_size": 64, "bits": bits, "mode": "affine"}
nn.quantize(model, class_predicate=quantization)
weights = {}
for p in sorted(directory.glob("model-*.safetensors")): weights.update(mx.load(str(p)))
model.load_weights(list(model.sanitize(weights).items()), strict=True)
mx.eval(model.parameters())
tok = Tokenizer.from_file(str(directory / "tokenizer.json"))

PROMPTS = [
    "The capital of France is",
    "def fibonacci(n):\n    \"\"\"Return the n-th Fibonacci number.\"\"\"\n",
    "Explain in one sentence why the sky appears blue during the day.",
    "1, 1, 2, 3, 5, 8, 13, 21,",
    "Write a haiku about autumn rain.\n",
]
STEPS = 48
def cache():
    if mode == "rec": return model.make_cache()
    return [KVCache() if t == "full_attention" else RotatingKVCache(max_size=config["sliding_window"], keep=0) for t in model.model.layer_types]
results = []
for text in PROMPTS:
    ids = tok.encode(text).ids
    c = cache()
    logits = model(mx.array([ids]), cache=c)
    out_ids, tops = [], []
    for _ in range(STEPS):
        last = logits[0, -1].astype(mx.float32)
        nxt = int(mx.argmax(last).item())
        order = mx.argsort(-last)[:3].tolist()
        tops.append([[i, round(float(last[i].item()), 4)] for i in order])
        out_ids.append(nxt)
        logits = model(mx.array([[nxt]]), cache=c)
    results.append({"prompt": text, "inputIds": ids, "greedy": out_ids, "top3": tops})
    print(len(results), out_ids[:8], flush=True)
out.write_text(json.dumps({"mode": mode, "steps": STEPS, "cases": results}, indent=1))
